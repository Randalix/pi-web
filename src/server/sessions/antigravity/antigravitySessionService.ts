import { randomUUID } from "node:crypto";
import type {
  AskUserSubmission,
  ExtensionDialogAnswer,
  ExtensionDialogCloseReason,
  ExtensionDialogCloseResponse,
  PendingExtensionDialog,
  SavedPromptAttachment,
  SessionBulkArchiveResponse,
  SessionBulkDeleteArchivedResponse,
  SessionBulkMutationRef,
  SessionDefaults,
  SessionDefaultsUpdate,
  SessionModel,
  SessionModelCatalogResponse,
  SessionModelScopeMode,
  SessionNotificationCatalogSnapshot,
  SessionQueueMessageMutation,
  SessionNotificationDismissAllRequest,
  SessionNotificationDismissRequest,
  SessionNotificationInboxSnapshot,
  SessionUnreadAcknowledgeRequest,
  SessionUnreadCatalogSnapshot,
} from "../../../shared/apiTypes.js";
import type {
  ClientArchiveSessionsResponse,
  ClientCommand,
  ClientCommandResult,
  ClientMessagePage,
  ClientSession,
  ClientSessionCleanupExecuteResponse,
  ClientSessionCleanupPreviewResponse,
  ClientSessionModel,
  ClientSessionStatus,
  ClientSessionTreeForkRequest,
  ClientSessionTreeForkResult,
  ClientSessionTreeNavigateRequest,
  ClientSessionTreeNavigateResult,
  ClientThinkingLevel,
  SessionStreamSnapshot,
  SessionTranscriptSnapshot,
} from "../../types.js";
import type { SessionRouteRef, SessionRouteService } from "../sessionService.js";
import type { NormalizedSessionCleanupRequest } from "../sessionCleanup.js";
import type { SessionMedia } from "../sessionMediaIndex.js";
import type { SessionEventHub } from "../../realtime/sessionEventHub.js";
import {
  AcpClient,
  type AcpClientLike,
  type AcpExitInfo,
  type AcpListedSession,
  type AcpModelDescriptor,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  type AcpSessionNewResult,
} from "./acpClient.js";
import { AcpEventTranslator, AcpHistoryReplay, type AcpUsageTokens } from "./acpEventTranslator.js";
import type { SessionBackendRecord, SessionBackendRegistryLike } from "./types.js";

export interface AntigravitySessionServiceOptions {
  eventHub: SessionEventHub;
  registry: SessionBackendRegistryLike;
  /** Executable that serves the ACP protocol; defaults to `agy`. */
  agyCommand?: string;
  /** Arguments for the executable; defaults to `["acp"]`. */
  agyArgs?: string[];
  /** Model applied best-effort right after `session/new`. */
  defaultModel?: string;
  /** Discover the agent's existing sessions for a workspace in `list`; default `true`. */
  discoverExternalSessions?: boolean;
  /** Builds the ACP client; unit tests substitute fakes. */
  clientFactory?: (options: { cwd: string }) => AcpClientLike;
  now?: () => Date;
}

interface PendingAsk {
  toolCallId: string;
  questions: unknown[];
  askedAt: string;
}

interface PendingPermission {
  dialog: PendingExtensionDialog;
  requestId: number;
  options: AcpPermissionOption[];
  allowOptionId: string | undefined;
  rejectOptionId: string | undefined;
}

interface AntigravitySessionState {
  id: string;
  cwd: string;
  externalSessionId: string;
  translator: AcpEventTranslator;
  transcript: unknown[];
  tokens: AcpUsageTokens;
  isStreaming: boolean;
  model: SessionModel | undefined;
  models: AcpModelDescriptor[];
  pendingDialogs: PendingPermission[];
  pendingAsks: Map<string, PendingAsk>;
  client: AcpClientLike | undefined;
  stopping: boolean;
  /** Sessions started in this process have nothing to replay; discovered sessions load history lazily. */
  historyLoaded: boolean;
  /** Registry `modified` at the last `session/load` replay; a newer value means an external turn landed. */
  historyLoadedModified: string | undefined;
  replay: AcpHistoryReplay | undefined;
  replaySettle: (() => void) | undefined;
}

const DEFAULT_PROMPT_PAGE_LIMIT = 50;
const MAX_PROMPT_PAGE_LIMIT = 500;
/** Reuse the discovery client this long before closing and recreating it. */
const DISCOVERY_CACHE_TTL_MS = 5_000;
/** Wait this long for a `session/load` replay when no meta-update ends it. */
const HISTORY_REPLAY_SETTLE_MS = 500;

/**
 * PI WEB `SessionRouteService` backed by the Antigravity `agy acp` stdio
 * protocol. Session identity is a PI WEB UUID; the ACP conversation id lives
 * in the backend registry as `externalSessionId` and backs both lazy
 * `session/load` resume and the terminal escape hatch.
 *
 * Pi-only features degrade explicitly: no-ops return fresh status, and
 * unsupported mutations throw a plain `Error` that the route layer turns into
 * an HTTP 400, matching `piSessionService` conventions.
 */
export class AntigravitySessionService implements SessionRouteService {
  private readonly options: AntigravitySessionServiceOptions;
  private readonly states = new Map<string, AntigravitySessionState>();
  private discoveryClient: AcpClientLike | undefined;
  private discoveryExpiresAt = 0;

  constructor(options: AntigravitySessionServiceOptions) {
    this.options = options;
  }

  // ---------------------------------------------------------------- lifecycle

