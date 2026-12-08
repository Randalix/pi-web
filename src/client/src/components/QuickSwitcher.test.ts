// @vitest-environment happy-dom
import { installNativeDialogFake } from "./nativeDialog.testSupport";
installNativeDialogFake();

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionSearchItem } from "../api";
import { QuickSwitcher, filterQuickSwitcherProjects, parseQuickSwitcherQuery } from "./QuickSwitcher";
import { dialogSurface, pressKey, requiredElement, settleRenderedDialog } from "./modalSurfaceTestSupport";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

function project(id: string, name: string, path = `/repos/${name}`): Project {
  return { id, name, path, createdAt: "2026-01-01T00:00:00.000Z" };
}

function session(id: string, patch: Partial<SessionSearchItem> = {}): SessionSearchItem {
  return {
    id,
    cwd: "/repos/demo",
    firstMessage: `first ${id}`,
    modified: "2026-01-02T00:00:00.000Z",
    messageCount: 3,
    ...patch,
  };
}

describe("parseQuickSwitcherQuery", () => {
  it.each([
    ["p:shop", "projects", "shop"],
    ["P:shop", "projects", "shop"],
    ["p shop", "projects", "shop"],
    ["p  shop", "projects", "shop"],
    ["p:", "projects", ""],
    ["s:wake", "sessions", "wake"],
    ["S wake", "sessions", "wake"],
    ["s:", "sessions", ""],
    ["  p:trim", "projects", "trim"],
    ["shop", "all", "shop"],
    ["", "all", ""],
    ["pasta", "all", "pasta"],
    ["spoon", "all", "spoon"],
  ] as const)("parses %j into scope %s with query %j", (raw, scope, query) => {
    expect(parseQuickSwitcherQuery(raw)).toEqual({ scope, query });
  });
});

