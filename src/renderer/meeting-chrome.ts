/**
 * Display logic for the meetings panel.
 *
 * Kept out of the component so the decisions that are easy to get subtly wrong
 * are checkable without rendering anything. Two of them matter more than the
 * rest, and both are about not overstating what the app knows:
 *
 *   - **A suggestion is labelled as one.** `reviewLabel` never says a decision
 *     was made; it says a model proposed one and whether a person has agreed.
 *     The panel has no wording for "the meeting decided X", because the app does
 *     not know that - it knows a model read a transcript and wrote a sentence.
 *
 *   - **A failure says what to do.** `describeError` turns a closed code into a
 *     sentence about the user's next move. None of them quote a provider, which
 *     is remote text, and none of them say "unknown error", which is a sentence
 *     that has never helped anyone.
 */
import {
  isTerminalDraftStatus,
  type ActionDraft,
  type ActionItem,
  type ActionStatus,
  type DraftKind,
  type MeetingDetail,
  type MeetingErrorCode,
  type MeetingProcessingState,
  type MeetingSourceKind,
  type MeetingStorageState,
  type MeetingSummary,
  type MeetingWarning,
  type MeetingWarningCode,
  type ProcessingCoverage,
  type ReviewStatus,
  type TranscriptSegment
} from "../shared/meetings.js";
import { formatOffset } from "../shared/meeting-processing.js";
import {
  providerDescriptor,
  resolvedProvider,
  type AgentCompanion,
  type AgentConfigStatus
} from "../shared/agents.js";

/* -------------------------------------------------------------------------- */
/* Labels                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * How a claim's review state reads.
 *
 * "Suggested" rather than "found" or "detected": the difference between a model
 * proposing something and the app having established it is the entire premise of
 * this panel, and the word on screen is where a user learns it.
 */
export function reviewLabel(status: ReviewStatus | ActionStatus): string {
  switch (status) {
    case "suggested":
      return "Suggested";
    case "confirmed":
      return "Confirmed by you";
    case "dismissed":
      return "Dismissed";
    case "completed":
      return "Done";
  }
}

const SOURCE_LABELS: Readonly<Record<MeetingSourceKind, string>> = {
  pasted: "Pasted transcript",
  "text-file": "Imported text file",
  "subtitle-file": "Imported subtitle file",
  "json-transcript": "Imported JSON transcript"
};

export function sourceLabel(kind: MeetingSourceKind): string {
  return SOURCE_LABELS[kind];
}

const DRAFT_LABELS: Readonly<Record<DraftKind, string>> = {
  email: "Email draft",
  calendar: "Calendar note",
  task: "Task description",
  document: "Document note"
};

export function draftLabel(kind: DraftKind): string {
  return DRAFT_LABELS[kind];
}

/**
 * What a draft's state means, in the terms a reviewer cares about.
 *
 * Every one of these says something about whether the draft has left the
 * application, because that is the only question about a draft that has
 * consequences. In this release the answer is always no.
 */
export function draftStatusLabel(draft: ActionDraft): string {
  switch (draft.status) {
    case "draft":
      return "Draft - not sent";
    case "approved":
      return "Approved - still not sent";
    case "executed":
      return "Sent";
    case "failed":
      return "Failed to send";
    case "cancelled":
      return "Cancelled";
  }
}

/* -------------------------------------------------------------------------- */
/* Processing                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * What went wrong, and what to do about it.
 *
 * Each sentence names the next move. A provider's own message never appears -
 * it is remote text shaped by a transcript this app did not write - so these are
 * the whole of what a user is told, and they have to be worth reading.
 */
