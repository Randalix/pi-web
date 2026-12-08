import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MACHINE_WAKE_POLL_INTERVAL_MS,
  DEFAULT_MACHINE_WAKE_TIMEOUT_MS,
  MachineWakeConfigError,
  MachineWakeGate,
  MachineWakeNotConfiguredError,
  defaultMachineWakeConfigPath,
  loadMachineWakeConfig,
  parseMachineWakeCommand,
  spawnMachineWakeCommand,
  type MachineWakeConfig,
  type MachineWakeGateDependencies,
  type MachineWakeSettings,
  type MachineWakeSpawn,
  type MachineWakeSpawnResult,
} from "./machineWakeGate.js";
import { RemoteMachineRequestError, type MachineClient } from "../machineClient.js";
import { registerMachineProxyRoutes } from "../machineProxyRoutes.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "pi-web-wake-gate-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function connectionFailure(): RemoteMachineRequestError {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8504"), { code: "ECONNREFUSED" });
  return new RemoteMachineRequestError("fetch failed", 502, { cause });
}

function okUpstream(): { statusCode: number; headers: Record<string, string>; body: NodeJS.ReadableStream } {
  return { statusCode: 200, headers: { "content-type": "application/json" }, body: Readable.from(['{"ok":true}']) };
}

describe("machine wake config", () => {
  it("resolves the config file under PI_WEB_DATA_DIR", () => {
    expect(defaultMachineWakeConfigPath({ PI_WEB_DATA_DIR: "state" }, "/tmp/pi-web")).toBe(resolve("/tmp/pi-web", "state", "machine-wake.json"));
  });

  it("treats a missing config file as an empty config", async () => {
    await expect(loadMachineWakeConfig(join(tempDir, "machine-wake.json"))).resolves.toEqual({});
  });

  it("parses a valid config and applies poll defaults", async () => {
    const path = join(tempDir, "machine-wake.json");
    await writeFile(path, JSON.stringify({ machines: { hufflepuff: { wakeCommand: "/home/joe/bin/wake-hufflepuff" } } }));
    await expect(loadMachineWakeConfig(path)).resolves.toEqual({
      hufflepuff: { wakeCommand: "/home/joe/bin/wake-hufflepuff", timeoutMs: DEFAULT_MACHINE_WAKE_TIMEOUT_MS, pollIntervalMs: DEFAULT_MACHINE_WAKE_POLL_INTERVAL_MS },
    });
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["missing machines object", JSON.stringify({})],
    ["empty wakeCommand", JSON.stringify({ machines: { m: { wakeCommand: "" } } })],
    ["relative wakeCommand", JSON.stringify({ machines: { m: { wakeCommand: "bin/wake" } } })],
    ["wakeCommand with a space", JSON.stringify({ machines: { m: { wakeCommand: "/home/joe/bin/wake host" } } })],
    ["wakeCommand with shell metacharacters", JSON.stringify({ machines: { m: { wakeCommand: "/tmp/wake; reboot" } } })],
    ["wakeCommand with command substitution", JSON.stringify({ machines: { m: { wakeCommand: "/tmp/$(wake)" } } })],
    ["wakeCommand with a newline", JSON.stringify({ machines: { m: { wakeCommand: "/tmp/wake\n" } } })],
    ["non-integer timeoutMs", JSON.stringify({ machines: { m: { wakeCommand: "/tmp/wake", timeoutMs: 1.5 } } })],
  ])("rejects %s", async (_label, contents) => {
    const path = join(tempDir, "machine-wake.json");
    await writeFile(path, contents);
    await expect(loadMachineWakeConfig(path)).rejects.toThrow(MachineWakeConfigError);
  });

  it("accepts only plain absolute executable paths as wake commands", () => {
    expect(parseMachineWakeCommand("/home/joe/bin/wake-hufflepuff")).toBe("/home/joe/bin/wake-hufflepuff");
    for (const invalid of ["", "wake", "bin/wake", "/home/joe/wake host", "/tmp/w;id", "/tmp/w|id", "/tmp/w&id", "/tmp/w`id`", "/tmp/w\n", 42, null]) {
      expect(() => parseMachineWakeCommand(invalid)).toThrow(MachineWakeConfigError);
    }
  });
});

describe("machine wake command runner", () => {
  interface FakeSpawnCall {
    command: string;
    args: readonly string[];
    options: unknown;
  }

  function fakeSpawn(child: MachineWakeSpawnResult): { spawn: MachineWakeSpawn; calls: FakeSpawnCall[] } {
    const calls: FakeSpawnCall[] = [];
    const spawnImpl: MachineWakeSpawn = (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    };
    return { spawn: spawnImpl, calls };
  }

  class FakeWakeChild extends EventEmitter {
    readonly unref = vi.fn<() => void>();
  }

  it("spawns without a shell and resolves on a clean exit", async () => {
    const child = new FakeWakeChild();
    const { spawn, calls } = fakeSpawn(child);
    const running = spawnMachineWakeCommand(spawn)("/home/joe/bin/wake-hufflepuff");
    child.emit("close", 0);
    await expect(running).resolves.toBeUndefined();
    expect(calls).toEqual([{ command: "/home/joe/bin/wake-hufflepuff", args: [], options: { shell: false, stdio: "ignore" } }]);
    expect(child.unref).toHaveBeenCalled();
  });

  it("reports spawn failures and non-zero exits", async () => {
    const child = new FakeWakeChild();
    const failed = spawnMachineWakeCommand(fakeSpawn(child).spawn)("/bin/missing");
    child.emit("error", new Error("spawn /bin/missing ENOENT"));
    await expect(failed).rejects.toThrow("ENOENT");

    const other = new FakeWakeChild();
    const nonzero = spawnMachineWakeCommand(fakeSpawn(other).spawn)("/bin/wake");
    other.emit("close", 3);
    await expect(nonzero).rejects.toThrow("exited with code 3");
  });
});

