import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One mailbox message, addressed to exactly one recipient session. */
export interface MailboxMessage {
  id: string;
  /** Sender session id when known (route header or explicit from). */
  from: string | undefined;
  to: string;
  text: string;
  /** ISO timestamp; the TTL clock starts here and survives restarts. */
  createdAt: string;
  /** Whether the sender asked for (or defaulted to) an idle nudge. */
  nudge: boolean;
}

/** What a receiver read handed out. */
export interface MailboxReadResult {
  /** Every pending message for the recipient, oldest first (seen or not). */
  messages: MailboxMessage[];
  /** Unseen count before this read; unchanged by a peek. */
  unseenBefore: number;
}

export interface MailboxSummaryEntry {
  pending: number;
  unseen: number;
  waitingSince: string | null;
}

/** A post crossed a bound; the sender must learn about it, never a silent drop. */
export class MailboxLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailboxLimitError";
  }
}

/** One archived delivery with the message text secret-masked. */
export interface MailboxArchiveEntry {
  id: string;
  from: string | undefined;
  to: string;
  /** Masked text; the original never reaches the archive. */
  text: string;
  createdAt: string;
}

export interface MailboxArchiveQuery {
  text?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  since?: string | undefined;
  limit?: number | undefined;
}

export interface MailboxStoreOptions {
  now?: () => Date;
  /** Message time-to-live; default 12 hours (Codeman parity). */
  ttlMs?: number;
  maxMessagesPerInbox?: number;
  maxMessageBytes?: number;
  maxInboxBytes?: number;
  /** Heard once per accepted post, before onChange. A throwing listener never breaks a post. */
  onPost?: (message: MailboxMessage) => void;
  /** Heard on every mutation that changes stored state (post, seen, ack, sweep). */
  onChange?: () => void;
  /** Archive sink for delivered messages (PersistentMailboxStore writes the JSONL file). */
  onArchive?: (entry: MailboxArchiveEntry) => void;
}

export const MAILBOX_DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
export const MAILBOX_MAX_MESSAGES_PER_INBOX = 200;
export const MAILBOX_MAX_MESSAGE_BYTES = 16 * 1024;
export const MAILBOX_MAX_INBOX_BYTES = 512 * 1024;

/**
 * Secret patterns masked in the archive only (delivery stays verbatim).
 * `keepChars` is how much of the match stays visible as a searchable hint:
 * token types keep their prefix plus three characters ("gho_abc…", "sk-123…"),
 * everything else is redacted whole.
 */
const SECRET_PATTERNS: readonly { pattern: RegExp; keepChars: number }[] = [
  { pattern: /\bgho_[A-Za-z0-9_]{20,}\b/gu, keepChars: 7 },
  { pattern: /\bghp_[A-Za-z0-9_]{20,}\b/gu, keepChars: 7 },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/gu, keepChars: 6 },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gu, keepChars: 0 },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/gu, keepChars: 0 },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu, keepChars: 0 },
];

/** Masks common token/key shapes for the read-only archive. */
export function maskSecrets(text: string): string {
  let masked = text;
  for (const { pattern, keepChars } of SECRET_PATTERNS) {
    masked = masked.replace(pattern, (match) => `${keepChars > 0 ? match.slice(0, keepChars) : ""}…[redacted]`);
  }
  return masked;
}

interface StoredMessage extends MailboxMessage {
  /** Ids this recipient has seen; peeking never touches this. */
  seenBy: Set<string>;
}

/**
 * IO-free mailbox core with Codeman's invariants: read until ack, receiver-only
 * seen marking, bounded inboxes that refuse loudly, TTL from createdAt, and a
 * waitingSince marker per session. Persistence and archiving are injected hooks.
 */
export class MailboxStore {
  private readonly messages: StoredMessage[] = [];
  private readonly waiting = new Map<string, string>();
  private readonly now: () => Date;
  private readonly ttlMs: number;
  private readonly maxMessagesPerInbox: number;
  private readonly maxMessageBytes: number;
  private readonly maxInboxBytes: number;
  private readonly onPost: ((message: MailboxMessage) => void) | undefined;
  private readonly onChange: (() => void) | undefined;
  private readonly onArchive: ((entry: MailboxArchiveEntry) => void) | undefined;

