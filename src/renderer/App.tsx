import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bot,
  Columns2,
  Download,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  RotateCw,
  Settings2,
  ShieldCheck,
  Square,
  Volume2,
  VolumeX,
  X
} from "lucide-react";
import type { BrowserPaneId, BrowserSnapshot, BrowserTabState } from "../shared/browser.js";
import { MAX_BUBBLE_TEXT_LENGTH } from "../shared/bubble.js";
import { BLANK_PAGE, usesCustomWindowControls } from "../shared/desktop-shell.js";
import { shouldOfferWizard, type MigrationOverview } from "../shared/migration.js";
import { emptyDownloadSnapshot, type DownloadSnapshot } from "../shared/downloads.js";
import { emptyTrackingSnapshot, type TrackingSnapshot } from "../shared/tracking.js";
import { closedReaderState, type ReaderState } from "../shared/reader.js";
import { audioReactionActive, type AppearanceSettings } from "../shared/settings.js";
import type { DefaultBrowserState } from "../shared/default-browser.js";
import { emptySnapshot as emptyAgentSnapshot, type AgentSnapshot } from "../shared/agents.js";
import { AgentPanel } from "./AgentPanel.js";
import { AmbientField } from "./AmbientField.js";
import { CommandCenter } from "./CommandCenter.js";
import { DownloadsPanel } from "./DownloadsPanel.js";
import { MigrationWizard } from "./MigrationWizard.js";
import { ReaderView } from "./ReaderView.js";
import { CommandPalette } from "./CommandPalette.js";
import { WorkspacesPanel } from "./WorkspacesPanel.js";
import { GroupsPanel } from "./GroupsPanel.js";
import { BookmarksPanel } from "./BookmarksPanel.js";
import { PlansPanel } from "./PlansPanel.js";
import { WorkflowsPanel } from "./WorkflowsPanel.js";
import {
  emptyWorkflowSnapshot,
  type WorkflowSnapshot
} from "../shared/workflow-runs.js";
import { MeetingsPanel } from "./MeetingsPanel.js";
import { MEETING_REQUEST_FAILED } from "./meeting-chrome.js";
import {
  emptyMeetingSnapshot,
  type MeetingSnapshot,
  type MeetingWarning
} from "../shared/meetings.js";
import { UpdatesPanel } from "./UpdatesPanel.js";
import type { UpdateState } from "../shared/updates.js";
import type { Plan } from "../shared/orchestration.js";
import { emptyBookmarkPage, type BookmarkPage } from "../shared/bookmarks.js";
import { emptyWorkspaceSnapshot, type WorkspaceSnapshot } from "../shared/workspaces.js";
import { emptyMediaState, type MediaAction, type MediaState } from "../shared/media.js";
import { commandForChord, isPaletteChord } from "./command-palette.js";
import { SettingsPanel } from "./SettingsPanel.js";
import { WindowControls } from "./WindowControls.js";
import { applyAppearance, loadAppearance, saveAppearance } from "./settings-store.js";
import { startAudioVisualizer, type VisualizerHandle } from "./audio-visualizer.js";
import {
  activeTabId,
  advanceRail,
  faviconFallbackLabel,
  focusedTab,
  groupForTab,
  railTabsForPane,
  reconcileRail,
  type RailEntry,
  type RailPhase,
  sameViewport,
  showsCommandCenter,
  tabAccessibleName,
  viewportFromRect,
  visiblePanes
} from "./browser-chrome.js";
import { displayHostname as displayName } from "../shared/navigation.js";

const EMPTY_SNAPSHOT: BrowserSnapshot = {
  tabs: [],
  panes: [
    { id: "primary", activeTabId: null },
    { id: "secondary", activeTabId: null }
  ],
  activePaneId: "primary",
  splitEnabled: false,
  groups: []
};

/**
 * Hover text for a control whose bubble would land on a page.
 *
 * A bubble is normally just DOM, and the stylesheet keeps it inside the chrome's
 * own bands, because a page is a native view the compositor draws above this
 * document. Two places have no band to stay inside: the tab rail, which is 56px
 * of chrome with a pane immediately beside it, and the pane head, which has a
 * page directly beneath it. Their bubbles are drawn by a window the trusted
 * process holds above the chrome instead.
 *
 * The element still exists here, and is still placed by the same stylesheet —
 * it is simply never painted. Measuring it is how the bubble's position and size
 * are decided, so the CSS remains the one place that knows where a bubble goes,
 * and the window is only a surface to paint the result on.
 */
function showDetachedBubble(host: HTMLElement): void {
  const element = host.querySelector<HTMLElement>(".bubble");
  if (element === null) return;

  const text = element.textContent ?? "";
  const rect = element.getBoundingClientRect();
  if (text.length === 0 || rect.width < 1 || rect.height < 1) return;

  /*
   * Rounded outward. The window is sized to what this reports and the text is
   * drawn into it at the same size, so a fractional width rounded down would
   * clip the last letter of every other label.
   */
  void window.openstrawberry.bubbles
    .show(text.slice(0, MAX_BUBBLE_TEXT_LENGTH), {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height)
    })
    .catch(() => {
      // Hover text that could not be drawn is not worth telling anyone about.
    });
}

function hideDetachedBubble(): void {
  void window.openstrawberry.bubbles.hide().catch(() => {
    // As above: there is nothing to recover and nothing to report.
  });
}

/**
 * Spread onto the host of a detached bubble.
 *
 * `pointerdown` is in the list because a click usually changes what is under the
 * cursor — activating a tab, closing a pane — and the bubble belongs to the
 * control that was there before it did.
 */
const detachedBubbleHandlers = {
  onPointerEnter: (event: React.PointerEvent<HTMLElement>) =>
    showDetachedBubble(event.currentTarget),
  onPointerLeave: hideDetachedBubble,
  onPointerDown: hideDetachedBubble,
  onFocus: (event: React.FocusEvent<HTMLElement>) => showDetachedBubble(event.currentTarget),
  onBlur: hideDetachedBubble
} as const;

/**
 * Icon-only control with a hover and keyboard-focus text bubble.
 *
 * `detached` is for the ones sitting against a pane, where the bubble has to be
 * drawn above the page rather than in this document.
 */
function IconButton({
  label,
  onClick,
  disabled = false,
  detached = false,
  children
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly detached?: boolean;
  readonly children: React.ReactNode;
}): React.JSX.Element {
  return (
    <span className="bubble-host" {...(detached ? detachedBubbleHandlers : {})}>
      <button type="button" className="icon-btn" onClick={onClick} disabled={disabled} aria-label={label}>
        {children}
      </button>
      <span className={detached ? "bubble is-detached" : "bubble"} role="tooltip">
        {label}
      </span>
    </span>
  );
}

