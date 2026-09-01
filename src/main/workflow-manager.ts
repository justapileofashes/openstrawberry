/**
 * The workflow feature's runtime: the store, the runner, and the clock.
 *
 * `WorkflowStore` holds what a person reviewed. `executeWorkflow` performs one
 * frozen version of it. This class is what connects them to a window: it mints
 * runs, holds approvals, keeps artifacts for the session, drives the schedule,
 * and pushes one snapshot the panel renders from.
 *
 * The rules it exists to hold:
 *
 *   1. **One run at a time.** A second run of the same workflow would race the
 *      first for the same tabs, and two runs holding gates would present two
 *      questions about the same browser. A start request while something is
 *      running is refused rather than queued, because a queue that fires an hour
 *      later is a schedule nobody asked for.
 *
 *   2. **A schedule enqueues; it never approves.** A timer firing creates a run
 *      exactly as a button does. Every gate the run then meets is a gate,
 *      whether a person is watching or not.
 *
 *   3. **Nothing resumes itself.** Runs are not persisted mid-flight, and a run
 *      that was live when the app closed comes back `paused` through
 *      `restoreRun`. The scheduler starts armed but idle: the next fire is
 *      computed from now, so a machine that was asleep for a week does not wake
 *      up owing seven runs.
 *
 *   4. **Artifacts live and die with the session.** A dataset a run produced is
 *      held in memory until the user saves it. Writing every run's output to
 *      disk automatically would turn a browsing profile into a filing cabinet
 *      nobody asked for.
 */

import {
  emptyWorkflowSnapshot,
  createRun,
  describeRunOutcome,
  finishRun,
  isTerminalRunStatus,
  MAX_RUNS_RETAINED,
  restoreRun,
  type WorkflowPendingApproval,
  type WorkflowRun,
  type WorkflowRunTrigger,
  type WorkflowSnapshot
} from "../shared/workflow-runs.js";
import {
  nextRunAfter,
  requiresApprovalFor,
  type WorkflowDraft,
  type WorkflowMemoryEntry,
  type WorkflowRecord,
  type WorkflowTemplate
} from "../shared/workflows.js";
import { SnapshotRegistry } from "./snapshot-registry.js";
import { writeFileAtomically } from "./atomic-write.js";
import {
  interactionConsentReason,
  interactionConsentSummary
} from "../shared/browser-tools.js";
import { executeWorkflow, originAllowed } from "./workflow-runner.js";
import type { BrowserToolOptions, BrowserToolPort, BrowserToolSession } from "./browser-tools.js";
import type { WorkflowArmOutcome, WorkflowStore } from "./workflow-store.js";

/** How long an unanswered approval waits before it refuses itself. */
export const WORKFLOW_APPROVAL_TIMEOUT_MS = 180_000;

/**
 * The longest a single timer is allowed to be set for.
 *
 * `setTimeout` overflows past about twenty-five days and fires immediately, so a
 * distant schedule is reached in hops. Six hours also means a machine that slept
 * through a fire re-evaluates soon after waking rather than at the original
 * delay's end.
 */
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;

/**
 * The only tool calls a waiver can ever answer for.
 *
 * An allowlist rather than a rule, because the alternative - deciding from the
 * class a call belongs to - means any future tool that lands in the navigation
 * class becomes silently unattended. Adding to this set is an edit somebody has
 * to make on purpose.
 *
 * `act` is deliberately absent. It is the name the submit gate uses, and a form
 * submission is the one page action whose consequences are somebody else's: no
 * waiver in this product may answer it.
 *
 * A `Map`, because the name being looked up is one a model wrote. An object
 * literal answers for every name on `Object.prototype` too, so `constructor`
 * would come back as a function rather than as `undefined` and the miss below
 * would not fire. A `Map` inherits nothing, so a name that is not one of the
 * three written here is a miss, which is the refusal.
 */
const WAIVABLE_TOOL_CALLS: ReadonlyMap<string, "navigation"> = new Map([
  ["open_tab", "navigation"],
  ["navigate_tab", "navigation"],
  // The runner's own step gate for a navigate step, named for the action.
  ["navigate", "navigation"]
]);