  constructor(options: MailboxStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMs ?? MAILBOX_DEFAULT_TTL_MS;
    this.maxMessagesPerInbox = options.maxMessagesPerInbox ?? MAILBOX_MAX_MESSAGES_PER_INBOX;
    this.maxMessageBytes = options.maxMessageBytes ?? MAILBOX_MAX_MESSAGE_BYTES;
    this.maxInboxBytes = options.maxInboxBytes ?? MAILBOX_MAX_INBOX_BYTES;
    this.onPost = options.onPost;
    this.onChange = options.onChange;
    this.onArchive = options.onArchive;
  }

  /** Stores a message for `to`; refuses loudly when any bound would be crossed. */
  post(input: { to: string; from?: string; text: string; nudge?: boolean }): MailboxMessage {
    if (input.to.trim() === "") throw new Error("Recipient session id is required");
    if (input.text.trim() === "") throw new Error("Message text is required");
    const messageBytes = Buffer.byteLength(input.text, "utf8");
    if (messageBytes > this.maxMessageBytes) {
      throw new MailboxLimitError(`Message exceeds the ${String(this.maxMessageBytes)}-byte limit (${String(messageBytes)} bytes)`);
    }
    this.sweepExpired();
    const inbox = this.messages.filter((message) => message.to === input.to);
    if (inbox.length >= this.maxMessagesPerInbox) {
      throw new MailboxLimitError(`Inbox for ${input.to} is full (${String(this.maxMessagesPerInbox)} messages); oldest messages are never dropped`);
    }
    const inboxBytes = inbox.reduce((total, message) => total + Buffer.byteLength(message.text, "utf8"), 0);
    if (inboxBytes + messageBytes > this.maxInboxBytes) {
      throw new MailboxLimitError(`Inbox for ${input.to} would exceed the ${String(this.maxInboxBytes)}-byte limit`);
    }
    const message: StoredMessage = {
      id: randomUUID(),
      from: input.from,
      to: input.to,
      text: input.text,
      createdAt: this.now().toISOString(),
      nudge: input.nudge ?? true,
      seenBy: new Set(),
    };
    this.messages.push(message);
    if (this.onArchive !== undefined) {
      this.onArchive({ id: message.id, from: message.from, to: message.to, text: maskSecrets(message.text), createdAt: message.createdAt });
    }
    try {
      this.onPost?.(publicMessage(message));
    } catch {
      // A listener never breaks a post.
    }
    this.onChange?.();
    return publicMessage(message);
  }

  /**
   * Hands out every pending message without removing anything. A read with
   * `receiver: true` marks what it handed out as seen; any other read is a
   * peek and changes nothing.
   */
  read(sessionId: string, options: { receiver: boolean }): MailboxReadResult {
    this.sweepExpired();
    const pending = this.messages.filter((message) => message.to === sessionId);
    const unseenBefore = pending.filter((message) => !message.seenBy.has(sessionId)).length;
    if (options.receiver) {
      let marked = false;
      for (const message of pending) {
        if (!message.seenBy.has(sessionId)) {
          message.seenBy.add(sessionId);
          marked = true;
        }
      }
      if (marked) this.onChange?.();
    }
    return { messages: pending.map(publicMessage), unseenBefore };
  }

