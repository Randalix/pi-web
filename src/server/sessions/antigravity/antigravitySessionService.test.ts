import { describe, expect, it, vi } from "vitest";
import type { GlobalSessionEvent, SessionUiEvent } from "../../../shared/apiTypes.js";
import { SessionEventHub } from "../../realtime/sessionEventHub.js";
import { AntigravitySessionService } from "./antigravitySessionService.js";
import { InMemorySessionBackendRegistry } from "./types.js";
import type {
  AcpClientLike,
  AcpExitInfo,
  AcpInitializeResult,
  AcpListedSession,
  AcpPromptResult,
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSessionUpdateHandler,
  AcpPermissionRequestHandler,
  AcpExitHandler,
} from "./acpClient.js";

/** Scriptable in-memory ACP client; no processes, no quota. */
class FakeAcpClient implements AcpClientLike {
  readonly configOptionCalls: { sessionId: string; configId: string; value: string }[] = [];
  readonly cancelCalls: string[] = [];
  readonly permissionResponses: [number, string][] = [];
  readonly permissionCancels: number[] = [];
  loadCalls: { cwd: string; sessionId: string }[] = [];
  closed = false;
  promptImpl: ((text: string) => Promise<AcpPromptResult>) | undefined;
  sessionListImpl: (() => Promise<AcpListedSession[]>) | undefined;
  /** Emitted as `session/update` notifications during `sessionLoad`, like a real replay. */
  replayUpdates: Record<string, unknown>[] = [];
  /** Returned by `sessionLoad`; real agents report models and config options here. */
  loadResult: Record<string, unknown> = {};

  private readonly updateHandlers: AcpSessionUpdateHandler[] = [];
  private readonly permissionHandlers: AcpPermissionRequestHandler[] = [];
  private readonly exitHandlers: AcpExitHandler[] = [];

  initialize(): Promise<AcpInitializeResult> {
    return Promise.resolve({ protocolVersion: 1, agentInfo: { name: "fake" } });
  }

  sessionNew(): Promise<AcpSessionNewResult> {
    return Promise.resolve({
      sessionId: "acp-session-1",
      models: { availableModels: [{ name: "gemini-low" }, { name: "gemini-high" }] },
      configOptions: [{ configId: "model", currentValue: "gemini-low" }],
    });
  }

  sessionLoad(cwd: string, sessionId: string): Promise<AcpSessionLoadResult> {
    this.loadCalls.push({ cwd, sessionId });
    for (const update of this.replayUpdates) this.emitUpdate(update);
    return Promise.resolve(this.loadResult);
  }

  sessionList(): Promise<AcpListedSession[]> {
    return this.sessionListImpl === undefined ? Promise.resolve([]) : this.sessionListImpl();
  }

  sessionPrompt(_sessionId: string, text: string): Promise<AcpPromptResult> {
    return this.promptImpl === undefined ? Promise.resolve({ stopReason: "end_turn" }) : this.promptImpl(text);
  }

  sessionCancel(sessionId: string): void {
    this.cancelCalls.push(sessionId);
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    this.configOptionCalls.push({ sessionId, configId, value });
    return Promise.resolve({});
  }

  respondPermission(requestId: number, optionId: string): void {
    this.permissionResponses.push([requestId, optionId]);
  }

  cancelPermission(requestId: number): void {
    this.permissionCancels.push(requestId);
  }

  onSessionUpdate(handler: AcpSessionUpdateHandler): void {
    this.updateHandlers.push(handler);
  }

  onPermissionRequest(handler: AcpPermissionRequestHandler): void {
    this.permissionHandlers.push(handler);
  }

  onExit(handler: AcpExitHandler): void {
    this.exitHandlers.push(handler);
  }

  close(): Promise<AcpExitInfo> {
    this.closed = true;
    const info: AcpExitInfo = { code: 0, signal: null, stderr: "" };
    for (const handler of this.exitHandlers) handler(info);
    return Promise.resolve(info);
  }

  emitUpdate(update: Record<string, unknown>): void {
    for (const handler of this.updateHandlers) handler(update, "acp-session-1");
  }

  emitPermission(request: { requestId: number; sessionId: string; toolCall: Record<string, unknown>; options: { optionId: string; name?: string; kind?: string }[] }): void {
    for (const handler of this.permissionHandlers) handler(request);
  }
}

