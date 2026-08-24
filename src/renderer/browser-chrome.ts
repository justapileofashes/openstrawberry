/**
 * Pure helpers for the browser chrome.
 *
 * The layout maths lives here rather than inside components so it can be unit
 * tested: getting pane bounds wrong means native views land in the wrong place
 * or cover the chrome, which is hard to catch by eye and easy to catch here.
 */
import type {
  BrowserPaneId,
  BrowserSnapshot,
  BrowserTabState,
  BrowserViewport
} from "../shared/browser.js";
import { BLANK_PAGE } from "../shared/desktop-shell.js";
import type { TabGroup } from "../shared/tab-groups.js";

/**
 * Converts a measured DOM rect into view bounds.
 *
 * Electron positions native views in device-independent pixels, which is the
 * same unit as CSS pixels, so the rect maps across directly. Values are floored
 * to integers because fractional bounds produce a blurred composite, and are
 * clamped at zero because a collapsed pane must not report negative size.
 */
export function viewportFromRect(rect: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}): BrowserViewport {
  return {
    x: Math.max(0, Math.floor(rect.x)),
    y: Math.max(0, Math.floor(rect.y)),
    width: Math.max(0, Math.floor(rect.width)),
    height: Math.max(0, Math.floor(rect.height))
  };
}

export function sameViewport(a: BrowserViewport, b: BrowserViewport): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function tabsForPane(
  snapshot: BrowserSnapshot,
  paneId: BrowserPaneId
): readonly BrowserTabState[] {
  return snapshot.tabs.filter((tab) => tab.paneId === paneId);
}

/** The group a tab belongs to, or null. */
export function groupForTab(
  snapshot: BrowserSnapshot,
  tab: BrowserTabState
): TabGroup | null {
  if (tab.groupId === null) return null;
  return snapshot.groups.find((group) => group.id === tab.groupId) ?? null;
}

/**
 * The tabs a pane's rail actually draws.
 *
 * A collapsed group hides its members - except the active one, which stays
 * visible however its group is set. Hiding the tab a user is looking at would
 * leave the rail describing a window that is not the one in front of them, and
 * no amount of tidiness is worth that.
 *
 * Collapsing never closes or unloads anything; the tabs are still there, still
 * loaded, and still reachable by expanding.
 */
export function railTabsForPane(
  snapshot: BrowserSnapshot,
  paneId: BrowserPaneId
): readonly BrowserTabState[] {
  const active = activeTabId(snapshot, paneId);

  return tabsForPane(snapshot, paneId).filter((tab) => {
    if (tab.id === active) return true;
    const group = groupForTab(snapshot, tab);
    return group === null || !group.collapsed;
  });
}

/**
 * The rail as it is drawn, which is not quite the rail as it is.
 *
 * A tab that has just been created and a tab that has just been closed both need
 * to be on screen for longer than they are in the snapshot: one has to condense
 * in, and the other has to drain out of a lane that closes behind it. The
 * snapshot has no room for that - it says what is open, full stop - so the
 * chrome keeps its own list, which is the snapshot plus any tab still playing
 * its exit.
 *
 * A phase is cleared when the slot's animation ends, so the durations live in
 * the stylesheet alone and nothing here has to be kept in step with them.
 */
export type RailPhase = "entering" | "settled" | "leaving";

export interface RailEntry {
  readonly tab: BrowserTabState;
  readonly phase: RailPhase;
}

/**
 * Folds a new set of rail tabs into the entries currently on screen.
 *
 * With `animate` off - reduced motion, or motion switched off in settings - this
 * is just the snapshot: no arrivals to play and, importantly, no ghosts, since a
 * ghost that is never animated is never cleared by an animation ending.
 */
