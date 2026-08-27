/**
 * Meetings, encrypted at rest or not written down at all.
 *
 * This store holds the most sensitive text the application touches. A transcript
 * is a record of what people said to each other, often about things they have
 * not said publicly, and it arrives here because a user asked for help with it -
 * not because they asked for it to be archived. Three rules follow.
 *
 *   1. **If the operating system cannot encrypt, nothing is written.** The same
 *      refusal `SecretStore` makes, for a stronger reason: a credential a user
 *      loses can be reissued, and a meeting cannot be un-leaked. The meetings
 *      still exist for the session, `storageState()` reports `durable: false`,
 *      and the panel says so. What is never on offer is a plaintext transcript
 *      under a filename implying otherwise.
 *
 *   2. **One encrypted file, and no plaintext index beside it.** Titles are in
 *      the ciphertext with everything else. This is a deliberate departure from
 *      keeping a readable metadata sidecar: a meeting's title is frequently the
 *      most disclosing thing about it - "Q3 redundancies", "Acme acquisition" -
 *      and a sidecar would put exactly that in a directory listing while the
 *      body it names is protected. `SecretStore` reaches the same conclusion
 *      about which providers a user has configured, and for the same reason.
 *      Nothing is bought by the sidecar either: the state is decrypted once at
 *      startup, so a list never needed a cheaper source.
 *
 *   3. **Deleting deletes.** Removing a meeting rewrites the whole ciphertext
 *      without it. There is no tombstone, no second copy in a log, and nothing
 *      left in another store, because a user who deletes a meeting has said what
 *      they want and the app either does it or should not have offered.
 *
 * The cipher is injected rather than imported so this is testable without
 * booting Electron, matching the rest of the trusted process.
 */
import { readFileSync, rmSync } from "node:fs";
import {
  emptyMeetingState,
  MAX_MEETINGS,
  MEETING_STATE_VERSION,
  parseMeetings,
  summariseMeeting,
  type MeetingDetail,
  type MeetingStorageState,
  type MeetingSummary
} from "../shared/meetings.js";
import { writeFileAtomically } from "./atomic-write.js";
import type { CipherPort } from "./secret-store.js";

/**
 * The ceiling on the stored state, in characters.
 *
 * Reached by dropping the least recently updated meetings until the rest fit,
 * which is the same rule the count cap applies and for the same reason: a store
 * that grew without limit would eventually be a store the user cannot open.
 * Generous enough that a normal user never meets it.
 */
export const MAX_STORED_STATE_CHARS = 24 * 1024 * 1024;

/**
 * Roughly how much file one meeting will occupy.
 *
 * Estimated from field lengths rather than measured by serialising, because the
 * budget is checked on every write and the state it guards is megabytes.
 * Measuring exactly meant calling `JSON.stringify` on the whole set once per
 * meeting considered, which is quadratic in the size of the very thing the cap
 * exists to bound - a store near its limit took tens of seconds to accept one
 * import.
 *
 * The per-record constants cover the keys, quoting, and punctuation JSON adds.
 * They over-estimate slightly, which is the right direction for a guard.
 */
function estimateStoredCost(meeting: MeetingDetail): number {
  let cost = meeting.title.length + meeting.id.length + 160;

  for (const segment of meeting.segments) {
    cost += segment.text.length + (segment.speaker?.length ?? 0) + 96;
  }
  for (const decision of meeting.decisions) {
    cost += decision.text.length + decision.evidenceSegmentIds.length * 20 + 96;
  }
  for (const item of meeting.actionItems) {
    cost += item.title.length + (item.owner?.length ?? 0);
    cost += item.evidenceSegmentIds.length * 20 + 128;
  }
  for (const question of meeting.questions) {
    cost += question.text.length + question.evidenceSegmentIds.length * 20 + 96;
  }
  for (const draft of meeting.drafts) {
    cost += draft.body.length + (draft.targetLabel?.length ?? 0);
    cost += draft.evidenceSegmentIds.length * 20 + 160;
  }

  return cost;
}

export interface MeetingStoreOptions {
  /** Ciphertext of every meeting. Never plaintext, never partially written. */
  readonly statePath: string;
  readonly cipher: CipherPort;
  /**
   * Injected so the size cap is testable.
   *
   * Exercising the real ceiling means writing twenty-four megabytes through the
   * cipher on every upsert, which turns one assertion into a minute of disk
   * traffic. The rule under test is "drop the oldest until the rest fit", and
   * that rule is the same at any budget.
   */
  readonly maxStateChars?: number;
}

export class MeetingStore {
  private readonly statePath: string;
  private readonly cipher: CipherPort;
  private readonly maxStateChars: number;

  private meetings: readonly MeetingDetail[] = [];
  private activeId: string | null = null;

  /**
   * Set once a write has been refused for want of encryption.
   *
   * Remembered so the panel can keep saying "this session only" for as long as
   * it is true, rather than the warning appearing and vanishing depending on
   * which method was called last.
   */
  private refusedWrite = false;

  public constructor(options: MeetingStoreOptions) {
    this.statePath = options.statePath;
    this.cipher = options.cipher;
    this.maxStateChars = options.maxStateChars ?? MAX_STORED_STATE_CHARS;
    this.restore();
  }

  /* --------------------------------------------------------------------- */
  /* Queries                                                               */
  /* --------------------------------------------------------------------- */

