import { describe, expect, it } from "vitest";
import { IpcValidationError } from "./ipc-validation.js";
import {
  createWorkflow,
  describeAuthority,
  emptyWorkflowState,
  MAX_WORKFLOW_STEPS,
  MIN_INTERVAL_MINUTES,
  nextRunAfter,
  parseWorkflowDraftPayload,
  parseWorkflowEnablePayload,
  parseWorkflows,
  rememberCorrection,
  requiresApprovalFor,
  reviseWorkflow,
  summariseWorkflow,
  toWorkflowOrigin,
  WORKFLOW_STATE_VERSION,
  workflowText,
  WorkflowError,
  type WorkflowDraft,
  type WorkflowRecord,
  type WorkflowStepDraft,
  type WorkflowTemplate
} from "./workflows.js";

function step(overrides: Partial<WorkflowStepDraft> = {}): WorkflowStepDraft {
  return { id: "step-1", title: "Read the invoice table", action: "read", ...overrides };
}

function draft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return { name: "Weekly invoice sweep", procedure: [step()], ...overrides };
}

function build(overrides: Partial<WorkflowDraft> = {}): WorkflowTemplate {
  return createWorkflow({ id: "workflow-1", draft: draft(overrides) });
}

function record(workflow: WorkflowTemplate): WorkflowRecord {
  return { workflow, status: "draft", createdAt: 10, updatedAt: 10, lastRunAt: null };
}

describe("procedure construction", () => {
  it("refuses a workflow with no steps", () => {
    expect(() => build({ procedure: [] })).toThrow(WorkflowError);
  });

  it("refuses a procedure past the reviewable bound", () => {
    const procedure = Array.from({ length: MAX_WORKFLOW_STEPS + 1 }, (_unused, index) =>
      step({ id: `step-${index}` })
    );
    expect(() => build({ procedure })).toThrow(WorkflowError);
  });

  it("refuses duplicate step ids", () => {
    expect(() => build({ procedure: [step(), step()] })).toThrow(WorkflowError);
  });

  it("refuses a workflow whose name is only characters that do not display", () => {
    expect(() => build({ name: "‮‏" })).toThrow(WorkflowError);
  });

  it("keeps a step that only reads unapproved when the author said so", () => {
    const workflow = build({ procedure: [step({ action: "read" })] });
    expect(workflow.procedure[0]?.requiresApproval).toBe(false);
  });

  /*
   * The central claim of the step normaliser. A recorded click is the thing a
   * teach-mode recording is most likely to contain and the thing least safe to
   * replay unattended, so the flag is set by the shape rather than by whoever
   * built the draft.
   */
  it("gates every step that changes a page, whatever the draft asked for", () => {
    for (const action of ["click", "type", "fill", "select"] as const) {
      const workflow = build({
        procedure: [step({ action, requiresApproval: false })]
      });
      expect(workflow.procedure[0]?.requiresApproval).toBe(true);
    }
  });

  it("stores no selector, xpath, or coordinate field", () => {
    const workflow = build({
      procedure: [step({ targetHint: "the second table", targetDescription: "Invoices" })]
    });

    const keys = Object.keys(workflow.procedure[0] as object);
    expect(keys).not.toContain("selector");
    expect(keys).not.toContain("xpath");
    expect(keys).not.toContain("coordinate");
  });

  it("strips bidi overrides from stored text", () => {
    expect(workflowText("Pay ‮sllib‬ now", 100)).toBe("Pay sllib now");
  });
});

describe("origins", () => {
  it("reduces an address to a bare origin", () => {
    expect(toWorkflowOrigin("https://shop.example.com/orders?page=2")).toBe(
      "https://shop.example.com"
    );
  });

  it("refuses a scheme the browser would not navigate to", () => {
    expect(toWorkflowOrigin("file:///etc/passwd")).toBeNull();
    expect(toWorkflowOrigin("javascript:alert(1)")).toBeNull();
    expect(toWorkflowOrigin("data:text/html,x")).toBeNull();
  });

  it("refuses an address carrying credentials", () => {
    expect(toWorkflowOrigin("https://user:secret@example.com")).toBeNull();
  });

  it("deduplicates origins that reduce to the same grant", () => {
    const workflow = build({
      contextPolicy: {
        allowedOrigins: ["https://example.com/a", "https://example.com/b", "ftp://example.com"]
      }
    });
    expect(workflow.contextPolicy.allowedOrigins).toEqual(["https://example.com"]);
  });

  it("grants nothing when the author stated no context policy", () => {
    const workflow = build();
    expect(workflow.contextPolicy.allowedOrigins).toEqual([]);
    expect(workflow.contextPolicy.allowOpenedTabs).toBe(false);
    expect(workflow.contextPolicy.allowPageTextToProvider).toBe(false);
    expect(workflow.contextPolicy.allowScreenshots).toBe(false);
  });
});

