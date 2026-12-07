import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { piWebDataDir } from "../../../config.js";
import type { SessionBackend } from "../../../shared/apiTypes.js";

/** A non-Pi session tracked outside the Pi transcript system, keyed by its id. */
export interface SessionBackendRecord {
  id: string;
  backend: Exclude<SessionBackend, "pi">;
  cwd: string;
  externalSessionId: string;
  name?: string;
  created: string;
  modified: string;
  firstMessage?: string;
  messageCount?: number;
  archived?: boolean;
  archivedAt?: string;
}

/**
 * Storage contract for non-Pi session records. Consumed by the router and by
 * foreign-backend services (e.g. AntigravitySessionService); the concrete
 * {@link SessionBackendRegistry} adds JSON persistence on top.
 */
export interface SessionBackendRegistryLike {
  get(id: string): SessionBackendRecord | undefined;
  has(id: string): boolean;
  listByCwd(cwd: string, backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[];
  listAll(backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[];
  upsert(record: SessionBackendRecord): void;
  update(id: string, patch: Partial<Omit<SessionBackendRecord, "id" | "backend">>): SessionBackendRecord | undefined;
  delete(id: string): boolean;
}

export const SESSION_BACKEND_REGISTRY_FILE = "session-backends.json";

const BACKEND_STORE_FILE_MODE = 0o600;

export function defaultSessionBackendRegistryPath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return join(piWebDataDir(env, cwd), SESSION_BACKEND_REGISTRY_FILE);
}

export interface SessionBackendRegistryOptions {
  /** Explicit store file; defaults to `<piWebDataDir>/session-backends.json`. */
  filePath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

interface BackendFile {
  records: SessionBackendRecord[];
}

/**
 * Durable registry for foreign-backend sessions. Synchronous API by contract;
 * every mutation rewrites the whole file atomically (temp file + rename) so a
 * crash never leaves a half-written store behind.
 */
export class SessionBackendRegistry implements SessionBackendRegistryLike {
  private readonly filePath: string;
  private readonly records: Map<string, SessionBackendRecord>;

  constructor(options: SessionBackendRegistryOptions = {}) {
    this.filePath = options.filePath ?? defaultSessionBackendRegistryPath(options.env ?? process.env, options.cwd ?? process.cwd());
    this.records = readStore(this.filePath);
  }

  get(id: string): SessionBackendRecord | undefined {
    const record = this.records.get(id);
    return record === undefined ? undefined : { ...record };
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  listByCwd(cwd: string, backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[] {
    return this.listAll(backend).filter((record) => record.cwd === cwd);
  }

  listAll(backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[] {
    return [...this.records.values()]
      .filter((record) => backend === undefined || record.backend === backend)
      .sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0))
      .map((record) => ({ ...record }));
  }

  upsert(record: SessionBackendRecord): void {
    this.records.set(record.id, { ...record });
    this.write();
  }

  update(id: string, patch: Partial<Omit<SessionBackendRecord, "id" | "backend">>): SessionBackendRecord | undefined {
    const current = this.records.get(id);
    if (current === undefined) return undefined;
    const next: SessionBackendRecord = { ...current, ...patch, id: current.id, backend: current.backend };
    this.records.set(id, next);
    this.write();
    return { ...next };
  }

  delete(id: string): boolean {
    if (!this.records.delete(id)) return false;
    this.write();
    return true;
  }

  private write(): void {
    const data: BackendFile = { records: [...this.records.values()] };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: BACKEND_STORE_FILE_MODE });
      renameSync(temporaryPath, this.filePath);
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

function readStore(filePath: string): Map<string, SessionBackendRecord> {
  // A missing file is an empty registry, not an error.
  if (!existsSync(filePath)) return new Map();
  const parsed = parseStoreFile(JSON.parse(readFileSync(filePath, "utf8")));
  return new Map(parsed.records.map((record) => [record.id, record]));
}

function parseStoreFile(value: unknown): BackendFile {
  if (!isRecord(value) || !Array.isArray(value["records"])) throw new Error("Invalid session backend registry file");
  return { records: value["records"].map(parseRecord) };
}

function parseRecord(value: unknown): SessionBackendRecord {
  if (!isRecord(value)) throw new Error("Invalid session backend record");
  const id = requireString(value, "id");
  const backend = value["backend"];
  if (backend !== "antigravity" && backend !== "claude") throw new Error("Invalid session backend record backend");
  const cwd = requireString(value, "cwd");
  const externalSessionId = requireString(value, "externalSessionId");
  const created = requireString(value, "created");
  const modified = requireString(value, "modified");
  const record: SessionBackendRecord = { id, backend, cwd, externalSessionId, created, modified };
  if (typeof value["name"] === "string") record.name = value["name"];
  if (typeof value["firstMessage"] === "string") record.firstMessage = value["firstMessage"];
  if (typeof value["messageCount"] === "number") record.messageCount = value["messageCount"];
  if (value["archived"] === true) record.archived = true;
  if (typeof value["archivedAt"] === "string") record.archivedAt = value["archivedAt"];
  return record;
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string") throw new Error(`Invalid session backend record: ${field} must be a string`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}