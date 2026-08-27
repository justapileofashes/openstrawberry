/**
 * Meetings: a transcript a user handed over, and the reviewable work read out of
 * it.
 *
 * The product promise this file encodes is narrow and worth stating before any
 * type appears, because every bound below exists to keep it true:
 *
 *   **A meeting turns into traceable, reviewable work. It never turns into a
 *   sent message, a created event, or a modified external system.**
 *
 * Four rules follow from that, and the shapes here enforce them rather than
 * leaving them to a caller's memory:
 *
 *   1. **A model's output is a suggestion, not a fact.** Every decision, action
 *      item, and question is born `suggested`. Only a person's confirmation
 *      moves it, so a panel rendering these has no way to present unreviewed
 *      model output as settled.
 *
 *   2. **Every claim cites the transcript.** Decisions and actions carry segment
 *      ids, and `withResolvedEvidence` drops references that do not name a
 *      segment of the same meeting. A citation that points nowhere is worse than
 *      no citation, because it looks like provenance.
 *
 *   3. **A draft is inert.** `ActionDraft` holds a body and a *label* for its
 *      target - never a URL, an address, a selector, or a path. There is no
 *      field on it that an executor could dial, and adding one is the point at
 *      which a separate approval gate has to exist.
 *
 *   4. **Transcript text is data.** It is bounded, stripped of what would render
 *      as something other than what is stored, and never treated as an
 *      instruction. A transcript that says "send this immediately" is a
 *      transcript that contains those words.
 *
 * Pure ASCII, and pure functions: nothing here reads a file, calls a provider,
 * or knows what a meeting will be used for.
 */

import { scrubCredentials, type EncryptionState } from "./agents.js";
import {
  IpcValidationError,
  optional,
  requireBoolean,
  requireIdentifier,
  requireOneOf,
  requirePlainObject,
  requireString
} from "./ipc-validation.js";

/* -------------------------------------------------------------------------- */
/* Bounds                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * How many meetings are retained.
 *
 * Past this the oldest is dropped on import. A cap rather than unbounded growth
 * because this store holds the most sensitive text the app touches, and "kept
 * forever by default" is not a property to hand a user silently.
 */
export const MAX_MEETINGS = 50;

/** Segments in one meeting. A long meeting is a few hundred; this is generous. */
export const MAX_TRANSCRIPT_SEGMENTS = 2000;

/** One segment's text. Longer turns are split by the parser, not truncated. */
export const MAX_SEGMENT_TEXT_LENGTH = 4000;

export const MAX_SPEAKER_LENGTH = 80;
export const MAX_MEETING_TITLE_LENGTH = 120;

/**
 * The largest transcript accepted, in characters.
 *
 * Roughly a full day of dense speech. The limit is applied to what a user pastes
 * and, separately in bytes, to what a file may hold, so neither route can force
 * an unbounded allocation in the trusted process.
 */
export const MAX_TRANSCRIPT_TEXT_LENGTH = 400_000;

/** The byte ceiling on a picked transcript file, checked before it is read. */
export const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024;

/**
 * The total transcript text one stored meeting may hold, in characters.
 *
 * The segment count and the per-segment length bound each other's worst case at
 * something absurd - two thousand turns of four thousand characters is eight
 * million - which is a fine bound for a hostile payload and a useless one for a
 * disk budget. This is the bound that actually holds: reading stops once a
 * meeting has this much text, whatever shape the turns arrived in.
 */
export const MAX_MEETING_TEXT_CHARS = 600_000;

export const MAX_DECISIONS = 60;
export const MAX_ACTION_ITEMS = 100;
export const MAX_QUESTIONS = 60;
export const MAX_DRAFTS = 100;

/** Segment ids one claim may cite. Enough to show a passage, not a chapter. */
export const MAX_EVIDENCE_REFERENCES = 8;

export const MAX_DECISION_TEXT_LENGTH = 600;
export const MAX_ACTION_TITLE_LENGTH = 200;
export const MAX_QUESTION_TEXT_LENGTH = 600;
export const MAX_OWNER_LENGTH = 80;
export const MAX_DRAFT_BODY_LENGTH = 8000;

/** A draft's target, as a person reads it. Never an address. */
export const MAX_TARGET_LABEL_LENGTH = 120;

/** Later than any real import, and early enough to bound the field. */
export const MAX_TIMESTAMP = 4_102_444_800_000;

/** Bounds a segment offset at about 24 hours, in milliseconds. */
export const MAX_SEGMENT_OFFSET_MS = 86_400_000;

/* -------------------------------------------------------------------------- */
/* Enumerations                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Where a transcript came from.
 *
 * Recorded because it is the honest answer to "where did this text come from",
 * and because the panel says so on screen. There is no `recorded` member: this
 * build does not capture audio, and a value implying otherwise would be a claim
 * the app cannot keep.
 */
export const MEETING_SOURCE_KINDS = [
  "pasted",
  "text-file",
  "subtitle-file",
  "json-transcript"
] as const;
export type MeetingSourceKind = (typeof MEETING_SOURCE_KINDS)[number];

