import { describe, expect, it } from "vitest";
import type { ExtensionToolContext } from "../../piSdk.js";
import { createPiWebBashToolDefinition } from "./piSessionService.js";

/**
 * Minimal tool context for the SDK bash tool: it reads `cwd`, the optional
 * model/thinking level, and the session manager for its own `PI_*` facts.
 */
// oxlint-disable-next-line typescript/consistent-type-assertions -- test double: the SDK context carries far more surface than the bash tool reads.
const toolContext = {
  cwd: "/tmp",
  model: undefined,
  thinkingLevel: undefined,
  sessionManager: { getSessionId: () => "pi-native-session", getSessionFile: () => undefined },
  tools: [],
  executeTool: () => Promise.reject(new Error("not used")),
} as unknown as ExtensionToolContext;

async function run(command: string, resolveSessionId: () => string | undefined = () => "pi-web-session-1"): Promise<string> {
  const definition = createPiWebBashToolDefinition("/tmp", resolveSessionId);
  const result = await definition.execute("call-1", { command }, undefined, undefined, toolContext);
  return result.content.find((entry) => entry.type === "text")?.text ?? "";
}

describe("PI WEB bash tool session environment", () => {
  it("overrides the builtin bash tool under the same name", () => {
    expect(createPiWebBashToolDefinition("/tmp", () => "s").name).toBe("bash");
  });

  it("injects PI_WEB_SESSION_ID and PI_WEB_SESSION_CWD into every command", async () => {
    const output = await run("printenv PI_WEB_SESSION_ID; printenv PI_WEB_SESSION_CWD");
    expect(output).toContain("pi-web-session-1");
    expect(output).toContain("/tmp");
  });

  it("omits PI_WEB_SESSION_ID when no session id resolves, but keeps the cwd", async () => {
    const output = await run(
      "printenv PI_WEB_SESSION_ID >/dev/null 2>&1 && echo present || echo absent; printenv PI_WEB_SESSION_CWD",
      () => undefined,
    );
    expect(output).toContain("absent");
    expect(output).toContain("/tmp");
  });
});
