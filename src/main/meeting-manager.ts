/**
 * The meeting runtime: import, extraction, review, drafts, export, deletion.
 *
 * Everything a meeting can have done to it happens here, in the trusted process,
 * and the boundary rules are the ones the rest of this application already
 * follows:
 *
 *   - **The renderer never names a file.** An import opens a native dialog this
 *     class opened; an export opens a save dialog the same way. Neither takes a
 *     path from the chrome, and neither returns one, so there is no round trip
 *     through the renderer that could turn into a filesystem location.
 *
 *   - **One provider path.** Extraction and draft writing both go out through
 *     the injected dispatch port, which is `AgentManager.dispatch`. A second
 *     transport would be a second place for the credential rule to be got right,
 *     and this class never sees a credential at all.
 *
 *   - **One job at a time.** A meeting is processed, or nothing is. Concurrent
 *     runs would race on the same stored record, and the losing write would
 *     silently discard the other's extractions.
 *
 *   - **Nothing runs on its own.** Processing starts because a person asked for
 *     it. Processing state is deliberately not persisted, so a restart shows no
 *     work in flight and resumes none: whatever was running when the app closed
 *     is something the user gets to decide about again.
 *
 *   - **Model output is data.** The reply comes back through the pure parser in
 *     `../shared/meeting-processing.js` and reaches the store as validated
 *     records with app-minted ids. The provider's own error text never becomes a
 *     message, a log line, or a stored field.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  applyReviewStatus,
  emptyMeetingSnapshot,
  MAX_DRAFTS,
  MAX_TRANSCRIPT_FILE_BYTES,
  meetingText,
  MeetingWarnings,
  withResolvedEvidence,
  MAX_MEETING_TITLE_LENGTH,
  type ActionDraft,
  type CreateDraftPayload,
  type CreateMeetingPayload,
  type ExportMeetingPayload,
  type MeetingDetail,
  type MeetingErrorCode,
  type MeetingExportResult,
  type MeetingImportResult,
  type MeetingProcessingState,
  type MeetingSnapshot,
  type MeetingSourceKind,
  type MeetingIdPayload,
  type ProcessingCoverage,
  type ProcessingStage,
  type ReviewDecisionPayload,
  type ReviewQuestionPayload,
  type StartProcessingPayload,
  type UpdateActionItemPayload,
  type UpdateDraftPayload
} from "../shared/meetings.js";
import {
  applyExtraction,
  buildDraftPrompt,
  buildExtractionPrompt,
  meetingErrorForProvider,
  parseDraftResult,
  parseExtractionResult,
  renderMeetingJson,
  renderMeetingMarkdown,
  withDraft
} from "../shared/meeting-processing.js";
import type { ProviderResult } from "../shared/provider-request.js";
import { formatForExtension, parseTranscript } from "./meeting-parser.js";
import { writeFileAtomically } from "./atomic-write.js";
import type { MeetingStore } from "./meeting-store.js";

/** Extensions the transcript picker accepts, re-checked after the dialog. */
const TRANSCRIPT_EXTENSIONS: readonly string[] = [
  ".txt",
  ".md",
  ".markdown",
  ".srt",
  ".vtt",
  ".webvtt",
  ".json"
];

/**
 * Native dialogs, as this module needs them.
 *
 * Injected so the whole runtime is testable without Electron, and so the only
 * way a path enters or leaves this class is through a window the user answered.
 */
export interface MeetingDialogPort {
  readonly openFile: (request: {
    readonly title: string;
    readonly buttonLabel: string;
    readonly filterName: string;
    readonly extensions: readonly string[];
  }) => Promise<string | null>;

  readonly saveFile: (request: {
    readonly title: string;
    readonly buttonLabel: string;
    readonly defaultName: string;
    readonly filterName: string;
    readonly extensions: readonly string[];
  }) => Promise<string | null>;
}

/**
 * One prompt, to one companion, through the app's single provider path.
 *
 * Narrow on purpose: a meeting cannot ask for a browser session, cannot widen a
 * grant, and cannot reach a provider this port does not already route to.
 */
export type MeetingDispatchPort = (request: {
  readonly companionId: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
}) => Promise<ProviderResult>;