describe("approval policy", () => {
  it("gates every class when nothing was waived", () => {
    const workflow = build();
    expect(requiresApprovalFor(workflow.approvalPolicy, "submission")).toBe(true);
    expect(requiresApprovalFor(workflow.approvalPolicy, "navigation")).toBe(true);
    expect(requiresApprovalFor(workflow.approvalPolicy, "download")).toBe(true);
  });

  it("honours a narrow waiver", () => {
    const workflow = build({ approvalPolicy: { waived: ["navigation"] } });
    expect(requiresApprovalFor(workflow.approvalPolicy, "navigation")).toBe(false);
    expect(requiresApprovalFor(workflow.approvalPolicy, "submission")).toBe(true);
  });

  it("refuses to waive what leaves the browsing session", () => {
    const workflow = build({
      approvalPolicy: { waived: ["external-message", "account-change", "download"] }
    });

    expect(workflow.approvalPolicy.waived).toEqual(["download"]);
    expect(requiresApprovalFor(workflow.approvalPolicy, "external-message")).toBe(true);
    expect(requiresApprovalFor(workflow.approvalPolicy, "account-change")).toBe(true);
  });

  it("drops a waiver this build does not understand", () => {
    const workflow = build({
      approvalPolicy: { waived: ["everything"] as never }
    });
    expect(workflow.approvalPolicy.waived).toEqual([]);
  });
});

describe("schedules", () => {
  it("refuses a timezone this system cannot resolve", () => {
    expect(() =>
      build({
        schedule: {
          kind: "weekly",
          timezone: "Mars/Olympus",
          weekdays: [5],
          minuteOfDay: 540,
          missedRunPolicy: "skip"
        }
      })
    ).toThrow(WorkflowError);
  });

  it("refuses an interval fast enough to be monitoring", () => {
    expect(() =>
      build({
        schedule: {
          kind: "interval",
          timezone: "Europe/Berlin",
          intervalMinutes: MIN_INTERVAL_MINUTES - 1,
          missedRunPolicy: "skip"
        }
      })
    ).toThrow(WorkflowError);
  });

  it("refuses a weekly schedule naming no day", () => {
    expect(() =>
      build({
        schedule: {
          kind: "weekly",
          timezone: "Europe/Berlin",
          weekdays: [],
          minuteOfDay: 540,
          missedRunPolicy: "skip"
        }
      })
    ).toThrow(WorkflowError);
  });

  it("refuses a weekly schedule naming no time of day", () => {
    expect(() =>
      build({
        schedule: {
          kind: "weekly",
          timezone: "Europe/Berlin",
          weekdays: [5],
          minuteOfDay: 24 * 60,
          missedRunPolicy: "skip"
        }
      })
    ).toThrow(WorkflowError);
  });

  it("keeps a valid weekly schedule, sorted and deduplicated", () => {
    const workflow = build({
      schedule: {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [5, 1, 5],
        minuteOfDay: 540,
        missedRunPolicy: "run-once-after-start"
      }
    });

    expect(workflow.schedule).toEqual({
      kind: "weekly",
      timezone: "Europe/Berlin",
      weekdays: [1, 5],
      minuteOfDay: 540,
      missedRunPolicy: "run-once-after-start"
    });
  });
});

