import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionSearchResponse } from "../../../shared/apiTypes.js";
import type { ClientSession } from "../../types.js";
import { registerSessionSearchRoutes, type SessionSearchDeps } from "./sessionSearchRoutes.js";

const apps: FastifyInstance[] = [];

beforeEach(() => {
  apps.length = 0;
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function piSession(overrides: Partial<ClientSession> & { id: string }): ClientSession {
  return {
    path: `/sessions/${overrides.id}.jsonl`,
    cwd: "/repo",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    messageCount: 1,
    firstMessage: "",
    persisted: true,
    ...overrides,
  };
}

function antigravitySession(overrides: Partial<ClientSession> & { id: string }): ClientSession {
  return piSession({
    path: `antigravity://${overrides.id}`,
    backend: "antigravity",
    externalSessionId: `acp-${overrides.id}`,
    ...overrides,
  });
}

const PROJECTS: Project[] = [
  { id: "p-repo", name: "Repo", path: "/home/joe/repo", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "p-shopping", name: "Shopping", path: "/home/joe/repo/Shopping", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "p-wiki", name: "Wiki", path: "/home/joe/wiki", createdAt: "2026-01-01T00:00:00.000Z" },
];

interface FixtureOptions {
  pi?: ClientSession[];
  antigravity?: ClientSession[] | Promise<ClientSession[]>;
  projects?: Project[];
}

async function fixture(options: FixtureOptions = {}) {
  const app = Fastify({ logger: false });
  const onDelegateError = vi.fn();
  const deps: SessionSearchDeps = {
    pi: { listAllUnarchived: () => Promise.resolve(options.pi ?? []) },
    antigravity: { listAll: () => (options.antigravity instanceof Promise ? options.antigravity : Promise.resolve(options.antigravity ?? [])) },
    projects: { list: () => Promise.resolve(options.projects ?? PROJECTS) },
    onDelegateError,
  };
  registerSessionSearchRoutes(app, deps, { prefix: "/api" });
  await app.ready();
  apps.push(app);
  return { app, onDelegateError };
}

async function search(app: FastifyInstance, url: string): Promise<{ status: number; body: SessionSearchResponse }> {
  const response = await app.inject({ method: "GET", url });
  return { status: response.statusCode, body: response.json<SessionSearchResponse>() };
}

describe("GET /api/sessions/search", () => {
  it("returns unarchived sessions across backends with project attribution, newest first", async () => {
    const { app } = await fixture({
      pi: [
        piSession({ id: "pi-old", cwd: "/home/joe/repo", modified: "2026-01-01T00:00:00.000Z", firstMessage: "fix the build" }),
        piSession({ id: "pi-new", cwd: "/home/joe/wiki", modified: "2026-02-01T00:00:00.000Z", name: "Wiki sweep" }),
      ],
      antigravity: [antigravitySession({ id: "ag-1", cwd: "/home/joe/repo", modified: "2026-01-15T00:00:00.000Z", name: "Antigravity run" })],
    });

    const { status, body: response } = await search(app, "/api/sessions/search");
    expect(status).toBe(200);
    expect(response.query).toBe("");
    expect(response.sessions.map((session) => session.id)).toEqual(["pi-new", "ag-1", "pi-old"]);
    expect(response.sessions[0]).toMatchObject({ id: "pi-new", backend: "pi", projectId: "p-wiki", projectName: "Wiki" });
    expect(response.sessions[1]).toMatchObject({ id: "ag-1", backend: "antigravity", externalSessionId: "acp-ag-1", projectId: "p-repo" });
  });

  it("prefers the exact project match and otherwise the longest path prefix with a separator", async () => {
    const { app } = await fixture({
      pi: [
        // Exact project path wins over any prefix relationship.
        piSession({ id: "exact", cwd: "/home/joe/repo/Shopping" }),
        // A worktree under the project attributes to the project itself.
        piSession({ id: "worktree", cwd: "/home/joe/repo/.worktrees/feature" }),
        // The sibling project's own directory must not fall under /home/joe/repo.
        piSession({ id: "unrelated", cwd: "/home/joe/other" }),
      ],
    });

    const { body } = await search(app, "/api/sessions/search");
    const byId = new Map(body.sessions.map((session) => [session.id, session]));
    expect(byId.get("exact")).toMatchObject({ projectId: "p-shopping" });
    expect(byId.get("worktree")).toMatchObject({ projectId: "p-repo" });
    expect(byId.get("unrelated")?.projectId).toBeUndefined();
    expect(byId.get("unrelated")?.projectName).toBeUndefined();
  });

  it("requires every whitespace-separated token to appear in the searchable fields", async () => {
    const { app } = await fixture({
      pi: [
        piSession({ id: "match", name: "Wake the dragon", firstMessage: "hello", cwd: "/home/joe/repo" }),
        piSession({ id: "no-match", name: "Wake", cwd: "/home/joe/repo" }),
      ],
      antigravity: [antigravitySession({ id: "by-backend", name: "Something", cwd: "/home/joe/repo" })],
    });

    const both = await search(app, "/api/sessions/search?q=wake%20dragon");
    expect(both.body.sessions.map((session) => session.id)).toEqual(["match"]);

    const backend = await search(app, "/api/sessions/search?q=antigravity");
    expect(backend.body.sessions.map((session) => session.id)).toEqual(["by-backend"]);

    const none = await search(app, "/api/sessions/search?q=wake%20unicorn");
    expect(none.body.sessions).toEqual([]);
  });

  it("leads with title and project matches, then falls back to modified descending", async () => {
    const { app } = await fixture({
      pi: [
        // Matches only through firstMessage: recency alone would put it first.
        piSession({ id: "recent-plain", modified: "2026-02-02T00:00:00.000Z", name: "Chores", firstMessage: "the wiki pipeline", cwd: "/home/joe/other" }),
        piSession({ id: "named-hit", modified: "2026-01-02T00:00:00.000Z", name: "Wiki cleanup", cwd: "/home/joe/wiki" }),
      ],
    });

    const { body } = await search(app, "/api/sessions/search?q=wiki");
    const ids = body.sessions.map((session) => session.id);
    expect(ids[0]).toBe("named-hit");
    expect(ids).toContain("recent-plain");
  });

  it("truncates to the limit and defaults to 25", async () => {
    const many = Array.from({ length: 30 }, (_unused, index) =>
      piSession({ id: `s-${String(index)}`, modified: `2026-01-${String(30 - index).padStart(2, "0")}T00:00:00.000Z` }));
    const { app } = await fixture({ pi: many });

    const limited = await search(app, "/api/sessions/search?limit=3");
    expect(limited.body.sessions).toHaveLength(3);
    expect(limited.body.sessions[0]?.id).toBe("s-0");

    const all = await search(app, "/api/sessions/search");
    expect(all.body.sessions).toHaveLength(25);
  });

  it("echoes the trimmed query", async () => {
    const { app } = await fixture();
    const { body } = await search(app, "/api/sessions/search?q=%20%20hello%20");
    expect(body.query).toBe("hello");
  });

  it("rejects over-long queries and invalid limits with 400", async () => {
    const { app } = await fixture();
    const longQuery = await search(app, `/api/sessions/search?q=${"a".repeat(201)}`);
    expect(longQuery.status).toBe(400);
    expect(await search(app, `/api/sessions/search?q=${"a".repeat(200)}`).then((result) => result.status)).toBe(200);
    for (const limit of ["0", "101", "abc", "2.5"]) {
      const result = await search(app, `/api/sessions/search?limit=${limit}`);
      expect(result.status).toBe(400);
    }
    expect((await search(app, "/api/sessions/search?limit=100")).status).toBe(200);
  });

  it("degrades to the remaining sources when the antigravity delegate fails", async () => {
    const { app, onDelegateError } = await fixture({
      pi: [piSession({ id: "pi-1", cwd: "/home/joe/repo" })],
      antigravity: Promise.reject(new Error("agy exploded")),
    });

    const { status, body } = await search(app, "/api/sessions/search");
    expect(status).toBe(200);
    expect(body.sessions.map((session) => session.id)).toEqual(["pi-1"]);
    expect(onDelegateError).toHaveBeenCalledWith("antigravity", expect.any(Error));
  });
});