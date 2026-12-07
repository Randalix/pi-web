#!/usr/bin/env node
// pi-web-agent: cross-backend CLI for the pi-web mailbox and sessions.
// Pure Node 22 ESM; runs without a build step: node scripts/pi-web-agent.mjs ...
// Testable core: runAgentCli(argv, { env, fetchImpl, stdout, stderr, stdin }).
//
// Environment:
//   PI_WEB_API_URL      pi-web API base (default http://127.0.0.1:8504)
//   PI_WEB_SESSION_ID   this agent's session id; sent as X-Pi-Web-Session-Id and
//                       used as default recipient for inbox/ack (--session overrides)
//   PI_WEB_SESSION_CWD  default workspace for ls/spawn (fallback: process.cwd())

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_API_URL = "http://127.0.0.1:8504";
const INBOX_WAIT_SLICE_MS = 60_000;
const BACKENDS = ["pi", "antigravity", "claude"];

const HELP = `pi-web-agent — talk to the pi-web mailbox and sessions from any backend.

Usage: pi-web-agent <command> [options]

Commands:
  ls [--cwd <dir>] [--all] [--json]              List sessions (BACKEND, PENDING, WAIT); --all spans all projects.
  spawn [--cwd <dir>] [--backend pi|antigravity|claude] [--prompt <text>] [--json]
                                                 Create a session, optionally prompt it immediately.
  post <sessionId> [text...] [--no-nudge] [--from <id>] [--json]
                                                 Post text to a session mailbox; empty text or "-" reads stdin.
  inbox [--session <id>] [--peek] [--wait <ms>] [--json]
                                                 Show pending posts; --wait slices above 60s, exit 2 on timeout.
  ack [ids...] [--session <id>] [--json]         Acknowledge everything read, or the given message ids.
  summary [--json]                               Show sessions with open messages or waitingSince.
  archiv [--q <text>] [--from <id>] [--to <id>] [--since <ISO>] [--limit <n>] [--json]
                                                 Search the read-only mailbox archive.
  --help                                        Show this help.

Reminder: run \`ack\` only after you have handled the messages \`inbox\` showed.
Exit codes: 0 success, 1 error, 2 inbox wait timeout.`;

