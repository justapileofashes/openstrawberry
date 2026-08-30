/**
 * Workflow companions: a browser job a user taught once, reviewed, and armed.
 *
 * A workflow is the most dangerous thing this application stores, because it is
 * the only record that is meant to be acted on when nobody is watching. A plan
 * in `./orchestration.js` is authority a user granted for the next few minutes
 * while looking at the screen. A workflow is authority a user granted on Tuesday
 * for a run that happens on Friday. Everything below exists to keep that second
 * grant honest, and the shapes carry the rules so an executor cannot lose them:
 *
 *   1. **A template is the authority, and it is versioned.** What the user
 *      reviewed is the whole of what may run. Changing any of it produces a new
 *      version rather than editing the one in place, so "the workflow I
 *      approved" always names something specific. `reviseWorkflow` is the only
 *      way to change one and it always increments.
 *
 *   2. **Arming is not authority, so it lives outside the template.** Whether a
 *      workflow is enabled, when it last ran, when it was created: none of that
 *      is something a user reviews for safety, and folding it into the versioned
 *      record would mean a run bumping the version it was supposed to freeze.
 *      `WorkflowRecord` holds the bookkeeping; `WorkflowTemplate` holds the
 *      grant.
 *
 *   3. **Origins are the durable grant, not tab ids.** A tab id is a handle into
 *      one live window. It survives a session restore and is never reused, so a
 *      stale one is inert rather than dangerous - but a schedule that fires on
 *      Friday has no business naming a tab that was open on Tuesday, and a
 *      policy expressed that way would resolve to nothing and read as a bug. A
 *      workflow names origins. A run binds to tabs when it starts, from the
 *      origins it was granted.
 *
 *   4. **Approval is waived one narrow class at a time, and some cannot be.**
 *      The durable field lists what the user deliberately gave up, so a missing,
 *      truncated, or hand-edited policy reads as "gate everything" rather than
 *      as permission. There is no `allowEverything`, and
 *      `NON_WAIVABLE_APPROVAL_CLASSES` cannot be waived at all.
 *
 *   5. **There is nowhere to put a secret.** No field here holds a password, a
 *      cookie, a token, or a provider key, and `WorkflowVariable` has no secret
 *      kind on purpose. A workflow that needs a credential is one this model
 *      declines to express, because the field would be used.
 *
 * Pure ASCII, and pure functions: a template is transformed rather than mutated,
 * so every transition is checkable without a browser, a clock, or a scheduler.
 */

import {
  IpcValidationError,
  requireArray,
  requireBoolean,
  requireIdentifier,
  requireInteger,
  requireOneOf,
  requirePlainObject,
  requireString
} from "./ipc-validation.js";
import {
  createExtractionSchema,
  parseExtractionSchemaPayload,
  type ExtractionSchema,
  type ExtractionSchemaDraft
} from "./extraction.js";

/* -------------------------------------------------------------------------- */
/* Bounds                                                                      */
/* -------------------------------------------------------------------------- */

/** How many workflows one user may keep. Well past what anyone maintains. */
export const MAX_WORKFLOWS = 50;

/**
 * How many steps one procedure may hold.
 *
 * Bounded by reviewability rather than by anything technical. A procedure the
 * user cannot read through in one sitting is one they will arm without reading,
 * and an unread grant is the failure this whole module is built to avoid.
 */
export const MAX_WORKFLOW_STEPS = 32;

/** How many origins one workflow may reach. */
export const MAX_WORKFLOW_ORIGINS = 16;

/** How many tabs a single run may hold open at once. */
export const MAX_WORKFLOW_TABS = 8;

export const MAX_WORKFLOW_VARIABLES = 16;
export const MAX_WORKFLOW_MEMORY = 32;

export const MAX_WORKFLOW_NAME_LENGTH = 80;
export const MAX_WORKFLOW_DESCRIPTION_LENGTH = 400;
export const MAX_WORKFLOW_STEP_TITLE_LENGTH = 200;
export const MAX_TARGET_DESCRIPTION_LENGTH = 300;
export const MAX_TARGET_HINT_LENGTH = 300;
export const MAX_INPUT_TEMPLATE_LENGTH = 600;
export const MAX_EXPECTED_CHANGE_LENGTH = 300;
export const MAX_MEMORY_STATEMENT_LENGTH = 400;
export const MAX_VARIABLE_LABEL_LENGTH = 80;
export const MAX_VARIABLE_DEFAULT_LENGTH = 200;

/** Later than any real save, and early enough to bound the field. */
export const MAX_TIMESTAMP = 4_102_444_800_000;

/** The ceiling on a version number a stored file may claim. */
export const MAX_WORKFLOW_VERSION = 10_000;

/** A single step's patience with a page, in milliseconds. */
export const MIN_STEP_TIMEOUT_MS = 1_000;
export const MAX_STEP_TIMEOUT_MS = 120_000;
export const DEFAULT_STEP_TIMEOUT_MS = 20_000;

/** How long one run may take before it is stopped, in minutes. */
export const MAX_RUN_MINUTES = 120;
export const DEFAULT_RUN_MINUTES = 15;

/**
 * The floor on a recurring interval, in minutes.
 *
 * Not a performance guard. A workflow asking to run every minute is not
 * automation, it is monitoring, and answering it by starting a full agent run
 * sixty times an hour spends a provider budget and a user's page-read consent on
 * polling. Monitoring wants a service that watches for a change and reports it;
 * until one exists the honest answer is to refuse the schedule rather than to
 * offer an expensive imitation of it.
 */
export const MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

/** Bounds on what one run may spend before it must stop and say so. */
export const MAX_WORKFLOW_BUDGET_STEPS = 200;
export const MAX_WORKFLOW_BUDGET_MODEL_CALLS = 40;
export const MAX_WORKFLOW_BUDGET_ITERATIONS = 50;

export const MAX_WORKFLOW_ARTIFACTS = 20;
export const MAX_ARTIFACT_CHARS = 200_000;

/** Minutes in a day, which bounds a weekly schedule's time of day. */
const MINUTES_PER_DAY = 24 * 60;

/* -------------------------------------------------------------------------- */
/* Enumerations                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Where a workflow is in its life.
 *
 * `draft` is not a lesser kind of enabled; it is the state every workflow is in
 * until a person has read the authority it asks for, and the state every
 * revision returns to.
 */
export const WORKFLOW_STATUSES = ["draft", "enabled", "paused", "archived"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

/**
 * What one step does.
 *
 * Split into reading and acting because the difference is the whole of what a
 * user is deciding about when they arm a workflow. `MUTATING_WORKFLOW_ACTIONS`
 * is what turns that into a sentence the enable dialog can say.
 */
export const WORKFLOW_ACTIONS = [
  "read",
  "extract",
  "wait",
  "scroll",
  "navigate",
  "click",
  "type",
  "fill",
  "select",
  "transform",
  "artifact"
] as const;
export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number];

/** The actions that change a page rather than observe one. */
export const MUTATING_WORKFLOW_ACTIONS: readonly WorkflowAction[] = [
  "click",
  "type",
  "fill",
  "select"
];

export function mutatesPage(action: WorkflowAction): boolean {
  return MUTATING_WORKFLOW_ACTIONS.includes(action);
}