/**
 * Whether this run may take an action without stopping to ask.
 *
 * Two ways in, and both are narrow. A tool the user waived the class of, from
 * the allowlist above; or closing a tab this run itself opened, which is the run
 * tidying up after work nobody else can see - the session keeps its own tabs
 * apart from the user's grants for exactly this distinction.
 *
 * Everything else asks, including every class `requiresApprovalFor` refuses to
 * waive at all.
 */
function autoAllowed(
  workflow: WorkflowTemplate,
  toolName: string,
  tabId: string | null,
  owned: ReadonlySet<string>
): boolean {
  if (toolName === "close_tab" && tabId !== null && owned.has(tabId)) return true;

  const actionClass = WAIVABLE_TOOL_CALLS.get(toolName);
  if (actionClass === undefined) return false;

  return !requiresApprovalFor(workflow.approvalPolicy, actionClass);
}

interface PendingGate {
  readonly approval: WorkflowPendingApproval;
  readonly settle: (allowed: boolean) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The save dialog, as this manager needs it.
 *
 * Injected rather than imported so nothing here depends on Electron and the
 * whole class stays testable against a plain object. Absent in a build that
 * cannot ask, in which case saving simply is not offered.
 */
export interface WorkflowDialogPort {
  readonly saveFile: (request: {
    readonly title: string;
    readonly defaultName: string;
    readonly extension: string;
  }) => Promise<string | null>;
}

export interface WorkflowManagerOptions {
  readonly store: WorkflowStore;
  readonly browser: BrowserToolPort;
  readonly dialog?: WorkflowDialogPort;
  readonly publish: (snapshot: WorkflowSnapshot) => void;
  readonly now?: () => number;
  readonly toolOptions?: BrowserToolOptions;
  /** Injected so the scheduler is testable without waiting for real time. */
  readonly setTimer?: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export class WorkflowManager {
  private readonly store: WorkflowStore;
  private readonly browser: BrowserToolPort;
  private readonly dialog: WorkflowDialogPort | null;
  private readonly publishSnapshot: (snapshot: WorkflowSnapshot) => void;
  private readonly now: () => number;
  private readonly toolOptions: BrowserToolOptions;
  private readonly setTimer: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private runs: readonly WorkflowRun[] = [];
  private activeRunId: string | null = null;
  private controller: AbortController | null = null;
  private gate: PendingGate | null = null;

  /** Artifact bodies by run id, then artifact id. Session-lived. */
  private readonly artifacts = new Map<string, Map<string, string>>();

  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextRunAt: number | null = null;
  private nextSequence = 1;
  private nextApprovalSequence = 1;
  private destroyed = false;

  public constructor(options: WorkflowManagerOptions) {
    this.store = options.store;
    this.browser = options.browser;
    this.dialog = options.dialog ?? null;
    this.publishSnapshot = options.publish;
    this.now = options.now ?? ((): number => Date.now());
    this.toolOptions = options.toolOptions ?? {};
    this.setTimer = options.setTimer ?? ((handler, ms) => setTimeout(handler, ms));
    this.clearTimer = options.clearTimer ?? ((handle): void => clearTimeout(handle));

    this.rearm();
  }

  /* --------------------------------------------------------------------- */
  /* Snapshot                                                              */
  /* --------------------------------------------------------------------- */

  public snapshot(): WorkflowSnapshot {
    if (this.destroyed) return emptyWorkflowSnapshot();

    const storage = this.store.storageState();

    return {
      workflows: this.store.summaries(),
      runs: this.runs,
      activeRunId: this.activeRunId,
      pendingApproval: this.gate?.approval ?? null,
      storage: { encryption: storage.encryption, durable: storage.durable },
      nextRunAt: this.nextRunAt
    };
  }

  private emit(): WorkflowSnapshot {
    const snapshot = this.snapshot();
    if (!this.destroyed) this.publishSnapshot(snapshot);
    return snapshot;
  }

  /* --------------------------------------------------------------------- */
  /* Library                                                               */
  /* --------------------------------------------------------------------- */

  public create(draft: WorkflowDraft): WorkflowSnapshot {
    this.store.create(draft);
    return this.emit();
  }

  public revise(workflowId: string, draft: WorkflowDraft): WorkflowSnapshot {
    this.store.revise(workflowId, draft);
    this.rearm();
    return this.emit();
  }

  public remember(workflowId: string, entry: WorkflowMemoryEntry): WorkflowSnapshot {
    this.store.remember(workflowId, entry);
    this.rearm();
    return this.emit();
  }

  /**
   * Arms or disarms, and re-derives the timer.
   *
   * The outcome is returned rather than swallowed so the panel can say "this
   * changed while you were reading it" instead of a button doing nothing.
   */
  public setArmed(
    workflowId: string,
    reviewedVersion: number,
    armed: boolean
  ): { readonly outcome: WorkflowArmOutcome; readonly snapshot: WorkflowSnapshot } {
    const outcome = this.store.setArmed(workflowId, reviewedVersion, armed);
    this.rearm();
    return { outcome, snapshot: this.emit() };
  }

  public archive(workflowId: string): WorkflowSnapshot {
    this.store.archive(workflowId);
    this.rearm();
    return this.emit();
  }

  public remove(workflowId: string): WorkflowSnapshot {
    // A running workflow being deleted stops first. Leaving it going would mean
    // a run acting under authority the user has just thrown away.
    if (this.activeRunOf(workflowId) !== null) this.cancelActive();

    this.store.remove(workflowId);
    this.runs = this.runs.filter((run) => run.workflowId !== workflowId);
    for (const run of this.runs) this.artifacts.delete(run.id);
    this.rearm();
    return this.emit();
  }

  /* --------------------------------------------------------------------- */
  /* Runs                                                                  */
  /* --------------------------------------------------------------------- */

  /**
   * Starts a run, or says why it did not.
   *
   * The tab list the user picked is intersected with the workflow's origins
   * here, before anything runs. Naming a tab is not authority: a tab showing a
   * site the workflow was not reviewed for is simply not passed on, and a run
   * left with nothing to work in fails immediately rather than opening one.
   */
  public start(
    workflowId: string,
    tabIds: readonly string[],
    trigger: WorkflowRunTrigger = "manual"
  ): WorkflowSnapshot {
    const record = this.store.get(workflowId);
    if (record === null || this.activeRunId !== null) return this.emit();
    if (trigger === "schedule" && record.status !== "enabled") return this.emit();

    const workflow = record.workflow;
    const granted = this.grantableTabs(workflow, tabIds);

    const run = createRun({
      id: `wrun-${this.nextSequence++}`,
      workflowId: workflow.id,
      workflowVersion: workflow.version,
      workflowName: workflow.name,
      trigger,
      stepTitles: workflow.procedure.map((step) => ({ stepId: step.id, title: step.title }))
    });

    this.runs = [...this.runs, run].slice(-MAX_RUNS_RETAINED);
    this.activeRunId = run.id;
    this.store.markRun(workflowId, this.now());

    void this.drive(workflow, run, granted);
    return this.emit();
  }

  /**
   * The tabs a run may actually see.
   *
   * A `navigate` step can bring a tab to an allowed origin, so a workflow that
   * starts with one is given the tabs the user picked even when none is yet on
   * an allowed site - the first step will move it, and the origin check before
   * every subsequent step is what keeps that honest. A workflow with no navigate
   * step gets only tabs that are already somewhere it may be.
   */
  private grantableTabs(
    workflow: WorkflowTemplate,
    tabIds: readonly string[]
  ): readonly string[] {
    /*
     * A workflow that opens its own tab is given none of the user's, even when
     * the panel offered them. Handing it one would mean the first navigate step
     * steering a tab somebody was reading, and "you passed it in" is no defence
     * when what the panel passes is everything that happens to be open.
     */
    if (this.opensItsOwnTab(workflow)) return [];

    const open = this.browser.snapshot().tabs;

    const usable = tabIds.filter((tabId) => {
      const tab = open.find((entry) => entry.id === tabId) ?? null;
      if (tab === null) return false;
      return originAllowed(tab.url, workflow.contextPolicy.allowedOrigins);
    });

    return usable.slice(0, Math.max(1, workflow.contextPolicy.maxTabs));
  }

  /** Whether this workflow brings its own tab rather than borrowing one. */
  private opensItsOwnTab(workflow: WorkflowTemplate): boolean {
    return (
      workflow.contextPolicy.allowOpenedTabs &&
      workflow.procedure.some((step) => step.action === "navigate")
    );
  }

  public cancelActive(): WorkflowSnapshot {
    this.controller?.abort();
    this.settleGate(false);
    return this.emit();
  }

  public resolveApproval(runId: string, approvalId: string, allow: boolean): WorkflowSnapshot {
    const pending = this.gate;
    // Both ids are checked, so a decision that arrives after the question it was
    // asked about has gone cannot answer the next one.
    if (pending === null || pending.approval.id !== approvalId || pending.approval.runId !== runId) {
      return this.emit();
    }

    this.settleGate(allow);
    return this.emit();
  }

  public artifactBody(runId: string, artifactId: string): string | null {
    return this.artifacts.get(runId)?.get(artifactId) ?? null;
  }

  /**
   * Writes one artifact where the user chooses, and says only whether it worked.
   *
   * The destination is picked through a dialog this process owns, so no path
   * ever crosses the boundary in either direction: the renderer names a run and
   * an artifact, and gets back a boolean. A build with no dialog port simply
   * cannot save, which is the honest state for one where nothing can ask.
   */
  public async saveArtifact(runId: string, artifactId: string): Promise<boolean> {
    const body = this.artifactBody(runId, artifactId);
    if (body === null || this.dialog === null) return false;

    const run = this.runOf(runId);
    const artifact = run?.artifacts.find((entry) => entry.id === artifactId) ?? null;
    if (artifact === null) return false;

    const destination = await this.dialog.saveFile({
      title: "Save workflow results",
      defaultName: artifact.label,
      extension: artifact.kind === "markdown" ? "md" : artifact.kind
    });
    if (destination === null) return false;

    try {
      writeFileAtomically(destination, body);
      return true;
    } catch {
      // A failed write costs the export, not the run. The panel says it did not
      // save rather than surfacing a path the renderer must never see.
      return false;
    }
  }

  /** Everything this session holds, dropped. Called on shutdown. */
  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;

    this.controller?.abort();
    this.settleGate(false);
    this.artifacts.clear();
  }