describe("scheduling arithmetic", () => {
  /** 2025-06-02 is a Monday. Berlin is on summer time, UTC+2. */
  const mondayNoonUtc = Date.UTC(2025, 5, 2, 12, 0);

  it("finds the next weekly moment in the schedule's own zone", () => {
    const at = nextRunAfter(
      {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [5],
        minuteOfDay: 540,
        missedRunPolicy: "skip"
      },
      mondayNoonUtc
    );

    // Friday 09:00 in Berlin is 07:00 UTC while summer time is in force.
    expect(at).toBe(Date.UTC(2025, 5, 6, 7, 0));
  });

  it("rolls to next week when today's moment has passed", () => {
    const mondayEvening = Date.UTC(2025, 5, 2, 20, 0);
    const at = nextRunAfter(
      {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [1],
        minuteOfDay: 540,
        missedRunPolicy: "skip"
      },
      mondayEvening
    );

    expect(at).toBe(Date.UTC(2025, 5, 9, 7, 0));
  });

  /*
   * The reason the zone is stored rather than derived. A schedule set for 09:00
   * in Berlin means 09:00 in Berlin in January too, when the offset is one hour
   * rather than two.
   */
  it("keeps the local hour across a daylight-saving change", () => {
    const winter = nextRunAfter(
      {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [1],
        minuteOfDay: 540,
        missedRunPolicy: "skip"
      },
      Date.UTC(2025, 0, 1, 0, 0)
    );

    // 09:00 Berlin in winter is 08:00 UTC, an hour later than in summer.
    expect(winter).toBe(Date.UTC(2025, 0, 6, 8, 0));
  });

  it("adds the interval for a recurring schedule", () => {
    const at = nextRunAfter(
      {
        kind: "interval",
        timezone: "UTC",
        intervalMinutes: 30,
        missedRunPolicy: "skip"
      },
      mondayNoonUtc
    );

    expect(at).toBe(mondayNoonUtc + 30 * 60_000);
  });

  it("reports a spent one-off as never firing again", () => {
    const schedule = {
      kind: "once" as const,
      timezone: "UTC",
      runAt: mondayNoonUtc,
      missedRunPolicy: "skip" as const
    };

    expect(nextRunAfter(schedule, mondayNoonUtc - 1)).toBe(mondayNoonUtc);
    expect(nextRunAfter(schedule, mondayNoonUtc + 1)).toBeNull();
  });

  it("handles a schedule naming every day", () => {
    const at = nextRunAfter(
      {
        kind: "weekly",
        timezone: "UTC",
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        minuteOfDay: 0,
        missedRunPolicy: "skip"
      },
      mondayNoonUtc
    );

    expect(at).toBe(Date.UTC(2025, 5, 3, 0, 0));
  });
});

describe("navigate steps", () => {
  /*
   * The origin policy is a statement about the whole workflow, so a step that
   * would leave it is refused when the workflow is built rather than when it
   * runs. A reviewer reading the origins has read every address in it.
   */
  it("refuses a step that goes outside the workflow's own grant", () => {
    expect(() =>
      build({
        procedure: [
          step({ action: "navigate", title: "Open it", url: "https://elsewhere.example/x" })
        ],
        contextPolicy: { allowedOrigins: ["https://example.com"] }
      })
    ).toThrow(WorkflowError);
  });

  it("accepts a step inside the grant", () => {
    const workflow = build({
      procedure: [
        step({ action: "navigate", title: "Open it", url: "https://example.com/orders" })
      ],
      contextPolicy: { allowedOrigins: ["https://example.com"] }
    });

    expect(workflow.procedure[0]?.url).toBe("https://example.com/orders");
  });

  it("refuses a navigate step naming no address at all", () => {
    expect(() => build({ procedure: [step({ action: "navigate", title: "Open it" })] })).toThrow(
      WorkflowError
    );
  });

  it("carries no address on a step that does not navigate", () => {
    expect(build().procedure[0]?.url).toBeNull();
  });
});

describe("versioning", () => {
  it("increments the version and leaves the previous template untouched", () => {
    const first = build({ contextPolicy: { allowedOrigins: ["https://example.com"] } });
    const second = reviseWorkflow(first, draft({ name: "Renamed" }));

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.id).toBe(first.id);
    expect(second.name).toBe("Renamed");
    // The authority the first version carried is not reachable from the second.
    expect(first.contextPolicy.allowedOrigins).toEqual(["https://example.com"]);
    expect(second.contextPolicy.allowedOrigins).toEqual([]);
  });

  it("makes a correction a new version rather than an edit", () => {
    const first = build();
    const second = rememberCorrection(first, {
      id: "memory-1",
      kind: "target-clarification",
      statement: "Use the second table, not the first.",
      sourceRunId: null,
      approvedAt: 100
    });

    expect(first.memory).toEqual([]);
    expect(second.version).toBe(2);
    expect(second.memory).toHaveLength(1);
  });
});

describe("description", () => {
  it("names the sites, the gates, and the standing caveat", () => {
    const workflow = build({
      procedure: [step(), step({ id: "step-2", action: "click", title: "Open the invoice" })],
      contextPolicy: {
        allowedOrigins: ["https://example.com", "https://shop.example.com"],
        allowOpenedTabs: true,
        maxTabs: 2
      },
      approvalPolicy: { waived: ["navigation"] },
      schedule: {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [5],
        minuteOfDay: 540,
        missedRunPolicy: "skip"
      }
    });

    const sentence = describeAuthority(workflow);

    expect(sentence).toContain("https://example.com");
    expect(sentence).toContain("https://shop.example.com");
    expect(sentence).toContain("open up to 2 tabs");
    expect(sentence).toContain("change pages");
    expect(sentence).toContain("No page text leaves this machine.");
    expect(sentence).toContain("submission");
    // Waived, so it must not be listed as something that stops to ask.
    expect(sentence).not.toContain("before navigation");
    expect(sentence).toContain("Friday at 09:00 Europe/Berlin");
    expect(sentence).toContain("while OpenStrawberry is open.");
  });

  it("says when page text will reach a provider", () => {
    const workflow = build({ contextPolicy: { allowPageTextToProvider: true } });
    expect(describeAuthority(workflow)).toContain(
      "Page text is sent to the configured model provider."
    );
  });

  it("derives whether a workflow can act from the steps themselves", () => {
    expect(summariseWorkflow(record(build())).canAct).toBe(false);
    expect(
      summariseWorkflow(record(build({ procedure: [step({ action: "click" })] }))).canAct
    ).toBe(true);
  });
});

