/**
 * What the workflows panel shows, decided without React.
 *
 * The panel renders; this file decides. Turning a snapshot into wording and a
 * form into a draft are both pure, so the parts most likely to mislead someone -
 * whether a workflow can act, when it will next run, what a run actually
 * achieved - are checkable in a unit test rather than by looking at a screen.
 */

import type { WorkflowRun, WorkflowRunStep } from "../shared/workflow-runs.js";
import { describeRunOutcome } from "../shared/workflow-runs.js";
import {
  createWorkflow,
  describeAuthority,
  type WorkflowDraft,
  type WorkflowSummary
} from "../shared/workflows.js";

/** What a workflow's state means, in the panel's words. */
export function describeStatus(summary: WorkflowSummary): string {
  if (summary.status === "enabled") {
    return summary.scheduleKind === null ? "Armed, runs when you start it" : "Armed and scheduled";
  }
  if (summary.status === "paused") return "Paused";
  if (summary.status === "archived") return "Archived";
  return "Draft, not armed yet";
}

/**
 * The one-line reach summary for a library row.
 *
 * Leads with whether it can act. Reading four sites and changing four sites are
 * very different permissions, and a row that lists the sites without saying
 * which invites the reader to assume the safer one.
 */
export function describeReach(summary: WorkflowSummary): string {
  const sites = `${summary.originCount} ${summary.originCount === 1 ? "site" : "sites"}`;
  const verb = summary.canAct ? "Reads and changes" : "Reads";
  const provider = summary.sendsPageTextToProvider ? ", sends page text to your provider" : "";
  return `${verb} ${sites}${provider}`;
}

/** When the next scheduled run is, or null when nothing is armed. */
export function describeNextRun(nextRunAt: number | null, now: number): string | null {
  if (nextRunAt === null) return null;

  const minutes = Math.round((nextRunAt - now) / 60_000);
  if (minutes <= 0) return "Next run: due now";
  if (minutes < 60) return `Next run: in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;

  const hours = Math.round(minutes / 60);
  if (hours < 48) return `Next run: in ${hours} ${hours === 1 ? "hour" : "hours"}`;

  const days = Math.round(hours / 24);
  return `Next run: in ${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * What a run achieved, as one line.
 *
 * A finished run that extracted nothing says so rather than showing a bare
 * "Done", and a stopped one leads with why. The counts come from the run's own
 * summary, so a partial result stays partial here too.
 */
export function describeRun(run: WorkflowRun): string {
  if (run.status === "missed") return run.note ?? "Skipped.";
  if (run.status === "paused") return run.note ?? "Interrupted.";

  const outcome = describeRunOutcome(run);
  if (outcome !== null) return outcome;

  if (run.extraction !== null) {
    const { total, accepted, missingRequired, duplicates } = run.extraction;
    const parts = [`${total} ${total === 1 ? "row" : "rows"}`, `${accepted} valid`];
    if (missingRequired > 0) parts.push(`${missingRequired} incomplete`);
    if (duplicates > 0) parts.push(`${duplicates} duplicate`);
    return parts.join(", ");
  }

  return run.note ?? "Finished.";
}

/** Wording for a step's state, matching the vocabulary the plans panel uses. */
export function describeStep(step: WorkflowRunStep): string {
  if (step.status === "done") return step.detail ?? "Done";
  if (step.status === "failed") return step.detail ?? "Failed";
  if (step.status === "skipped") return "Not reached";
  if (step.status === "needs-user") return "Waiting for you";
  if (step.status === "running") return "Running";
  return "Waiting its turn";
}

/** Whether a run is still going, and so can be cancelled. */
export function isRunLive(run: WorkflowRun): boolean {
  return run.status === "running" || run.status === "awaiting-approval" || run.status === "queued";
}

/* -------------------------------------------------------------------------- */
/* The creation form                                                           */
/* -------------------------------------------------------------------------- */

export const WORKFLOW_SHAPES = ["read", "extract"] as const;
export type WorkflowShape = (typeof WORKFLOW_SHAPES)[number];

export interface WorkflowForm {
  readonly name: string;
  readonly shape: WorkflowShape;
  /** The address the run starts from. Its origin becomes the whole grant. */
  readonly address: string;
  /** Comma-separated column names, for the extract shape. */
  readonly columns: string;
  readonly weekly: boolean;
  readonly weekday: number;
  readonly minuteOfDay: number;
  /**
   * Whether the workflow may open its page without asking each time.
   *
   * The one waiver this form offers, and it is off by default. It covers exactly
   * the navigation class: opening the page the user already named. It does not
   * and cannot cover submitting a form, sending anything, or changing an
   * account - `requiresApprovalFor` refuses to waive those at all, so there is
   * nothing this checkbox could do about them.
   */
  readonly unattended: boolean;
}

export function emptyWorkflowForm(): WorkflowForm {
  return {
    name: "",
    shape: "extract",
    address: "",
    columns: "",
    weekly: false,
    weekday: 1,
    minuteOfDay: 540,
    unattended: false
  };
}

/** Turns a typed column list into ids and labels, dropping the blanks. */
export function parseColumns(
  raw: string
): readonly { readonly id: string; readonly label: string }[] {
  const seen = new Set<string>();
  const columns: { id: string; label: string }[] = [];

  for (const piece of raw.split(",")) {
    const label = piece.replace(/\s+/gu, " ").trim();
    if (label.length === 0) continue;

    // The id is derived from the label so a person editing a column name is not
    // also silently rewiring which cell it maps to.
    const id = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
    if (id.length === 0 || seen.has(id)) continue;

    seen.add(id);
    columns.push({ id, label });
  }

  return columns;
}

export class WorkflowFormError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowFormError";
  }
}