interface CapturedEvent {
  sessionId: string;
  event: SessionUiEvent;
}

function setup(options?: { sessionList?: () => Promise<AcpListedSession[]>; replayUpdates?: Record<string, unknown>[]; loadResult?: Record<string, unknown> }) {
  const registry = new InMemorySessionBackendRegistry();
  const events: CapturedEvent[] = [];
  const globalEvents: GlobalSessionEvent[] = [];
  const hub = new SessionEventHub();
  const publish = hub.publish.bind(hub);
  hub.publish = (sessionId, event) => {
    events.push({ sessionId, event });
    publish(sessionId, event);
  };
  const publishGlobal = hub.publishGlobal.bind(hub);
  hub.publishGlobal = (event) => {
    globalEvents.push(event);
    publishGlobal(event);
  };
  const clients: FakeAcpClient[] = [];
  const service = new AntigravitySessionService({
    eventHub: hub,
    registry,
    clientFactory: () => {
      const client = new FakeAcpClient();
      if (options?.sessionList !== undefined) client.sessionListImpl = options.sessionList;
      if (options?.replayUpdates !== undefined) client.replayUpdates = options.replayUpdates;
      if (options?.loadResult !== undefined) client.loadResult = options.loadResult;
      clients.push(client);
      return client;
    },
  });
  return { registry, events, globalEvents, hub, clients, service };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function firstClient(clients: FakeAcpClient[]): FakeAcpClient {
  const client = clients.at(0);
  if (client === undefined) throw new Error("expected an ACP client");
  return client;
}

async function waitForIdle(service: AntigravitySessionService, sessionId: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const status = await service.status({ id: sessionId, cwd: "/tmp" });
    if (!status.isStreaming) return;
    await settle();
  }
  throw new Error("session never stopped streaming");
}

describe("AntigravitySessionService lifecycle", () => {
  it("starts a session: registry record, session.created, and wire fields", async () => {
    const { registry, globalEvents, clients, service } = setup();

    const session = await service.start("/tmp/project");

    expect(session.backend).toBe("antigravity");
    expect(session.externalSessionId).toBe("acp-session-1");
    expect(session.path).toBe("antigravity://acp-session-1");
    expect(session.persisted).toBe(true);
    expect(clients).toHaveLength(1);
    const records = registry.listByCwd("/tmp/project", "antigravity");
    expect(records).toHaveLength(1);
    expect(records[0]?.id).toBe(session.id);
    expect(globalEvents.some((event) => event.type === "session.created")).toBe(true);
  });

  it("lists registry records mapped to client sessions", async () => {
    const { service } = setup();
    await service.start("/tmp/project");
    await service.start("/tmp/project");

    const sessions = await service.list("/tmp/project");

    expect(sessions).toHaveLength(2);
    expect(sessions.every((session) => session.backend === "antigravity" && session.path.startsWith("antigravity://"))).toBe(true);
  });

  it("applies the default model best-effort after session/new", async () => {
    const { clients } = setup();
    const withDefault = new AntigravitySessionService({
      eventHub: new SessionEventHub(),
      registry: new InMemorySessionBackendRegistry(),
      defaultModel: "gemini-high",
      clientFactory: () => {
        const client = new FakeAcpClient();
        clients.push(client);
        return client;
      },
    });

    const session = await withDefault.start("/tmp/project");
    const status = await withDefault.status({ id: session.id, cwd: "/tmp/project" });

    expect(clients[0]?.configOptionCalls).toEqual([{ sessionId: "acp-session-1", configId: "model", value: "gemini-high" }]);
    expect(status.model?.id).toBe("gemini-high");
  });
});

