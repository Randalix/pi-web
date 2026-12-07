import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAgentCli } from "../../../../scripts/pi-web-agent.mjs";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface HarnessOptions {
  /** Answer per call, in order; a function receives the recorded call. */
  responder: (call: RecordedCall, index: number) => { status?: number; payload?: unknown; text?: string };
  env?: Record<string, string | undefined>;
  stdin?: () => Promise<string>;
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (headers === undefined) return record;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { record[key] = value; });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) record[key] = value;
    return record;
  }
  for (const [key, value] of Object.entries(headers)) record[key] = value;
  return record;
}

function harness(options: HarnessOptions) {
  const calls: RecordedCall[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    const rawBody = init?.body;
    const parsedBody: unknown = typeof rawBody === "string" ? JSON.parse(rawBody) : undefined;
    const callUrl = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const call: RecordedCall = {
      url: callUrl,
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: parsedBody,
    };
    calls.push(call);
    const answer = options.responder(call, calls.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.payload === undefined ? "" : JSON.stringify(answer.payload));
    return Promise.resolve(new Response(text, { status }));
  };
  const result = {
    calls,
    out: () => out.join(""),
    err: () => err.join(""),
    run: (argv: string[]) => runAgentCli(argv, {
      env: options.env ?? {},
      fetchImpl,
      stdout: { write: (chunk: string) => { out.push(chunk); } },
      stderr: { write: (chunk: string) => { err.push(chunk); } },
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    }),
  };
  return result;
}

const sessionInfo = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, path: `/sessions/${id}.jsonl`, cwd: "/repo", created: "now", modified: "now",
  messageCount: 1, firstMessage: `first ${id}`, ...overrides,
});

describe("pi-web-agent post", () => {
  it("sends joined text arguments with the session header", async () => {
    const h = harness({ responder: () => ({ payload: { posted: true } }), env: { PI_WEB_SESSION_ID: "me-1" } });
    expect(await h.run(["post", "target-1", "Hello", "world"])).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/mailbox/target-1/post");
    expect(h.calls[0]?.method).toBe("POST");
    expect(h.calls[0]?.headers["x-pi-web-session-id"]).toBe("me-1");
    expect(h.calls[0]?.body).toEqual({ text: "Hello world" });
    expect(h.out()).toContain("Posted to target-1.");
  });

  it("reads stdin for '-' and for empty text, and forwards --no-nudge and --from", async () => {
    const h = harness({
      responder: () => ({ payload: {} }),
      env: { PI_WEB_SESSION_ID: "me-1" },
      stdin: () => Promise.resolve("piped payload\n"),
    });
    expect(await h.run(["post", "target-1", "-", "--no-nudge", "--from", "other-9"])).toBe(0);
    expect(h.calls[0]?.body).toEqual({ text: "piped payload\n", from: "other-9", noNudge: true });
    expect(await h.run(["post", "target-2"])).toBe(0);
    expect(h.calls[1]?.url).toBe("http://127.0.0.1:8504/api/mailbox/target-2/post");
    expect(h.calls[1]?.body).toEqual({ text: "piped payload\n" });
  });

  it("refuses empty stdin and reports API errors as exit 1", async () => {
    const empty = harness({ responder: () => ({ payload: {} }), stdin: () => Promise.resolve("") });
    expect(await empty.run(["post", "target-1"])).toBe(1);
    expect(empty.err()).toContain("empty text");

    const failing = harness({ responder: () => ({ status: 500, payload: { error: "boom" } }) });
    expect(await failing.run(["post", "target-1", "hi"])).toBe(1);
    expect(failing.err()).toContain("HTTP 500: boom");
  });
});