/**
 * Builds a draft from what the user typed, or says what is missing.
 *
 * Every workflow this form produces navigates first, so the address the user
 * gave is both the grant and the starting point - which is what makes a
 * scheduled run able to reach its own page without the panel having to explain
 * tab grants. The origin is derived from the address rather than typed
 * separately, so the two cannot disagree.
 */
export function buildWorkflowDraft(form: WorkflowForm): WorkflowDraft {
  const name = form.name.replace(/\s+/gu, " ").trim();
  if (name.length === 0) throw new WorkflowFormError("Give the workflow a name.");

  let origin: string;
  try {
    const url = new URL(form.address.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new WorkflowFormError("The address must start with http:// or https://.");
    }
    origin = url.origin;
  } catch (error) {
    if (error instanceof WorkflowFormError) throw error;
    throw new WorkflowFormError("That does not look like a web address.");
  }

  const columns = parseColumns(form.columns);
  if (form.shape === "extract" && columns.length === 0) {
    throw new WorkflowFormError("Name at least one column to collect.");
  }

  const procedure = [
    {
      id: "step-1",
      title: "Open the page",
      action: "navigate" as const,
      url: form.address.trim()
    },
    { id: "step-2", title: "Wait for the page", action: "wait" as const },
    ...(form.shape === "read"
      ? [{ id: "step-3", title: "Read the page", action: "read" as const }]
      : [
          { id: "step-3", title: "Collect the rows", action: "extract" as const },
          { id: "step-4", title: "Write the results", action: "artifact" as const }
        ])
  ];

  return {
    name,
    description: form.shape === "read" ? "Reads a page." : "Collects rows from a page.",
    procedure,
    contextPolicy: {
      allowedOrigins: [origin],
      /*
       * Its own tab, always. A workflow that borrowed one would steer whatever
       * the user was reading, and a scheduled run doing that at nine on a Friday
       * is the worst version of this feature.
       */
      allowOpenedTabs: true,
      maxTabs: 1,
      maxRunMinutes: 10,
      allowScreenshots: false,
      allowPageTextToProvider: false
    },
    /*
     * At most the navigation class, and only when the user asked for it. Every
     * other class stays gated, and the two that leave the browsing session
     * cannot be waived here or anywhere.
     */
    approvalPolicy: {
      waived: form.unattended ? ["navigation"] : [],
      allowRepeatedApprovalForSameStep: false
    },
    outputPolicy:
      form.shape === "read"
        ? { kind: "none", maxArtifacts: 0, maxArtifactChars: 0 }
        : { kind: "file", maxArtifacts: 3, maxArtifactChars: 200_000 },
    outputSchema:
      form.shape === "read"
        ? null
        : {
            columns: columns.map((column) => ({
              id: column.id,
              label: column.label,
              type: "text" as const,
              required: false
            })),
            rowLimit: 200,
            requireSourceUrl: true
          },
    schedule: form.weekly
      ? {
          kind: "weekly" as const,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          weekdays: [form.weekday],
          minuteOfDay: form.minuteOfDay,
          missedRunPolicy: "skip" as const
        }
      : null
  };
}

/**
 * The authority this form would produce, in the words the enable dialog uses.
 *
 * Built by actually constructing the workflow and asking it, rather than by
 * describing the form. That is the whole point: the sentence a person reads
 * before arming something has to come from the thing being armed, or it is a
 * summary that can drift from what it summarises. An incomplete form has no
 * authority to describe yet, so it returns null.
 */
export function previewAuthority(form: WorkflowForm): string | null {
  try {
    return describeAuthority(createWorkflow({ id: "preview", draft: buildWorkflowDraft(form) }));
  } catch {
    return null;
  }
}

/** What a refused arming request means, in the panel's words. */
export function describeArmOutcome(outcome: string): string | null {
  if (outcome === "stale-version") {
    return "This workflow changed while you were reading it. Look again before arming it.";
  }
  if (outcome === "archived") return "Restore this workflow before arming it.";
  if (outcome === "unknown-workflow") return "That workflow is no longer here.";
  return null;
}