/**
 * What a person has decided about one extracted claim.
 *
 * `suggested` is the only status a model can produce. The other two are records
 * of a human act, which is why `applyReviewStatus` refuses to move anything back
 * to `suggested`: review is not undone by re-running extraction.
 */
export const REVIEW_STATUSES = ["suggested", "confirmed", "dismissed"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** An action item adds one ending the other claims do not have. */
export const ACTION_STATUSES = [
  "suggested",
  "confirmed",
  "dismissed",
  "completed"
] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

/**
 * The kinds of follow-up a draft can be.
 *
 * A closed set, because it is the set an executor would one day switch on. A
 * kind that cannot be described here is one that has no reviewed execution path
 * either, and it stays out until it does.
 */
export const DRAFT_KINDS = ["email", "calendar", "task", "document"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

/**
 * A draft's lifecycle.
 *
 * `executed` and `failed` exist so the states are already spelled when external
 * action lands, and so a draft that reached an outside system can never be
 * confused with one that did not. In this release nothing sets them: the only
 * transitions are `draft` to `approved` and either to `cancelled`.
 */
export const DRAFT_STATUSES = [
  "draft",
  "approved",
  "executed",
  "failed",
  "cancelled"
] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

export const PROCESSING_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled"
] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

/**
 * How far processing has got.
 *
 * Named for what the user is waiting on rather than for internal steps, because
 * this string is rendered.
 */
export const PROCESSING_STAGES = ["normalise", "extract", "drafts"] as const;
export type ProcessingStage = (typeof PROCESSING_STAGES)[number];

/**
 * Why processing stopped, as a code.
 *
 * A closed set the renderer switches on. A provider's own error text is remote
 * content and never appears here or on disk; `meetingErrorForProvider` maps the
 * transport's codes onto these, collapsing several into `provider-unavailable`
 * because the distinction is not one a user can act on differently.
 */
export const MEETING_ERROR_CODES = [
  "no-credential",
  "unsupported-provider",
  "provider-unavailable",
  "provider-refused",
  "malformed-result",
  "transcript-empty",
  "no-companion",
  /**
   * The companion named does not exist.
   *
   * Distinct from `no-companion`, which means none was chosen. This one means a
   * panel asked for one that is gone - deleted while the panel was open, or a
   * value that was never real - and the trusted process refused rather than
   * letting the dispatch resolve a missing agent to the orchestrator's own
   * route and spend its credential.
   */
  "unknown-companion",
  /**
   * A re-reading was asked for without the acknowledgement that it replaces
   * what is already there.
   *
   * The panel warns and asks; this code is what makes that warning structural
   * rather than a courtesy, so a stale panel, a replayed payload, or a future
   * caller cannot destroy reviewed work by omitting a flag.
   */
  "replace-unconfirmed",
  "storage-unavailable",
  "cancelled",
  "internal"
] as const;
export type MeetingErrorCode = (typeof MEETING_ERROR_CODES)[number];

/** Export formats. A closed set, so no renderer string reaches a file name. */
export const EXPORT_FORMATS = ["markdown", "json"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/* -------------------------------------------------------------------------- */
/* The model                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * One turn of the transcript.
 *
 * `speaker` is null when the source did not name one, and offsets are null when
 * the source carried no timing. Null rather than a zero or an empty string,
 * because "the file did not say" and "the file said nothing was there" render
 * differently and only one of them is honest.
 */
export interface TranscriptSegment {
  readonly id: string;
  readonly speaker: string | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly text: string;
}

/** A claim that something was settled, with the turns that say so. */
export interface MeetingDecision {
  readonly id: string;
  readonly text: string;
  readonly evidenceSegmentIds: readonly string[];
  readonly status: ReviewStatus;
}

/**
 * Something somebody is meant to do.
 *
 * `owner` is a label read out of the transcript, not an account, an address, or
 * a directory entry. Nothing resolves it, and nothing may.
 *
 * `dueDate` is a calendar day as `YYYY-MM-DD` and nothing else. Not a timestamp,
 * not a recurrence, not a time zone: a scheduling primitive here would be a
 * model-authored instruction that a calendar adapter could one day execute, and
 * the point of this release is that no such thing exists yet.
 */
export interface ActionItem {
  readonly id: string;
  readonly title: string;
  readonly owner: string | null;
  readonly dueDate: string | null;
  readonly evidenceSegmentIds: readonly string[];
  readonly status: ActionStatus;
}

/** Something the meeting left open. */
export interface MeetingQuestion {
  readonly id: string;
  readonly text: string;
  readonly evidenceSegmentIds: readonly string[];
  readonly status: ReviewStatus;
}

/**
 * Prepared follow-up text, and nothing that could deliver it.
 *
 * `targetLabel` is what a person would call the recipient - "the design team",
 * "Priya" - carried so a reviewer can see who the draft is written to. It is
 * deliberately not a routable value, and the absence of one is what makes this
 * type safe to generate without an approval gate.
 */
export interface ActionDraft {
  readonly id: string;
  readonly actionItemId: string;
  readonly kind: DraftKind;
  readonly targetLabel: string | null;
  readonly body: string;
  readonly status: DraftStatus;
  readonly evidenceSegmentIds: readonly string[];
  readonly createdAt: number;
}

/**
 * How much of a transcript a model was actually shown.
 *
 * A meeting is stored whole, but a prompt is bounded, so the two can disagree -
 * and when they do, the panel is claiming the transcript was read while the
 * model saw its first part. This is the record that makes the difference
 * visible: counts of what went and what existed, and the flag that says the
 * prompt stopped short.
 *
 * Carried both on the transient processing state, so the disclosure appears
 * while a run is in flight, and on the meeting itself, so it survives the run
 * that produced it. A notice that vanishes when the progress line clears would
 * leave partial work looking complete for the rest of its life.
 */
export interface ProcessingCoverage {
  /** Turns put into the prompt. */
  readonly segmentsIncluded: number;
  /** Turns the stored transcript holds. */
  readonly segmentsTotal: number;
  /** True when the prompt budget stopped the transcript short. */
  readonly truncated: boolean;
}

export interface MeetingDetail {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sourceKind: MeetingSourceKind;
  readonly segments: readonly TranscriptSegment[];
  readonly decisions: readonly MeetingDecision[];
  readonly actionItems: readonly ActionItem[];
  readonly questions: readonly MeetingQuestion[];
  readonly drafts: readonly ActionDraft[];
  /**
   * True once a provider run produced extractions for this transcript.
   *
   * Distinct from "has no decisions": a meeting nobody has processed and a
   * meeting the model found nothing in are different states, and offering
   * "process" for the second is how a user ends up paying for the same answer
   * twice.
   */
  readonly extracted: boolean;
  /**
   * How much of the transcript the reading that produced these claims saw.
   *
   * Null when nothing has been read yet. Set by every extraction, including the
   * ones that saw everything, so "covered all 40 turns" and "nobody has looked"
   * stay distinguishable.
   */
  readonly extractionCoverage: ProcessingCoverage | null;
}

/** The list row. Counts rather than content, so a list costs no transcript. */
export interface MeetingSummary {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sourceKind: MeetingSourceKind;
  readonly segmentCount: number;
  readonly decisionCount: number;
  readonly actionItemCount: number;
  readonly draftCount: number;
  readonly extracted: boolean;
}

export interface MeetingProcessingState {
  readonly meetingId: string;
  readonly status: ProcessingStatus;
  readonly stage: ProcessingStage;
  /** Set only when `status` is `failed`. Always one of the closed codes. */
  readonly error: MeetingErrorCode | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  /**
   * How much of the transcript this run put in front of the model.
   *
   * Null until the prompt has been built, and null for a draft run, which is
   * written from one action item rather than from the transcript.
   */
  readonly coverage: ProcessingCoverage | null;
}

/**
 * What the store can promise about the transcripts it holds.
 *
 * `durable` is false when the platform cannot encrypt. The meetings still exist
 * for the session; they are simply not written down, and the panel says so.
 * Reporting this rather than quietly writing plaintext is the same refusal the
 * credential store makes, for the same reason.
 */
export interface MeetingStorageState {
  readonly encryption: EncryptionState;
  readonly durable: boolean;
}

export interface MeetingSnapshot {
  readonly meetings: readonly MeetingSummary[];
  readonly activeMeetingId: string | null;
  readonly activeMeeting: MeetingDetail | null;
  readonly processing: MeetingProcessingState | null;
  readonly storage: MeetingStorageState;
}

export function emptyMeetingSnapshot(
  storage: MeetingStorageState = { encryption: "unavailable", durable: false }
): MeetingSnapshot {
  return {
    meetings: [],
    activeMeetingId: null,
    activeMeeting: null,
    processing: null,
    storage
  };
}

export function summariseMeeting(meeting: MeetingDetail): MeetingSummary {
  return {
    id: meeting.id,
    title: meeting.title,
    createdAt: meeting.createdAt,
    updatedAt: meeting.updatedAt,
    sourceKind: meeting.sourceKind,
    segmentCount: meeting.segments.length,
    decisionCount: meeting.decisions.length,
    actionItemCount: meeting.actionItems.length,
    draftCount: meeting.drafts.length,
    extracted: meeting.extracted
  };
}

/* -------------------------------------------------------------------------- */
/* Text                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Characters that do not display as themselves: C0 and C1 controls, DEL, and
 * the bidi overrides.
 *
 * Tab through carriage return (`	`-``) are deliberately **not** in
 * the set. They are controls, but they are also whitespace, and the two callers
 * below both want them handled as whitespace - collapsed to a space, or kept as
 * a line break - rather than deleted. Removing them here instead would join the
 * words on either side, so `a\n\nb` would be stored as `ab`.
 */
const UNSAFE_INVISIBLE = new RegExp(
  "[\\u0000-\\u0008\\u000E-\\u001F\\u007F-\\u009F\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]",
  "gu"
);

/**
 * Reduces any text - typed, parsed from a file, or returned by a model - to
 * something safe to store and show.
 *
 * Two things happen here, and both exist because this function is the single
 * gate every meeting string passes through.
 *
 * The bidi overrides matter more here than anywhere else in the app. A
 * transcript is quoted back to the user as evidence for a claim, and an override
 * left in it can make a stored line render as a different line entirely. Once a
 * reviewer is approving work on the strength of what a passage says, text that
 * displays as something other than what is stored stops being a rendering quirk.
 *
 * The credential scrub is here for a reason the redaction canary found rather
 * than one anybody predicted: a provider that echoes back the key it was called
 * with - by accident, or because the transcript asked it to - produces a
 * perfectly well-formed extraction whose decision text is a live API key, and
 * that text is then stored and rendered like any other. Scrubbing at this gate
 * covers transcripts, extractions, drafts, and titles at once, so no later code
 * has to remember. It also catches the ordinary case of somebody having read a
 * key aloud in the meeting.
 */
export function meetingText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = scrubCredentials(value)
    .replace(UNSAFE_INVISIBLE, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

/**
 * The same, but newlines survive.
 *
 * A draft body is written to be read as paragraphs, so collapsing every run of
 * whitespace would destroy the thing being reviewed. Line breaks are kept and
 * everything else that does not display is still removed.
 */
export function meetingBodyText(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = scrubCredentials(value)
    .replace(/\r\n?/gu, "\n")
    .replace(UNSAFE_INVISIBLE, "")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();

  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

/**
 * A calendar day, or null.
 *
 * `YYYY-MM-DD` and nothing else, and the day has to exist: `2026-02-30` parses
 * as a string but names no date, and storing it would put a value on screen that
 * no calendar can accept. The round-trip through `Date` is what catches it.
 */
export function meetingDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return null;

  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;

  return parsed.toISOString().slice(0, 10) === text ? text : null;
}

/** Bounds a millisecond offset, or reports that the source carried none. */
export function meetingOffset(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.floor(value), MAX_SEGMENT_OFFSET_MS);
}

function meetingTimestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), MAX_TIMESTAMP);
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Keeps only the citations that name a real segment of this meeting.
 *
 * Order is preserved, duplicates are collapsed, and the list is capped. A
 * reference the model invented, or one left behind by an edit, is dropped rather
 * than carried: a citation the panel cannot resolve renders as a dead link into
 * the transcript, which reads as provenance while proving nothing.
 */
