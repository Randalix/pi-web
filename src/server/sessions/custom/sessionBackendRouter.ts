import type {
  AskUserSubmission,
  ExtensionDialogAnswer,
  ExtensionDialogCloseResponse,
  McpAuthServersResponse,
  OAuthFlowState,
  SavedPromptAttachment,
  SessionBackend,
  SessionBulkArchiveResponse,
  SessionBulkDeleteArchivedResponse,
  SessionBulkMutationRef,
  SessionDefaults,
  SessionDefaultsUpdate,
  SessionModelCatalogResponse,
  SessionModelScopeMode,
  SessionNotificationCatalogSnapshot,
  SessionNotificationDismissAllRequest,
  SessionNotificationDismissRequest,
  SessionNotificationInboxSnapshot,
  SessionQueueMessageMutation,
  SessionRef,
  SessionStreamSnapshot,
  SessionTranscriptSnapshot,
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
} from "../../types.js";
import type { NormalizedSessionCleanupRequest } from "../sessionCleanup.js";
import type { SessionMedia } from "../sessionMediaIndex.js";
import type { SessionRouteRef, SessionRouteService } from "../sessionService.js";
import type { McpAuthFlowService } from "../mcpAuthFlowService.js";
import type { SessionBackendRegistryLike } from "./sessionBackendRegistry.js";

/**
 * Shape of the MCP-auth contract in `mcpAuthRoutes.ts`. The interface there is
 * module-private, so it is mirrored here structurally; keeping the two in sync
 * is a merge-time concern (both branches derive from the same upstream file).
 */
export interface McpAuthRouteServiceLike {
  mcpAuthServers(ref: SessionRef): Promise<McpAuthServersResponse>;
  startMcpAuth(ref: SessionRef, mode: "login" | "logout", serverName?: string): Promise<OAuthFlowState>;
  mcpAuthFlows: Pick<McpAuthFlowService, "get" | "respond" | "cancel">;
}

/** The Pi backend as the router needs it: routing contract plus MCP auth. */
export type SessionBackendRouterPiService = SessionRouteService & McpAuthRouteServiceLike;

export type ForeignSessionBackend = Exclude<SessionBackend, "pi">;

/** Fixed iteration order for delegate fan-out (delegates is a Partial record). */
const FOREIGN_SESSION_BACKENDS: readonly ForeignSessionBackend[] = ["antigravity", "claude"];

/**
 * Stable daemon identity marker for foreign sessions' empty notification
 * inboxes. Foreign sessions never live in the Pi notification store, so their
 * inbox is always empty; the marker keeps dismiss echoes and client-side
 * staleness guards consistent without inventing a Pi store identity.
 */
const FOREIGN_NOTIFICATIONS_DAEMON_INSTANCE_ID = "foreign-session-backend";

/** A foreign backend's route surface; shutdown is optional (only daemons have one). */
export type SessionBackendDelegate = SessionRouteService & { shutdown?: () => Promise<void> | void };

export interface SessionBackendRouterOptions {
  pi: SessionBackendRouterPiService;
  delegates?: Partial<Record<ForeignSessionBackend, SessionBackendDelegate>>;
  registry: SessionBackendRegistryLike;
  /**
   * Non-fatal delegate failures (e.g. a `list` error from one foreign backend)
   * are reported here instead of failing the whole request. Defaults to
   * console.warn; injected for tests.
   */
  onDelegateError?: (backend: ForeignSessionBackend, error: unknown) => void;
}

/**
 * Routes every session-scoped HTTP/WS operation to the backend that owns the
 * session. Ownership is decided by the {@link SessionBackendRegistry}: a record
 * means a foreign backend (delegated), an absent record means Pi (the default).
 * Pi stays the fallback so sessions predating this router keep working.
 */
