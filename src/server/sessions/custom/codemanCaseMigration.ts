import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** A Codeman case as recorded on disk, before normalization. */
export interface CodemanCaseEntry {
  /** Display name from the case registry (linked-cases.json key or folder name). */
  name: string;
  /** Recorded filesystem path (may be dead, symlinked, or duplicated). */
  path: string;
  /** Where the entry came from; linked cases win over local case folders. */
  source: "linked" | "local";
}

export type MigrationRowAction = "would-create" | "exists" | "duplicate" | "missing" | "skipped-wiki-filter";

/** One planned (or skipped) case in the migration report. */
export interface MigrationPlanRow {
  name: string;
  /** Resolved realpath for existing paths; the recorded path otherwise. */
  path: string;
  action: MigrationRowAction;
  /** Canonical name of the earlier entry with the same realpath (action "duplicate"). */
  duplicateOf?: string;
}

export interface MigrationPlan {
  rows: MigrationPlanRow[];
}

export interface MigrationFilterOptions {
  /** Keep only the wiki root, "Coding Projects", and "Coding Projects/Codeman" under the wiki root. */
  wikiTopOnly: boolean;
  /** Absolute wiki root used by the --wiki-top-only filter. */
  wikiRoot: string;
}

export const DEFAULT_WIKI_ROOT = "/home/joe/wiki";

/** Paths kept by --wiki-top-only, relative to the wiki root. */
const WIKI_TOP_LEVEL_KEEP = ["", "Coding Projects", join("Coding Projects", "Codeman")];

/**
 * Pure planning core: normalize, deduplicate, filter, and classify every
 * recorded case against the projects pi-web already knows. No IO, no network —
 * the CLI layer feeds it real data and prints the result.
 */
export function buildMigrationPlan(
  entries: readonly CodemanCaseEntry[],
  existingProjectRealPaths: ReadonlySet<string>,
  options: MigrationFilterOptions,
): MigrationPlan {
  const rows: MigrationPlanRow[] = [];
  const seenRealPaths = new Map<string, string>();
  for (const entry of entries) {
    const recorded = isAbsolute(entry.path) ? entry.path : resolve(entry.path);
    let realPath: string;
    try {
      realPath = realpathSync(recorded);
      if (!statSync(realPath).isDirectory()) {
        rows.push({ name: entry.name, path: recorded, action: "missing" });
        continue;
      }
    } catch {
      rows.push({ name: entry.name, path: recorded, action: "missing" });
      continue;
    }
    const canonical = seenRealPaths.get(realPath);
    if (canonical !== undefined) {
      rows.push({ name: entry.name, path: realPath, action: "duplicate", duplicateOf: canonical });
      continue;
    }
    seenRealPaths.set(realPath, entry.name);
    if (options.wikiTopOnly && isWikiPathOutsideKeptTopLevel(realPath, options.wikiRoot)) {
      rows.push({ name: entry.name, path: realPath, action: "skipped-wiki-filter" });
      continue;
    }
    rows.push({ name: entry.name, path: realPath, action: existingProjectRealPaths.has(realPath) ? "exists" : "would-create" });
  }
  return { rows };
}

/** True for paths under the wiki root that --wiki-top-only does not keep. */
function isWikiPathOutsideKeptTopLevel(realPath: string, wikiRoot: string): boolean {
  if (realPath !== wikiRoot && !realPath.startsWith(`${wikiRoot}/`)) return false;
  const relative = realPath.slice(wikiRoot.length).replace(/^\//u, "");
  return !WIKI_TOP_LEVEL_KEEP.includes(relative);
}

/** Reads `~/.codeman/linked-cases.json` (name → path map). */
export function loadLinkedCases(filePath: string): CodemanCaseEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (!isRecord(parsed)) throw new Error("Linked cases file must contain a name-to-path object");
  return Object.entries(parsed).map(([name, path]) => ({ name, path: String(path), source: "linked" as const }));
}

