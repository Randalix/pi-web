import type { SessionBackend } from "../../../shared/apiTypes.js";

/**
 * Persisted registry row for one non-Pi backend session. Declared locally,
 * type-identical to the Phase-1 shared contract; the integration branch binds
 * it to `custom/sessionBackendRegistry.ts` when the router lands.
 */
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

/** Storage operations the Antigravity session service needs from the backend registry. */
export interface SessionBackendRegistryLike {
  get(id: string): SessionBackendRecord | undefined;
  has(id: string): boolean;
  listByCwd(cwd: string, backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[];
  listAll(backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[];
  upsert(record: SessionBackendRecord): void;
  update(id: string, patch: Partial<Omit<SessionBackendRecord, "id" | "backend">>): SessionBackendRecord | undefined;
  delete(id: string): boolean;
}

/** In-memory registry used as the default and by unit tests. */
export class InMemorySessionBackendRegistry implements SessionBackendRegistryLike {
  private readonly records = new Map<string, SessionBackendRecord>();

  get(id: string): SessionBackendRecord | undefined {
    return this.records.get(id);
  }

  has(id: string): boolean {
    return this.records.has(id);
  }

  listByCwd(cwd: string, backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[] {
    return this.listAll(backend).filter((record) => record.cwd === cwd);
  }

  listAll(backend?: Exclude<SessionBackend, "pi">): SessionBackendRecord[] {
    return [...this.records.values()].filter((record) => backend === undefined || record.backend === backend);
  }

  upsert(record: SessionBackendRecord): void {
    this.records.set(record.id, { ...record });
  }

  update(id: string, patch: Partial<Omit<SessionBackendRecord, "id" | "backend">>): SessionBackendRecord | undefined {
    const record = this.records.get(id);
    if (record === undefined) return undefined;
    const updated = { ...record, ...patch };
    this.records.set(id, updated);
    return updated;
  }

  delete(id: string): boolean {
    return this.records.delete(id);
  }
}