export class SessionBackendRouter implements SessionRouteService, McpAuthRouteServiceLike {
  private readonly pi: SessionBackendRouterPiService;
  private readonly delegates: Partial<Record<ForeignSessionBackend, SessionBackendDelegate>>;
  private readonly registry: SessionBackendRegistryLike;
  private readonly onDelegateError: (backend: ForeignSessionBackend, error: unknown) => void;

  mcpAuthFlows: Pick<McpAuthFlowService, "get" | "respond" | "cancel">;

  constructor(options: SessionBackendRouterOptions) {
    this.pi = options.pi;
    this.delegates = options.delegates ?? {};
    this.registry = options.registry;
    this.onDelegateError = options.onDelegateError ?? ((backend, error) => { console.warn(`[session-backend-router] ${backend} delegate failed`, error); });
    this.mcpAuthFlows = options.pi.mcpAuthFlows;
  }

  // --- Construction -------------------------------------------------------

  async start(cwd: string, options?: { startupToken?: string; backend?: SessionBackend }): Promise<ClientSession> {
    const backend = options?.backend;
    if (backend === undefined || backend === "pi") return this.pi.start(cwd, options);
    return this.delegateFor(backend).start(cwd, options);
  }

  // --- Listing ------------------------------------------------------------

  /**
   * Pi plus every registered delegate, merged and sorted newest-first. A Pi
   * failure propagates (Pi is the primary listing); a failing foreign delegate
   * is reported via `onDelegateError` and dropped, never fatal to Pi.
   */
  async list(cwd: string): Promise<ClientSession[]> {
    const sessions = await this.pi.list(cwd);
    for (const backend of FOREIGN_SESSION_BACKENDS) {
      const delegate = this.delegates[backend];
      if (delegate === undefined) continue;
      try {
        sessions.push(...await delegate.list(cwd));
      } catch (error) {
        this.onDelegateError(backend, error);
      }
    }
    return sessions.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
  }

  // --- Ref-routed operations ----------------------------------------------

  messages(ref: SessionRouteRef, page?: { before?: number; limit?: number }): Promise<ClientMessagePage> {
    return this.routeRef(ref, (service) => service.messages(ref, page));
  }

  media(ref: SessionRouteRef, mediaId: string): Promise<SessionMedia | undefined> {
    return this.routeRef(ref, (service) => service.media(ref, mediaId));
  }