  /**
   * Why transcripts can or cannot be kept.
   *
   * A cipher that throws while answering is treated as unavailable: a keychain
   * that errors on being asked is not one to entrust a transcript to.
   */
  public storageState(): MeetingStorageState {
    let encryption: MeetingStorageState["encryption"];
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

  public list(): readonly MeetingDetail[] {
    return this.meetings;
  }

  /** The list rows: counts rather than content, so a list costs no transcript. */
  public summaries(): readonly MeetingSummary[] {
    // Newest first. A meeting someone just imported is the one they mean.
    return [...this.meetings]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(summariseMeeting);
  }

  public get(meetingId: string): MeetingDetail | null {
    return this.meetings.find((meeting) => meeting.id === meetingId) ?? null;
  }

  public activeMeetingId(): string | null {
    return this.activeId;
  }

  public active(): MeetingDetail | null {
    return this.activeId === null ? null : this.get(this.activeId);
  }

  /* --------------------------------------------------------------------- */
  /* Mutations                                                             */
  /* --------------------------------------------------------------------- */

  /**
   * Adds a meeting or replaces one under the same id.
   *
   * Replacing rather than merging is what makes every caller's job simple: a
   * manager reads a meeting, transforms it with the pure helpers, and writes the
   * whole thing back. There is no partial-update path here for a concurrent
   * writer to interleave with.
   */
  public upsert(meeting: MeetingDetail): void {
    const others = this.meetings.filter((entry) => entry.id !== meeting.id);
    this.meetings = this.trim([...others, meeting]);
    this.persist();
  }

  public setActive(meetingId: string | null): void {
    // An id naming no meeting selects nothing rather than being stored and
    // resolving to null on every later read.
    this.activeId = meetingId !== null && this.get(meetingId) !== null ? meetingId : null;
    this.persist();
  }

  /**
   * Forgets a meeting, and the selection if it was the one selected.
   *
   * Returns whether anything was removed, so a caller can tell "deleted" from
   * "was not there" without re-reading the list.
   */
  public remove(meetingId: string): boolean {
    const before = this.meetings.length;
    this.meetings = this.meetings.filter((meeting) => meeting.id !== meetingId);
    if (this.meetings.length === before) return false;

    if (this.activeId === meetingId) this.activeId = null;
    this.persist();
    return true;
  }

  /**
   * Forgets everything, and removes the file.
   *
   * The file is removed rather than overwritten with an empty state, so a user
   * who clears their meetings is not left with an artefact whose existence says
   * they once had some.
   */
  public clear(): void {
    this.meetings = [];
    this.activeId = null;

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
   * Drops the least recently updated meetings until the rest fit.
   *
   * The count is applied first because it is cheap, then the size, because
   * serialising to measure is not. Both drop from the same end: what a user
   * touched longest ago is what they are least likely to be looking for.
   */
  private trim(meetings: readonly MeetingDetail[]): readonly MeetingDetail[] {
    let kept = [...meetings].sort((left, right) => left.updatedAt - right.updatedAt);
    if (kept.length > MAX_MEETINGS) kept = kept.slice(kept.length - MAX_MEETINGS);

    let total = kept.reduce((sum, meeting) => sum + estimateStoredCost(meeting), 0);
    let dropped = 0;
    while (dropped < kept.length - 1 && total > this.maxStateChars) {
      total -= estimateStoredCost(kept[dropped] as MeetingDetail);
      dropped += 1;
    }

    return dropped === 0 ? kept : kept.slice(dropped);
  }

  private serialise(meetings: readonly MeetingDetail[]): string {
    return JSON.stringify({
      version: MEETING_STATE_VERSION,
      meetings,
      activeMeetingId: this.activeId
    });
  }

  private restore(): void {
    // No encryption means nothing was ever written, so there is nothing to read
    // and no file to try to decrypt.
    if (this.storageState().encryption !== "available") {
      const empty = emptyMeetingState();
      this.meetings = empty.meetings;
      this.activeId = empty.activeMeetingId;
      return;
    }

    let raw: unknown = null;
    try {
      const ciphertext = readFileSync(this.statePath);
      if (ciphertext.byteLength > 0) {
        const plaintext = this.cipher.decrypt(ciphertext);
        // Strip a byte-order mark, which a sync tool could introduce.
        raw = JSON.parse(plaintext.replace(/^﻿/u, "")) as unknown;
      }
    } catch {
      // A missing, corrupt, or undecryptable file reads as no meetings. The
      // alternative - surfacing it as an error the user must clear - offers a
      // decision about a file they cannot inspect and did not write.
      raw = null;
    }

    const state = parseMeetings(raw);
    this.meetings = state.meetings;
    this.activeId = state.activeMeetingId;
  }

  /**
   * Writes the whole state, or refuses.
   *
   * The refusal is recorded rather than thrown. A caller that has just imported
   * a transcript should not have the import fail; it should succeed for this
   * session and the panel should say the transcript is not being kept. Throwing
   * here would turn a disclosed limitation into a lost import.
   */
  private persist(): void {
    if (this.storageState().encryption !== "available") {
      this.refusedWrite = true;
      return;
    }

    if (this.meetings.length === 0) {
      try {
        rmSync(this.statePath, { force: true });
      } catch {
        // Same posture as `clear`.
      }
      return;
    }

    try {
      writeFileAtomically(this.statePath, this.cipher.encrypt(this.serialise(this.meetings)));
      this.refusedWrite = false;
    } catch {
      // Kept in memory for this session, and reported as not durable so the
      // panel stops promising the transcript is being kept.
      this.refusedWrite = true;
    }
  }
}
