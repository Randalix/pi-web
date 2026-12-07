import { spawn, type ChildProcess } from "node:child_process";

/** Options for starting the `agy acp` subprocess. */
export interface AcpClientOptions {
  /** Working directory the agent session runs in. */
  cwd: string;
  /** Executable to launch; defaults to `agy`. */
  command?: string;
  /** Arguments handed to the executable; defaults to `["acp"]`. */
  args?: string[];
  /** Reject in-flight requests when no answer arrives within this many milliseconds. Omit for no timeout. */
  requestTimeoutMs?: number;
  /** Child process environment; defaults to the parent environment. */
  env?: NodeJS.ProcessEnv;
}

/** One answer option the agent offers for a permission request. */
export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
  [key: string]: unknown;
}

/** A `session/request_permission` request the agent sent to the host. */
export interface AcpPermissionRequest {
  /** JSON-RPC request id the host must answer exactly once. */
  requestId: number;
  sessionId: string;
  toolCall: Record<string, unknown>;
  options: AcpPermissionOption[];
}

/** Why and how the agent process ended. */
export interface AcpExitInfo {
  code: number | null;
  signal: string | null;
  /** Buffered stderr output, useful for diagnosing crashes. */
  stderr: string;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string; [key: string]: unknown };
  agentCapabilities?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AcpModelDescriptor {
  name?: string;
  description?: string;
  [key: string]: unknown;
}

export interface AcpConfigOption {
  configId?: string;
  name?: string;
  description?: string;
  currentValue?: unknown;
  options?: { optionId?: string; name?: string; value?: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
}

export interface AcpSessionNewResult {
  sessionId: string;
  models?: { availableModels?: AcpModelDescriptor[]; [key: string]: unknown };
  modes?: { id?: string; name?: string; [key: string]: unknown }[];
  configOptions?: AcpConfigOption[];
  [key: string]: unknown;
}

export type AcpSessionLoadResult = Record<string, unknown>;

/** One session the agent reports for `session/list`; `cwd` may arrive URL-encoded. */
export interface AcpListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: unknown;
  [key: string]: unknown;
}

export type AcpSessionUpdateHandler = (update: Record<string, unknown>, sessionId?: string) => void;
export type AcpPermissionRequestHandler = (request: AcpPermissionRequest) => void;
export type AcpExitHandler = (info: AcpExitInfo) => void;

/**
 * The client surface the session service depends on. Unit tests substitute a
 * fake implementing this interface; production uses {@link AcpClient}.
 */
export interface AcpClientLike {
  initialize(): Promise<AcpInitializeResult>;
  sessionNew(cwd: string): Promise<AcpSessionNewResult>;
  sessionLoad(cwd: string, sessionId: string): Promise<AcpSessionLoadResult>;
  /** Sessions the agent knows about; optional because not every fake or agent build supports `session/list`. */
  sessionList?(): Promise<AcpListedSession[]>;
  sessionPrompt(sessionId: string, text: string): Promise<AcpPromptResult>;
  /** Fire-and-forget `session/cancel` notification; the prompt result arrives as `stopReason: "cancelled"`. */
  sessionCancel(sessionId: string): void;
  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown>;
  /** Answer an open permission request with the chosen option. */
  respondPermission(requestId: number, optionId: string): void;
  /** Answer an open permission request without granting anything. */
  cancelPermission(requestId: number): void;
  onSessionUpdate(handler: AcpSessionUpdateHandler): void;
  onPermissionRequest(handler: AcpPermissionRequestHandler): void;
  onExit(handler: AcpExitHandler): void;
  /** Close stdin, request a graceful exit, and force-kill if the process refuses. */
  close(): Promise<AcpExitInfo>;
}

/** Error carrying the JSON-RPC error code when the agent answered with an error. */
export class AcpError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "AcpError";
    this.code = code;
  }
}

/** Grace period between SIGTERM and SIGKILL in {@link AcpClient.close}. */
const CLOSE_KILL_GRACE_MS = 5_000;
/** Keep the exit diagnostics bounded; crashes can be chatty. */
const MAX_STDERR_LINES = 100;