  /* --------------------------------------------------------------------- */
  /* Driving                                                               */
  /* --------------------------------------------------------------------- */

  private async drive(
    workflow: WorkflowTemplate,
    run: WorkflowRun,
    tabIds: readonly string[]
  ): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;

    const session = this.buildSession(run.id, workflow, tabIds);

    try {
      const execution = await executeWorkflow(workflow, run, tabIds, {
        port: this.browser,
        session,
        signal: controller.signal,
        now: this.now,
        publish: (next) => this.replaceRun(next),
        toolOptions: this.toolOptions
      });

      if (execution.artifacts.size > 0) {
        this.artifacts.set(run.id, new Map(execution.artifacts));
      }
    } catch {
      // The runner is documented never to throw. Treating a broken one as a
      // failed run keeps the panel from showing work that never ends.
      const current = this.runOf(run.id) ?? run;
      this.replaceRun(finishRun(current, "failed", this.now(), "tool-failed"));
    } finally {
      this.controller = null;
      this.activeRunId = null;
      this.settleGate(false);

      const finished = this.runOf(run.id);
      if (finished !== null && finished.note === null) {
        this.replaceRun({ ...finished, note: describeRunOutcome(finished) });
      }

      this.rearm();
      this.emit();
    }
  }

  /**
   * The authority one run holds over the browser, for exactly as long as it runs.
   *
   * The same object an interactive agent's run is given, built the same way, so
   * the executor cannot tell the difference and every refusal it makes applies
   * identically. The grant set lives in this closure: it belongs to this run, and
   * nothing outside can widen it.
   */
  private buildSession(
    runId: string,
    workflow: WorkflowTemplate,
    tabIds: readonly string[]
  ): BrowserToolSession {
    const workflowName = workflow.name;
    const grants = new Set(tabIds);
    const owned = new Set<string>();
    const snapshots = new SnapshotRegistry();

    let interaction: Promise<boolean> | null = null;

    return {
      agentName: workflowName,
      granted: (tabId) => grants.has(tabId),
      grant: (tabId) => {
        grants.add(tabId);
        owned.add(tabId);
      },
      ownTabs: () => owned,
      snapshots,
      approve: (toolName, summary, reason, tabId) => {
        if (autoAllowed(workflow, toolName, tabId, owned)) return Promise.resolve(true);
        return this.requestApproval(runId, toolName, summary, reason, tabId);
      },
      mayInteract: () => {
        // Waived once for the workflow rather than once per run: the user made
        // this decision when they armed it, and asking again every Friday is the
        // gate they deliberately removed.
        if (!requiresApprovalFor(workflow.approvalPolicy, "page-interaction")) {
          return Promise.resolve(true);
        }

        interaction ??= this.requestApproval(
          runId,
          "interact",
          interactionConsentSummary(workflowName, grants.size),
          interactionConsentReason(),
          null
        );
        return interaction;
      }
    };
  }

