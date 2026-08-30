/**
 * Workflows, encrypted at rest or not written down at all.
 *
 * The same refusal `MeetingStore` makes, reached from a different direction. A
 * meeting is protected because of what it says. A workflow is protected because
 * of what it is: a list of the sites a person uses, the order they do things in,
 * and the wording of the pages they work with. That is a browsing profile
 * written by the user themselves, and it is more durable than history because
 * nothing ever expires it. On a system that cannot encrypt, the workflows exist
 * for the session, `storageState()` reports `durable: false`, and the panel says
 * so - what is never on offer is that profile sitting in a readable file.
 *
 * Two rules beyond storage shape everything else here:
 *
 *   1. **Editing disarms.** Every revision goes back to `draft`. A user armed a
 *      specific set of origins, steps, and waivers; a workflow that kept running
 *      through an edit would be running something else under the same consent.
 *      This is not a policy the caller applies - `revise` has no parameter for
 *      keeping the old status, so there is no path through this class that
 *      widens a live grant.
 *
 *   2. **Arming names a version.** `enable` takes the version the user was
 *      looking at and refuses if the stored one has moved on. A panel left open
 *      across an edit, a replayed payload, or two windows disagreeing all end in
 *      a refusal that names itself rather than in a workflow armed against a
 *      template nobody read.
 *
 * Ids are minted here rather than accepted from the renderer, and the cipher and
 * clock are injected, matching the rest of the trusted process.
 */
import { readFileSync, rmSync } from "node:fs";
import type { EncryptionState } from "../shared/agents.js";
import {
  createWorkflow,
  emptyWorkflowState,
  MAX_WORKFLOWS,
  parseWorkflows,
  rememberCorrection,
  reviseWorkflow,
  summariseWorkflow,
  WORKFLOW_STATE_VERSION,
  type WorkflowDraft,
  type WorkflowMemoryEntry,
  type WorkflowRecord,
  type WorkflowSummary,
  type WorkflowTemplate
} from "../shared/workflows.js";
import { writeFileAtomically } from "./atomic-write.js";
import type { CipherPort } from "./secret-store.js";

/** Raised when the library is full. Distinct so the panel can say which it is. */
export class WorkflowStoreFullError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkflowStoreFullError";
  }
}

/** Why workflows can or cannot be kept. */
export interface WorkflowStorageState {
  readonly encryption: EncryptionState;
  readonly durable: boolean;
}

/**
 * Why an arming request was refused, or that it was not.
 *
 * Named outcomes rather than a boolean because the three refusals need different
 * words in the panel: a stale version asks the user to re-read, an archived
 * workflow asks them to restore it first, and an unknown id is a bug or a race.
 */
export type WorkflowArmOutcome =
  | "armed"
  | "paused"
  | "unknown-workflow"
  | "stale-version"
  | "archived";

export interface WorkflowStoreOptions {
  /** Ciphertext of every workflow. Never plaintext, never partially written. */
  readonly statePath: string;
  readonly cipher: CipherPort;
  /** Injected so timestamps are checkable. */
  readonly now?: () => number;
}

export class WorkflowStore {
  private readonly statePath: string;
  private readonly cipher: CipherPort;
  private readonly now: () => number;

  private records: readonly WorkflowRecord[] = [];
  private nextSequence = 1;

  /**
   * Set once a write has been refused for want of encryption.
   *
   * Remembered so the panel can keep saying "this session only" for as long as
   * it is true, rather than the warning appearing and vanishing depending on
   * which method was called last.
   */
  private refusedWrite = false;

  public constructor(options: WorkflowStoreOptions) {
    this.statePath = options.statePath;
    this.cipher = options.cipher;
    this.now = options.now ?? ((): number => Date.now());
    this.restore();
  }

  /* --------------------------------------------------------------------- */
  /* Queries                                                               */
  /* --------------------------------------------------------------------- */

  /**
   * A cipher that throws while answering is treated as unavailable: a keychain
   * that errors on being asked is not one to entrust a workflow to.
   */
  public storageState(): WorkflowStorageState {
    let encryption: EncryptionState;
    try {
      encryption = this.cipher.availability();
    } catch {
      encryption = "unavailable";
    }

    return { encryption, durable: encryption === "available" && !this.refusedWrite };
  }

  public isDurable(): boolean {
    return this.storageState().durable;
  }

  public list(): readonly WorkflowRecord[] {
    return this.records;
  }