function wakeSettings(overrides: Partial<MachineWakeSettings> & { wakeCommand: string }): MachineWakeSettings {
  return { timeoutMs: 1_000, pollIntervalMs: 10, ...overrides };
}

describe("machine wake gate", () => {
  function gateFixture(config: MachineWakeConfig = {}, overrides: MachineWakeGateDependencies = {}) {
    const runs: string[] = [];
    const gate = new MachineWakeGate({
      loadConfig: () => Promise.resolve(config),
      runWakeCommand: (command) => {
        runs.push(command);
        return Promise.resolve();
      },
      ...overrides,
    });
    return { gate, runs };
  }

  it("reports unconfigured machines without running anything", async () => {
    const { gate, runs } = gateFixture();
    await expect(gate.hasWakeCommand("hufflepuff")).resolves.toBe(false);
    await expect(gate.wake("hufflepuff")).rejects.toThrow(MachineWakeNotConfiguredError);
    expect(runs).toEqual([]);
  });

  it("runs the configured command once and reports not-ready without a probe", async () => {
    const { gate, runs } = gateFixture({ hufflepuff: wakeSettings({ wakeCommand: "/home/joe/bin/wake-hufflepuff" }) });
    await expect(gate.wake("hufflepuff")).resolves.toEqual({ woke: true, ready: false });
    expect(runs).toEqual(["/home/joe/bin/wake-hufflepuff"]);
  });

  it("collapses concurrent wakes for one machine into a single command run", async () => {
    let releaseWake: (() => void) | undefined;
    const wakeCompletion = new Promise<void>((resolve) => { releaseWake = resolve; });
    const { gate, runs } = gateFixture(
      { hufflepuff: wakeSettings({ wakeCommand: "/home/joe/bin/wake-hufflepuff" }) },
      { runWakeCommand: (command) => {
        runs.push(command);
        return wakeCompletion;
      } },
    );
    const first = gate.wake("hufflepuff");
    const second = gate.wake("hufflepuff");
    releaseWake?.();
    await expect(Promise.all([first, second])).resolves.toEqual([{ woke: true, ready: false }, { woke: true, ready: false }]);
    expect(runs).toEqual(["/home/joe/bin/wake-hufflepuff"]);
  });

  it("polls the readiness probe until the host is ready", async () => {
    const delays: number[] = [];
    let probes = 0;
    const { gate } = gateFixture(
      { hufflepuff: wakeSettings({ wakeCommand: "/home/joe/bin/wake-hufflepuff", timeoutMs: 5_000, pollIntervalMs: 25 }) },
      {
        probeReady: () => {
          probes += 1;
          return Promise.resolve(probes >= 3);
        },
        sleep: (delayMs) => {
          delays.push(delayMs);
          return Promise.resolve();
        },
      },
    );
    await expect(gate.wake("hufflepuff")).resolves.toEqual({ woke: true, ready: true });
    expect(delays.length).toBeGreaterThan(0);
    expect(delays.every((delay) => delay <= 25)).toBe(true);
  });

  it("stops polling at the timeout and reports not ready", async () => {
    const { gate } = gateFixture(
      { hufflepuff: wakeSettings({ wakeCommand: "/home/joe/bin/wake-hufflepuff", timeoutMs: 1 }) },
      { probeReady: () => Promise.resolve(false), sleep: () => Promise.resolve() },
    );
    await expect(gate.wake("hufflepuff")).resolves.toEqual({ woke: true, ready: false });
  });
});

