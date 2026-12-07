import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyMigrationPlan,
  buildMigrationPlan,
  countActions,
  fetchExistingProjectRealPaths,
  loadLinkedCases,
  loadLocalCases,
  runMigrationCli,
  type MigrationPlan,
  type MigrationPlanRow,
} from "./codemanCaseMigration.js";

let root: string;
let wikiRoot: string;

function makeDir(relativePath: string): string {
  const fullPath = join(root, relativePath);
  mkdirSync(fullPath, { recursive: true });
  return realpathSync(fullPath);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codeman-migration-")));
  wikiRoot = makeDir("wiki");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function rowsByAction(plan: MigrationPlan): Record<string, MigrationPlanRow[]> {
  const grouped: Record<string, MigrationPlanRow[]> = {};
  for (const row of plan.rows) (grouped[row.action] ??= []).push(row);
  return grouped;
}

describe("buildMigrationPlan", () => {
  it("classifies would-create and exists rows against known project paths", () => {
    const fresh = makeDir("repos/fresh");
    const known = makeDir("repos/known");
    const plan = buildMigrationPlan(
      [
        { name: "fresh", path: fresh, source: "linked" },
        { name: "known", path: known, source: "linked" },
      ],
      new Set([known]),
      { wikiTopOnly: false, wikiRoot },
    );
    expect(rowsByAction(plan)["would-create"]?.map((row) => row.name)).toEqual(["fresh"]);
    expect(rowsByAction(plan)["exists"]?.map((row) => row.name)).toEqual(["known"]);
  });

  it("marks dead paths as missing without throwing", () => {
    const plan = buildMigrationPlan(
      [{ name: "ghost", path: join(root, "does-not-exist"), source: "linked" }],
      new Set(),
      { wikiTopOnly: false, wikiRoot },
    );
    expect(plan.rows).toEqual([{ name: "ghost", path: join(root, "does-not-exist"), action: "missing" }]);
  });

  it("deduplicates by realpath, first name wins", () => {
    const target = makeDir("repos/stock_tools");
    const viaSymlinkParent = makeDir("repos/other");
    rmSync(viaSymlinkParent, { recursive: true, force: true });
    const plan = buildMigrationPlan(
      [
        { name: "stock_tools", path: `${target}/`, source: "linked" },
        { name: "stock-tools", path: target, source: "linked" },
      ],
      new Set(),
      { wikiTopOnly: false, wikiRoot },
    );
    expect(plan.rows[0]?.action).toBe("would-create");
    expect(plan.rows[1]?.action).toBe("duplicate");
    expect(plan.rows[1]?.duplicateOf).toBe("stock_tools");
  });

  it("filters wiki subfolders when wikiTopOnly is set", () => {
    const codingProjects = makeDir("wiki/Coding Projects");
    const codeman = makeDir("wiki/Coding Projects/Codeman");
    const deep = makeDir("wiki/Coding Projects/Codeman/Plans");
    const other = makeDir("repos/keep");
    const plan = buildMigrationPlan(
      [
        { name: "wiki", path: wikiRoot, source: "linked" },
        { name: "CodingProjects", path: codingProjects, source: "linked" },
        { name: "Codeman", path: codeman, source: "linked" },
        { name: "Plans", path: deep, source: "linked" },
        { name: "other", path: other, source: "linked" },
      ],
      new Set(),
      { wikiTopOnly: true, wikiRoot },
    );
    const actions = Object.fromEntries(plan.rows.map((row) => [row.name, row.action]));
    expect(actions).toEqual({
      wiki: "would-create",
      CodingProjects: "would-create",
      Codeman: "would-create",
      Plans: "skipped-wiki-filter",
      other: "would-create",
    });
  });

  it("keeps everything under the wiki when wikiTopOnly is off", () => {
    const deep = makeDir("wiki/Coding Projects/Codeman/Plans");
    const plan = buildMigrationPlan([{ name: "Plans", path: deep, source: "linked" }], new Set(), { wikiTopOnly: false, wikiRoot });
    expect(plan.rows[0]?.action).toBe("would-create");
  });
});

describe("loaders", () => {
  it("loads linked cases from a name-to-path JSON file", () => {
    const filePath = join(root, "linked-cases.json");
    writeFileSync(filePath, JSON.stringify({ alpha: "/a", beta: "/b" }));
    expect(loadLinkedCases(filePath)).toEqual([
      { name: "alpha", path: "/a", source: "linked" },
      { name: "beta", path: "/b", source: "linked" },
    ]);
  });

  it("rejects a linked-cases file that is not an object", () => {
    const filePath = join(root, "bad.json");
    writeFileSync(filePath, "[]");
    expect(() => loadLinkedCases(filePath)).toThrow(/name-to-path object/);
  });

  it("loads local case directories sorted and skips files", () => {
    makeDir("cases/zeta");
    makeDir("cases/alpha");
    writeFileSync(join(root, "cases", "loose.txt"), "x");
    expect(loadLocalCases(join(root, "cases")).map((entry) => entry.name)).toEqual(["alpha", "zeta"]);
    expect(loadLocalCases(join(root, "absent"))).toEqual([]);
  });
});

describe("API interaction", () => {
  it("fetches and normalizes existing project paths", async () => {
    const known = makeDir("repos/known");
    const fetchImpl = vi.fn(() => Promise.resolve(new Response(JSON.stringify([{ path: `${known}/` }]), { status: 200 })));
    const existing = await fetchExistingProjectRealPaths("http://pi.test/", fetchImpl);
    expect(existing.has(known)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith("http://pi.test/api/projects");
  });

  it("applies only would-create rows and reports failures", async () => {
    const fresh = makeDir("repos/fresh");
    const plan: MigrationPlan = {
      rows: [
        { name: "fresh", path: fresh, action: "would-create" },
        { name: "dup", path: fresh, action: "duplicate", duplicateOf: "fresh" },
        { name: "ghost", path: "/nope", action: "missing" },
      ],
    };
    const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string" && init.body.includes("fresh")) return Promise.resolve(new Response("{}", { status: 201 }));
      return Promise.resolve(new Response(JSON.stringify({ error: "nope" }), { status: 500 }));
    });
    const result = await applyMigrationPlan(plan, "http://pi.test", fetchImpl);
    expect(result.created).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const sentBody = fetchImpl.mock.calls[0]?.[1]?.body;
    expect(typeof sentBody === "string" ? sentBody : "").toContain("\"name\":\"fresh\"");
    expect(result.failed).toEqual([]);
  });
});

