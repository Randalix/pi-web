import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

/** Health probes must stay reachable so readiness checks keep working unauthenticated. */
const PUBLIC_API_PATHS = new Set(["/api/pi-web/health"]);

const BEARER_PREFIX = "bearer ";

/**
 * Optional bearer-token gate for the whole `/api/*` surface. With no token
 * configured this is a complete no-op, preserving the historical no-auth
 * behavior. The comparison hashes both sides first so tokens of different
 * lengths do not leak through comparison timing.
 *
 * Register this after `@fastify/websocket`: a rejected WebSocket upgrade is
 * only torn down by the websocket plugin's response hook when that hook runs
 * first, so the ordering keeps refused upgrades from leaking their socket.
 */
export function registerApiTokenAuth(app: FastifyInstance, token: string | undefined = process.env["PI_WEB_API_TOKEN"]): void {
  if (token === undefined || token === "") return;
  const expected = createHash("sha256").update(token).digest();
  app.addHook("onRequest", async (request, reply) => {
    const queryIndex = request.url.indexOf("?");
    const path = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
    if (!path.startsWith("/api/") || PUBLIC_API_PATHS.has(path)) return;
    const header = request.headers.authorization;
    if (header?.slice(0, BEARER_PREFIX.length).toLowerCase() === BEARER_PREFIX
      && timingSafeEqual(expected, createHash("sha256").update(header.slice(BEARER_PREFIX.length)).digest())) {
      return;
    }
    await reply.code(401).send({ error: "Unauthorized" });
  });
}