/**
 * The preload bridge is the only surface the untrusted renderer can reach. It
 * exposes a narrow, explicitly enumerated capability set and never forwards raw
 * IPC, Node APIs, filesystem access, or shell access.
 *
 * Note what is *not* here: no generic `invoke`, no channel parameter the
 * renderer controls, no `require`, no path or process handles. Each capability
 * is a named function bound to one fixed channel.
 *
 * Two constraints shape this file:
 *
 *   - It is authored as CommonJS (.cts) because packaged sandboxed Electron
 *     loads the compiled preload as .cjs.
 *   - A sandboxed preload may only require `electron`, never a local module, so
 *     the file must be self-contained. Shared contracts are therefore imported
 *     as types only, and channel names are inlined but pinned to the shared
 *     contract at compile time so the two cannot drift apart.
 */
import electron = require("electron");
import type {
  AGENT_STATE_EVENT as AgentStateEvent,
  CHROME_COMMAND_EVENT as ChromeCommandEvent,
  BROWSER_STATE_EVENT as BrowserStateEvent,
  CompanionDraft,
  DOWNLOAD_STATE_EVENT as DownloadStateEvent,
  IPC_CHANNELS,
  MEETING_STATE_EVENT as MeetingStateEvent,
  WORKFLOW_STATE_EVENT as WorkflowStateEvent,
  WorkflowSnapshot,
  PLAN_STATE_EVENT as PlanStateEvent,
  UPDATE_STATE_EVENT as UpdateStateEvent,
  TRACKING_STATE_EVENT as TrackingStateEvent,
  OpenStrawberryBridge,
  ProviderTestRequest,
  ShellInfo,
  WINDOW_STATE_EVENT as WindowStateEvent,
  WindowState
} from "../shared/bridge.js";
import type { DownloadSnapshot } from "../shared/downloads.js";
import type { TrackingSnapshot } from "../shared/tracking.js";
import type { ReaderState } from "../shared/reader.js";
import type { WorkspaceSnapshot } from "../shared/workspaces.js";
import type { MediaAction, MediaState } from "../shared/media.js";
import type { GroupColour } from "../shared/tab-groups.js";
import type { BookmarkPage } from "../shared/bookmarks.js";
import type { Plan, PlanDraftPayload } from "../shared/orchestration.js";
import type { UpdateState } from "../shared/updates.js";
import type { DefaultBrowserState } from "../shared/default-browser.js";
import type { BubbleRect } from "../shared/bubble.js";
import type { BrowserPaneId, BrowserSnapshot, BrowserViewport } from "../shared/browser.js";
import type {
  AgentConfigStatus,
  AgentSkillSummary,
  AgentSnapshot,
  ApprovalDecision,
  ModelTuning
} from "../shared/agents.js";
import type { ProviderTestResult } from "../shared/provider-request.js";
import type {
  BookmarkPreviewResponse,
  HtmlSourceKind,
  MigrationCommitPayload,
  MigrationOverview,
  MigrationResult,
  PickedBookmarkFile,
  PickedPasswordFile
} from "../shared/migration.js";
import type {
  DraftKind,
  ExportFormat,
  MeetingExportResult,
  MeetingImportResult,
  MeetingSnapshot,
  ReviewStatus,
  UpdateActionItemPayload,
  UpdateDraftPayload
} from "../shared/meetings.js";

type Channels = typeof IPC_CHANNELS;