describe("pi-web-agent inbox", () => {
  it("passes --peek without a wait parameter and prints the ack reminder", async () => {
    const h = harness({
      responder: () => ({ payload: { messages: [{ id: "m1", from: "boss", text: "do the thing" }], pending: 1, unseen: 1 } }),
      env: { PI_WEB_SESSION_ID: "me-1" },
    });
    expect(await h.run(["inbox", "--peek"])).toBe(0);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/mailbox/me-1/inbox?peek=1");
    expect(h.out()).toContain("[boss] m1 do the thing");
    expect(h.out()).toContain("ack");
  });

  it("slices waits above 60s into 60s waits and exits 2 on timeout", async () => {
    const h = harness({ responder: () => ({ payload: { messages: [], pending: 0, unseen: 0 } }), env: { PI_WEB_SESSION_ID: "me-1" } });
    expect(await h.run(["inbox", "--wait", "150000"])).toBe(2);
    expect(h.calls.map((call) => new URL(call.url).searchParams.get("wait"))).toEqual(["60000", "60000", "30000"]);
    expect(h.out()).toContain("No pending messages after waiting 150000ms.");
  });

  it("stops slicing as soon as a slice delivers messages", async () => {
    const h = harness({
      responder: (_call, index) => index === 0
        ? { payload: { messages: [], pending: 0, unseen: 0 } }
        : { payload: { messages: [{ id: "m2", from: "late", text: "here" }], pending: 1, unseen: 0 } },
      env: { PI_WEB_SESSION_ID: "me-1" },
    });
    expect(await h.run(["inbox", "--wait", "150000"])).toBe(0);
    expect(h.calls).toHaveLength(2);
    expect(h.out()).toContain("[late] m2 here");
  });

  it("requires a session id from --session or the environment", async () => {
    const h = harness({ responder: () => ({ payload: { messages: [] } }) });
    expect(await h.run(["inbox"])).toBe(1);
    expect(h.err()).toContain("PI_WEB_SESSION_ID");
    expect(await h.run(["inbox", "--session", "explicit-1", "--peek"])).toBe(2);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/mailbox/explicit-1/inbox?peek=1");
  });
});

describe("pi-web-agent ack", () => {
  it("acknowledges everything read with an empty body", async () => {
    const h = harness({ responder: () => ({ payload: { acknowledged: 2 } }), env: { PI_WEB_SESSION_ID: "me-1" } });
    expect(await h.run(["ack"])).toBe(0);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/mailbox/me-1/ack");
    expect(h.calls[0]?.body).toEqual({});
    expect(h.out()).toContain("Acknowledged everything");
  });

  it("acknowledges explicit ids", async () => {
    const h = harness({ responder: () => ({ payload: { acknowledged: 2 } }), env: { PI_WEB_SESSION_ID: "me-1" } });
    expect(await h.run(["ack", "m1", "m2"])).toBe(0);
    expect(h.calls[0]?.body).toEqual({ ids: ["m1", "m2"] });
    expect(h.out()).toContain("Acknowledged 2 message(s).");
  });

  it("requires a session id", async () => {
    const h = harness({ responder: () => ({ payload: {} }) });
    expect(await h.run(["ack"])).toBe(1);
    expect(h.err()).toContain("no session id");
  });
});

describe("pi-web-agent ls", () => {
  it("lists sessions of one cwd and merges mailbox summary columns", async () => {
    const h = harness({
      responder: (call) => call.url.endsWith("/api/mailbox/summary")
        ? { payload: { sessions: { "s1": { pending: 2, unseen: 1, waitingSince: "2026-12-07T22:00:00Z" } } } }
        : { payload: [sessionInfo("s1", { backend: "antigravity", name: "Named" }), sessionInfo("s2")] },
      env: { PI_WEB_SESSION_CWD: "/repo" },
    });
    expect(await h.run(["ls"])).toBe(0);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/sessions?cwd=%2Frepo");
    expect(h.calls[1]?.url).toBe("http://127.0.0.1:8504/api/mailbox/summary");
    expect(h.out()).toContain("antigravity");
    expect(h.out()).toContain("2");
    expect(h.out()).toContain("2026-12-07T22:00:00Z");
  });

  it("--all spans every project and emits merged JSON with --json", async () => {
    const h = harness({
      responder: (call) => {
        if (call.url.endsWith("/api/projects")) return { payload: [{ id: "p1", path: "/repo/a" }, { id: "p2", path: "/repo/b" }] };
        if (call.url.endsWith("/api/mailbox/summary")) return { payload: { sessions: { "s2": { pending: 1, unseen: 0 } } } };
        return { payload: call.url.includes("%2Fa") ? [sessionInfo("s1")] : [sessionInfo("s2")] };
      },
    });
    expect(await h.run(["ls", "--all", "--json"])).toBe(0);
    expect(h.calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:8504/api/projects",
      "http://127.0.0.1:8504/api/sessions?cwd=%2Frepo%2Fa",
      "http://127.0.0.1:8504/api/sessions?cwd=%2Frepo%2Fb",
      "http://127.0.0.1:8504/api/mailbox/summary",
    ]);
    const parsed: unknown = JSON.parse(h.out());
    if (!Array.isArray(parsed)) throw new Error("expected JSON array output");
    expect(parsed).toHaveLength(2);
    const second: unknown = parsed[1];
    if (typeof second !== "object" || second === null || !("mailbox" in second)) throw new Error("expected a mailbox entry");
    expect(second["mailbox"]).toEqual({ pending: 1, unseen: 0 });
  });
});

