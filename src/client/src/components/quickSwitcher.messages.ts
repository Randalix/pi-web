import { localization } from "../localization/browser";
import { message } from "../localization/service";

export const quickSwitcherMessages = localization.registerMessages("core.quickSwitcher", {
  title: message("Quick switch", "Quick switcher dialog accessible name"),
  searchPlaceholder: message("Search projects and sessions…", "Quick switcher search input placeholder"),
  close: message("Close", "Close quick switcher tooltip and accessible name"),
  recentSessions: message("Recent sessions", "Group heading for recent sessions on an empty search"),
  projectsGroup: message("Projects", "Group heading for project matches"),
  sessionsGroup: message("Sessions", "Group heading for session matches"),
  searching: message("Searching sessions…", "Status while the session search request is in flight"),
  searchFailed: message("Session search failed.", "Status when the session search request failed"),
  noMatches: message("No matches", "Empty state when neither projects nor sessions match"),
  projectRowHint: message("Enter open · Shift+Enter new Pi session · Alt+Enter new Antigravity session", "Hint shown on the selected project row"),
  footer: message("p: projects · s: sessions · Shift+Enter new Pi · Alt+Enter new Antigravity", "Quick switcher footer listing the query prefixes and project row keys"),
});