/**
 * A pane is an empty measured region. The real page is a native view the main
 * process composites into these exact bounds, so nothing may be drawn here.
 *
 * `isCollapsed` squeezes it to nothing, which is how the chrome takes the region
 * back: the ResizeObserver below reports the zero rect, the main process shrinks
 * the native view away, and whatever the slot draws instead is then the only
 * thing there. It is not a cosmetic hide — a merely invisible pane would still be
 * composited over.
 */
function Pane({
  paneId,
  isActive,
  isCollapsed,
  onBounds,
  onFocus,
  onDropTab
}: {
  readonly paneId: BrowserPaneId;
  readonly isActive: boolean;
  readonly isCollapsed: boolean;
  readonly onBounds: (paneId: BrowserPaneId, rect: DOMRect) => void;
  readonly onFocus: (paneId: BrowserPaneId) => void;
  readonly onDropTab: (tabId: string, paneId: BrowserPaneId) => void;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);

  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;

    const report = (): void => onBounds(paneId, element.getBoundingClientRect());
    report();

    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener("resize", report);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [paneId, onBounds]);

  return (
    <div
      ref={ref}
      className={`pane${isActive ? " is-active" : ""}${isDropTarget ? " is-drop-target" : ""}${
        isCollapsed ? " is-collapsed" : ""
      }`}
      onMouseDown={() => onFocus(paneId)}
      onDragOver={(event) => {
        event.preventDefault();
        setIsDropTarget(true);
      }}
      onDragLeave={() => setIsDropTarget(false)}
      onDrop={(event) => {
        event.preventDefault();
        setIsDropTarget(false);
        const tabId = event.dataTransfer.getData("text/plain");
        if (tabId.length > 0) onDropTab(tabId, paneId);
      }}
      data-pane={paneId}
    />
  );
}

/**
 * A ghost is cleared when its animation ends. This is the case where one never
 * does: a window hidden for the whole of the exit fires no animation events at
 * all, and a lane left open by a tab that closed while nobody was looking would
 * still be open when they came back.
 *
 * It is deliberately far longer than any rail animation. It is a backstop, not a
 * schedule — if it were tuned to the stylesheet it would be a second copy of the
 * durations, drifting quietly the first time one of them changed.
 */
const RAIL_TRANSITION_BACKSTOP_MS = 1000;

/**
 * The rail's own view of its tabs, which lags the snapshot by one animation.
 *
 * Arrivals and departures are worked out during render rather than in an effect.
 * An effect would let the browser paint one frame of the settled rail first,
 * which is the exact jump the animation exists to cover.
 */
function useRailEntries(
  tabs: readonly BrowserTabState[],
  animate: boolean
): {
  readonly entries: readonly RailEntry[];
  /** Called when a slot's animation ends, and by the backstop above. */
  readonly settle: (tabId: string) => void;
} {
  const [entries, setEntries] = useState<readonly RailEntry[]>([]);
  const seen = useRef<readonly BrowserTabState[] | null>(null);
  /*
   * The rail is empty for the first paint and fills when the first snapshot
   * arrives, which is a session being restored rather than tabs being opened.
   * Animating it would greet every launch with the whole rail blooming at once.
   */
  const restored = useRef(false);
  const pending = useRef(new Map<string, { handle: number; phase: RailPhase }>());

  if (seen.current !== tabs) {
    const settled = !restored.current;
    seen.current = tabs;
    if (tabs.length > 0) restored.current = true;
    setEntries((current) => reconcileRail(current, tabs, animate && !settled));
  }

  const settle = useCallback((tabId: string): void => {
    pending.current.delete(tabId);
    setEntries((current) => advanceRail(current, tabId));
  }, []);

  useEffect(() => {
    const timers = pending.current;

    for (const entry of entries) {
      const existing = timers.get(entry.tab.id);
      if (existing?.phase === entry.phase) continue;
      if (existing !== undefined) window.clearTimeout(existing.handle);

      if (entry.phase === "settled") {
        timers.delete(entry.tab.id);
        continue;
      }

      timers.set(entry.tab.id, {
        phase: entry.phase,
        handle: window.setTimeout(() => settle(entry.tab.id), RAIL_TRANSITION_BACKSTOP_MS)
      });
    }

    // A tab can leave the list without settling: switching motion off replaces
    // every entry at once, ghosts included.
    const drawn = new Set(entries.map((entry) => entry.tab.id));
    for (const [tabId, timer] of timers) {
      if (drawn.has(tabId)) continue;
      window.clearTimeout(timer.handle);
      timers.delete(tabId);
    }
  }, [entries, settle]);

  useEffect(() => {
    const timers = pending.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer.handle);
      timers.clear();
    };
  }, []);

  return { entries, settle };
}