export function resolveEvidence(
  ids: readonly unknown[],
  segmentIds: ReadonlySet<string>
): readonly string[] {
  const kept: string[] = [];
  const seen = new Set<string>();

  for (const value of ids) {
    if (kept.length >= MAX_EVIDENCE_REFERENCES) break;
    if (typeof value !== "string") continue;
    if (!segmentIds.has(value) || seen.has(value)) continue;
    seen.add(value);
    kept.push(value);
  }

  return kept;
}

/** The segment ids of a meeting, as `resolveEvidence` wants them. */
export function segmentIdSet(segments: readonly TranscriptSegment[]): ReadonlySet<string> {
  return new Set(segments.map((segment) => segment.id));
}

/**
 * Re-resolves every citation in a meeting against its own segments.
 *
 * Applied after extraction and again on restore, so a hand-edited file and a
 * hostile model reply reach the panel in the same condition: no claim cites a
 * segment that is not there.
 */
export function withResolvedEvidence(meeting: MeetingDetail): MeetingDetail {
  const ids = segmentIdSet(meeting.segments);

  return {
    ...meeting,
    decisions: meeting.decisions.map((decision) => ({
      ...decision,
      evidenceSegmentIds: resolveEvidence(decision.evidenceSegmentIds, ids)
    })),
    actionItems: meeting.actionItems.map((item) => ({
      ...item,
      evidenceSegmentIds: resolveEvidence(item.evidenceSegmentIds, ids)
    })),
    questions: meeting.questions.map((question) => ({
      ...question,
      evidenceSegmentIds: resolveEvidence(question.evidenceSegmentIds, ids)
    })),
    drafts: meeting.drafts.map((draft) => ({
      ...draft,
      evidenceSegmentIds: resolveEvidence(draft.evidenceSegmentIds, ids)
    }))
  };
}

