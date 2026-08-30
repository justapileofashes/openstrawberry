/**
 * Running one frozen workflow version, one step at a time.
 *
 * This is the executor the whole workflow model was shaped for, and it is
 * deliberately dull: it holds no authority of its own and invents nothing. Every
 * browser operation leaves through `runNamedBrowserTool`, the same front door an
 * interactive agent uses, so the grant boundary, the interaction consent, the
 * submit gate, the password refusal, and the file-picker refusal are the same
 * code rather than a second implementation that resembles it.
 *
 * Four rules shape the loop:
 *
 *   1. **A target is reacquired, never remembered.** A step carries a
 *      description of what it wants. Before acting, the runner takes a fresh
 *      snapshot and finds a node matching it. If two nodes match, that is
 *      `target-ambiguous` and the run stops - picking one would be exactly the
 *      confident click on the wrong thing this design exists to prevent.
 *
 *   2. **The origin is checked before every step, not once at the start.** A tab
 *      can navigate between steps: a redirect, a login wall, a page the user
 *      typed into while a scheduled run was going. Before each step the tab's
 *      current address is checked against the workflow's origins, so a run that
 *      drifted off its grant stops rather than acting on whatever arrived.
 *
 *   3. **The budget is spent, not audited.** Steps, wall-clock minutes, and
 *      extracted rows all draw down from a count the workflow carries. When one
 *      is exhausted the run stops and says which.
 *
 *   4. **Nothing page-derived is written down.** Step details are this module's
 *      own sentences. Extracted rows go into artifacts the manager holds for the
 *      session; a run's own record carries counts.
 */

import {
  runNamedBrowserTool,
  readPageRows,
  type BrowserToolOptions,
  type BrowserToolPort,
  type BrowserToolSession
} from "./browser-tools.js";
import type { SnapshotNode } from "../shared/page-snapshot.js";
import {
  collectRows,
  toCsv,
  toJson,
  toMarkdown,
  type ExtractionResult,
  type RowDraft
} from "../shared/extraction.js";
import {
  finishRun,
  withStep,
  type WorkflowArtifactSummary,
  type WorkflowErrorCode,
  type WorkflowRun,
  type WorkflowRunStep
} from "../shared/workflow-runs.js";
import {
  requiresApprovalFor,
  type WorkflowStep,
  type WorkflowTemplate
} from "../shared/workflows.js";

/** How far one scroll step moves. */
const SCROLL_AMOUNT = 3;

/** How long a wait step waits when the step named no timeout of its own. */
const DEFAULT_WAIT_MS = 10_000;

/* -------------------------------------------------------------------------- */
/* Target reacquisition                                                        */
/* -------------------------------------------------------------------------- */

export type TargetResolution =
  | { readonly kind: "found"; readonly node: SnapshotNode }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly count: number };

