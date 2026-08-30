/**
 * The runtime around a workflow: runs, gates, artifacts, and the clock.
 *
 * The timer is injected, so a weekly schedule is exercised by firing it rather
 * than by waiting for Friday.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { WorkflowManager } from "./workflow-manager.js";
import { WorkflowStore } from "./workflow-store.js";
import type { CipherPort } from "./secret-store.js";
import type { BrowserToolPort } from "./browser-tools.js";
import type { BrowserSnapshot, BrowserTabState } from "../shared/browser.js";
import type { WorkflowSnapshot } from "../shared/workflow-runs.js";
import type { WorkflowDraft } from "../shared/workflows.js";

const ORIGIN = "https://shop.example.com";

function bufferCipher(): CipherPort {
  const shift = 42;
  return {
    availability: () => "available",
    encrypt: (plaintext) =>
      Buffer.from([...Buffer.from(plaintext, "utf8")].map((byte) => byte ^ shift)),
    decrypt: (ciphertext) =>
      Buffer.from([...ciphertext].map((byte) => byte ^ shift)).toString("utf8")
  };
}

function tab(overrides: Partial<BrowserTabState> = {}): BrowserTabState {
  return {
    id: "tab-1",
    url: `${ORIGIN}/orders`,
    title: "Orders",
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    faviconUrl: null,
    isAudible: false,
    paneId: "primary",
    groupId: null,
    ...overrides
  };
}

const READABLE_PAGE = {
  title: "Orders",
  byline: "",
  site: "shop.example.com",
  blocks: Array.from({ length: 6 }, (_unused, index) => ({
    kind: "paragraph",
    text: `Sentence number ${index} with enough words in it to be prose rather than a caption.`
  }))
};

/**
 * A tab engine that really opens and closes, so the path where a workflow brings
 * its own tab is exercised rather than assumed.
 */
function browserPort(initial: readonly BrowserTabState[] = [tab()]): BrowserToolPort {
  let tabs = [...initial];
  let nextId = 100;

  const snapshot = (): BrowserSnapshot => ({
    tabs,
    panes: [
      { id: "primary", activeTabId: tabs[0]?.id ?? null },
      { id: "secondary", activeTabId: null }
    ],
    activePaneId: "primary",
    splitEnabled: false,
    groups: []
  });

  return {
    snapshot,
    createTab: (paneId, url) => {
      tabs = [...tabs, tab({ id: `tab-${nextId++}`, url, title: url, paneId })];
      return snapshot();
    },
    closeTab: (tabId) => {
      tabs = tabs.filter((entry) => entry.id !== tabId);
      return snapshot();
    },
    navigate: (tabId, address) => {
      tabs = tabs.map((entry) => (entry.id === tabId ? { ...entry, url: address } : entry));
      return snapshot();
    },
    goBack: snapshot,
    goForward: snapshot,
    reload: snapshot,
    generationFor: () => 0,
    viewportFor: () => ({ width: 1200, height: 800 }),
    contentsFor: (tabId) =>
      tabs.some((entry) => entry.id === tabId)
        ? {
            getURL: () => tabs.find((entry) => entry.id === tabId)?.url ?? "",
            getTitle: () => "Orders",
            executeJavaScript: (code: string) =>
              Promise.resolve(
                code.includes("MAX_ROWS")
                  ? { headers: [], rows: [{ cells: ["Widget", "$5.00"], url: null }] }
                  : code.includes("inViewport")
                    ? []
                    : code.includes("a[href]")
                      ? []
                      : READABLE_PAGE
              ),
            sendInputEvent: () => undefined,
            focus: () => undefined,
            capturePage: () => Promise.reject(new Error("no capture"))
          }
        : null
  };
}

function draft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    name: "Invoice sweep",
    procedure: [{ id: "step-1", title: "Read the orders", action: "read" }],
    contextPolicy: { allowedOrigins: [ORIGIN] },
    ...overrides
  };
}

let statePath = "";
let clock = 1_700_000_000_000;
let published: WorkflowSnapshot[] = [];
let timers: { readonly handler: () => void; readonly ms: number }[] = [];

beforeEach(() => {
  statePath = join(mkdtempSync(join(tmpdir(), "openstrawberry-wf-")), "workflows.enc");
  clock = 1_700_000_000_000;
  published = [];
  timers = [];
});

