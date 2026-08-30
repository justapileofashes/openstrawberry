import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { WorkflowStore, WorkflowStoreFullError } from "./workflow-store.js";
import type { CipherPort } from "./secret-store.js";
import type { EncryptionState } from "../shared/agents.js";
import { MAX_WORKFLOWS, type WorkflowDraft, type WorkflowStepDraft } from "../shared/workflows.js";

/**
 * A distinctive line, so a substring search over the file cannot match it by
 * accident. If this ever appears in plaintext on disk, the store has failed at
 * the one thing it exists to do.
 */
const CANARY = "the payroll approvals queue STORE-CANARY-9d34ab";

/** A reversible stand-in for the OS keychain. Obviously not plaintext. */
function bufferCipher(availability: EncryptionState = "available"): CipherPort {
  const shift = 42;
  return {
    availability: () => availability,
    encrypt: (plaintext) =>
      Buffer.from([...Buffer.from(plaintext, "utf8")].map((byte) => byte ^ shift)),
    decrypt: (ciphertext) =>
      Buffer.from([...ciphertext].map((byte) => byte ^ shift)).toString("utf8")
  };
}

function step(overrides: Partial<WorkflowStepDraft> = {}): WorkflowStepDraft {
  return { id: "step-1", title: `Read ${CANARY}`, action: "read", ...overrides };
}

function draft(overrides: Partial<WorkflowDraft> = {}): WorkflowDraft {
  return {
    name: "Invoice sweep",
    procedure: [step()],
    contextPolicy: { allowedOrigins: ["https://example.com"] },
    ...overrides
  };
}

let directory = "";
let statePath = "";
let clock = 1_700_000_000_000;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openstrawberry-workflows-"));
  statePath = join(directory, "workflows.enc");
  clock = 1_700_000_000_000;
});

function build(availability: EncryptionState = "available"): WorkflowStore {
  return new WorkflowStore({
    statePath,
    cipher: bufferCipher(availability),
    now: () => (clock += 1000)
  });
}

describe("storage", () => {
  it("keeps workflows across a restart", () => {
    const first = build();
    const created = first.create(draft());

    const second = build();
    expect(second.list()).toHaveLength(1);
    expect(second.get(created.workflow.id)?.workflow.name).toBe("Invoice sweep");
  });

  it("never writes a procedure in plaintext", () => {
    build().create(draft());

    const bytes = readFileSync(statePath);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(bytes.toString("utf8")).not.toContain(CANARY);
    expect(bytes.toString("utf8")).not.toContain("example.com");
  });

  /*
   * The refusal, not a degradation. A machine that cannot encrypt gets a store
   * that works for the session and says so, rather than a readable file naming
   * every site the user automates.
   */
  it("writes nothing at all when the platform cannot encrypt", () => {
    const store = build("no-keyring");
    store.create(draft());

    expect(existsSync(statePath)).toBe(false);
    expect(store.list()).toHaveLength(1);
    expect(store.isDurable()).toBe(false);
    expect(store.storageState().encryption).toBe("no-keyring");
  });

  it("treats a cipher that throws while answering as unavailable", () => {
    const store = new WorkflowStore({
      statePath,
      cipher: {
        availability: () => {
          throw new Error("keychain locked");
        },
        encrypt: () => Buffer.alloc(0),
        decrypt: () => ""
      }
    });

    expect(store.storageState().encryption).toBe("unavailable");
    expect(store.isDurable()).toBe(false);
  });

  it("reads a corrupt file as no workflows rather than failing to start", () => {
    build().create(draft());
    const store = new WorkflowStore({ statePath, cipher: bufferCipher() });
    expect(store.list()).toHaveLength(1);

    // Same path, a cipher that cannot decrypt what is there.
    const other = new WorkflowStore({
      statePath,
      cipher: {
        availability: () => "available",
        encrypt: (plaintext) => Buffer.from(plaintext, "utf8"),
        decrypt: () => {
          throw new Error("wrong key");
        }
      }
    });
    expect(other.list()).toEqual([]);
  });

  it("removes the file when everything is cleared", () => {
    const store = build();
    store.create(draft());
    expect(existsSync(statePath)).toBe(true);

    store.clear();
    expect(existsSync(statePath)).toBe(false);
  });

  it("mints ids past the ones already stored", () => {
    const first = build();
    const created = first.create(draft());

    const second = build();
    const next = second.create(draft({ name: "Second" }));
    expect(next.workflow.id).not.toBe(created.workflow.id);
  });

  it("refuses a new workflow rather than evicting an armed one", () => {
    const store = build();
    for (let index = 0; index < MAX_WORKFLOWS; index += 1) {
      store.create(draft({ name: `Sweep ${index}` }));
    }

    expect(() => store.create(draft({ name: "One too many" }))).toThrow(WorkflowStoreFullError);
    expect(store.list()).toHaveLength(MAX_WORKFLOWS);
  });
});

