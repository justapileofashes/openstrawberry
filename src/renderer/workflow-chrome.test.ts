import { describe, expect, it } from "vitest";
import {
  buildWorkflowDraft,
  describeArmOutcome,
  describeNextRun,
  describeReach,
  describeRun,
  describeStatus,
  emptyWorkflowForm,
  isRunLive,
  parseColumns,
  previewAuthority,
  WorkflowFormError,
  type WorkflowForm
} from "./workflow-chrome.js";
import {
  createWorkflow,
  requiresApprovalFor,
  summariseWorkflow,
  type WorkflowSummary
} from "../shared/workflows.js";
import { createRun, type WorkflowRun } from "../shared/workflow-runs.js";

function summary(overrides: Partial<WorkflowSummary> = {}): WorkflowSummary {
  return {
    id: "workflow-1",
    name: "Invoice sweep",
    version: 1,
    status: "draft",
    stepCount: 3,
    originCount: 1,
    scheduleKind: null,
    canAct: false,
    sendsPageTextToProvider: false,
    memoryCount: 0,
    lastRunAt: null,
    ...overrides
  };
}

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    ...createRun({
      id: "wrun-1",
      workflowId: "workflow-1",
      workflowVersion: 1,
      workflowName: "Invoice sweep",
      trigger: "manual",
      stepTitles: []
    }),
    ...overrides
  };
}

function form(overrides: Partial<WorkflowForm> = {}): WorkflowForm {
  return {
    ...emptyWorkflowForm(),
    name: "Invoice sweep",
    address: "https://shop.example.com/orders",
    columns: "Product, Price",
    ...overrides
  };
}

describe("status wording", () => {
  it("distinguishes armed from armed-and-scheduled", () => {
    expect(describeStatus(summary({ status: "enabled" }))).toBe("Armed, runs when you start it");
    expect(describeStatus(summary({ status: "enabled", scheduleKind: "weekly" }))).toBe(
      "Armed and scheduled"
    );
  });

  it("says a draft is not armed", () => {
    expect(describeStatus(summary())).toContain("not armed");
  });
});

describe("reach wording", () => {
  /*
   * Reading four sites and changing four sites are very different permissions.
   * A row that listed the sites without saying which would invite the reader to
   * assume the safer one.
   */
  it("leads with whether it can act", () => {
    expect(describeReach(summary())).toBe("Reads 1 site");
    expect(describeReach(summary({ canAct: true, originCount: 2 }))).toBe(
      "Reads and changes 2 sites"
    );
  });

  it("says when page text leaves the machine", () => {
    expect(describeReach(summary({ sendsPageTextToProvider: true }))).toContain(
      "sends page text to your provider"
    );
  });
});

describe("next run wording", () => {
  const now = 1_700_000_000_000;

  it("says nothing when nothing is armed", () => {
    expect(describeNextRun(null, now)).toBeNull();
  });

  it("counts in the largest unit that still reads naturally", () => {
    expect(describeNextRun(now + 5 * 60_000, now)).toBe("Next run: in 5 minutes");
    expect(describeNextRun(now + 3 * 60 * 60_000, now)).toBe("Next run: in 3 hours");
    expect(describeNextRun(now + 4 * 24 * 60 * 60_000, now)).toBe("Next run: in 4 days");
  });

  it("says a moment already past is due now", () => {
    expect(describeNextRun(now - 1000, now)).toBe("Next run: due now");
  });
});

describe("run wording", () => {
  it("leads with why a run stopped", () => {
    expect(describeRun(run({ status: "failed", errorCode: "target-ambiguous" }))).toContain(
      "more than one thing"
    );
  });

  /*
   * A partial result stays partial in the panel too. "Done" over a dataset with
   * holes in it is the failure a reader cannot catch.
   */
  it("reports a partial dataset as partial", () => {
    const sentence = describeRun(
      run({
        status: "done",
        extraction: {
          total: 182,
          accepted: 169,
          flagged: 13,
          rejected: 0,
          duplicates: 4,
          missingRequired: 9,
          truncated: false
        }
      })
    );

    expect(sentence).toContain("182 rows");
    expect(sentence).toContain("169 valid");
    expect(sentence).toContain("9 incomplete");
    expect(sentence).toContain("4 duplicate");
  });

  it("explains a missed run rather than showing it as a failure", () => {
    expect(describeRun(run({ status: "missed", note: "Skipped: busy." }))).toBe("Skipped: busy.");
  });

  it("knows which runs can still be stopped", () => {
    expect(isRunLive(run({ status: "running" }))).toBe(true);
    expect(isRunLive(run({ status: "awaiting-approval" }))).toBe(true);
    expect(isRunLive(run({ status: "done" }))).toBe(false);
  });
});

describe("columns", () => {
  it("derives an id from the label", () => {
    expect(parseColumns("Product Name, Unit Price")).toEqual([
      { id: "product-name", label: "Product Name" },
      { id: "unit-price", label: "Unit Price" }
    ]);
  });

  it("drops blanks and repeats rather than making an unusable schema", () => {
    expect(parseColumns("Price, , Price,   ")).toEqual([{ id: "price", label: "Price" }]);
  });

  it("drops a label with nothing an id could be made from", () => {
    expect(parseColumns("!!!")).toEqual([]);
  });
});