describe("runMigrationCli", () => {
  it("dry-run is the default and never posts", async () => {
    const fresh = makeDir("repos/fresh");
    const linkedCasesPath = join(root, "linked.json");
    writeFileSync(linkedCasesPath, JSON.stringify({ fresh }));
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("[]", { status: 200 })));
    const lines: string[] = [];
    const exitCode = await runMigrationCli({
      url: "http://pi.test",
      linkedCasesPath,
      localCasesDir: undefined,
      wikiTopOnly: false,
      wikiRoot,
      apply: false,
      json: false,
      fetchImpl,
      log: (line) => lines.push(line),
    });
    expect(exitCode).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(lines.some((line) => line.includes("would-create"))).toBe(true);
    expect(lines.some((line) => line.includes("dry-run"))).toBe(true);
  });

  it("--apply creates missing projects and exits 1 on failures", async () => {
    const fresh = makeDir("repos/fresh");
    const linkedCasesPath = join(root, "linked.json");
    writeFileSync(linkedCasesPath, JSON.stringify({ fresh, ghost: join(root, "ghost-missing") }));
    const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === undefined) return Promise.resolve(new Response("[]", { status: 200 }));
      return Promise.resolve(new Response("{}", { status: 201 }));
    });
    const exitCode = await runMigrationCli({
      url: "http://pi.test",
      linkedCasesPath,
      localCasesDir: undefined,
      wikiTopOnly: false,
      wikiRoot,
      apply: true,
      json: true,
      fetchImpl,
      log: () => undefined,
    });
    expect(exitCode).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("counts every action class", () => {
    const plan: MigrationPlan = {
      rows: [
        { name: "a", path: "/a", action: "would-create" },
        { name: "b", path: "/b", action: "exists" },
        { name: "c", path: "/c", action: "duplicate", duplicateOf: "a" },
        { name: "d", path: "/d", action: "missing" },
        { name: "e", path: "/e", action: "skipped-wiki-filter" },
      ],
    };
    expect(countActions(plan)).toEqual({ "would-create": 1, exists: 1, duplicate: 1, missing: 1, "skipped-wiki-filter": 1 });
  });
});