  /** The list rows: counts and shapes, so a list costs no procedure detail. */
  public summaries(): readonly WorkflowSummary[] {
    // Newest first. A workflow someone just taught is the one they mean.
    return [...this.records]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(summariseWorkflow);
  }

  public get(workflowId: string): WorkflowRecord | null {
    return this.records.find((record) => record.workflow.id === workflowId) ?? null;
  }

  /** The armed workflows, which is the only set a scheduler may ever consider. */
  public enabled(): readonly WorkflowRecord[] {
    return this.records.filter((record) => record.status === "enabled");
  }

  /* --------------------------------------------------------------------- */
  /* Mutations                                                             */
  /* --------------------------------------------------------------------- */

  /**
   * Stores a new workflow, in `draft`.
   *
   * Throws whatever `createWorkflow` throws - an empty procedure, a duplicate
   * step id, a schedule naming an unknown timezone - so a malformed draft is
   * refused rather than stored in a state nothing can safely run.
   *
   * A store that is full refuses rather than evicting. Every other store here
   * drops its oldest entry to make room, which is right for a bookmark and wrong
   * for this: the thing that would fall off the end is a workflow the user armed
   * and expects to keep running, and it would stop without anything saying so.
   */
  public create(draft: WorkflowDraft): WorkflowRecord {
    if (this.records.length >= MAX_WORKFLOWS) {
      throw new WorkflowStoreFullError(
        `This build keeps at most ${MAX_WORKFLOWS} workflows. Delete one to add another.`
      );
    }

    const workflow = createWorkflow({ id: `workflow-${this.nextSequence++}`, draft });
    const timestamp = this.now();

    const record: WorkflowRecord = {
      workflow,
      status: "draft",
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRunAt: null
    };

    this.records = [...this.records, record];
    this.persist();
    return record;
  }

  /**
   * Replaces a workflow with the next version of itself, disarmed.
   *
   * There is deliberately no way to ask for the status to be kept. See the rule
   * at the top of this file: the edited workflow is not the one that was armed,
   * and a caller that could opt out of the reset would eventually be one that
   * forgot to opt in.
   */
  public revise(workflowId: string, draft: WorkflowDraft): WorkflowRecord | null {
    const existing = this.get(workflowId);
    if (existing === null) return null;

    return this.replace(workflowId, {
      workflow: reviseWorkflow(existing.workflow, draft),
      status: "draft"
    });
  }

  /** Adds an approved correction, as a new version, disarmed for re-review. */
  public remember(workflowId: string, entry: WorkflowMemoryEntry): WorkflowRecord | null {
    const existing = this.get(workflowId);
    if (existing === null) return null;

    return this.replace(workflowId, {
      workflow: rememberCorrection(existing.workflow, entry),
      status: "draft"
    });
  }

  /**
   * Arms or disarms a workflow against the version the user reviewed.
   *
   * Disarming does not check the version. Refusing to stop something because the
   * panel was stale would be a refusal to apply the safe half of the decision,
   * and a user pressing pause means it now whichever version they were reading.
   */
  public setArmed(
    workflowId: string,
    reviewedVersion: number,
    armed: boolean
  ): WorkflowArmOutcome {
    const existing = this.get(workflowId);
    if (existing === null) return "unknown-workflow";

    if (!armed) {
      if (existing.status === "enabled") this.replace(workflowId, { status: "paused" });
      return "paused";
    }

    if (existing.status === "archived") return "archived";
    if (existing.workflow.version !== reviewedVersion) return "stale-version";

    this.replace(workflowId, { status: "enabled" });
    return "armed";
  }

  /**
   * Takes a workflow out of the library without forgetting it.
   *
   * Archiving disarms, because the alternative is a workflow that is invisible
   * in the list and still running on Friday.
   */
  public archive(workflowId: string): WorkflowRecord | null {
    return this.replace(workflowId, { status: "archived" });
  }

  public restoreArchived(workflowId: string): WorkflowRecord | null {
    const existing = this.get(workflowId);
    if (existing === null || existing.status !== "archived") return null;

    // Back to `draft`, never straight to `enabled`: time has passed, and the
    // origins in it are worth reading again before they are armed.
    return this.replace(workflowId, { status: "draft" });
  }