/**
 * Whether an agent by this id actually exists.
 *
 * Separate from dispatch, and asked before it, because dispatch cannot answer
 * it: an id naming no agent resolves there to "follow the orchestrator", which
 * is a real route with a real credential. So a companion deleted while this
 * panel was open, or a value that was never an agent at all, would not fail -
 * it would quietly run on the orchestrator's provider and spend its key.
 *
 * Injected as a port rather than reached for, so this class still knows nothing
 * about the agent runtime beyond two questions it may ask it. Required rather
 * than optional: a default of "yes, that exists" is the hole this closes.
 */
export type MeetingCompanionPort = (companionId: string) => boolean;

export interface MeetingManagerOptions {
  readonly store: MeetingStore;
  readonly dialog: MeetingDialogPort;
  readonly dispatch: MeetingDispatchPort;
  readonly hasCompanion: MeetingCompanionPort;
  /** Pushes a snapshot to the chrome. Work advances on its own schedule. */
  readonly publish: (snapshot: MeetingSnapshot) => void;
  /** Injected so timestamps are checkable. */
  readonly now?: () => number;
}

/** Reading a file only if it is small enough to be worth reading. */
type ReadOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "too-large" | "unreadable" };

/**
 * The size is checked before the bytes are pulled in, so a pathological file
 * costs a `stat` rather than a heap the size of the file. The failure reasons
 * are coarse because they become warning codes, and no filesystem error - which
 * would carry the path - escapes.
 */