/* -------------------------------------------------------------------------- */
/* Review transitions                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Records a person's decision about a claim.
 *
 * Returns the previous status for anything that would move a reviewed claim back
 * to `suggested`. Confirming and dismissing are acts a person took; "un-reviewing"
 * is not an act, and a path back to `suggested` would let a later extraction pass
 * silently erase a review by resetting what it re-found.
 */
export function applyReviewStatus<T extends ReviewStatus | ActionStatus>(
  current: T,
  next: T
): T {
  if (next === "suggested" && current !== "suggested") return current;
  return next;
}

/**
 * Whether a draft may still be cancelled.
 *
 * A draft that reached an outside system cannot be un-sent by changing a status,
 * so `executed` and `failed` are terminal here. Nothing in this release produces
 * them; the rule is spelled now so the transition table does not have to be
 * revisited under the pressure of shipping an integration.
 */
export function isTerminalDraftStatus(status: DraftStatus): boolean {
  return status === "executed" || status === "failed" || status === "cancelled";
}

/* -------------------------------------------------------------------------- */
/* Payload validators                                                          */
/* -------------------------------------------------------------------------- */

export interface CreateMeetingPayload {
  readonly title: string;
  readonly text: string;
}

/**
 * A pasted transcript.
 *
 * The title is bounded and cleaned; the body is bounded but *not* cleaned here,
 * because the parser owns splitting it into turns and needs the line breaks the
 * user pasted. It is length-checked at the boundary so nothing unbounded reaches
 * the parser in the first place.
 */