describe("machine proxy wake wiring", () => {
  const apps: FastifyInstance[] = [];

  function setup(options: {
    request?: MachineClient["request"];
    wakeConfig?: MachineWakeConfig;
    runWakeCommand?: (command: string) => Promise<void>;
  } = {}) {
    const app = Fastify({ logger: false });
    apps.push(app);
    const runs: string[] = [];
    const request = vi.fn<MachineClient["request"]>(options.request ?? (() => Promise.resolve(okUpstream())));
    const client: MachineClient = {
      request,
      requestJson: () => Promise.reject(new Error("requestJson is not expected")),
      connectWebSocket: () => { throw new Error("WebSockets are not expected"); },
    };
    const gate = new MachineWakeGate({
      loadConfig: () => Promise.resolve(options.wakeConfig ?? { remote: wakeSettings({ wakeCommand: "/home/joe/bin/wake-remote" }) }),
      runWakeCommand: options.runWakeCommand ?? ((command) => {
        runs.push(command);
        return Promise.resolve();
      }),
    });
    registerMachineProxyRoutes(
      app,
      {
        remoteClient: (machineId) => Promise.resolve(machineId === "unknown" ? undefined : client),
        invalidateReportedName: vi.fn(),
      },
      undefined,
      gate,
    );
    return { app, request, runs };
  }

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  it("wakes a machine through the explicit wake route", async () => {
    const { app, runs } = setup();
    const response = await app.inject({ method: "POST", url: "/api/machines/remote/wake" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ woke: true, ready: false });
    expect(runs).toEqual(["/home/joe/bin/wake-remote"]);
  });

  it("rejects the wake route for unknown machines and unconfigured wake commands", async () => {
    const { app, runs } = setup();
    expect((await app.inject({ method: "POST", url: "/api/machines/unknown/wake" })).statusCode).toBe(404);
    const unconfigured = setup({ wakeConfig: {} });
    const response = await unconfigured.app.inject({ method: "POST", url: "/api/machines/remote/wake" });
    expect(response.statusCode).toBe(400);
    expect(unconfigured.runs).toEqual([]);
    expect(runs).toEqual([]);
  });

  it.each(["/sessions", "/sessions/s-1/prompt", "/sessions/s-1/queue/message"])(
    "wakes and retries %s once when the host is unreachable",
    async (path) => {
      let attempts = 0;
      const { app, request, runs } = setup({
        request: () => {
          attempts += 1;
          return attempts === 1 ? Promise.reject(connectionFailure()) : Promise.resolve(okUpstream());
        },
      });
      const response = await app.inject({ method: "POST", url: `/api/machines/remote${path}`, payload: {} });
      expect(response.statusCode).toBe(200);
      expect(request).toHaveBeenCalledTimes(2);
      expect(runs).toEqual(["/home/joe/bin/wake-remote"]);
    },
  );

  it("wakes on the client request timeout as well", async () => {
    let attempts = 0;
    const { app, request, runs } = setup({
      request: () => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new RemoteMachineRequestError("Remote machine request timed out", 504))
          : Promise.resolve(okUpstream());
      },
    });
    expect((await app.inject({ method: "POST", url: "/api/machines/remote/sessions", payload: {} })).statusCode).toBe(200);
    expect(request).toHaveBeenCalledTimes(2);
    expect(runs).toEqual(["/home/joe/bin/wake-remote"]);
  });

  it("never wakes for non-user POST routes, GET routes, or non-connection failures", async () => {
    const dismiss = setup({ request: () => Promise.reject(connectionFailure()) });
    expect((await dismiss.app.inject({ method: "POST", url: "/api/machines/remote/sessions/s-1/notifications/dismiss" })).statusCode).toBe(502);
    expect(dismiss.request).toHaveBeenCalledTimes(1);
    expect(dismiss.runs).toEqual([]);

    const listing = setup({ request: () => Promise.reject(connectionFailure()) });
    expect((await listing.app.inject({ method: "GET", url: "/api/machines/remote/sessions" })).statusCode).toBe(502);
    expect(listing.request).toHaveBeenCalledTimes(1);
    expect(listing.runs).toEqual([]);

    const plainError = setup({ request: () => Promise.reject(new RemoteMachineRequestError("Remote machine returned an invalid response body", 502)) });
    expect((await plainError.app.inject({ method: "POST", url: "/api/machines/remote/sessions", payload: {} })).statusCode).toBe(502);
    expect(plainError.request).toHaveBeenCalledTimes(1);
    expect(plainError.runs).toEqual([]);
  });

  it("collapses rapid repeated user actions into a single wake command", async () => {
    // The host stays unreachable until the one wake command completed.
    let hostAwake = false;
    const { app, runs } = setup({
      request: () => hostAwake ? Promise.resolve(okUpstream()) : Promise.reject(connectionFailure()),
      runWakeCommand: async (command) => {
        runs.push(command);
        await new Promise((resolve) => { setTimeout(resolve, 25); });
        hostAwake = true;
      },
    });
    const responses = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: "POST", url: "/api/machines/remote/sessions", payload: {} })));
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    expect(runs).toEqual(["/home/joe/bin/wake-remote"]);
  });
});

describe("wake wiring guards", () => {
  const machineServiceSource = readFileSync(fileURLToPath(new URL("../machineService.ts", import.meta.url)), "utf8");
  const proxySource = readFileSync(fileURLToPath(new URL("../machineProxyRoutes.ts", import.meta.url)), "utf8");

  it("keeps health and discovery free of any wake reference", () => {
    expect(machineServiceSource).not.toMatch(/wake/i);
  });

  it("keeps the WebSocket proxy paths free of any wake reference", () => {
    const start = proxySource.indexOf("async function proxyWebSocket(");
    const end = proxySource.indexOf("function remoteApiPath(");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(proxySource.slice(start, end)).not.toMatch(/wake/i);
  });
});