  /** Close every running agent process; registry records survive for resume. */
  async shutdown(): Promise<void> {
    const clients = [...this.states.values()].flatMap((state) => {
      const client = state.client;
      state.client = undefined;
      state.stopping = true;
      return client === undefined ? [] : [client];
    });
    this.states.clear();
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    await this.closeDiscoveryClient();
  }

  // ------------------------------------------------------------ required API

  async list(cwd: string): Promise<ClientSession[]> {
    await this.discoverIntoRegistry(cwd);
    return this.options.registry.listByCwd(cwd, "antigravity").map((record) => toClientSession(record));
  }

  /**
   * Every unarchived Antigravity session across all workspaces. Uses a single
   * best-effort `session/list` discovery refresh (5 s client cache) so even
   * workspaces never opened in PI WEB yet are surfaced; a discovery failure
   * degrades to the registry snapshot instead of failing the whole listing.
   */
  async listAll(): Promise<ClientSession[]> {
    const seedCwd = this.options.registry.listAll("antigravity")[0]?.cwd ?? process.cwd();
    try {
      const listed = await this.discoveredSessions(seedCwd);
      this.upsertDiscoveredSessions(listed);
    } catch {
      // Discovery never gates the answer; the registry below still serves.
    }
    return this.options.registry.listAll("antigravity")
      .filter((record) => record.archived !== true)
      .map((record) => toClientSession(record));
  }

  async start(cwd: string): Promise<ClientSession> {
    const id = randomUUID();
    const client = this.createClient(cwd, id);
    await client.initialize();
    const created = await client.sessionNew(cwd);
    const nowIso = this.now().toISOString();
    const record: SessionBackendRecord = {
      id,
      backend: "antigravity",
      cwd,
      externalSessionId: created.sessionId,
      created: nowIso,
      modified: nowIso,
    };
    this.options.registry.upsert(record);
    const state = this.createState(record, created);
    this.wireClient(state, client);
    state.client = client;
    if (this.options.defaultModel !== undefined) {
      try {
        await client.setConfigOption(created.sessionId, "model", this.options.defaultModel);
        state.model = { provider: "antigravity", id: this.options.defaultModel, name: this.options.defaultModel };
      } catch {
        // A rejected default model must not block session creation; the picker still shows the agent's models.
      }
    }
    const session = toClientSession(record);
    this.options.eventHub.publishGlobal({ type: "session.created", session });
    return session;
  }

  async messages(ref: SessionRouteRef, page?: { before?: number; limit?: number }): Promise<ClientMessagePage> {
    const state = this.stateFor(ref);
    if (!state.historyLoaded && state.transcript.length === 0) {
      await this.loadHistory(state);
    } else if (state.historyLoadedModified !== undefined && !state.isStreaming) {
      await this.refreshStaleHistory(state);
    }
    const total = state.transcript.length;
    const limit = clampPageLimit(page?.limit);
    const end = page?.before === undefined ? total : Math.min(Math.max(page.before, 0), total);
    const start = Math.max(0, end - limit);
    return { messages: state.transcript.slice(start, end), start, total };
  }