const CHANNEL: Channels = {
  shellInfo: "shell:info",
  windowState: "window:state",
  windowMinimize: "window:minimize",
  windowToggleMaximize: "window:toggle-maximize",
  windowClose: "window:close",
  browserSnapshot: "browser:snapshot",
  browserCreateTab: "browser:create-tab",
  browserCloseTab: "browser:close-tab",
  browserActivateTab: "browser:activate-tab",
  browserMoveTab: "browser:move-tab",
  browserNavigate: "browser:navigate",
  browserBack: "browser:back",
  browserForward: "browser:forward",
  browserReload: "browser:reload",
  browserStop: "browser:stop",
  browserSetViewport: "browser:set-viewport",
  browserSetSplit: "browser:set-split",
  browserSetActivePane: "browser:set-active-pane",
  agentSnapshot: "agent:snapshot",
  agentStartRun: "agent:start-run",
  agentCancelRun: "agent:cancel-run",
  agentSelectRun: "agent:select-run",
  agentResolveApproval: "agent:resolve-approval",
  agentListSkills: "agent:list-skills",
  agentConfig: "agent:config",
  agentSetCredential: "agent:set-credential",
  agentClearCredential: "agent:clear-credential",
  agentCreateCompanion: "agent:create-companion",
  agentUpdateCompanion: "agent:update-companion",
  agentDeleteCompanion: "agent:delete-companion",
  agentSelectCompanion: "agent:select-companion",
  agentSetOrchestrator: "agent:set-orchestrator",
  agentTestProvider: "agent:test-provider",
  migrationOverview: "migration:overview",
  migrationPreviewProfile: "migration:preview-profile",
  migrationPickBookmarks: "migration:pick-bookmarks",
  migrationPickPasswords: "migration:pick-passwords",
  migrationCommit: "migration:commit",
  migrationRelease: "migration:release",
  migrationStartFresh: "migration:start-fresh",
  migrationFinish: "migration:finish",
  migrationCancel: "migration:cancel",
  migrationReopen: "migration:reopen",
  migrationDeleteStaged: "migration:delete-staged",
  downloadSnapshot: "download:snapshot",
  downloadPause: "download:pause",
  downloadResume: "download:resume",
  downloadCancel: "download:cancel",
  downloadShowInFolder: "download:show-in-folder",
  downloadClearFinished: "download:clear-finished",
  trackingSnapshot: "tracking:snapshot",
  trackingSetEnabled: "tracking:set-enabled",
  trackingExceptSite: "tracking:except-site",
  trackingResumeSite: "tracking:resume-site",
  trackingRemoveException: "tracking:remove-exception",
  readerOpen: "reader:open",
  workspaceSnapshot: "workspace:snapshot",
  workspaceSave: "workspace:save",
  workspaceOpen: "workspace:open",
  workspaceRemove: "workspace:remove",
  mediaState: "media:state",
  mediaCommand: "media:command",
  groupCreate: "group:create",
  groupUpdate: "group:update",
  groupAssign: "group:assign",
  groupRemove: "group:remove",
  bookmarkSearch: "bookmark:search",
  planSnapshot: "plan:snapshot",
  planPropose: "plan:propose",
  planApprove: "plan:approve",
  planResolveStep: "plan:resolve-step",
  planCancel: "plan:cancel",
  updateState: "update:state",
  updateCheck: "update:check",
  updateDownload: "update:download",
  updateInstall: "update:install",
  defaultBrowserState: "default-browser:state",
  defaultBrowserRequest: "default-browser:request",
  bubbleShow: "bubble:show",
  bubbleHide: "bubble:hide",
  meetingSnapshot: "meeting:snapshot",
  meetingCreate: "meeting:create",
  meetingImport: "meeting:import",
  meetingSetActive: "meeting:set-active",
  meetingDelete: "meeting:delete",
  meetingStartProcessing: "meeting:start-processing",
  meetingCancelProcessing: "meeting:cancel-processing",
  meetingUpdateDecision: "meeting:update-decision",
  meetingUpdateQuestion: "meeting:update-question",
  meetingUpdateAction: "meeting:update-action",
  meetingCreateDraft: "meeting:create-draft",
  meetingUpdateDraft: "meeting:update-draft",
  meetingExport: "meeting:export",
  workflowSnapshot: "workflow:snapshot",
  workflowCreate: "workflow:create",
  workflowRevise: "workflow:revise",
  workflowSetArmed: "workflow:set-armed",
  workflowArchive: "workflow:archive",
  workflowDelete: "workflow:delete",
  workflowStart: "workflow:start",
  workflowCancel: "workflow:cancel",
  workflowResolveApproval: "workflow:resolve-approval",
  workflowSaveArtifact: "workflow:save-artifact"
};

