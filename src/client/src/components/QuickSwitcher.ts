import { LocalizationController } from "../localization/browser";
import { quickSwitcherMessages as messages } from "./quickSwitcher.messages";
import { stylesheetIntegrationCapability } from "../plugins/styles";
import { LitElement, css, html, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Project, SessionSearchItem } from "../api";
import { keyboardEventOriginatesFromNativeActivationControl } from "./keyboardEventTarget";
import "./ModalSurface";
import { scrollWhenSelected } from "./scrollWhenSelected";
import { uiDialogStyles, uiSelectionStyles } from "./ui/dialogStyles";

export interface QuickSwitcherQuery {
  scope: "all" | "projects" | "sessions";
  query: string;
}

/** Debounce for session searches while the query text changes. */
const SESSION_SEARCH_DEBOUNCE_MS = 120;
/** Recent sessions shown above projects on an empty quick-switcher query. */
const RECENT_SESSION_LIMIT = 8;

type QuickSwitcherRow =
  | { kind: "project"; project: Project }
  | { kind: "session"; session: SessionSearchItem };

/**
 * Parses the quick-switcher prefix grammar. `p:`/`p ` restricts to projects,
 * `s:`/`s ` restricts to sessions; anything else searches both.
 */
export function parseQuickSwitcherQuery(raw: string): QuickSwitcherQuery {
  const trimmed = raw.trimStart();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("p:") || lower.startsWith("p ")) return { scope: "projects", query: trimmed.slice(2).trim() };
  if (lower.startsWith("s:") || lower.startsWith("s ")) return { scope: "sessions", query: trimmed.slice(2).trim() };
  return { scope: "all", query: trimmed.trim() };
}

/**
 * Client-side project filter: every whitespace-separated token must occur in
 * the project name or path. Exact and prefix name matches rank first.
 */
export function filterQuickSwitcherProjects(projects: readonly Project[], query: string): Project[] {
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) return [...projects];
  const normalized = query.trim().toLowerCase();
  const matches = projects.filter((project) => {
    const name = project.name.toLowerCase();
    const path = project.path.toLowerCase();
    return tokens.every((token) => name.includes(token) || path.includes(token));
  });
  const rank = (project: Project): number => {
    const name = project.name.toLowerCase();
    if (name === normalized) return 0;
    if (name.startsWith(normalized)) return 1;
    return 2;
  };
  return matches.sort((left, right) => rank(left) - rank(right));
}

/**
 * `mod+p` quick switcher: searches projects client-side and sessions through
 * the host-supplied search callback, with `p:`/`s:` prefix scoping.
 */
@customElement("quick-switcher")
export class QuickSwitcher extends LitElement {
  constructor() {
    super();
    stylesheetIntegrationCapability.createController(this);
    new LocalizationController(this);
  }

  @property({ attribute: false }) projects: readonly Project[] = [];
  @property({ attribute: false }) onSearchSessions?: (query: string, signal?: AbortSignal) => Promise<{ sessions: SessionSearchItem[] }>;
  @property({ attribute: false }) onSelectProject?: (project: Project) => void;
  @property({ attribute: false }) onSelectSession?: (session: SessionSearchItem) => void;
  @property({ attribute: false }) onStartProjectSession?: (project: Project, backend: "pi" | "antigravity") => void;
  @property({ attribute: false }) onClose?: () => void;

  @state() private queryText = "";
  @state() private sessions: SessionSearchItem[] = [];
  @state() private searching = false;
  @state() private searchFailed = false;
  @state() private selectedIndex = 0;

  private searchController: AbortController | undefined;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;

  override firstUpdated(): void {
    // Opening the switcher immediately offers the most recent sessions.
    void this.runSessionSearch(parseQuickSwitcherQuery(this.queryText).query);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.cancelPendingSearch();
  }