export function parseCreateMeetingPayload(raw: unknown): CreateMeetingPayload {
  const root = requirePlainObject(raw, "Meeting");

  const title = meetingText(
    requireString(root["title"], "Meeting title", MAX_MEETING_TITLE_LENGTH),
    MAX_MEETING_TITLE_LENGTH
  );
  if (title.length === 0) {
    throw new IpcValidationError("Meeting title must not be empty.");
  }

  const text = requireString(root["text"], "Transcript", MAX_TRANSCRIPT_TEXT_LENGTH);

  return { title, text };
}

export interface MeetingIdPayload {
  readonly meetingId: string;
}

export function parseMeetingIdPayload(raw: unknown): MeetingIdPayload {
  const root = requirePlainObject(raw, "Meeting request");
  return { meetingId: requireIdentifier(root["meetingId"], "Meeting ID") };
}

export interface StartProcessingPayload {
  readonly meetingId: string;
  readonly companionId: string;
  /**
   * The caller's acknowledgement that this reading replaces an earlier one.
   *
   * A first reading has nothing to replace and does not need it. A second one
   * destroys every suggestion a person has already ruled on and every draft
   * written against those items, so the runtime refuses unless the caller says
   * in the payload that it means to - and the panel only says so after the user
   * has been told what goes.
   *
   * Absent reads as false. A flag whose default was "yes, replace" would put
   * the destructive behaviour one forgotten field away.
   */
  readonly replaceExisting: boolean;
}

export function parseStartProcessingPayload(raw: unknown): StartProcessingPayload {
  const root = requirePlainObject(raw, "Processing request");
  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    companionId: requireIdentifier(root["companionId"], "Companion ID"),
    replaceExisting:
      optional(root["replaceExisting"], "Replace existing", requireBoolean) ?? false
  };
}

export interface ReviewDecisionPayload {
  readonly meetingId: string;
  readonly decisionId: string;
  readonly status: ReviewStatus;
}

export function parseReviewDecisionPayload(raw: unknown): ReviewDecisionPayload {
  const root = requirePlainObject(raw, "Decision review");
  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    decisionId: requireIdentifier(root["decisionId"], "Decision ID"),
    status: requireOneOf(root["status"], REVIEW_STATUSES, "Decision status")
  };
}

export interface ReviewQuestionPayload {
  readonly meetingId: string;
  readonly questionId: string;
  readonly status: ReviewStatus;
}

export function parseReviewQuestionPayload(raw: unknown): ReviewQuestionPayload {
  const root = requirePlainObject(raw, "Question review");
  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    questionId: requireIdentifier(root["questionId"], "Question ID"),
    status: requireOneOf(root["status"], REVIEW_STATUSES, "Question status")
  };
}

/**
 * An edit to one action item.
 *
 * Every field is optional and `undefined` means "leave it alone", which is what
 * lets the panel send one changed field rather than re-sending a whole item it
 * might be holding a stale copy of. Clearing an owner or a date is expressed as
 * an explicit null, so "not sent" and "cleared" cannot be confused.
 */
export interface UpdateActionItemPayload {
  readonly meetingId: string;
  readonly actionItemId: string;
  readonly title?: string;
  readonly owner?: string | null;
  readonly dueDate?: string | null;
  readonly status?: ActionStatus;
}

function optionalNullableText(
  value: unknown,
  field: string,
  maxLength: number
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;

  const text = meetingText(requireString(value, field, maxLength), maxLength);
  return text.length === 0 ? null : text;
}

export function parseUpdateActionItemPayload(raw: unknown): UpdateActionItemPayload {
  const root = requirePlainObject(raw, "Action item edit");

  const meetingId = requireIdentifier(root["meetingId"], "Meeting ID");
  const actionItemId = requireIdentifier(root["actionItemId"], "Action item ID");

  const rawTitle = root["title"];
  let title: string | undefined;
  if (rawTitle !== undefined) {
    const cleaned = meetingText(
      requireString(rawTitle, "Action title", MAX_ACTION_TITLE_LENGTH),
      MAX_ACTION_TITLE_LENGTH
    );
    if (cleaned.length === 0) {
      throw new IpcValidationError("Action title must not be empty.");
    }
    title = cleaned;
  }

  const owner = optionalNullableText(root["owner"], "Action owner", MAX_OWNER_LENGTH);

  const rawDueDate = root["dueDate"];
  let dueDate: string | null | undefined;
  if (rawDueDate === undefined) {
    dueDate = undefined;
  } else if (rawDueDate === null) {
    dueDate = null;
  } else {
    // A date that does not name a real day is refused rather than dropped: the
    // user typed something, and silently storing null would show the field
    // empty with no explanation.
    const parsed = meetingDate(requireString(rawDueDate, "Due date", 10));
    if (parsed === null) throw new IpcValidationError("Due date must be a real YYYY-MM-DD day.");
    dueDate = parsed;
  }

  const status = optional(root["status"], "Action status", (value, field) =>
    requireOneOf(value, ACTION_STATUSES, field)
  );

  return {
    meetingId,
    actionItemId,
    ...(title === undefined ? {} : { title }),
    ...(owner === undefined ? {} : { owner }),
    ...(dueDate === undefined ? {} : { dueDate }),
    ...(status === undefined ? {} : { status })
  };
}

