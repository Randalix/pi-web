import type { FastifyInstance } from "fastify";
import type { MailboxArchiveQuery, MailboxLimitError, MailboxStore } from "./mailboxStore.js";

export interface MailboxRoutesOptions {
  /** Route prefix; sessionRoutes.ts uses "" and the host adds /api. */
  prefix?: string;
  /** Upper bound for the inbox long-poll wait; default 60000 ms. */
  maxWaitMs?: number;
  /** Long-poll granularity; default 250 ms. */
  pollIntervalMs?: number;
}

interface PostBody {
  text?: unknown;
  from?: unknown;
  noNudge?: unknown;
  status?: unknown;
}

interface AckBody {
  ids?: unknown;
}

interface InboxQuery {
  peek?: unknown;
  wait?: unknown;
}

interface ArchiveQuery {
  q?: unknown;
  from?: unknown;
  to?: unknown;
  since?: unknown;
  limit?: unknown;
}

const SESSION_ID_MAX_LENGTH = 512;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const ARCHIVE_LIMIT_MAX = 500;

/**
 * HTTP surface of the mailbox. Sender identity comes from the
 * X-Pi-Web-Session-Id header when present, never from a spoofable body field
 * alone (the body `from` is only a fallback for header-less callers such as
 * the migration CLI or tests).
 */
export function registerMailboxRoutes(app: FastifyInstance, mailbox: Pick<MailboxStore, "post" | "read" | "ack" | "summary" | "setWaiting" | "searchArchive">, options: MailboxRoutesOptions = {}): void {
  const prefix = options.prefix ?? "";
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  app.post<{ Params: { sessionId: string }; Body: PostBody | undefined }>(`${prefix}/mailbox/:sessionId/post`, async (request, reply) => {
    const sessionId = validateSessionId(request.params.sessionId, reply);
    if (sessionId === undefined) return;
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body["text"] !== "string") return reply.code(400).send({ error: "text field must be a string" });
    const from = senderIdentity(request.headers["x-pi-web-session-id"], body["from"]);
    if (from === undefined) return reply.code(400).send({ error: "sender identity required: X-Pi-Web-Session-Id header or from field" });
    if (body["noNudge"] !== undefined && typeof body["noNudge"] !== "boolean") return reply.code(400).send({ error: "noNudge field must be a boolean" });
    try {
      const message = mailbox.post({ to: sessionId, from, text: body["text"], nudge: body["noNudge"] !== true });
      return await reply.code(201).send({ posted: message.id, nudge: message.nudge });
    } catch (error) {
      return sendMailboxError(reply, error);
    }
  });

  app.get<{ Params: { sessionId: string }; Querystring: InboxQuery }>(`${prefix}/mailbox/:sessionId/inbox`, async (request, reply) => {
    const sessionId = validateSessionId(request.params.sessionId, reply);
    if (sessionId === undefined) return;
    const peek = request.query.peek === "1" || request.query.peek === 1;
    const waitMs = boundedWait(request.query.wait, maxWaitMs);
    if (waitMs === null) return reply.code(400).send({ error: "wait must be a number of milliseconds" });

    let result = mailbox.read(sessionId, { receiver: !peek });
    if (result.messages.length === 0 && waitMs > 0) {
      // Long-poll: mark the session as waiting while blocked, wake on any post.
      mailbox.setWaiting(sessionId, new Date().toISOString());
      const deadline = Date.now() + waitMs;
      while (result.messages.length === 0 && Date.now() < deadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(deadline - Date.now(), 0)));
        result = mailbox.read(sessionId, { receiver: !peek });
      }
      mailbox.setWaiting(sessionId, null);
    }
    // `pending`/`unseen` mirror the summary vocabulary so one inbox answer is
    // self-describing: `unseen` counts what stays unseen after this operation
    // (a receiver read marks everything it handed out; a peek changes nothing).
    return {
      messages: result.messages,
      unseenBefore: result.unseenBefore,
      pending: result.messages.length,
      unseen: peek ? result.unseenBefore : 0,
    };
  });

  app.post<{ Params: { sessionId: string }; Body: AckBody | undefined }>(`${prefix}/mailbox/:sessionId/ack`, async (request, reply) => {
    const sessionId = validateSessionId(request.params.sessionId, reply);
    if (sessionId === undefined) return;
    const body = isRecord(request.body) ? request.body : {};
    let ids: readonly string[] | undefined;
    if (body["ids"] !== undefined) {
      if (!Array.isArray(body["ids"]) || !body["ids"].every((id) => typeof id === "string")) {
        return reply.code(400).send({ error: "ids field must be an array of strings" });
      }
      ids = body["ids"];
    }
    const acked = mailbox.ack(sessionId, ids);
    return { acked };
  });

  app.get(`${prefix}/mailbox/summary`, (_request, reply) => {
    try {
      return { sessions: mailbox.summary() };
    } catch (error) {
      return sendMailboxError(reply, error);
    }
  });

  app.get<{ Querystring: ArchiveQuery }>(`${prefix}/mailbox/archive`, async (request, reply) => {
    const query = request.query;
    for (const field of ["q", "from", "to", "since"] as const) {
      if (query[field] !== undefined && typeof query[field] !== "string") return reply.code(400).send({ error: `${field} must be a string` });
    }
    let limit: number | undefined;
    if (query.limit !== undefined) {
      const parsed = Number(query.limit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > ARCHIVE_LIMIT_MAX) return reply.code(400).send({ error: `limit must be an integer between 1 and ${String(ARCHIVE_LIMIT_MAX)}` });
      limit = parsed;
    }
    const archiveQuery: MailboxArchiveQuery = { text: optionalString(query.q), from: optionalString(query.from), to: optionalString(query.to), since: optionalString(query.since), limit };
    return { entries: mailbox.searchArchive(archiveQuery) };
  });
}

function senderIdentity(headerValue: string | string[] | undefined, bodyFrom: unknown): string | undefined {
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (header !== undefined && header.trim() !== "") return header.trim();
  if (typeof bodyFrom === "string" && bodyFrom.trim() !== "") return bodyFrom.trim();
  return undefined;
}

function validateSessionId(sessionId: string | undefined, reply: { code: (status: number) => { send: (body: unknown) => unknown } }): string | undefined {
  if (sessionId === undefined || sessionId.trim() === "" || sessionId.length > SESSION_ID_MAX_LENGTH) {
    void reply.code(400).send({ error: "sessionId must be a non-empty string" });
    return undefined;
  }
  return sessionId;
}

function boundedWait(value: unknown, maxWaitMs: number): number | null {
  if (value === undefined) return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.min(Math.trunc(parsed), maxWaitMs);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function sendMailboxError(reply: { code: (status: number) => { send: (body: unknown) => unknown } }, error: unknown): unknown {
  // MailboxLimitError carries the loud refusal the sender must see; anything
  // else is a plain bad request.
  if (isLimitError(error)) return reply.code(429).send({ error: error.message });
  return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
}

function isLimitError(error: unknown): error is MailboxLimitError {
  return error instanceof Error && error.name === "MailboxLimitError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}