import { describe, expect, it, vi, type Mock } from "vitest";
import type { SessionRouteRef, SessionRouteService } from "../sessionService.js";
import { MailboxNudger, MAILBOX_NUDGE_PROMPT } from "./mailboxNudger.js";

type Spy = Mock<(...args: never[]) => unknown>;

/** Structural slice the nudger consumes; the mocks below are partial doubles. */
type NudgerRouter = Pick<SessionRouteService, "status" | "prompt">;

function statusSpy(isStreaming: boolean): Spy {
  return vi.fn((_ref: SessionRouteRef) => Promise.resolve({ sessionId: "s", isStreaming }));
}

function promptSpy(): Spy {
  return vi.fn((_ref: SessionRouteRef, _text: unknown) => Promise.resolve(undefined));
}

function makeRouter(overrides: { status?: Spy; prompt?: Spy } = {}): { status: Spy; prompt: Spy } {
  return { status: overrides.status ?? statusSpy(false), prompt: overrides.prompt ?? promptSpy() };
}

function makeNudger(router: { status: Spy; prompt: Spy }, overrides: { resolveCwd?: (sessionId: string) => Promise<string | undefined>; cooldownMs?: number; onError?: (error: unknown) => void; now?: () => number } = {}): MailboxNudger {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- test double: the nudger only reads the status/prompt slice, so partial spies satisfy it structurally.
  return new MailboxNudger({ router: router as NudgerRouter, resolveCwd: overrides.resolveCwd ?? (() => Promise.resolve("/repo")), ...overrides });
}

function deferred(): { promise: Promise<undefined>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<undefined>((resolvePromise) => { resolve = () => { resolvePromise(undefined); }; });
  return { promise, resolve };
}

describe("MailboxNudger", () => {
  it("prompts an idle recipient with the mailbox reading instruction", async () => {
    const router = makeRouter();
    const nudger = makeNudger(router);
    await nudger.notify({ to: "session-1", nudge: true });
    expect(router.status).toHaveBeenCalledWith({ id: "session-1", cwd: "/repo" });
    expect(router.prompt).toHaveBeenCalledWith({ id: "session-1", cwd: "/repo" }, MAILBOX_NUDGE_PROMPT);
  });

  it("does nothing when the sender opted out of the nudge", async () => {
    const router = makeRouter();
    const nudger = makeNudger(router);
    await nudger.notify({ to: "session-1", noNudge: true });
    await nudger.notify({ to: "session-1", nudge: false });
    expect(router.status).not.toHaveBeenCalled();
    expect(router.prompt).not.toHaveBeenCalled();
  });

  it("never nudges a session that is streaming", async () => {
    const status = statusSpy(true);
    const router = makeRouter({ status });
    const nudger = makeNudger(router);
    await nudger.notify({ to: "session-1" });
    expect(status).toHaveBeenCalledOnce();
    expect(router.prompt).not.toHaveBeenCalled();
  });

  it("retries after a streaming skip once the next post arrives and the session is idle", async () => {
    let streaming = true;
    const status: Spy = vi.fn((_ref: SessionRouteRef) => Promise.resolve({ sessionId: "s", isStreaming: streaming }));
    const router = makeRouter({ status });
    const nudger = makeNudger(router);
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).not.toHaveBeenCalled();
    streaming = false;
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).toHaveBeenCalledOnce();
  });

  it("skips silently when the recipient's cwd cannot be resolved", async () => {
    const router = makeRouter();
    const nudger = makeNudger(router, { resolveCwd: () => Promise.resolve(undefined) });
    await nudger.notify({ to: "session-1" });
    expect(router.status).not.toHaveBeenCalled();
    expect(router.prompt).not.toHaveBeenCalled();
  });

  it("coalesces a burst into one nudge per recipient within the cooldown", async () => {
    const router = makeRouter();
    let now = 1_000;
    const nudger = makeNudger(router, { cooldownMs: 5_000, now: () => now });
    await nudger.notify({ to: "session-1" });
    await nudger.notify({ to: "session-1" });
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).toHaveBeenCalledOnce();
    now += 5_000;
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).toHaveBeenCalledTimes(2);
  });

  it("claims the slot synchronously so concurrent posts cannot double-nudge", async () => {
    const gate = deferred();
    const prompt: Spy = vi.fn((_ref: SessionRouteRef, _text: unknown) => gate.promise.then(() => undefined));
    const router = makeRouter({ prompt });
    const nudger = makeNudger(router);
    const first = nudger.notify({ to: "session-1" });
    const second = nudger.notify({ to: "session-1" });
    gate.resolve();
    await Promise.all([first, second]);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("tracks cooldowns per recipient session", async () => {
    const router = makeRouter();
    const nudger = makeNudger(router);
    await nudger.notify({ to: "session-1" });
    await nudger.notify({ to: "session-2" });
    expect(router.prompt).toHaveBeenCalledTimes(2);
  });

  it("reports failures through onError instead of throwing at the caller", async () => {
    const status: Spy = vi.fn(() => Promise.reject(new Error("daemon unreachable")));
    const router = makeRouter({ status });
    const onError = vi.fn();
    const nudger = makeNudger(router, { onError });
    await expect(nudger.notify({ to: "session-1" })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "daemon unreachable" }));
    expect(router.prompt).not.toHaveBeenCalled();
  });

  it("releases the cooldown slot after a failure so the next post can retry", async () => {
    let fail = true;
    const status: Spy = vi.fn((_ref: SessionRouteRef) => fail ? Promise.reject(new Error("daemon unreachable")) : Promise.resolve({ sessionId: "s", isStreaming: false }));
    const router = makeRouter({ status });
    const nudger = makeNudger(router, { onError: () => undefined });
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).not.toHaveBeenCalled();
    fail = false;
    await nudger.notify({ to: "session-1" });
    expect(router.prompt).toHaveBeenCalledOnce();
  });

  it("never propagates a prompt failure to the caller", async () => {
    const prompt: Spy = vi.fn(() => Promise.reject(new Error("prompt rejected")));
    const router = makeRouter({ prompt });
    const onError = vi.fn();
    const nudger = makeNudger(router, { onError });
    await expect(nudger.notify({ to: "session-1" })).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "prompt rejected" }));
  });
});