  /**
   * Removes acknowledged messages. Without ids, only messages the recipient has
   * already seen are removed, so messages that arrived after the last read
   * survive the ack.
   */
  ack(sessionId: string, ids?: readonly string[]): number {
    this.sweepExpired();
    const idSet = ids === undefined ? undefined : new Set(ids);
    let removed = 0;
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message === undefined || message.to !== sessionId) continue;
      const matches = idSet === undefined ? message.seenBy.has(sessionId) : idSet.has(message.id);
      if (matches) {
        this.messages.splice(index, 1);
        removed += 1;
      }
    }
    if (removed > 0) this.onChange?.();
    return removed;
  }

  /** Records (or clears) when this session started waiting for mail. */
  setWaiting(sessionId: string, timestamp: string | null): void {
    if (timestamp === null) this.waiting.delete(sessionId);
    else this.waiting.set(sessionId, timestamp);
    this.onChange?.();
  }

  /** Archive search; the in-memory store has no durable archive. */
  searchArchive(_query: MailboxArchiveQuery): MailboxArchiveEntry[] {
    return [];
  }

  /** Per-session pending/unseen counts plus the waitingSince marker. */
  summary(): Record<string, MailboxSummaryEntry> {
    this.sweepExpired();
    const sessions = new Map<string, MailboxSummaryEntry>();
    const touch = (sessionId: string): MailboxSummaryEntry => {
      let entry = sessions.get(sessionId);
      if (entry === undefined) {
        entry = { pending: 0, unseen: 0, waitingSince: this.waiting.get(sessionId) ?? null };
        sessions.set(sessionId, entry);
      }
      return entry;
    };
    for (const sessionId of this.waiting.keys()) touch(sessionId);
    for (const message of this.messages) {
      const entry = touch(message.to);
      entry.pending += 1;
      if (!message.seenBy.has(message.to)) entry.unseen += 1;
    }
    return Object.fromEntries(sessions);
  }

  /** Whole-store snapshot for the persistence adapter. */
  snapshot(): { messages: MailboxMessage[]; seen: Record<string, string[]>; waiting: Record<string, string> } {
    this.sweepExpired();
    const seen: Record<string, string[]> = {};
    for (const message of this.messages) {
      for (const sessionId of message.seenBy) {
        (seen[sessionId] ??= []).push(message.id);
      }
    }
    return {
      messages: this.messages.map(publicMessage),
      seen,
      waiting: Object.fromEntries(this.waiting),
    };
  }

  /** Restores a persisted snapshot (ids, timestamps, seen marks; bounds apply later). */
  restore(snapshot: { messages: MailboxMessage[]; seen?: Record<string, string[]>; waiting?: Record<string, string> }): void {
    this.messages.length = 0;
    const seenByMessage = new Map<string, Set<string>>();
    for (const [sessionId, ids] of Object.entries(snapshot.seen ?? {})) {
      for (const id of ids) {
        let ids2 = seenByMessage.get(id);
        if (ids2 === undefined) {
          ids2 = new Set();
          seenByMessage.set(id, ids2);
        }
        ids2.add(sessionId);
      }
    }
    for (const message of snapshot.messages) {
      this.messages.push({ ...message, seenBy: seenByMessage.get(message.id) ?? new Set() });
    }
    this.waiting.clear();
    for (const [sessionId, timestamp] of Object.entries(snapshot.waiting ?? {})) this.waiting.set(sessionId, timestamp);
    this.sweepExpired();
  }

  private sweepExpired(): void {
    const cutoff = this.now().getTime() - this.ttlMs;
    let swept = false;
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message === undefined) continue;
      if (Date.parse(message.createdAt) <= cutoff) {
        this.messages.splice(index, 1);
        swept = true;
      }
    }
    if (swept) this.onChange?.();
  }
}

function publicMessage(message: StoredMessage): MailboxMessage {
  return { id: message.id, from: message.from, to: message.to, text: message.text, createdAt: message.createdAt, nudge: message.nudge };
}

const MAILBOX_STATE_FILE = "state.json";
const MAILBOX_ARCHIVE_FILE = "archive.jsonl";
const MAILBOX_FILE_MODE = 0o600;

/**
 * MailboxStore plus durable file persistence under `<dataDir>/mailbox/`:
 * state.json written atomically (temp file + rename, mode 0600) and an
 * append-only, secret-masked archive.jsonl.
 */
export class PersistentMailboxStore extends MailboxStore {
  private readonly statePath: string;
  private readonly archivePath: string;

  constructor(dataDir: string, options: MailboxStoreOptions = {}) {
    const archivePath = join(dataDir, "mailbox", MAILBOX_ARCHIVE_FILE);
    super({
      ...options,
      onArchive: (entry) => {
        mkdirSync(dirname(archivePath), { recursive: true });
        appendFileSync(archivePath, `${JSON.stringify(entry)}\n`, { mode: MAILBOX_FILE_MODE });
        options.onArchive?.(entry);
      },
    });
    this.statePath = join(dataDir, "mailbox", MAILBOX_STATE_FILE);
    this.archivePath = archivePath;
    this.restore(readState(this.statePath));
  }

