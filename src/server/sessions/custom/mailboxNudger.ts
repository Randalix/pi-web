import type { SessionRouteRef, SessionRouteService } from "../sessionService.js";

/**
 * The slice of a mailbox post the nudger needs. The durable store's
 * `MailboxMessage` carries the sender's opt-out as `nudge: false`; the
 * HTTP layer phrases it as `noNudge: true`. Both spellings are accepted so
 * the nudger works from either producer.
 */
export interface MailboxNudgeMessage {
  to: string;
  nudge?: boolean;
  noNudge?: boolean;
}

export interface MailboxNudgerOptions {
  /** Only `status` and `prompt` are needed; the router routes per backend. */
  router: Pick<SessionRouteService, "status" | "prompt">;
  /** Resolves the recipient session's cwd; undefined means "unknown here". */
  resolveCwd: (sessionId: string) => Promise<string | undefined>;
  /** Minimum gap between nudges for one recipient; default 5000 ms. */
  cooldownMs?: number;
  /** Nudge failures are reported here; they never propagate to the caller. */
  onError?: (error: unknown) => void;
  now?: () => number;
}

export const MAILBOX_NUDGE_COOLDOWN_MS = 5_000;

export const MAILBOX_NUDGE_PROMPT = "[pi-web mailbox] New message in your inbox — read with `pi-web-agent inbox`, act on it, then run `pi-web-agent ack`.";

/**
 * Structured auto-nudge for the cross-agent mailbox: when a message lands,
 * prompt the recipient session to read it — but only while the session is
 * idle, never mid-turn. Bursts collapse into one nudge per cooldown window.
 * Every failure path is swallowed (reported via `onError`) so a nudge can
 * never break the post that triggered it.
 */
export class MailboxNudger {
  private readonly router: Pick<SessionRouteService, "status" | "prompt">;
  private readonly resolveCwd: (sessionId: string) => Promise<string | undefined>;
  private readonly cooldownMs: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly now: () => number;
  /** Recipient -> when it was last claimed for a nudge. */
  private readonly claimedAt = new Map<string, number>();

  constructor(options: MailboxNudgerOptions) {
    this.router = options.router;
    this.resolveCwd = options.resolveCwd;
    this.cooldownMs = options.cooldownMs ?? MAILBOX_NUDGE_COOLDOWN_MS;
    this.onError = options.onError;
    this.now = options.now ?? (() => Date.now());
  }

  /** Fires one idle-only nudge for the recipient; resolves quickly, never throws. */
  async notify(message: MailboxNudgeMessage): Promise<void> {
    if (message.noNudge === true || message.nudge === false) return;
    const sessionId = message.to;
    // Claim the slot synchronously before any await: a burst of posts in the
    // same tick collapses into exactly one nudge attempt per cooldown window.
    const now = this.now();
    const claimed = this.claimedAt.get(sessionId);
    if (claimed !== undefined && now - claimed < this.cooldownMs) return;
    this.claimedAt.set(sessionId, now);
    try {
      const cwd = await this.resolveCwd(sessionId);
      // Unknown session: nothing to nudge here; the recipient still reads the
      // mailbox on demand, so this is a silent skip, not an error.
      if (cwd === undefined) {
        this.release(sessionId, now);
        return;
      }
      const ref: SessionRouteRef = { id: sessionId, cwd };
      const status = await this.router.status(ref);
      if (status.isStreaming) {
        // Never interrupt a running turn; a later post can nudge once idle.
        this.release(sessionId, now);
        return;
      }
      await this.router.prompt(ref, MAILBOX_NUDGE_PROMPT);
    } catch (error) {
      // A failed attempt must not consume the window silently: release the
      // claim so the next post can retry, and let the operator see the cause.
      this.release(sessionId, now);
      this.onError?.(error);
    }
  }

  private release(sessionId: string, claimed: number): void {
    if (this.claimedAt.get(sessionId) === claimed) this.claimedAt.delete(sessionId);
  }
}