export function describeError(code: MeetingErrorCode): string {
  switch (code) {
    case "no-credential":
      return "That companion has no API key. Add one in the command center.";
    case "unsupported-provider":
      return "That companion's provider cannot be reached from this build.";
    case "provider-unavailable":
      return "The model could not be reached. Check your connection and try again.";
    case "provider-refused":
      return "The provider refused the request. Check the key, the model name, and any rate limit.";
    case "malformed-result":
      return "The model did not reply in the expected format. Try again, or try another model.";
    case "transcript-empty":
      return "There is nothing in this transcript to read.";
    case "no-companion":
      return "Choose a companion to do the reading.";
    case "unknown-companion":
      return "That companion no longer exists. Choose another one and try again.";
    case "replace-unconfirmed":
      return "Reading again replaces the previous reading. Confirm it to go ahead.";
    case "storage-unavailable":
      return "This system has no encryption available, so nothing was saved.";
    case "cancelled":
      return "Cancelled.";
    case "internal":
      return "Something went wrong inside the app. Try again.";
  }
}

/**
 * What the panel says when a request to the trusted process did not come back.
 *
 * One sentence, held here rather than at the call site, and deliberately not
 * built from whatever was thrown: a rejection carries a message shaped by the
 * failure, and this application's rule is that the words a user reads are words
 * it wrote.
 */
export const MEETING_REQUEST_FAILED =
  "That did not go through. Nothing was changed. Try again.";

/** What the panel says while work is in flight, or once it has settled. */
export function describeProcessing(state: MeetingProcessingState): string {
  if (state.status === "running" || state.status === "queued") {
    return state.stage === "drafts" ? "Writing a draft..." : "Reading the transcript...";
  }

  switch (state.status) {
    case "succeeded":
      return state.stage === "drafts" ? "Draft ready for review." : "Finished reading.";
    case "cancelled":
      return "Cancelled.";
    case "failed":
      return state.error === null ? "Something went wrong." : describeError(state.error);
  }
}

/** Whether a job is in flight, which is what disables the controls. */
export function isProcessing(state: MeetingProcessingState | null): boolean {
  return state?.status === "running" || state?.status === "queued";
}

/* -------------------------------------------------------------------------- */
/* Coverage                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * What to say when a model was shown less than the whole transcript.
 *
 * Null when it saw everything, so the notice appears only where there is
 * something to disclose. This is the sentence that stops "Reading the
 * transcript..." from being a claim the app cannot keep: a meeting past the
 * prompt budget is stored whole and sent in part, and without this the panel
 * would present conclusions drawn from the first hour of a three-hour meeting
 * exactly as it presents conclusions drawn from all of it.
 *
 * It names both numbers rather than saying "part", because "the first 180 of
 * 460 turns" tells a reviewer where to start reading themselves and "part of
 * it" does not.
 */
export function describeCoverage(coverage: ProcessingCoverage | null): string | null {
  if (coverage === null || !coverage.truncated) return null;

  return `This transcript is longer than one request can carry, so only the first ${coverage.segmentsIncluded} of ${coverage.segmentsTotal} turns were sent to the model. Anything said after that is not reflected below.`;
}

/* -------------------------------------------------------------------------- */
/* Provider route                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Where the transcript goes when this companion reads it.
 *
 * The panel already promises that nothing is sent *on the user's behalf* - no
 * email, no invite, no external system - and that promise is kept. This is the
 * separate thing that is easy to conflate with it: a hosted companion reading a
 * transcript sends that transcript to its provider. Being a local-first
 * application does not make a request to Anthropic a local act, and a user
 * deciding whether to hand over a performance review or a medical conversation
 * is entitled to know which of the two is about to happen.
 *
 * Three honest answers rather than two, because a CLI is neither: the program
 * runs on this machine, and what it does with the text afterwards is the
 * program's business rather than something this app can promise anything about.
 */
export function describeProviderRoute(
  companion: AgentCompanion | null,
  config: AgentConfigStatus
): string {
  const route = resolvedProvider(companion, config);
  const descriptor = providerDescriptor(route.provider);
  const label = descriptor?.label ?? route.provider;

  if (descriptor?.transport === "cli") {
    return `Reading runs ${route.command ?? label} on this machine and hands it the transcript. Where it goes after that is up to that tool.`;
  }

  if (route.provider === "ollama") {
    return `Reading sends the transcript to ${label} on this machine. It does not leave the device.`;
  }

  return `Reading sends the transcript to ${label}, over the internet. Nothing else is sent, and nothing is sent on your behalf.`;
}