describe("AntigravitySessionService prompt streaming", () => {
  it("appends the user message, streams deltas, and finalizes the assistant message", async () => {
    const { service, events, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    let release: ((result: AcpPromptResult) => void) | undefined;
    firstClient(clients).promptImpl = () => new Promise((resolve) => {
      release = resolve;
    });

    const prompt = service.prompt(ref, "hello");
    await settle();
    firstClient(clients).emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } });
    firstClient(clients).emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "there" } });
    release?.({ stopReason: "end_turn" });
    await prompt;
    await waitForIdle(service, session.id);

    const types = events.map((captured) => captured.event.type);
    expect(types).toContain("message.append");
    expect(types).toContain("assistant.delta");
    expect(types).toContain("message.end");
    const append = events.find((captured) => captured.event.type === "message.append");
    expect(append?.event).toMatchObject({ message: { role: "user", content: [{ type: "text", text: "hello" }] } });
    const deltaTexts: string[] = [];
    for (const captured of events) {
      if (captured.event.type === "assistant.delta") deltaTexts.push(captured.event.text);
    }
    expect(deltaTexts).toEqual(["Hi ", "there"]);
    const end = events.find((captured) => captured.event.type === "message.end");
    expect(end?.event).toMatchObject({ message: { role: "assistant", content: [{ type: "text", text: "Hi there" }], stopReason: "end_turn" } });

    const snapshot = await service.transcriptSnapshot(ref);
    expect(snapshot.page.total).toBe(2);
    expect(snapshot.partial).toBeNull();
    const status = await service.status(ref);
    expect(status.isStreaming).toBe(false);
    expect(status.messageCount).toBe(2);
  });

  it("exposes the in-flight stream in streamSnapshot while streaming", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    let release: ((result: AcpPromptResult) => void) | undefined;
    firstClient(clients).promptImpl = () => new Promise((resolve) => {
      release = resolve;
    });

    const prompt = service.prompt(ref, "slow");
    await settle();
    firstClient(clients).emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial text" } });

    const snapshot = await service.streamSnapshot(ref);
    expect(snapshot.partial).toEqual({ role: "assistant", content: [{ type: "text", text: "partial text" }] });
    const status = await service.status(ref);
    expect(status.isStreaming).toBe(true);

    release?.({ stopReason: "end_turn" });
    await prompt;
    await waitForIdle(service, session.id);
  });

  it("rejects empty prompts and reports agent failures as session.error", async () => {
    const { service, events, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    await expect(service.prompt(ref, "   ")).rejects.toThrow("Prompt text is required");

    firstClient(clients).promptImpl = () => Promise.reject(new Error("agent exploded"));
    await service.prompt(ref, "boom");
    await waitForIdle(service, session.id);

    expect(events.some((captured) => captured.event.type === "session.error" && captured.event.message === "agent exploded")).toBe(true);
  });
});

describe("AntigravitySessionService discovery", () => {
  it("discovers external sessions for the workspace cwd and ignores other cwds", async () => {
    const { service, registry } = setup({
      sessionList: () => Promise.resolve([
        { sessionId: "ext-1", cwd: "/home/joe/wiki/Coding%20Projects", title: "Pi-Web as New UI Basis", updatedAt: "2026-12-07T23:04:58Z" },
        { sessionId: "ext-2", cwd: "/home/joe/wiki/Coding%20Projects/", title: "Trailing slash" },
        { sessionId: "ext-3", cwd: "/home/joe/other", title: "Elsewhere" },
      ]),
    });

    const sessions = await service.list("/home/joe/wiki/Coding Projects");

    expect(sessions.map((session) => session.id)).toEqual(["ext-1", "ext-2"]);
    const record = registry.get("ext-1");
    expect(record?.backend).toBe("antigravity");
    expect(record?.cwd).toBe("/home/joe/wiki/Coding Projects");
    expect(record?.externalSessionId).toBe("ext-1");
    expect(record?.name).toBe("Pi-Web as New UI Basis");
    expect(record?.modified).toBe("2026-12-07T23:04:58Z");
  });

  it("refreshes a known external session instead of duplicating it", async () => {
    let listed: AcpListedSession[] = [{ sessionId: "acp-session-1", cwd: "/tmp/project", title: "Old title", updatedAt: "2026-01-01T00:00:00Z" }];
    const { service, registry } = setup({ sessionList: () => Promise.resolve(listed) });
    const session = await service.start("/tmp/project");

    listed = [{ sessionId: "acp-session-1", cwd: "/tmp/project", title: "New title", updatedAt: "2099-01-01T00:00:00Z" }];
    const sessions = await service.list("/tmp/project");

    expect(sessions).toHaveLength(1);
    const record = registry.get(session.id);
    expect(record?.name).toBe("New title");
    expect(record?.modified).toBe("2099-01-01T00:00:00Z");
    expect(record?.externalSessionId).toBe("acp-session-1");
  });

  it("survives sessionList failures and still returns registry sessions", async () => {
    const { service, clients } = setup({ sessionList: () => Promise.reject(new Error("agy unreachable")) });
    await service.start("/tmp/project");

    const sessions = await service.list("/tmp/project");

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.externalSessionId).toBe("acp-session-1");
    // The failed discovery client is closed instead of leaked.
    expect(clients.at(-1)?.closed).toBe(true);
  });

  it("listAll merges discovery refreshes across known workspaces and omits archived records", async () => {
    const { service, registry } = setup({
      sessionList: () => Promise.resolve([
        { sessionId: "ext-1", cwd: "/tmp/project", title: "Discovered", updatedAt: "2026-01-02T00:00:00Z" },
      ]),
    });
    const started = await service.start("/tmp/project");

    const sessions = await service.listAll();

    expect(sessions.map((session) => session.id).sort()).toEqual(["ext-1", started.id].sort());
    expect(sessions.every((session) => session.backend === "antigravity" && session.cwd === "/tmp/project")).toBe(true);

    registry.update(started.id, { archived: true, archivedAt: "2026-01-03T00:00:00Z" });
    const afterArchive = await service.listAll();
    expect(afterArchive.map((session) => session.id)).toEqual(["ext-1"]);
  });

  it("listAll discovers sessions across unseen workspaces in a single sessionList call", async () => {
    const sessionList = vi.fn(() => Promise.resolve([
      { sessionId: "ext-a", cwd: "/tmp/alpha", title: "Alpha", updatedAt: "2026-01-02T00:00:00Z" },
      { sessionId: "ext-b", cwd: "/tmp/Coding%20Projects/", title: "Beta", updatedAt: "2026-01-03T00:00:00Z" },
    ]));
    const { service } = setup({ sessionList });

    const sessions = await service.listAll();

    expect(sessionList).toHaveBeenCalledTimes(1);
    expect(sessions.map((session) => [session.id, session.cwd]).sort()).toEqual([
      ["ext-a", "/tmp/alpha"],
      ["ext-b", "/tmp/Coding Projects"],
    ]);
  });

  it("listAll falls back to the registry snapshot when discovery fails", async () => {
    const { service } = setup({ sessionList: () => Promise.reject(new Error("agy unreachable")) });
    await service.start("/tmp/project");

    const sessions = await service.listAll();

    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.externalSessionId).toBe("acp-session-1");
  });
});