  /** The archive file location, for search tooling and tests. */
  get archiveFilePath(): string {
    return this.archivePath;
  }

  /** Reads and filters the append-only archive. */
  override searchArchive(query: MailboxArchiveQuery): MailboxArchiveEntry[] {
    if (!existsSync(this.archivePath)) return [];
    const entries: MailboxArchiveEntry[] = [];
    for (const line of readFileSync(this.archivePath, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      const entry = parseArchiveEntry(parsed);
      if (entry === undefined) continue;
      if (query.text !== undefined && !entry.text.toLowerCase().includes(query.text.toLowerCase())) continue;
      if (query.from !== undefined && entry.from !== query.from) continue;
      if (query.to !== undefined && entry.to !== query.to) continue;
      if (query.since !== undefined && entry.createdAt < query.since) continue;
      entries.push(entry);
    }
    const ordered = entries.reverse();
    return query.limit === undefined ? ordered : ordered.slice(0, query.limit);
  }

  override post(input: { to: string; from?: string; text: string; nudge?: boolean }): MailboxMessage {
    const message = super.post(input);
    this.persist();
    return message;
  }

  override read(sessionId: string, options: { receiver: boolean }): MailboxReadResult {
    const result = super.read(sessionId, options);
    // Only persist when the read actually changed state: a peek or a read of
    // an empty/already-seen inbox must not create the state file.
    if (options.receiver && result.unseenBefore > 0) this.persist();
    return result;
  }

  override ack(sessionId: string, ids?: readonly string[]): number {
    const removed = super.ack(sessionId, ids);
    this.persist();
    return removed;
  }

  override setWaiting(sessionId: string, timestamp: string | null): void {
    super.setWaiting(sessionId, timestamp);
    this.persist();
  }

  private persist(): void {
    const state = this.snapshot();
    mkdirSync(dirname(this.statePath), { recursive: true });
    const temporaryPath = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: MAILBOX_FILE_MODE });
      renameSync(temporaryPath, this.statePath);
    } catch (error) {
      try {
        if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
      } catch {
        // The original failure is the one worth reporting.
      }
      throw error;
    }
  }
}

function readState(statePath: string): { messages: MailboxMessage[]; seen?: Record<string, string[]>; waiting?: Record<string, string> } {
  // A missing file is an empty mailbox, not an error.
  if (!existsSync(statePath)) return { messages: [] };
  const parsed: unknown = JSON.parse(readFileSync(statePath, "utf8"));
  if (!isRecord(parsed) || !Array.isArray(parsed["messages"])) throw new Error("Invalid mailbox state file");
  const messages: MailboxMessage[] = parsed["messages"].map(parseMessage);
  const seen = toStringArrayRecord(parsed["seen"]) ?? {};
  const waiting = toStringRecord(parsed["waiting"]) ?? {};
  return { messages, seen, waiting };
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return undefined;
    result[key] = entry;
  }
  return result;
}

function toStringArrayRecord(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string[]> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Array.isArray(entry) || !entry.every((item): item is string => typeof item === "string")) return undefined;
    result[key] = entry;
  }
  return result;
}

function parseArchiveEntry(record: Record<string, unknown>): MailboxArchiveEntry | undefined {
  const id = record["id"];
  const text = record["text"];
  const to = record["to"];
  const createdAt = record["createdAt"];
  if (typeof id !== "string" || typeof text !== "string" || typeof to !== "string" || typeof createdAt !== "string") return undefined;
  return { id, text, to, createdAt, from: typeof record["from"] === "string" ? record["from"] : undefined };
}

function parseMessage(value: unknown): MailboxMessage {
  if (!isRecord(value)) throw new Error("Invalid mailbox message");
  const id = requireString(value, "id");
  const to = requireString(value, "to");
  const text = requireString(value, "text");
  const createdAt = requireString(value, "createdAt");
  return {
    id,
    from: typeof value["from"] === "string" ? value["from"] : undefined,
    to,
    text,
    createdAt,
    nudge: value["nudge"] !== false,
  };
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string") throw new Error(`Invalid mailbox state: ${field} must be a string`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}