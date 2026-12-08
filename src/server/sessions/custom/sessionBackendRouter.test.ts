import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SessionBackendRecord } from "./sessionBackendRegistry.js";
import { SessionBackendRegistry } from "./sessionBackendRegistry.js";
import type { SessionBackendDelegate, SessionBackendRouterPiService } from "./sessionBackendRouter.js";
import { SessionBackendRouter } from "./sessionBackendRouter.js";
import type { OAuthFlowState } from "../../../shared/apiTypes.js";
import { SessionEventHub } from "../../realtime/sessionEventHub.js";
import { registerSessionRoutes } from "../sessionRoutes.js";
import type { McpAuthFlowService } from "../mcpAuthFlowService.js";
import type { ClientSession } from "../../types.js";

let dataDir: string;

function session(id: string, overrides: Partial<ClientSession> = {}): ClientSession {
  return {
    id,
    cwd: "/work",
    path: `/work/${id}.jsonl`,
    created: "2026-12-07T10:00:00.000Z",
    modified: "2026-12-07T10:00:00.000Z",
    messageCount: 1,
    firstMessage: "hello",
    ...overrides,
  };
}

type Spy = Mock<(...args: never[]) => unknown>;

/**
 * A SessionRouteService whose every method is an awaitable stub. Named spies
 * (overrides) stay assertable as local variables; unnamed methods get a
 * generic resolved stub so the full contract is satisfied.
 */
const mcpAuthFlowState: OAuthFlowState = { flowId: "flow-1", providerId: "p", providerName: "P", status: "complete", progress: [] };

const mcpAuthFlowsStub: Pick<McpAuthFlowService, "get" | "respond" | "cancel"> = {
  get: () => mcpAuthFlowState,
  respond: () => mcpAuthFlowState,
  cancel: () => mcpAuthFlowState,
};