export function reconcileRail(
  previous: readonly RailEntry[],
  next: readonly BrowserTabState[],
  animate: boolean
): readonly RailEntry[] {
  if (!animate) return next.map((tab) => ({ tab, phase: "settled" as const }));

  const before = new Map(previous.map((entry) => [entry.tab.id, entry]));

  const entries: RailEntry[] = next.map((tab) => {
    const prior = before.get(tab.id);
    /*
     * A tab that was draining and came back - expanding a group re-adds the
     * same ids - arrives again rather than settling. It is halfway to nothing
     * on screen, and settling it there would snap it back to full size.
     */
    const phase: RailPhase =
      prior === undefined || prior.phase === "leaving" ? "entering" : prior.phase;
    return { tab, phase };
  });

  const live = new Set(next.map((tab) => tab.id));

  previous.forEach((entry, index) => {
    if (live.has(entry.tab.id)) return;
    // The ghost keeps the position it held, so the lane closes where the tab
    // was rather than at the foot of the rail.
    entries.splice(Math.min(index, entries.length), 0, {
      tab: entry.tab,
      phase: "leaving"
    });
  });

  return entries;
}

/**
 * Ends one entry's transition: an arrival settles, a departure is dropped.
 *
 * Called when the slot's own animation finishes, and by a backstop timer for the
 * cases where it never does - a window hidden for the whole of the animation
 * fires nothing at all, and a tab that stayed a ghost would keep a lane open.
 */
export function advanceRail(
  entries: readonly RailEntry[],
  tabId: string
): readonly RailEntry[] {
  return entries.flatMap((entry) => {
    if (entry.tab.id !== tabId) return [entry];
    if (entry.phase === "leaving") return [];
    return [{ tab: entry.tab, phase: "settled" as const }];
  });
}

/** How many members a collapsed group is hiding, for the rail's count badge. */
export function hiddenCountForGroup(
  snapshot: BrowserSnapshot,
  paneId: BrowserPaneId,
  groupId: string
): number {
  const active = activeTabId(snapshot, paneId);

  return tabsForPane(snapshot, paneId).filter(
    (tab) => tab.groupId === groupId && tab.id !== active
  ).length;
}

export function activeTabId(snapshot: BrowserSnapshot, paneId: BrowserPaneId): string | null {
  return snapshot.panes.find((pane) => pane.id === paneId)?.activeTabId ?? null;
}

export function activeTab(
  snapshot: BrowserSnapshot,
  paneId: BrowserPaneId
): BrowserTabState | null {
  const id = activeTabId(snapshot, paneId);
  if (id === null) return null;
  return snapshot.tabs.find((tab) => tab.id === id) ?? null;
}

/** The tab whose address the top bar is editing. */
export function focusedTab(snapshot: BrowserSnapshot): BrowserTabState | null {
  return activeTab(snapshot, snapshot.activePaneId);
}

/** Panes that currently host a visible native view. */
export function visiblePanes(snapshot: BrowserSnapshot): readonly BrowserPaneId[] {
  return snapshot.splitEnabled ? (["primary", "secondary"] as const) : (["primary"] as const);
}

/**
 * Whether a pane should draw the command center instead of a page.
 *
 * A new tab has nowhere to go yet, so rather than composite an empty native view
 * the pane hands its area to the agents surface. The test is the tab's address
 * rather than a flag on the tab: navigating away from the blank page is what ends
 * the new-tab state, and reading the address is the only way that cannot drift
 * out of step with where the tab actually is.
 *
 * A pane holding no tab at all is not a new tab - it is an empty pane - and gets
 * nothing.
 */
export function showsCommandCenter(
  snapshot: BrowserSnapshot,
  paneId: BrowserPaneId
): boolean {
  return activeTab(snapshot, paneId)?.url === BLANK_PAGE;
}

/**
 * The single character shown when a site has no usable favicon.
 *
 * Favicons are the only tab affordance in the rail, so an empty square would
 * make tabs indistinguishable. This never reflects the page title, which is
 * attacker-controlled and could impersonate another site's mark.
 */
export function faviconFallbackLabel(tab: BrowserTabState): string {
  try {
    const host = new URL(tab.url).hostname.replace(/^www\./u, "");
    return (host[0] ?? "•").toUpperCase();
  } catch {
    return "•";
  }
}

/** Accessible name for a rail button, since the control itself is icon-only. */
export function tabAccessibleName(tab: BrowserTabState): string {
  const label = tab.title.trim();
  return label.length > 0 ? label : "New tab";
}