describe("pi-web-agent spawn", () => {
  it("creates an antigravity session and sends the optional initial prompt", async () => {
    const h = harness({
      responder: (call) => call.method === "POST" && call.url.endsWith("/prompt")
        ? { payload: { accepted: true } }
        : { payload: sessionInfo("new-1", { backend: "antigravity" }) },
      env: { PI_WEB_SESSION_CWD: "/repo" },
    });
    expect(await h.run(["spawn", "--backend", "antigravity", "--prompt", "start working"])).toBe(0);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/sessions");
    expect(h.calls[0]?.body).toEqual({ cwd: "/repo", backend: "antigravity" });
    expect(h.calls[1]?.url).toBe("http://127.0.0.1:8504/api/sessions/new-1/prompt");
    expect(h.calls[1]?.body).toEqual({ cwd: "/repo", text: "start working" });
    expect(h.out()).toContain("Created session new-1");
  });

  it("defaults to the pi backend without a prompt and rejects unknown backends", async () => {
    const h = harness({ responder: () => ({ payload: sessionInfo("new-2") }) });
    expect(await h.run(["spawn"])).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.body).toEqual({ cwd: process.cwd() });
    expect(await h.run(["spawn", "--backend", "gemini"])).toBe(1);
    expect(h.err()).toContain("unknown backend");
  });
});

describe("pi-web-agent archiv", () => {
  it("forwards query parameters encoded and omits unset filters", async () => {
    const h = harness({ responder: () => ({ payload: { entries: [{ from: "a", to: "b", text: "hi", createdAt: "now" }] } }) });
    expect(await h.run(["archiv", "--q", "hello world", "--from", "sender-1", "--to", "me-1", "--since", "2026-12-01T00:00:00Z", "--limit", "5"])).toBe(0);
    const params = new URL(h.calls[0]?.url ?? "").searchParams;
    expect(Object.fromEntries(params)).toEqual({ q: "hello world", from: "sender-1", to: "me-1", since: "2026-12-01T00:00:00Z", limit: "5" });
    expect(h.out()).toContain("[a → b] now hi");
  });

  it("reports an empty archive match", async () => {
    const h = harness({ responder: () => ({ payload: { entries: [] } }) });
    expect(await h.run(["archiv"])).toBe(0);
    expect(h.calls[0]?.url).toBe("http://127.0.0.1:8504/api/mailbox/archive");
    expect(h.out()).toContain("No archived messages matched.");
  });
});

describe("pi-web-agent direct invocation", () => {
  const scriptPath = fileURLToPath(new URL("../../../../scripts/pi-web-agent.mjs", import.meta.url));

  function spawnCli(argv: string[]): { status: number | null; stdout: string } {
    const result = spawnSync(process.execPath, argv, { encoding: "utf8" });
    return { status: result.status, stdout: result.stdout };
  }

  it("runs when invoked directly by path", () => {
    const result = spawnCli([scriptPath, "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: pi-web-agent");
  });

  it("runs when invoked through a PATH-style symlink", () => {
    // The live failure: argv[1] is the link while import.meta.url is the
    // resolved target, so a plain resolve() comparison never matched.
    const dir = mkdtempSync(join(tmpdir(), "pi-web-agent-symlink-"));
    const link = join(dir, "pi-web-agent");
    symlinkSync(scriptPath, link);
    try {
      const result = spawnCli([link, "--help"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage: pi-web-agent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pi-web-agent help and summary", () => {
  it("prints help for --help and unknown commands", async () => {
    const h = harness({ responder: () => ({ payload: {} }) });
    expect(await h.run(["--help"])).toBe(0);
    expect(h.out()).toContain("Usage: pi-web-agent");
    expect(await h.run(["frobnicate"])).toBe(1);
    expect(h.err()).toContain("unknown command");
  });

  it("summary shows only sessions with open activity", async () => {
    const h = harness({
      responder: () => ({ payload: { sessions: {
        "idle-1": { pending: 0, unseen: 0 },
        "open-1": { pending: 3, unseen: 1, waitingSince: "2026-12-07T22:00:00Z" },
      } } }),
    });
    expect(await h.run(["summary"])).toBe(0);
    expect(h.out()).toContain("open-1  pending=3 unseen=1 waitingSince=2026-12-07T22:00:00Z");
    expect(h.out()).not.toContain("idle-1");
  });
});