function readBounded(path: string, maxBytes: number): ReadOutcome {
  try {
    if (statSync(path).size > maxBytes) return { ok: false, reason: "too-large" };
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

/** Strips what a filesystem would object to, leaving a readable stem. */
function safeFileStem(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .replace(/\s+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 60);

  return cleaned.length === 0 ? "meeting" : cleaned;
}

export class MeetingManager {
  private readonly store: MeetingStore;
  private readonly dialog: MeetingDialogPort;
  private readonly dispatch: MeetingDispatchPort;
  private readonly hasCompanion: MeetingCompanionPort;
  private readonly publish: (snapshot: MeetingSnapshot) => void;
  private readonly now: () => number;

  private processing: MeetingProcessingState | null = null;
  private controller: AbortController | null = null;
  private destroyed = false;

  public constructor(options: MeetingManagerOptions) {
    this.store = options.store;
    this.dialog = options.dialog;
    this.dispatch = options.dispatch;
    this.hasCompanion = options.hasCompanion;
    this.publish = options.publish;
    this.now = options.now ?? ((): number => Date.now());
  }

  /* --------------------------------------------------------------------- */
  /* Snapshots                                                             */
  /* --------------------------------------------------------------------- */

  /**
   * What the chrome is allowed to know.
   *
   * The list carries counts only; the transcript travels solely for the meeting
   * the user has open. A window listing forty meetings has no reason to hold
   * forty transcripts, and not sending them is cheaper than trusting the panel
   * not to render them.
   */
  public snapshot(): MeetingSnapshot {
    const storage = this.store.storageState();
    if (this.store.list().length === 0 && this.processing === null) {
      return emptyMeetingSnapshot(storage);
    }

    return {
      meetings: this.store.summaries(),
      activeMeetingId: this.store.activeMeetingId(),
      activeMeeting: this.store.active(),
      processing: this.processing,
      storage
    };
  }

  /** Pushes the current snapshot, unless the window is already gone. */
  public publishState(): void {
    if (this.destroyed) return;
    this.publish(this.snapshot());
  }

  /**
   * Settles anything in flight and stops publishing.
   *
   * Called before the window goes. A run that came back after teardown would be
   * writing into a store nothing is reading and pushing to a renderer that no
   * longer exists.
   */
  public destroy(): void {
    this.destroyed = true;
    this.controller?.abort();
    this.controller = null;
    this.processing = null;
  }

  /* --------------------------------------------------------------------- */
  /* Importing                                                             */
  /* --------------------------------------------------------------------- */

  /** Creates a meeting from text the user pasted. */
  public createFromText(payload: CreateMeetingPayload): MeetingImportResult {
    return this.create(payload.title, payload.text, "plain", "pasted");
  }

  /**
   * Opens a native picker and imports what the user chose.
   *
   * The dialog's filter is advisory on some platforms, so the extension is
   * checked again here rather than assumed. A file that gets past the filter
   * with the wrong extension is read as plain text rather than refused - the
   * user picked it deliberately, and prose is the format that cannot be
   * misread.
   */
  public async importFromFile(): Promise<MeetingImportResult> {
    const path = await this.dialog.openFile({
      title: "Choose a meeting transcript",
      buttonLabel: "Import transcript",
      filterName: "Transcript",
      extensions: ["txt", "md", "markdown", "srt", "vtt", "webvtt", "json"]
    });

    if (path === null) {
      return { cancelled: true, meetingId: null, warnings: [], snapshot: this.snapshot() };
    }

    const extension = extname(path).toLowerCase();
    const warnings = new MeetingWarnings();

    const outcome = readBounded(path, MAX_TRANSCRIPT_FILE_BYTES);
    if (!outcome.ok) {
      warnings.add(outcome.reason === "too-large" ? "file-too-large" : "file-unreadable");
      return {
        cancelled: false,
        meetingId: null,
        warnings: warnings.list(),
        snapshot: this.snapshot()
      };
    }

    const format = TRANSCRIPT_EXTENSIONS.includes(extension)
      ? formatForExtension(extension)
      : "plain";

    // The file's own name is the only title available, and it is a name the user
    // chose. Everything else about the path stays in this process.
    const stem = basenameWithoutExtension(path);

    return this.create(
      meetingText(stem, MAX_MEETING_TITLE_LENGTH) || "Imported transcript",
      outcome.text,
      format,
      sourceKindFor(format)
    );
  }

  private create(
    title: string,
    text: string,
    format: "plain" | "subtitle" | "json",
    sourceKind: MeetingSourceKind
  ): MeetingImportResult {
    const parsed = parseTranscript(text, format);
    const warnings = new MeetingWarnings();
    for (const warning of parsed.warnings) warnings.add(warning.code, warning.count);

    if (parsed.segments.length === 0) {
      return {
        cancelled: false,
        meetingId: null,
        warnings: warnings.list(),
        snapshot: this.snapshot()
      };
    }

    if (!this.store.isDurable()) {
      // Not a failure: the meeting is usable for this session. The panel says so
      // rather than the import appearing to have worked and vanishing later.
      warnings.add("storage-unavailable");
    }

    const timestamp = this.now();
    const meeting: MeetingDetail = {
      // Random rather than sequential: an id minted from a count would collide
      // across a session whose store was trimmed between imports.
      id: `meeting-${randomUUID()}`,
      title,
      createdAt: timestamp,
      updatedAt: timestamp,
      sourceKind,
      segments: parsed.segments,
      decisions: [],
      actionItems: [],
      questions: [],
      drafts: [],
      extracted: false,
      extractionCoverage: null
    };

    this.store.upsert(meeting);
    this.store.setActive(meeting.id);
    this.publishState();

    return {
      cancelled: false,
      meetingId: meeting.id,
      warnings: warnings.list(),
      snapshot: this.snapshot()
    };
  }

  /* --------------------------------------------------------------------- */
  /* Selection and deletion                                                */
  /* --------------------------------------------------------------------- */

  public setActive(payload: MeetingIdPayload): MeetingSnapshot {
    this.store.setActive(payload.meetingId);
    this.publishState();
    return this.snapshot();
  }

  /**
   * Deletes a meeting, cancelling any run against it first.
   *
   * Cancelling first is what stops a run in flight from writing the meeting back
   * out after the delete, which would resurrect a transcript the user asked to
   * be rid of.
   */
  public deleteMeeting(payload: MeetingIdPayload): MeetingSnapshot {
    if (this.processing?.meetingId === payload.meetingId) this.abort("cancelled");

    this.store.remove(payload.meetingId);
    this.publishState();
    return this.snapshot();
  }

  /* --------------------------------------------------------------------- */
  /* Review                                                                */
  /* --------------------------------------------------------------------- */

  public updateDecision(payload: ReviewDecisionPayload): MeetingSnapshot {
    return this.withMeeting(payload.meetingId, (meeting) => ({
      ...meeting,
      decisions: meeting.decisions.map((decision) =>
        decision.id === payload.decisionId
          ? { ...decision, status: applyReviewStatus(decision.status, payload.status) }
          : decision
      )
    }));
  }

  public updateQuestion(payload: ReviewQuestionPayload): MeetingSnapshot {
    return this.withMeeting(payload.meetingId, (meeting) => ({
      ...meeting,
      questions: meeting.questions.map((question) =>
        question.id === payload.questionId
          ? { ...question, status: applyReviewStatus(question.status, payload.status) }
          : question
      )
    }));
  }

  /**
   * Applies an edit to one action item.
   *
   * Fields the payload did not carry are left alone, which is what lets the
   * panel send one changed field without holding a complete copy of the item it
   * might already be stale about.
   */
  public updateActionItem(payload: UpdateActionItemPayload): MeetingSnapshot {
    return this.withMeeting(payload.meetingId, (meeting) => ({
      ...meeting,
      actionItems: meeting.actionItems.map((item) => {
        if (item.id !== payload.actionItemId) return item;

        return {
          ...item,
          ...(payload.title === undefined ? {} : { title: payload.title }),
          ...(payload.owner === undefined ? {} : { owner: payload.owner }),
          ...(payload.dueDate === undefined ? {} : { dueDate: payload.dueDate }),
          ...(payload.status === undefined
            ? {}
            : { status: applyReviewStatus(item.status, payload.status) })
        };
      })
    }));
  }

  /**
   * Edits a draft, refusing to move one that is already final.
   *
   * Nothing in this release produces a final draft. The guard is here so that
   * when something does, an edit cannot quietly reopen a draft that has already
   * left the application.
   */
  public updateDraft(payload: UpdateDraftPayload): MeetingSnapshot {
    return this.withMeeting(payload.meetingId, (meeting) => ({
      ...meeting,
      drafts: meeting.drafts.map((draft) => {
        if (draft.id !== payload.draftId) return draft;
        if (draft.status === "executed" || draft.status === "failed") return draft;

        return {
          ...draft,
          ...(payload.body === undefined ? {} : { body: payload.body }),
          ...(payload.status === undefined ? {} : { status: payload.status })
        };
      })
    }));
  }

  private withMeeting(
    meetingId: string,
    change: (meeting: MeetingDetail) => MeetingDetail
  ): MeetingSnapshot {
    const meeting = this.store.get(meetingId);
    if (meeting === null) return this.snapshot();

    // Re-resolved on the way out, so an edit can never leave a citation pointing
    // at a segment that is no longer there.
    this.store.upsert(withResolvedEvidence({ ...change(meeting), updatedAt: this.now() }));
    this.publishState();
    return this.snapshot();
  }

  /* --------------------------------------------------------------------- */
  /* Processing                                                            */
  /* --------------------------------------------------------------------- */

  /**
   * Starts extraction for one meeting.
   *
   * Returns immediately with the queued state; the work advances on its own and
   * publishes as it goes, which is the same shape an agent run has and for the
   * same reason - a provider call is not something to hold an IPC reply open
   * for.
   */
  public startProcessing(payload: StartProcessingPayload): MeetingSnapshot {
    if (this.destroyed) return this.snapshot();
    if (this.isBusy()) return this.snapshot();

    const meeting = this.store.get(payload.meetingId);
    if (meeting === null) return this.snapshot();

    if (meeting.segments.length === 0) {
      this.settle(payload.meetingId, "failed", "extract", "transcript-empty");
      return this.snapshot();
    }

    /*
     * Asked before anything else that costs something, and asked here rather
     * than trusted from the panel. A disabled button is a courtesy to a user,
     * not a control: it is absent from a replayed payload, from a panel holding
     * a companion deleted a moment ago, and from any future caller. Dispatch
     * cannot make this check for us, because to dispatch a missing agent means
     * "follow the orchestrator" - so an unknown id would not fail, it would run
     * somewhere the user did not choose, on a credential they did not pick.
     */
    if (!this.hasCompanion(payload.companionId)) {
      this.settle(payload.meetingId, "failed", "extract", "unknown-companion");
      return this.snapshot();
    }

    /*
     * A second reading replaces the first one whole: every suggestion a person
     * confirmed, dismissed, or edited, and every draft written against those
     * items. That is a destructive act, so the caller has to say it means it.
     * The panel says so only after showing what would go.
     */
    if (meeting.extracted && !payload.replaceExisting) {
      this.settle(payload.meetingId, "failed", "extract", "replace-unconfirmed");
      return this.snapshot();
    }

    const controller = new AbortController();
    this.controller = controller;
    this.setProcessing(payload.meetingId, "running", "extract", null);

    void this.runExtraction(payload.meetingId, payload.companionId, controller.signal);
    return this.snapshot();
  }

  private async runExtraction(
    meetingId: string,
    companionId: string,
    signal: AbortSignal
  ): Promise<void> {
    const meeting = this.store.get(meetingId);
    if (meeting === null) {
      this.settle(meetingId, "failed", "extract", "internal");
      return;
    }

    const { prompt, coverage } = buildExtractionPrompt(meeting);

    /*
     * Published before the request goes, not after it returns. A long
     * transcript is exactly the case where the user waits longest, and telling
     * them at the end that only the first part was sent is telling them after
     * they have already decided the app was reading their meeting.
     */
    this.setProcessing(meetingId, "running", "extract", null, coverage);

    let result: ProviderResult;
    try {
      result = await this.dispatch({ companionId, prompt, signal });
    } catch {
      // A port that throws is a broken port, not a provider verdict.
      this.settle(meetingId, "failed", "extract", "internal", coverage);
      return;
    }

    if (signal.aborted || this.destroyed) {
      this.settle(meetingId, "cancelled", "extract", null, coverage);
      return;
    }

    if (!result.ok) {
      this.settle(
        meetingId,
        "failed",
        "extract",
        meetingErrorForProvider(result.code),
        coverage
      );
      return;
    }

    const outcome = parseExtractionResult(result.text, meeting);
    if (!outcome.ok) {
      this.settle(meetingId, "failed", "extract", outcome.code, coverage);
      return;
    }

    // Re-read: the meeting may have been edited or deleted while the provider
    // was thinking, and writing back the copy this run started with would undo
    // whatever the user did in the meantime.
    const current = this.store.get(meetingId);
    if (current === null) {
      this.settle(meetingId, "cancelled", "extract", null, coverage);
      return;
    }

    // The coverage stored is this run's, taken from the transcript this run
    // actually sent. Recomputing it from `current` would describe a prompt
    // nobody built, since the segments may have changed underneath.
    this.store.upsert(
      withResolvedEvidence(applyExtraction(current, outcome.result, this.now(), coverage))
    );
    this.settle(meetingId, "succeeded", "extract", null, coverage);
  }

  /**
   * Writes one follow-up draft for an action item.
   *
   * Draft writing occupies the same single job slot as extraction. It reaches
   * the same provider by the same port, and produces a record that nothing sends
   * anywhere.
   */
  public createDraft(payload: CreateDraftPayload): MeetingSnapshot {
    if (this.destroyed || this.isBusy()) return this.snapshot();

    const meeting = this.store.get(payload.meetingId);
    const item = meeting?.actionItems.find((entry) => entry.id === payload.actionItemId) ?? null;
    if (meeting === null || item === null) return this.snapshot();

    // The same gate as extraction, for the same reason: writing a draft is a
    // provider call, and an id naming no agent would make it on a route the
    // user did not choose.
    if (!this.hasCompanion(payload.companionId)) {
      this.settle(payload.meetingId, "failed", "drafts", "unknown-companion");
      return this.snapshot();
    }

    const controller = new AbortController();
    this.controller = controller;
    this.setProcessing(payload.meetingId, "running", "drafts", null);

    void this.runDraft(payload, controller.signal);
    return this.snapshot();
  }

  private async runDraft(payload: CreateDraftPayload, signal: AbortSignal): Promise<void> {
    const meeting = this.store.get(payload.meetingId);
    const item = meeting?.actionItems.find((entry) => entry.id === payload.actionItemId) ?? null;
    if (meeting === null || item === null) {
      this.settle(payload.meetingId, "failed", "drafts", "internal");
      return;
    }

    let result: ProviderResult;
    try {
      result = await this.dispatch({
        companionId: payload.companionId,
        prompt: buildDraftPrompt(meeting, item, payload.kind),
        signal
      });
    } catch {
      this.settle(payload.meetingId, "failed", "drafts", "internal");
      return;
    }

    if (signal.aborted || this.destroyed) {
      this.settle(payload.meetingId, "cancelled", "drafts", null);
      return;
    }

    if (!result.ok) {
      this.settle(payload.meetingId, "failed", "drafts", meetingErrorForProvider(result.code));
      return;
    }

    const outcome = parseDraftResult(result.text);
    if (!outcome.ok) {
      this.settle(payload.meetingId, "failed", "drafts", outcome.code);
      return;
    }

    const current = this.store.get(payload.meetingId);
    if (current === null || !current.actionItems.some((entry) => entry.id === item.id)) {
      this.settle(payload.meetingId, "cancelled", "drafts", null);
      return;
    }

    const draft: ActionDraft = {
      id: `draft-${randomUUID()}`,
      actionItemId: item.id,
      kind: payload.kind,
      targetLabel: outcome.targetLabel,
      body: outcome.body,
      // Born as a draft. Nothing in this release can move it past `approved`,
      // and approval is a person clicking, not a state this method can reach.
      status: "draft",
      evidenceSegmentIds: item.evidenceSegmentIds,
      createdAt: this.now()
    };

    this.store.upsert(withResolvedEvidence(withDraft(current, draft, MAX_DRAFTS)));
    this.settle(payload.meetingId, "succeeded", "drafts", null);
  }

  /** Stops whatever is running against this meeting. */
  public cancelProcessing(payload: MeetingIdPayload): MeetingSnapshot {
    if (this.processing?.meetingId !== payload.meetingId) return this.snapshot();
    this.abort("cancelled");
    this.publishState();
    return this.snapshot();
  }

  private isBusy(): boolean {
    return this.processing?.status === "running" || this.processing?.status === "queued";
  }

  private abort(reason: "cancelled"): void {
    this.controller?.abort();
    this.controller = null;

    if (this.processing !== null && this.isBusy()) {
      this.processing = {
        ...this.processing,
        status: reason,
        error: null,
        updatedAt: this.now()
      };
    }
  }

  private setProcessing(
    meetingId: string,
    status: MeetingProcessingState["status"],
    stage: ProcessingStage,
    error: MeetingErrorCode | null,
    coverage: ProcessingCoverage | null = null
  ): void {
    const timestamp = this.now();
    this.processing = {
      meetingId,
      status,
      stage,
      error,
      startedAt: this.processing?.meetingId === meetingId ? this.processing.startedAt : timestamp,
      updatedAt: timestamp,
      coverage
    };
    this.publishState();
  }

  private settle(
    meetingId: string,
    status: MeetingProcessingState["status"],
    stage: ProcessingStage,
    error: MeetingErrorCode | null,
    coverage: ProcessingCoverage | null = null
  ): void {
    this.controller = null;
    if (this.destroyed) return;
    this.setProcessing(meetingId, status, stage, error, coverage);
  }

  /* --------------------------------------------------------------------- */
  /* Export                                                                */
  /* --------------------------------------------------------------------- */

  /**
   * Writes a meeting to a file the user names in a save dialog.
   *
   * The renderer supplied a meeting id and a format from a closed set; the
   * filename it suggests is derived from the meeting's own title and stripped of
   * anything a filesystem would object to. What comes back is whether a file was
   * written, never where.
   */
  public async exportMeeting(payload: ExportMeetingPayload): Promise<MeetingExportResult> {
    const meeting = this.store.get(payload.meetingId);
    if (meeting === null) return { cancelled: false, written: false };

    const extension = payload.format === "markdown" ? "md" : "json";

    const path = await this.dialog.saveFile({
      title: "Export meeting",
      buttonLabel: "Export",
      defaultName: `${safeFileStem(meeting.title)}.${extension}`,
      filterName: payload.format === "markdown" ? "Markdown" : "JSON",
      extensions: [extension]
    });

    if (path === null) return { cancelled: true, written: false };

    const contents =
      payload.format === "markdown"
        ? renderMeetingMarkdown(meeting)
        : renderMeetingJson(meeting);

    try {
      writeFileAtomically(path, contents);
      return { cancelled: false, written: true };
    } catch {
      // The failure is reported as "not written". The reason would name the
      // path, which is exactly what this method exists not to hand back.
      return { cancelled: false, written: false };
    }
  }
}

/** The file's own name, which is the only title an import has to offer. */
function basenameWithoutExtension(path: string): string {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const name = separator === -1 ? path : path.slice(separator + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}

function sourceKindFor(format: "plain" | "subtitle" | "json"): MeetingSourceKind {
  switch (format) {
    case "subtitle":
      return "subtitle-file";
    case "json":
      return "json-transcript";
    case "plain":
      return "text-file";
  }
}