  /**
   * Stops for the user, and resolves with what they said.
   *
   * An unanswered gate refuses itself, matching `AgentManager`: a run parked for
   * ever on a question nobody is looking at holds a browser session open and
   * shows a decision that no longer decides anything.
   */
  private requestApproval(
    runId: string,
    toolName: string,
    summary: string,
    reason: string,
    tabId: string | null
  ): Promise<boolean> {
    // One question at a time. A second would replace the first on screen, and
    // the run behind it would wait on an answer it can never be given.
    if (this.gate !== null || this.destroyed) return Promise.resolve(false);

    const approval: WorkflowPendingApproval = {
      id: `wapproval-${this.nextApprovalSequence++}-${toolName}`,
      runId,
      summary,
      reason,
      tabId
    };

    return new Promise<boolean>((resolve) => {
      const timer = this.setTimer(() => this.settleGate(false), WORKFLOW_APPROVAL_TIMEOUT_MS);
      this.gate = { approval, settle: resolve, timer };

      const current = this.runOf(runId);
      if (current !== null) this.replaceRun({ ...current, status: "awaiting-approval" });
      this.emit();
    });
  }

  private settleGate(allowed: boolean): void {
    const pending = this.gate;
    if (pending === null) return;

    this.gate = null;
    this.clearTimer(pending.timer);
    pending.settle(allowed);

    const current = this.runOf(pending.approval.runId);
    if (current !== null && current.status === "awaiting-approval") {
      this.replaceRun({ ...current, status: "running" });
    }
  }