const STATE_EVENT: typeof BrowserStateEvent = "browser:state";
const WINDOW_EVENT: typeof WindowStateEvent = "window:state-changed";
const AGENT_EVENT: typeof AgentStateEvent = "agent:state";
const DOWNLOAD_EVENT: typeof DownloadStateEvent = "download:state";
const TRACKING_EVENT: typeof TrackingStateEvent = "tracking:state";
const PLAN_EVENT: typeof PlanStateEvent = "plan:state";
const UPDATE_EVENT: typeof UpdateStateEvent = "update:state-changed";
const MEETING_STATE: typeof MeetingStateEvent = "meeting:state";
const WORKFLOW_EVENT: typeof WorkflowStateEvent = "workflow:state";
const CHROME_COMMAND: typeof ChromeCommandEvent = "chrome:command";

async function snapshotCall(channel: string, payload?: unknown): Promise<BrowserSnapshot> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as BrowserSnapshot;
}

async function agentCall(channel: string, payload?: unknown): Promise<AgentSnapshot> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as AgentSnapshot;
}

async function configCall(channel: string, payload?: unknown): Promise<AgentConfigStatus> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as AgentConfigStatus;
}

async function migrationCall(channel: string, payload?: unknown): Promise<MigrationOverview> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as MigrationOverview;
}

async function downloadCall(channel: string, payload?: unknown): Promise<DownloadSnapshot> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as DownloadSnapshot;
}

async function trackingCall(channel: string, payload?: unknown): Promise<TrackingSnapshot> {
  return (await electron.ipcRenderer.invoke(channel, payload)) as TrackingSnapshot;
}

