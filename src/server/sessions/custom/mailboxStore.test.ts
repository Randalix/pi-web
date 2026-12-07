import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailboxLimitError, MailboxStore, PersistentMailboxStore, maskSecrets } from "./mailboxStore.js";

let dataDir: string;
let clock: { now: Date };

function store(options: Record<string, unknown> = {}): MailboxStore {
  return new MailboxStore({ now: () => clock.now, ...options });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "mailbox-store-"));
  clock = { now: new Date("2026-12-08T10:00:00.000Z") };
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("MailboxStore invariants", () => {
  it("read hands out everything and removes nothing until ack", () => {
    const mailbox = store();
    mailbox.post({ to: "s1", from: "s2", text: "first" });
    mailbox.post({ to: "s1", from: "s2", text: "second" });

    const read = mailbox.read("s1", { receiver: true });
    expect(read.messages.map((message) => message.text)).toEqual(["first", "second"]);
    expect(mailbox.read("s1", { receiver: true }).messages).toHaveLength(2);

    expect(mailbox.ack("s1", [read.messages[0]?.id ?? ""])).toBe(1);
    expect(mailbox.read("s1", { receiver: true }).messages.map((message) => message.text)).toEqual(["second"]);
  });

  it("ack without ids removes only seen messages, late arrivals survive", () => {
    const mailbox = store();
    mailbox.post({ to: "s1", from: "s2", text: "early" });
    mailbox.read("s1", { receiver: true });
    mailbox.post({ to: "s1", from: "s2", text: "late" });

    expect(mailbox.ack("s1")).toBe(1);
    expect(mailbox.read("s1", { receiver: false }).messages.map((message) => message.text)).toEqual(["late"]);
  });

  it("peek never marks seen", () => {
    const mailbox = store();
    mailbox.post({ to: "s1", from: "s2", text: "hello" });
    const peek = mailbox.read("s1", { receiver: false });
    expect(peek.unseenBefore).toBe(1);
    const receiverRead = mailbox.read("s1", { receiver: true });
    expect(receiverRead.unseenBefore).toBe(1);
    expect(mailbox.read("s1", { receiver: true }).unseenBefore).toBe(0);
  });

  it("refuses oversized messages and full inboxes loudly", () => {
    const small = new MailboxStore({ maxMessageBytes: 10, maxMessagesPerInbox: 2, maxInboxBytes: 1024, now: () => clock.now });
    expect(() => small.post({ to: "s1", text: "x".repeat(11) })).toThrow(MailboxLimitError);
    small.post({ to: "s1", text: "one" });
    small.post({ to: "s1", text: "two" });
    expect(() => small.post({ to: "s1", text: "three" })).toThrow(/full/u);
    // The oldest message is never dropped.
    expect(small.read("s1", { receiver: false }).messages.map((message) => message.text)).toEqual(["one", "two"]);
  });

  it("refuses when the inbox byte bound would be crossed", () => {
    const bounded = new MailboxStore({ maxMessageBytes: 100, maxMessagesPerInbox: 100, maxInboxBytes: 10, now: () => clock.now });
    bounded.post({ to: "s1", text: "0123456789" });
    expect(() => bounded.post({ to: "s1", text: "abc" })).toThrow(MailboxLimitError);
  });

  it("sweeps messages older than the TTL from their own createdAt", () => {
    const mailbox = store();
    mailbox.post({ to: "s1", text: "old" });
    clock.now = new Date("2026-12-08T22:00:01.000Z"); // 12h + 1s later
    expect(mailbox.read("s1", { receiver: false }).messages).toEqual([]);
  });

  it("tracks waitingSince per session in the summary", () => {
    const mailbox = store();
    mailbox.post({ to: "s1", from: "s2", text: "ping" });
    mailbox.setWaiting("s1", "2026-12-08T10:00:00.000Z");
    expect(mailbox.summary()).toEqual({ s1: { pending: 1, unseen: 1, waitingSince: "2026-12-08T10:00:00.000Z" } });
    mailbox.setWaiting("s1", null);
    expect(mailbox.summary()["s1"]?.waitingSince).toBeNull();
  });

  it("fires onPost once per accepted post and never lets a throwing listener break it", () => {
    const onPost = vi.fn(() => { throw new Error("listener down"); });
    const mailbox = store({ onPost });
    expect(() => mailbox.post({ to: "s1", text: "hello" })).not.toThrow();
    expect(onPost).toHaveBeenCalledTimes(1);
  });

  it("rejects empty recipients and text", () => {
    const mailbox = store();
    expect(() => mailbox.post({ to: "  ", text: "x" })).toThrow(/Recipient/u);
    expect(() => mailbox.post({ to: "s1", text: "   " })).toThrow(/text/u);
  });
});