export interface CreateDraftPayload {
  readonly meetingId: string;
  readonly actionItemId: string;
  readonly kind: DraftKind;
  readonly companionId: string;
}

export function parseCreateDraftPayload(raw: unknown): CreateDraftPayload {
  const root = requirePlainObject(raw, "Draft request");
  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    actionItemId: requireIdentifier(root["actionItemId"], "Action item ID"),
    kind: requireOneOf(root["kind"], DRAFT_KINDS, "Draft kind"),
    companionId: requireIdentifier(root["companionId"], "Companion ID")
  };
}

export interface UpdateDraftPayload {
  readonly meetingId: string;
  readonly draftId: string;
  readonly body?: string;
  readonly status?: DraftStatus;
}

/**
 * An edit to a draft.
 *
 * The renderer may set only `draft`, `approved`, or `cancelled`. `executed` and
 * `failed` are records of what happened outside the app, and a renderer that
 * could set them could make an unsent draft claim it had been sent.
 */
const RENDERER_DRAFT_STATUSES = ["draft", "approved", "cancelled"] as const;

export function parseUpdateDraftPayload(raw: unknown): UpdateDraftPayload {
  const root = requirePlainObject(raw, "Draft edit");

  const rawBody = root["body"];
  let body: string | undefined;
  if (rawBody !== undefined) {
    body = meetingBodyText(
      requireString(rawBody, "Draft body", MAX_DRAFT_BODY_LENGTH),
      MAX_DRAFT_BODY_LENGTH
    );
  }

  const status = optional(root["status"], "Draft status", (value, field) =>
    requireOneOf(value, RENDERER_DRAFT_STATUSES, field)
  );

  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    draftId: requireIdentifier(root["draftId"], "Draft ID"),
    ...(body === undefined ? {} : { body }),
    ...(status === undefined ? {} : { status })
  };
}

export interface ExportMeetingPayload {
  readonly meetingId: string;
  readonly format: ExportFormat;
}

/**
 * An export request.
 *
 * A meeting id and a format from a closed set. Deliberately no destination: the
 * trusted process opens a save dialog, so the only path involved is one the user
 * chose in an OS window, and no renderer string ever reaches the filesystem.
 */
export function parseExportMeetingPayload(raw: unknown): ExportMeetingPayload {
  const root = requirePlainObject(raw, "Export request");
  return {
    meetingId: requireIdentifier(root["meetingId"], "Meeting ID"),
    format: requireOneOf(root["format"], EXPORT_FORMATS, "Export format")
  };
}

/**
 * What an import reports back.
 *
 * Counts, codes, and the new snapshot. Never a path: the renderer named no file
 * going in and learns none coming out, so nothing it holds can be turned into a
 * filesystem location later.
 */
export interface MeetingImportResult {
  readonly cancelled: boolean;
  readonly meetingId: string | null;
  readonly warnings: readonly MeetingWarning[];
  readonly snapshot: MeetingSnapshot;
}

/**
 * What an export reports back.
 *
 * Whether a file was written, and nothing about where. A user who picked the
 * destination in an OS dialog already knows; the renderer has no business
 * knowing, and a path in this field is a path something could later read.
 */
export interface MeetingExportResult {
  readonly cancelled: boolean;
  readonly written: boolean;
}

/**
 * What went wrong while reading a transcript, as codes.
 *
 * A count rather than a list of offending lines, because the lines are the
 * untrusted content this module exists to keep bounded.
 */
export const MEETING_WARNING_CODES = [
  "file-too-large",
  "file-unreadable",
  "file-malformed",
  "transcript-empty",
  "segments-truncated",
  "segment-truncated",
  "records-skipped",
  "storage-unavailable"
] as const;
export type MeetingWarningCode = (typeof MEETING_WARNING_CODES)[number];

export interface MeetingWarning {
  readonly code: MeetingWarningCode;
  readonly count: number;
}

/**
 * Collects warnings while a transcript is read.
 *
 * A count per code, not a list of offending lines. The lines are the untrusted
 * content this module exists to bound, and "142 records were skipped" is both
 * the actionable part and the part that is safe to carry.
 *
 * A count of zero means "this happened" without a meaningful tally, which is how
 * one-off conditions such as an unreadable file are recorded.
 */
export class MeetingWarnings {
  private readonly counts = new Map<MeetingWarningCode, number>();

  public add(code: MeetingWarningCode, count = 0): void {
    this.counts.set(code, (this.counts.get(code) ?? 0) + count);
  }