  status(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.status(ref));
  }

  streamSnapshot(ref: SessionRouteRef): Promise<SessionStreamSnapshot> {
    return this.routeRef(ref, (service) => service.streamSnapshot(ref));
  }

  transcriptSnapshot(ref: SessionRouteRef, page?: { limit?: number }): Promise<SessionTranscriptSnapshot> {
    return this.routeRef(ref, (service) => service.transcriptSnapshot(ref, page));
  }

  clearQueue(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.clearQueue(ref));
  }

  mutateQueueMessage(ref: SessionRouteRef, mutation: SessionQueueMessageMutation): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.mutateQueueMessage(ref, mutation));
  }

  submitAsk(ref: SessionRouteRef, askId: string, submission: AskUserSubmission): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.submitAsk(ref, askId, submission));
  }

  cancelAsk(ref: SessionRouteRef, askId: string): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.cancelAsk(ref, askId));
  }

  answerDialog(ref: SessionRouteRef, dialogId: string, value: ExtensionDialogAnswer): Promise<ExtensionDialogCloseResponse> {
    return this.routeRef(ref, (service) => service.answerDialog(ref, dialogId, value));
  }

  cancelDialog(ref: SessionRouteRef, dialogId: string): Promise<ExtensionDialogCloseResponse> {
    return this.routeRef(ref, (service) => service.cancelDialog(ref, dialogId));
  }

  dismissWarning(ref: SessionRouteRef, dismissId: string): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.dismissWarning(ref, dismissId));
  }

  getSessionDefaults(ref: SessionRouteRef): Promise<SessionDefaults> {
    return this.routeRef(ref, (service) => service.getSessionDefaults(ref));
  }

  setSessionDefaults(ref: SessionRouteRef, defaults: SessionDefaultsUpdate): Promise<SessionDefaults> {
    return this.routeRef(ref, (service) => service.setSessionDefaults(ref, defaults));
  }

  availableModels(ref: SessionRouteRef): Promise<ClientSessionModel[]> {
    return this.routeRef(ref, (service) => service.availableModels(ref));
  }

  modelCatalog(ref: SessionRouteRef): Promise<SessionModelCatalogResponse> {
    return this.routeRef(ref, (service) => service.modelCatalog(ref));
  }

  setModel(ref: SessionRouteRef, provider: string, modelId: string): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.setModel(ref, provider, modelId));
  }

  setModelEnabled(ref: SessionRouteRef, provider: string, modelId: string, enabled: boolean): Promise<SessionModelCatalogResponse> {
    return this.routeRef(ref, (service) => service.setModelEnabled(ref, provider, modelId, enabled));
  }

  setModelScope(ref: SessionRouteRef, mode: SessionModelScopeMode): Promise<SessionModelCatalogResponse> {
    return this.routeRef(ref, (service) => service.setModelScope(ref, mode));
  }

  cycleModel(ref: SessionRouteRef, direction: "forward" | "backward"): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.cycleModel(ref, direction));
  }

  availableThinkingLevels(ref: SessionRouteRef): Promise<ClientThinkingLevel[]> {
    return this.routeRef(ref, (service) => service.availableThinkingLevels(ref));
  }

  setThinkingLevel(ref: SessionRouteRef, level: string): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.setThinkingLevel(ref, level));
  }

  cycleThinkingLevel(ref: SessionRouteRef): Promise<ClientSessionStatus> {
    return this.routeRef(ref, (service) => service.cycleThinkingLevel(ref));
  }

  async setSessionName(ref: SessionRouteRef, name: unknown): Promise<void> {
    await this.routeRef(ref, (service) => service.setSessionName(ref, name));
  }

  commands(ref: SessionRouteRef): Promise<ClientCommand[]> {
    return this.routeRef(ref, (service) => service.commands(ref));
  }

  async prompt(ref: SessionRouteRef, text: unknown, streamingBehavior?: unknown, attachments?: unknown): Promise<void> {
    await this.routeRef(ref, (service) => service.prompt(ref, text, streamingBehavior, attachments));
  }

  saveAttachments(ref: SessionRouteRef, attachments: unknown, folder?: string): Promise<SavedPromptAttachment[]> {
    return this.routeRef(ref, (service) => service.saveAttachments(ref, attachments, folder));
  }

  shell(ref: SessionRouteRef, text: string): Promise<void> {
    return this.routeRef(ref, (service) => service.shell(ref, text));
  }

  runCommand(ref: SessionRouteRef, text: string): Promise<ClientCommandResult> {
    return this.routeRef(ref, (service) => service.runCommand(ref, text));
  }

  respondToCommand(ref: SessionRouteRef, requestId: string, value: string): Promise<ClientCommandResult> {
    return this.routeRef(ref, (service) => service.respondToCommand(ref, requestId, value));
  }

  navigateTree(ref: SessionRouteRef, request: ClientSessionTreeNavigateRequest): Promise<ClientSessionTreeNavigateResult> {
    return this.routeRef(ref, (service) => service.navigateTree(ref, request));
  }

  forkFromTree(ref: SessionRouteRef, request: ClientSessionTreeForkRequest): Promise<ClientSessionTreeForkResult> {
    return this.routeRef(ref, (service) => service.forkFromTree(ref, request));
  }

  async abort(ref: SessionRouteRef): Promise<void> {
    await this.routeRef(ref, (service) => service.abort(ref));
  }

  stop(ref: SessionRouteRef): void | Promise<void> {
    const backend = this.foreignBackend(ref);
    if (backend !== undefined) return this.delegateFor(backend).stop(ref);
    return this.pi.stop(ref);
  }

  async archive(ref: SessionRouteRef): Promise<void> {
    await this.routeRef(ref, (service) => service.archive(ref));
  }

  archiveTree(ref: SessionRouteRef): Promise<ClientArchiveSessionsResponse> {
    return this.routeRef(ref, (service) => service.archiveTree(ref));
  }

  async restore(ref: SessionRouteRef): Promise<void> {
    await this.routeRef(ref, (service) => service.restore(ref));
  }

  async reload(ref: SessionRouteRef): Promise<void> {
    await this.routeRef(ref, (service) => service.reload(ref));
  }

  async detachParent(ref: SessionRouteRef): Promise<void> {
    await this.routeRef(ref, (service) => service.detachParent(ref));
  }

  // --- Bulk operations: partition by backend -------------------------------

  async archiveMany(refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkArchiveResponse> {
    const groups = this.partitionByBackend(refs);
    const archivedSessionIds: string[] = [];
    const failures: SessionBulkArchiveResponse["failures"] = [];
    for (const [backend, group] of groups) {
      try {
        const service = backend === "pi" ? this.pi : this.delegateFor(backend);
        const response = await service.archiveMany(group);
        archivedSessionIds.push(...response.archivedSessionIds);
        failures.push(...response.failures);
      } catch (error) {
        for (const ref of group) failures.push({ sessionId: ref.id, error: errorMessage(error) });
      }
    }
    return { archived: true, archivedSessionIds, failures, generatedAt: new Date().toISOString() };
  }

  async deleteArchivedMany(refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkDeleteArchivedResponse> {
    const groups = this.partitionByBackend(refs);
    const deletedSessionIds: string[] = [];
    const failures: SessionBulkDeleteArchivedResponse["failures"] = [];
    for (const [backend, group] of groups) {
      try {
        const service = backend === "pi" ? this.pi : this.delegateFor(backend);
        const response = await service.deleteArchivedMany(group);
        deletedSessionIds.push(...response.deletedSessionIds);
        failures.push(...response.failures);
      } catch (error) {
        for (const ref of group) failures.push({ sessionId: ref.id, error: errorMessage(error) });
      }
    }
    return { deleted: true, deletedSessionIds, failures, generatedAt: new Date().toISOString() };
  }

  // --- Host-level operations: always Pi ------------------------------------

  notificationCatalog(): SessionNotificationCatalogSnapshot | Promise<SessionNotificationCatalogSnapshot> {
    return this.pi.notificationCatalog();
  }

  unreadCatalog(): Promise<SessionUnreadCatalogSnapshot> {
    return this.pi.unreadCatalog();
  }

  markUnread(sessionId: string, cwd: string): Promise<SessionUnreadCatalogSnapshot> {
    return this.pi.markUnread(sessionId, cwd);
  }

  acknowledgeUnread(sessionId: string, request: SessionUnreadAcknowledgeRequest): Promise<SessionUnreadCatalogSnapshot> {
    return this.pi.acknowledgeUnread(sessionId, request);
  }

  notificationInbox(ref: SessionRouteRef): SessionNotificationInboxSnapshot | Promise<SessionNotificationInboxSnapshot> {
    if (this.foreignBackend(ref) !== undefined) return emptyForeignNotificationInbox(ref);
    return this.pi.notificationInbox(ref);
  }

  dismissNotification(ref: SessionRouteRef, request: Omit<SessionNotificationDismissRequest, "cwd">): SessionNotificationInboxSnapshot | Promise<SessionNotificationInboxSnapshot> {
    // A foreign session has no notifications to dismiss; the empty snapshot
    // keeps the client's inbox view consistent instead of surfacing a 404.
    if (this.foreignBackend(ref) !== undefined) return emptyForeignNotificationInbox(ref);
    return this.pi.dismissNotification(ref, request);
  }

  dismissAllNotifications(ref: SessionRouteRef, request: Omit<SessionNotificationDismissAllRequest, "cwd">): SessionNotificationInboxSnapshot | Promise<SessionNotificationInboxSnapshot> {
    if (this.foreignBackend(ref) !== undefined) return emptyForeignNotificationInbox(ref);
    return this.pi.dismissAllNotifications(ref, request);
  }

  cleanupPreview(request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupPreviewResponse> {
    return this.pi.cleanupPreview(request);
  }

  cleanup(request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupExecuteResponse> {
    return this.pi.cleanup(request);
  }

  // --- MCP auth -------------------------------------------------------------

  /**
   * Foreign sessions have no MCP servers to list; an empty answer keeps the
   * settings dialog usable instead of erroring on every foreign session.
   */
  async mcpAuthServers(ref: SessionRef): Promise<McpAuthServersResponse> {
    if (this.foreignBackend(ref) !== undefined) return { servers: [] };
    return this.pi.mcpAuthServers(ref);
  }

  async startMcpAuth(ref: SessionRef, mode: "login" | "logout", serverName?: string): Promise<OAuthFlowState> {
    if (this.foreignBackend(ref) !== undefined) {
      throw new Error(`MCP auth is unavailable for sessions of a foreign backend (id: ${ref.id})`);
    }
    return this.pi.startMcpAuth(ref, mode, serverName);
  }

  // --- Lifecycle --------------------------------------------------------------

  /**
   * Shuts down foreign-backend delegates only. The Pi service is owned and
   * shut down independently by `sessiond.ts`; calling `pi.dispose()` here
   * would double-shutdown the daemon's primary service.
   */
  async shutdownDelegates(): Promise<void> {
    for (const delegate of Object.values(this.delegates)) {
      await delegate.shutdown?.();
    }
  }

  /** Alias of {@link shutdownDelegates}; delegates only, never Pi. */
  async shutdown(): Promise<void> {
    await this.shutdownDelegates();
  }

  // --- Internals ----------------------------------------------------------------

  private foreignBackend(ref: SessionRouteRef): ForeignSessionBackend | undefined {
    const record = this.registry.get(ref.id);
    return record === undefined ? undefined : record.backend;
  }

  private delegateFor(backend: ForeignSessionBackend): SessionBackendDelegate {
    const delegate = this.delegates[backend];
    if (delegate === undefined) throw new Error(`No delegate registered for backend "${backend}"`);
    return delegate;
  }

  // async so a missing delegate (or a sync throw) becomes a rejection the
  // routes can catch, instead of escaping as a synchronous exception.
  private async routeRef<T>(ref: SessionRouteRef, invoke: (service: SessionBackendRouterPiService | SessionBackendDelegate) => T | Promise<T>): Promise<T> {
    const backend = this.foreignBackend(ref);
    const service = backend === undefined ? this.pi : this.delegateFor(backend);
    return invoke(service);
  }

  private partitionByBackend(refs: readonly SessionBulkMutationRef[]): [ForeignSessionBackend | "pi", SessionBulkMutationRef[]][] {
    const groups = new Map<ForeignSessionBackend | "pi", SessionBulkMutationRef[]>();
    for (const ref of refs) {
      const backend = this.foreignBackend(ref) ?? "pi";
      const group = groups.get(backend);
      if (group === undefined) groups.set(backend, [ref]);
      else group.push(ref);
    }
    return [...groups.entries()];
  }
}

/** Clean, empty inbox for a foreign session; it is never in the Pi notification store. */
function emptyForeignNotificationInbox(ref: SessionRouteRef): SessionNotificationInboxSnapshot {
  return {
    daemonInstanceId: FOREIGN_NOTIFICATIONS_DAEMON_INSTANCE_ID,
    catalogRevision: 0,
    summary: { sessionId: ref.id, cwd: ref.cwd, inboxRevision: 0, retainedCount: 0, discardedCount: 0 },
    notifications: [],
    dismissThrough: { order: 0, overflowWatermark: 0 },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