/** Every immediate subdirectory of a Codeman local-cases folder becomes a case. */
export function loadLocalCases(dirPath: string): CodemanCaseEntry[] {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath)
    .filter((name) => {
      try {
        return statSync(join(dirPath, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort()
    .map((name) => ({ name, path: join(dirPath, name), source: "local" as const }));
}

export interface ProjectListing {
  path: string;
}

/** Fetches the current pi-web projects and returns their realpaths for comparison. */
export async function fetchExistingProjectRealPaths(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<Set<string>> {
  const response = await fetchImpl(`${baseUrl.replace(/\/$/u, "")}/api/projects`);
  if (!response.ok) throw new Error(`GET /api/projects failed with HTTP ${String(response.status)}`);
  const parsed: unknown = await response.json();
  if (!Array.isArray(parsed)) throw new Error("GET /api/projects must return an array");
  const realPaths = new Set<string>();
  for (const project of parsed) {
    if (isRecord(project) && typeof project["path"] === "string") {
      try {
        realPaths.add(realpathSync(project["path"]));
      } catch {
        realPaths.add(project["path"]);
      }
    }
  }
  return realPaths;
}

export interface ApplyResult {
  created: number;
  failed: { name: string; path: string; error: string }[];
}

/** Creates every "would-create" row via POST /api/projects. */
export async function applyMigrationPlan(plan: MigrationPlan, baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<ApplyResult> {
  const result: ApplyResult = { created: 0, failed: [] };
  for (const row of plan.rows) {
    if (row.action !== "would-create") continue;
    try {
      const response = await fetchImpl(`${baseUrl.replace(/\/$/u, "")}/api/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: row.path, name: row.name }),
      });
      if (!response.ok) {
        result.failed.push({ name: row.name, path: row.path, error: `HTTP ${String(response.status)}` });
        continue;
      }
      result.created += 1;
    } catch (error) {
      result.failed.push({ name: row.name, path: row.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export interface MigrationCliOptions {
  url: string;
  linkedCasesPath: string;
  localCasesDir: string | undefined;
  wikiTopOnly: boolean;
  wikiRoot: string;
  apply: boolean;
  json: boolean;
  /** Injected for tests; defaults to the real fetch. */
  fetchImpl?: typeof fetch;
  /** Injected output sinks; default to console. */
  log?: (line: string) => void;
}

export function defaultLinkedCasesPath(): string {
  return join(homedir(), ".codeman", "linked-cases.json");
}

export function defaultLocalCasesDir(): string {
  return join(homedir(), "codeman-cases");
}

/** CLI entry point used by scripts/migrate-codeman-cases.mjs. Dry-run is the default. */
export async function runMigrationCli(options: MigrationCliOptions): Promise<number> {
  const log = options.log ?? ((line: string) => {
    console.log(line);
  });
  const entries = [
    ...loadLinkedCases(options.linkedCasesPath),
    ...(options.localCasesDir === undefined ? [] : loadLocalCases(options.localCasesDir)),
  ];
  const existing = await fetchExistingProjectRealPaths(options.url, options.fetchImpl ?? fetch);
  const plan = buildMigrationPlan(entries, existing, { wikiTopOnly: options.wikiTopOnly, wikiRoot: options.wikiRoot });

  if (options.json) {
    log(JSON.stringify({ url: options.url, applied: options.apply, plan }, null, 2));
  } else {
    for (const row of plan.rows) {
      const suffix = row.action === "duplicate" && row.duplicateOf !== undefined ? ` (duplicate of ${row.duplicateOf})` : "";
      log(`${row.action.padEnd(20)} ${row.name}${suffix} → ${row.path}`);
    }
    const counts = countActions(plan);
    log(`-- ${String(counts["would-create"])} would-create, ${String(counts.exists)} exists, ${String(counts.duplicate)} duplicate, ${String(counts.missing)} missing, ${String(counts["skipped-wiki-filter"])} skipped-wiki-filter`);
  }

  if (!options.apply) {
    log("dry-run only; re-run with --apply to create missing projects");
    return 0;
  }
  const applied = await applyMigrationPlan(plan, options.url, options.fetchImpl ?? fetch);
  log(`applied: ${String(applied.created)} created, ${String(applied.failed.length)} failed`);
  for (const failure of applied.failed) log(`  failed: ${failure.name} → ${failure.path}: ${failure.error}`);
  return applied.failed.length === 0 ? 0 : 1;
}

export function countActions(plan: MigrationPlan): Record<MigrationRowAction, number> {
  const counts: Record<MigrationRowAction, number> = { "would-create": 0, exists: 0, duplicate: 0, missing: 0, "skipped-wiki-filter": 0 };
  for (const row of plan.rows) counts[row.action] += 1;
  return counts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}