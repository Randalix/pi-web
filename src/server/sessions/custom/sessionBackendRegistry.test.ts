import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionBackendRecord } from "./sessionBackendRegistry.js";
import { SessionBackendRegistry, SESSION_BACKEND_REGISTRY_FILE, defaultSessionBackendRegistryPath } from "./sessionBackendRegistry.js";

let dataDir: string;

function record(overrides: Partial<SessionBackendRecord> & Pick<SessionBackendRecord, "id" | "backend" | "cwd" | "externalSessionId">): SessionBackendRecord {
  return {
    created: "2026-12-07T10:00:00.000Z",
    modified: "2026-12-07T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "session-backend-registry-"));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function registry(): SessionBackendRegistry {
  return new SessionBackendRegistry({ filePath: join(dataDir, SESSION_BACKEND_REGISTRY_FILE) });
}

describe("SessionBackendRegistry", () => {
  it("starts empty when the file is missing and creates it on first write", () => {
    const store = registry();
    expect(store.listAll()).toEqual([]);
    expect(existsSync(join(dataDir, SESSION_BACKEND_REGISTRY_FILE))).toBe(false);

    store.upsert(record({ id: "s1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));
    expect(existsSync(join(dataDir, SESSION_BACKEND_REGISTRY_FILE))).toBe(true);
  });

  it("persists records across re-instantiation", () => {
    const store = registry();
    store.upsert(record({ id: "s1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1", name: "First" }));
    store.upsert(record({ id: "s2", backend: "claude", cwd: "/other", externalSessionId: "ext-2", messageCount: 3 }));

    const reopened = registry();
    expect(reopened.get("s1")).toMatchObject({ id: "s1", backend: "antigravity", cwd: "/work", externalSessionId: "ext-1", name: "First" });
    expect(reopened.get("s2")).toMatchObject({ id: "s2", backend: "claude", externalSessionId: "ext-2", messageCount: 3 });
    expect(reopened.listAll()).toHaveLength(2);
  });

  it("returns copies so callers cannot mutate the store through them", () => {
    const store = registry();
    store.upsert(record({ id: "s1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));
    const fetched = store.get("s1");
    if (fetched !== undefined) fetched.name = "mutated";
    expect(store.get("s1")?.name).toBeUndefined();
  });

  it("filters listByCwd and listAll by backend", () => {
    const store = registry();
    store.upsert(record({ id: "a", backend: "claude", cwd: "/work", externalSessionId: "e1" }));
    store.upsert(record({ id: "b", backend: "antigravity", cwd: "/work", externalSessionId: "e2" }));
    store.upsert(record({ id: "c", backend: "claude", cwd: "/elsewhere", externalSessionId: "e3" }));

    expect(store.listByCwd("/work").map((entry) => entry.id).sort()).toEqual(["a", "b"]);
    expect(store.listByCwd("/work", "claude").map((entry) => entry.id)).toEqual(["a"]);
    expect(store.listAll("antigravity").map((entry) => entry.id)).toEqual(["b"]);
    expect(store.listAll()).toHaveLength(3);
  });

  it("sorts listings newest-first by modified", () => {
    const store = registry();
    store.upsert(record({ id: "old", backend: "claude", cwd: "/w", externalSessionId: "e1", modified: "2026-12-01T00:00:00.000Z" }));
    store.upsert(record({ id: "new", backend: "claude", cwd: "/w", externalSessionId: "e2", modified: "2026-12-07T00:00:00.000Z" }));
    expect(store.listAll().map((entry) => entry.id)).toEqual(["new", "old"]);
  });

  it("updates records without touching id or backend", () => {
    const store = registry();
    store.upsert(record({ id: "s1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));

    const updated = store.update("s1", { name: "Renamed", archived: true, archivedAt: "2026-12-07T12:00:00.000Z" });
    expect(updated).toMatchObject({ id: "s1", backend: "claude", name: "Renamed", archived: true });
    expect(store.update("missing", { name: "x" })).toBeUndefined();
    expect(registry().get("s1")).toMatchObject({ name: "Renamed", archived: true });
  });

  it("deletes records and reports unknown ids", () => {
    const store = registry();
    store.upsert(record({ id: "s1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));
    expect(store.delete("s1")).toBe(true);
    expect(store.delete("s1")).toBe(false);
    expect(store.has("s1")).toBe(false);
    expect(registry().listAll()).toEqual([]);
  });

  it("writes the file atomically without leftover temp files", () => {
    const store = registry();
    store.upsert(record({ id: "s1", backend: "claude", cwd: "/work", externalSessionId: "ext-1" }));
    expect(JSON.parse(readFileSync(join(dataDir, SESSION_BACKEND_REGISTRY_FILE), "utf8"))).toStrictEqual({
      records: [expect.objectContaining({ id: "s1", backend: "claude", externalSessionId: "ext-1" })],
    });
    expect(existsSync(`${join(dataDir, SESSION_BACKEND_REGISTRY_FILE)}.tmp`)).toBe(false);
  });

  it("defaults its path under the pi-web data dir", () => {
    expect(defaultSessionBackendRegistryPath({ PI_WEB_DATA_DIR: dataDir }, "/ignored")).toBe(join(dataDir, SESSION_BACKEND_REGISTRY_FILE));
  });
});