  /* --------------------------------------------------------------------- */
  /* Scheduling                                                            */
  /* --------------------------------------------------------------------- */

  /**
   * Recomputes the single timer for whichever armed workflow is due first.
   *
   * One timer rather than one per workflow, re-derived after every change, so
   * there is never a stale timer for a workflow that has since been edited,
   * paused, or deleted. The search starts from now rather than from the last
   * run, which is what makes a machine that was asleep wake up owing nothing.
   */
  private rearm(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.destroyed) return;

    const now = this.now();
    let soonest: { readonly at: number; readonly workflowId: string } | null = null;

    for (const record of this.store.enabled()) {
      const schedule = record.workflow.schedule;
      if (schedule === null) continue;

      const at = nextRunAfter(schedule, Math.max(now, record.lastRunAt ?? 0));
      if (at === null) continue;
      if (soonest === null || at < soonest.at) soonest = { at, workflowId: record.workflow.id };
    }

    this.nextRunAt = soonest?.at ?? null;
    if (soonest === null) return;

    const delay = Math.max(0, Math.min(soonest.at - now, MAX_TIMER_MS));
    const due = soonest;

    this.timer = this.setTimer(() => {
      this.timer = null;
      // A hop rather than the fire itself: a long delay is reached in stages, so
      // this re-arms until the moment actually arrives.
      if (this.now() < due.at) {
        this.rearm();
        return;
      }
      this.fire(due.workflowId);
    }, delay);
  }

  /**
   * Starts a scheduled run, or records that it could not.
   *
   * A workflow whose moment arrived while something else was running is recorded
   * as `missed` rather than queued. Queueing it would run it at a time the user
   * did not choose, which for a workflow that acts is a different decision from
   * the one they made.
   */
  private fire(workflowId: string): void {
    const record = this.store.get(workflowId);
    if (record === null || record.status !== "enabled") {
      this.rearm();
      this.emit();
      return;
    }

    if (this.activeRunId !== null) {
      this.recordMissed(record);
      this.rearm();
      this.emit();
      return;
    }

    this.start(workflowId, this.autoTabsFor(record.workflow), "schedule");
  }

  /**
   * The tabs a scheduled run starts with, chosen without a person present.
   *
   * Only tabs already on an allowed origin, and only when the workflow does not
   * navigate for itself. A schedule cannot reach for a tab the workflow was not
   * reviewed for, and it never opens one uninvited: a workflow that needs its
   * own page says so with a navigate step, which meets the browser's own gate.
   */
  private autoTabsFor(workflow: WorkflowTemplate): readonly string[] {
    // One that brings its own needs nothing here, and must not be handed a tab
    // the user left open on the same site.
    if (this.opensItsOwnTab(workflow)) return [];

    return this.browser
      .snapshot()
      .tabs.filter((tab) => originAllowed(tab.url, workflow.contextPolicy.allowedOrigins))
      .slice(0, Math.max(1, workflow.contextPolicy.maxTabs))
      .map((tab) => tab.id);
  }

  private recordMissed(record: WorkflowRecord): void {
    const run = createRun({
      id: `wrun-${this.nextSequence++}`,
      workflowId: record.workflow.id,
      workflowVersion: record.workflow.version,
      workflowName: record.workflow.name,
      trigger: "schedule",
      stepTitles: []
    });

    const missed: WorkflowRun = {
      ...run,
      status: "missed",
      finishedAt: this.now(),
      note: "Skipped: another workflow was running at the time."
    };

    this.runs = [...this.runs, missed].slice(-MAX_RUNS_RETAINED);
  }

  /* --------------------------------------------------------------------- */
  /* Internals                                                             */
  /* --------------------------------------------------------------------- */

  private runOf(runId: string): WorkflowRun | null {
    return this.runs.find((run) => run.id === runId) ?? null;
  }

  private activeRunOf(workflowId: string): WorkflowRun | null {
    if (this.activeRunId === null) return null;
    const run = this.runOf(this.activeRunId);
    return run !== null && run.workflowId === workflowId ? run : null;
  }

  private replaceRun(next: WorkflowRun): void {
    this.runs = this.runs.map((run) => (run.id === next.id ? next : run));
    if (isTerminalRunStatus(next.status) && this.activeRunId === next.id) {
      this.activeRunId = null;
    }
    this.emit();
  }

  /**
   * Brings a persisted run list back as something that is not running.
   *
   * Exposed for the caller that restores state at startup. Nothing here reads a
   * file: runs are session-lived in this build, and this exists so that when
   * they are persisted the restart rule is already the one being applied.
   */
  public restore(runs: readonly WorkflowRun[]): WorkflowSnapshot {
    this.runs = runs.slice(-MAX_RUNS_RETAINED).map(restoreRun);
    this.activeRunId = null;
    this.rearm();
    return this.emit();
  }
}