describe("AntigravitySessionService history replay", () => {
  it("loads a discovered session's history via session/load replay", async () => {
    const { service, clients } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-1", cwd: "/home/joe/wiki/Coding%20Projects" }]),
      replayUpdates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Remember the codeword ORANGE-19." } },
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Memorizing. " } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
        { sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command", status: "completed", title: "ls -la", rawInput: { command: "ls -la" }, rawOutput: { output: "file.txt" } },
        { sessionUpdate: "session_info_update", title: "Remember" },
      ],
    });
    await service.list("/home/joe/wiki/Coding Projects");
    const ref = { id: "ext-1", cwd: "/home/joe/wiki/Coding Projects" };

    const page = await service.messages(ref);

    expect(page.total).toBe(2);
    expect(page.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "Remember the codeword ORANGE-19." }] });
    expect(page.messages[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Memorizing. " },
        { type: "text", text: "OK" },
        { type: "tool_call", toolCallId: "call-1", toolName: "run_command", status: "completed", title: "ls -la" },
      ],
    });
    expect(clients.at(-1)?.loadCalls).toEqual([{ cwd: "/home/joe/wiki/Coding Projects", sessionId: "ext-1" }]);
  });

  it("captures the loaded session's model from the session/load result for status", async () => {
    const { service } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-3", cwd: "/tmp/project" }]),
      loadResult: {
        models: {
          availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
          currentModelId: "gemini-4-neon-high",
        },
        configOptions: [{ id: "model", currentValue: "gemini-4-neon" }],
      },
      replayUpdates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
      ],
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-3", cwd: "/tmp/project" };
    await service.messages(ref);

    const status = await service.status(ref);
    expect(status.model).toEqual({ provider: "antigravity", id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" });
  });

  it("falls back to the model config option when no current model id is reported", async () => {
    const { service } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-4", cwd: "/tmp/project" }]),
      loadResult: {
        configOptions: [{ id: "model", currentValue: "gemini-4-carbon" }],
      },
      replayUpdates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
      ],
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-4", cwd: "/tmp/project" };
    await service.messages(ref);

    const status = await service.status(ref);
    expect(status.model).toEqual({ provider: "antigravity", id: "gemini-4-carbon" });
  });

  it("does not leak a re-established load replay into the live stream", async () => {
    const { service, events } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-5", cwd: "/tmp/project" }]),
      replayUpdates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old user" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old assistant" } },
      ],
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-5", cwd: "/tmp/project" };
    // First load puts the history into the transcript.
    const firstPage = await service.messages(ref);
    expect(firstPage.total).toBe(2);
    // The agent process goes away; the next prompt re-establishes it, and
    // `session/load` replays the history again. That replay must not leak
    // into the live translator as assistant deltas glued onto the transcript.
    await service.stop(ref);
    events.length = 0;

    await service.prompt(ref, "again");
    await waitForIdle(service, ref.id);

    const deltaTexts = events.flatMap((captured) => captured.event.type === "assistant.delta" ? [captured.event.text] : []);
    expect(deltaTexts).toEqual([]);
    const page = await service.messages(ref);
    expect(page.total).toBe(3);
    expect(page.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "again" }] });
  });

  it("auto-reloads the transcript when an external turn bumps updatedAt", async () => {
    let updatedAt = "2026-12-07T23:00:00Z";
    // The meta-update must stay the last element: a replay ends at the first
    // `session_info_update`, so it may only be appended after the last turn.
    const replayUpdates: Record<string, unknown>[] = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "first question" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer" } },
    ];
    const { service, registry, clients } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-9", cwd: "/tmp/project", updatedAt }]),
      replayUpdates,
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-9", cwd: "/tmp/project" };

    const first = await service.messages(ref);
    expect(first.total).toBe(2);
    const loadClient = clients.at(-1);

    // An external Codeman turn lands while pi-web has the history cached.
    replayUpdates.push(
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "second question" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second answer" } },
      { sessionUpdate: "session_info_update", title: "second" },
    );
    updatedAt = "2026-12-07T23:05:00Z";

    const second = await service.messages(ref);
    expect(second.total).toBe(4);
    // The stale client is replaced by a fresh one that re-ran `session/load`.
    expect(loadClient?.closed).toBe(true);
    const freshClient = clients.at(-1);
    expect(freshClient).not.toBe(loadClient);
    expect(freshClient?.closed).toBe(false);
    // No duplicates: the fresh replay replaced the cached transcript.
    const rendered = second.messages.map((message) => JSON.stringify(message));
    expect(new Set(rendered).size).toBe(4);
    expect((await service.status(ref)).messageCount).toBe(4);
    expect(registry.get("ext-9")?.messageCount).toBe(4);

    // With an unchanged updatedAt no further reload happens.
    const clientsBefore = clients.length;
    const third = await service.messages(ref);
    expect(third.total).toBe(4);
    expect(clients).toHaveLength(clientsBefore);
    expect(registry.get("ext-9")?.modified).toBe("2026-12-07T23:05:00Z");
  });

  it("still builds history when the replay ends without a meta-update", async () => {
    const { service } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-2", cwd: "/tmp/project" }]),
      replayUpdates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
      ],
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-2", cwd: "/tmp/project" };

    const page = await service.messages(ref);

    expect(page.total).toBe(2);
    expect(page.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "hello" }] });
    expect(page.messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "hi" }] });
  });
});