function build(port: BrowserToolPort = browserPort()): {
  readonly manager: WorkflowManager;
  readonly store: WorkflowStore;
} {
  const store = new WorkflowStore({ statePath, cipher: bufferCipher(), now: () => clock });

  const manager = new WorkflowManager({
    store,
    browser: port,
    publish: (snapshot) => published.push(snapshot),
    now: () => clock,
    toolOptions: { sleep: () => Promise.resolve(), settleTimeoutMs: 5 },
    setTimer: (handler, ms) => {
      timers.push({ handler, ms });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => undefined
  });

  return { manager, store };
}

/**
 * Lets the runner's awaits drain.
 *
 * Real macrotask turns rather than microtask flushes, because opening a tab goes
 * through the tool executor's settle wait, which is a timer however short it is
 * told to be. Bounded so a run that genuinely parks on a gate ends the wait
 * rather than hanging the suite.
 */
async function settle(manager?: WorkflowManager): Promise<void> {
  for (let pass = 0; pass < 60; pass += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    // A run that has finished, or one parked on a question, is as settled as it
    // is going to get. Waiting out the rest of the budget only slows the suite.
    if (manager === undefined) continue;
    const snapshot = manager.snapshot();
    if (snapshot.activeRunId === null || snapshot.pendingApproval !== null) return;
  }
}

describe("running", () => {
  it("records a completed run", async () => {
    const { manager, store } = build();
    const created = store.create(draft());

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    const snapshot = manager.snapshot();
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.runs[0]?.status).toBe("done");
    expect(snapshot.activeRunId).toBeNull();
  });

  it("freezes the version the run started under", async () => {
    const { manager, store } = build();
    const created = store.create(draft());

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);
    manager.revise(created.workflow.id, draft({ name: "Edited" }));

    expect(manager.snapshot().runs[0]?.workflowVersion).toBe(1);
    expect(store.get(created.workflow.id)?.workflow.version).toBe(2);
  });

  /*
   * Two runs would race for the same tabs and raise two questions about the same
   * browser, so the second request is refused rather than queued.
   */
  it("refuses a second run while one is going", () => {
    const { manager, store } = build();
    const created = store.create(draft());

    manager.start(created.workflow.id, ["tab-1"]);
    manager.start(created.workflow.id, ["tab-1"]);

    expect(manager.snapshot().runs).toHaveLength(1);
  });

  /*
   * Naming a tab is not authority. A tab showing a site the workflow was never
   * reviewed for is simply not passed on.
   */
  it("does not pass on a tab outside the workflow's origins", async () => {
    const { manager, store } = build(browserPort([tab({ url: "https://elsewhere.example/" })]));
    const created = store.create(draft());

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    const run = manager.snapshot().runs[0];
    expect(run?.status).toBe("failed");
    expect(run?.errorCode).toBe("tab-unavailable");
  });

  it("keeps a run's artifacts for the session", async () => {
    const { manager, store } = build();
    const created = store.create(
      draft({
        procedure: [
          { id: "step-1", title: "Read the rows", action: "extract" },
          { id: "step-2", title: "Write the file", action: "artifact" }
        ],
        outputPolicy: { kind: "file", maxArtifacts: 1, maxArtifactChars: 10_000 },
        outputSchema: {
          columns: [{ id: "product", label: "Product", type: "text" }],
          requireSourceUrl: false
        }
      })
    );

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    const run = manager.snapshot().runs[0];
    const artifact = run?.artifacts[0];
    expect(artifact).toBeDefined();
    expect(manager.artifactBody(run?.id ?? "", artifact?.id ?? "")).toContain("Widget");
  });

  it("has nothing to hand back for an artifact that is not there", () => {
    const { manager } = build();
    expect(manager.artifactBody("wrun-404", "nope")).toBeNull();
  });
});

