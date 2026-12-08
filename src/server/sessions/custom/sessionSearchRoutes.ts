import type { FastifyInstance } from "fastify";
import type { Project, SessionSearchItem, SessionSearchResponse } from "../../../shared/apiTypes.js";
import type { ClientSession } from "../../types.js";

export interface SessionSearchDeps {
  /** Pi sessions across all workspaces; must not open cold runtimes. */
  pi: { listAllUnarchived(): Promise<ClientSession[]> };
  /** Foreign-backend sessions across all workspaces. */
  antigravity: { listAll(): Promise<ClientSession[]> };
  projects: { list(): Promise<Project[]> };
  /** Called when a delegate listing fails; the route then serves the remaining sources. */
  onDelegateError?: (backend: string, error: unknown) => void;
}

export interface SessionSearchRoutesOptions {
  /** Route prefix; sessionRoutes.ts uses "" and the host adds /api. */
  prefix?: string;
}

interface SessionSearchQuery {
  q?: unknown;
  limit?: unknown;
}

const QUERY_MAX_LENGTH = 200;
const LIMIT_MAX = 100;
const DEFAULT_LIMIT = 25;

/**
 * Cross-project session search for the quick switcher: `GET /sessions/search`
 * merges Pi and Antigravity sessions, attributes each session to its owning
 * project by workspace path, and answers with relevance-then-recency order.
 * Register before the parameterized `/sessions/:sessionId/...` routes.
 */
export function registerSessionSearchRoutes(app: FastifyInstance, deps: SessionSearchDeps, options: SessionSearchRoutesOptions = {}): void {
  const prefix = options.prefix ?? "";

  app.get<{ Querystring: SessionSearchQuery }>(`${prefix}/sessions/search`, async (request, reply) => {
    const rawQuery = request.query.q;
    if (rawQuery !== undefined && typeof rawQuery !== "string") return reply.code(400).send({ error: "q must be a string" });
    const query = (rawQuery ?? "").trim();
    if (query.length > QUERY_MAX_LENGTH) return reply.code(400).send({ error: `q must be at most ${String(QUERY_MAX_LENGTH)} characters` });
    let limit = DEFAULT_LIMIT;
    if (request.query.limit !== undefined) {
      const parsed = typeof request.query.limit === "string" ? Number(request.query.limit) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > LIMIT_MAX) {
        return reply.code(400).send({ error: `limit must be an integer between 1 and ${String(LIMIT_MAX)}` });
      }
      limit = parsed;
    }

    const [piSessions, antigravitySessions, projects] = await Promise.all([
      deps.pi.listAllUnarchived(),
      deps.antigravity.listAll().catch((error: unknown): Promise<ClientSession[]> => {
        deps.onDelegateError?.("antigravity", error);
        return Promise.resolve([]);
      }),
      deps.projects.list(),
    ]);

    const tokens = query.toLowerCase().split(/\s+/).filter((token) => token !== "");
    const needle = query.toLowerCase();
    const candidates: { item: SessionSearchItem; rank: number }[] = [];
    for (const session of [...piSessions, ...antigravitySessions]) {
      const project = projectForCwd(session.cwd, projects);
      const backend = session.backend ?? "pi";
      const searchable = [session.name ?? "", session.firstMessage, project?.name ?? "", session.cwd, backend]
        .join("\n")
        .toLowerCase();
      if (!tokens.every((token) => searchable.includes(token))) continue;
      // Title or project hits lead the result list; everything else stays recency-ordered.
      const rank = query !== "" && (session.name?.toLowerCase().includes(needle) === true
        || project?.name.toLowerCase().includes(needle) === true) ? 0 : 1;
      candidates.push({
        rank,
        item: {
          id: session.id,
          cwd: session.cwd,
          backend,
          ...(session.externalSessionId === undefined ? {} : { externalSessionId: session.externalSessionId }),
          ...(session.name === undefined ? {} : { name: session.name }),
          firstMessage: session.firstMessage,
          modified: session.modified,
          messageCount: session.messageCount,
          ...(project === undefined ? {} : { projectId: project.id, projectName: project.name }),
        },
      });
    }
    candidates.sort((a, b) => a.rank - b.rank || Date.parse(b.item.modified) - Date.parse(a.item.modified));
    const response: SessionSearchResponse = { query, sessions: candidates.slice(0, limit).map((candidate) => candidate.item) };
    return reply.send(response);
  });
}

/**
 * The owning project for a session cwd: an exact path match wins; otherwise
 * the longest project path that is a real path prefix (separator included),
 * so worktrees attribute to their project without a sibling project such as
 * `<project>/Shopping` being absorbed by the shorter parent path.
 */
function projectForCwd(cwd: string, projects: readonly Project[]): Project | undefined {
  const normalized = trimTrailingSeparators(cwd);
  let best: { project: Project; pathLength: number } | undefined;
  for (const project of projects) {
    const path = trimTrailingSeparators(project.path);
    if (path === "") continue;
    if (path !== normalized && !normalized.startsWith(`${path}/`)) continue;
    if (best === undefined || path.length > best.pathLength) best = { project, pathLength: path.length };
  }
  return best?.project;
}

function trimTrailingSeparators(path: string): string {
  return path.replace(/\/+$/, "");
}