describe("AntigravitySessionService permissions", () => {
  const permissionRequest = {
    requestId: 42,
    sessionId: "acp-session-1",
    toolCall: { name: "run_command", title: "rm -rf junk", status: "pending", args: { CommandLine: "rm -rf junk" } },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  };

  it("opens a confirm dialog and answers it with the matching option", async () => {
    const { service, events, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    firstClient(clients).emitPermission(permissionRequest);

    const openedEvent = events.find((captured) => captured.event.type === "dialog.opened")?.event;
    if (openedEvent?.type !== "dialog.opened") throw new Error("expected a dialog.opened event");
    const dialog = openedEvent.dialog;
    expect(dialog.kind).toBe("confirm");
    expect(dialog.title).toBe("rm -rf junk");
    const status = await service.status(ref);
    expect(status.pendingDialogs?.map((pending) => pending.dialogId)).toEqual([dialog.dialogId]);

    const response = await service.answerDialog(ref, dialog.dialogId, true);

    expect(response.result).toBe("closed");
    expect(response.outcome?.reason).toBe("answered");
    expect(clients[0]?.permissionResponses).toEqual([[42, "allow"]]);
    expect(events.some((captured) => captured.event.type === "dialog.closed" && captured.event.reason === "answered")).toBe(true);
    expect((await service.status(ref)).pendingDialogs ?? []).toEqual([]);
  });

  it("cancels a dialog through cancelPermission and answers stale dialogs as stale", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    firstClient(clients).emitPermission(permissionRequest);
    const status = await service.status(ref);
    const dialogId = status.pendingDialogs?.[0]?.dialogId ?? "";

    const response = await service.cancelDialog(ref, dialogId);

    expect(response.result).toBe("closed");
    expect(response.outcome?.reason).toBe("cancelled");
    expect(clients[0]?.permissionCancels).toEqual([42]);

    const stale = await service.cancelDialog(ref, dialogId);
    expect(stale.result).toBe("stale");
    expect(stale.outcome).toBeUndefined();
  });

  it("maps a select dialog answer by option label", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    firstClient(clients).emitPermission({
      ...permissionRequest,
      requestId: 43,
      options: [
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    const status = await service.status(ref);
    const dialog = status.pendingDialogs?.[0];
    expect(dialog?.kind).toBe("select");

    await service.answerDialog(ref, dialog?.dialogId ?? "", "Allow once");

    expect(clients[0]?.permissionResponses).toEqual([[43, "allow_once"]]);
  });
});

describe("AntigravitySessionService ask bridge", () => {
  it("answers a pending ask_question as a follow-up prompt", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    const prompts: string[] = [];
    firstClient(clients).promptImpl = (text) => {
      prompts.push(text);
      return Promise.resolve<AcpPromptResult>({ stopReason: "end_turn" });
    };
    firstClient(clients).emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "ask-1",
      name: "ask_question",
      args: { questions: [{ question: "Which color?", options: ["Red", "Blue"] }] },
      status: "pending",
    });

    await service.submitAsk(ref, "ask-1", { answers: [{ id: "0", values: ["Red"] }] });
    await waitForIdle(service, session.id);

    expect(prompts).toEqual(["Which color?: Red"]);
  });

  it("rejects unknown ask ids", async () => {
    const { service } = setup();
    const session = await service.start("/tmp/project");

    await expect(service.submitAsk({ id: session.id, cwd: "/tmp/project" }, "nope", { answers: [] })).rejects.toThrow("Ask not found");
  });
});

