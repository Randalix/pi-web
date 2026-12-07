import type { SessionInfo } from "./api";

/** External session IDs become shell command arguments, so only safe id characters are accepted. */
const EXTERNAL_SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

/**
 * Terminal escape-hatch command that resumes a non-Pi backend session in the
 * workspace terminal. Returns undefined for Pi (or backend-less) sessions, for
 * sessions without an external id, and for ids containing anything outside the
 * safe id character set, so the command can never carry shell metacharacters.
 */
export function terminalResumeCommand(session: SessionInfo): string | undefined {
  const externalSessionId = session.externalSessionId;
  if (externalSessionId === undefined || !EXTERNAL_SESSION_ID_PATTERN.test(externalSessionId)) return undefined;
  if (session.backend === "antigravity") return `agy --conversation ${externalSessionId}`;
  if (session.backend === "claude") return `claude --resume ${externalSessionId}`;
  return undefined;
}