  media(_ref: SessionRouteRef, _mediaId: string): Promise<SessionMedia | undefined> {
    return Promise.resolve(undefined);
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async status(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    const state = this.stateFor(ref);
    return this.buildStatus(state);
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async streamSnapshot(ref: SessionRouteRef): Promise<SessionStreamSnapshot> {
    const state = this.stateFor(ref);
    return { seq: this.options.eventHub.currentSeq(state.id), partial: state.translator.snapshot() };
  }

  async transcriptSnapshot(ref: SessionRouteRef, page?: { limit?: number }): Promise<SessionTranscriptSnapshot> {
    const state = this.stateFor(ref);
    const snapshot = await this.streamSnapshot(ref);
    return {
      ...snapshot,
      page: await this.messages(ref, page?.limit === undefined ? {} : { limit: page.limit }),
      status: this.buildStatus(state),
    };
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async availableModels(ref: SessionRouteRef): Promise<ClientSessionModel[]> {
    const state = this.stateFor(ref);
    return state.models.flatMap((model): ClientSessionModel[] => {
      const id = modelPickerId(model);
      if (id === undefined) return [];
      const name = nonEmptyString(model.name)
        ?? (typeof model.description === "string" && model.description !== "" ? model.description : id);
      return [{ id, name }];
    });
  }

  async modelCatalog(ref: SessionRouteRef): Promise<SessionModelCatalogResponse> {
    const models = await this.availableModels(ref);
    return {
      models: models.flatMap((model): SessionModelCatalogResponse["models"] => {
        const id = model.id;
        return id === undefined ? [] : [{ provider: "antigravity", id, ...(model.name === undefined ? {} : { name: model.name }), enabled: true }];
      }),
      scope: "all",
    };
  }

  async setModel(ref: SessionRouteRef, _provider: string, modelId: string): Promise<ClientSessionStatus> {
    const state = this.stateFor(ref);
    if (state.models.length > 0 && !state.models.some((model) => modelPickerId(model) === modelId)) {
      throw new Error(`Model unavailable: ${modelId}`);
    }
    const client = await this.ensureClient(state, state.client === undefined);
    await client.setConfigOption(state.externalSessionId, "model", modelId);
    const match = state.models.find((model) => modelPickerId(model) === modelId);
    const displayName = nonEmptyString(match?.name);
    state.model = { provider: "antigravity", id: modelId, ...(displayName === undefined ? { name: modelId } : { name: displayName }) };
    this.emitStatus(state);
    return this.buildStatus(state);
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async setSessionName(ref: SessionRouteRef, name: unknown): Promise<void> {
    if (typeof name !== "string" || name.trim() === "") throw new Error("Session name must be a non-empty string");
    const state = this.stateFor(ref);
    this.options.registry.update(state.id, { name: name.trim() });
    this.options.eventHub.publishGlobal({ type: "session.name", sessionId: state.id, name: name.trim() });
  }

  async prompt(ref: SessionRouteRef, text: unknown, _streamingBehavior?: unknown, attachments?: unknown): Promise<void> {
    if (typeof text !== "string" || text.trim() === "") throw new Error("Prompt text is required");
    if (Array.isArray(attachments) && attachments.length > 0) {
      throw new Error("Prompt attachments are not supported for Antigravity sessions");
    }
    const state = this.stateFor(ref);
    const record = this.requireRecord(state.id);
    if (record.archived === true) throw new Error("Archived session not found");
    // A discovered session keeps its remote history; load it before the first live turn.
    if (!state.historyLoaded && state.transcript.length === 0) await this.loadHistory(state);
    const client = state.client ?? await this.ensureClient(state, true);

    const nowIso = this.now().toISOString();
    const userMessage = { role: "user", content: [{ type: "text", text }] };
    state.transcript.push(userMessage);
    this.options.eventHub.publish(state.id, { type: "message.append", message: userMessage });
    state.isStreaming = true;
    this.options.registry.update(state.id, {
      modified: nowIso,
      messageCount: (record.messageCount ?? 0) + 1,
      ...(record.firstMessage === undefined || record.firstMessage === "" ? { firstMessage: text } : {}),
    });
    this.emitStatus(state);
    void this.runPromptTurn(state, client, text);
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async abort(ref: SessionRouteRef): Promise<void> {
    const state = this.stateFor(ref);
    state.client?.sessionCancel(state.externalSessionId);
  }

  async stop(ref: SessionRouteRef): Promise<void> {
    const state = this.stateFor(ref);
    const client = state.client;
    state.client = undefined;
    state.stopping = true;
    if (client !== undefined) await client.close();
    this.closePendingDialogs(state, "session-ended");
    if (state.isStreaming) {
      state.isStreaming = false;
      this.emitStatus(state);
    }
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async archive(ref: SessionRouteRef): Promise<void> {
    const state = this.stateFor(ref);
    this.options.registry.update(state.id, { archived: true, archivedAt: this.now().toISOString() });
  }

  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async restore(ref: SessionRouteRef): Promise<void> {
    const state = this.stateFor(ref);
    const { archivedAt: _archivedAt, ...record } = this.requireRecord(state.id);
    this.options.registry.upsert({ ...record, archived: false });
  }

  async reload(ref: SessionRouteRef): Promise<void> {
    const state = this.stateFor(ref);
    state.historyLoaded = false;
    state.historyLoadedModified = undefined;
    const client = state.client;
    state.client = undefined;
    state.stopping = false;
    if (client !== undefined) await client.close().catch(() => undefined);
    state.transcript = [];
    state.translator.reset();
    await this.loadHistory(state);
    this.emitStatus(state);
  }

  // ------------------------------------------------- permissions (dialogs)

  async answerDialog(ref: SessionRouteRef, dialogId: string, value: ExtensionDialogAnswer): Promise<ExtensionDialogCloseResponse> {
    const state = this.stateFor(ref);
    const pending = state.pendingDialogs.find((candidate) => candidate.dialog.dialogId === dialogId);
    if (pending === undefined) return { result: "stale", sessionStatus: await this.status(ref) };
    const optionId = this.resolvePermissionOption(pending, value);
    state.client?.respondPermission(pending.requestId, optionId);
    state.pendingDialogs.splice(state.pendingDialogs.indexOf(pending), 1);
    this.options.eventHub.publish(state.id, { type: "dialog.closed", dialogId, reason: "answered", answer: value });
    return {
      result: "closed",
      outcome: { dialogId, reason: "answered", answer: value, askedAt: pending.dialog.askedAt, closedAt: this.now().toISOString() },
      sessionStatus: this.buildStatus(state),
    };
  }

  async cancelDialog(ref: SessionRouteRef, dialogId: string): Promise<ExtensionDialogCloseResponse> {
    const state = this.stateFor(ref);
    const pending = state.pendingDialogs.find((candidate) => candidate.dialog.dialogId === dialogId);
    if (pending === undefined) return { result: "stale", sessionStatus: await this.status(ref) };
    state.client?.cancelPermission(pending.requestId);
    state.pendingDialogs.splice(state.pendingDialogs.indexOf(pending), 1);
    this.options.eventHub.publish(state.id, { type: "dialog.closed", dialogId, reason: "cancelled" });
    return {
      result: "closed",
      outcome: { dialogId, reason: "cancelled", askedAt: pending.dialog.askedAt, closedAt: this.now().toISOString() },
      sessionStatus: this.buildStatus(state),
    };
  }

  // ------------------------------------------------------- ask bridge

  /** Answer a pending `ask_question` by sending the answers as a follow-up prompt. */
  async submitAsk(ref: SessionRouteRef, askId: string, submission: AskUserSubmission): Promise<ClientSessionStatus> {
    const state = this.stateFor(ref);
    const ask = state.pendingAsks.get(askId);
    if (ask === undefined) throw new Error("Ask not found");
    state.pendingAsks.delete(askId);
    await this.prompt(ref, formatAskAnswers(ask.questions, submission));
    return this.buildStatus(state);
  }

  /** Forget a pending `ask_question`; the agent keeps waiting until the next prompt. */
  // oxlint-disable-next-line typescript/require-await -- Promise-shaped route API; validation failures reject rather than throw synchronously.
  async cancelAsk(ref: SessionRouteRef, askId: string): Promise<ClientSessionStatus> {
    const state = this.stateFor(ref);
    state.pendingAsks.delete(askId);
    return this.buildStatus(state);
  }

  // -------------------------------------------- graceful degradation (Pi-only)

  clearQueue(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    return this.status(ref);
  }

  mutateQueueMessage(_ref: SessionRouteRef, _mutation: SessionQueueMessageMutation): Promise<ClientSessionStatus> {
    return Promise.reject(new Error("Queue actions are not supported for Antigravity sessions"));
  }

  dismissWarning(_ref: SessionRouteRef, dismissId: string): Promise<ClientSessionStatus> {
    return Promise.reject(new Error(`Unknown session warning dismiss id: ${dismissId}`));
  }

  getSessionDefaults(_ref: SessionRouteRef): Promise<SessionDefaults> {
    return Promise.resolve({});
  }

  /** No defaults are persisted; echo the update in the `SessionDefaults` shape the Pi backend uses. */
  setSessionDefaults(_ref: SessionRouteRef, defaults: SessionDefaultsUpdate): Promise<SessionDefaults> {
    return Promise.resolve({
      ...(defaults.provider === undefined ? {} : { defaultProvider: defaults.provider }),
      ...(defaults.modelId === undefined ? {} : { defaultModel: defaults.modelId }),
      ...(defaults.thinkingLevel === undefined ? {} : { defaultThinkingLevel: defaults.thinkingLevel }),
    });
  }

  setModelEnabled(_ref: SessionRouteRef, _provider: string, _modelId: string, _enabled: boolean): Promise<SessionModelCatalogResponse> {
    return Promise.reject(new Error("Model scope is a Pi-only feature"));
  }

  setModelScope(_ref: SessionRouteRef, _mode: SessionModelScopeMode): Promise<SessionModelCatalogResponse> {
    return Promise.reject(new Error("Model scope is a Pi-only feature"));
  }

  cycleModel(ref: SessionRouteRef, _direction: "forward" | "backward"): Promise<ClientSessionStatus> {
    return this.status(ref);
  }

  availableThinkingLevels(_ref: SessionRouteRef): Promise<ClientThinkingLevel[]> {
    return Promise.resolve([]);
  }

  setThinkingLevel(_ref: SessionRouteRef, _level: string): Promise<ClientSessionStatus> {
    return Promise.reject(new Error("Thinking levels are not supported for Antigravity sessions"));
  }

  cycleThinkingLevel(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    return this.status(ref);
  }

  commands(_ref: SessionRouteRef): Promise<ClientCommand[]> {
    return Promise.resolve([]);
  }

  saveAttachments(_ref: SessionRouteRef, _attachments: unknown, _folder?: string): Promise<SavedPromptAttachment[]> {
    return Promise.reject(new Error("Prompt attachments are not supported for Antigravity sessions"));
  }

  shell(_ref: SessionRouteRef, _text: string): Promise<void> {
    return Promise.reject(new Error("Shell execution is not supported for Antigravity sessions; use the workspace terminal"));
  }

  runCommand(_ref: SessionRouteRef, _text: string): Promise<ClientCommandResult> {
    return Promise.reject(new Error("Slash commands are not supported for Antigravity sessions"));
  }

  respondToCommand(_ref: SessionRouteRef, _requestId: string, _value: string): Promise<ClientCommandResult> {
    return Promise.reject(new Error("Slash commands are not supported for Antigravity sessions"));
  }

  navigateTree(_ref: SessionRouteRef, _request: ClientSessionTreeNavigateRequest): Promise<ClientSessionTreeNavigateResult> {
    return Promise.reject(new Error("Session trees are not supported for Antigravity sessions"));
  }

  forkFromTree(_ref: SessionRouteRef, _request: ClientSessionTreeForkRequest): Promise<ClientSessionTreeForkResult> {
    return Promise.reject(new Error("Session trees are not supported for Antigravity sessions"));
  }

  archiveTree(_ref: SessionRouteRef): Promise<ClientArchiveSessionsResponse> {
    return Promise.reject(new Error("Session trees are not supported for Antigravity sessions"));
  }

  detachParent(_ref: SessionRouteRef): Promise<void> {
    return Promise.reject(new Error("Subsessions are not supported for Antigravity sessions"));
  }

  // ------------------------------------------- daemon/host-owned (not ours)

  notificationCatalog(): Promise<SessionNotificationCatalogSnapshot> {
    return Promise.reject(new Error("Session notifications are owned by the session daemon"));
  }

  unreadCatalog(): Promise<SessionUnreadCatalogSnapshot> {
    return Promise.reject(new Error("Unread state is owned by the session daemon"));
  }

  markUnread(_sessionId: string, _cwd: string): Promise<SessionUnreadCatalogSnapshot> {
    return Promise.reject(new Error("Unread state is owned by the session daemon"));
  }

  acknowledgeUnread(_sessionId: string, _request: SessionUnreadAcknowledgeRequest): Promise<SessionUnreadCatalogSnapshot> {
    return Promise.reject(new Error("Unread state is owned by the session daemon"));
  }

  notificationInbox(_ref: SessionRouteRef): Promise<SessionNotificationInboxSnapshot> {
    return Promise.reject(new Error("Session notifications are owned by the session daemon"));
  }

  dismissNotification(_ref: SessionRouteRef, _request: Omit<SessionNotificationDismissRequest, "cwd">): Promise<SessionNotificationInboxSnapshot> {
    return Promise.reject(new Error("Session notifications are owned by the session daemon"));
  }

  dismissAllNotifications(_ref: SessionRouteRef, _request: Omit<SessionNotificationDismissAllRequest, "cwd">): Promise<SessionNotificationInboxSnapshot> {
    return Promise.reject(new Error("Session notifications are owned by the session daemon"));
  }

  cleanupPreview(_request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupPreviewResponse> {
    return Promise.reject(new Error("Session cleanup is owned by the session daemon"));
  }

  cleanup(_request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupExecuteResponse> {
    return Promise.reject(new Error("Session cleanup is owned by the session daemon"));
  }

  archiveMany(_refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkArchiveResponse> {
    return Promise.reject(new Error("Bulk archive operations are owned by the session daemon"));
  }

  deleteArchivedMany(_refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkDeleteArchivedResponse> {
    return Promise.reject(new Error("Bulk delete operations are owned by the session daemon"));
  }

  // ------------------------------------------------------------- internals

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Register sessions the agent reports for this workspace; discovery failures never surface. */
  private async discoverIntoRegistry(cwd: string): Promise<void> {
    const listed = await this.discoveredSessions(cwd);
    this.upsertDiscoveredSessions(listed, cwd);
  }

  private upsertDiscoveredSessions(listed: readonly AcpListedSession[], filterCwd?: string): void {
    const nowIso = this.now().toISOString();
    for (const session of listed) {
      if (filterCwd !== undefined && !sameWorkspaceCwd(session.cwd, filterCwd)) continue;
      const targetCwd = filterCwd ?? stripTrailingSlash(decodeURIComponentSafe(session.cwd));
      if (targetCwd === "") continue;
      const existing = this.options.registry.listAll("antigravity")
        .find((record) => record.id === session.sessionId || record.externalSessionId === session.sessionId);
      if (existing === undefined) {
        this.options.registry.upsert({
          id: session.sessionId,
          backend: "antigravity",
          cwd: targetCwd,
          externalSessionId: session.sessionId,
          ...(session.title === undefined || session.title === "" ? {} : { name: session.title }),
          created: session.updatedAt ?? nowIso,
          modified: session.updatedAt ?? nowIso,
        });
        continue;
      }
      const patch: Partial<Omit<SessionBackendRecord, "id" | "backend">> = {};
      if (session.updatedAt !== undefined && session.updatedAt > existing.modified) patch.modified = session.updatedAt;
      if (session.title !== undefined && session.title !== "" && existing.name === undefined) patch.name = session.title;
      if (Object.keys(patch).length > 0) this.options.registry.update(existing.id, patch);
    }
  }

  /** `session/list` results via a short-lived discovery client; any failure yields an empty list. */
  private async discoveredSessions(cwd: string): Promise<AcpListedSession[]> {
    if (this.options.discoverExternalSessions === false) return [];
    const now = Date.now();
    let client = this.discoveryClient;
    if (client === undefined || now >= this.discoveryExpiresAt) {
      await this.closeDiscoveryClient();
      const candidate = this.createClient(cwd);
      try {
        await candidate.initialize();
      } catch {
        await candidate.close().catch(() => undefined);
        return [];
      }
      this.discoveryClient = candidate;
      this.discoveryExpiresAt = now + DISCOVERY_CACHE_TTL_MS;
      client = candidate;
    }
    if (client.sessionList === undefined) return [];
    try {
      return await client.sessionList();
    } catch {
      await this.closeDiscoveryClient();
      return [];
    }
  }

  private async closeDiscoveryClient(): Promise<void> {
    const client = this.discoveryClient;
    this.discoveryClient = undefined;
    this.discoveryExpiresAt = 0;
    if (client !== undefined) await client.close().catch(() => undefined);
  }

  private createClient(cwd: string, sessionId?: string): AcpClientLike {
    if (this.options.clientFactory !== undefined) return this.options.clientFactory({ cwd });
    return new AcpClient({
      cwd,
      env: {
        ...process.env,
        PI_WEB_SESSION_CWD: cwd,
        ...(sessionId === undefined ? {} : { PI_WEB_SESSION_ID: sessionId }),
      },
      ...(this.options.agyCommand === undefined ? {} : { command: this.options.agyCommand }),
      ...(this.options.agyArgs === undefined ? {} : { args: this.options.agyArgs }),
    });
  }

  private createState(record: SessionBackendRecord, created?: AcpSessionNewResult): AntigravitySessionState {
    const existing = this.states.get(record.id);
    if (existing !== undefined) return existing;
    const info = sessionModelInfo(created);
    const state: AntigravitySessionState = {
      id: record.id,
      cwd: record.cwd,
      externalSessionId: record.externalSessionId,
      translator: new AcpEventTranslator(),
      transcript: [],
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      isStreaming: false,
      model: info.model
        ?? (this.options.defaultModel === undefined
          ? undefined
          : { provider: "antigravity", id: this.options.defaultModel, name: this.options.defaultModel }),
      models: info.models,
      pendingDialogs: [],
      pendingAsks: new Map(),
      client: undefined,
      stopping: false,
      historyLoaded: created !== undefined,
      historyLoadedModified: undefined,
      replay: undefined,
      replaySettle: undefined,
    };
    this.states.set(record.id, state);
    return state;
  }

  /** State for a ref, creating an empty one when the daemon restarted without a live client. */
  private stateFor(ref: SessionRouteRef): AntigravitySessionState {
    const record = this.registryRecord(ref.id);
    return this.createState(record);
  }

  private registryRecord(id: string): SessionBackendRecord {
    const record = this.options.registry.get(id);
    if (record?.backend !== "antigravity") throw new Error("Session not found");
    return record;
  }

  private requireRecord(id: string): SessionBackendRecord {
    return this.registryRecord(id);
  }

  private wireClient(state: AntigravitySessionState, client: AcpClientLike): void {
    client.onSessionUpdate((update) => {
      this.handleSessionUpdate(state, update);
    });
    client.onPermissionRequest((request) => {
      this.handlePermissionRequest(state, request);
    });
    client.onExit((info) => {
      this.handleClientExit(state, client, info);
    });
  }

  /** Load a discovered session's history once, via `session/load` replay. Failures leave it empty. */
  private async loadHistory(state: AntigravitySessionState): Promise<void> {
    state.historyLoaded = true;
    const replay = new AcpHistoryReplay();
    state.replay = replay;
    try {
      await this.ensureClient(state, true);
    } catch {
      // History stays empty when the agent cannot be reached; the session still works.
      state.replay = undefined;
      return;
    }
    // Updates may already have arrived (and ended the replay) during `session/load`.
    if (!replay.ended) await this.collectReplay(state);
    state.replay = undefined;
    state.replaySettle = undefined;
    const messages = replay.finish();
    state.historyLoadedModified = this.options.registry.get(state.id)?.modified;
    if (messages.length === 0) return;
    state.transcript.push(...messages);
    const record = this.options.registry.get(state.id);
    if (record !== undefined) {
      this.options.registry.update(state.id, { messageCount: state.transcript.length });
    }
  }

  /**
   * Auto-refresh the cached transcript when an external writer (Codeman, a
   * terminal resume) changed the session: pull a newer `modified` from the
   * cached `session/list` and re-run `session/load` when it advanced.
   */
  private async refreshStaleHistory(state: AntigravitySessionState): Promise<void> {
    const loaded = state.historyLoadedModified;
    if (loaded === undefined) return;
    const external = await this.refreshExternalModified({ id: state.id, cwd: state.cwd });
    if (external === undefined || external <= loaded) return;
    await this.reloadTranscript(state, external);
  }

  /**
   * Pull a newer `modified` for one session from the cached `session/list`.
   * Returns the agent's `updatedAt` when it advanced past the registry; local
   * prompt turns never count, only what the agent reports externally.
   */
  private async refreshExternalModified(ref: SessionRouteRef): Promise<string | undefined> {
    if (this.options.discoverExternalSessions === false) return undefined;
    const record = this.options.registry.get(ref.id);
    if (record === undefined) return undefined;
    let listed: AcpListedSession[];
    try {
      listed = await this.discoveredSessions(ref.cwd);
    } catch {
      return undefined;
    }
    const match = listed.find((session) => session.sessionId === ref.id || session.sessionId === record.externalSessionId);
    if (match?.updatedAt === undefined || match.updatedAt <= record.modified) return undefined;
    this.options.registry.update(ref.id, { modified: match.updatedAt });
    return match.updatedAt;
  }

  /**
   * Re-fetch the transcript via `session/load` after an external turn: the
   * fresh replay replaces the cached transcript without duplicates. When the
   * agent cannot be reached the cache stays and the next call retries.
   */
  private async reloadTranscript(state: AntigravitySessionState, externalModified: string): Promise<void> {
    const client = state.client;
    state.client = undefined;
    state.stopping = false;
    if (client !== undefined) await client.close().catch(() => undefined);
    const replay = new AcpHistoryReplay();
    state.replay = replay;
    let messages: Record<string, unknown>[];
    try {
      await this.ensureClient(state, true);
      // Updates may already have arrived (and ended the replay) during `session/load`.
      if (!replay.ended) await this.collectReplay(state);
      messages = replay.finish();
    } catch {
      return;
    } finally {
      state.replay = undefined;
      state.replaySettle = undefined;
    }
    state.transcript = messages;
    state.translator.reset();
    state.historyLoadedModified = externalModified;
    // A local turn may have advanced `modified` further while the reload ran; keep the newer value.
    const record = this.options.registry.get(state.id);
    const modified = record !== undefined && record.modified > externalModified ? record.modified : externalModified;
    this.options.registry.update(state.id, { modified, messageCount: messages.length });
    this.emitStatus(state);
  }

  /** Wait for the replay end signal or the settle timeout, whichever comes first. */
  private collectReplay(state: AntigravitySessionState): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.replaySettle = undefined;
        resolve();
      }, HISTORY_REPLAY_SETTLE_MS);
      state.replaySettle = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Return the live client, starting one and resuming via `session/load` when needed. */
  private async ensureClient(state: AntigravitySessionState, load: boolean): Promise<AcpClientLike> {
    if (state.client !== undefined) return state.client;
    const client = this.createClient(state.cwd, state.id);
    this.wireClient(state, client);
    try {
      await client.initialize();
      state.client = client;
      if (load) {
        // `session/load` replays the history as `session/update` notifications.
        // A caller that owns a replay sink (`loadHistory`) receives them; when
        // re-establishing a client for an already-loaded session they must not
        // leak into the live translator as assistant deltas, so a throwaway
        // sink absorbs and discards them.
        const absorbing = state.replay === undefined;
        if (absorbing) state.replay = new AcpHistoryReplay();
        try {
          this.applyLoadedSessionInfo(state, await client.sessionLoad(state.cwd, state.externalSessionId));
        } finally {
          if (absorbing) state.replay = undefined;
        }
      }
    } catch (error) {
      state.client = undefined;
      await client.close().catch(() => undefined);
      throw error;
    }
    return client;
  }

  /**
   * Capture the agent's current model and model catalog from a `session/load`
   * result so discovered sessions report their model instead of "no model".
   * The agent is the source of truth for a resumed session; a missing or
   * unrecognized value keeps whatever state the session already has.
   */
  private applyLoadedSessionInfo(state: AntigravitySessionState, loaded: unknown): void {
    const info = sessionModelInfo(loaded);
    if (info.model !== undefined) state.model = info.model;
    if (state.models.length === 0) state.models = info.models;
  }

  private async runPromptTurn(state: AntigravitySessionState, client: AcpClientLike, text: string): Promise<void> {
    try {
      const result = await client.sessionPrompt(state.externalSessionId, text);
      const stopReason = typeof result.stopReason === "string" ? result.stopReason : undefined;
      const usage = extractTurnUsage(result.usage);
      if (usage !== undefined) {
        state.tokens = usage;
      }
      const assistantMessage = state.translator.finalize(stopReason);
      if (assistantMessage !== undefined) state.transcript.push(assistantMessage);
      this.options.eventHub.publish(state.id, {
        type: "message.end",
        ...(assistantMessage === undefined ? {} : { message: assistantMessage }),
      });
      state.isStreaming = false;
      const record = this.options.registry.get(state.id);
      if (record !== undefined) {
        this.options.registry.update(state.id, {
          modified: this.now().toISOString(),
          messageCount: (record.messageCount ?? 0) + (assistantMessage === undefined ? 0 : 1),
        });
      }
      this.emitStatus(state);
    } catch (error) {
      state.isStreaming = false;
      state.translator.reset();
      this.options.eventHub.publish(state.id, {
        type: "session.error",
        message: error instanceof Error ? error.message : String(error),
      });
      this.emitStatus(state);
    }
  }

  private handleSessionUpdate(state: AntigravitySessionState, update: Record<string, unknown>): void {
    const replay = state.replay;
    if (replay !== undefined) {
      if (replay.handle(update)) {
        state.replay = undefined;
        const settle = state.replaySettle;
        state.replaySettle = undefined;
        settle?.();
      }
      return;
    }
    const translation = state.translator.handleUpdate(update);
    for (const event of translation.events) this.options.eventHub.publish(state.id, event);
    if (translation.usage !== undefined) {
      state.tokens = translation.usage;
      this.emitStatus(state);
    }
    if (translation.ask?.phase === "opened") {
      state.pendingAsks.set(translation.ask.toolCallId, {
        toolCallId: translation.ask.toolCallId,
        questions: translation.ask.questions,
        askedAt: this.now().toISOString(),
      });
    } else if (translation.ask?.phase === "closed") {
      state.pendingAsks.delete(translation.ask.toolCallId);
    }
  }

  /** Project an ACP `session/request_permission` onto a PI WEB pending dialog. */
  private handlePermissionRequest(state: AntigravitySessionState, request: AcpPermissionRequest): void {
    const toolName = typeof request.toolCall["name"] === "string" ? request.toolCall["name"] : "tool";
    const titleText = typeof request.toolCall["title"] === "string" && request.toolCall["title"] !== ""
      ? request.toolCall["title"]
      : `${toolName} permission`;
    const allowOption = request.options.find((option) => option.kind?.startsWith("allow") === true);
    const rejectOption = request.options.find((option) => option.kind?.startsWith("reject") === true);
    const dialog: PendingExtensionDialog = request.options.length === 2 && allowOption !== undefined && rejectOption !== undefined
      ? {
          dialogId: randomUUID(),
          kind: "confirm",
          title: titleText,
          message: `${toolName}: ${permissionSummary(request)}`,
          askedAt: this.now().toISOString(),
          runScoped: true,
        }
      : {
          dialogId: randomUUID(),
          kind: "select",
          title: titleText,
          options: request.options.map((option) => option.name ?? option.optionId),
          askedAt: this.now().toISOString(),
          runScoped: true,
        };
    state.pendingDialogs.push({
      dialog,
      requestId: request.requestId,
      options: request.options,
      allowOptionId: allowOption?.optionId,
      rejectOptionId: rejectOption?.optionId,
    });
    this.options.eventHub.publish(state.id, { type: "dialog.opened", dialog });
    this.emitStatus(state);
  }

  private resolvePermissionOption(pending: PendingPermission, value: ExtensionDialogAnswer): string {
    if (pending.dialog.kind === "confirm") {
      const fallback = pending.options[0]?.optionId;
      if (value === true) return pending.allowOptionId ?? fallback ?? "";
      return pending.rejectOptionId ?? pending.options.at(-1)?.optionId ?? fallback ?? "";
    }
    const label = String(value);
    const match = pending.options.find((option) => option.optionId === label || (option.name ?? option.optionId) === label);
    if (match === undefined) throw new Error(`Dialog option not found: ${label}`);
    return match.optionId;
  }

  private handleClientExit(state: AntigravitySessionState, client: AcpClientLike, info: AcpExitInfo): void {
    if (state.client !== client) return;
    state.client = undefined;
    this.closePendingDialogs(state, "session-ended");
    if (state.isStreaming) {
      state.isStreaming = false;
      if (!state.stopping) {
        this.options.eventHub.publish(state.id, {
          type: "session.error",
          message: `Antigravity agent process ended unexpectedly (${info.stderr === "" ? `code ${String(info.code)}` : info.stderr})`,
        });
      }
      this.emitStatus(state);
    }
  }

  private closePendingDialogs(state: AntigravitySessionState, reason: ExtensionDialogCloseReason): void {
    for (const pending of state.pendingDialogs) {
      this.options.eventHub.publish(state.id, { type: "dialog.closed", dialogId: pending.dialog.dialogId, reason });
    }
    state.pendingDialogs = [];
  }

  private buildStatus(state: AntigravitySessionState): ClientSessionStatus {
    const record = this.options.registry.get(state.id);
    return {
      sessionId: state.id,
      persisted: true,
      ...(state.model === undefined ? {} : { model: state.model }),
      isStreaming: state.isStreaming,
      isCompacting: false,
      isBashRunning: false,
      pendingMessageCount: 0,
      queuedMessages: [],
      messageCount: record?.messageCount ?? 0,
      tokens: { ...state.tokens },
      cost: 0,
      ...(state.pendingDialogs.length > 0 ? { pendingDialogs: state.pendingDialogs.map((pending) => pending.dialog) } : {}),
    };
  }

  private emitStatus(state: AntigravitySessionState): void {
    const status = this.buildStatus(state);
    this.options.eventHub.publish(state.id, { type: "status.update", status });
    this.options.eventHub.publishGlobal({ type: "status.update", status });
  }
}

function toClientSession(record: SessionBackendRecord): ClientSession {
  return {
    id: record.id,
    cwd: record.cwd,
    path: `antigravity://${record.externalSessionId}`,
    backend: "antigravity",
    externalSessionId: record.externalSessionId,
    ...(record.name === undefined ? {} : { name: record.name }),
    created: record.created,
    modified: record.modified,
    messageCount: record.messageCount ?? 0,
    firstMessage: record.firstMessage ?? "",
    persisted: true,
    ...(record.archived === true ? { archived: true } : {}),
    ...(record.archivedAt === undefined ? {} : { archivedAt: record.archivedAt }),
  };
}

function permissionSummary(request: AcpPermissionRequest): string {
  const title = typeof request.toolCall["title"] === "string" ? request.toolCall["title"] : "";
  if (title !== "") return title;
  const args = request.toolCall["args"];
  if (isRecord(args)) {
    for (const key of ["CommandLine", "command", "path", "Path"]) {
      const value = args[key];
      if (typeof value === "string") return value;
    }
  }
  return typeof request.toolCall["name"] === "string" ? request.toolCall["name"] : "tool";
}

/**
 * The current model and model catalog from a `session/new` or `session/load`
 * result. The agent reports the active model as `models.currentModelId` or as
 * the `currentValue` of the `model` config option (keyed `id` or `configId`
 * across builds); the catalog is `models.availableModels`, whose descriptors
 * carry `modelId` plus a display `name`.
 */
function sessionModelInfo(result: unknown): { model: SessionModel | undefined; models: AcpModelDescriptor[] } {
  const record = isRecord(result) ? result : {};
  const modelsRecord = isRecord(record["models"]) ? record["models"] : {};
  const models = Array.isArray(modelsRecord["availableModels"])
    ? modelsRecord["availableModels"].filter(isRecord)
    : [];
  const configOptions = Array.isArray(record["configOptions"]) ? record["configOptions"].filter(isRecord) : [];
  const modelOption = configOptions.find((option) => option["id"] === "model" || option["configId"] === "model");
  const configValue = modelOption === undefined ? undefined : modelOption["currentValue"];
  const current = nonEmptyString(modelsRecord["currentModelId"]) ?? nonEmptyString(configValue);
  if (current === undefined) return { model: undefined, models };
  const currentModel = models.find((model) => model["modelId"] === current || model["name"] === current);
  const displayName = currentModel === undefined ? undefined : currentModel["name"];
  return {
    model: { provider: "antigravity", id: current, ...(typeof displayName === "string" && displayName !== "" ? { name: displayName } : {}) },
    models,
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Technical id of a model descriptor: `modelId` first, then `id`, then `name` as last fallback. */
function modelPickerId(model: AcpModelDescriptor): string | undefined {
  return nonEmptyString(model["modelId"]) ?? nonEmptyString(model["id"]) ?? nonEmptyString(model.name);
}

/** Turn-final `usage` may arrive snake_case or camelCase; ignore anything unrecognizable. */
function extractTurnUsage(usage: unknown): AcpUsageTokens | undefined {
  if (!isRecord(usage)) return undefined;
  const input = numberOr(usage["input_tokens"] ?? usage["inputTokens"] ?? usage["input"], 0);
  const output = numberOr(usage["output_tokens"] ?? usage["outputTokens"] ?? usage["output"], 0);
  if (input === 0 && output === 0) return undefined;
  return {
    input,
    output,
    cacheRead: numberOr(usage["cache_read_tokens"] ?? usage["cacheReadTokens"] ?? usage["cacheRead"] ?? usage["cache_read"], 0),
    cacheWrite: numberOr(usage["cache_write_tokens"] ?? usage["cacheWriteTokens"] ?? usage["cacheWrite"] ?? usage["cache_write"], 0),
    total: numberOr(usage["total_tokens"] ?? usage["totalTokens"] ?? usage["total"], input + output),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Render an ask submission as follow-up prompt text the agent can consume. */
function formatAskAnswers(questions: unknown[], submission: AskUserSubmission): string {
  const lines: string[] = [];
  submission.answers.forEach((answer, index) => {
    const question = questions[index];
    const rawQuestion = isRecord(question) ? question["question"] : undefined;
    const questionText = typeof rawQuestion === "string" ? rawQuestion : `Question ${String(index + 1)}`;
    const answerText = answer.otherText ?? answer.values.join(", ");
    if (answerText !== "") lines.push(`${questionText}: ${answerText}`);
  });
  if (lines.length === 0) throw new Error("Ask submission requires at least one answer");
  return lines.join("\n");
}

function clampPageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_PROMPT_PAGE_LIMIT;
  return Math.min(Math.floor(limit), MAX_PROMPT_PAGE_LIMIT);
}

/** `session/list` may URL-encode `cwd`; decode defensively and ignore trailing slashes. */
function sameWorkspaceCwd(listed: string, workspace: string): boolean {
  return stripTrailingSlash(decodeURIComponentSafe(listed)) === stripTrailingSlash(workspace);
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}