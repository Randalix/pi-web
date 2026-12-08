import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { piWebDataDir } from "../../../config.js";

export const DEFAULT_MACHINE_WAKE_TIMEOUT_MS = 60_000;
export const DEFAULT_MACHINE_WAKE_POLL_INTERVAL_MS = 2_000;

/**
 * A wake command must be a single plain absolute executable path. The allowlist
 * deliberately excludes spaces, control characters, and shell metacharacters so
 * the command can only ever run via `spawn(command, [], { shell: false })` and
 * never through a shell interpretation of config content.
 */
const WAKE_COMMAND_PATTERN = /^\/[A-Za-z0-9._/-]+$/;

export interface MachineWakeSettings {
  wakeCommand: string;
  timeoutMs: number;
  pollIntervalMs: number;
}

export type MachineWakeConfig = Record<string, MachineWakeSettings>;

export interface MachineWakeResult {
  woke: boolean;
  ready: boolean;
}

export interface MachineWakeSpawnResult {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: (code: number | null) => void): unknown;
  unref?(): void;
}

export type MachineWakeSpawn = (command: string, args: readonly string[], options: { shell: false; stdio: "ignore" }) => MachineWakeSpawnResult;

export type MachineWakeCommandRunner = (wakeCommand: string) => Promise<void>;

export interface MachineWakeGateDependencies {
  /** Config file location; defaults to `$PI_WEB_DATA_DIR/machine-wake.json`. */
  configPath?: string;
  loadConfig?: () => Promise<MachineWakeConfig>;
  runWakeCommand?: MachineWakeCommandRunner;
  /** Optional readiness probe; without it a successful wake reports `ready: false`. */
  probeReady?: (machineId: string) => Promise<boolean>;
  sleep?: (delayMs: number) => Promise<void>;
}

export class MachineWakeConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MachineWakeConfigError";
  }
}

export class MachineWakeNotConfiguredError extends Error {
  constructor(machineId: string) {
    super(`No wake command is configured for machine ${machineId}`);
    this.name = "MachineWakeNotConfiguredError";
  }
}

export function defaultMachineWakeConfigPath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return join(piWebDataDir(env, cwd), "machine-wake.json");
}

export function parseMachineWakeCommand(value: unknown): string {
  if (typeof value !== "string" || value === "") {
    throw new MachineWakeConfigError("Machine wakeCommand must be a non-empty absolute executable path");
  }
  if (!WAKE_COMMAND_PATTERN.test(value)) {
    throw new MachineWakeConfigError("Machine wakeCommand must be a plain absolute path without spaces or shell metacharacters");
  }
  return value;
}

export function parseMachineWakeConfig(value: unknown): MachineWakeConfig {
  if (!isRecord(value) || !isRecord(value["machines"])) {
    throw new MachineWakeConfigError("Machine wake config must be an object with a machines object");
  }
  const machines: MachineWakeConfig = {};
  for (const [machineId, entry] of Object.entries(value["machines"])) {
    if (!isRecord(entry)) throw new MachineWakeConfigError(`Machine wake config for ${machineId} must be an object`);
    machines[machineId] = {
      wakeCommand: parseMachineWakeCommand(entry["wakeCommand"]),
      timeoutMs: positiveIntegerOr(entry["timeoutMs"], DEFAULT_MACHINE_WAKE_TIMEOUT_MS, `timeoutMs for ${machineId}`),
      pollIntervalMs: positiveIntegerOr(entry["pollIntervalMs"], DEFAULT_MACHINE_WAKE_POLL_INTERVAL_MS, `pollIntervalMs for ${machineId}`),
    };
  }
  return machines;
}

/** A missing config file means no machine can be woken; any other read or parse problem is an error. */
export async function loadMachineWakeConfig(configPath: string): Promise<MachineWakeConfig> {
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error["code"] === "ENOENT") return {};
    throw new MachineWakeConfigError(`Machine wake config is unreadable: ${errorMessage(error)}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new MachineWakeConfigError("Machine wake config is not valid JSON", { cause: error });
  }
  return parseMachineWakeConfig(parsed);
}

/**
 * Runs the wake command without a shell and waits for it to finish. Non-zero
 * exits and spawn failures are reported so a broken wake script stays visible
 * instead of masquerading as a successful wake.
 */
export function spawnMachineWakeCommand(spawnImpl: MachineWakeSpawn = spawn): MachineWakeCommandRunner {
  return (wakeCommand) => new Promise<void>((resolve, reject) => {
    let child: MachineWakeSpawnResult;
    try {
      child = spawnImpl(wakeCommand, [], { shell: false, stdio: "ignore" });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0 && code !== null) reject(new Error(`Wake command exited with code ${String(code)}`));
      else resolve();
    });
    child.unref?.();
  });
}

/**
 * Wake gate for remote machines that may be suspended. Only explicit user
 * actions may call `wake()`; status, health, discovery, and WebSocket paths
 * must never reference this gate (guarded by wiring tests). Concurrent wake
 * requests for one machine collapse into a single command execution.
 */
export class MachineWakeGate {
  private readonly inFlight = new Map<string, Promise<MachineWakeResult>>();
  private readonly configPath: string;
  private readonly loadConfig: () => Promise<MachineWakeConfig>;
  private readonly runWakeCommand: MachineWakeCommandRunner;
  private readonly probeReady: ((machineId: string) => Promise<boolean>) | undefined;
  private readonly sleep: (delayMs: number) => Promise<void>;

  constructor(deps: MachineWakeGateDependencies = {}) {
    this.configPath = deps.configPath ?? defaultMachineWakeConfigPath();
    this.loadConfig = deps.loadConfig ?? (() => loadMachineWakeConfig(this.configPath));
    this.runWakeCommand = deps.runWakeCommand ?? spawnMachineWakeCommand();
    this.probeReady = deps.probeReady;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  async hasWakeCommand(machineId: string): Promise<boolean> {
    return (await this.loadConfig())[machineId] !== undefined;
  }

  async wake(machineId: string): Promise<MachineWakeResult> {
    const pending = this.inFlight.get(machineId);
    if (pending !== undefined) return pending;
    // Single-flight: rapid repeated user actions must not stack wake storms.
    const running = this.wakeOnce(machineId).finally(() => {
      this.inFlight.delete(machineId);
    });
    this.inFlight.set(machineId, running);
    return running;
  }

  private async wakeOnce(machineId: string): Promise<MachineWakeResult> {
    const settings = (await this.loadConfig())[machineId];
    if (settings === undefined) throw new MachineWakeNotConfiguredError(machineId);
    await this.runWakeCommand(settings.wakeCommand);
    return { woke: true, ready: await this.waitForReady(machineId, settings) };
  }

  private async waitForReady(machineId: string, settings: MachineWakeSettings): Promise<boolean> {
    if (this.probeReady === undefined) return false;
    const deadline = Date.now() + settings.timeoutMs;
    for (;;) {
      if (await this.probeReady(machineId)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await this.sleep(Math.min(settings.pollIntervalMs, remaining));
    }
  }
}

function positiveIntegerOr(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new MachineWakeConfigError(`${label} must be a positive integer`);
  }
  return value;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}