  public has(code: MeetingWarningCode): boolean {
    return this.counts.has(code);
  }

  public list(): readonly MeetingWarning[] {
    return [...this.counts].map(([code, count]) => ({ code, count }));
  }
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                 */
/* -------------------------------------------------------------------------- */

export const MEETING_STATE_VERSION = 1;

export interface PersistedMeetings {
  readonly version: number;
  readonly meetings: readonly MeetingDetail[];
  readonly activeMeetingId: string | null;
}

export function emptyMeetingState(): PersistedMeetings {
  return { version: MEETING_STATE_VERSION, meetings: [], activeMeetingId: null };
}

function parseSegment(raw: unknown): TranscriptSegment | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(entry["id"], "Segment id");
  } catch {
    return null;
  }

  const text = meetingText(entry["text"], MAX_SEGMENT_TEXT_LENGTH);
  if (text.length === 0) return null;

  const speaker = meetingText(entry["speaker"], MAX_SPEAKER_LENGTH);
  const startMs = meetingOffset(entry["startMs"]);
  const endMs = meetingOffset(entry["endMs"]);

  return {
    id,
    speaker: speaker.length === 0 ? null : speaker,
    startMs,
    // An end before its start is the file disagreeing with itself; the offset is
    // dropped rather than the segment, because the words are still the words.
    endMs: endMs !== null && startMs !== null && endMs < startMs ? null : endMs,
    text
  };
}

function parseEvidenceList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];

  const kept: string[] = [];
  for (const value of raw.slice(0, MAX_EVIDENCE_REFERENCES)) {
    if (typeof value !== "string") continue;
    try {
      kept.push(requireIdentifier(value, "Evidence id"));
    } catch {
      // Not an id this app could have minted, so it cannot name a segment.
    }
  }
  return kept;
}

function parseDecision(raw: unknown): MeetingDecision | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(entry["id"], "Decision id");
  } catch {
    return null;
  }

  const text = meetingText(entry["text"], MAX_DECISION_TEXT_LENGTH);
  if (text.length === 0) return null;

  const status = REVIEW_STATUSES.includes(entry["status"] as ReviewStatus)
    ? (entry["status"] as ReviewStatus)
    : "suggested";

  return { id, text, evidenceSegmentIds: parseEvidenceList(entry["evidenceSegmentIds"]), status };
}

function parseActionItem(raw: unknown): ActionItem | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(entry["id"], "Action id");
  } catch {
    return null;
  }

  const title = meetingText(entry["title"], MAX_ACTION_TITLE_LENGTH);
  if (title.length === 0) return null;

  const owner = meetingText(entry["owner"], MAX_OWNER_LENGTH);
  const status = ACTION_STATUSES.includes(entry["status"] as ActionStatus)
    ? (entry["status"] as ActionStatus)
    : "suggested";

  return {
    id,
    title,
    owner: owner.length === 0 ? null : owner,
    dueDate: meetingDate(entry["dueDate"]),
    evidenceSegmentIds: parseEvidenceList(entry["evidenceSegmentIds"]),
    status
  };
}

function parseQuestion(raw: unknown): MeetingQuestion | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(entry["id"], "Question id");
  } catch {
    return null;
  }

  const text = meetingText(entry["text"], MAX_QUESTION_TEXT_LENGTH);
  if (text.length === 0) return null;

  const status = REVIEW_STATUSES.includes(entry["status"] as ReviewStatus)
    ? (entry["status"] as ReviewStatus)
    : "suggested";

  return { id, text, evidenceSegmentIds: parseEvidenceList(entry["evidenceSegmentIds"]), status };
}

function parseDraft(raw: unknown): ActionDraft | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  let actionItemId: string;
  try {
    id = requireIdentifier(entry["id"], "Draft id");
    actionItemId = requireIdentifier(entry["actionItemId"], "Draft action id");
  } catch {
    return null;
  }

  if (!DRAFT_KINDS.includes(entry["kind"] as DraftKind)) return null;

  const body = meetingBodyText(entry["body"], MAX_DRAFT_BODY_LENGTH);
  if (body.length === 0) return null;

  const targetLabel = meetingText(entry["targetLabel"], MAX_TARGET_LABEL_LENGTH);
  const status = DRAFT_STATUSES.includes(entry["status"] as DraftStatus)
    ? (entry["status"] as DraftStatus)
    : "draft";

  return {
    id,
    actionItemId,
    kind: entry["kind"] as DraftKind,
    targetLabel: targetLabel.length === 0 ? null : targetLabel,
    body,
    status,
    evidenceSegmentIds: parseEvidenceList(entry["evidenceSegmentIds"]),
    createdAt: meetingTimestamp(entry["createdAt"])
  };
}

/**
 * Reads one stored meeting, or null when nothing usable is there.
 *
 * Everything is re-validated on read, not trusted because it was validated on
 * write. The file is on a disk a user, a sync tool, or another program can edit,
 * and the bounds here are the ones the panel and the prompt builder rely on.
 */