  override render() {
    const groups = this.groups();
    return html`
      <modal-surface
        .onClose=${() => this.onClose?.()}
        .initialFocus=${"input"}
        .label=${messages.t("title")}
        @keydown=${(event: KeyboardEvent) => { this.handleKeyDown(event); }}
      >
        <header class="ui-dialog-header">
          <input class="ui-dialog-search" aria-label=${messages.t("title")}
            .value=${this.queryText}
            placeholder=${messages.t("searchPlaceholder")}
            @input=${(event: Event) => {
              if (event.target instanceof HTMLInputElement) this.handleQueryInput(event.target.value);
            }}
          >
          <button class="ui-button ui-button--icon" title=${messages.t("close")} aria-label=${messages.t("close")} @click=${() => this.onClose?.()}>×</button>
        </header>
        <div class="options ui-selection-list">
          ${groups.length === 0 && !this.searching ? html`<div class="empty ui-dialog-empty">${this.searchFailed ? messages.t("searchFailed") : messages.t("noMatches")}</div>` : nothing}
          ${this.renderGroupedRows(groups)}
          ${this.searching ? html`<div class="searching ui-selection-detail" role="status">${messages.t("searching")}</div>` : nothing}
        </div>
        <footer class="quick-switcher-footer">${messages.t("footer")}</footer>
      </modal-surface>
    `;
  }

  protected override updated(_changed: PropertyValues): void {
    const maxIndex = Math.max(0, this.rows().length - 1);
    if (this.selectedIndex > maxIndex) this.selectedIndex = maxIndex;
  }

  private handleQueryInput(text: string): void {
    this.queryText = text;
    this.selectedIndex = 0;
    this.scheduleSessionSearch();
  }