export function App(): React.JSX.Element {
  const bridge = window.openstrawberry.browser;
  const [snapshot, setSnapshot] = useState<BrowserSnapshot>(EMPTY_SNAPSHOT);
  const [address, setAddress] = useState("");
  const [addressEdited, setAddressEdited] = useState(false);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [agents, setAgents] = useState<AgentSnapshot>(emptyAgentSnapshot);
  const [downloads, setDownloads] = useState<DownloadSnapshot>(emptyDownloadSnapshot);
  const [tracking, setTracking] = useState<TrackingSnapshot>(emptyTrackingSnapshot);
  const [reader, setReader] = useState<ReaderState>(closedReaderState);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [workflowsOpen, setWorkflowsOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [updates, setUpdates] = useState<UpdateState>({
    status: "disabled",
    blockers: []
  });
  const [plans, setPlans] = useState<readonly Plan[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSnapshot>(emptyWorkflowSnapshot());
  const [meetingsOpen, setMeetingsOpen] = useState(false);
  const [meetings, setMeetings] = useState<MeetingSnapshot>(emptyMeetingSnapshot);
  /*
   * Warnings from the most recent import only. They describe one act the user
   * just performed, so they are cleared by the next one rather than accumulating
   * into a list nobody reads.
   */
  const [meetingWarnings, setMeetingWarnings] = useState<readonly MeetingWarning[]>([]);
  /*
   * A meeting request that did not come back at all.
   *
   * Separate from the warnings, which describe a file the user handed over, and
   * separate from the processing state, which describes a provider run. This is
   * the channel itself failing - the trusted process gone, the payload refused
   * at the boundary - and without it those calls fail into nothing: the panel
   * keeps rendering the snapshot from before, so the click reads as ignored.
   */
  const [meetingError, setMeetingError] = useState<string | null>(null);

  /**
   * Runs one meeting request and keeps that error state honest.
   *
   * A success clears it, so a failure does not outlive the thing it described.
   * A failure sets wording this application holds; the rejection's own message
   * is dropped, because a redacted main-process error is still a string shaped
   * by whatever threw and has no business being read as advice.
   */
  const meetingRequest = <T,>(work: Promise<T>, apply: (value: T) => void): void => {
    void work
      .then((value) => {
        setMeetingError(null);
        apply(value);
      })
      .catch(() => setMeetingError(MEETING_REQUEST_FAILED));
  };
  const [bookmarkQuery, setBookmarkQuery] = useState("");
  const [bookmarks, setBookmarks] = useState<BookmarkPage>(emptyBookmarkPage);
  const [workspaces, setWorkspaces] = useState<WorkspaceSnapshot>(emptyWorkspaceSnapshot);
  const [media, setMedia] = useState<MediaState>(emptyMediaState);
  const addressRef = useRef<HTMLInputElement>(null);
  const [appearance, setAppearance] = useState<AppearanceSettings>(loadAppearance);
  /*
   * Read before the first paint rather than defaulted and corrected. Starting
   * at `false` would open an audio device and close it again a tick later for
   * every user who has reduced motion set, which is the one group that must
   * never have it opened at all.
   */
  const [reducedMotion, setReducedMotion] = useState(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
  );
  const visualizer = useRef<VisualizerHandle | null>(null);
  const audioActive = audioReactionActive(appearance, reducedMotion);
  /*
   * Any pane, not just the focused one. A track playing in a background tab is
   * still the machine making noise, which is the thing the shine is reacting
   * to.
   */
  const anyTabAudible = snapshot.tabs.some((tab) => tab.isAudible);
  const [migration, setMigration] = useState<MigrationOverview | null>(null);
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [defaultBrowser, setDefaultBrowser] = useState<DefaultBrowserState | null>(null);

  /*
   * Asked each time the panel opens rather than once at launch. The default
   * browser is a system-wide setting another application can take at any moment,
   * so a value cached at startup would be stale exactly when someone came to
   * Settings to look at it.
   */
  useEffect(() => {
    if (!settingsOpen) return;

    let cancelled = false;
    void window.openstrawberry.defaultBrowser
      .getState()
      .then((state) => {
        if (!cancelled) setDefaultBrowser(state);
      })
      .catch(() => {
        if (!cancelled) setDefaultBrowser(null);
      });

    return () => {
      cancelled = true;
    };
  }, [settingsOpen]);

  /*
   * The wizard offers itself once, on a launch where migration has neither run
   * nor been dismissed. Reading the overview is also what detects browsers, so a
   * profile that has already migrated never causes another application's
   * directories to be looked at again.
   */
  useEffect(() => {
    void window.openstrawberry.migration
      .getOverview()
      .then((overview) => {
        setMigration(overview);
        setMigrationOpen(shouldOfferWizard(overview.state));
      })
      .catch(() => {
        // Migration being unavailable must never block the browser from opening.
        setMigration(null);
      });
  }, []);

  // Appearance drives CSS custom properties rather than component state, so the
  // whole chrome responds without re-rendering on every slider tick.
  useEffect(() => {
    applyAppearance(appearance);
    saveAppearance(appearance);
  }, [appearance]);

  /*
   * Reduced motion is watched rather than read once.
   *
   * It is a system preference, and someone who turns it on mid-session is
   * asking for the movement to stop now, not at the next launch.
   */
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (query === undefined) return;

    const update = (): void => setReducedMotion(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  /*
   * The audio visualiser owns an audio device and a frame loop, so it is
   * started and stopped rather than merely ignored: switching the reaction off
   * releases the capture instead of leaving it running with its output
   * discarded. `audioReactionActive` is what decides, and it answers to the
   * motion switch and the system preference as well as to the reaction's own.
   */
  useEffect(() => {
    if (!audioActive) return;

    const handle = startAudioVisualizer();
    visualizer.current = handle;

    return () => {
      visualizer.current = null;
      handle.stop();
    };
  }, [audioActive]);

  /*
   * Only the fallback consumes this. When loopback capture is working the
   * visualiser hears the whole machine - including applications this browser
   * knows nothing about - and ignores what the tabs report.
   */
  useEffect(() => {
    visualizer.current?.setAudible(anyTabAudible);
  }, [anyTabAudible, audioActive]);
  const lastViewports = useRef(new Map<BrowserPaneId, ReturnType<typeof viewportFromRect>>());
  /** Set while a click is in the middle of focusing the address field. */
  const selectAllOnMouseUp = useRef(false);

  useEffect(() => {
    const unsubscribe = bridge.onState(setSnapshot);
    void bridge.getSnapshot().then(setSnapshot);
    return unsubscribe;
  }, [bridge]);

  /*
   * Agents are subscribed to here rather than inside the companion panel,
   * because a new tab draws the command center whether or not the panel is open.
   * One subscription feeds both, so the roster in a new tab and the roster in
   * the panel cannot show different things.
   */
  useEffect(() => {
    const agentBridge = window.openstrawberry.agents;
    const unsubscribe = agentBridge.onState(setAgents);
    void agentBridge.getSnapshot().then(setAgents).catch(() => undefined);
    return unsubscribe;
  }, []);

  /*
   * Downloads are subscribed to whether or not the panel is open, because the
   * trigger carries an active marker: a transfer starting while the panel is
   * closed still has to show up somewhere.
   */
  useEffect(() => {
    const downloadBridge = window.openstrawberry.downloads;
    const unsubscribe = downloadBridge.onState(setDownloads);
    void downloadBridge.getSnapshot().then(setDownloads).catch(() => undefined);
    return unsubscribe;
  }, []);

  /*
   * A download starting opens the panel once, the way a browser reveals its
   * downloads shelf. Keyed on there being active work rather than on a count, so
   * a second download starting while the panel is already open does not reopen
   * something the user just closed.
   */
  useEffect(() => {
    if (downloads.hasActive) setDownloadsOpen(true);
  }, [downloads.hasActive]);

  /*
   * Plans advance without being asked - a step finishing makes others ready -
   * so the panel renders from pushed state rather than polling.
   */
  useEffect(() => {
    const updateBridge = window.openstrawberry.updates;
    const unsubscribe = updateBridge.onState(setUpdates);
    void updateBridge.getState().then(setUpdates).catch(() => undefined);
    return unsubscribe;
  }, []);

  useEffect(() => {
    const planBridge = window.openstrawberry.plans;
    const unsubscribe = planBridge.onState(setPlans);
    void planBridge.getPlans().then(setPlans).catch(() => undefined);
    return unsubscribe;
  }, []);

  /*
   * Workflows advance without being asked: a run moves step by step and a
   * schedule fires on its own. Subscribed unconditionally rather than when the
   * panel opens, so a scheduled run that needs an answer is not invisible
   * because nobody happened to have the panel up.
   */
  useEffect(() => {
    const workflowBridge = window.openstrawberry.workflows;
    const unsubscribe = workflowBridge.onState(setWorkflows);
    void workflowBridge.getSnapshot().then(setWorkflows).catch(() => undefined);
    return unsubscribe;
  }, []);

  /*
   * Meetings advance on a provider's schedule, so the panel renders from pushed
   * snapshots rather than polling. Subscribed unconditionally rather than when
   * the panel opens: extraction started before it was closed should still be
   * reflected when it comes back.
   */
  useEffect(() => {
    const meetingBridge = window.openstrawberry.meetings;
    const unsubscribe = meetingBridge.onState(setMeetings);
    void meetingBridge.getSnapshot().then(setMeetings).catch(() => undefined);
    return unsubscribe;
  }, []);

  useEffect(() => {
    const trackingBridge = window.openstrawberry.tracking;
    const unsubscribe = trackingBridge.onState(setTracking);
    void trackingBridge.getSnapshot().then(setTracking).catch(() => undefined);
    return unsubscribe;
  }, []);

  /*
   * The blocker reports on the focused tab, so switching tabs has to re-ask.
   * The count is per page, and the previous tab's number would otherwise sit
   * there describing something the user is no longer looking at.
   */
  useEffect(() => {
    void window.openstrawberry.tracking
      .getSnapshot()
      .then(setTracking)
      .catch(() => undefined);
  }, [snapshot.activePaneId, snapshot.panes]);

  const current = useMemo(() => focusedTab(snapshot), [snapshot]);

  /*
   * Reader mode closes when the page underneath it changes.
   *
   * The extracted text is a snapshot of one page. Leaving it up after a
   * navigation would show an article that is no longer what the tab holds,
   * attributed to a site the user is no longer on.
   */
  useEffect(() => {
    setReader(closedReaderState());
  }, [current?.id, current?.url]);

  /*
   * Media state is polled rather than pushed.
   *
   * There is no main-process event for "this page started playing" - the fact
   * lives in the page's DOM, and reading it means asking. A slow, fixed interval
   * is the honest trade: the control appears a beat late rather than the trusted
   * process running a script in every page continuously.
   *
   * The audible flag from the tab snapshot is what makes that acceptable: a page
   * that is making noise is polled, and a silent one is asked once per
   * navigation and then left alone.
   */
  useEffect(() => {
    const tabId = current?.id;
    if (tabId === undefined || current?.url === BLANK_PAGE) {
      setMedia(emptyMediaState());
      return;
    }

    let cancelled = false;
    const read = (): void => {
      void window.openstrawberry.media
        .getState(tabId)
        .then((next) => {
          if (!cancelled) setMedia(next);
        })
        .catch(() => undefined);
    };

    read();
    const timer = window.setInterval(read, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [current?.id, current?.url]);

  /*
   * The search runs in the trusted process, so this re-asks as the query
   * changes rather than filtering a list held here - the store is far larger
   * than anything that should cross IPC.
   */
  useEffect(() => {
    if (!bookmarksOpen) return;

    let cancelled = false;
    void window.openstrawberry.migration
      .searchBookmarks(bookmarkQuery)
      .then((page) => {
        if (!cancelled) setBookmarks(page);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [bookmarksOpen, bookmarkQuery]);

  const runMedia = useCallback(
    (action: MediaAction): void => {
      const tabId = current?.id;
      if (tabId === undefined) return;
      void window.openstrawberry.media
        .run(tabId, action)
        .then(setMedia)
        .catch(() => undefined);
    },
    [current?.id]
  );

  /**
   * Runs one command by id.
   *
   * Every branch calls a capability the bridge already exposes, which is what
   * keeps the palette from widening the trust boundary: it is a second way to
   * reach existing verbs, not a new set of them.
   */
  const runCommand = useCallback(
    (commandId: string): void => {
      const tabId = current?.id;
      const paneId = snapshot.activePaneId;

      switch (commandId) {
        case "tab.new":
          void bridge.createTab(paneId, BLANK_PAGE);
          return;
        case "tab.close":
          if (tabId !== undefined) void bridge.closeTab(tabId);
          return;
        case "tab.next":
        case "tab.previous": {
          const inPane = snapshot.tabs.filter((tab) => tab.paneId === paneId);
          if (inPane.length < 2 || tabId === undefined) return;
          const index = inPane.findIndex((tab) => tab.id === tabId);
          const delta = commandId === "tab.next" ? 1 : -1;
          const next = inPane[(((index + delta) % inPane.length) + inPane.length) % inPane.length];
          if (next !== undefined) void bridge.activateTab(next.id);
          return;
        }
        case "nav.back":
          if (tabId !== undefined) void bridge.back(tabId);
          return;
        case "nav.forward":
          if (tabId !== undefined) void bridge.forward(tabId);
          return;
        case "nav.reload":
          if (tabId !== undefined) void bridge.reload(tabId);
          return;
        case "nav.stop":
          if (tabId !== undefined) void bridge.stop(tabId);
          return;
        case "nav.address":
          addressRef.current?.focus();
          return;
        case "workspace.split":
          void bridge.setSplitEnabled(!snapshot.splitEnabled);
          return;
        case "group.new": {
          if (tabId === undefined || current === null) return;
          // Named after the site by default. A group that arrives already
          // labelled is one the user can rename rather than one they must.
          void bridge.createGroup(tabId, displayName(current.url)).then(setSnapshot);
          return;
        }
        case "group.manage":
          setGroupsOpen((open) => !open);
          return;
        case "tools.bookmarks":
          setBookmarksOpen((open) => !open);
          return;
        case "tools.plans":
          setPlansOpen((open) => !open);
          return;
        case "tools.workflows":
          setWorkflowsOpen((open) => !open);
          return;
        case "tools.meetings":
          setMeetingsOpen((open) => !open);
          return;
        case "meeting.import":
          setMeetingsOpen(true);
          // The panel is opened first either way, so a failure here has
          // somewhere to be reported rather than dropping the command silently.
          meetingRequest(window.openstrawberry.meetings.importFromFile(), (result) => {
            setMeetings(result.snapshot);
            setMeetingWarnings(result.warnings);
          });
          return;
        case "tools.updates":
          setUpdatesOpen((open) => !open);
          return;
        case "group.toggle": {
          const group = current === null ? null : groupForTab(snapshot, current);
          if (group === null) return;
          void bridge
            .updateGroup(group.id, group.name, group.colour, !group.collapsed)
            .then(setSnapshot);
          return;
        }
        case "group.ungroup":
          if (tabId === undefined) return;
          void bridge.assignTabToGroup(tabId, null).then(setSnapshot);
          return;
        case "workspace.snapshots":
          // Re-read on open so the list reflects saves made in another window.
          void window.openstrawberry.workspaces
            .getSnapshot()
            .then(setWorkspaces)
            .catch(() => undefined);
          setWorkspacesOpen((open) => !open);
          return;
        case "tools.downloads":
          setDownloadsOpen((open) => !open);
          return;
        case "tools.reader":
          if (tabId === undefined || current?.url === BLANK_PAGE) return;
          void window.openstrawberry.reader
            .open(tabId)
            .then(setReader)
            .catch(() => setReader({ status: "unavailable", reason: "extraction-failed" }));
          return;
        case "tools.agents":
          setAgentOpen((open) => !open);
          return;
        case "tools.settings":
          setSettingsOpen((open) => !open);
          return;
        case "tools.tracking": {
          if (tabId === undefined || tracking.site.length === 0) return;
          const call = tracking.siteExcepted
            ? window.openstrawberry.tracking.resumeSite(tabId)
            : window.openstrawberry.tracking.exceptSite(tabId);
          void call.then(setTracking);
          return;
        }
        default:
          return;
      }
    },
    [bridge, current, snapshot, tracking]
  );

  /*
   * Global shortcuts.
   *
   * Bound on the window rather than on a container, because a native page view
   * holds focus most of the time and a listener on the chrome's DOM would never
   * see the key. Typing into the address bar is exempt from unmodified handling
   * by construction: every binding here carries a modifier.
   */
  useEffect(() => {
    const platform = window.openstrawberry.shell.platform;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (isPaletteChord(event, platform)) {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }

      // Escape closes whatever is open, in the order a user expects the topmost
      // surface to go first.
      if (event.key === "Escape") {
        if (paletteOpen) setPaletteOpen(false);
        else if (reader.status !== "closed") setReader(closedReaderState());
        return;
      }

      // While the palette is open it owns the keyboard; its own field handles
      // arrows and Enter, and a chord firing underneath would be a surprise.
      if (paletteOpen) return;

      const command = commandForChord(event, platform);
      if (command === null) return;

      event.preventDefault();
      runCommand(command.id);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [runCommand, paletteOpen, reader.status]);

  /*
   * A detached bubble lives in another window, so it does not disappear with the
   * control that asked for it. Everything that ends a hover without a pointer
   * ever leaving anything — a tab closing under the cursor, the window losing
   * focus, this view going away — drops it here instead.
   */
  useEffect(() => {
    window.addEventListener("blur", hideDetachedBubble);
    return () => {
      window.removeEventListener("blur", hideDetachedBubble);
      hideDetachedBubble();
    };
  }, []);

  useEffect(() => {
    hideDetachedBubble();
  }, [snapshot.tabs.length, snapshot.splitEnabled]);

  // The address bar follows the focused tab unless the user is mid-edit.
  useEffect(() => {
    if (addressEdited) return;
    setAddress(current === null || current.url === BLANK_PAGE ? "" : current.url);
  }, [current, addressEdited]);

  /*
   * Commands from the trusted process.
   *
   * The right-click menu lives in a window of its own and cannot reach the
   * chrome, so an item like "Read this page" arrives here as a command id and
   * goes through exactly the same dispatcher the palette uses. Main activates
   * the tab first, which is why nothing about the target crosses: by the time
   * this fires, the tab in question is the current one.
   */
  useEffect(() => window.openstrawberry.shell.onCommand(runCommand), [runCommand]);

  const handleBounds = useCallback(
    (paneId: BrowserPaneId, rect: DOMRect) => {
      const viewport = viewportFromRect(rect);
      const previous = lastViewports.current.get(paneId);
      // Resize fires continuously while dragging; only real changes cross IPC.
      if (previous !== undefined && sameViewport(previous, viewport)) return;
      lastViewports.current.set(paneId, viewport);
      void bridge.setViewport(paneId, viewport);
    },
    [bridge]
  );

  const submitAddress = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (current === null || address.trim().length === 0) return;
      void bridge.navigate(current.id, address);
      setAddressEdited(false);
    },
    [bridge, current, address]
  );

  const panes = visiblePanes(snapshot);

  /*
   * Memoised so the identity only changes when the snapshot does. The rail
   * compares this list against the one it drew last, and a fresh array on every
   * render — the address field alone re-renders on each keystroke — would read
   * as every tab arriving again.
   */
  const railTabs = useMemo(
    () =>
      visiblePanes(snapshot).flatMap((paneId) => railTabsForPane(snapshot, paneId)),
    [snapshot]
  );
  const { entries: railEntries, settle: settleRailSlot } = useRailEntries(
    railTabs,
    appearance.motionEnabled && !reducedMotion
  );

  return (
    <div className="shell">
      <AmbientField />

      <nav className="tab-rail glass" aria-label="Tabs">
        {/* A scroll moves the rail out from under a placed bubble. */}
        <div className="rail-tabs" onScroll={hideDetachedBubble}>
          {/*
            The rail draws what `railTabsForPane` allows: a collapsed group
            hides its members, except the active tab, which is always shown.

            It also draws what is no longer there. A tab being closed keeps its
            slot until the exit finishes, so the lane can close behind it rather
            than the rail snapping shut around a gap.
          */}
          {railEntries.map((entry) => {
            const tab = entry.tab;
            const isLeaving = entry.phase === "leaving";
            const isActive = activeTabId(snapshot, tab.paneId) === tab.id;
            const group = groupForTab(snapshot, tab);
            // The group's name goes into the accessible label, so membership is
            // never carried by colour alone.
            const name =
              group === null
                ? tabAccessibleName(tab)
                : `${tabAccessibleName(tab)}, in group ${group.name}${
                    group.collapsed ? ", collapsed" : ""
                  }`;
            return (
              <span
                className={`bubble-host rail-slot${
                  entry.phase === "settled" ? "" : ` is-${entry.phase}`
                }`}
                key={tab.id}
                {...(isLeaving ? {} : detachedBubbleHandlers)}
                /*
                  A tab on its way out is a picture of a tab. `inert` takes it
                  out of the tab order and out of the accessibility tree in one
                  stroke, so nothing can be focused or announced on a slot that
                  is closing.
                */
                inert={isLeaving}
                /*
                  The lane owns the timing, not this file: whatever the
                  stylesheet says the animation lasts is what a slot waits.
                  Descendants animate too — the chip, the tick — so only the
                  slot's own animation counts.
                */
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget) settleRailSlot(tab.id);
                }}
              >
                <button
                  type="button"
                  data-group-colour={group?.colour}
                  className={`rail-tab${isActive ? " is-active" : ""}${tab.isLoading ? " is-loading" : ""}${
                    group === null ? "" : " is-grouped"
                  }`}
                  onClick={() => void bridge.activateTab(tab.id)}
                  aria-label={name}
                  aria-current={isActive}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/plain", tab.id);
                    setDraggingTabId(tab.id);
                  }}
                  onDragEnd={() => setDraggingTabId(null)}
                >
                  <span className="rail-mark" aria-hidden="true">
                    {tab.faviconUrl === null ? (
                      /*
                        A new tab is the command center, so its mark is the one
                        the agents surface uses everywhere else rather than a
                        globe promising a page it does not have.
                      */
                      tab.url === BLANK_PAGE ? (
                        <Bot size={15} strokeWidth={1.5} />
                      ) : (
                        <span className="rail-letter">{faviconFallbackLabel(tab)}</span>
                      )
                    ) : (
                      <img src={tab.faviconUrl} alt="" width={16} height={16} />
                    )}
                  </span>
                  {tab.isAudible && <span className="rail-audio" aria-hidden="true" />}
                </button>

                {/*
                  The close control sits above the mark and shares its centre, so
                  the icon appears to melt into an x on hover. It is a sibling
                  rather than a child because nesting a button inside a button is
                  invalid, and it keeps its own accessible name.
                */}
                <button
                  type="button"
                  className="rail-close"
                  aria-label={`Close ${name}`}
                  onClick={() => void bridge.closeTab(tab.id)}
                >
                  <svg viewBox="0 0 24 24" width="9" height="9" aria-hidden="true">
                    <path
                      d="M7 7 L17 17 M17 7 L7 17"
                      stroke="currentColor"
                      strokeWidth="3.2"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>

                <span className="bubble is-detached" role="tooltip">
                  {name}
                </span>
              </span>
            );
          })}
        </div>

        <div className="rail-foot">
          <IconButton
            label="New tab"
            detached
            onClick={() => void bridge.createTab(snapshot.activePaneId)}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
          </IconButton>
        </div>
      </nav>

      <div className="workspace">
        <header className="top-bar glass">
          <div className="nav-cluster">
            <IconButton
              label="Back"
              onClick={() => current !== null && void bridge.back(current.id)}
              disabled={current === null || !current.canGoBack}
            >
              <ArrowLeft size={16} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
            <IconButton
              label="Forward"
              onClick={() => current !== null && void bridge.forward(current.id)}
              disabled={current === null || !current.canGoForward}
            >
              <ArrowRight size={16} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
            {current?.isLoading === true ? (
              <IconButton label="Stop" onClick={() => void bridge.stop(current.id)}>
                <Square size={14} strokeWidth={1.5} aria-hidden="true" />
              </IconButton>
            ) : (
              <IconButton
                label="Reload"
                onClick={() => current !== null && void bridge.reload(current.id)}
                disabled={current === null}
              >
                <RotateCw size={15} strokeWidth={1.5} aria-hidden="true" />
              </IconButton>
            )}
          </div>

          <form className="address" onSubmit={submitAddress}>
            <input
              type="text"
              className="address-field"
              ref={addressRef}
              value={address}
              placeholder="Search or enter address"
              spellCheck={false}
              aria-label="Address"
              onChange={(event) => {
                setAddress(event.target.value);
                setAddressEdited(true);
              }}
              /*
               * Clicking the address selects the whole URL, as every browser
               * does, so typing replaces it. The click that gave focus would
               * otherwise land a caret and collapse that selection, so the
               * mouse-up following a focusing click is suppressed. A click made
               * while the field already had focus still positions the caret
               * normally.
               */
              onFocus={(event) => {
                selectAllOnMouseUp.current = true;
                event.currentTarget.select();
              }}
              onMouseUp={(event) => {
                if (!selectAllOnMouseUp.current) return;
                selectAllOnMouseUp.current = false;
                event.preventDefault();
              }}
              onBlur={() => {
                selectAllOnMouseUp.current = false;
                setAddressEdited(false);
              }}
            />
          </form>

          {/*
            With the system title bar hidden, the top bar is the only surface
            that can move the window. The clusters and the address well are all
            no-drag, so this keeps a strip that is always grabbable — it yields
            width on a narrow window but never disappears.
          */}
          <span className="drag-handle" aria-hidden="true" />

          <div className="tool-cluster">
            {/*
              The shield is the whole interface to tracker blocking: it says how
              many requests were blocked on this page, and clicking it excepts
              the site. The count is text rather than tone alone, and the label
              spells out the state for a screen reader.
            */}
            {tracking.site.length > 0 && (
              <IconButton
                label={
                  tracking.siteExcepted
                    ? `Tracking protection off for ${tracking.site}. Turn it back on`
                    : `${tracking.blockedOnPage} tracker${
                        tracking.blockedOnPage === 1 ? "" : "s"
                      } blocked on ${tracking.site}. Allow trackers on this site`
                }
                onClick={() => {
                  const tabId = current?.id;
                  if (tabId === undefined) return;
                  const call = tracking.siteExcepted
                    ? window.openstrawberry.tracking.resumeSite(tabId)
                    : window.openstrawberry.tracking.exceptSite(tabId);
                  void call.then(setTracking);
                }}
              >
                <span className={`shield${tracking.siteExcepted ? " is-off" : ""}`}>
                  <ShieldCheck size={16} strokeWidth={1.5} aria-hidden="true" />
                  {!tracking.siteExcepted && tracking.blockedOnPage > 0 && (
                    <span className="shield-count" aria-hidden="true">
                      {tracking.blockedOnPage > 99 ? "99+" : tracking.blockedOnPage}
                    </span>
                  )}
                </span>
              </IconButton>
            )}
            {/*
              Media controls appear only when the page actually has media, so
              the cluster does not carry a permanently dead control. Every
              button's action is an identifier from a closed set; none of them
              can express code.
            */}
            {media.hasMedia && (
              <>
                <IconButton
                  label={media.playing ? "Pause media" : "Play media"}
                  onClick={() => runMedia(media.playing ? "pause" : "play")}
                >
                  {media.playing ? (
                    <Pause size={16} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Play size={16} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </IconButton>
                <IconButton
                  label={media.muted ? "Unmute media" : "Mute media"}
                  onClick={() => runMedia(media.muted ? "unmute" : "mute")}
                >
                  {media.muted ? (
                    <VolumeX size={16} strokeWidth={1.5} aria-hidden="true" />
                  ) : (
                    <Volume2 size={16} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </IconButton>
                {media.canPictureInPicture && (
                  <IconButton
                    label="Picture in picture"
                    onClick={() => runMedia("picture-in-picture")}
                  >
                    <PictureInPicture2 size={16} strokeWidth={1.5} aria-hidden="true" />
                  </IconButton>
                )}
              </>
            )}

            {/*
              Reader mode is offered only for a real page. On about:blank there
              is nothing to lay out, and a control that always reports failure is
              worse than no control.
            */}
            {current !== null && current.url !== BLANK_PAGE && (
              <IconButton
                label={reader.status === "closed" ? "Reader mode" : "Close reader"}
                onClick={() => {
                  if (reader.status !== "closed") {
                    setReader(closedReaderState());
                    return;
                  }
                  void window.openstrawberry.reader
                    .open(current.id)
                    .then(setReader)
                    .catch(() =>
                      setReader({ status: "unavailable", reason: "extraction-failed" })
                    );
                }}
              >
                <BookOpen size={16} strokeWidth={1.5} aria-hidden="true" />
              </IconButton>
            )}
            <IconButton
              label={snapshot.splitEnabled ? "Close split" : "Split workspace"}
              onClick={() => void bridge.setSplitEnabled(!snapshot.splitEnabled)}
            >
              <Columns2 size={16} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={downloadsOpen ? "Close downloads" : "Downloads"}
              onClick={() => setDownloadsOpen((open) => !open)}
            >
              {/*
                The active marker is a class rather than a different glyph, so a
                running transfer is legible without the control changing shape
                under the pointer. Tone alone never carries it: the label above
                is what a screen reader announces.
              */}
              <Download
                size={16}
                strokeWidth={1.5}
                aria-hidden="true"
                className={downloads.hasActive ? "is-active" : undefined}
              />
            </IconButton>
            <IconButton
              label={agentOpen ? "Close agents" : "Agents"}
              onClick={() => setAgentOpen((open) => !open)}
            >
              <Bot size={16} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={settingsOpen ? "Close settings" : "Settings"}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <Settings2 size={16} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
          </div>

          {usesCustomWindowControls(window.openstrawberry.shell.platform) && <WindowControls />}
        </header>

        {/*
          The agent panel is a grid column, not an overlay. Adding the column
          shrinks the pane, and the Pane ResizeObserver below reports the smaller
          rect to the main process so the native view follows.
        */}
        {/*
          `is-migrating` collapses the pane slots to nothing. That is not a
          cosmetic hide: the ResizeObserver in each Pane reports the zero rect to
          the main process, so the native views shrink away and the wizard is not
          drawn behind a live page.
        */}
        <div
          /*
            Reader mode collapses the panes for the same reason migration does:
            a page is a native view the compositor draws above the DOM, so the
            reader could not be seen over it. Collapsing makes the ResizeObserver
            report a zero rect, and the main process shrinks the view away.
          */
          className={`panes${snapshot.splitEnabled ? " is-split" : ""}${
            agentOpen ? " has-agent" : ""
          }${migrationOpen || reader.status !== "closed" ? " is-migrating" : ""}`}
        >
          {panes.map((paneId) => {
            /*
              A new tab has no page to composite, so the pane gives its area to
              the command center: opening a tab lands on the agents rather than
              on an empty rectangle. Navigating anywhere hands the area straight
              back, because this reads the tab's address rather than a mode the
              chrome would then have to remember to leave.
            */
            const isNewTab = showsCommandCenter(snapshot, paneId);

            return (
              <div className="pane-slot" key={paneId}>
                {snapshot.splitEnabled && (
                  <div className="pane-head">
                    <span className="pane-label">{paneId}</span>
                    <IconButton
                      label={`Close ${paneId} pane`}
                      detached
                      onClick={() => void bridge.setSplitEnabled(false)}
                    >
                      <X size={13} strokeWidth={1.5} aria-hidden="true" />
                    </IconButton>
                  </div>
                )}
                <Pane
                  paneId={paneId}
                  isActive={snapshot.activePaneId === paneId}
                  isCollapsed={isNewTab}
                  onBounds={handleBounds}
                  onFocus={(next) => void bridge.setActivePane(next)}
                  onDropTab={(tabId, target) => void bridge.moveTab(tabId, target)}
                />

                {/*
                  The drop and focus handling is repeated here rather than left
                  to the collapsed pane underneath, which is zero pixels tall and
                  can no longer be aimed at. Dragging a tab into a pane showing a
                  new tab is exactly when someone would want to.
                */}
                {isNewTab && (
                  <div
                    className="pane-newtab"
                    onMouseDown={() => void bridge.setActivePane(paneId)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      const tabId = event.dataTransfer.getData("text/plain");
                      if (tabId.length > 0) void bridge.moveTab(tabId, paneId);
                    }}
                  >
                    <CommandCenter snapshot={agents} browser={snapshot} variant="page" />
                  </div>
                )}
              </div>
            );
          })}

          {/*
            With split off there is no second pane to aim at, so dragging a tab
            reveals an explicit edge target that creates the split on drop.
          */}
          {!snapshot.splitEnabled && draggingTabId !== null && (
            <div
              className="split-target"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const tabId = event.dataTransfer.getData("text/plain");
                setDraggingTabId(null);
                if (tabId.length > 0) void bridge.moveTab(tabId, "secondary");
              }}
            >
              <span className="split-target-label">Drop to split</span>
            </div>
          )}

          {agentOpen && (
            <AgentPanel
              snapshot={agents}
              browser={snapshot}
              onClose={() => setAgentOpen(false)}
            />
          )}

          {reader.status !== "closed" && (
            <ReaderView state={reader} onClose={() => setReader(closedReaderState())} />
          )}

          {updatesOpen && (
            <UpdatesPanel
              state={updates}
              onCheck={() => void window.openstrawberry.updates.check().then(setUpdates)}
              onDownload={() => void window.openstrawberry.updates.download().then(setUpdates)}
              onInstall={() => void window.openstrawberry.updates.install().then(setUpdates)}
              onClose={() => setUpdatesOpen(false)}
            />
          )}

          {plansOpen && (
            <PlansPanel
              plans={plans}
              onApprove={(planId) => {
                void window.openstrawberry.plans.approve(planId).then(setPlans);
              }}
              onDecide={(planId, stepId, allow) => {
                void window.openstrawberry.plans.resolveStep(planId, stepId, allow).then(setPlans);
              }}
              onCancel={(planId) => {
                void window.openstrawberry.plans.cancel(planId).then(setPlans);
              }}
              onClose={() => setPlansOpen(false)}
            />
          )}

          {workflowsOpen && (
            <WorkflowsPanel
              snapshot={workflows}
              now={Date.now()}
              onCreate={(draft) => {
                void window.openstrawberry.workflows.create(draft).then(setWorkflows);
              }}
              onSetArmed={(workflowId, version, armed) => {
                void window.openstrawberry.workflows
                  .setArmed(workflowId, version, armed)
                  .then((result) => setWorkflows(result.snapshot));
              }}
              /*
               * The tabs the run may see are the ones currently open. They are
               * intersected with the workflow's own origins in the trusted
               * process, so passing the list here grants nothing.
               */
              onStart={(workflowId) => {
                void window.openstrawberry.workflows
                  .start(
                    workflowId,
                    snapshot.tabs.map((entry) => entry.id)
                  )
                  .then(setWorkflows);
              }}
              onCancel={() => {
                void window.openstrawberry.workflows.cancel().then(setWorkflows);
              }}
              onDelete={(workflowId) => {
                void window.openstrawberry.workflows.remove(workflowId).then(setWorkflows);
              }}
              onDecide={(runId, approvalId, allow) => {
                void window.openstrawberry.workflows
                  .resolveApproval(runId, approvalId, allow)
                  .then(setWorkflows);
              }}
              onSaveArtifact={(runId, artifactId) => {
                void window.openstrawberry.workflows.saveArtifact(runId, artifactId);
              }}
              onClose={() => setWorkflowsOpen(false)}
            />
          )}

          {meetingsOpen && (
            <MeetingsPanel
              snapshot={meetings}
              companions={agents.companions}
              activeCompanionId={agents.activeCompanionId}
              config={agents.config}
              warnings={meetingWarnings}
              error={meetingError}
              actions={{
                onCreateFromText: (title, text) => {
                  meetingRequest(
                    window.openstrawberry.meetings.createFromText(title, text),
                    (result) => {
                      setMeetings(result.snapshot);
                      setMeetingWarnings(result.warnings);
                    }
                  );
                },
                onImportFile: () => {
                  meetingRequest(
                    window.openstrawberry.meetings.importFromFile(),
                    (result) => {
                      setMeetings(result.snapshot);
                      setMeetingWarnings(result.warnings);
                    }
                  );
                },
                onSelect: (meetingId) => {
                  meetingRequest(
                    window.openstrawberry.meetings.setActive(meetingId),
                    setMeetings
                  );
                },
                onDelete: (meetingId) => {
                  meetingRequest(
                    window.openstrawberry.meetings.deleteMeeting(meetingId),
                    setMeetings
                  );
                },
                // `replaceExisting` is the panel's report that the user was
                // asked, so it is passed straight through rather than being
                // re-derived from anything here.
                onProcess: (meetingId, companionId, replaceExisting) => {
                  meetingRequest(
                    window.openstrawberry.meetings.startProcessing(
                      meetingId,
                      companionId,
                      replaceExisting
                    ),
                    setMeetings
                  );
                },
                onCancelProcessing: (meetingId) => {
                  meetingRequest(
                    window.openstrawberry.meetings.cancelProcessing(meetingId),
                    setMeetings
                  );
                },
                onReviewDecision: (meetingId, decisionId, status) => {
                  meetingRequest(
                    window.openstrawberry.meetings.updateDecision(meetingId, decisionId, status),
                    setMeetings
                  );
                },
                onReviewQuestion: (meetingId, questionId, status) => {
                  meetingRequest(
                    window.openstrawberry.meetings.updateQuestion(meetingId, questionId, status),
                    setMeetings
                  );
                },
                onUpdateAction: (patch) => {
                  meetingRequest(
                    window.openstrawberry.meetings.updateActionItem(patch),
                    setMeetings
                  );
                },
                onCreateDraft: (meetingId, actionItemId, kind, companionId) => {
                  meetingRequest(
                    window.openstrawberry.meetings.createDraft(
                      meetingId,
                      actionItemId,
                      kind,
                      companionId
                    ),
                    setMeetings
                  );
                },
                onUpdateDraft: (patch) => {
                  meetingRequest(
                    window.openstrawberry.meetings.updateDraft(patch),
                    setMeetings
                  );
                },
                // The save dialog belongs to the trusted process, so nothing
                // comes back here but whether a file was written.
                onExport: (meetingId, format) => {
                  meetingRequest(
                    window.openstrawberry.meetings.exportMeeting(meetingId, format),
                    () => undefined
                  );
                },
                onClose: () => setMeetingsOpen(false)
              }}
            />
          )}

          {bookmarksOpen && (
            <BookmarksPanel
              page={bookmarks}
              query={bookmarkQuery}
              onQueryChange={setBookmarkQuery}
              // Opening goes through the ordinary tab path, so a stored address
              // passes exactly the navigation policy a typed one does.
              onOpen={(url) => {
                void bridge.createTab(snapshot.activePaneId, url).then(setSnapshot);
                setBookmarksOpen(false);
              }}
              onClose={() => setBookmarksOpen(false)}
            />
          )}

          {groupsOpen && (
            <GroupsPanel
              groups={snapshot.groups}
              // Counted here rather than stored on the group, so the number can
              // never disagree with what the rail is actually drawing.
              memberCounts={snapshot.tabs.reduce<Record<string, number>>((counts, tab) => {
                if (tab.groupId !== null) counts[tab.groupId] = (counts[tab.groupId] ?? 0) + 1;
                return counts;
              }, {})}
              onUpdate={(groupId, name, colour, collapsed) => {
                void bridge.updateGroup(groupId, name, colour, collapsed).then(setSnapshot);
              }}
              onRemove={(groupId) => void bridge.removeGroup(groupId).then(setSnapshot)}
              onClose={() => setGroupsOpen(false)}
            />
          )}

          {workspacesOpen && (
            <WorkspacesPanel
              snapshot={workspaces}
              onSave={(name) => {
                void window.openstrawberry.workspaces.save(name).then(setWorkspaces);
              }}
              onOpen={(workspaceId) => {
                void window.openstrawberry.workspaces.open(workspaceId).then((next) => {
                  setSnapshot(next);
                  setWorkspacesOpen(false);
                });
              }}
              onRemove={(workspaceId) => {
                void window.openstrawberry.workspaces.remove(workspaceId).then(setWorkspaces);
              }}
              onClose={() => setWorkspacesOpen(false)}
            />
          )}

          {paletteOpen && (
            <CommandPalette
              platform={window.openstrawberry.shell.platform}
              onRun={runCommand}
              onClose={() => setPaletteOpen(false)}
            />
          )}

          {/*
            Every handler sends an id. There is no path on this surface, which is
            what keeps `reveal` a request to show one of the user's own downloads
            rather than a way to open an arbitrary location.
          */}
          {downloadsOpen && (
            <DownloadsPanel
              snapshot={downloads}
              onPause={(id) => void window.openstrawberry.downloads.pause(id).then(setDownloads)}
              onResume={(id) => void window.openstrawberry.downloads.resume(id).then(setDownloads)}
              onCancel={(id) => void window.openstrawberry.downloads.cancel(id).then(setDownloads)}
              onReveal={(id) => void window.openstrawberry.downloads.showInFolder(id).then(setDownloads)}
              onClearFinished={() => {
                void window.openstrawberry.downloads.clearFinished().then(setDownloads);
              }}
              onClose={() => setDownloadsOpen(false)}
            />
          )}

          {settingsOpen && (
            <SettingsPanel
              settings={appearance}
              onChange={setAppearance}
              onClose={() => setSettingsOpen(false)}
              migration={migration}
              onRunMigration={() => {
                void window.openstrawberry.migration.reopen().then((next) => {
                  setMigration(next);
                  setSettingsOpen(false);
                  setMigrationOpen(true);
                });
              }}
              onDeleteStagedPasswords={() => {
                void window.openstrawberry.migration.deleteStagedPasswords().then(setMigration);
              }}
              defaultBrowser={defaultBrowser}
              onSetDefaultBrowser={() => {
                // The panel stays open on purpose: on Windows the request only
                // opens Settings, and the row is where the person comes back to.
                void window.openstrawberry.defaultBrowser
                  .request()
                  .then(setDefaultBrowser)
                  .catch(() => undefined);
              }}
            />
          )}

          {migrationOpen && migration !== null && (
            <MigrationWizard
              overview={migration}
              onOverview={setMigration}
              onClose={() => setMigrationOpen(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
