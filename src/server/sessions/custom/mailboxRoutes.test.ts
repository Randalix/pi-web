import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PersistentMailboxStore } from "./mailboxStore.js";
import { registerMailboxRoutes } from "./mailboxRoutes.js";

let app: FastifyInstance;
let mailbox: PersistentMailboxStore;
let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "mailbox-routes-"));
  mailbox = new PersistentMailboxStore(dataDir);
  app = Fastify({ logger: false });
  registerMailboxRoutes(app, mailbox, { prefix: "/api" });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const SENDER = { "x-pi-web-session-id": "worker-1" };

describe("POST /api/mailbox/:sessionId/post", () => {
  it("posts with the header as sender identity and reports the message id", async () => {
    const response = await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "hello" } });
    expect(response.statusCode).toBe(201);
    const body = response.json<{ posted?: string; nudge?: boolean }>();
    expect(body.posted).toBeTruthy();
    expect(body.nudge).toBe(true);
    expect(mailbox.read("s1", { receiver: false }).messages[0]).toMatchObject({ from: "worker-1", to: "s1", text: "hello" });
  });

  it("falls back to the body from field and honors noNudge", async () => {
    const response = await app.inject({ method: "POST", url: "/api/mailbox/s1/post", payload: { text: "hi", from: "cli-user", noNudge: true } });
    expect(response.statusCode).toBe(201);
    expect(mailbox.read("s1", { receiver: false }).messages[0]).toMatchObject({ from: "cli-user", nudge: false });
  });

  it("rejects missing sender identity and missing text with 400", async () => {
    const noSender = await app.inject({ method: "POST", url: "/api/mailbox/s1/post", payload: { text: "hi" } });
    expect(noSender.statusCode).toBe(400);
    const noText = await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: {} });
    expect(noText.statusCode).toBe(400);
  });

  it("answers 429 when the mailbox bound is crossed", async () => {
    const tiny = new PersistentMailboxStore(join(dataDir, "tiny"));
    // Rebuild the app against a store with a tiny message bound.
    await app.close();
    const { MailboxStore } = await import("./mailboxStore.js");
    const bounded = new MailboxStore({ maxMessageBytes: 8, now: () => new Date() });
    app = Fastify({ logger: false });
    registerMailboxRoutes(app, bounded, { prefix: "/api" });
    await app.ready();
    const response = await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "far too long for eight bytes" } });
    expect(response.statusCode).toBe(429);
    expect(tiny.read("s1", { receiver: false }).messages).toEqual([]);
  });
});

describe("GET /api/mailbox/:sessionId/inbox", () => {
  it("roundtrips post → inbox → ack", async () => {
    await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "one" } });
    const inbox = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox" });
    const body = inbox.json<{ messages?: { id?: string }[]; unseenBefore?: number; pending?: number; unseen?: number }>();
    expect(body.messages).toHaveLength(1);
    expect(body.unseenBefore).toBe(1);
    // Receiver reads hand out and mark everything: nothing stays unseen.
    expect(body.pending).toBe(1);
    expect(body.unseen).toBe(0);

    const second = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox" });
    expect((second.json<{ unseenBefore?: number }>()).unseenBefore).toBe(0);

    const id = body.messages?.[0]?.id ?? "";
    const ack = await app.inject({ method: "POST", url: "/api/mailbox/s1/ack", payload: { ids: [id] } });
    expect(ack.json()).toEqual({ acked: 1 });
    const after = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox" });
    expect((after.json<{ messages?: unknown[] }>()).messages).toEqual([]);
  });

  it("peek does not consume unseen state", async () => {
    await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "one" } });
    const peek = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox?peek=1" });
    const peekBody = peek.json<{ unseenBefore?: number; pending?: number; unseen?: number }>();
    expect(peekBody.unseenBefore).toBe(1);
    // A peek changes nothing, so the reported unseen count stays as found.
    expect(peekBody.pending).toBe(1);
    expect(peekBody.unseen).toBe(1);
    const real = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox" });
    expect((real.json<{ unseenBefore?: number }>()).unseenBefore).toBe(1);
    expect((real.json<{ unseen?: number }>()).unseen).toBe(0);
  });

  it("long-poll wakes as soon as a post lands", async () => {
    const waiting = app.inject({ method: "GET", url: "/api/mailbox/s1/inbox?wait=5000" });
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 50));
    // While blocked the session shows up as waiting.
    const during = await app.inject({ method: "GET", url: "/api/mailbox/summary" });
    expect((during.json<{ sessions?: Record<string, { waitingSince?: string | null }> }>()).sessions?.["s1"]?.waitingSince).toBeTruthy();

    await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "wake" } });
    const body = (await waiting).json<{ messages?: { text?: string }[] }>();
    expect(body.messages?.map((message) => message.text)).toEqual(["wake"]);

    const after = await app.inject({ method: "GET", url: "/api/mailbox/summary" });
    expect((after.json<{ sessions?: Record<string, { waitingSince?: string | null }> }>()).sessions?.["s1"]?.waitingSince ?? null).toBeNull();
  });

  it("rejects a non-numeric wait with 400", async () => {
    const response = await app.inject({ method: "GET", url: "/api/mailbox/s1/inbox?wait=soon" });
    expect(response.statusCode).toBe(400);
  });
});

describe("GET /api/mailbox/summary and archive", () => {
  it("summarizes pending, unseen, and waiting per session", async () => {
    await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "one" } });
    await app.inject({ method: "POST", url: "/api/mailbox/s2/post", headers: SENDER, payload: { text: "two" } });
    const response = await app.inject({ method: "GET", url: "/api/mailbox/summary" });
    const sessions = (response.json<{ sessions?: Record<string, { pending?: number; unseen?: number }> }>().sessions) ?? {};
    expect(sessions["s1"]).toMatchObject({ pending: 1, unseen: 1 });
    expect(sessions["s2"]).toMatchObject({ pending: 1, unseen: 1 });
  });

  it("searches the masked archive", async () => {
    await app.inject({ method: "POST", url: "/api/mailbox/s1/post", headers: SENDER, payload: { text: "key sk-1234567890abcdefSECRET" } });
    const found = await app.inject({ method: "GET", url: "/api/mailbox/archive?q=sk-" });
    const entries = (found.json<{ entries?: { text?: string }[] }>()).entries ?? [];
    // "sk-" still matches the masked prefix; the secret tail never appears.
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).not.toContain("SECRET");

    const filtered = await app.inject({ method: "GET", url: "/api/mailbox/archive?from=nobody" });
    expect((filtered.json<{ entries?: unknown[] }>()).entries).toEqual([]);

    const badLimit = await app.inject({ method: "GET", url: "/api/mailbox/archive?limit=0" });
    expect(badLimit.statusCode).toBe(400);
  });
});