/* -------------------------------------------------------------------------- */
/* Re-reading                                                                  */
/* -------------------------------------------------------------------------- */

/** What a second reading would destroy, counted for the confirmation. */
export interface ReplacementCost {
  /** Decisions, actions, and questions a person has confirmed or completed. */
  readonly reviewed: number;
  /** Items a person dismissed, which a re-run would propose again. */
  readonly dismissed: number;
  /** Drafts, every one of which goes: none can be matched to a new item. */
  readonly drafts: number;
}

/**
 * Counts what a re-reading throws away.
 *
 * Rendered into the confirmation, because "this replaces the previous reading"
 * is an abstraction and "this discards 9 items you confirmed and 3 drafts" is a
 * decision. Dismissals are counted separately: losing one is not losing work
 * exactly, but it does mean a claim the user has already rejected comes back.
 */
export function replacementCost(meeting: MeetingDetail): ReplacementCost {
  const claims: readonly { readonly status: ReviewStatus | ActionStatus }[] = [
    ...meeting.decisions,
    ...meeting.actionItems,
    ...meeting.questions
  ];

  return {
    reviewed: claims.filter(
      (claim) => claim.status === "confirmed" || claim.status === "completed"
    ).length,
    dismissed: claims.filter((claim) => claim.status === "dismissed").length,
    drafts: meeting.drafts.length
  };
}

/**
 * The confirmation's own sentence, listing what goes.
 *
 * Built from the counts rather than written once, so a meeting with nothing
 * reviewed gets the short honest version instead of a warning about work that
 * does not exist - which is how a warning becomes something people click
 * through.
 */
export function describeReplacement(cost: ReplacementCost): string {
  const plural = (count: number, word: string): string =>
    `${count} ${count === 1 ? word : `${word}s`}`;

  const parts: string[] = [];
  if (cost.reviewed > 0) parts.push(`${plural(cost.reviewed, "item")} you have reviewed`);
  if (cost.dismissed > 0) parts.push(`${plural(cost.dismissed, "item")} you dismissed`);
  if (cost.drafts > 0) parts.push(plural(cost.drafts, "draft"));

  if (parts.length === 0) {
    return "Reading again replaces everything the model proposed last time. Nothing here has been reviewed yet.";
  }

  const listed =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

  return `Reading again replaces everything the model proposed last time, including ${listed}. Drafts cannot be carried over, because the items they were written about will not exist afterwards.`;
}

/** Whether this meeting is the one being worked on right now. */
export function isProcessingMeeting(
  state: MeetingProcessingState | null,
  meetingId: string
): boolean {
  return isProcessing(state) && state?.meetingId === meetingId;
}

/* -------------------------------------------------------------------------- */
/* Warnings                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * What an import warning means.
 *
 * `storage-unavailable` is the one that is not really a warning about the file.
 * It is the app telling a user something true about their system before they
 * invest an hour of review in a meeting that will not survive a restart.
 */
export function describeWarning(warning: MeetingWarning): string {
  const plural = (word: string): string => (warning.count === 1 ? word : `${word}s`);

  switch (warning.code) {
    case "file-too-large":
      return "That file is too large to import.";
    case "file-unreadable":
      return "That file could not be read.";
    case "file-malformed":
      return "That file is not in a format this can read.";
    case "transcript-empty":
      return "No speech was found in that transcript.";
    case "segments-truncated":
      return "The transcript was long, so only the first part was imported.";
    case "segment-truncated":
      return "A very long turn was split across several segments.";
    case "records-skipped":
      return `${warning.count} ${plural("record")} could not be read and ${
        warning.count === 1 ? "was" : "were"
      } skipped.`;
    case "storage-unavailable":
      return "This system has no encryption available, so this meeting is kept for this session only and will not be saved.";
  }
}

/**
 * What the panel says, permanently, about whether transcripts are being kept.
 *
 * Returns null when they are, so the banner appears only when there is something
 * to disclose rather than reassuring the user on every screen.
 */