describe("payload validation", () => {
  it("refuses a payload carrying a prototype-polluting key", () => {
    expect(() =>
      parseWorkflowDraftPayload(JSON.parse('{"__proto__":{"x":1},"name":"a","procedure":[]}'))
    ).toThrow(IpcValidationError);
  });

  it("refuses an action this build does not perform", () => {
    expect(() =>
      parseWorkflowDraftPayload({
        name: "a",
        procedure: [{ id: "step-1", title: "t", action: "execute-script" }]
      })
    ).toThrow(IpcValidationError);
  });

  it("refuses a step timeout outside the bounds", () => {
    expect(() =>
      parseWorkflowDraftPayload({
        name: "a",
        procedure: [{ id: "step-1", title: "t", action: "read", timeoutMs: 10_000_000 }]
      })
    ).toThrow(IpcValidationError);
  });

  it("refuses an enablement payload whose flag is not a boolean", () => {
    expect(() =>
      parseWorkflowEnablePayload({ workflowId: "workflow-1", reviewedVersion: 1, enabled: "yes" })
    ).toThrow(IpcValidationError);
  });

  it("requires the reviewed version, so arming cannot omit what was read", () => {
    expect(() =>
      parseWorkflowEnablePayload({ workflowId: "workflow-1", enabled: true })
    ).toThrow(IpcValidationError);
  });
});

describe("persisted state", () => {
  it("reads a file from another state version as no workflows", () => {
    const stored = { version: WORKFLOW_STATE_VERSION + 1, workflows: [record(build())] };
    expect(parseWorkflows(stored)).toEqual(emptyWorkflowState());
  });

  it("drops a second workflow claiming an id already seen", () => {
    const first = record(build());
    const stored = { version: WORKFLOW_STATE_VERSION, workflows: [first, first] };
    expect(parseWorkflows(stored).workflows).toHaveLength(1);
  });

  /*
   * The gate applied on the way out as well as in. These two cases are what a
   * hand-edited file would try, and both are cases where accepting the file
   * would arm authority no review ever granted.
   */
  it("re-applies the origin gate when reading a hand-edited file", () => {
    const workflow = build();
    const tampered = {
      version: WORKFLOW_STATE_VERSION,
      workflows: [
        {
          ...record(workflow),
          workflow: {
            ...workflow,
            contextPolicy: {
              ...workflow.contextPolicy,
              allowedOrigins: ["file:///", "https://example.com"]
            }
          }
        }
      ]
    };

    const restored = parseWorkflows(tampered).workflows[0];
    expect(restored?.workflow.contextPolicy.allowedOrigins).toEqual(["https://example.com"]);
  });

  it("re-applies the non-waivable rule when reading a hand-edited file", () => {
    const workflow = build();
    const tampered = {
      version: WORKFLOW_STATE_VERSION,
      workflows: [
        {
          ...record(workflow),
          workflow: {
            ...workflow,
            approvalPolicy: { waived: ["external-message"], allowRepeatedApprovalForSameStep: true }
          }
        }
      ]
    };

    const restored = parseWorkflows(tampered).workflows[0];
    expect(restored?.workflow.approvalPolicy.waived).toEqual([]);
    expect(
      requiresApprovalFor(restored?.workflow.approvalPolicy as never, "external-message")
    ).toBe(true);
  });

  it("reads an unknown status as a draft rather than as armed", () => {
    const stored = {
      version: WORKFLOW_STATE_VERSION,
      workflows: [{ ...record(build()), status: "running-forever" }]
    };
    expect(parseWorkflows(stored).workflows[0]?.status).toBe("draft");
  });

  it("keeps the stored version rather than resetting it on restore", () => {
    const workflow = reviseWorkflow(build(), draft({ name: "Second" }));
    const stored = { version: WORKFLOW_STATE_VERSION, workflows: [record(workflow)] };
    expect(parseWorkflows(stored).workflows[0]?.workflow.version).toBe(2);
  });
});