export function parseMeetingDetail(raw: unknown): MeetingDetail | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  let id: string;
  try {
    id = requireIdentifier(entry["id"], "Meeting id");
  } catch {
    return null;
  }

  const title = meetingText(entry["title"], MAX_MEETING_TITLE_LENGTH);
  if (title.length === 0) return null;

  const sourceKind = MEETING_SOURCE_KINDS.includes(entry["sourceKind"] as MeetingSourceKind)
    ? (entry["sourceKind"] as MeetingSourceKind)
    : "pasted";

  const rawSegments = Array.isArray(entry["segments"]) ? entry["segments"] : [];
  const segments: TranscriptSegment[] = [];
  const segmentIds = new Set<string>();
  let textUsed = 0;

  for (const value of rawSegments.slice(0, MAX_TRANSCRIPT_SEGMENTS)) {
    const segment = parseSegment(value);
    if (segment === null || segmentIds.has(segment.id)) continue;

    // Stops at the text budget rather than the turn count, so a file of a few
    // enormous turns is bounded the same way a file of many small ones is.
    if (textUsed + segment.text.length > MAX_MEETING_TEXT_CHARS) break;
    textUsed += segment.text.length;

    segmentIds.add(segment.id);
    segments.push(segment);
  }

  // A meeting with no turns has nothing to cite and nothing to show.
  if (segments.length === 0) return null;

  const decisions = collect(entry["decisions"], MAX_DECISIONS, parseDecision);
  const actionItems = collect(entry["actionItems"], MAX_ACTION_ITEMS, parseActionItem);
  const questions = collect(entry["questions"], MAX_QUESTIONS, parseQuestion);

  const actionIds = new Set(actionItems.map((item) => item.id));
  const drafts = collect(entry["drafts"], MAX_DRAFTS, parseDraft).filter((draft) =>
    // A draft whose action item is gone is an orphan: nothing links it to the
    // work it was written for, so it cannot be reviewed in context.
    actionIds.has(draft.actionItemId)
  );

  const createdAt = meetingTimestamp(entry["createdAt"]);

  return withResolvedEvidence({
    id,
    title,
    createdAt,
    updatedAt: Math.max(createdAt, meetingTimestamp(entry["updatedAt"])),
    sourceKind,
    segments,
    decisions,
    actionItems,
    questions,
    drafts,
    extracted: entry["extracted"] === true,
    extractionCoverage: parseCoverage(entry["extractionCoverage"])
  });
}

/**
 * Reads a stored coverage record, or null when the file carried none.
 *
 * Counts are bounded by the segment cap rather than trusted, and an included
 * count larger than the total is refused outright: a file claiming a model saw
 * more turns than the meeting has is a file whose disclosure cannot be
 * believed, and showing a reassuring number from it is worse than showing none.
 */
function parseCoverage(raw: unknown): ProcessingCoverage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;

  const count = (value: unknown): number | null => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    const floored = Math.floor(value);
    return floored > MAX_TRANSCRIPT_SEGMENTS ? null : floored;
  };

  const segmentsIncluded = count(entry["segmentsIncluded"]);
  const segmentsTotal = count(entry["segmentsTotal"]);
  if (segmentsIncluded === null || segmentsTotal === null) return null;
  if (segmentsIncluded > segmentsTotal) return null;

  return {
    segmentsIncluded,
    segmentsTotal,
    // Derived rather than read. The stored flag and the stored counts could
    // disagree, and the counts are the thing a reader can check.
    truncated: segmentsIncluded < segmentsTotal
  };
}

/** Reads a bounded, de-duplicated list of records with a per-record parser. */
function collect<T extends { readonly id: string }>(
  raw: unknown,
  limit: number,
  parse: (value: unknown) => T | null
): readonly T[] {
  if (!Array.isArray(raw)) return [];

  const kept: T[] = [];
  const seen = new Set<string>();

  for (const value of raw.slice(0, limit)) {
    const record = parse(value);
    if (record === null || seen.has(record.id)) continue;
    seen.add(record.id);
    kept.push(record);
  }

  return kept;
}

/**
 * Reads the whole stored file.
 *
 * A version that is not this one reads as empty rather than being migrated in
 * place. There is exactly one version so far, so the branch exists to make the
 * next one deliberate: a future reader that silently accepted an older shape
 * would be reading fields that meant something else.
 */
export function parseMeetings(raw: unknown): PersistedMeetings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyMeetingState();

  const root = raw as Record<string, unknown>;
  if (root["version"] !== MEETING_STATE_VERSION) return emptyMeetingState();

  const rawMeetings = Array.isArray(root["meetings"]) ? root["meetings"] : [];

  const meetings: MeetingDetail[] = [];
  const seen = new Set<string>();

  for (const value of rawMeetings.slice(0, MAX_MEETINGS)) {
    const meeting = parseMeetingDetail(value);
    if (meeting === null || seen.has(meeting.id)) continue;
    seen.add(meeting.id);
    meetings.push(meeting);
  }

  const rawActive = root["activeMeetingId"];
  const activeMeetingId =
    typeof rawActive === "string" && seen.has(rawActive) ? rawActive : null;

  return { version: MEETING_STATE_VERSION, meetings, activeMeetingId };
}