  /**
   * Records that a run happened.
   *
   * The only mutation here that does not touch `updatedAt`. Sorting the library
   * by "recently changed" should surface what the user edited, not what a
   * schedule fired an hour ago, and the version is untouched because a run is
   * not a revision of the authority it ran under.
   */
  public markRun(workflowId: string, at: number = this.now()): WorkflowRecord | null {
    const existing = this.get(workflowId);
    if (existing === null) return null;

    const record: WorkflowRecord = { ...existing, lastRunAt: at };
    this.records = this.records.map((entry) =>
      entry.workflow.id === workflowId ? record : entry
    );
    this.persist();
    return record;
  }

  /** Returns whether anything was removed, so a caller can tell it from a miss. */
  public remove(workflowId: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((record) => record.workflow.id !== workflowId);
    if (this.records.length === before) return false;

    this.persist();
    return true;
  }

  /**
   * Forgets everything, and removes the file.
   *
   * The file is removed rather than overwritten with an empty state, so a user
   * who clears their workflows is not left with an artefact whose existence says
   * they once had some.
   */
  public clear(): void {
    this.records = [];

    try {
      rmSync(this.statePath, { force: true });
    } catch {
      // Nothing further to try. The list is empty either way, and a file that
      // could not be removed is one the next write will replace.
    }
  }

  /* --------------------------------------------------------------------- */
  /* Internals                                                             */
  /* --------------------------------------------------------------------- */

  /**
   * Applies a change to one record and writes.
   *
   * `updatedAt` moves on every change that goes through here, which is every
   * change except a run being recorded.
   */
  private replace(
    workflowId: string,
    change: {
      readonly workflow?: WorkflowTemplate;
      readonly status?: WorkflowRecord["status"];
    }
  ): WorkflowRecord | null {
    const existing = this.get(workflowId);
    if (existing === null) return null;

    const record: WorkflowRecord = {
      ...existing,
      ...(change.workflow === undefined ? {} : { workflow: change.workflow }),
      ...(change.status === undefined ? {} : { status: change.status }),
      updatedAt: this.now()
    };

    this.records = this.records.map((entry) =>
      entry.workflow.id === workflowId ? record : entry
    );
    this.persist();
    return record;
  }

  private serialise(): string {
    return JSON.stringify({
      version: WORKFLOW_STATE_VERSION,
      workflows: this.records.slice(-MAX_WORKFLOWS)
    });
  }

  private restore(): void {
    // No encryption means nothing was ever written, so there is nothing to read
    // and no file to try to decrypt.
    if (this.storageState().encryption !== "available") {
      this.records = emptyWorkflowState().workflows;
      return;
    }

    let raw: unknown = null;
    try {
      const ciphertext = readFileSync(this.statePath);
      if (ciphertext.byteLength > 0) {
        const plaintext = this.cipher.decrypt(ciphertext);
        // Strip a byte-order mark, which a sync tool could introduce.
        raw = JSON.parse(plaintext.replace(/^\uFEFF/u, "")) as unknown;
      }
    } catch {
      // A missing, corrupt, or undecryptable file reads as no workflows. The
      // alternative - surfacing it as an error the user must clear - offers a
      // decision about a file they cannot inspect and did not write.
      raw = null;
    }

    this.records = parseWorkflows(raw).workflows;

    // Minting past a restored id keeps handles unique across restarts, so a new
    // workflow can never take the id an older run recorded against.
    for (const record of this.records) {
      const suffix = Number.parseInt(record.workflow.id.replace(/^workflow-/u, ""), 10);
      if (Number.isInteger(suffix) && suffix >= this.nextSequence) {
        this.nextSequence = suffix + 1;
      }
    }
  }

  /**
   * Writes the whole state, or refuses.
   *
   * The refusal is recorded rather than thrown, matching `MeetingStore`: a user
   * who has just taught a workflow should not have the teaching fail; it should
   * hold for this session and the panel should say it is not being kept.
   */
  private persist(): void {
    if (this.storageState().encryption !== "available") {
      this.refusedWrite = true;
      return;
    }

    if (this.records.length === 0) {
      try {
        rmSync(this.statePath, { force: true });
      } catch {
        // Same posture as `clear`.
      }
      return;
    }

    try {
      writeFileAtomically(this.statePath, this.cipher.encrypt(this.serialise()));
      this.refusedWrite = false;
    } catch {
      // Kept in memory for this session, and reported as not durable so the
      // panel stops promising the workflow is being kept.
      this.refusedWrite = true;
    }
  }
}
