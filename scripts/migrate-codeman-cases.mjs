#!/usr/bin/env -S npx tsx
/**
 * Migrates Codeman linked cases into pi-web projects (idempotent).
 *
 * Dry-run is the default; --apply creates missing projects via POST /api/projects.
 * See src/server/sessions/custom/codemanCaseMigration.ts for the core logic.
 */
import { runMigrationCli, defaultLinkedCasesPath, defaultLocalCasesDir } from "../src/server/sessions/custom/codemanCaseMigration.js";

function usage() {
  return [
    "Usage: npx tsx scripts/migrate-codeman-cases.mjs [options]",
    "",
    "  --url <baseUrl>            pi-web base URL (default http://127.0.0.1:8504)",
    "  --linked-cases <path>      linked-cases.json (default ~/.codeman/linked-cases.json)",
    "  --include-local-cases      also migrate subdirectories of the local cases dir",
    "  --local-cases-dir <path>   local cases dir (default ~/codeman-cases)",
    "  --wiki-top-only            under /home/joe/wiki keep only root, Coding Projects, Codeman",
    "  --wiki-root <path>         wiki root for --wiki-top-only (default /home/joe/wiki)",
    "  --dry-run                  show the plan without creating anything (default)",
    "  --apply                    create missing projects (default is dry-run)",
    "  --json                     machine-readable output",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    url: "http://127.0.0.1:8504",
    linkedCasesPath: defaultLinkedCasesPath(),
    localCasesDir: undefined,
    wikiTopOnly: false,
    wikiRoot: "/home/joe/wiki",
    apply: false,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`Missing value for ${String(argument)}`);
      index += 1;
      return value;
    };
    switch (argument) {
      case "--url": options.url = next() ?? options.url; break;
      case "--linked-cases": options.linkedCasesPath = next() ?? options.linkedCasesPath; break;
      case "--include-local-cases": options.localCasesDir = options.localCasesDir ?? defaultLocalCasesDir(); break;
      case "--local-cases-dir": options.localCasesDir = next() ?? options.localCasesDir; break;
      case "--wiki-top-only": options.wikiTopOnly = true; break;
      case "--wiki-root": options.wikiRoot = next() ?? options.wikiRoot; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--json": options.json = true; break;
      case "--help": case "-h": console.log(usage()); return null;
      default: throw new Error(`Unknown option: ${String(argument)}`);
    }
  }
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (options !== null) {
    process.exitCode = await runMigrationCli(options);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}