function normalise(value: string): string {
  return value.replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * Finds the one node a description means, or refuses to choose.
 *
 * Three passes, narrowest first: an exact name, then a name that contains the
 * description, then a description that contains the name. Each pass stops as
 * soon as one produces candidates, so a page with an exact match is not muddied
 * by six loose ones - and a pass producing several is ambiguous rather than
 * resolved by taking the first, which would make the answer depend on document
 * order and therefore change silently when the page is restyled.
 *
 * Disabled nodes are excluded before matching. Acting on one does nothing, and
 * "the button is there but greyed out" should read as the page not being ready
 * rather than as a step that succeeded.
 */
export function resolveTarget(
  nodes: readonly SnapshotNode[],
  description: string
): TargetResolution {
  const wanted = normalise(description);
  if (wanted.length === 0) return { kind: "none" };

  const usable = nodes.filter((node) => !node.disabled && node.name.length > 0);

  const passes: readonly ((node: SnapshotNode) => boolean)[] = [
    (node) => normalise(node.name) === wanted,
    (node) => normalise(node.name).includes(wanted),
    (node) => wanted.includes(normalise(node.name))
  ];

  for (const matches of passes) {
    const found = usable.filter(matches);
    if (found.length === 1) return { kind: "found", node: found[0] as SnapshotNode };
    if (found.length > 1) return { kind: "ambiguous", count: found.length };
  }

  return { kind: "none" };
}

/* -------------------------------------------------------------------------- */
/* Origin enforcement                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Whether a tab is somewhere this workflow is allowed to be.
 *
 * An empty grant allows nothing, matching the closed default a workflow with no
 * stated context policy is built with. An address that will not parse is not
 * allowed either: a tab whose location this process cannot read is not one to
 * act on.
 */
export function originAllowed(url: string, allowedOrigins: readonly string[]): boolean {
  if (allowedOrigins.length === 0) return false;

  try {
    return allowedOrigins.includes(new URL(url).origin);
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Execution                                                                   */
/* -------------------------------------------------------------------------- */

export interface WorkflowRunnerPorts {
  readonly port: BrowserToolPort;
  readonly session: BrowserToolSession;
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** Called after every state change, so a panel can follow along. */
  readonly publish: (run: WorkflowRun) => void;
  readonly toolOptions?: BrowserToolOptions;
}

export interface WorkflowExecution {
  readonly run: WorkflowRun;
  /** Artifact contents, by id. Held by the caller for the session only. */
  readonly artifacts: ReadonlyMap<string, string>;
}

interface StepOutcome {
  readonly ok: boolean;
  readonly detail: string;
  readonly errorCode: WorkflowErrorCode | null;
  /** Set when a step moved the run to a different tab. */
  readonly tabId?: string;
}

/**
 * Runs a workflow to completion, to a refusal, or to a stop.
 *
 * Never throws. Every ending - a denied approval, a page that would not answer,
 * an exhausted budget, a cancelled run - comes back as a finished `WorkflowRun`
 * carrying the code that ended it, because all of those are things a person
 * needs to read afterwards and none is a crash.
 */
export async function executeWorkflow(
  workflow: WorkflowTemplate,
  initial: WorkflowRun,
  tabIds: readonly string[],
  ports: WorkflowRunnerPorts
): Promise<WorkflowExecution> {
  const artifacts = new Map<string, string>();
  const startedAt = ports.now();

  let run: WorkflowRun = { ...initial, status: "running", startedAt };
  ports.publish(run);

  const deadline = startedAt + workflow.contextPolicy.maxRunMinutes * 60_000;
  let currentTabId = tabIds[0] ?? null;
  let stepsSpent = 0;

  // Drafts accumulate across every extract step, so a workflow that walks three
  // pages deduplicates across all three rather than within each.
  const drafts: RowDraft[] = [];
  let extraction: ExtractionResult | null = null;

  const stop = (code: WorkflowErrorCode): WorkflowExecution => {
    run = finishRun(run, code === "cancelled" ? "cancelled" : "failed", ports.now(), code);
    ports.publish(run);
    return { run, artifacts };
  };

  for (const step of workflow.procedure) {
    if (ports.signal.aborted) return stop("cancelled");
    if (ports.now() > deadline) return stop("timed-out");
    if (stepsSpent >= workflow.budget.maxSteps) return stop("budget-spent");

    stepsSpent += 1;

    run = { ...run, currentStepId: step.id };
    run = withStep(run, step.id, (current) => ({
      ...current,
      status: "running",
      startedAt: ports.now()
    }));
    ports.publish(run);

    /*
     * A run with no tab yet is only viable when this step is the one that opens
     * it. That is the ordinary shape for a scheduled workflow: nothing is open
     * on its site at nine on a Friday, and its first step is to go there.
     */
    const opensItsOwn =
      step.action === "navigate" && workflow.contextPolicy.allowOpenedTabs;

    if (currentTabId === null && !opensItsOwn) {
      run = failStep(run, step, "This run had no tab to work in.", "tab-unavailable", ports.now());
      ports.publish(run);
      return stop("tab-unavailable");
    }

    /*
     * Rule 2. Re-read the tab's address every time rather than trusting the
     * check the previous step passed.
     */
    if (step.action !== "navigate") {
      const tab = ports.port.snapshot().tabs.find((entry) => entry.id === currentTabId) ?? null;
      if (tab === null) {
        run = failStep(run, step, "The tab it was using was closed.", "tab-unavailable", ports.now());
        ports.publish(run);
        return stop("tab-unavailable");
      }
      if (!originAllowed(tab.url, workflow.contextPolicy.allowedOrigins)) {
        run = failStep(
          run,
          step,
          "The tab had moved to a site this workflow is not allowed to use.",
          "origin-refused",
          ports.now()
        );
        ports.publish(run);
        return stop("origin-refused");
      }
    }

    if (!(await allowedToRun(workflow, step, currentTabId, ports))) {
      run = failStep(run, step, "You declined this step.", "approval-denied", ports.now());
      ports.publish(run);
      return stop("approval-denied");
    }

    const outcome = await runStep(workflow, step, currentTabId ?? "", ports, drafts);

    if (outcome.tabId !== undefined) currentTabId = outcome.tabId;

    if (!outcome.ok) {
      run = failStep(run, step, outcome.detail, outcome.errorCode, ports.now());
      ports.publish(run);
      return stop(outcome.errorCode ?? "tool-failed");
    }

    // Recomputed after anything that changed the gathered set, so the summary a
    // person reads is always of everything collected so far.
    if (step.action === "extract" || step.action === "transform") {
      extraction =
        workflow.outputSchema === null ? null : collectRows(workflow.outputSchema, drafts);
      if (extraction !== null) run = { ...run, extraction: extraction.summary };
    }

    if (step.action === "artifact" && extraction !== null) {
      for (const summary of writeArtifacts(workflow, extraction, artifacts)) {
        run = { ...run, artifacts: [...run.artifacts, summary] };
      }
    }

    run = withStep(run, step.id, (current) => ({
      ...current,
      status: "done",
      detail: outcome.detail,
      finishedAt: ports.now()
    }));
    ports.publish(run);
  }

  await closeOwnTabs(ports);

  run = { ...finishRun(run, "done", ports.now()), note: summariseRun(run, extraction) };
  ports.publish(run);
  return { run, artifacts };
}

/**
 * Closes the tabs this run opened, and only those.
 *
 * A workflow that opens a tab every Friday would otherwise leave a drift of them
 * behind. `ownTabs` is exactly the set the run created - the session keeps it
 * apart from the user's grants for this reason - so tidying up cannot reach a
 * tab somebody was reading. Failures are ignored: a tab that would not close is
 * not a reason to report a completed run as failed.
 */
async function closeOwnTabs(ports: WorkflowRunnerPorts): Promise<void> {
  for (const tabId of [...ports.session.ownTabs()]) {
    try {
      await runNamedBrowserTool(
        ports.port,
        ports.session,
        "close_tab",
        { tabId },
        ports.toolOptions ?? {}
      );
    } catch {
      // Nothing further to try, and nothing depends on it having worked.
    }
  }
}

function failStep(
  run: WorkflowRun,
  step: WorkflowStep,
  detail: string,
  errorCode: WorkflowErrorCode | null,
  at: number
): WorkflowRun {
  return withStep(run, step.id, (current: WorkflowRunStep) => ({
    ...current,
    status: "failed",
    detail,
    errorCode,
    finishedAt: at
  }));
}

/**
 * Asks the user, when this step or this workflow's policy says to.
 *
 * Two sources, either of which is enough. The step's own flag is set by the
 * shape of the action - every page-changing step carries it - and the policy
 * adds the classes the user chose not to waive. A step needing neither runs
 * without asking; a `navigate` step still meets the browser tool's own gate
 * afterwards, which is why nothing here has to remember to add one.
 */
async function allowedToRun(
  workflow: WorkflowTemplate,
  step: WorkflowStep,
  tabId: string | null,
  ports: WorkflowRunnerPorts
): Promise<boolean> {
  const byPolicy =
    step.action === "navigate" && requiresApprovalFor(workflow.approvalPolicy, "navigation");

  if (!step.requiresApproval && !byPolicy) return true;

  return ports.session.approve(
    step.action,
    `${workflow.name} wants to ${step.title.toLowerCase()}`,
    "This workflow stops for your say-so before a step like this one.",
    tabId
  );
}

async function runStep(
  workflow: WorkflowTemplate,
  step: WorkflowStep,
  tabId: string,
  ports: WorkflowRunnerPorts,
  drafts: RowDraft[]
): Promise<StepOutcome> {
  const call = (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> =>
    runNamedBrowserTool(ports.port, ports.session, name, args, ports.toolOptions ?? {}).then(
      (result) => ({ text: result.text, isError: result.isError })
    );

  switch (step.action) {
    case "read": {
      const result = await call("read_page", { tabId });
      return result.isError
        ? { ok: false, detail: "The page would not answer.", errorCode: "page-unreadable" }
        : { ok: true, detail: "Read the page.", errorCode: null };
    }

    case "navigate": {
      if (step.url === null) {
        return { ok: false, detail: "This step named no address.", errorCode: "tool-failed" };
      }

      /*
       * A workflow allowed its own tab gets one rather than taking over
       * whichever tab happened to be first. Steering a tab the user is reading
       * out from under them is not something a scheduled run should ever do, and
       * "it was the tab you passed in" is no defence when the panel passed all
       * of them.
       */
      if (workflow.contextPolicy.allowOpenedTabs && !ports.session.ownTabs().has(tabId)) {
        const before = new Set(ports.session.ownTabs());
        const opened = await call("open_tab", { url: step.url, pane: "primary" });

        if (opened.isError) {
          return {
            ok: false,
            detail: "The browser would not open a tab for this.",
            errorCode: "tool-failed"
          };
        }

        // `open_tab` grants what it opened, so the run's own set is where the
        // new id appears. Read back rather than parsed out of the reply.
        const fresh = [...ports.session.ownTabs()].find((id) => !before.has(id)) ?? null;
        if (fresh === null) {
          return { ok: false, detail: "That tab did not stay open.", errorCode: "tab-unavailable" };
        }

        return { ok: true, detail: "Opened the page in its own tab.", errorCode: null, tabId: fresh };
      }

      const result = await call("navigate_tab", { tabId, url: step.url });
      if (result.isError) {
        return {
          ok: false,
          detail: "The browser did not go there.",
          errorCode: "tool-failed"
        };
      }
      return { ok: true, detail: "Opened the address.", errorCode: null, tabId };
    }

    case "wait": {
      const wanted = step.targetDescription;
      const result = await call("wait_for", {
        tabId,
        until: wanted === null ? "idle" : "text",
        ...(wanted === null ? {} : { text: wanted }),
        timeoutMs: step.timeoutMs > 0 ? step.timeoutMs : DEFAULT_WAIT_MS
      });

      return result.isError
        ? { ok: false, detail: "The page did not settle in time.", errorCode: "timed-out" }
        : { ok: true, detail: "Waited for the page.", errorCode: null };
    }

    case "scroll": {
      const result = await call("act", {
        tabId,
        steps: [{ kind: "scroll", direction: "down", amount: SCROLL_AMOUNT }]
      });
      return result.isError
        ? { ok: false, detail: "The page would not scroll.", errorCode: "tool-failed" }
        : { ok: true, detail: "Scrolled down.", errorCode: null };
    }

    case "extract":
      return extractInto(workflow, tabId, ports, drafts);

    case "transform":
      return { ok: true, detail: "Rebuilt the dataset from everything gathered.", errorCode: null };

    case "artifact":
      return { ok: true, detail: "Wrote the results out.", errorCode: null };

    default:
      return actOnTarget(step, tabId, ports, call);
  }
}

/**
 * Clicks, types, fills, or selects, having first found what to act on.
 *
 * The snapshot is taken through the tool front door so the capture is subject to
 * the same grant check as everything else, and then read back out of the
 * session's own registry - which is where the executor put it - so the nodes
 * arrive as values rather than as text this module would have to parse.
 */
async function actOnTarget(
  step: WorkflowStep,
  tabId: string,
  ports: WorkflowRunnerPorts,
  call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>
): Promise<StepOutcome> {
  if (step.targetDescription === null) {
    return { ok: false, detail: "This step did not say what to act on.", errorCode: "target-not-found" };
  }

  const captured = await call("snapshot", { tabId });
  if (captured.isError) {
    return { ok: false, detail: "The page would not answer.", errorCode: "page-unreadable" };
  }

  const snapshot = ports.session.snapshots.current(tabId, ports.port.generationFor(tabId));
  if (snapshot === null) {
    return { ok: false, detail: "The page changed while it was being read.", errorCode: "page-unreadable" };
  }

  const resolution = resolveTarget(snapshot.nodes, step.targetDescription);
  if (resolution.kind === "none") {
    return {
      ok: false,
      detail: "The page did not have what this step was looking for.",
      errorCode: "target-not-found"
    };
  }
  if (resolution.kind === "ambiguous") {
    return {
      ok: false,
      detail: `The page offered ${resolution.count} things matching this step, so it stopped rather than guess.`,
      errorCode: "target-ambiguous"
    };
  }

  const ref = resolution.node.ref;
  const text = step.inputTemplate ?? "";

  const actStep =
    step.action === "type" || step.action === "fill"
      ? { kind: step.action, ref, text }
      : { kind: step.action === "select" ? "select" : "click", ref };

  const result = await call("act", { tabId, steps: [actStep] });
  if (result.isError) {
    return { ok: false, detail: "The browser did not complete the action.", errorCode: "tool-failed" };
  }

  return { ok: true, detail: `Acted on ${resolution.node.role} "${resolution.node.name}".`, errorCode: null };
}

/**
 * Reads the repeated rows on the page into the gathered set.
 *
 * Cells are mapped to columns by position, which is what the page actually
 * offers: a table row is an ordered set of cells and naming them is the schema's
 * job, not this scan's. A row's own link fills a `url` column when the schema
 * declared one, because the link belonging to a row is the one piece of
 * provenance a positional mapping would otherwise lose.
 */
async function extractInto(
  workflow: WorkflowTemplate,
  tabId: string,
  ports: WorkflowRunnerPorts,
  drafts: RowDraft[]
): Promise<StepOutcome> {
  const schema = workflow.outputSchema;
  if (schema === null) {
    return { ok: false, detail: "This workflow has no columns set up.", errorCode: "no-columns" };
  }

  const read = await readPageRows(ports.port, ports.session, tabId);
  if (!read.ok) {
    return { ok: false, detail: "The page would not answer.", errorCode: "page-unreadable" };
  }

  const tab = ports.port.snapshot().tabs.find((entry) => entry.id === tabId) ?? null;
  const sourceUrl = tab?.url ?? null;
  const generation = ports.port.generationFor(tabId);
  const capturedAt = ports.now();

  let added = 0;
  for (const row of read.rows.rows) {
    if (drafts.length >= schema.rowLimit) break;

    const values: Record<string, unknown> = {};
    schema.columns.forEach((column, index) => {
      values[column.id] = column.type === "url" && row.url !== null ? row.url : row.cells[index];
    });

    drafts.push({
      rowId: `row-${drafts.length + 1}`,
      values,
      evidence:
        sourceUrl === null
          ? []
          : [
              {
                sourceTabId: tabId,
                sourceUrl,
                pageGeneration: generation,
                locatorDescription: "a repeated row on the page",
                quotedText: row.cells[0] ?? null,
                capturedAt
              }
            ]
    });
    added += 1;
  }

  return {
    ok: true,
    detail: `Read ${added} row${added === 1 ? "" : "s"} from the page.`,
    errorCode: null
  };
}

/**
 * Serialises the gathered dataset into the formats the workflow asked for.
 *
 * A workflow whose output policy is `none` produces nothing, which is the
 * honest result for one that was only meant to look at something. The character
 * cap is applied per artifact, so one enormous dataset cannot fill memory
 * through the side door of being asked for in three formats.
 */
function writeArtifacts(
  workflow: WorkflowTemplate,
  extraction: ExtractionResult,
  into: Map<string, string>
): readonly WorkflowArtifactSummary[] {
  if (workflow.outputPolicy.kind === "none") return [];

  const wanted: readonly { readonly kind: "csv" | "json" | "markdown"; readonly body: string }[] = [
    { kind: "csv", body: toCsv(extraction) },
    { kind: "json", body: toJson(extraction) },
    { kind: "markdown", body: toMarkdown(extraction) }
  ];

  const summaries: WorkflowArtifactSummary[] = [];

  for (const entry of wanted.slice(0, Math.max(0, workflow.outputPolicy.maxArtifacts))) {
    const body = entry.body.slice(0, workflow.outputPolicy.maxArtifactChars);
    const id = `${workflow.id}-${into.size + 1}-${entry.kind}`;
    into.set(id, body);

    summaries.push({
      id,
      kind: entry.kind,
      label: `${workflow.name}.${entry.kind === "markdown" ? "md" : entry.kind}`,
      chars: body.length,
      rowCount: extraction.summary.total
    });
  }

  return summaries;
}

function summariseRun(run: WorkflowRun, extraction: ExtractionResult | null): string {
  if (extraction !== null) {
    const { summary } = extraction;
    return `${summary.total} row${summary.total === 1 ? "" : "s"}, ${summary.accepted} valid.`;
  }

  const done = run.steps.filter((step) => step.status === "done").length;
  return `${done} step${done === 1 ? "" : "s"} completed.`;
}
