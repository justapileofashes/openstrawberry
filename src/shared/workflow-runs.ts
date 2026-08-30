/**
 * One execution of one frozen workflow version.
 *
 * Kept apart from `./workflows.js` because a run and a template answer different
 * questions and have different lifetimes. A template is authority a person
 * reviewed and it outlives every run of it; a run is what happened on Friday at
 * nine, and it must never be able to change the thing it ran under.
 *
 * The shapes carry three promises:
 *
 *   1. **A run names the version it froze.** `workflowVersion` is recorded at
 *      creation and never updated. Editing the workflow mid-run produces a new
 *      version that this run does not see, so "what was this allowed to do" has
 *      an answer that does not move.
 *
 *   2. **A stopped run says which kind of stopped.** Waiting for a person,
 *      waiting for a page, out of budget, refused by policy, and broken are five
 *      different situations with five different next actions, so they are five
 *      states rather than one `failed` with a message.
 *
 *   3. **Nothing here holds a page.** A step carries a short detail line and an
 *      error code. Artifacts are summarised by kind, size, and row count; their
 *      contents live in the manager for the session and reach the renderer only
 *      when a person asks to save one.
 *
 * Pure ASCII, and every transition is a pure function, so the restart rule - a
 * live run comes back paused - is checkable without a scheduler.
 */

import {
  IpcValidationError,
  requireIdentifier,
  requireOneOf,
  requirePlainObject
} from "./ipc-validation.js";
import type { ExtractionSummary } from "./extraction.js";

/** How many runs are kept per workflow before the oldest falls off. */
export const MAX_RUNS_RETAINED = 20;

/** How many steps one run may record. Matches the procedure bound. */
export const MAX_RUN_STEPS = 32;

export const MAX_RUN_DETAIL_LENGTH = 300;

export const WORKFLOW_RUN_TRIGGERS = ["manual", "schedule"] as const;
export type WorkflowRunTrigger = (typeof WORKFLOW_RUN_TRIGGERS)[number];

/**
 * What a run is doing, or why it is not.
 *
 * `awaiting-approval` and `paused` are deliberately distinct. The first is a
 * question on screen that a person can answer right now; the second is a run
 * that was interrupted - by a restart, or by the app closing - and that nobody
 * is being asked about. Collapsing them would either show a stale gate for a run
 * that no longer exists or hide a live one.
 *
 * `missed` is a run that never started, recorded so a schedule that did not fire
 * is visible rather than absent.
 */
export const WORKFLOW_RUN_STATUSES = [
  "queued",
  "running",
  "awaiting-approval",
  "paused",
  "done",
  "failed",
  "cancelled",
  "missed"
] as const;
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];

export function isTerminalRunStatus(status: WorkflowRunStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled" || status === "missed";
}

/** Whether a status describes work that was live when it was written down. */
export function isLiveRunStatus(status: WorkflowRunStatus): boolean {
  return status === "queued" || status === "running" || status === "awaiting-approval";
}

export const WORKFLOW_STEP_STATUSES = [
  "pending",
  "running",
  "done",
  "failed",
  "skipped",
  "needs-user"
] as const;
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number];

/**
 * Why a step or a run stopped.
 *
 * A closed set rather than free text, because these are the strings a panel
 * turns into a sentence and a user acts on. `target-ambiguous` in particular
 * earns its own code: it is the honest outcome when a page offers two things
 * matching one description, and the alternative - picking one - is the failure
 * this whole design exists to avoid.
 */
export const WORKFLOW_ERROR_CODES = [
  "target-not-found",
  "target-ambiguous",
  "origin-refused",
  "tab-unavailable",
  "page-unreadable",
  "approval-denied",
  "budget-spent",
  "timed-out",
  "cancelled",
  "interrupted",
  "no-columns",
  "tool-failed"
] as const;
export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