describe("building a draft", () => {
  it("makes the address the whole of the grant", () => {
    const draft = buildWorkflowDraft(form());
    expect(draft.contextPolicy?.allowedOrigins).toEqual(["https://shop.example.com"]);
  });

  it("produces a workflow the shared model accepts", () => {
    const workflow = createWorkflow({ id: "workflow-1", draft: buildWorkflowDraft(form()) });
    expect(workflow.procedure).toHaveLength(4);
    expect(workflow.outputSchema?.columns).toHaveLength(2);
  });

  it("waives nothing by default, so navigation stops to ask", () => {
    expect(buildWorkflowDraft(form()).approvalPolicy?.waived).toEqual([]);
  });

  /*
   * The one waiver this form offers, and the reason it is safe to offer: it
   * covers opening the page the user themselves named, and nothing else. The
   * classes that leave the browsing session are refused by the shared model
   * whatever a form asks for.
   */
  it("waives only navigation when the user asks for unattended running", () => {
    expect(buildWorkflowDraft(form({ unattended: true })).approvalPolicy?.waived).toEqual([
      "navigation"
    ]);
  });

  it("gives the workflow its own tab rather than borrowing one", () => {
    expect(buildWorkflowDraft(form()).contextPolicy?.allowOpenedTabs).toBe(true);
    expect(buildWorkflowDraft(form()).contextPolicy?.maxTabs).toBe(1);
  });

  it("still gates everything else on an unattended workflow", () => {
    const workflow = createWorkflow({
      id: "workflow-1",
      draft: buildWorkflowDraft(form({ unattended: true }))
    });

    for (const actionClass of ["submission", "external-message", "account-change"] as const) {
      expect(requiresApprovalFor(workflow.approvalPolicy, actionClass)).toBe(true);
    }
  });
});

describe("the review sentence", () => {
  /*
   * Built from the workflow the form would produce, not written beside it, so it
   * cannot describe something other than what gets armed.
   */
  it("names the site and what stops to ask", () => {
    const sentence = previewAuthority(form()) ?? "";
    expect(sentence).toContain("https://shop.example.com");
    expect(sentence).toContain("No page text leaves this machine.");
    expect(sentence).toContain("navigation");
  });

  it("stops promising a navigation gate once it is waived", () => {
    const sentence = previewAuthority(form({ unattended: true })) ?? "";
    expect(sentence).not.toContain("before navigation");
    expect(sentence).toContain("external message");
  });

  it("has nothing to describe until the form is usable", () => {
    expect(previewAuthority(form({ address: "" }))).toBeNull();
    expect(previewAuthority(form({ name: "" }))).toBeNull();
  });

  it("does not send page text to a provider", () => {
    expect(buildWorkflowDraft(form()).contextPolicy?.allowPageTextToProvider).toBe(false);
  });

  it("refuses a workflow with no name", () => {
    expect(() => buildWorkflowDraft(form({ name: "   " }))).toThrow(WorkflowFormError);
  });

  it("refuses an address that is not a web address", () => {
    expect(() => buildWorkflowDraft(form({ address: "file:///etc/passwd" }))).toThrow(
      WorkflowFormError
    );
    expect(() => buildWorkflowDraft(form({ address: "not a url" }))).toThrow(WorkflowFormError);
  });

  it("refuses an extraction with no columns", () => {
    expect(() => buildWorkflowDraft(form({ columns: "  " }))).toThrow(WorkflowFormError);
  });

  it("needs no columns for a read-only workflow", () => {
    const draft = buildWorkflowDraft(form({ shape: "read", columns: "" }));
    expect(draft.outputSchema).toBeNull();
    expect(draft.outputPolicy?.kind).toBe("none");
  });

  it("carries a weekly schedule when one was asked for", () => {
    const draft = buildWorkflowDraft(form({ weekly: true, weekday: 5, minuteOfDay: 540 }));
    expect(draft.schedule?.kind).toBe("weekly");
  });

  /*
   * The whole point of deriving the origin from the address: a navigate step
   * outside the grant is refused at construction, and this form cannot produce
   * one because both come from the same field.
   */
  it("produces a navigate step inside its own grant", () => {
    const workflow = createWorkflow({ id: "workflow-1", draft: buildWorkflowDraft(form()) });
    expect(summariseWorkflow({
      workflow,
      status: "draft",
      createdAt: 0,
      updatedAt: 0,
      lastRunAt: null
    }).originCount).toBe(1);
  });
});

describe("arming refusals", () => {
  it("explains a stale version rather than doing nothing", () => {
    expect(describeArmOutcome("stale-version")).toContain("changed while you were reading it");
  });

  it("says nothing when the arming worked", () => {
    expect(describeArmOutcome("armed")).toBeNull();
    expect(describeArmOutcome("paused")).toBeNull();
  });
});