describe("AntigravitySessionService session management", () => {
  it("aborts through session/cancel, not process termination", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");

    await service.abort({ id: session.id, cwd: "/tmp/project" });

    expect(clients[0]?.cancelCalls).toEqual(["acp-session-1"]);
    expect(clients[0]?.closed).toBe(false);
  });

  it("stops the client process but keeps the registry record", async () => {
    const { service, registry, clients } = setup();
    const session = await service.start("/tmp/project");

    await service.stop({ id: session.id, cwd: "/tmp/project" });

    expect(clients[0]?.closed).toBe(true);
    expect(registry.get(session.id)?.externalSessionId).toBe("acp-session-1");
  });

  it("resumes lazily with session/load after the client is gone", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };
    await service.stop(ref);

    await service.prompt(ref, "after resume");
    await waitForIdle(service, session.id);

    expect(clients).toHaveLength(2);
    expect(clients[1]?.loadCalls).toEqual([{ cwd: "/tmp/project", sessionId: "acp-session-1" }]);
  });

  it("names, archives, and restores sessions in the registry", async () => {
    const { service, registry, globalEvents } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    await service.setSessionName(ref, "  Research  ");
    expect(registry.get(session.id)?.name).toBe("Research");
    expect(globalEvents.some((event) => event.type === "session.name" && event.name === "Research")).toBe(true);

    await service.archive(ref);
    expect(registry.get(session.id)?.archived).toBe(true);
    expect(registry.get(session.id)?.archivedAt).toBeDefined();

    await service.restore(ref);
    expect(registry.get(session.id)?.archived).toBe(false);
    expect(registry.get(session.id)?.archivedAt).toBeUndefined();
  });

  it("serves models from session/new and switches them via set_config_option", async () => {
    const { service, clients } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    const models = await service.availableModels(ref);
    expect(models.map((model) => model.id)).toEqual(["gemini-low", "gemini-high"]);
    const catalog = await service.modelCatalog(ref);
    expect(catalog.scope).toBe("all");
    expect(catalog.models.every((entry) => entry.enabled)).toBe(true);

    const status = await service.setModel(ref, "antigravity", "gemini-high");
    expect(clients[0]?.configOptionCalls).toEqual([{ sessionId: "acp-session-1", configId: "model", value: "gemini-high" }]);
    expect(status.model?.id).toBe("gemini-high");

    await expect(service.setModel(ref, "antigravity", "nope")).rejects.toThrow("Model unavailable: nope");
  });

  it("maps modelId descriptors to picker ids and keeps name as the display label", async () => {
    const { service, clients } = setup({
      sessionList: () => Promise.resolve([{ sessionId: "ext-7", cwd: "/tmp/project" }]),
      loadResult: {
        models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] },
      },
    });
    await service.list("/tmp/project");
    const ref = { id: "ext-7", cwd: "/tmp/project" };
    await service.messages(ref);

    const models = await service.availableModels(ref);
    expect(models).toEqual([{ id: "gemini-4-neon", name: "Gemini 4 Neon" }]);

    const status = await service.setModel(ref, "antigravity", "gemini-4-neon");
    expect(clients.at(-1)?.configOptionCalls).toEqual([{ sessionId: "ext-7", configId: "model", value: "gemini-4-neon" }]);
    expect(status.model).toEqual({ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon" });

    await expect(service.setModel(ref, "antigravity", "Gemini 4 Neon")).rejects.toThrow("Model unavailable: Gemini 4 Neon");
  });

  it("returns undefined media and consistent empty snapshots", async () => {
    const { service } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    expect(await service.media(ref, "m1")).toBeUndefined();
    expect(await service.availableThinkingLevels(ref)).toEqual([]);
    expect(await service.commands(ref)).toEqual([]);
    expect(await service.getSessionDefaults(ref)).toEqual({});
    expect(await service.setSessionDefaults(ref, { modelId: "x" })).toEqual({ defaultModel: "x" });
  });
});