export interface WorkflowRunStep {
  /** The procedure step's id. Not minted here. */
  readonly stepId: string;
  readonly title: string;
  readonly status: WorkflowStepStatus;
  /** One short line about what happened. Never page text. */
  readonly detail: string | null;
  readonly errorCode: WorkflowErrorCode | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export const ARTIFACT_KINDS = ["csv", "json", "markdown", "text"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/**
 * What a run produced, without producing it again.
 *
 * The contents are not on this type. A renderer showing a run history has no
 * business holding every dataset the workflow ever built, and the summary is
 * what a list needs: what kind, how big, how many rows.
 */
export interface WorkflowArtifactSummary {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly label: string;
  readonly chars: number;
  readonly rowCount: number | null;
}

export interface WorkflowRun {
  readonly id: string;
  readonly workflowId: string;
  /** Frozen at creation. A later revision of the workflow does not reach here. */
  readonly workflowVersion: number;
  readonly workflowName: string;
  readonly trigger: WorkflowRunTrigger;
  readonly status: WorkflowRunStatus;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly currentStepId: string | null;
  readonly steps: readonly WorkflowRunStep[];
  readonly artifacts: readonly WorkflowArtifactSummary[];
  /** Present once a run extracted anything. Counts only. */
  readonly extraction: ExtractionSummary | null;
  readonly errorCode: WorkflowErrorCode | null;
  /** One line for the run list. Never page text. */
  readonly note: string | null;
}

/* -------------------------------------------------------------------------- */
/* Transitions                                                                 */
/* -------------------------------------------------------------------------- */

export function createRun(input: {
  readonly id: string;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly workflowName: string;
  readonly trigger: WorkflowRunTrigger;
  readonly stepTitles: readonly { readonly stepId: string; readonly title: string }[];
}): WorkflowRun {
  return {
    id: input.id,
    workflowId: input.workflowId,
    workflowVersion: input.workflowVersion,
    workflowName: input.workflowName,
    trigger: input.trigger,
    status: "queued",
    startedAt: null,
    finishedAt: null,
    currentStepId: null,
    steps: input.stepTitles.slice(0, MAX_RUN_STEPS).map((entry) => ({
      stepId: entry.stepId,
      title: entry.title,
      status: "pending" as WorkflowStepStatus,
      detail: null,
      errorCode: null,
      startedAt: null,
      finishedAt: null
    })),
    artifacts: [],
    extraction: null,
    errorCode: null,
    note: null
  };
}

export function withStep(
  run: WorkflowRun,
  stepId: string,
  change: (step: WorkflowRunStep) => WorkflowRunStep
): WorkflowRun {
  return {
    ...run,
    steps: run.steps.map((step) => (step.stepId === stepId ? change(step) : step))
  };
}

/**
 * Ends a run, and settles whatever it left behind.
 *
 * Every step still `pending` or `running` becomes `skipped`, so a finished run
 * never shows work in progress. A run that failed keeps the code that failed it;
 * one that simply finished carries none.
 */
export function finishRun(
  run: WorkflowRun,
  status: Extract<WorkflowRunStatus, "done" | "failed" | "cancelled">,
  at: number,
  errorCode: WorkflowErrorCode | null = null
): WorkflowRun {
  return {
    ...run,
    status,
    finishedAt: at,
    currentStepId: null,
    errorCode,
    steps: run.steps.map((step) =>
      step.status === "pending" || step.status === "running"
        ? { ...step, status: "skipped" as WorkflowStepStatus, finishedAt: at }
        : step
    )
  };
}

/**
 * What a live run becomes after a restart.
 *
 * The restart rule, as a function rather than as a note in a manager: anything
 * that was running or waiting for an answer comes back `paused`. It does not
 * resume, because the browser it was driving is gone and the person it was
 * asking has closed the window - and a run that crossed its own approval gate on
 * the way back up would be acting on consent nobody gave in this session.
 */
export function restoreRun(run: WorkflowRun): WorkflowRun {
  if (!isLiveRunStatus(run.status)) return run;

  return {
    ...run,
    status: "paused",
    currentStepId: null,
    errorCode: "interrupted",
    note: "Interrupted when OpenStrawberry closed. Start it again when you are ready.",
    steps: run.steps.map((step) =>
      step.status === "running" || step.status === "needs-user"
        ? { ...step, status: "failed" as WorkflowStepStatus, errorCode: "interrupted" }
        : step
    )
  };
}

/* -------------------------------------------------------------------------- */
/* The renderer's view                                                         */
/* -------------------------------------------------------------------------- */

/**
 * A question on screen, waiting for an answer.
 *
 * Carries the wording rather than the call it is about, because the renderer has
 * no business knowing which browser tool is behind a gate - only what it is
 * being asked and which run is waiting.
 */
export interface WorkflowPendingApproval {
  readonly id: string;
  readonly runId: string;
  readonly summary: string;
  readonly reason: string;
  readonly tabId: string | null;
}

export interface WorkflowStorageReport {
  readonly encryption: string;
  readonly durable: boolean;
}

/**
 * Everything the panel renders, in one push.
 *
 * Summaries rather than templates: a list does not need every workflow's
 * procedure, and shipping one would put page-derived step descriptions in the
 * renderer for workflows nobody has opened.
 */
export interface WorkflowSnapshot {
  readonly workflows: readonly import("./workflows.js").WorkflowSummary[];
  readonly runs: readonly WorkflowRun[];
  readonly activeRunId: string | null;
  readonly pendingApproval: WorkflowPendingApproval | null;
  readonly storage: WorkflowStorageReport;
  /** The nearest armed schedule, or null when nothing is armed. */
  readonly nextRunAt: number | null;
}

export function emptyWorkflowSnapshot(): WorkflowSnapshot {
  return {
    workflows: [],
    runs: [],
    activeRunId: null,
    pendingApproval: null,
    storage: { encryption: "unavailable", durable: false },
    nextRunAt: null
  };
}

/* -------------------------------------------------------------------------- */
/* Description                                                                 */
/* -------------------------------------------------------------------------- */

const ERROR_SENTENCES: Readonly<Record<WorkflowErrorCode, string>> = {
  "target-not-found": "the page did not have what this step was looking for",
  "target-ambiguous": "the page offered more than one thing matching this step",
  "origin-refused": "the tab had moved to a site this workflow is not allowed to use",
  "tab-unavailable": "the tab it needed was not open",
  "page-unreadable": "the page would not answer",
  "approval-denied": "you declined it",
  "budget-spent": "it reached the number of steps it was allowed",
  "timed-out": "it ran out of time",
  cancelled: "you stopped it",
  interrupted: "OpenStrawberry closed while it was running",
  "no-columns": "no columns were set up for it to extract",
  "tool-failed": "the browser did not complete the action"
};

/** Why a run ended, in a sentence, or null when it simply finished. */
export function describeRunOutcome(run: WorkflowRun): string | null {
  if (run.errorCode === null) return null;
  return `Stopped because ${ERROR_SENTENCES[run.errorCode]}.`;
}

/* -------------------------------------------------------------------------- */
/* Payload validation                                                          */
/* -------------------------------------------------------------------------- */

export interface RunIdPayload {
  readonly runId: string;
}

export function parseRunIdPayload(raw: unknown): RunIdPayload {
  const root = requirePlainObject(raw, "Run request");
  return { runId: requireIdentifier(root["runId"], "Run ID") };
}

export interface ArtifactRequestPayload {
  readonly runId: string;
  readonly artifactId: string;
}

export function parseArtifactRequestPayload(raw: unknown): ArtifactRequestPayload {
  const root = requirePlainObject(raw, "Artifact request");
  return {
    runId: requireIdentifier(root["runId"], "Run ID"),
    artifactId: requireIdentifier(root["artifactId"], "Artifact ID")
  };
}

export interface StartRunPayload {
  readonly workflowId: string;
  /** The tabs the user picked for this run, intersected with the policy later. */
  readonly tabIds: readonly string[];
}

/**
 * Reads a manual start request.
 *
 * The tab list is what the user selected in the panel. It is not authority: the
 * runner intersects it with the workflow's origin policy, so naming a tab here
 * cannot reach a site the workflow was not reviewed for.
 */
export function parseStartWorkflowPayload(raw: unknown): StartRunPayload {
  const root = requirePlainObject(raw, "Workflow start");
  const rawTabs = root["tabIds"];

  const tabIds = Array.isArray(rawTabs)
    ? rawTabs.slice(0, 16).map((entry) => requireIdentifier(entry, "Context tab"))
    : [];

  return { workflowId: requireIdentifier(root["workflowId"], "Workflow ID"), tabIds };
}

export interface ResolveWorkflowApprovalPayload {
  readonly runId: string;
  readonly approvalId: string;
  readonly allow: boolean;
}

/** `allow` must be a boolean: a payload that omitted it must not read as yes. */
export function parseResolveWorkflowApprovalPayload(
  raw: unknown
): ResolveWorkflowApprovalPayload {
  const root = requirePlainObject(raw, "Approval decision");
  const allow = root["allow"];
  if (typeof allow !== "boolean") {
    throw new IpcValidationError("Approval decision must be a boolean.");
  }

  return {
    runId: requireIdentifier(root["runId"], "Run ID"),
    approvalId: requireIdentifier(root["approvalId"], "Approval ID"),
    allow
  };
}

export function parseArtifactKind(raw: unknown): ArtifactKind {
  return requireOneOf(raw, ARTIFACT_KINDS, "Artifact kind");
}
