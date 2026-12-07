import { describe, expect, it } from "vitest";
import type { SessionInfo } from "./api";
import { terminalResumeCommand } from "./terminalResume";

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "s1",
    path: "/sessions/s1.jsonl",
    cwd: "/repo",
    created: "now",
    modified: "now",
    messageCount: 0,
    firstMessage: "",
    ...overrides,
  };
}

describe("terminalResumeCommand", () => {
  it("builds the agy conversation resume command for antigravity sessions", () => {
    expect(terminalResumeCommand(session({ backend: "antigravity", externalSessionId: "acp_1.2-x" })))
      .toBe("agy --conversation acp_1.2-x");
  });

  it("builds the claude resume command for claude sessions", () => {
    expect(terminalResumeCommand(session({ backend: "claude", externalSessionId: "abc-123" })))
      .toBe("claude --resume abc-123");
  });

  it("stays silent for pi, backend-less, and id-less sessions", () => {
    expect(terminalResumeCommand(session({ backend: "pi", externalSessionId: "abc" }))).toBeUndefined();
    expect(terminalResumeCommand(session({ externalSessionId: "abc" }))).toBeUndefined();
    expect(terminalResumeCommand(session({ backend: "claude" }))).toBeUndefined();
    expect(terminalResumeCommand(session())).toBeUndefined();
  });

  it("rejects external ids carrying shell metacharacters or whitespace", () => {
    for (const externalSessionId of ["; rm -rf /", "$(whoami)", "a && b", "a|b", "a\nb", "a b", "", "a\\b", "a'b", 'a"b']) {
      expect(terminalResumeCommand(session({ backend: "antigravity", externalSessionId })), externalSessionId).toBeUndefined();
      expect(terminalResumeCommand(session({ backend: "claude", externalSessionId })), externalSessionId).toBeUndefined();
    }
  });
});