function stubService(overrides: Record<string, Spy> = {}): SessionBackendRouterPiService & Record<string, Spy> {
  const base: Record<string, Spy> = {
    start: vi.fn(() => Promise.resolve(session("started"))),
    list: vi.fn(() => Promise.resolve<ClientSession[]>([])),
    archiveMany: vi.fn((refs: { id: string }[]) => Promise.resolve({ archived: true, archivedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" })),
    deleteArchivedMany: vi.fn((refs: { id: string }[]) => Promise.resolve({ deleted: true, deletedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" })),
    status: vi.fn((ref: { id: string }) => Promise.resolve({ sessionId: ref.id })),
    mcpAuthServers: vi.fn(() => Promise.resolve({ servers: [{ name: "github" }] })),
    startMcpAuth: vi.fn(() => Promise.resolve({ flowId: "flow-1" })),
    ...overrides,
  };
  const target: Record<string, unknown> = { mcpAuthFlows: mcpAuthFlowsStub, ...base };
  // oxlint-disable-next-line typescript/consistent-type-assertions -- test double: the Proxy only needs the router's structural surface, not every contract method up front.
  const proxy = new Proxy(target, {
    get(obj, property) {
      if (typeof property !== "string") return undefined;
      if (!(property in obj)) obj[property] = vi.fn(() => Promise.resolve(undefined));
      return obj[property];
    },
  }) as SessionBackendRouterPiService & Record<string, Spy>;
  return proxy;
}

function foreignRecord(overrides: Partial<SessionBackendRecord> & Pick<SessionBackendRecord, "id" | "backend" | "cwd" | "externalSessionId">): SessionBackendRecord {
  return { created: "2026-12-07T10:00:00.000Z", modified: "2026-12-07T10:00:00.000Z", ...overrides };
}

let registry: SessionBackendRegistry;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "session-backend-router-"));
  registry = new SessionBackendRegistry({ filePath: join(dataDir, "session-backends.json") });
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("SessionBackendRouter", () => {
  describe("start", () => {
    it("routes to Pi when backend is absent or pi", async () => {
      const piStart: Spy = vi.fn(() => Promise.resolve(session("started")));
      const pi = stubService({ start: piStart });
      const router = new SessionBackendRouter({ pi, registry });

      await router.start("/work");
      await router.start("/work", { startupToken: "t", backend: "pi" });
      expect(piStart).toHaveBeenCalledTimes(2);
      expect(piStart).toHaveBeenNthCalledWith(1, "/work", undefined);
      expect(piStart).toHaveBeenNthCalledWith(2, "/work", { startupToken: "t", backend: "pi" });
    });

    it("routes a foreign backend to its delegate", async () => {
      const piStart: Spy = vi.fn(() => Promise.resolve(session("started")));
      const antigravityStart: Spy = vi.fn(() => Promise.resolve(session("acp-started")));
      const pi = stubService({ start: piStart });
      const antigravity = stubService({ start: antigravityStart });
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      await router.start("/work", { backend: "antigravity" });
      expect(antigravityStart).toHaveBeenCalledWith("/work", { backend: "antigravity" });
      expect(piStart).not.toHaveBeenCalled();
    });

    it("fails cleanly when no delegate is registered for the backend", async () => {
      const piStart: Spy = vi.fn(() => Promise.resolve(session("started")));
      const pi = stubService({ start: piStart });
      const router = new SessionBackendRouter({ pi, registry });

      await expect(router.start("/work", { backend: "claude" })).rejects.toThrow(/No delegate registered for backend "claude"/);
      expect(piStart).not.toHaveBeenCalled();
    });
  });

  describe("ref routing", () => {
    it("routes unknown sessions to Pi", async () => {
      const piStatus: Spy = vi.fn((ref: { id: string }) => Promise.resolve({ sessionId: ref.id }));
      const pi = stubService({ status: piStatus });
      const router = new SessionBackendRouter({ pi, registry });

      await router.status({ id: "pi-session", cwd: "/work" });
      expect(piStatus).toHaveBeenCalledWith({ id: "pi-session", cwd: "/work" });
    });

    it("routes registry-known sessions to their delegate", async () => {
      const piStatus: Spy = vi.fn((ref: { id: string }) => Promise.resolve({ sessionId: ref.id }));
      const antigravityStatus: Spy = vi.fn((ref: { id: string }) => Promise.resolve({ sessionId: ref.id }));
      const pi = stubService({ status: piStatus });
      const antigravity = stubService({ status: antigravityStatus });
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      await router.status({ id: "acp-1", cwd: "/work" });
      expect(antigravityStatus).toHaveBeenCalledWith({ id: "acp-1", cwd: "/work" });
      expect(piStatus).not.toHaveBeenCalled();
    });

    it("fails cleanly when a foreign session has no delegate", async () => {
      const piStatus: Spy = vi.fn((ref: { id: string }) => Promise.resolve({ sessionId: ref.id }));
      const pi = stubService({ status: piStatus });
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const router = new SessionBackendRouter({ pi, registry });

      await expect(router.status({ id: "acp-1", cwd: "/work" })).rejects.toThrow(/No delegate registered for backend "antigravity"/);
      expect(piStatus).not.toHaveBeenCalled();
    });
  });

  describe("list", () => {
    it("merges Pi and delegate listings, newest first", async () => {
      const piList: Spy = vi.fn(() => Promise.resolve([session("pi-old", { modified: "2026-12-01T00:00:00.000Z" }), session("pi-new", { modified: "2026-12-06T00:00:00.000Z" })]));
      const antigravityList: Spy = vi.fn(() => Promise.resolve([session("acp-1", { modified: "2026-12-07T00:00:00.000Z" })]));
      const pi = stubService({ list: piList });
      const antigravity = stubService({ list: antigravityList });
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      const listed = await router.list("/work");
      expect(listed.map((entry) => entry.id)).toEqual(["acp-1", "pi-new", "pi-old"]);
    });

    it("keeps Pi results when a delegate fails and reports the error", async () => {
      const onDelegateError = vi.fn();
      const piList: Spy = vi.fn(() => Promise.resolve([session("pi-1")]));
      const antigravityList: Spy = vi.fn(() => Promise.reject(new Error("daemon down")));
      const pi = stubService({ list: piList });
      const antigravity = stubService({ list: antigravityList });
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry, onDelegateError });

      const listed = await router.list("/work");
      expect(listed.map((entry) => entry.id)).toEqual(["pi-1"]);
      expect(onDelegateError).toHaveBeenCalledWith("antigravity", expect.any(Error));
    });
  });

  describe("bulk operations", () => {
    it("partitions archiveMany refs by backend and merges results", async () => {
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const piArchive: Spy = vi.fn((refs: { id: string }[]) => Promise.resolve({ archived: true, archivedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" }));
      const antigravityArchive: Spy = vi.fn((refs: { id: string }[]) => Promise.resolve({ archived: true, archivedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" }));
      const pi = stubService({ archiveMany: piArchive });
      const antigravity = stubService({ archiveMany: antigravityArchive });
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      const response = await router.archiveMany([{ id: "pi-1", cwd: "/work" }, { id: "acp-1", cwd: "/work" }, { id: "pi-2", cwd: "/work" }]);
      expect(response.archived).toBe(true);
      expect(response.archivedSessionIds.sort()).toEqual(["acp-1", "pi-1", "pi-2"]);
      expect(piArchive).toHaveBeenCalledWith([{ id: "pi-1", cwd: "/work" }, { id: "pi-2", cwd: "/work" }]);
      expect(antigravityArchive).toHaveBeenCalledWith([{ id: "acp-1", cwd: "/work" }]);
      expect(response.failures).toEqual([]);
    });

    it("records failures for a whole backend group when its delegate throws", async () => {
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const piArchive: Spy = vi.fn((refs: { id: string }[]) => Promise.resolve({ archived: true, archivedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" }));
      const antigravityArchive: Spy = vi.fn(() => Promise.reject(new Error("daemon down")));
      const pi = stubService({ archiveMany: piArchive });
      const antigravity = stubService({ archiveMany: antigravityArchive });
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      const response = await router.archiveMany([{ id: "pi-1", cwd: "/work" }, { id: "acp-1", cwd: "/work" }]);
      expect(response.archivedSessionIds).toEqual(["pi-1"]);
      expect(response.failures).toEqual([{ sessionId: "acp-1", error: "daemon down" }]);
    });

    it("partitions deleteArchivedMany refs by backend", async () => {
      registry.upsert(foreignRecord({ id: "acp-1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));
      const claudeDelete: Spy = vi.fn((refs: { id: string }[]) => Promise.resolve({ deleted: true, deletedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" }));
      const piDelete: Spy = vi.fn((refs: { id: string }[]) => Promise.resolve({ deleted: true, deletedSessionIds: refs.map((ref) => ref.id), failures: [], generatedAt: "2026-12-07T10:00:00.000Z" }));
      const pi = stubService({ deleteArchivedMany: piDelete });
      const claude = stubService({ deleteArchivedMany: claudeDelete });
      const router = new SessionBackendRouter({ pi, delegates: { claude }, registry });

      const response = await router.deleteArchivedMany([{ id: "pi-1", cwd: "/work" }, { id: "acp-1", cwd: "/work" }]);
      expect(response.deleted).toBe(true);
      expect(response.deletedSessionIds.sort()).toEqual(["acp-1", "pi-1"]);
      expect(claudeDelete).toHaveBeenCalledWith([{ id: "acp-1", cwd: "/work" }]);
    });
  });

  describe("MCP auth", () => {
    it("answers an empty server list for foreign sessions and Pi otherwise", async () => {
      const piMcpServers: Spy = vi.fn(() => Promise.resolve({ servers: [{ name: "github" }] }));
      const pi = stubService({ mcpAuthServers: piMcpServers });
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const router = new SessionBackendRouter({ pi, delegates: { antigravity: stubService() }, registry });

      expect(await router.mcpAuthServers({ id: "acp-1", cwd: "/work" })).toEqual({ servers: [] });
      expect(await router.mcpAuthServers({ id: "pi-1", cwd: "/work" })).toEqual({ servers: [{ name: "github" }] });
      expect(piMcpServers).toHaveBeenCalledTimes(1);
      expect(piMcpServers).toHaveBeenCalledWith({ id: "pi-1", cwd: "/work" });
    });

    it("refuses to start MCP auth for foreign sessions", async () => {
      const piStartMcpAuth: Spy = vi.fn(() => Promise.resolve({ flowId: "flow-1" }));
      const pi = stubService({ startMcpAuth: piStartMcpAuth });
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const router = new SessionBackendRouter({ pi, delegates: { antigravity: stubService() }, registry });

      await expect(router.startMcpAuth({ id: "acp-1", cwd: "/work" }, "login")).rejects.toThrow(/foreign backend/);
      await router.startMcpAuth({ id: "pi-1", cwd: "/work" }, "login");
      expect(piStartMcpAuth).toHaveBeenCalledWith({ id: "pi-1", cwd: "/work" }, "login", undefined);
    });
  });

  describe("notification inbox", () => {
    function emptyInbox(id: string, cwd: string) {
      return {
        daemonInstanceId: "foreign-session-backend",
        catalogRevision: 0,
        summary: { sessionId: id, cwd, inboxRevision: 0, retainedCount: 0, discardedCount: 0 },
        notifications: [],
        dismissThrough: { order: 0, overflowWatermark: 0 },
      };
    }

    it("answers a clean empty inbox for foreign sessions instead of delegating to Pi", () => {
      const piInbox: Spy = vi.fn();
      const pi = stubService({ notificationInbox: piInbox, dismissNotification: piInbox, dismissAllNotifications: piInbox });
      registry.upsert(foreignRecord({ id: "acp-1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1" }));
      const router = new SessionBackendRouter({ pi, delegates: { antigravity: stubService() }, registry });

      expect(router.notificationInbox({ id: "acp-1", cwd: "/work" })).toEqual(emptyInbox("acp-1", "/work"));
      expect(router.dismissNotification({ id: "acp-1", cwd: "/work" }, { daemonInstanceId: "daemon-1", notificationId: "n-1" })).toEqual(emptyInbox("acp-1", "/work"));
      expect(router.dismissAllNotifications({ id: "acp-1", cwd: "/work" }, { daemonInstanceId: "daemon-1", throughOrder: 3, throughOverflowWatermark: 0 })).toEqual(emptyInbox("acp-1", "/work"));
      // The Pi notification store does not know foreign session ids; delegating
      // would answer 404 "Session not found".
      expect(piInbox).not.toHaveBeenCalled();
    });

    it("delegates the notification inbox for Pi sessions", () => {
      const inbox = { daemonInstanceId: "daemon-1", catalogRevision: 1, summary: { sessionId: "pi-1", cwd: "/work", inboxRevision: 1, retainedCount: 0, discardedCount: 0 }, notifications: [], dismissThrough: { order: 0, overflowWatermark: 0 } };
      const piInbox: Spy = vi.fn(() => inbox);
      const pi = stubService({ notificationInbox: piInbox });
      const router = new SessionBackendRouter({ pi, registry });

      expect(router.notificationInbox({ id: "pi-1", cwd: "/work" })).toBe(inbox);
      expect(piInbox).toHaveBeenCalledWith({ id: "pi-1", cwd: "/work" });
    });
  });

  describe("shutdown", () => {
    it("shuts down delegates only, never Pi", async () => {
      const piShutdown: Spy = vi.fn(() => Promise.resolve());
      const pi = stubService({ shutdown: piShutdown });
      const antigravityShutdown: Spy = vi.fn(() => Promise.resolve());
      const antigravity: SessionBackendDelegate = { ...stubService(), shutdown: () => { antigravityShutdown(); } };
      const router = new SessionBackendRouter({ pi, delegates: { antigravity }, registry });

      await router.shutdown();
      expect(antigravityShutdown).toHaveBeenCalled();
      expect(piShutdown).not.toHaveBeenCalled();
    });
  });
});

describe("POST /sessions backend selection", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    registerSessionRoutes(app, stubService(), new SessionEventHub());
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("passes a valid backend through to the service", async () => {
    const start: Spy = vi.fn(() => Promise.resolve(session("started")));
    await app.close();
    app = Fastify({ logger: false });
    registerSessionRoutes(app, stubService({ start }), new SessionEventHub());
    await app.ready();

    const response = await app.inject({ method: "POST", url: "/sessions", payload: { cwd: "/work", backend: "claude" } });
    expect(response.statusCode).toBe(200);
    expect(start).toHaveBeenCalledWith("/work", { backend: "claude" });
  });

  it("keeps working without a backend field", async () => {
    const start: Spy = vi.fn(() => Promise.resolve(session("started")));
    await app.close();
    app = Fastify({ logger: false });
    registerSessionRoutes(app, stubService({ start }), new SessionEventHub());
    await app.ready();

    const response = await app.inject({ method: "POST", url: "/sessions", payload: { cwd: "/work" } });
    expect(response.statusCode).toBe(200);
    expect(start).toHaveBeenCalledWith("/work", {});
  });

  it("rejects an unknown backend with 400", async () => {
    const start: Spy = vi.fn(() => Promise.resolve(session("started")));
    await app.close();
    app = Fastify({ logger: false });
    registerSessionRoutes(app, stubService({ start }), new SessionEventHub());
    await app.ready();

    const response = await app.inject({ method: "POST", url: "/sessions", payload: { cwd: "/work", backend: "gpt5" } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toStrictEqual({ error: "backend field must be one of: pi, antigravity, claude" });
    expect(start).not.toHaveBeenCalled();
  });
});