describe("bringing its own tab", () => {
  const navigating = (extra: Partial<WorkflowDraft> = {}): WorkflowDraft =>
    draft({
      procedure: [
        { id: "step-1", title: "Open the page", action: "navigate", url: `${ORIGIN}/orders` },
        { id: "step-2", title: "Read it", action: "read" }
      ],
      contextPolicy: { allowedOrigins: [ORIGIN], allowOpenedTabs: true, maxTabs: 1 },
      ...extra
    });

  /*
   * The tab the user is reading is not the workflow's to steer. A run that
   * borrowed one would navigate it away, and at nine on a Friday nobody would be
   * there to see it happen.
   */
  it("does not touch the tab the user was on", async () => {
    const port = browserPort([tab({ id: "tab-1", url: "https://unrelated.example/reading" })]);
    const { manager, store } = build(port);
    const created = store.create(navigating({ approvalPolicy: { waived: ["navigation"] } }));

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    const userTab = port.snapshot().tabs.find((entry) => entry.id === "tab-1");
    expect(userTab?.url).toBe("https://unrelated.example/reading");
    expect(manager.snapshot().runs[0]?.status).toBe("done");
  });

  it("closes the tab it opened when it is finished", async () => {
    const port = browserPort([tab({ id: "tab-1", url: "https://unrelated.example/" })]);
    const { manager, store } = build(port);
    const created = store.create(navigating({ approvalPolicy: { waived: ["navigation"] } }));

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    expect(manager.snapshot().runs[0]?.status).toBe("done");
    expect(port.snapshot().tabs.map((entry) => entry.id)).toEqual(["tab-1"]);
  });

  it("runs on a schedule with no suitable tab open at all", async () => {
    const port = browserPort([tab({ id: "tab-1", url: "https://unrelated.example/" })]);
    const { manager, store } = build(port);
    const created = store.create(
      navigating({
        approvalPolicy: { waived: ["navigation"] },
        schedule: {
          kind: "weekly",
          timezone: "UTC",
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          minuteOfDay: 540,
          missedRunPolicy: "skip"
        }
      })
    );

    manager.setArmed(created.workflow.id, 1, true);
    clock = (manager.snapshot().nextRunAt ?? 0) + 1;
    timers.at(-1)?.handler();
    await settle(manager);

    const run = manager.snapshot().runs[0];
    expect(run?.trigger).toBe("schedule");
    expect(run?.status).toBe("done");
  });

  /*
   * The waiver is what makes unattended possible, and it must be the user's
   * doing. Without it the same workflow stops at its first step.
   */
  it("still stops to ask when nothing was waived", async () => {
    const { manager, store } = build();
    const created = store.create(navigating());

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    expect(manager.snapshot().pendingApproval).not.toBeNull();
    expect(manager.snapshot().runs[0]?.status).toBe("awaiting-approval");
  });

  it("completes without a single question when navigation is waived", async () => {
    const { manager, store } = build();
    const created = store.create(navigating({ approvalPolicy: { waived: ["navigation"] } }));

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    expect(manager.snapshot().pendingApproval).toBeNull();
    expect(manager.snapshot().runs[0]?.status).toBe("done");
  });
});

describe("the limits of a waiver", () => {
  /*
   * The two classes that leave the browsing session are stripped by the shared
   * model, so a workflow cannot be stored holding them however it was asked for.
   * Checked here as well because this is where a waiver turns into a real
   * unattended action.
   */
  it("cannot be given a waiver for anything that leaves the session", () => {
    const { store } = build();
    const created = store.create(
      draft({
        approvalPolicy: { waived: ["external-message", "account-change", "navigation"] }
      })
    );

    expect(created.workflow.approvalPolicy.waived).toEqual(["navigation"]);
  });

  it("keeps submitting a form gated even for a waived workflow", async () => {
    const { manager, store } = build();
    const created = store.create(
      draft({
        procedure: [
          { id: "step-1", title: "Press submit", action: "click", targetDescription: "Submit" }
        ],
        approvalPolicy: { waived: ["navigation", "page-interaction", "submission"] }
      })
    );

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    /*
     * The step's own gate fires first: every page-changing step carries one
     * regardless of policy. That is the layer that must not be waivable from
     * here, and it is why `submission` in the list above changes nothing.
     */
    expect(manager.snapshot().pendingApproval).not.toBeNull();
  });
});