/**
 * What a step may do when it does not work the first time.
 *
 * `safe-read` retries only because re-reading a page changes nothing. `bounded`
 * is a small fixed number of attempts for a step the user accepted as
 * repeatable. There is deliberately no unbounded option: a step that submits
 * something and retries on an ambiguous failure is how one order becomes three.
 */
export const WORKFLOW_RETRY_POLICIES = ["none", "safe-read", "bounded"] as const;
export type WorkflowRetryPolicy = (typeof WORKFLOW_RETRY_POLICIES)[number];

/** What a declared input may hold. There is no secret kind, by construction. */
export const WORKFLOW_VARIABLE_KINDS = ["text", "number", "date"] as const;
export type WorkflowVariableKind = (typeof WORKFLOW_VARIABLE_KINDS)[number];

/**
 * The classes of consequence a workflow can ask to be trusted with.
 *
 * Enumerated narrowly so waiving one says something specific. There is no class
 * for entering a password or choosing a file, because those are refused outright
 * in `./browser-tools.js` and a class here would imply they are on offer.
 */
export const WORKFLOW_APPROVAL_CLASSES = [
  "page-interaction",
  "navigation",
  "submission",
  "external-message",
  "download",
  "account-change"
] as const;
export type WorkflowApprovalClass = (typeof WORKFLOW_APPROVAL_CLASSES)[number];

/**
 * The two that cannot be waived at all.
 *
 * Both leave the browsing session behind. An external message reaches a person
 * who never saw this application and cannot be recalled; an account change
 * alters who the user is to a service, which is the state every other permission
 * they hold is built on. A standing "yes" to either is not a narrow policy, it
 * is a different product, and the parser strips them rather than trusting a
 * caller not to ask.
 */
export const NON_WAIVABLE_APPROVAL_CLASSES: readonly WorkflowApprovalClass[] = [
  "external-message",
  "account-change"
];

/** What to do about a run whose moment passed while the app was closed. */
export const MISSED_RUN_POLICIES = ["skip", "run-once-after-start"] as const;
export type MissedRunPolicy = (typeof MISSED_RUN_POLICIES)[number];

export const WORKFLOW_SCHEDULE_KINDS = ["once", "interval", "weekly"] as const;
export type WorkflowScheduleKind = (typeof WORKFLOW_SCHEDULE_KINDS)[number];

/** What a workflow is allowed to leave behind. */
export const WORKFLOW_OUTPUT_KINDS = ["none", "in-app", "file"] as const;
export type WorkflowOutputKind = (typeof WORKFLOW_OUTPUT_KINDS)[number];

/** Why a stored correction exists. */
export const WORKFLOW_MEMORY_KINDS = [
  "target-clarification",
  "value-rule",
  "exception",
  "approval-rule"
] as const;
export type WorkflowMemoryKind = (typeof WORKFLOW_MEMORY_KINDS)[number];

/* -------------------------------------------------------------------------- */
/* The template                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A declared input.
 *
 * `defaultValue` is text a user typed into a review screen, never a value lifted
 * from a page and never a credential. Teach mode's job is to make the difference
 * explicit: a recorded keystroke becomes a variable only when a person says so.
 */
export interface WorkflowVariable {
  readonly id: string;
  readonly label: string;
  readonly kind: WorkflowVariableKind;
  readonly defaultValue: string | null;
  readonly required: boolean;
}

/**
 * One step of a procedure.
 *
 * `targetHint` is the part worth being careful about. It is whatever the
 * recorder noticed about the element - a label, a heading, a position in a list
 * - and it is a suggestion for finding that element again in a fresh snapshot.
 * It is not permission and it is not an address. A runner that acts on a hint
 * without re-resolving it against a current, trusted snapshot has invented
 * authority the user never granted, which is why nothing here stores a selector,
 * an XPath, or a coordinate: there must be no field whose obvious use is to
 * click something without looking.
 */
export interface WorkflowStep {
  readonly id: string;
  readonly title: string;
  readonly action: WorkflowAction;
  readonly targetDescription: string | null;
  readonly targetHint: string | null;
  readonly inputTemplate: string | null;
  readonly expectedChange: string | null;
  /**
   * Where a `navigate` step goes. Null for every other action.
   *
   * Checked against the workflow's own allowed origins when the workflow is
   * built, so a procedure cannot contain a step that leaves its grant. That
   * makes the origin policy a statement about the whole workflow rather than
   * something the runner has to keep re-deciding, and it means a reviewer
   * reading the origins has read the addresses too.
   */
  readonly url: string | null;
  readonly requiresApproval: boolean;
  readonly retryPolicy: WorkflowRetryPolicy;
  readonly timeoutMs: number;
}

/**
 * Where a workflow may look, and what may leave the machine.
 *
 * `allowPageTextToProvider` is separate from everything else because it is the
 * only field here that decides whether the contents of a page reach a third
 * party. A workflow that reads an internal dashboard and files a summary locally
 * and a workflow that sends that dashboard to a hosted model are different
 * promises, and one checkbox is what tells them apart.
 */
export interface WorkflowContextPolicy {
  readonly allowedOrigins: readonly string[];
  readonly allowOpenedTabs: boolean;
  readonly maxTabs: number;
  readonly maxRunMinutes: number;
  readonly allowScreenshots: boolean;
  readonly allowPageTextToProvider: boolean;
}

/**
 * What the user gave up asking about.
 *
 * Stored as waivers rather than as requirements so the safe reading is the
 * default one: an empty list, a dropped field, or a file this parser did not
 * fully understand all mean every consequential action stops and asks.
 */
export interface WorkflowApprovalPolicy {
  readonly waived: readonly WorkflowApprovalClass[];
  readonly allowRepeatedApprovalForSameStep: boolean;
}

export function requiresApprovalFor(
  policy: WorkflowApprovalPolicy,
  actionClass: WorkflowApprovalClass
): boolean {
  if (NON_WAIVABLE_APPROVAL_CLASSES.includes(actionClass)) return true;
  return !policy.waived.includes(actionClass);
}

/**
 * When a workflow runs, expressed as a closed set of shapes.
 *
 * A discriminated union rather than one record of nullable fields, because the
 * fields are not independent: a weekly schedule needs a time of day and a `once`
 * schedule does not, and a flat record makes "weekly with no time" a value the
 * type permits and every reader has to defend against. The timezone is stored
 * with the schedule and not derived at run time, so a user who sets a workflow
 * for 09:00 in Berlin and then travels still means 09:00 in Berlin.
 */
export type WorkflowSchedule =
  | {
      readonly kind: "once";
      readonly timezone: string;
      readonly runAt: number;
      readonly missedRunPolicy: MissedRunPolicy;
    }
  | {
      readonly kind: "interval";
      readonly timezone: string;
      readonly intervalMinutes: number;
      readonly missedRunPolicy: MissedRunPolicy;
    }
  | {
      readonly kind: "weekly";
      readonly timezone: string;
      /** 0 is Sunday, matching `Date.prototype.getDay`. Never empty. */
      readonly weekdays: readonly number[];
      /** Minutes past local midnight, in `timezone`. */
      readonly minuteOfDay: number;
      readonly missedRunPolicy: MissedRunPolicy;
    };