/** Minimal `--flag value` / `--flag` tokenizer; unknown flags count as booleans. */
function parseArgs(args, valueFlags) {
  const positionals = [];
  const values = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (valueFlags.has(name) && index + 1 < args.length) {
        values.set(name, args[index + 1]);
        index += 1;
      } else {
        values.set(name, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, values };
}

async function readProcessStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Run the CLI. Returns the process exit code: 0 success, 1 error, 2 inbox
 * wait timeout. Every IO dependency is injectable for tests.
 */
export async function runAgentCli(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const readStdin = deps.stdin ?? readProcessStdin;
  const baseUrl = String(env["PI_WEB_API_URL"] || DEFAULT_API_URL).replace(/\/+$/, "");
  const defaultCwd = env["PI_WEB_SESSION_CWD"] || process.cwd();

  const print = (text) => { stdout.write(`${text}\n`); };
  const fail = async (message) => { stderr.write(`${message}\n`); return 1; };

  const args = [...argv];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    print(HELP);
    return 0;
  }
  const [command, ...rest] = args;
  const parsed = parseArgs(rest, new Set(["cwd", "backend", "prompt", "session", "from", "wait", "q", "to", "since", "limit"]));
  const { positionals, values } = parsed;
  const json = values.has("json");
  const sessionId = values.get("session") ?? env["PI_WEB_SESSION_ID"] ?? undefined;
  const cwd = typeof values.get("cwd") === "string" ? values.get("cwd") : defaultCwd;

  /** JSON request against the pi-web API; never throws, reports `{ error }` instead. */
  async function request(method, path, options = {}) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(sessionId === undefined ? {} : { "x-pi-web-session-id": sessionId }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch (error) {
      return { error: `request to ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    const text = await response.text();
    let payload;
    if (text !== "") {
      try { payload = JSON.parse(text); } catch { payload = undefined; }
    }
    if (!response.ok) {
      const detail = typeof payload?.["error"] === "string" ? payload["error"] : text.slice(0, 200);
      return { error: `${method} ${path} returned HTTP ${String(response.status)}${detail === "" ? "" : `: ${detail}`}` };
    }
    return { payload };
  }

  switch (command) {
    case "ls": {
      const all = values.has("all");
      const sessions = [];
      if (all) {
        const projects = await request("GET", "/api/projects");
        if (projects.error !== undefined) return fail(projects.error);
        const list = Array.isArray(projects.payload) ? projects.payload : projects.payload?.["projects"] ?? [];
        for (const project of list) {
          const projectPath = project?.["path"] ?? project?.["cwd"];
          if (typeof projectPath !== "string" || projectPath === "") continue;
          const listed = await request("GET", `/api/sessions?cwd=${encodeURIComponent(projectPath)}`);
          if (listed.error !== undefined) { stderr.write(`warning: ${listed.error}\n`); continue; }
          sessions.push(...(Array.isArray(listed.payload) ? listed.payload : []));
        }
      } else {
        const listed = await request("GET", `/api/sessions?cwd=${encodeURIComponent(cwd)}`);
        if (listed.error !== undefined) return fail(listed.error);
        sessions.push(...(Array.isArray(listed.payload) ? listed.payload : []));
      }
      const summary = await request("GET", "/api/mailbox/summary");
      if (summary.error !== undefined) stderr.write(`warning: ${summary.error}\n`);
      const mailbox = summary.payload?.["sessions"] ?? {};
      if (json) {
        print(JSON.stringify(sessions.map((session) => ({ ...session, mailbox: mailbox[session?.["id"]] ?? null })), null, 2));
        return 0;
      }
      if (sessions.length === 0) { print("No sessions."); return 0; }
      print("SESSION_ID                              BACKEND       PENDING  WAIT                NAME");
      for (const session of sessions) {
        const entry = mailbox[session["id"]] ?? {};
        const pending = entry["pending"] === undefined ? "-" : String(entry["pending"]);
        const wait = entry["waitingSince"] === undefined ? "-" : String(entry["waitingSince"]);
        const name = session["name"] ?? session["firstMessage"] ?? session["id"];
        print(`${String(session["id"]).padEnd(38)}  ${String(session["backend"] ?? "pi").padEnd(13)}  ${pending.padEnd(7)}  ${wait.padEnd(20)}  ${name}`);
      }
      return 0;
    }
    case "spawn": {
      const backend = typeof values.get("backend") === "string" ? values.get("backend") : undefined;
      if (backend !== undefined && !BACKENDS.includes(backend)) return fail(`unknown backend "${backend}"; expected one of: ${BACKENDS.join(", ")}`);
      const created = await request("POST", "/api/sessions", { body: { cwd, ...(backend === undefined ? {} : { backend }) } });
      if (created.error !== undefined) return fail(created.error);
      const session = created.payload;
      if (typeof session?.["id"] !== "string") return fail("POST /api/sessions returned no session id");
      const prompt = typeof values.get("prompt") === "string" ? values.get("prompt") : undefined;
      if (prompt !== undefined) {
        const prompted = await request("POST", `/api/sessions/${encodeURIComponent(session["id"])}/prompt`, { body: { cwd: session["cwd"] ?? cwd, text: prompt } });
        if (prompted.error !== undefined) return fail(prompted.error);
      }
      if (json) { print(JSON.stringify(session, null, 2)); return 0; }
      print(`Created session ${session["id"]} (backend ${session["backend"] ?? "pi"})${prompt === undefined ? "" : " and sent the initial prompt"}.`);
      return 0;
    }
    case "post": {
      const [target, ...textArgs] = positionals;
      if (target === undefined) return fail("usage: pi-web-agent post <sessionId> [text...]");
      let text = textArgs.join(" ");
      if (text.trim() === "" || textArgs.join(" ") === "-") text = await readStdin();
      if (text === "") return fail("refusing to post empty text");
      const from = typeof values.get("from") === "string" ? values.get("from") : undefined;
      const posted = await request("POST", `/api/mailbox/${encodeURIComponent(target)}/post`, {
        body: { text, ...(from === undefined ? {} : { from }), ...(values.has("no-nudge") ? { noNudge: true } : {}) },
      });
      if (posted.error !== undefined) return fail(posted.error);
      if (json) { print(JSON.stringify(posted.payload ?? { posted: true }, null, 2)); return 0; }
      print(`Posted to ${target}.`);
      return 0;
    }
    case "inbox": {
      if (sessionId === undefined) return fail("no session id: pass --session <id> or set PI_WEB_SESSION_ID");
      const peek = values.has("peek");
      const waitFlag = typeof values.get("wait") === "string" ? values.get("wait") : undefined;
      const waitMs = waitFlag === undefined ? undefined : Number.parseInt(waitFlag, 10);
      if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 0)) return fail("--wait expects a non-negative integer number of milliseconds");
      const fetchInbox = async (waitSlice) => {
        const params = new URLSearchParams();
        if (peek) params.set("peek", "1");
        if (waitSlice !== undefined) params.set("wait", String(waitSlice));
        const query = params.toString();
        return request("GET", `/api/mailbox/${encodeURIComponent(sessionId)}/inbox${query === "" ? "" : `?${query}`}`);
      };
      const hasMessages = (result) => Array.isArray(result.payload?.["messages"]) && result.payload["messages"].length > 0;
      let result;
      if (waitMs === undefined || waitMs <= INBOX_WAIT_SLICE_MS) {
        result = await fetchInbox(waitMs);
      } else {
        // Long waits exceed the server's own bound; slice them into 60s waits.
        let remaining = waitMs;
        result = await fetchInbox(Math.min(INBOX_WAIT_SLICE_MS, remaining));
        remaining -= INBOX_WAIT_SLICE_MS;
        while (!result.error && !hasMessages(result) && remaining > 0) {
          const slice = Math.min(INBOX_WAIT_SLICE_MS, remaining);
          result = await fetchInbox(slice);
          remaining -= slice;
        }
      }
      if (result.error !== undefined) return fail(result.error);
      if (!hasMessages(result)) {
        if (json) { print(JSON.stringify(result.payload ?? { messages: [] }, null, 2)); return 2; }
        print(waitMs === undefined ? "No pending messages." : `No pending messages after waiting ${String(waitMs)}ms.`);
        return 2;
      }
      if (json) { print(JSON.stringify(result.payload, null, 2)); return 0; }
      for (const message of result.payload["messages"]) {
        print(`[${String(message["from"] ?? "?")}] ${String(message["id"] ?? "")} ${String(message["text"] ?? "")}`);
      }
      print("Acknowledge with `pi-web-agent ack` only after handling these messages.");
      return 0;
    }
    case "ack": {
      if (sessionId === undefined) return fail("no session id: pass --session <id> or set PI_WEB_SESSION_ID");
      const ids = positionals.filter((value) => !value.startsWith("--"));
      const acknowledged = await request("POST", `/api/mailbox/${encodeURIComponent(sessionId)}/ack`, { body: ids.length === 0 ? {} : { ids } });
      if (acknowledged.error !== undefined) return fail(acknowledged.error);
      if (json) { print(JSON.stringify(acknowledged.payload ?? { acknowledged: true }, null, 2)); return 0; }
      print(ids.length === 0 ? "Acknowledged everything shown in the inbox." : `Acknowledged ${String(ids.length)} message(s).`);
      return 0;
    }
    case "summary": {
      const summary = await request("GET", "/api/mailbox/summary");
      if (summary.error !== undefined) return fail(summary.error);
      if (json) { print(JSON.stringify(summary.payload ?? { sessions: {} }, null, 2)); return 0; }
      const sessions = summary.payload?.["sessions"] ?? {};
      const entries = Object.entries(sessions).filter(([, entry]) =>
        (entry?.["pending"] ?? 0) > 0 || (entry?.["unseen"] ?? 0) > 0 || entry?.["waitingSince"] !== undefined);
      if (entries.length === 0) { print("No open mailbox activity."); return 0; }
      for (const [id, entry] of entries) {
        const waiting = entry["waitingSince"] === undefined ? "" : ` waitingSince=${String(entry["waitingSince"])}`;
        print(`${id}  pending=${String(entry["pending"] ?? 0)} unseen=${String(entry["unseen"] ?? 0)}${waiting}`);
      }
      return 0;
    }
    case "archiv": {
      const params = new URLSearchParams();
      for (const [flag, key] of [["q", "q"], ["from", "from"], ["to", "to"], ["since", "since"], ["limit", "limit"]]) {
        const value = values.get(flag);
        if (typeof value === "string") params.set(key, value);
      }
      const query = params.toString();
      const archived = await request("GET", `/api/mailbox/archive${query === "" ? "" : `?${query}`}`);
      if (archived.error !== undefined) return fail(archived.error);
      if (json) { print(JSON.stringify(archived.payload ?? {}, null, 2)); return 0; }
      // The archive route answers with `entries`; accept a bare array for robustness.
      const messages = Array.isArray(archived.payload) ? archived.payload : archived.payload?.["entries"] ?? [];
      if (messages.length === 0) { print("No archived messages matched."); return 0; }
      for (const message of messages) {
        print(`[${String(message["from"] ?? "?")} → ${String(message["to"] ?? "?")}] ${String(message["createdAt"] ?? message["date"] ?? "")} ${String(message["text"] ?? "")}`);
      }
      return 0;
    }
    default:
      return fail(`unknown command "${command}"; run pi-web-agent --help`);
  }
}

/**
 * Compare on real paths: when the CLI runs through a symlink on PATH
 * (e.g. ~/.local/bin/pi-web-agent), argv[1] is the link while import.meta.url
 * is already the resolved target. realpathSync normalizes both sides; a path
 * that cannot be resolved (deleted, exotic filesystem) falls back to resolve().
 */
function realOrResolved(path) {
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

const invokedDirectly = process.argv[1] !== undefined
  && realOrResolved(process.argv[1]) === realOrResolved(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runAgentCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}