describe("approvals", () => {
  it("ignores a decision naming the wrong approval", async () => {
    const { manager, store } = build();
    const created = store.create(
      draft({
        procedure: [
          { id: "step-1", title: "Press export", action: "click", targetDescription: "Export" }
        ]
      })
    );

    manager.start(created.workflow.id, ["tab-1"]);
    await settle(manager);

    const pending = manager.snapshot().pendingApproval;
    expect(pending).not.toBeNull();

    // A stale id must not answer the question that is actually on screen.
    manager.resolveApproval(pending?.runId ?? "", "wapproval-999-click", true);
    expect(manager.snapshot().pendingApproval).not.toBeNull();

    manager.resolveApproval(pending?.runId ?? "", pending?.id ?? "", false);
    await settle(manager);
    expect(manager.snapshot().pendingApproval).toBeNull();
  });
});

describe("scheduling", () => {
  const weekly = (): WorkflowDraft =>
    draft({
      schedule: {
        kind: "weekly",
        timezone: "Europe/Berlin",
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        minuteOfDay: 540,
        missedRunPolicy: "skip"
      }
    });

  it("arms no timer for a workflow nobody enabled", () => {
    const { store } = build();
    store.create(weekly());
    expect(timers).toHaveLength(0);
  });

  it("arms a timer once the workflow is armed", () => {
    const { manager, store } = build();
    const created = store.create(weekly());

    manager.setArmed(created.workflow.id, 1, true);

    expect(timers.length).toBeGreaterThan(0);
    expect(manager.snapshot().nextRunAt).not.toBeNull();
  });

  it("starts a run when the moment arrives", async () => {
    const { manager, store } = build();
    const created = store.create(weekly());
    manager.setArmed(created.workflow.id, 1, true);

    const due = manager.snapshot().nextRunAt ?? 0;
    clock = due + 1;
    timers.at(-1)?.handler();
    await settle(manager);

    const run = manager.snapshot().runs[0];
    expect(run?.trigger).toBe("schedule");
    expect(run?.status).toBe("done");
  });

  it("will not fire a workflow that was paused after the timer was set", async () => {
    const { manager, store } = build();
    const created = store.create(weekly());
    manager.setArmed(created.workflow.id, 1, true);

    const due = manager.snapshot().nextRunAt ?? 0;
    manager.setArmed(created.workflow.id, 1, false);

    clock = due + 1;
    timers.at(-1)?.handler();
    await settle(manager);

    expect(manager.snapshot().runs).toEqual([]);
  });

  it("re-arms rather than firing early on a hop", () => {
    const { manager, store } = build();
    const created = store.create(weekly());
    manager.setArmed(created.workflow.id, 1, true);

    const before = timers.length;
    // The clock has not reached the moment, so this is a hop, not the fire.
    timers.at(-1)?.handler();

    expect(manager.snapshot().runs).toEqual([]);
    expect(timers.length).toBeGreaterThan(before);
  });

  it("stops arming once the workflow is deleted", () => {
    const { manager, store } = build();
    const created = store.create(weekly());
    manager.setArmed(created.workflow.id, 1, true);

    manager.remove(created.workflow.id);
    expect(manager.snapshot().nextRunAt).toBeNull();
  });
});

describe("restarting", () => {
  /*
   * The restart rule, through the manager: a run that was live when the app
   * closed comes back paused and does not resume itself.
   */
  it("brings a live run back paused", () => {
    const { manager, store } = build();
    const created = store.create(draft());

    const snapshot = manager.restore([
      {
        id: "wrun-99",
        workflowId: created.workflow.id,
        workflowVersion: 1,
        workflowName: "Invoice sweep",
        trigger: "schedule",
        status: "awaiting-approval",
        startedAt: 1,
        finishedAt: null,
        currentStepId: "step-1",
        steps: [
          {
            stepId: "step-1",
            title: "Read the orders",
            status: "needs-user",
            detail: null,
            errorCode: null,
            startedAt: 1,
            finishedAt: null
          }
        ],
        artifacts: [],
        extraction: null,
        errorCode: null,
        note: null
      }
    ]);

    expect(snapshot.runs[0]?.status).toBe("paused");
    expect(snapshot.runs[0]?.errorCode).toBe("interrupted");
    expect(snapshot.activeRunId).toBeNull();
  });

  it("publishes nothing once destroyed", () => {
    const { manager } = build();
    manager.destroy();

    const before = published.length;
    manager.cancelActive();
    expect(published.length).toBe(before);
  });
});