/**
 * Newline-delimited JSON-RPC 2.0 client for the `agy acp` stdio server.
 *
 * The process is always spawned without a shell and never with
 * `--dangerously-skip-permissions`: permission decisions belong to the host.
 */
export class AcpClient implements AcpClientLike {
  private readonly child: ChildProcess;
  private readonly requestTimeoutMs: number | undefined;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private readonly stderrLines: string[] = [];
  private readonly sessionUpdateHandlers: AcpSessionUpdateHandler[] = [];
  private readonly permissionRequestHandlers: AcpPermissionRequestHandler[] = [];
  private readonly exitHandlers: AcpExitHandler[] = [];
  private exited: AcpExitInfo | undefined;
  private resolveExit: ((info: AcpExitInfo) => void) | undefined;
  private readonly exitPromise = new Promise<AcpExitInfo>((resolve) => {
    this.resolveExit = resolve;
  });

  constructor(options: AcpClientOptions) {
    const command = options.command ?? "agy";
    const args = options.args ?? ["acp"];
    if (args.includes("--dangerously-skip-permissions")) {
      throw new AcpError("Refusing to start agy with --dangerously-skip-permissions; permissions stay with the host");
    }
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: options.env ?? process.env,
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => {
      this.consumeStdout(chunk);
    });
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.captureStderr(chunk);
    });
    this.child.stdin?.on("error", () => {
      // EPIPE while closing or after an unexpected agent exit; exit handling reports it.
    });
    this.child.on("error", (error) => {
      this.setExited({ code: null, signal: null, stderr: appendLine(this.stderrLines, `spawn error: ${error.message}`) });
    });
    this.child.on("exit", (code, signal) => {
      this.setExited({ code, signal, stderr: this.stderrLines.join("\n") });
    });
  }

  async initialize(): Promise<AcpInitializeResult> {
    const result = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    return isRecord(result) ? result : {};
  }

  async sessionNew(cwd: string): Promise<AcpSessionNewResult> {
    const result = await this.request("session/new", { cwd, mcpServers: [] });
    const record = isRecord(result) ? result : {};
    const sessionId = record["sessionId"];
    if (typeof sessionId !== "string" || sessionId === "") throw new AcpError("session/new returned no sessionId");
    return { ...record, sessionId };
  }

  async sessionLoad(cwd: string, sessionId: string): Promise<AcpSessionLoadResult> {
    const result = await this.request("session/load", { cwd, sessionId });
    return isRecord(result) ? result : {};
  }

  async sessionList(): Promise<AcpListedSession[]> {
    const result = await this.request("session/list", {});
    if (!isRecord(result) || !Array.isArray(result["sessions"])) return [];
    const sessions: AcpListedSession[] = [];
    for (const entry of result["sessions"]) {
      if (!isRecord(entry)) continue;
      const sessionId = entry["sessionId"];
      const cwd = entry["cwd"];
      if (typeof sessionId !== "string" || sessionId === "" || typeof cwd !== "string") continue;
      const title = typeof entry["title"] === "string" ? entry["title"] : undefined;
      const updatedAt = typeof entry["updatedAt"] === "string" ? entry["updatedAt"] : undefined;
      sessions.push({
        sessionId,
        cwd,
        ...(title === undefined ? {} : { title }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
      });
    }
    return sessions;
  }

  async sessionPrompt(sessionId: string, text: string): Promise<AcpPromptResult> {
    const result = await this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    return isRecord(result) ? result : {};
  }

  sessionCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return this.request("session/set_config_option", { sessionId, configId, value });
  }

  respondPermission(requestId: number, optionId: string): void {
    this.write({ jsonrpc: "2.0", id: requestId, result: { outcome: { outcome: "selected", optionId } } });
  }

  cancelPermission(requestId: number): void {
    this.write({ jsonrpc: "2.0", id: requestId, result: { outcome: { outcome: "cancelled" } } });
  }

  onSessionUpdate(handler: AcpSessionUpdateHandler): void {
    this.sessionUpdateHandlers.push(handler);
  }

  onPermissionRequest(handler: AcpPermissionRequestHandler): void {
    this.permissionRequestHandlers.push(handler);
  }

  onExit(handler: AcpExitHandler): void {
    this.exitHandlers.push(handler);
    if (this.exited !== undefined) handler(this.exited);
  }

  async close(): Promise<AcpExitInfo> {
    if (this.exited !== undefined) return this.exited;
    try {
      this.child.stdin?.end();
    } catch {
      // The stream may already be gone; the exit path still settles.
    }
    const killTimer = setTimeout(() => {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Already dead.
      }
    }, CLOSE_KILL_GRACE_MS);
    killTimer.unref();
    try {
      return await this.exitPromise;
    } finally {
      clearTimeout(killTimer);
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.exited !== undefined) return Promise.reject(this.exitError());
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = this.requestTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new AcpError(`Timed out waiting for ${method} response`));
          }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    if (this.exited !== undefined) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      // A dead child is reported through exit; drop the message rather than crash the daemon.
    }
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      this.handleMessage(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private captureStderr(chunk: string): void {
    for (const line of chunk.split("\n")) {
      if (line !== "") appendLine(this.stderrLines, line);
    }
    while (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift();
  }

  private handleMessage(raw: string): void {
    const trimmed = raw.trim();
    if (trimmed === "") return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return; // Tolerate non-JSON noise on stdout; the protocol frames on complete JSON lines.
    }
    if (!isRecord(message)) return;
    const record = message;
    const method = typeof record["method"] === "string" ? record["method"] : undefined;
    const id = record["id"];

    if (method !== undefined && (typeof id === "number" || typeof id === "string")) {
      this.handleServerRequest(id, method, record["params"]);
      return;
    }
    if (typeof id === "number" || typeof id === "string") {
      this.settleResponse(id, record);
      return;
    }
    if (method === "session/update") {
      const params = isRecord(record["params"]) ? record["params"] : {};
      const update = isRecord(params["update"]) ? params["update"] : params;
      const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
      for (const handler of this.sessionUpdateHandlers) handler(update, sessionId);
    }
  }

  private handleServerRequest(id: number | string, method: string, params: unknown): void {
    if (method === "session/request_permission" && isRecord(params)) {
      const request = parsePermissionRequest(id, params);
      if (request !== undefined && this.permissionRequestHandlers.length > 0) {
        for (const handler of this.permissionRequestHandlers) handler(request);
        return;
      }
    }
    // Fail closed: without a host decision the agent must not assume approval.
    this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported server request: ${method}` } });
  }

  private settleResponse(id: number | string, record: Record<string, unknown>): void {
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    const error = record["error"];
    if (isRecord(error)) {
      const message = typeof error["message"] === "string" ? error["message"] : "Agent request failed";
      const code = typeof error["code"] === "number" ? error["code"] : undefined;
      pending.reject(new AcpError(message, code));
      return;
    }
    pending.resolve(record["result"]);
  }

  private setExited(info: AcpExitInfo): void {
    if (this.exited !== undefined) return;
    this.exited = info;
    const error = this.exitError();
    for (const pending of this.pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const handler of this.exitHandlers) handler(info);
    this.resolveExit?.(info);
  }

  private exitError(): AcpError {
    const info = this.exited;
    const detail = info === undefined
      ? "exited"
      : `exited (code=${String(info.code)}, signal=${String(info.signal)})${info.stderr === "" ? "" : `; stderr: ${info.stderr}`}`;
    return new AcpError(`agy acp process ${detail}`);
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

function parsePermissionRequest(id: number | string, params: Record<string, unknown>): AcpPermissionRequest | undefined {
  if (typeof id !== "number") return undefined;
  const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
  const toolCall = isRecord(params["toolCall"]) ? params["toolCall"] : {};
  const options = Array.isArray(params["options"])
    ? params["options"].filter(isRecord).flatMap((option): AcpPermissionOption[] => {
        const optionId = typeof option["optionId"] === "string" ? option["optionId"] : undefined;
        if (optionId === undefined) return [];
        return [{ ...option, optionId }];
      })
    : [];
  return { requestId: id, sessionId, toolCall, options };
}

/** Record a stderr diagnostic line and hand it back so callers can use it as a value. */
function appendLine(lines: string[], line: string): string {
  lines.push(line);
  return line;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}