export function describeStorage(storage: MeetingStorageState): string | null {
  if (storage.durable) return null;

  return storage.encryption === "no-keyring"
    ? "No keyring is available on this system, so transcripts are not saved to disk. They are kept for this session only."
    : "This system has no encryption available, so transcripts are not saved to disk. They are kept for this session only.";
}

/* -------------------------------------------------------------------------- */
/* Transcript                                                                  */
/* -------------------------------------------------------------------------- */

/** A segment's timestamp, or an empty string when the source carried none. */
export function segmentTime(segment: TranscriptSegment): string {
  return segment.startMs === null ? "" : formatOffset(segment.startMs);
}

export function speakerLabel(segment: TranscriptSegment): string {
  return segment.speaker ?? "Unknown speaker";
}

/**
 * The segments one claim cites, in transcript order.
 *
 * Resolved here rather than in the component so a citation that no longer names
 * a segment simply produces no quote, instead of rendering an empty box that
 * looks like the transcript said nothing.
 */
export function evidenceFor(
  meeting: MeetingDetail,
  evidenceSegmentIds: readonly string[]
): readonly TranscriptSegment[] {
  const wanted = new Set(evidenceSegmentIds);
  return meeting.segments.filter((segment) => wanted.has(segment.id));
}

/* -------------------------------------------------------------------------- */
/* Lists                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * What a reviewer sees, and in what order.
 *
 * Dismissed items sink rather than vanishing: a person who dismissed something
 * by mistake needs to be able to find it, and hiding it outright would make the
 * only way back a re-run that costs a provider call.
 */
export function forReview<T extends { readonly status: ReviewStatus | ActionStatus }>(
  items: readonly T[]
): readonly T[] {
  const rank = (status: ReviewStatus | ActionStatus): number => {
    if (status === "dismissed") return 2;
    if (status === "completed") return 1;
    return 0;
  };

  return [...items].sort((left, right) => rank(left.status) - rank(right.status));
}

/** The drafts written for one action item, oldest first. */
export function draftsFor(
  meeting: MeetingDetail,
  actionItemId: string
): readonly ActionDraft[] {
  return meeting.drafts.filter((draft) => draft.actionItemId === actionItemId);
}

/** Which controls a draft offers. Derived once so the markup cannot disagree. */
export interface DraftActions {
  readonly canEdit: boolean;
  readonly canApprove: boolean;
  readonly canCancel: boolean;
}

export function draftActionsFor(draft: ActionDraft): DraftActions {
  const open = !isTerminalDraftStatus(draft.status);
  return {
    canEdit: open,
    canApprove: draft.status === "draft",
    canCancel: open
  };
}

/**
 * Whether an action item can be drafted against.
 *
 * A dismissed item cannot: someone said it was wrong, and spending a provider
 * call writing an email about it is work nobody asked for.
 */
export function canDraft(item: ActionItem): boolean {
  return item.status !== "dismissed";
}

/**
 * The line under a meeting in the list.
 *
 * Counts, because that is all a summary carries - and because a list of forty
 * meetings has no business holding forty transcripts.
 */
export function summaryLine(summary: MeetingSummary): string {
  if (!summary.extracted) {
    return `${summary.segmentCount} ${summary.segmentCount === 1 ? "turn" : "turns"} - not read yet`;
  }

  const parts = [
    `${summary.decisionCount} ${summary.decisionCount === 1 ? "decision" : "decisions"}`,
    `${summary.actionItemCount} ${summary.actionItemCount === 1 ? "action" : "actions"}`
  ];
  if (summary.draftCount > 0) {
    parts.push(`${summary.draftCount} ${summary.draftCount === 1 ? "draft" : "drafts"}`);
  }

  return parts.join(" - ");
}

/** Warning codes that mean the import produced nothing at all. */
const FATAL_WARNINGS: readonly MeetingWarningCode[] = [
  "file-too-large",
  "file-unreadable",
  "file-malformed",
  "transcript-empty"
];

export function isFatalWarning(warning: MeetingWarning): boolean {
  return FATAL_WARNINGS.includes(warning.code);
}