/** What one run may spend. Drawn down as it goes, never audited afterwards. */
export interface WorkflowBudget {
  readonly maxSteps: number;
  readonly maxModelCalls: number;
  readonly maxIterations: number;
}

export interface WorkflowOutputPolicy {
  readonly kind: WorkflowOutputKind;
  readonly maxArtifacts: number;
  readonly maxArtifactChars: number;
}

/**
 * One approved correction.
 *
 * A statement, not a transcript. "Use the second table, not the first" is a rule
 * a person wrote and approved; the page it came from is not stored beside it,
 * because a correction that carried its page would put unreviewed page text into
 * the next run's prompt under the user's own name.
 */
export interface WorkflowMemoryEntry {
  readonly id: string;
  readonly kind: WorkflowMemoryKind;
  readonly statement: string;
  /** The run that prompted it, when one did. */
  readonly sourceRunId: string | null;
  readonly approvedAt: number;
}

/**
 * The reviewed grant. Frozen once written; changed only by producing a new one.
 */
export interface WorkflowTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: number;
  readonly companionId: string | null;
  readonly procedure: readonly WorkflowStep[];
  readonly variables: readonly WorkflowVariable[];
  readonly contextPolicy: WorkflowContextPolicy;
  readonly approvalPolicy: WorkflowApprovalPolicy;
  readonly schedule: WorkflowSchedule | null;
  readonly budget: WorkflowBudget;
  readonly outputPolicy: WorkflowOutputPolicy;
  /**
   * The columns an `extract` step fills, reviewed with everything else.
   *
   * Null for a workflow that only reads or acts. Kept on the template rather
   * than on the step so the schema is versioned with the authority: adding a
   * column is a change to what the workflow collects, which is exactly the kind
   * of edit that should return it to `draft` for re-reading.
   */
  readonly outputSchema: ExtractionSchema | null;
  readonly memory: readonly WorkflowMemoryEntry[];
}

/**
 * The template plus what is true about it right now.
 *
 * Split from the template so a run can record that it happened without changing
 * the authority it ran under. Nothing on this record is reviewed for safety and
 * nothing on it widens a grant.
 */
export interface WorkflowRecord {
  readonly workflow: WorkflowTemplate;
  readonly status: WorkflowStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRunAt: number | null;
}

/* -------------------------------------------------------------------------- */
/* Construction                                                                */
/* -------------------------------------------------------------------------- */

export class WorkflowError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

/** Everything a caller supplies. Ids and versions are not among them. */
export interface WorkflowDraft {
  readonly name: string;
  readonly description?: string;
  readonly companionId?: string | null;
  readonly procedure: readonly WorkflowStepDraft[];
  readonly variables?: readonly WorkflowVariable[];
  readonly contextPolicy?: Partial<WorkflowContextPolicy>;
  readonly approvalPolicy?: Partial<WorkflowApprovalPolicy>;
  readonly schedule?: WorkflowSchedule | null;
  readonly budget?: Partial<WorkflowBudget>;
  readonly outputPolicy?: Partial<WorkflowOutputPolicy>;
  readonly outputSchema?: ExtractionSchemaDraft | null;
  readonly memory?: readonly WorkflowMemoryEntry[];
}

export interface WorkflowStepDraft {
  readonly id: string;
  readonly title: string;
  readonly action: WorkflowAction;
  readonly targetDescription?: string | null;
  readonly targetHint?: string | null;
  readonly inputTemplate?: string | null;
  readonly expectedChange?: string | null;
  readonly url?: string | null;
  readonly requiresApproval?: boolean;
  readonly retryPolicy?: WorkflowRetryPolicy;
  readonly timeoutMs?: number;
}

/**
 * The policy a workflow has when its author said nothing.
 *
 * Every field is the closed position: no origin, no opened tabs, no screenshot,
 * no page text leaving the machine. A draft that omits the context policy is one
 * whose author has not thought about it yet, and the answer to that is a
 * workflow that can reach nothing rather than one that can reach whatever the
 * default happened to be.
 */
export function closedContextPolicy(): WorkflowContextPolicy {
  return {
    allowedOrigins: [],
    allowOpenedTabs: false,
    maxTabs: 1,
    maxRunMinutes: DEFAULT_RUN_MINUTES,
    allowScreenshots: false,
    allowPageTextToProvider: false
  };
}

/** Nothing waived, and no standing yes for a repeated step. */
export function closedApprovalPolicy(): WorkflowApprovalPolicy {
  return { waived: [], allowRepeatedApprovalForSameStep: false };
}

export function defaultWorkflowBudget(): WorkflowBudget {
  return { maxSteps: 40, maxModelCalls: 10, maxIterations: 10 };
}

export function defaultOutputPolicy(): WorkflowOutputPolicy {
  return { kind: "none", maxArtifacts: 4, maxArtifactChars: 20_000 };
}

/** C0 controls, DEL, C1 controls, and the bidi overrides. */
const UNSAFE_DISPLAY = new RegExp(
  "[\\u0000-\\u001F\\u007F-\\u009F\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]",
  "gu"
);

/**
 * Reduces free text to something safe to store and show.
 *
 * Every string on a template is either user-typed or page-derived, and both are
 * treated the same way, because a step title lifted from a heading is exactly
 * the place a page would put a right-to-left override to make a stored procedure
 * read as something other than what it does.
 */
export function workflowText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(UNSAFE_DISPLAY, "").replace(/\s+/gu, " ").trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

/** The same reduction, for a field that is allowed to be absent. */
function optionalText(value: unknown, maxLength: number): string | null {
  const text = workflowText(value, maxLength);
  return text.length === 0 ? null : text;
}

/**
 * The origin gate.
 *
 * http(s) only, reduced to a bare origin, matching the scheme set the navigation
 * policy allows. A path is dropped rather than rejected: an origin is what the
 * grant means, and keeping a path would suggest the workflow is confined to it
 * when nothing downstream could enforce that.
 */
export function toWorkflowOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname.length === 0) return null;
  // Credentials in a URL are a phishing staple and must never be persisted.
  if (url.username !== "" || url.password !== "") return null;

  return url.origin;
}

/**
 * Whether the platform knows this timezone.
 *
 * Asked by construction rather than matched against a list, because the list is
 * the platform's and it changes. A schedule naming a zone this machine cannot
 * resolve would otherwise be stored and then silently fire at UTC.
 */
export function isSupportedTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