describe("AntigravitySessionService degradation", () => {
  it("degrades Pi-only read methods to no-ops with fresh status", async () => {
    const { service } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    const cleared = await service.clearQueue(ref);
    expect(cleared.sessionId).toBe(session.id);
    const cycled = await service.cycleModel(ref, "forward");
    expect(cycled.sessionId).toBe(session.id);
    expect((await service.cycleThinkingLevel(ref)).sessionId).toBe(session.id);
  });

  it("rejects unsupported mutations with plain Errors (HTTP 400 at the route layer)", async () => {
    const { service } = setup();
    const session = await service.start("/tmp/project");
    const ref = { id: session.id, cwd: "/tmp/project" };

    await expect(service.mutateQueueMessage(ref, { action: "remove", index: 0, expectedQueue: [] })).rejects.toThrow(/not supported|Pi-only/);
    await expect(service.setModelEnabled(ref, "p", "m", true)).rejects.toThrow(/Pi-only/);
    await expect(service.setModelScope(ref, "all")).rejects.toThrow(/Pi-only/);
    await expect(service.setThinkingLevel(ref, "high")).rejects.toThrow(/not supported/);
    await expect(service.saveAttachments(ref, [])).rejects.toThrow(/not supported/);
    await expect(service.shell(ref, "ls")).rejects.toThrow(/terminal/);
    await expect(service.runCommand(ref, "/x")).rejects.toThrow(/not supported/);
    await expect(service.respondToCommand(ref, "r", "v")).rejects.toThrow(/not supported/);
    await expect(service.navigateTree(ref, { targetId: "entry-1", expectedLeafId: null, summary: { mode: "none" } })).rejects.toThrow(/not supported/);
    await expect(service.forkFromTree(ref, { entryId: "entry-1", expectedLeafId: null })).rejects.toThrow(/not supported/);
    await expect(service.archiveTree(ref)).rejects.toThrow(/not supported/);
    await expect(service.detachParent(ref)).rejects.toThrow(/not supported/);
  });

  it("throws Session not found for unknown refs", async () => {
    const { service } = setup();

    await expect(service.status({ id: "missing", cwd: "/tmp" })).rejects.toThrow("Session not found");
  });

  it("shutdown closes every running client", async () => {
    const { service, clients } = setup();
    await service.start("/tmp/project");
    await service.start("/tmp/other");

    await service.shutdown();

    expect(clients.every((client) => client.closed)).toBe(true);
  });
});