import { describe, expect, it } from "vitest";
import { AcpClient, AcpError, type AcpExitInfo, type AcpPermissionRequest } from "./acpClient.js";

/**
 * A mock `agy acp` server as a Node one-liner child process. It speaks the
 * same newline-delimited JSON-RPC framing and lets the tests drive prompt,
 * permission, cancel, and crash behavior without any live agent quota.
 */
const MOCK_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let promptId = null;
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock", version: "0.0.0" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: {
      sessionId: "acp-session-1",
      models: { availableModels: [{ name: "gemini-low" }] },
      configOptions: [{ configId: "model", currentValue: "gemini-low", options: [{ optionId: "gemini-low" }] }],
    } });
    return;
  }
  if (msg.method === "session/load") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
  if (msg.method === "session/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessions: [
      { sessionId: "d4663c4d-4d50-4b40-a181-d7dafa821a24", cwd: "/home/joe/wiki/Coding%20Projects", title: "Pi-Web as New UI Basis", updatedAt: "2026-12-07T23:04:58Z" },
      { sessionId: "95ece02c-a6ec-4bb5-966f-2346f2356f01", cwd: "/tmp%2Fplain", title: "Plain cwd" },
      { cwd: "/no-session-id" },
    ] } });
    return;
  }
  if (msg.method === "session/set_config_option") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
  if (msg.method === "session/cancel") {
    const cancelledId = promptId;
    promptId = null;
    if (cancelledId !== null) send({ jsonrpc: "2.0", id: cancelledId, result: { stopReason: "cancelled" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt[0].text;
    if (text === "CRASH") { process.exit(3); return; }
    if (text === "SLOW") {
      promptId = msg.id;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } } } });
      return;
    }
    if (text === "PERM") {
      promptId = msg.id;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before-perm" } } } });
      send({ jsonrpc: "2.0", id: 991, method: "session/request_permission", params: {
        sessionId: "acp-session-1",
        toolCall: { sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command", status: "pending", title: "rm -rf junk" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      } });
      return;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } } });
    return;
  }
  if (msg.id === 991 && msg.result !== undefined) {
    const answered = promptId;
    promptId = null;
    if (answered !== null) send({ jsonrpc: "2.0", id: answered, result: { stopReason: "end_turn" } });
  }
});
`;

function startClient(cwd: string): AcpClient {
  return new AcpClient({ cwd, command: process.execPath, args: ["-e", MOCK_SERVER_SCRIPT] });
}

async function initialized(cwd: string): Promise<{ client: AcpClient; sessionId: string }> {
  const client = startClient(cwd);
  await client.initialize();
  const created = await client.sessionNew(cwd);
  return { client, sessionId: created.sessionId };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("AcpClient against a mock agy acp server", () => {
  it("performs initialize and session/new with typed results", async () => {
    const { client, sessionId } = await initialized(process.cwd());
    try {
      expect(sessionId).toBe("acp-session-1");
    } finally {
      await client.close();
    }
  });

  it("streams session/update notifications while a prompt runs and resolves the prompt", async () => {
    const { client, sessionId } = await initialized(process.cwd());
    const updates: Record<string, unknown>[] = [];
    client.onSessionUpdate((update, updateSessionId) => {
      updates.push(update);
      expect(updateSessionId).toBe(sessionId);
    });
    try {
      const result = await client.sessionPrompt(sessionId, "hello");
      expect(result.stopReason).toBe("end_turn");
      expect(result.usage).toEqual({ input_tokens: 3, output_tokens: 1 });
      expect(updates).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("delivers chunk notifications and completes the roundtrip after respondPermission", async () => {
    const { client, sessionId } = await initialized(process.cwd());
    const updates: string[] = [];
    const permissions: AcpPermissionRequest[] = [];
    client.onSessionUpdate((update) => {
      const content = update["content"];
      if (typeof content === "object" && content !== null && "text" in content && typeof content.text === "string") {
        updates.push(content.text);
      }
    });
    client.onPermissionRequest((request) => permissions.push(request));
    try {
      const prompt = client.sessionPrompt(sessionId, "PERM");
      await settle();
      expect(updates).toEqual(["before-perm"]);
      expect(permissions).toHaveLength(1);
      expect(permissions[0]?.requestId).toBe(991);
      expect(permissions[0]?.options.map((option) => option.optionId)).toEqual(["allow", "deny"]);
      client.respondPermission(991, "allow");
      const result = await prompt;
      expect(result.stopReason).toBe("end_turn");
    } finally {
      await client.close();
    }
  });

  it("lists sessions, keeps URL-encoded cwd fields intact, and skips malformed entries", async () => {
    const { client } = await initialized(process.cwd());
    try {
      const sessions = await client.sessionList();
      expect(sessions).toHaveLength(2);
      expect(sessions[0]).toEqual({
        sessionId: "d4663c4d-4d50-4b40-a181-d7dafa821a24",
        cwd: "/home/joe/wiki/Coding%20Projects",
        title: "Pi-Web as New UI Basis",
        updatedAt: "2026-12-07T23:04:58Z",
      });
      expect(decodeURIComponent(sessions[0]?.cwd ?? "")).toBe("/home/joe/wiki/Coding Projects");
    } finally {
      await client.close();
    }
  });

  it("sends session/cancel as a notification, cancels the open turn, and keeps the session usable", async () => {
    const { client, sessionId } = await initialized(process.cwd());
    try {
      const slow = client.sessionPrompt(sessionId, "SLOW");
      await settle();
      client.sessionCancel(sessionId);
      expect((await slow).stopReason).toBe("cancelled");
      const next = await client.sessionPrompt(sessionId, "again");
      expect(next.stopReason).toBe("end_turn");
    } finally {
      await client.close();
    }
  });

  it("rejects in-flight requests and reports exit info when the process dies", async () => {
    const { client, sessionId } = await initialized(process.cwd());
    const exits: AcpExitInfo[] = [];
    client.onExit((info) => exits.push(info));
    const prompt = client.sessionPrompt(sessionId, "CRASH");
    await expect(prompt).rejects.toThrow(AcpError);
    await settle();
    expect(exits).toHaveLength(1);
    expect(exits[0]?.code).toBe(3);
  });

  it("close() ends stdin and settles with the exit info", async () => {
    const { client } = await initialized(process.cwd());
    const info = await client.close();
    expect(info.code === 0 || info.signal !== null).toBe(true);
    // Closing twice is idempotent and returns the same settled info.
    expect(await client.close()).toEqual(info);
  });

  it("refuses to spawn with --dangerously-skip-permissions", () => {
    expect(() => new AcpClient({ cwd: process.cwd(), args: ["acp", "--dangerously-skip-permissions"] })).toThrow(/dangerously-skip-permissions/);
  });
});