describe("arming", () => {
  it("starts every workflow disarmed", () => {
    const store = build();
    const created = store.create(draft());
    expect(created.status).toBe("draft");
    expect(store.enabled()).toEqual([]);
  });

  it("arms against the version the user reviewed", () => {
    const store = build();
    const created = store.create(draft());

    expect(store.setArmed(created.workflow.id, 1, true)).toBe("armed");
    expect(store.enabled()).toHaveLength(1);
  });

  it("refuses to arm against a version that has moved on", () => {
    const store = build();
    const created = store.create(draft());
    store.revise(created.workflow.id, draft({ name: "Now reaching somewhere else" }));

    // The panel still holds version 1; the store is on 2.
    expect(store.setArmed(created.workflow.id, 1, true)).toBe("stale-version");
    expect(store.enabled()).toEqual([]);
  });

  it("names an unknown workflow rather than silently doing nothing", () => {
    expect(build().setArmed("workflow-404", 1, true)).toBe("unknown-workflow");
  });

  it("disarms without checking the version", () => {
    const store = build();
    const created = store.create(draft());
    store.setArmed(created.workflow.id, 1, true);
    store.revise(created.workflow.id, draft({ name: "Edited" }));

    expect(store.setArmed(created.workflow.id, 1, false)).toBe("paused");
    expect(store.enabled()).toEqual([]);
  });
});

describe("revision", () => {
  /*
   * The rule the whole store exists to hold: a workflow armed on Tuesday cannot
   * keep running on Friday under authority the user edited on Wednesday.
   */
  it("disarms a live workflow when it is edited", () => {
    const store = build();
    const created = store.create(draft());
    store.setArmed(created.workflow.id, 1, true);
    expect(store.enabled()).toHaveLength(1);

    const revised = store.revise(
      created.workflow.id,
      draft({ contextPolicy: { allowedOrigins: ["https://elsewhere.example"] } })
    );

    expect(revised?.status).toBe("draft");
    expect(revised?.workflow.version).toBe(2);
    expect(store.enabled()).toEqual([]);
  });

  it("disarms when a correction is remembered", () => {
    const store = build();
    const created = store.create(draft());
    store.setArmed(created.workflow.id, 1, true);

    const remembered = store.remember(created.workflow.id, {
      id: "memory-1",
      kind: "target-clarification",
      statement: "Use the second table.",
      sourceRunId: null,
      approvedAt: clock
    });

    expect(remembered?.workflow.version).toBe(2);
    expect(remembered?.status).toBe("draft");
    expect(store.enabled()).toEqual([]);
  });

  it("returns null for a workflow that is not there", () => {
    expect(build().revise("workflow-404", draft())).toBeNull();
  });

  it("keeps the revision across a restart", () => {
    const first = build();
    const created = first.create(draft());
    first.revise(created.workflow.id, draft({ name: "Second version" }));

    const second = build();
    const restored = second.get(created.workflow.id);
    expect(restored?.workflow.version).toBe(2);
    expect(restored?.workflow.name).toBe("Second version");
    expect(restored?.status).toBe("draft");
  });
});

describe("archiving and runs", () => {
  it("disarms on archive, and comes back as a draft rather than armed", () => {
    const store = build();
    const created = store.create(draft());
    store.setArmed(created.workflow.id, 1, true);

    store.archive(created.workflow.id);
    expect(store.enabled()).toEqual([]);
    expect(store.setArmed(created.workflow.id, 1, true)).toBe("archived");

    expect(store.restoreArchived(created.workflow.id)?.status).toBe("draft");
  });

  it("records a run without touching the version or the edit time", () => {
    const store = build();
    const created = store.create(draft());
    const editedAt = created.updatedAt;

    const afterRun = store.markRun(created.workflow.id, 1_800_000_000_000);

    expect(afterRun?.lastRunAt).toBe(1_800_000_000_000);
    expect(afterRun?.updatedAt).toBe(editedAt);
    expect(afterRun?.workflow.version).toBe(1);
  });

  it("keeps an armed workflow armed across a run", () => {
    const store = build();
    const created = store.create(draft());
    store.setArmed(created.workflow.id, 1, true);
    store.markRun(created.workflow.id);

    expect(store.enabled()).toHaveLength(1);
  });

  it("reports whether a removal removed anything", () => {
    const store = build();
    const created = store.create(draft());

    expect(store.remove(created.workflow.id)).toBe(true);
    expect(store.remove(created.workflow.id)).toBe(false);
  });
});