describe("secret masking", () => {
  it("masks common token shapes", () => {
    expect(maskSecrets("token gho_abcdefghijklmnopqrstuvwxyz end")).toContain("gho_abc…[redacted]");
    expect(maskSecrets("key sk-1234567890abcdef here")).toContain("sk-123…[redacted]");
    expect(maskSecrets("hdr Bearer abcdefghijklmnopQR end")).toContain("[redacted]");
    expect(maskSecrets("AIzaSyA1234567890abcdefghijklmnop")).toContain("[redacted]");
    expect(maskSecrets("slack xoxb-1234567890-abcdef")).toContain("[redacted]");
    expect(maskSecrets("nothing secret here")).toBe("nothing secret here");
  });

  it("archives masked text while delivering verbatim", () => {
    const mailbox = new PersistentMailboxStore(dataDir);
    const secret = "sk-1234567890abcdefSECRET";
    const delivered = mailbox.post({ to: "s1", from: "s2", text: `use ${secret} now` });
    expect(delivered.text).toContain(secret);
    const archive = mailbox.searchArchive({ to: "s1" });
    expect(archive).toHaveLength(1);
    expect(archive[0]?.text).not.toContain(secret);
    expect(archive[0]?.text).toContain("[redacted]");
  });
});

describe("PersistentMailboxStore", () => {
  it("survives a restart including seen marks, waiting, and pending messages", () => {
    const first = new PersistentMailboxStore(dataDir);
    first.post({ to: "s1", from: "s2", text: "persisted" });
    first.read("s1", { receiver: true });
    first.setWaiting("s1", "2026-12-08T10:00:00.000Z");

    const second = new PersistentMailboxStore(dataDir);
    const read = second.read("s1", { receiver: true });
    expect(read.messages.map((message) => message.text)).toEqual(["persisted"]);
    // Already seen by the previous incarnation: a second read reports no unseen.
    expect(second.read("s1", { receiver: true }).unseenBefore).toBe(0);
    expect(second.summary()["s1"]?.waitingSince).toBe("2026-12-08T10:00:00.000Z");
  });

  it("starts empty when the state file is missing", () => {
    const mailbox = new PersistentMailboxStore(join(dataDir, "fresh"));
    expect(mailbox.read("s1", { receiver: false }).messages).toEqual([]);
    expect(existsSync(join(dataDir, "fresh", "mailbox", "state.json"))).toBe(false);
  });

  it("writes state atomically with mode 0600 and appends the archive", () => {
    const mailbox = new PersistentMailboxStore(dataDir);
    mailbox.post({ to: "s1", text: "one" });
    mailbox.post({ to: "s1", text: "two" });
    const statePath = join(dataDir, "mailbox", "state.json");
    expect(existsSync(statePath)).toBe(true);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    const archiveLines = readFileSync(mailbox.archiveFilePath, "utf8").trim().split("\n");
    expect(archiveLines).toHaveLength(2);
    expect(JSON.parse(archiveLines[1] ?? "{}")).toMatchObject({ to: "s1", text: "two" });
  });

  it("filters the archive by text, from, since, and limit", () => {
    const mailbox = new PersistentMailboxStore(dataDir);
    mailbox.post({ to: "s1", from: "alpha", text: "alpha note" });
    mailbox.post({ to: "s1", from: "beta", text: "beta note" });
    expect(mailbox.searchArchive({ text: "beta" }).map((entry) => entry.from)).toEqual(["beta"]);
    expect(mailbox.searchArchive({ from: "alpha" }).map((entry) => entry.text)).toEqual(["alpha note"]);
    expect(mailbox.searchArchive({ limit: 1 })).toHaveLength(1);
    expect(mailbox.searchArchive({ since: "2027-01-01T00:00:00.000Z" })).toEqual([]);
  });
});