describe("filterQuickSwitcherProjects", () => {
  const projects = [
    project("p1", "Shopping List", "/repos/shopping"),
    project("p2", "shopper", "/repos/shopper"),
    project("p3", "Docs", "/docs/site"),
  ];

  it("returns every project for an empty query", () => {
    expect(filterQuickSwitcherProjects(projects, "").map((item) => item.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("requires every token to occur in name or path", () => {
    expect(filterQuickSwitcherProjects(projects, "shop list").map((item) => item.id)).toEqual(["p1"]);
    expect(filterQuickSwitcherProjects(projects, "docs site").map((item) => item.id)).toEqual(["p3"]);
    expect(filterQuickSwitcherProjects(projects, "shop docs")).toEqual([]);
  });

  it("ranks exact and prefix name matches before partial matches", () => {
    const mixed = [project("a", "shopper helper"), project("b", "shopper"), project("c", "my shop list")];
    expect(filterQuickSwitcherProjects(mixed, "shopper").map((item) => item.id)).toEqual(["b", "a"]);
    expect(filterQuickSwitcherProjects([project("x", "Shop List"), project("y", "shopping")], "shop").map((item) => item.id)).toEqual(["x", "y"]);
  });
});

describe("quick-switcher modal surface", () => {
  it("searches recent sessions immediately when opened", async () => {
    const onSearchSessions = vi.fn(() => Promise.resolve({ query: "", sessions: [session("s1")] }));
    const switcher = await mountSwitcher({ onSearchSessions });

    expect(onSearchSessions).toHaveBeenCalledExactlyOnceWith("", expect.any(AbortSignal));
    expect(hostText(switcher)).toContain("first s1");
  });

  it("debounces session searches on text changes and aborts superseded requests", async () => {
    vi.useFakeTimers();
    const onSearchSessions = vi.fn((_query: string, signal?: AbortSignal) => new Promise<{ sessions: SessionSearchItem[] }>((resolve) => {
      // A superseded request settles with empty results; the component drops it.
      signal?.addEventListener("abort", () => { resolve({ sessions: [] }); }, { once: true });
    }));
    const switcher = await mountSwitcher({ onSearchSessions });
    onSearchSessions.mockClear();
    const input = searchInput(switcher);

    input.value = "wake";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(60);
    input.value = "wakegate";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);

    expect(onSearchSessions).toHaveBeenCalledTimes(1);
    expect(onSearchSessions).toHaveBeenCalledWith("wakegate", expect.any(AbortSignal));
  });

  it("skips session requests while the projects prefix is active", async () => {
    vi.useFakeTimers();
    const onSearchSessions = vi.fn(() => Promise.resolve({ query: "", sessions: [] }));
    const switcher = await mountSwitcher({ onSearchSessions, projects: [project("p1", "shop")] });
    onSearchSessions.mockClear();
    const input = searchInput(switcher);

    input.value = "p:shop";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);

    expect(onSearchSessions).not.toHaveBeenCalled();
    expect(projectButtons(switcher).some((button) => button.textContent.includes("shop"))).toBe(true);
  });

  it("aborts an in-flight session search immediately when switching to p: scope", async () => {
    let signalRef: AbortSignal | undefined;
    const onSearchSessions = vi.fn((_query: string, signal?: AbortSignal) => new Promise<{ sessions: SessionSearchItem[] }>(() => {
      signalRef = signal;
    }));
    const switcher = await mountSwitcher({ onSearchSessions, projects: [project("p1", "shop")] });
    expect(signalRef?.aborted).toBe(false);
    expect(hostText(switcher)).toContain("Searching sessions");

    const input = searchInput(switcher);
    input.value = "p:shop";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await switcher.updateComplete;

    expect(signalRef?.aborted).toBe(true);
    expect(hostText(switcher)).not.toContain("Searching sessions");
  });

  it("groups recent sessions above projects on an empty query", async () => {
    const switcher = await mountSwitcher({
      projects: [project("p1", "shop")],
      onSearchSessions: () => Promise.resolve({ query: "", sessions: Array.from({ length: 10 }, (_, index) => session(`s${String(index)}`)) }),
    });

    const text = hostText(switcher);
    expect(text).toContain("Recent sessions");
    expect(text).toContain("Projects");
    expect(text.indexOf("Recent sessions")).toBeLessThan(text.indexOf("Projects"));
    expect(sessionButtons(switcher)).toHaveLength(8);
  });

  it("shows foreign backend badges and project tags on session rows", async () => {
    const switcher = await mountSwitcher({
      onSearchSessions: () => Promise.resolve({ query: "", sessions: [
        session("s1", { backend: "antigravity", projectName: "shop", name: "Wake work" }),
        session("s2"),
      ] }),
    });

    const rows = sessionButtons(switcher);
    expect(rows[0]?.textContent).toContain("Wake work");
    expect(rows[0]?.textContent).toContain("shop");
    expect(rows[0]?.textContent).toContain("AGY");
    expect(rows[1]?.textContent).not.toContain("AGY");
  });

  it("moves the selection with wrapping arrows", async () => {
    const switcher = await mountSwitcher({ projects: [project("p1", "shop"), project("p2", "docs")] });
    expect(selectedRowIndex(switcher)).toBe(0);

    pressKey(dialogSurface(switcher), "ArrowUp");
    await settleRenderedDialog(switcher);
    expect(selectedRowIndex(switcher)).toBe(1);

    pressKey(dialogSurface(switcher), "ArrowDown");
    await settleRenderedDialog(switcher);
    expect(selectedRowIndex(switcher)).toBe(0);

    pressKey(dialogSurface(switcher), "ArrowDown");
    await settleRenderedDialog(switcher);
    expect(selectedRowIndex(switcher)).toBe(1);
  });

  it("activates the selected session with Enter and closes on Escape", async () => {
    const onSelectSession = vi.fn<(item: SessionSearchItem) => void>();
    const onClose = vi.fn<() => void>();
    const item = session("s1");
    const switcher = await mountSwitcher({ onSelectSession, onClose, onSearchSessions: () => Promise.resolve({ query: "", sessions: [item] }) });

    pressKey(dialogSurface(switcher), "Enter");
    expect(onSelectSession).toHaveBeenCalledWith(item);

    pressKey(dialogSurface(switcher), "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ["Enter", {}, "select"],
    ["Enter", { shiftKey: true }, "pi"],
    ["Enter", { altKey: true }, "antigravity"],
  ] as const)("activates the selected project with %s %j as %s", async (key, init, expected) => {
    const onSelectProject = vi.fn<(item: Project) => void>();
    const onStartProjectSession = vi.fn<(item: Project, backend: "pi" | "antigravity") => void>();
    const target = project("p1", "shop");
    const switcher = await mountSwitcher({ onSelectProject, onStartProjectSession, projects: [target] });

    pressModifiedKey(dialogSurface(switcher), key, init);

    if (expected === "select") {
      expect(onSelectProject).toHaveBeenCalledWith(target);
      expect(onStartProjectSession).not.toHaveBeenCalled();
    } else {
      expect(onStartProjectSession).toHaveBeenCalledWith(target, expected);
      expect(onSelectProject).not.toHaveBeenCalled();
    }
  });

  it("keeps native click activation on rows", async () => {
    const onSelectProject = vi.fn<(item: Project) => void>();
    const target = project("p1", "shop");
    const switcher = await mountSwitcher({ onSelectProject, projects: [target] });

    projectButtons(switcher)[0]?.click();

    expect(onSelectProject).toHaveBeenCalledWith(target);
  });
});

interface QuickSwitcherProps {
  projects?: Project[];
  onSearchSessions?: (query: string, signal?: AbortSignal) => Promise<{ sessions: SessionSearchItem[] }>;
  onSelectProject?: (project: Project) => void;
  onSelectSession?: (session: SessionSearchItem) => void;
  onStartProjectSession?: (project: Project, backend: "pi" | "antigravity") => void;
  onClose?: () => void;
}

async function mountSwitcher(props: QuickSwitcherProps = {}): Promise<QuickSwitcher> {
  const switcher = new QuickSwitcher();
  switcher.projects = props.projects ?? [];
  if (props.onSearchSessions !== undefined) switcher.onSearchSessions = props.onSearchSessions;
  if (props.onSelectProject !== undefined) switcher.onSelectProject = props.onSelectProject;
  if (props.onSelectSession !== undefined) switcher.onSelectSession = props.onSelectSession;
  if (props.onStartProjectSession !== undefined) switcher.onStartProjectSession = props.onStartProjectSession;
  if (props.onClose !== undefined) switcher.onClose = props.onClose;
  document.body.append(switcher);
  await settleRenderedDialog(switcher);
  return switcher;
}

function pressModifiedKey(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function hostText(switcher: QuickSwitcher): string {
  return switcher.shadowRoot?.textContent ?? "";
}

function searchInput(switcher: QuickSwitcher): HTMLInputElement {
  return requiredElement(switcher.shadowRoot?.querySelector<HTMLInputElement>("input"), "quick-switcher search input");
}

function sessionButtons(switcher: QuickSwitcher): HTMLButtonElement[] {
  return [...(switcher.shadowRoot?.querySelectorAll<HTMLButtonElement>(".options button") ?? [])]
    .filter((button) => button.textContent.includes("first ") || button.querySelector("kbd.session-backend") !== null);
}

function projectButtons(switcher: QuickSwitcher): HTMLButtonElement[] {
  return [...(switcher.shadowRoot?.querySelectorAll<HTMLButtonElement>(".options button") ?? [])]
    .filter((button) => button.querySelector(".row-path") !== null);
}

function selectedRowIndex(switcher: QuickSwitcher): number {
  return [...(switcher.shadowRoot?.querySelectorAll<HTMLButtonElement>(".options button") ?? [])]
    .findIndex((button) => button.classList.contains("selected"));
}