const api: OpenStrawberryBridge = {
  shell: {
    platform: process.platform,
    getInfo: async (): Promise<ShellInfo> =>
      (await electron.ipcRenderer.invoke(CHANNEL.shellInfo)) as ShellInfo,
    /*
     * Receive-only, and a string is all that arrives. The renderer resolves it
     * against the commands it already has, so this channel cannot ask for
     * anything a person could not have asked for from the palette.
     */
    onCommand: (listener: (commandId: string) => void): (() => void) => {
      const handler = (_event: unknown, commandId: unknown): void => {
        if (typeof commandId === "string") listener(commandId);
      };
      electron.ipcRenderer.on(CHROME_COMMAND, handler);
      return () => electron.ipcRenderer.removeListener(CHROME_COMMAND, handler);
    }
  },
  window: {
    getState: async (): Promise<WindowState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.windowState)) as WindowState,
    minimize: async (): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.windowMinimize);
    },
    toggleMaximize: async (): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.windowToggleMaximize);
    },
    close: async (): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.windowClose);
    },
    onState: (listener: (state: WindowState) => void): (() => void) => {
      const handler = (_event: unknown, state: WindowState): void => listener(state);
      electron.ipcRenderer.on(WINDOW_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(WINDOW_EVENT, handler);
    }
  },
  browser: {
    getSnapshot: async () => snapshotCall(CHANNEL.browserSnapshot),
    createTab: async (paneId: BrowserPaneId, url?: string) =>
      snapshotCall(CHANNEL.browserCreateTab, { paneId, url }),
    closeTab: async (tabId: string) => snapshotCall(CHANNEL.browserCloseTab, { tabId }),
    activateTab: async (tabId: string) => snapshotCall(CHANNEL.browserActivateTab, { tabId }),
    moveTab: async (tabId: string, paneId: BrowserPaneId) =>
      snapshotCall(CHANNEL.browserMoveTab, { tabId, paneId }),
    navigate: async (tabId: string, address: string) =>
      snapshotCall(CHANNEL.browserNavigate, { tabId, address }),
    back: async (tabId: string) => snapshotCall(CHANNEL.browserBack, { tabId }),
    forward: async (tabId: string) => snapshotCall(CHANNEL.browserForward, { tabId }),
    reload: async (tabId: string) => snapshotCall(CHANNEL.browserReload, { tabId }),
    stop: async (tabId: string) => snapshotCall(CHANNEL.browserStop, { tabId }),
    setViewport: async (paneId: BrowserPaneId, viewport: BrowserViewport) =>
      snapshotCall(CHANNEL.browserSetViewport, { paneId, viewport }),
    setSplitEnabled: async (enabled: boolean) =>
      snapshotCall(CHANNEL.browserSetSplit, { enabled }),
    setActivePane: async (paneId: BrowserPaneId) =>
      snapshotCall(CHANNEL.browserSetActivePane, { paneId }),
    createGroup: async (tabId: string, name: string) =>
      snapshotCall(CHANNEL.groupCreate, { tabId, name }),
    // The colour is a palette token, not a CSS value; the trusted process
    // refuses anything outside the shipped set.
    updateGroup: async (
      groupId: string,
      name: string,
      colour: GroupColour,
      collapsed: boolean
    ) => snapshotCall(CHANNEL.groupUpdate, { groupId, name, colour, collapsed }),
    assignTabToGroup: async (tabId: string, groupId: string | null) =>
      snapshotCall(CHANNEL.groupAssign, { tabId, groupId }),
    removeGroup: async (groupId: string) => snapshotCall(CHANNEL.groupRemove, { groupId }),
    onState: (listener: (snapshot: BrowserSnapshot) => void): (() => void) => {
      // The raw IpcRendererEvent is deliberately not passed through; the
      // renderer receives only the snapshot payload.
      const handler = (_event: unknown, snapshot: BrowserSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(STATE_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(STATE_EVENT, handler);
    }
  },
  agents: {
    getSnapshot: async () => agentCall(CHANNEL.agentSnapshot),
    startRun: async (companionId: string, task: string, tabIds: readonly string[]) =>
      agentCall(CHANNEL.agentStartRun, { companionId, task, tabIds }),
    cancelRun: async (runId: string) => agentCall(CHANNEL.agentCancelRun, { runId }),
    selectRun: async (runId: string) => agentCall(CHANNEL.agentSelectRun, { runId }),
    resolveApproval: async (approvalId: string, decision: ApprovalDecision) =>
      agentCall(CHANNEL.agentResolveApproval, { approvalId, decision }),
    listSkills: async (): Promise<readonly AgentSkillSummary[]> =>
      (await electron.ipcRenderer.invoke(
        CHANNEL.agentListSkills
      )) as readonly AgentSkillSummary[],
    getConfig: async () => configCall(CHANNEL.agentConfig),
    // One direction only. The key is handed to the trusted process and what
    // comes back is status, so no path exists for reading a stored key out.
    setCredential: async (provider: string, key: string, companionId?: string | null) =>
      configCall(CHANNEL.agentSetCredential, {
        provider,
        key,
        companionId: companionId ?? null
      }),
    clearCredential: async (provider: string, companionId?: string | null) =>
      configCall(CHANNEL.agentClearCredential, {
        provider,
        companionId: companionId ?? null
      }),
    createCompanion: async (draft: CompanionDraft) =>
      agentCall(CHANNEL.agentCreateCompanion, draft),
    updateCompanion: async (companionId: string, draft: CompanionDraft) =>
      agentCall(CHANNEL.agentUpdateCompanion, { companionId, ...draft }),
    deleteCompanion: async (companionId: string) =>
      agentCall(CHANNEL.agentDeleteCompanion, { companionId }),
    selectCompanion: async (companionId: string) =>
      agentCall(CHANNEL.agentSelectCompanion, { companionId }),
    setOrchestrator: async (
      provider: string,
      model: string,
      baseUrl?: string | null,
      command?: string | null,
      tuning?: ModelTuning
    ) =>
      configCall(CHANNEL.agentSetOrchestrator, {
        provider,
        model,
        baseUrl: baseUrl ?? null,
        command: command ?? null,
        tuning: tuning ?? null
      }),
    /*
     * Write-only in the same sense as `setCredential`: a configuration goes out
     * and a code comes back. The stored key is read on the trusted side and
     * never crosses this boundary in either direction.
     */
    testProvider: async (request: ProviderTestRequest) =>
      (await electron.ipcRenderer.invoke(
        CHANNEL.agentTestProvider,
        request
      )) as ProviderTestResult,
    onState: (listener: (snapshot: AgentSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: AgentSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(AGENT_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(AGENT_EVENT, handler);
    }
  },
  migration: {
    getOverview: async () => migrationCall(CHANNEL.migrationOverview),
    // Names a detected profile by identifier. Note what this cannot express: a
    // path. There is no method on this object that accepts one.
    previewProfile: async (sourceId: string, profileId: string): Promise<BookmarkPreviewResponse> =>
      (await electron.ipcRenderer.invoke(CHANNEL.migrationPreviewProfile, {
        sourceId,
        profileId
      })) as BookmarkPreviewResponse,
    // The dialog is opened by the trusted process. The renderer asks for one and
    // receives a handle, never the location the user chose.
    pickBookmarksFile: async (kind: HtmlSourceKind): Promise<PickedBookmarkFile> =>
      (await electron.ipcRenderer.invoke(CHANNEL.migrationPickBookmarks, {
        kind
      })) as PickedBookmarkFile,
    pickPasswordFile: async (): Promise<PickedPasswordFile> =>
      (await electron.ipcRenderer.invoke(CHANNEL.migrationPickPasswords)) as PickedPasswordFile,
    // Write-only for credentials: the request carries a handle and the reply
    // carries a count, so no path exists for reading a staged password out.
    commit: async (request: MigrationCommitPayload): Promise<MigrationResult> =>
      (await electron.ipcRenderer.invoke(CHANNEL.migrationCommit, request)) as MigrationResult,
    releaseSelection: async (handle: string): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.migrationRelease, { handle });
    },
    startFresh: async () => migrationCall(CHANNEL.migrationStartFresh),
    finish: async () => migrationCall(CHANNEL.migrationFinish),
    cancel: async () => migrationCall(CHANNEL.migrationCancel),
    reopen: async () => migrationCall(CHANNEL.migrationReopen),
    deleteStagedPasswords: async () => migrationCall(CHANNEL.migrationDeleteStaged),
    // A bounded page comes back, never the whole store.
    searchBookmarks: async (query: string): Promise<BookmarkPage> =>
      (await electron.ipcRenderer.invoke(CHANNEL.bookmarkSearch, { query })) as BookmarkPage
  },
  downloads: {
    getSnapshot: async () => downloadCall(CHANNEL.downloadSnapshot),
    pause: async (downloadId: string) => downloadCall(CHANNEL.downloadPause, { downloadId }),
    resume: async (downloadId: string) => downloadCall(CHANNEL.downloadResume, { downloadId }),
    cancel: async (downloadId: string) => downloadCall(CHANNEL.downloadCancel, { downloadId }),
    // Names a download this process already knows about. Note what it cannot
    // express: a location. There is no path parameter here to point elsewhere.
    showInFolder: async (downloadId: string) =>
      downloadCall(CHANNEL.downloadShowInFolder, { downloadId }),
    clearFinished: async () => downloadCall(CHANNEL.downloadClearFinished),
    onState: (listener: (snapshot: DownloadSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: DownloadSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(DOWNLOAD_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(DOWNLOAD_EVENT, handler);
    }
  },
  tracking: {
    getSnapshot: async () => trackingCall(CHANNEL.trackingSnapshot),
    setEnabled: async (enabled: boolean) =>
      trackingCall(CHANNEL.trackingSetEnabled, { enabled }),
    // Names a tab, not a site, so a site the user is not looking at cannot be
    // excepted from here.
    exceptSite: async (tabId: string) => trackingCall(CHANNEL.trackingExceptSite, { tabId }),
    resumeSite: async (tabId: string) => trackingCall(CHANNEL.trackingResumeSite, { tabId }),
    removeException: async (site: string) =>
      trackingCall(CHANNEL.trackingRemoveException, { site }),
    onState: (listener: (snapshot: TrackingSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: TrackingSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(TRACKING_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(TRACKING_EVENT, handler);
    }
  },
  reader: {
    // One verb, and it is a read. Closing the view is renderer-local state and
    // needs no channel.
    open: async (tabId: string): Promise<ReaderState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.readerOpen, { tabId })) as ReaderState
  },
  workspaces: {
    getSnapshot: async (): Promise<WorkspaceSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workspaceSnapshot)) as WorkspaceSnapshot,
    // A name only. What is open is read in the trusted process, so a workspace
    // records the real tabs rather than a list assembled here.
    save: async (name: string): Promise<WorkspaceSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workspaceSave, { name })) as WorkspaceSnapshot,
    open: async (workspaceId: string): Promise<BrowserSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workspaceOpen, {
        workspaceId
      })) as BrowserSnapshot,
    remove: async (workspaceId: string): Promise<WorkspaceSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workspaceRemove, {
        workspaceId
      })) as WorkspaceSnapshot
  },
  updates: {
    getState: async (): Promise<UpdateState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.updateState)) as UpdateState,
    check: async (): Promise<UpdateState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.updateCheck)) as UpdateState,
    download: async (): Promise<UpdateState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.updateDownload)) as UpdateState,
    install: async (): Promise<UpdateState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.updateInstall)) as UpdateState,
    onState: (listener: (state: UpdateState) => void): (() => void) => {
      const handler = (_event: unknown, state: UpdateState): void => listener(state);
      electron.ipcRenderer.on(UPDATE_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(UPDATE_EVENT, handler);
    }
  },
  defaultBrowser: {
    getState: async (): Promise<DefaultBrowserState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.defaultBrowserState)) as DefaultBrowserState,
    // No arguments, deliberately: the trusted process decides which protocols a
    // browser must own, so this asks for one fixed registration or nothing.
    request: async (): Promise<DefaultBrowserState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.defaultBrowserRequest)) as DefaultBrowserState
  },
  plans: {
    getPlans: async (): Promise<readonly Plan[]> =>
      (await electron.ipcRenderer.invoke(CHANNEL.planSnapshot)) as readonly Plan[],
    // Returns a draft for review. The graph refuses to offer a runnable step
    // until it is approved, so the ordering cannot be skipped from here.
    propose: async (draft: PlanDraftPayload): Promise<readonly Plan[]> =>
      (await electron.ipcRenderer.invoke(CHANNEL.planPropose, draft)) as readonly Plan[],
    approve: async (planId: string): Promise<readonly Plan[]> =>
      (await electron.ipcRenderer.invoke(CHANNEL.planApprove, { planId })) as readonly Plan[],
    resolveStep: async (
      planId: string,
      stepId: string,
      allow: boolean
    ): Promise<readonly Plan[]> =>
      (await electron.ipcRenderer.invoke(CHANNEL.planResolveStep, {
        planId,
        stepId,
        allow
      })) as readonly Plan[],
    cancel: async (planId: string): Promise<readonly Plan[]> =>
      (await electron.ipcRenderer.invoke(CHANNEL.planCancel, { planId })) as readonly Plan[],
    onState: (listener: (plans: readonly Plan[]) => void): (() => void) => {
      const handler = (_event: unknown, plans: readonly Plan[]): void => listener(plans);
      electron.ipcRenderer.on(PLAN_EVENT, handler);
      return () => electron.ipcRenderer.removeListener(PLAN_EVENT, handler);
    }
  },
  media: {
    getState: async (tabId: string): Promise<MediaState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.mediaState, { tabId })) as MediaState,
    // An action identifier, never code. The script for it lives in the trusted
    // process and is selected by this value after validation.
    run: async (tabId: string, action: MediaAction): Promise<MediaState> =>
      (await electron.ipcRenderer.invoke(CHANNEL.mediaCommand, {
        tabId,
        action
      })) as MediaState
  },
  bubbles: {
    // A place in this window's own document, never a place on the screen: the
    // trusted process resolves the rectangle against the window it owns.
    show: async (text: string, rect: BubbleRect): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.bubbleShow, { text, rect });
    },
    hide: async (): Promise<void> => {
      await electron.ipcRenderer.invoke(CHANNEL.bubbleHide);
    }
  },
  meetings: {
    getSnapshot: async (): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingSnapshot)) as MeetingSnapshot,
    createFromText: async (title: string, text: string): Promise<MeetingImportResult> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingCreate, {
        title,
        text
      })) as MeetingImportResult,
    /*
     * No argument, and none possible. The trusted process opens the picker, so
     * the renderer cannot name a file to read - and what comes back carries
     * counts and warning codes rather than the path that was opened.
     */
    importFromFile: async (): Promise<MeetingImportResult> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingImport)) as MeetingImportResult,
    setActive: async (meetingId: string): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingSetActive, {
        meetingId
      })) as MeetingSnapshot,
    deleteMeeting: async (meetingId: string): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingDelete, {
        meetingId
      })) as MeetingSnapshot,
    startProcessing: async (
      meetingId: string,
      companionId: string,
      replaceExisting: boolean
    ): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingStartProcessing, {
        meetingId,
        companionId,
        replaceExisting
      })) as MeetingSnapshot,
    cancelProcessing: async (meetingId: string): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingCancelProcessing, {
        meetingId
      })) as MeetingSnapshot,
    updateDecision: async (
      meetingId: string,
      decisionId: string,
      status: ReviewStatus
    ): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingUpdateDecision, {
        meetingId,
        decisionId,
        status
      })) as MeetingSnapshot,
    updateQuestion: async (
      meetingId: string,
      questionId: string,
      status: ReviewStatus
    ): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingUpdateQuestion, {
        meetingId,
        questionId,
        status
      })) as MeetingSnapshot,
    updateActionItem: async (patch: UpdateActionItemPayload): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingUpdateAction, patch)) as MeetingSnapshot,
    createDraft: async (
      meetingId: string,
      actionItemId: string,
      kind: DraftKind,
      companionId: string
    ): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingCreateDraft, {
        meetingId,
        actionItemId,
        kind,
        companionId
      })) as MeetingSnapshot,
    updateDraft: async (patch: UpdateDraftPayload): Promise<MeetingSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingUpdateDraft, patch)) as MeetingSnapshot,
    // A meeting id and a format from a closed set. The save dialog belongs to
    // the trusted process, so no destination is named here.
    exportMeeting: async (
      meetingId: string,
      format: ExportFormat
    ): Promise<MeetingExportResult> =>
      (await electron.ipcRenderer.invoke(CHANNEL.meetingExport, {
        meetingId,
        format
      })) as MeetingExportResult,
    onState: (listener: (snapshot: MeetingSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: MeetingSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(MEETING_STATE, handler);
      return () => {
        electron.ipcRenderer.removeListener(MEETING_STATE, handler);
      };
    }
  },
  workflows: {
    getSnapshot: async (): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowSnapshot)) as WorkflowSnapshot,
    // The draft is validated in the trusted process, which mints the id. A
    // renderer cannot name a workflow into existence.
    create: async (draft: unknown): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowCreate, draft)) as WorkflowSnapshot,
    revise: async (workflowId: string, draft: unknown): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowRevise, {
        workflowId,
        draft
      })) as WorkflowSnapshot,
    setArmed: async (
      workflowId: string,
      reviewedVersion: number,
      armed: boolean
    ): Promise<{ readonly outcome: string; readonly snapshot: WorkflowSnapshot }> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowSetArmed, {
        workflowId,
        reviewedVersion,
        enabled: armed
      })) as { readonly outcome: string; readonly snapshot: WorkflowSnapshot },
    archive: async (workflowId: string): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowArchive, {
        workflowId
      })) as WorkflowSnapshot,
    remove: async (workflowId: string): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowDelete, {
        workflowId
      })) as WorkflowSnapshot,
    // The tabs the user picked. Intersected with the workflow's own origins in
    // the trusted process, so naming one here grants nothing.
    start: async (workflowId: string, tabIds: readonly string[]): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowStart, {
        workflowId,
        tabIds
      })) as WorkflowSnapshot,
    cancel: async (): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowCancel)) as WorkflowSnapshot,
    resolveApproval: async (
      runId: string,
      approvalId: string,
      allow: boolean
    ): Promise<WorkflowSnapshot> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowResolveApproval, {
        runId,
        approvalId,
        allow
      })) as WorkflowSnapshot,
    // Names a run and an artifact, never a destination: the save dialog belongs
    // to the trusted process, and only whether it was written comes back.
    saveArtifact: async (runId: string, artifactId: string): Promise<boolean> =>
      (await electron.ipcRenderer.invoke(CHANNEL.workflowSaveArtifact, {
        runId,
        artifactId
      })) as boolean,
    onState: (listener: (snapshot: WorkflowSnapshot) => void): (() => void) => {
      const handler = (_event: unknown, snapshot: WorkflowSnapshot): void => listener(snapshot);
      electron.ipcRenderer.on(WORKFLOW_EVENT, handler);
      return () => {
        electron.ipcRenderer.removeListener(WORKFLOW_EVENT, handler);
      };
    }
  }
};

electron.contextBridge.exposeInMainWorld("openstrawberry", api);