function normaliseOrigins(raw: readonly unknown[] | undefined): readonly string[] {
  const origins: string[] = [];
  const seen = new Set<string>();

  for (const entry of raw ?? []) {
    if (origins.length >= MAX_WORKFLOW_ORIGINS) break;
    const origin = toWorkflowOrigin(entry);
    if (origin === null || seen.has(origin)) continue;
    seen.add(origin);
    origins.push(origin);
  }

  return origins;
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

function normaliseContextPolicy(
  raw: Partial<WorkflowContextPolicy> | undefined
): WorkflowContextPolicy {
  const closed = closedContextPolicy();
  if (raw === undefined) return closed;

  return {
    allowedOrigins: normaliseOrigins(raw.allowedOrigins),
    allowOpenedTabs: raw.allowOpenedTabs === true,
    maxTabs: clampInteger(raw.maxTabs, 1, MAX_WORKFLOW_TABS, closed.maxTabs),
    maxRunMinutes: clampInteger(raw.maxRunMinutes, 1, MAX_RUN_MINUTES, closed.maxRunMinutes),
    allowScreenshots: raw.allowScreenshots === true,
    allowPageTextToProvider: raw.allowPageTextToProvider === true
  };
}

/**
 * Keeps the waivers that are real, and drops the rest.
 *
 * Unknown classes are dropped rather than rejected so that a workflow written by
 * a later version, which learned to waive something this build has never heard
 * of, degrades into a workflow that asks about it. The opposite reading - accept
 * what you do not understand - is how a policy field becomes a way to turn gates
 * off from a file.
 */
function normaliseApprovalPolicy(
  raw: Partial<WorkflowApprovalPolicy> | undefined
): WorkflowApprovalPolicy {
  if (raw === undefined) return closedApprovalPolicy();

  const waived: WorkflowApprovalClass[] = [];
  for (const entry of raw.waived ?? []) {
    if (typeof entry !== "string") continue;
    if (!WORKFLOW_APPROVAL_CLASSES.includes(entry as WorkflowApprovalClass)) continue;
    const actionClass = entry as WorkflowApprovalClass;
    if (NON_WAIVABLE_APPROVAL_CLASSES.includes(actionClass)) continue;
    if (waived.includes(actionClass)) continue;
    waived.push(actionClass);
  }

  return { waived, allowRepeatedApprovalForSameStep: raw.allowRepeatedApprovalForSameStep === true };
}

function normaliseBudget(raw: Partial<WorkflowBudget> | undefined): WorkflowBudget {
  const fallback = defaultWorkflowBudget();
  if (raw === undefined) return fallback;

  return {
    maxSteps: clampInteger(raw.maxSteps, 1, MAX_WORKFLOW_BUDGET_STEPS, fallback.maxSteps),
    maxModelCalls: clampInteger(
      raw.maxModelCalls,
      0,
      MAX_WORKFLOW_BUDGET_MODEL_CALLS,
      fallback.maxModelCalls
    ),
    maxIterations: clampInteger(
      raw.maxIterations,
      1,
      MAX_WORKFLOW_BUDGET_ITERATIONS,
      fallback.maxIterations
    )
  };
}

function normaliseOutputPolicy(
  raw: Partial<WorkflowOutputPolicy> | undefined
): WorkflowOutputPolicy {
  const fallback = defaultOutputPolicy();
  if (raw === undefined) return fallback;

  const kind =
    typeof raw.kind === "string" && WORKFLOW_OUTPUT_KINDS.includes(raw.kind)
      ? raw.kind
      : fallback.kind;

  return {
    kind,
    maxArtifacts: clampInteger(raw.maxArtifacts, 0, MAX_WORKFLOW_ARTIFACTS, fallback.maxArtifacts),
    maxArtifactChars: clampInteger(
      raw.maxArtifactChars,
      0,
      MAX_ARTIFACT_CHARS,
      fallback.maxArtifactChars
    )
  };
}

/**
 * Reads a schedule, or refuses it.
 *
 * Throws rather than falling back to "no schedule", because a workflow whose
 * recurrence was quietly dropped is one the user believes is running. That is
 * the one failure mode a scheduler cannot report later, so it is reported now.
 */
function normaliseSchedule(raw: WorkflowSchedule | null | undefined): WorkflowSchedule | null {
  if (raw === null || raw === undefined) return null;
  if (!isSupportedTimeZone(raw.timezone)) {
    throw new WorkflowError("A schedule must name a timezone this system knows.");
  }

  const missedRunPolicy: MissedRunPolicy = MISSED_RUN_POLICIES.includes(raw.missedRunPolicy)
    ? raw.missedRunPolicy
    : "skip";

  if (raw.kind === "once") {
    if (!Number.isInteger(raw.runAt) || raw.runAt <= 0 || raw.runAt > MAX_TIMESTAMP) {
      throw new WorkflowError("A one-off schedule must name a time.");
    }
    return { kind: "once", timezone: raw.timezone, runAt: raw.runAt, missedRunPolicy };
  }

  if (raw.kind === "interval") {
    if (
      !Number.isInteger(raw.intervalMinutes) ||
      raw.intervalMinutes < MIN_INTERVAL_MINUTES ||
      raw.intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
      throw new WorkflowError(
        `An interval must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES} minutes.`
      );
    }
    return {
      kind: "interval",
      timezone: raw.timezone,
      intervalMinutes: raw.intervalMinutes,
      missedRunPolicy
    };
  }

  if (raw.kind === "weekly") {
    const weekdays = [...new Set(raw.weekdays ?? [])]
      .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
      .sort((left, right) => left - right);

    if (weekdays.length === 0) {
      throw new WorkflowError("A weekly schedule must name at least one day.");
    }
    if (
      !Number.isInteger(raw.minuteOfDay) ||
      raw.minuteOfDay < 0 ||
      raw.minuteOfDay >= MINUTES_PER_DAY
    ) {
      throw new WorkflowError("A weekly schedule must name a time of day.");
    }

    return {
      kind: "weekly",
      timezone: raw.timezone,
      weekdays,
      minuteOfDay: raw.minuteOfDay,
      missedRunPolicy
    };
  }

  throw new WorkflowError("A schedule must be one-off, interval, or weekly.");
}

function normaliseVariables(
  raw: readonly WorkflowVariable[] | undefined
): readonly WorkflowVariable[] {
  const variables: WorkflowVariable[] = [];
  const seen = new Set<string>();

  for (const entry of (raw ?? []).slice(0, MAX_WORKFLOW_VARIABLES)) {
    let id: string;
    try {
      id = requireIdentifier(entry.id, "Variable id");
    } catch {
      continue;
    }
    if (seen.has(id)) continue;

    const label = workflowText(entry.label, MAX_VARIABLE_LABEL_LENGTH);
    if (label.length === 0) continue;

    const kind = WORKFLOW_VARIABLE_KINDS.includes(entry.kind) ? entry.kind : "text";

    seen.add(id);
    variables.push({
      id,
      label,
      kind,
      defaultValue: optionalText(entry.defaultValue, MAX_VARIABLE_DEFAULT_LENGTH),
      required: entry.required === true
    });
  }

  return variables;
}

function normaliseMemory(
  raw: readonly WorkflowMemoryEntry[] | undefined
): readonly WorkflowMemoryEntry[] {
  const entries: WorkflowMemoryEntry[] = [];
  const seen = new Set<string>();

  for (const entry of (raw ?? []).slice(0, MAX_WORKFLOW_MEMORY)) {
    let id: string;
    try {
      id = requireIdentifier(entry.id, "Memory id");
    } catch {
      continue;
    }
    if (seen.has(id)) continue;

    const statement = workflowText(entry.statement, MAX_MEMORY_STATEMENT_LENGTH);
    if (statement.length === 0) continue;
    if (!WORKFLOW_MEMORY_KINDS.includes(entry.kind)) continue;

    let sourceRunId: string | null = null;
    if (typeof entry.sourceRunId === "string") {
      try {
        sourceRunId = requireIdentifier(entry.sourceRunId, "Memory source run");
      } catch {
        sourceRunId = null;
      }
    }

    seen.add(id);
    entries.push({
      id,
      kind: entry.kind,
      statement,
      sourceRunId,
      approvedAt: clampInteger(entry.approvedAt, 0, MAX_TIMESTAMP, 0)
    });
  }

  return entries;
}

function normaliseProcedure(raw: readonly WorkflowStepDraft[]): readonly WorkflowStep[] {
  if (raw.length === 0) throw new WorkflowError("A workflow must have at least one step.");
  if (raw.length > MAX_WORKFLOW_STEPS) {
    throw new WorkflowError(`A workflow may have at most ${MAX_WORKFLOW_STEPS} steps.`);
  }

  const steps: WorkflowStep[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    const id = requireIdentifier(entry.id, "Step id");
    if (seen.has(id)) throw new WorkflowError("Workflow step ids must be unique.");
    seen.add(id);

    if (!WORKFLOW_ACTIONS.includes(entry.action)) {
      throw new WorkflowError("A step must name an action this build performs.");
    }

    const title = workflowText(entry.title, MAX_WORKFLOW_STEP_TITLE_LENGTH);
    if (title.length === 0) throw new WorkflowError("A step must have a title.");

    const retryPolicy = WORKFLOW_RETRY_POLICIES.includes(entry.retryPolicy as WorkflowRetryPolicy)
      ? (entry.retryPolicy as WorkflowRetryPolicy)
      : "none";

    /*
     * A step that changes the page always carries its own approval flag, over
     * and above whatever the workflow's approval policy says. The two answer
     * different questions - the policy is about a class of consequence, this is
     * about one particular step - and a click that the recorder captured is not
     * something to start doing unattended because the class happened to be
     * waived. The flag can be cleared later by a user editing the step, which is
     * a review; it cannot be absent from a mutating step by default.
     */
    const requiresApproval = mutatesPage(entry.action) ? true : entry.requiresApproval === true;

    /*
     * A navigate step must name somewhere to go, and only a navigate step may.
     * Carrying an address on a step that does not use one would put an
     * unreachable origin in front of a reviewer, which is a worse kind of
     * inaccurate than a missing field.
     */
    let url: string | null = null;
    if (entry.action === "navigate") {
      const candidate = typeof entry.url === "string" ? entry.url.trim() : "";
      if (toWorkflowOrigin(candidate) === null) {
        throw new WorkflowError("A navigate step must name an http or https address.");
      }
      url = candidate;
    }

    steps.push({
      id,
      title,
      action: entry.action,
      targetDescription: optionalText(entry.targetDescription, MAX_TARGET_DESCRIPTION_LENGTH),
      targetHint: optionalText(entry.targetHint, MAX_TARGET_HINT_LENGTH),
      inputTemplate: optionalText(entry.inputTemplate, MAX_INPUT_TEMPLATE_LENGTH),
      expectedChange: optionalText(entry.expectedChange, MAX_EXPECTED_CHANGE_LENGTH),
      url,
      requiresApproval,
      retryPolicy,
      timeoutMs: clampInteger(
        entry.timeoutMs,
        MIN_STEP_TIMEOUT_MS,
        MAX_STEP_TIMEOUT_MS,
        DEFAULT_STEP_TIMEOUT_MS
      )
    });
  }

  return steps;
}

/**
 * Builds version 1 of a workflow.
 *
 * Throws rather than returning something partial: a procedure with no steps, a
 * duplicate id, or a schedule naming an unknown timezone is not a workflow to
 * half-store. The caller shows the error and the user fixes the draft.
 */
export function createWorkflow(input: {
  readonly id: string;
  readonly draft: WorkflowDraft;
}): WorkflowTemplate {
  const name = workflowText(input.draft.name, MAX_WORKFLOW_NAME_LENGTH);
  if (name.length === 0) throw new WorkflowError("A workflow must have a name.");

  let companionId: string | null = null;
  if (typeof input.draft.companionId === "string") {
    companionId = requireIdentifier(input.draft.companionId, "Workflow agent");
  }

  const procedure = normaliseProcedure(input.draft.procedure);
  const contextPolicy = normaliseContextPolicy(input.draft.contextPolicy);

  /*
   * The origin policy is a statement about the whole workflow, so a step that
   * would leave it is refused here rather than at run time. Checking once at
   * construction is what lets a reviewer read the allowed origins and know they
   * have read every address the procedure contains.
   */
  for (const step of procedure) {
    if (step.url === null) continue;
    const origin = toWorkflowOrigin(step.url);
    if (origin === null || !contextPolicy.allowedOrigins.includes(origin)) {
      throw new WorkflowError(
        "A navigate step goes somewhere this workflow is not allowed to reach."
      );
    }
  }

  return {
    id: input.id,
    name,
    description: workflowText(input.draft.description, MAX_WORKFLOW_DESCRIPTION_LENGTH),
    version: 1,
    companionId,
    procedure,
    variables: normaliseVariables(input.draft.variables),
    contextPolicy,
    approvalPolicy: normaliseApprovalPolicy(input.draft.approvalPolicy),
    schedule: normaliseSchedule(input.draft.schedule),
    budget: normaliseBudget(input.draft.budget),
    outputPolicy: normaliseOutputPolicy(input.draft.outputPolicy),
    outputSchema: normaliseOutputSchema(input.draft.outputSchema),
    memory: normaliseMemory(input.draft.memory)
  };
}

/**
 * Reads an output schema, or refuses the whole workflow.
 *
 * `createExtractionSchema` throws on a duplicate column, a deduplication rule
 * naming a column that is not there, and an empty column list. Letting those
 * through as "no schema" would produce a workflow whose extract step silently
 * collects nothing, which is worse than a workflow that would not save.
 */
function normaliseOutputSchema(
  draft: ExtractionSchemaDraft | null | undefined
): ExtractionSchema | null {
  if (draft === null || draft === undefined) return null;

  try {
    return createExtractionSchema(draft);
  } catch (error) {
    throw new WorkflowError(
      error instanceof Error ? error.message : "That output schema could not be read."
    );
  }
}

/**
 * Produces the next version of a workflow.
 *
 * The id is carried and the version always increments, which is the whole point:
 * there is no path here that returns a template with the same version and
 * different contents, so "the version I approved" identifies exactly one set of
 * origins, steps, and waivers for as long as the workflow exists. A run that
 * froze version 3 is unaffected by this returning version 4.
 */
export function reviseWorkflow(
  previous: WorkflowTemplate,
  draft: WorkflowDraft
): WorkflowTemplate {
  if (previous.version >= MAX_WORKFLOW_VERSION) {
    throw new WorkflowError("This workflow has been revised too many times.");
  }

  const next = createWorkflow({ id: previous.id, draft });
  return { ...next, version: previous.version + 1 };
}

/** Adds an approved correction, as a new version. */
export function rememberCorrection(
  previous: WorkflowTemplate,
  entry: WorkflowMemoryEntry
): WorkflowTemplate {
  const memory = normaliseMemory([...previous.memory, entry]);
  if (memory.length === previous.memory.length) {
    throw new WorkflowError("That correction could not be stored.");
  }

  if (previous.version >= MAX_WORKFLOW_VERSION) {
    throw new WorkflowError("This workflow has been revised too many times.");
  }

  return { ...previous, version: previous.version + 1, memory };
}

/* -------------------------------------------------------------------------- */
/* Description                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The list row: counts and shapes, never page-derived detail.
 *
 * `canAct` is the field the library exists to show. Whether a workflow reads or
 * changes things is the one distinction a user needs before they arm it, and
 * deriving it from the procedure means it cannot drift from what the steps
 * actually do.
 */
export interface WorkflowSummary {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly status: WorkflowStatus;
  readonly stepCount: number;
  readonly originCount: number;
  readonly scheduleKind: WorkflowScheduleKind | null;
  readonly canAct: boolean;
  readonly sendsPageTextToProvider: boolean;
  readonly memoryCount: number;
  readonly lastRunAt: number | null;
}

export function summariseWorkflow(record: WorkflowRecord): WorkflowSummary {
  const { workflow } = record;

  return {
    id: workflow.id,
    name: workflow.name,
    version: workflow.version,
    status: record.status,
    stepCount: workflow.procedure.length,
    originCount: workflow.contextPolicy.allowedOrigins.length,
    scheduleKind: workflow.schedule?.kind ?? null,
    canAct: workflow.procedure.some((step) => mutatesPage(step.action)),
    sendsPageTextToProvider: workflow.contextPolicy.allowPageTextToProvider,
    memoryCount: workflow.memory.length,
    lastRunAt: record.lastRunAt
  };
}

function joinPhrases(parts: readonly string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] as string;
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) as string}`;
}

/**
 * The authority, in a sentence a person can check.
 *
 * Built from the template rather than written beside it, so the enable dialog
 * cannot describe a workflow that differs from the one being armed. It is
 * deliberately concrete about the parts that are easy to skim past: which sites,
 * whether page text leaves the machine, and what still stops to ask.
 */
export function describeAuthority(workflow: WorkflowTemplate): string {
  const { contextPolicy, approvalPolicy } = workflow;

  const reach =
    contextPolicy.allowedOrigins.length === 0
      ? "This workflow may not reach any site"
      : `This workflow may read ${joinPhrases(contextPolicy.allowedOrigins)}`;

  const clauses: string[] = [];
  if (contextPolicy.allowOpenedTabs) {
    clauses.push(`open up to ${contextPolicy.maxTabs} tab${contextPolicy.maxTabs === 1 ? "" : "s"}`);
  }
  if (workflow.procedure.some((step) => mutatesPage(step.action))) {
    clauses.push("change pages on those sites");
  }
  if (contextPolicy.allowScreenshots) clauses.push("take screenshots");
  if (workflow.outputPolicy.kind === "file") clauses.push("write a local file");

  const gated = WORKFLOW_APPROVAL_CLASSES.filter((actionClass) =>
    requiresApprovalFor(approvalPolicy, actionClass)
  );

  const sentences = [
    clauses.length === 0 ? `${reach}.` : `${reach}, and ${joinPhrases(clauses)}.`,
    contextPolicy.allowPageTextToProvider
      ? "Page text is sent to the configured model provider."
      : "No page text leaves this machine.",
    gated.length === 0
      ? "Nothing stops to ask."
      : `It pauses for your approval before ${joinPhrases(
          gated.map((actionClass) => actionClass.replace(/-/gu, " "))
        )}.`
  ];

  if (workflow.schedule !== null) sentences.push(describeSchedule(workflow.schedule));
  return sentences.join(" ");
}

const WEEKDAY_NAMES: readonly string[] = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday"
];

/**
 * A schedule in words, always ending with the standing caveat.
 *
 * The caveat is not a footnote. A scheduler that runs inside a desktop
 * application does not run when that application is closed, and a sentence that
 * omitted it would be read as a promise of unattended execution - which is
 * exactly the claim this build cannot make.
 */
export function describeSchedule(schedule: WorkflowSchedule): string {
  const suffix = "while OpenStrawberry is open.";

  if (schedule.kind === "interval") {
    return `It runs every ${schedule.intervalMinutes} minutes ${suffix}`;
  }

  if (schedule.kind === "weekly") {
    const days = joinPhrases(schedule.weekdays.map((day) => WEEKDAY_NAMES[day] as string));
    const hour = Math.floor(schedule.minuteOfDay / 60);
    const minute = schedule.minuteOfDay % 60;
    const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    return `It runs every ${days} at ${time} ${schedule.timezone} ${suffix}`;
  }

  return `It runs once, at the time you chose, ${suffix}`;
}

/* -------------------------------------------------------------------------- */
/* Scheduling arithmetic                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The fields a timezone would show for an instant, as if they were UTC.
 *
 * `Intl` is the only timezone database available here, and it formats rather
 * than converts. Reading the parts it produces and reassembling them with
 * `Date.UTC` gives a number whose distance from the original instant is exactly
 * that zone's offset - which is the conversion, obtained from the platform's own
 * rules rather than from a table this project would have to maintain.
 */
function zonedFieldsAsUtc(instant: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(instant);

  const read = (type: string): number => {
    const found = parts.find((part) => part.type === type)?.value ?? "0";
    return Number.parseInt(found, 10);
  };

  // `hour12: false` reports midnight as 24 in some ICU versions.
  const hour = read("hour") % 24;

  return Date.UTC(read("year"), read("month") - 1, read("day"), hour, read("minute"), read("second"));
}

function zoneOffset(instant: number, timezone: string): number {
  return zonedFieldsAsUtc(instant, timezone) - instant;
}

/**
 * The instant at which a given local wall-clock time occurs in a zone.
 *
 * Solved by one refinement rather than by a search. The first guess uses the
 * offset in force at the naive instant; if the answer lands on the other side of
 * a daylight-saving boundary the offset there differs, so it is applied again.
 * A wall time that a spring-forward skipped resolves to the instant just after
 * the jump, and one that an autumn repeat duplicates resolves to the first of
 * the two - both deterministic, which is what a schedule needs.
 */
function instantForZonedTime(
  timezone: string,
  year: number,
  month: number,
  day: number,
  minuteOfDay: number
): number {
  const naive = Date.UTC(year, month, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60);

  const first = naive - zoneOffset(naive, timezone);
  const second = naive - zoneOffset(first, timezone);
  return second;
}

/** How many days ahead a weekly search looks before giving up. */
const WEEKLY_SEARCH_DAYS = 8;

/**
 * When a schedule next fires after a given moment, or null when it never will.
 *
 * `after` is the moment to search from, which is the later of "now" and the last
 * run. Returning null for a spent one-off is what lets a scheduler drop it
 * rather than firing it repeatedly.
 */
export function nextRunAfter(schedule: WorkflowSchedule, after: number): number | null {
  if (schedule.kind === "once") {
    return schedule.runAt > after ? schedule.runAt : null;
  }

  if (schedule.kind === "interval") {
    return after + schedule.intervalMinutes * 60_000;
  }

  const wanted = new Set(schedule.weekdays);

  for (let offset = 0; offset < WEEKLY_SEARCH_DAYS; offset += 1) {
    const probe = after + offset * 24 * 60 * 60_000;
    const local = new Date(zonedFieldsAsUtc(probe, schedule.timezone));

    if (!wanted.has(local.getUTCDay())) continue;

    const candidate = instantForZonedTime(
      schedule.timezone,
      local.getUTCFullYear(),
      local.getUTCMonth(),
      local.getUTCDate(),
      schedule.minuteOfDay
    );

    if (candidate > after) return candidate;
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Payload validation                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Validates a workflow the renderer proposed.
 *
 * Step ids are validated rather than minted, because a draft's steps are edited
 * and reordered in the panel and it has to be able to name them. They are
 * checked for uniqueness by `createWorkflow` and never leave the workflow, so a
 * renderer-chosen id cannot address anything outside it. The workflow's own id
 * is not accepted here at all: that one the trusted process mints.
 */
export function parseWorkflowDraftPayload(raw: unknown): WorkflowDraft {
  const root = requirePlainObject(raw, "Workflow");
  const rawSteps = requireArray(root["procedure"], "Workflow procedure", MAX_WORKFLOW_STEPS);

  const procedure: WorkflowStepDraft[] = rawSteps.map((entry) => {
    const step = requirePlainObject(entry, "Workflow step");

    return {
      id: requireIdentifier(step["id"], "Step id"),
      title: requireString(step["title"], "Step title", MAX_WORKFLOW_STEP_TITLE_LENGTH),
      action: requireOneOf(step["action"], WORKFLOW_ACTIONS, "Step action"),
      targetDescription: parseOptionalString(
        step["targetDescription"],
        "Step target",
        MAX_TARGET_DESCRIPTION_LENGTH
      ),
      targetHint: parseOptionalString(step["targetHint"], "Step hint", MAX_TARGET_HINT_LENGTH),
      inputTemplate: parseOptionalString(
        step["inputTemplate"],
        "Step input",
        MAX_INPUT_TEMPLATE_LENGTH
      ),
      expectedChange: parseOptionalString(
        step["expectedChange"],
        "Step expectation",
        MAX_EXPECTED_CHANGE_LENGTH
      ),
      url: parseOptionalString(step["url"], "Step address", 2048),
      requiresApproval: step["requiresApproval"] === true,
      retryPolicy:
        step["retryPolicy"] === undefined
          ? "none"
          : requireOneOf(step["retryPolicy"], WORKFLOW_RETRY_POLICIES, "Step retry policy"),
      timeoutMs:
        step["timeoutMs"] === undefined
          ? DEFAULT_STEP_TIMEOUT_MS
          : requireInteger(step["timeoutMs"], "Step timeout", MIN_STEP_TIMEOUT_MS, MAX_STEP_TIMEOUT_MS)
    };
  });

  return {
    name: requireString(root["name"], "Workflow name", MAX_WORKFLOW_NAME_LENGTH),
    description:
      root["description"] === undefined
        ? ""
        : requireString(root["description"], "Workflow description", MAX_WORKFLOW_DESCRIPTION_LENGTH),
    companionId:
      root["companionId"] === undefined || root["companionId"] === null
        ? null
        : requireIdentifier(root["companionId"], "Workflow agent"),
    procedure,
    variables: parseVariablesPayload(root["variables"]),
    contextPolicy: parseContextPolicyPayload(root["contextPolicy"]),
    approvalPolicy: parseApprovalPolicyPayload(root["approvalPolicy"]),
    schedule: parseSchedulePayload(root["schedule"]),
    outputSchema:
      root["outputSchema"] === undefined || root["outputSchema"] === null
        ? null
        : parseExtractionSchemaPayload(root["outputSchema"])
  };
}

function parseOptionalString(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  return requireString(value, field, maxLength);
}

function parseVariablesPayload(raw: unknown): readonly WorkflowVariable[] {
  if (raw === undefined || raw === null) return [];

  return requireArray(raw, "Workflow variables", MAX_WORKFLOW_VARIABLES).map((entry) => {
    const variable = requirePlainObject(entry, "Workflow variable");
    return {
      id: requireIdentifier(variable["id"], "Variable id"),
      label: requireString(variable["label"], "Variable label", MAX_VARIABLE_LABEL_LENGTH),
      kind: requireOneOf(variable["kind"], WORKFLOW_VARIABLE_KINDS, "Variable kind"),
      defaultValue: parseOptionalString(
        variable["defaultValue"],
        "Variable default",
        MAX_VARIABLE_DEFAULT_LENGTH
      ),
      required: variable["required"] === true
    };
  });
}

function parseContextPolicyPayload(raw: unknown): Partial<WorkflowContextPolicy> {
  if (raw === undefined || raw === null) return {};
  const policy = requirePlainObject(raw, "Workflow context");

  const allowedOrigins = requireArray(
    policy["allowedOrigins"] ?? [],
    "Workflow origins",
    MAX_WORKFLOW_ORIGINS
  ).map((entry) => requireString(entry, "Workflow origin", MAX_WORKFLOW_NAME_LENGTH * 8));

  return {
    allowedOrigins,
    allowOpenedTabs: policy["allowOpenedTabs"] === true,
    maxTabs:
      policy["maxTabs"] === undefined
        ? 1
        : requireInteger(policy["maxTabs"], "Workflow tab ceiling", 1, MAX_WORKFLOW_TABS),
    maxRunMinutes:
      policy["maxRunMinutes"] === undefined
        ? DEFAULT_RUN_MINUTES
        : requireInteger(policy["maxRunMinutes"], "Workflow run ceiling", 1, MAX_RUN_MINUTES),
    allowScreenshots: policy["allowScreenshots"] === true,
    allowPageTextToProvider: policy["allowPageTextToProvider"] === true
  };
}

function parseApprovalPolicyPayload(raw: unknown): Partial<WorkflowApprovalPolicy> {
  if (raw === undefined || raw === null) return {};
  const policy = requirePlainObject(raw, "Workflow approvals");

  const waived = requireArray(
    policy["waived"] ?? [],
    "Workflow waivers",
    WORKFLOW_APPROVAL_CLASSES.length
  ).map((entry) => requireOneOf(entry, WORKFLOW_APPROVAL_CLASSES, "Workflow waiver"));

  return {
    waived,
    allowRepeatedApprovalForSameStep: policy["allowRepeatedApprovalForSameStep"] === true
  };
}

function parseSchedulePayload(raw: unknown): WorkflowSchedule | null {
  if (raw === undefined || raw === null) return null;
  const schedule = requirePlainObject(raw, "Workflow schedule");

  const kind = requireOneOf(schedule["kind"], WORKFLOW_SCHEDULE_KINDS, "Schedule kind");
  const timezone = requireString(schedule["timezone"], "Schedule timezone", 64);
  if (!isSupportedTimeZone(timezone)) {
    throw new IpcValidationError("Schedule timezone must be one this system knows.");
  }

  const missedRunPolicy =
    schedule["missedRunPolicy"] === undefined
      ? "skip"
      : requireOneOf(schedule["missedRunPolicy"], MISSED_RUN_POLICIES, "Missed run policy");

  if (kind === "once") {
    return {
      kind,
      timezone,
      runAt: requireInteger(schedule["runAt"], "Schedule time", 1, MAX_TIMESTAMP),
      missedRunPolicy
    };
  }

  if (kind === "interval") {
    return {
      kind,
      timezone,
      intervalMinutes: requireInteger(
        schedule["intervalMinutes"],
        "Schedule interval",
        MIN_INTERVAL_MINUTES,
        MAX_INTERVAL_MINUTES
      ),
      missedRunPolicy
    };
  }

  const weekdays = requireArray(schedule["weekdays"], "Schedule weekdays", 7).map((entry) =>
    requireInteger(entry, "Schedule weekday", 0, 6)
  );
  if (weekdays.length === 0) {
    throw new IpcValidationError("Schedule weekdays must name at least one day.");
  }

  return {
    kind,
    timezone,
    weekdays,
    minuteOfDay: requireInteger(
      schedule["minuteOfDay"],
      "Schedule time of day",
      0,
      MINUTES_PER_DAY - 1
    ),
    missedRunPolicy
  };
}

export interface WorkflowIdPayload {
  readonly workflowId: string;
}

export function parseWorkflowIdPayload(raw: unknown): WorkflowIdPayload {
  const root = requirePlainObject(raw, "Workflow request");
  return { workflowId: requireIdentifier(root["workflowId"], "Workflow ID") };
}

export interface WorkflowRevisionPayload {
  readonly workflowId: string;
  readonly draft: WorkflowDraft;
}

export function parseWorkflowRevisionPayload(raw: unknown): WorkflowRevisionPayload {
  const root = requirePlainObject(raw, "Workflow revision");
  return {
    workflowId: requireIdentifier(root["workflowId"], "Workflow ID"),
    draft: parseWorkflowDraftPayload(root["draft"])
  };
}

export interface WorkflowEnablePayload {
  readonly workflowId: string;
  /**
   * The version the user was shown when they pressed the button.
   *
   * Carried so the store can refuse to arm a workflow that changed while the
   * dialog was open. Without it, a panel holding a stale template would enable
   * origins and waivers nobody read.
   */
  readonly reviewedVersion: number;
  readonly enabled: boolean;
}

export function parseWorkflowEnablePayload(raw: unknown): WorkflowEnablePayload {
  const root = requirePlainObject(raw, "Workflow enablement");
  return {
    workflowId: requireIdentifier(root["workflowId"], "Workflow ID"),
    reviewedVersion: requireInteger(root["reviewedVersion"], "Workflow version", 1, MAX_WORKFLOW_VERSION),
    enabled: requireBoolean(root["enabled"], "Workflow enablement")
  };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                 */
/* -------------------------------------------------------------------------- */

export const WORKFLOW_STATE_VERSION = 1;

export interface PersistedWorkflows {
  readonly version: number;
  readonly workflows: readonly WorkflowRecord[];
}

export function emptyWorkflowState(): PersistedWorkflows {
  return { version: WORKFLOW_STATE_VERSION, workflows: [] };
}

function parseTimestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), MAX_TIMESTAMP);
}

/**
 * Reads one stored workflow, or null when nothing usable is there.
 *
 * The normalisers run again on read, which is the point: a file that was edited
 * by hand, restored from a backup, or written before a rule tightened cannot
 * introduce an origin, a waiver, or an interval that the current build would
 * have refused to accept in the first place. A workflow is the one record here
 * that acts on its own, so the gate is applied on the way out as well as in.
 */
function parseWorkflowRecord(raw: unknown): WorkflowRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  const rawWorkflow = entry["workflow"];
  if (typeof rawWorkflow !== "object" || rawWorkflow === null || Array.isArray(rawWorkflow)) {
    return null;
  }
  const stored = rawWorkflow as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(stored["id"], "Workflow id");
  } catch {
    return null;
  }

  const rawProcedure = Array.isArray(stored["procedure"]) ? stored["procedure"] : [];

  /*
   * Absent fields are omitted rather than passed as `undefined`, so each one
   * falls to the closed default in `createWorkflow` instead of overwriting it
   * with nothing. Under `exactOptionalPropertyTypes` the two are different, and
   * here the difference is whether a truncated file reads as "no policy stated"
   * or as a policy of `undefined` that some later reader coerces.
   */
  const optionalDraft = <T,>(key: string): { readonly value: T } | null =>
    stored[key] === undefined ? null : { value: stored[key] as T };

  const variables = optionalDraft<readonly WorkflowVariable[]>("variables");
  const contextPolicy = optionalDraft<Partial<WorkflowContextPolicy>>("contextPolicy");
  const approvalPolicy = optionalDraft<Partial<WorkflowApprovalPolicy>>("approvalPolicy");
  const schedule = optionalDraft<WorkflowSchedule | null>("schedule");
  const budget = optionalDraft<Partial<WorkflowBudget>>("budget");
  const outputPolicy = optionalDraft<Partial<WorkflowOutputPolicy>>("outputPolicy");
  const outputSchema = optionalDraft<ExtractionSchemaDraft | null>("outputSchema");
  const memory = optionalDraft<readonly WorkflowMemoryEntry[]>("memory");

  let workflow: WorkflowTemplate;
  try {
    workflow = createWorkflow({
      id,
      draft: {
        name: workflowText(stored["name"], MAX_WORKFLOW_NAME_LENGTH),
        description: workflowText(stored["description"], MAX_WORKFLOW_DESCRIPTION_LENGTH),
        companionId: typeof stored["companionId"] === "string" ? stored["companionId"] : null,
        procedure: rawProcedure.slice(0, MAX_WORKFLOW_STEPS) as readonly WorkflowStepDraft[],
        ...(variables === null ? {} : { variables: variables.value }),
        ...(contextPolicy === null ? {} : { contextPolicy: contextPolicy.value }),
        ...(approvalPolicy === null ? {} : { approvalPolicy: approvalPolicy.value }),
        ...(schedule === null ? {} : { schedule: schedule.value }),
        ...(budget === null ? {} : { budget: budget.value }),
        ...(outputPolicy === null ? {} : { outputPolicy: outputPolicy.value }),
        ...(outputSchema === null ? {} : { outputSchema: outputSchema.value }),
        ...(memory === null ? {} : { memory: memory.value })
      }
    });
  } catch {
    // A stored workflow this build cannot reconstruct is dropped rather than
    // repaired. Repairing one would mean guessing at authority, and the guess
    // would run on a schedule.
    return null;
  }

  const version = clampInteger(stored["version"], 1, MAX_WORKFLOW_VERSION, 1);

  const status: WorkflowStatus =
    typeof entry["status"] === "string" &&
    WORKFLOW_STATUSES.includes(entry["status"] as WorkflowStatus)
      ? (entry["status"] as WorkflowStatus)
      : "draft";

  return {
    workflow: { ...workflow, version },
    status,
    createdAt: parseTimestamp(entry["createdAt"]),
    updatedAt: parseTimestamp(entry["updatedAt"]),
    lastRunAt: entry["lastRunAt"] === null ? null : parseTimestamp(entry["lastRunAt"]) || null
  };
}

export function parseWorkflows(raw: unknown): PersistedWorkflows {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyWorkflowState();

  const root = raw as Record<string, unknown>;
  if (root["version"] !== WORKFLOW_STATE_VERSION) return emptyWorkflowState();

  const rawWorkflows = Array.isArray(root["workflows"]) ? root["workflows"] : [];

  const workflows: WorkflowRecord[] = [];
  const seen = new Set<string>();

  for (const entry of rawWorkflows.slice(0, MAX_WORKFLOWS)) {
    const record = parseWorkflowRecord(entry);
    if (record === null || seen.has(record.workflow.id)) continue;
    seen.add(record.workflow.id);
    workflows.push(record);
  }

  return { version: WORKFLOW_STATE_VERSION, workflows };
}