  private scheduleSessionSearch(): void {
    if (this.searchTimer !== undefined) clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    if (parseQuickSwitcherQuery(this.queryText).scope === "projects") {
      this.searchController?.abort();
      this.searchController = undefined;
      this.searching = false;
      this.searchFailed = false;
      return;
    }
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      void this.runSessionSearch(parseQuickSwitcherQuery(this.queryText).query);
    }, SESSION_SEARCH_DEBOUNCE_MS);
  }

  private cancelPendingSearch(): void {
    if (this.searchTimer !== undefined) clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    this.searchController?.abort();
    this.searchController = undefined;
  }

  private async runSessionSearch(query: string): Promise<void> {
    // Project-scoped queries never need a session request.
    if (parseQuickSwitcherQuery(this.queryText).scope === "projects") return;
    const search = this.onSearchSessions;
    if (search === undefined) return;
    this.searchController?.abort();
    const controller = new AbortController();
    this.searchController = controller;
    this.searching = true;
    this.searchFailed = false;
    try {
      const response = await search(query, controller.signal);
      if (this.searchController !== controller) return;
      this.sessions = response.sessions;
    } catch {
      if (this.searchController !== controller) return;
      this.sessions = [];
      this.searchFailed = true;
    } finally {
      if (this.searchController === controller) {
        this.searchController = undefined;
        this.searching = false;
      }
    }
  }

  private rows(): QuickSwitcherRow[] {
    return this.groups().flatMap((group) => group.rows);
  }

  private groups(): { header: string; rows: QuickSwitcherRow[] }[] {
    const parsed = parseQuickSwitcherQuery(this.queryText);
    const projects = filterQuickSwitcherProjects(this.projects, parsed.query).map((project) => ({ kind: "project" as const, project }));
    const sessions = this.sessions.map((session) => ({ kind: "session" as const, session }));
    if (parsed.scope === "projects") return projects.length === 0 ? [] : [{ header: messages.t("projectsGroup"), rows: projects }];
    if (parsed.scope === "sessions") return sessions.length === 0 ? [] : [{ header: messages.t("sessionsGroup"), rows: sessions }];
    if (parsed.query === "") {
      const groups: { header: string; rows: QuickSwitcherRow[] }[] = [];
      if (sessions.length > 0) groups.push({ header: messages.t("recentSessions"), rows: sessions.slice(0, RECENT_SESSION_LIMIT) });
      if (projects.length > 0) groups.push({ header: messages.t("projectsGroup"), rows: projects });
      return groups;
    }
    const groups: { header: string; rows: QuickSwitcherRow[] }[] = [];
    if (projects.length > 0) groups.push({ header: messages.t("projectsGroup"), rows: projects });
    if (sessions.length > 0) groups.push({ header: messages.t("sessionsGroup"), rows: sessions });
    return groups;
  }

  private renderGroupedRows(groups: readonly { header: string; rows: QuickSwitcherRow[] }[]) {
    let offset = 0;
    return groups.map((group) => {
      const start = offset;
      offset += group.rows.length;
      return html`
        <section class="quick-switcher-group">
          <h3 class="quick-switcher-group-heading ui-selection-detail">${group.header}</h3>
          ${group.rows.map((row, index) => this.renderRow(row, start + index))}
        </section>
      `;
    });
  }

  private renderRow(row: QuickSwitcherRow, index: number) {
    const selected = index === this.selectedIndex;
    if (row.kind === "project") {
      return html`
        <button
          class=${`ui-button ui-selection-option ${selected ? "selected" : ""}`}
          aria-current=${selected ? "true" : nothing}
          title=${row.project.name}
          ${scrollWhenSelected(selected, `project:${row.project.id}`)}
          @focus=${() => { this.selectedIndex = index; }}
          @click=${(event: MouseEvent) => { this.activateProject(row.project, event); }}
        >
          <span class="row-main">
            <strong>${row.project.name}</strong>
            <small class="ui-selection-detail row-path">${row.project.path}</small>
          </span>
          ${selected ? html`<small class="ui-selection-detail row-hint">${messages.t("projectRowHint")}</small>` : nothing}
        </button>
      `;
    }
    return html`
      <button
        class=${`ui-button ui-selection-option ${selected ? "selected" : ""}`}
        aria-current=${selected ? "true" : nothing}
        ${scrollWhenSelected(selected, `session:${row.session.id}`)}
        @focus=${() => { this.selectedIndex = index; }}
        @click=${() => { this.onSelectSession?.(row.session); }}
      >
        <span class="row-main">
          <strong>${sessionDisplayTitle(row.session)}</strong>
          ${row.session.projectName === undefined || row.session.projectName === "" ? nothing : html`<small class="ui-selection-detail session-project">${row.session.projectName}</small>`}
        </span>
        ${backendBadge(row.session) === null ? nothing : html`<kbd class="session-backend">${backendBadge(row.session)}</kbd>`}
      </button>
    `;
  }

  private activateProject(project: Project, event: MouseEvent): void {
    if (event.altKey) this.onStartProjectSession?.(project, "antigravity");
    else if (event.shiftKey) this.onStartProjectSession?.(project, "pi");
    else this.onSelectProject?.(project);
  }

  // Escape and backdrop presses are owned by the modal surface (routed to
  // `onClose`). Rows keep native button activation; the search input keeps
  // the list-navigation idiom.
  private handleKeyDown(event: KeyboardEvent): void {
    if (keyboardEventOriginatesFromNativeActivationControl(event)) return;
    const rows = this.rows();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length > 0) this.selectedIndex = (this.selectedIndex + 1) % rows.length;
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length > 0) this.selectedIndex = (this.selectedIndex - 1 + rows.length) % rows.length;
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[this.selectedIndex];
      if (row === undefined) return;
      if (row.kind === "session") this.onSelectSession?.(row.session);
      else if (event.altKey) this.onStartProjectSession?.(row.project, "antigravity");
      else if (event.shiftKey) this.onStartProjectSession?.(row.project, "pi");
      else this.onSelectProject?.(row.project);
    }
  }

  static override styles = [uiDialogStyles, uiSelectionStyles, css`
    .quick-switcher-group { display: flex; flex-direction: column; min-width: 0; }
    .quick-switcher-group-heading { margin: 0; padding: 8px 12px 4px; color: var(--pi-muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
    .row-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; min-width: 0; }
    .row-main strong { flex: 1 1 12ch; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row-path { flex: 1 1 24ch; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row-hint { flex: 0 0 100%; color: var(--pi-muted); }
    .session-project { flex: 0 1 auto; min-width: 0; }
    .session-backend { flex: 0 1 auto; margin-inline-start: auto; align-self: center; border: 1px solid var(--pi-border); border-radius: 6px; background: var(--pi-surface); color: var(--pi-muted); padding: 2px 6px; font: 12px var(--pi-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); }
    .searching { padding: 8px 12px; color: var(--pi-muted); }
    .quick-switcher-footer { padding: 8px 12px; border-top: 1px solid var(--pi-border-muted); color: var(--pi-muted); font-size: 12px; }
  `];
}

/** Foreign-backend sessions earn a badge; Pi sessions stay unmarked. */
function backendBadge(session: SessionSearchItem): string | null {
  if (session.backend === "antigravity") return "AGY";
  if (session.backend === "claude") return "Claude";
  return null;
}

function sessionDisplayTitle(session: SessionSearchItem): string {
  if (session.name !== undefined && session.name !== "") return session.name;
  if (session.firstMessage !== "") return session.firstMessage;
  return session.id;
}
