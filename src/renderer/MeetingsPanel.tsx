import { useRef, useState } from "react";
import { Check, Download, FileText, Play, Plus, Trash2, X } from "lucide-react";
import { useFocusTrap } from "./focus-trap.js";
import {
  canDraft,
  describeCoverage,
  describeProcessing,
  describeProviderRoute,
  describeReplacement,
  describeStorage,
  describeWarning,
  draftActionsFor,
  draftLabel,
  draftStatusLabel,
  draftsFor,
  evidenceFor,
  forReview,
  isProcessing,
  replacementCost,
  reviewLabel,
  segmentTime,
  sourceLabel,
  speakerLabel,
  summaryLine
} from "./meeting-chrome.js";
import {
  DRAFT_KINDS,
  type ActionItem,
  type DraftKind,
  type ExportFormat,
  type MeetingDetail,
  type MeetingSnapshot,
  type MeetingWarning,
  type ReviewStatus,
  type UpdateActionItemPayload,
  type UpdateDraftPayload
} from "../shared/meetings.js";
import type { AgentCompanion, AgentConfigStatus } from "../shared/agents.js";

/**
 * Everything the panel can ask the trusted process to do.
 *
 * Gathered into one shape so the component takes callbacks rather than reaching
 * for the bridge itself, which is what keeps it renderable in a test and keeps
 * the list of capabilities it uses countable by reading one interface.
 */
export interface MeetingsPanelActions {
  readonly onCreateFromText: (title: string, text: string) => void;
  readonly onImportFile: () => void;
  readonly onSelect: (meetingId: string) => void;
  readonly onDelete: (meetingId: string) => void;
  /**
   * Starts a reading.
   *
   * `replaceExisting` carries the user's answer to the confirmation, and the
   * trusted process refuses a re-run without it. The panel never sets it from
   * `meeting.extracted` alone: that would make the flag a restatement of what
   * the runtime already knows rather than a record of somebody having been
   * asked.
   */
  readonly onProcess: (
    meetingId: string,
    companionId: string,
    replaceExisting: boolean
  ) => void;
  readonly onCancelProcessing: (meetingId: string) => void;
  readonly onReviewDecision: (
    meetingId: string,
    decisionId: string,
    status: ReviewStatus
  ) => void;
  readonly onReviewQuestion: (
    meetingId: string,
    questionId: string,
    status: ReviewStatus
  ) => void;
  readonly onUpdateAction: (patch: UpdateActionItemPayload) => void;
  readonly onCreateDraft: (
    meetingId: string,
    actionItemId: string,
    kind: DraftKind,
    companionId: string
  ) => void;
  readonly onUpdateDraft: (patch: UpdateDraftPayload) => void;
  readonly onExport: (meetingId: string, format: ExportFormat) => void;
  readonly onClose: () => void;
}

/**
 * The quoted turns behind one claim.
 *
 * Rendered as text, never as markup: this is transcript content, which is the
 * least trusted string on the screen.
 */
function Evidence({
  meeting,
  ids
}: {
  readonly meeting: MeetingDetail;
  readonly ids: readonly string[];
}): React.JSX.Element | null {
  const cited = evidenceFor(meeting, ids);
  if (cited.length === 0) return null;

  return (
    <ul className="mt-evidence">
      {cited.map((segment) => (
        <li key={segment.id} className="mt-evidence-line">
          <span className="mt-evidence-who">{speakerLabel(segment)}</span>
          {segmentTime(segment).length > 0 && (
            <span className="mt-evidence-time">{segmentTime(segment)}</span>
          )}
          <span className="mt-evidence-text">{segment.text}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A text field that commits when the user stops editing, not on every keystroke.
 *
 * Every edit here is an IPC round trip that returns a fresh snapshot, and
 * driving the input's value straight from that snapshot means each character
 * races its own reply: replies that arrive out of order reorder the text, and a
 * re-render mid-word moves the caret to the end. Holding the text locally and
 * committing on blur - or on Enter, for a single-line field - makes the stored
 * value follow the user rather than the other way round.
 *
 * Callers key this on the stored value, so it remounts whenever that value
 * changes underneath - a re-extraction, or an edit made elsewhere - rather than
 * a stale local buffer sitting on top of it. Typing does not change the stored
 * value, so the remount happens on commit and never mid-word.
 */
function CommittedField({
  value,
  label,
  multiline = false,
  readOnly = false,
  placeholder,
  rows,
  className,
  onCommit
}: {
  readonly value: string;
  readonly label: string;
  readonly multiline?: boolean;
  readonly readOnly?: boolean;
  readonly placeholder?: string;
  readonly rows?: number;
  readonly className?: string;
  readonly onCommit: (next: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(value);

  const commit = (): void => {
    if (draft !== value) onCommit(draft);
  };

  if (multiline) {
    return (
      <textarea
        className={className}
        value={draft}
        readOnly={readOnly}
        aria-label={label}
        rows={rows}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
      />
    );
  }

  return (
    <input
      className={className}
      value={draft}
      readOnly={readOnly}
      aria-label={label}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        }
      }}
    />
  );
}

/** The confirm / dismiss pair every suggested claim carries. */
function ReviewControls({
  status,
  onReview
}: {
  readonly status: ReviewStatus;
  readonly onReview: (next: ReviewStatus) => void;
}): React.JSX.Element {
  return (
    <div className="mt-review">
      <span className="mt-status">{reviewLabel(status)}</span>
      {status !== "confirmed" && (
        <button type="button" className="text-btn" onClick={() => onReview("confirmed")}>
          Confirm
        </button>
      )}
      {status !== "dismissed" && (
        <button type="button" className="text-btn" onClick={() => onReview("dismissed")}>
          Dismiss
        </button>
      )}
    </div>
  );
}

function ActionCard({
  meeting,
  item,
  companionId,
  busy,
  actions
}: {
  readonly meeting: MeetingDetail;
  readonly item: ActionItem;
  readonly companionId: string | null;
  readonly busy: boolean;
  readonly actions: MeetingsPanelActions;
}): React.JSX.Element {
  const [draftKind, setDraftKind] = useState<DraftKind>("email");
  const drafts = draftsFor(meeting, item.id);

  return (
    <li className={`mt-card is-${item.status}`}>
      <CommittedField
        key={`${item.id}-title-${item.title}`}
        className="mt-card-title"
        label="Action title"
        value={item.title}
        onCommit={(next) => {
          // An empty title is refused at the boundary, so it is not offered
          // here: the field simply keeps what it had.
          if (next.trim().length === 0) return;
          actions.onUpdateAction({
            meetingId: meeting.id,
            actionItemId: item.id,
            title: next
          });
        }}
      />

      <div className="mt-card-fields">
        <label className="mt-field">
          <span>Owner</span>
          <CommittedField
            key={`${item.id}-owner-${item.owner ?? ""}`}
            label="Action owner"
            value={item.owner ?? ""}
            placeholder="Not stated"
            onCommit={(next) =>
              actions.onUpdateAction({
                meetingId: meeting.id,
                actionItemId: item.id,
                owner: next.trim().length === 0 ? null : next
              })
            }
          />
        </label>

        <label className="mt-field">
          <span>Due</span>
          {/*
            A date input rather than free text, so the only value that can reach
            the trusted process is a calendar day. A date the parser refuses is
            rejected there too; keeping the control narrow means a user never
            meets that rejection.
          */}
          <input
            type="date"
            value={item.dueDate ?? ""}
            onChange={(event) =>
              actions.onUpdateAction({
                meetingId: meeting.id,
                actionItemId: item.id,
                dueDate: event.target.value.length === 0 ? null : event.target.value
              })
            }
          />
        </label>
      </div>

      <Evidence meeting={meeting} ids={item.evidenceSegmentIds} />

      <div className="mt-review">
        <span className="mt-status">{reviewLabel(item.status)}</span>
        {item.status !== "confirmed" && item.status !== "completed" && (
          <button
            type="button"
            className="text-btn"
            onClick={() =>
              actions.onUpdateAction({
                meetingId: meeting.id,
                actionItemId: item.id,
                status: "confirmed"
              })
            }
          >
            Confirm
          </button>
        )}
        {item.status !== "completed" && (
          <button
            type="button"
            className="text-btn"
            onClick={() =>
              actions.onUpdateAction({
                meetingId: meeting.id,
                actionItemId: item.id,
                status: "completed"
              })
            }
          >
            Mark done
          </button>
        )}
        {item.status !== "dismissed" && (
          <button
            type="button"
            className="text-btn"
            onClick={() =>
              actions.onUpdateAction({
                meetingId: meeting.id,
                actionItemId: item.id,
                status: "dismissed"
              })
            }
          >
            Dismiss
          </button>
        )}
      </div>

      {canDraft(item) && (
        <div className="mt-draft-new">
          <label className="mt-field">
            <span>Draft</span>
            <select
              value={draftKind}
              aria-label="Draft kind"
              onChange={(event) => setDraftKind(event.target.value as DraftKind)}
            >
              {DRAFT_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {draftLabel(kind)}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            className="text-btn"
            disabled={busy || companionId === null}
            onClick={() => {
              if (companionId === null) return;
              actions.onCreateDraft(meeting.id, item.id, draftKind, companionId);
            }}
          >
            <Plus size={13} strokeWidth={1.5} aria-hidden="true" /> Write draft
          </button>
        </div>
      )}

      {drafts.map((draft) => {
        const available = draftActionsFor(draft);
        return (
          <article key={draft.id} className={`mt-draft is-${draft.status}`}>
            <header className="mt-draft-head">
              <span className="mt-draft-kind">{draftLabel(draft.kind)}</span>
              {draft.targetLabel !== null && (
                <span className="mt-draft-target">to {draft.targetLabel}</span>
              )}
              {/*
                The state always answers one question: has this left the app?
                In this release the answer is always no, and the label says so
                rather than letting "Approved" imply otherwise.
              */}
              <span className="mt-draft-status">{draftStatusLabel(draft)}</span>
            </header>

            <CommittedField
              key={`${draft.id}-body-${draft.body}`}
              className="mt-draft-body"
              label="Draft body"
              value={draft.body}
              readOnly={!available.canEdit}
              multiline
              rows={6}
              onCommit={(next) =>
                actions.onUpdateDraft({
                  meetingId: meeting.id,
                  draftId: draft.id,
                  body: next
                })
              }
            />

            <div className="mt-draft-actions">
              {available.canApprove && (
                <button
                  type="button"
                  className="text-btn"
                  onClick={() =>
                    actions.onUpdateDraft({
                      meetingId: meeting.id,
                      draftId: draft.id,
                      status: "approved"
                    })
                  }
                >
                  <Check size={13} strokeWidth={1.5} aria-hidden="true" /> Mark approved
                </button>
              )}
              {available.canCancel && (
                <button
                  type="button"
                  className="text-btn"
                  onClick={() =>
                    actions.onUpdateDraft({
                      meetingId: meeting.id,
                      draftId: draft.id,
                      status: "cancelled"
                    })
                  }
                >
                  Discard
                </button>
              )}
              <button
                type="button"
                className="text-btn"
                onClick={() => void navigator.clipboard.writeText(draft.body)}
              >
                Copy
              </button>
            </div>
          </article>
        );
      })}
    </li>
  );
}

/** The paste form, shown when there is nothing open or on request. */
function ImportForm({
  onCreate
}: {
  readonly onCreate: (title: string, text: string) => void;
}): React.JSX.Element {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");

  const ready = title.trim().length > 0 && text.trim().length > 0;

  return (
    <form
      className="mt-import"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        onCreate(title.trim(), text);
        setTitle("");
        setText("");
      }}
    >
      <label className="mt-field">
        <span>Title</span>
        <input
          value={title}
          placeholder="Weekly sync"
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>

      <label className="mt-field">
        <span>Transcript</span>
        <textarea
          value={text}
          rows={8}
          placeholder={"Ada: We should ship on Friday.\nGrace: I will cut the branch."}
          onChange={(event) => setText(event.target.value)}
        />
      </label>

      <button type="submit" className="text-btn" disabled={!ready}>
        Add meeting
      </button>
    </form>
  );
}

/**
 * Meetings: a transcript, and the reviewable work read out of it.
 *
 * The panel is built around one claim it must never overstate. Everything the
 * model produced is labelled a suggestion until a person confirms it, every
 * claim shows the turns it came from, and every draft says whether it has left
 * the application - which, in this release, it never has.
 */
export function MeetingsPanel({
  snapshot,
  companions,
  activeCompanionId,
  config,
  warnings,
  error,
  actions
}: {
  readonly snapshot: MeetingSnapshot;
  readonly companions: readonly AgentCompanion[];
  readonly activeCompanionId: string | null;
  /** The orchestrator's route, so a companion that follows it can be named. */
  readonly config: AgentConfigStatus;
  /** Warnings from the most recent import. Cleared by the next one. */
  readonly warnings: readonly MeetingWarning[];
  /**
   * An application-owned sentence about a request that did not come back.
   *
   * Held by the caller rather than derived here, because the failure is the IPC
   * call itself rather than anything in the snapshot - the snapshot is simply
   * the one from before.
   */
  readonly error: string | null;
  readonly actions: MeetingsPanelActions;
}): React.JSX.Element {
  const trapRef = useRef<HTMLElement>(null);
  useFocusTrap(trapRef);

  const [showTranscript, setShowTranscript] = useState(false);
  const [companionId, setCompanionId] = useState<string | null>(activeCompanionId);
  /**
   * Which meeting the user has been asked about re-reading.
   *
   * Held per meeting rather than as a bare boolean, so switching meetings while
   * the warning is up cannot carry the confirmation across to a different one.
   */
  const [confirmingReplace, setConfirmingReplace] = useState<string | null>(null);

  const meeting = snapshot.activeMeeting;
  const busy = isProcessing(snapshot.processing);
  const storageNotice = describeStorage(snapshot.storage);

  /*
   * Re-checked against the live roster rather than trusted from state. An agent
   * deleted in the command center while this panel is open leaves a selection
   * naming something that is gone, and the trusted process refuses it - so the
   * panel would sit there offering a button that cannot work.
   */
  const selected = companions.some((companion) => companion.id === companionId)
    ? companionId
    : null;
  const inherited = companions.some((companion) => companion.id === activeCompanionId)
    ? activeCompanionId
    : null;
  const chosenCompanion = selected ?? inherited ?? companions[0]?.id ?? null;

  const companion = companions.find((entry) => entry.id === chosenCompanion) ?? null;
  const processing = snapshot.processing;
  const coverageNotice =
    describeCoverage(
      processing !== null && meeting !== null && processing.meetingId === meeting.id
        ? processing.coverage
        : null
    ) ?? describeCoverage(meeting?.extractionCoverage ?? null);

  return (
    <aside className="settings glass mt-panel" role="dialog" ref={trapRef} aria-label="Meetings">
      <header className="set-head">
        <div>
          <span className="eyebrow">Workspace</span>
          <h2>Meetings</h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={actions.onClose}
          aria-label="Close meetings"
        >
          <X size={15} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>

      <div className="set-body">
        {/*
          Shown whenever transcripts are not being kept, and never otherwise.
          A user is told before they invest an hour of review in a meeting that
          will not survive a restart.
        */}
        {storageNotice !== null && <p className="mt-notice">{storageNotice}</p>}

        {/*
          A request that never came back. The wording is the application's own -
          an exception message would carry a path, a channel name, or whatever
          the trusted process was holding when it threw.
        */}
        {error !== null && (
          <p className="mt-error" role="alert">
            {error}
          </p>
        )}

        {warnings.length > 0 && (
          <ul className="mt-warnings">
            {warnings.map((warning) => (
              <li key={warning.code}>{describeWarning(warning)}</li>
            ))}
          </ul>
        )}

        <div className="mt-toolbar">
          <button type="button" className="text-btn" onClick={actions.onImportFile}>
            <FileText size={13} strokeWidth={1.5} aria-hidden="true" /> Import a file
          </button>
        </div>

        {snapshot.meetings.length > 0 && (
          <ul className="mt-list">
            {snapshot.meetings.map((summary) => (
              <li
                key={summary.id}
                className={`mt-row${summary.id === snapshot.activeMeetingId ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  className="mt-row-open"
                  onClick={() => actions.onSelect(summary.id)}
                >
                  <span className="mt-row-title">{summary.title}</span>
                  <span className="mt-row-meta">
                    {sourceLabel(summary.sourceKind)} - {summaryLine(summary)}
                  </span>
                </button>

                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => actions.onDelete(summary.id)}
                  aria-label={`Delete ${summary.title}`}
                >
                  <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}

        {meeting === null ? (
          <>
            <p className="set-hint">
              Paste a transcript or import a file. Nothing is sent anywhere until you ask for it
              to be read, and nothing is ever sent on your behalf.
            </p>
            <ImportForm onCreate={actions.onCreateFromText} />
          </>
        ) : (
          <section className="mt-detail">
            <div className="mt-detail-head">
              <h3>{meeting.title}</h3>
              <p className="mt-detail-meta">
                {sourceLabel(meeting.sourceKind)} - {meeting.segments.length}{" "}
                {meeting.segments.length === 1 ? "turn" : "turns"}
              </p>
            </div>

            <div className="mt-run">
              <label className="mt-field">
                <span>Companion</span>
                <select
                  value={chosenCompanion ?? ""}
                  aria-label="Companion"
                  onChange={(event) => setCompanionId(event.target.value)}
                >
                  {companions.map((companion) => (
                    <option key={companion.id} value={companion.id}>
                      {companion.name}
                    </option>
                  ))}
                </select>
              </label>

              {busy ? (
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => actions.onCancelProcessing(meeting.id)}
                >
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="text-btn"
                  disabled={chosenCompanion === null}
                  onClick={() => {
                    if (chosenCompanion === null) return;
                    // A first reading has nothing to replace and runs straight
                    // away. A second one asks first, and the answer - not the
                    // fact that this is a second one - is what gets sent.
                    if (meeting.extracted) {
                      setConfirmingReplace(meeting.id);
                      return;
                    }
                    actions.onProcess(meeting.id, chosenCompanion, false);
                  }}
                >
                  <Play size={13} strokeWidth={1.5} aria-hidden="true" />{" "}
                  {meeting.extracted ? "Read again" : "Read the transcript"}
                </button>
              )}

              <button
                type="button"
                className="text-btn"
                onClick={() => actions.onExport(meeting.id, "markdown")}
              >
                <Download size={13} strokeWidth={1.5} aria-hidden="true" /> Export
              </button>
            </div>

            {/*
              Where the transcript goes, stated before it goes anywhere. The
              promise this panel makes elsewhere is that nothing is sent on the
              user's behalf, which is true and is a different promise: reading
              through a hosted companion sends the transcript to that provider,
              and the two are easy to hear as one.
            */}
            {chosenCompanion !== null && (
              <p className="mt-route">{describeProviderRoute(companion, config)}</p>
            )}

            {confirmingReplace === meeting.id && !busy && (
              <div className="mt-confirm" role="alert">
                <p>{describeReplacement(replacementCost(meeting))}</p>
                <div className="mt-confirm-actions">
                  <button
                    type="button"
                    className="text-btn"
                    disabled={chosenCompanion === null}
                    onClick={() => {
                      if (chosenCompanion === null) return;
                      setConfirmingReplace(null);
                      actions.onProcess(meeting.id, chosenCompanion, true);
                    }}
                  >
                    Replace and read again
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => setConfirmingReplace(null)}
                  >
                    Keep what is here
                  </button>
                </div>
              </div>
            )}

            {companions.length === 0 && (
              <p className="set-hint">
                There is no companion configured yet. Add one in the command center to have a
                transcript read.
              </p>
            )}

            {meeting.extracted && (
              <p className="set-hint">
                Everything below was proposed by a model reading the transcript. Nothing is
                treated as settled until you confirm it.
              </p>
            )}

            {processing !== null && processing.meetingId === meeting.id && (
              <p className={`mt-progress is-${processing.status}`}>
                {describeProcessing(processing)}
              </p>
            )}

            {/*
              Shown while the reading runs and kept afterwards, because the
              claims below outlive the progress line that produced them. A
              partial reading that stops disclosing itself the moment the
              spinner clears is a partial reading presented as a whole one.
            */}
            {coverageNotice !== null && <p className="mt-notice">{coverageNotice}</p>}

            {meeting.decisions.length > 0 && (
              <>
                <h4 className="mt-heading">Decisions</h4>
                <ul className="mt-claims">
                  {forReview(meeting.decisions).map((decision) => (
                    <li key={decision.id} className={`mt-card is-${decision.status}`}>
                      <p className="mt-claim-text">{decision.text}</p>
                      <Evidence meeting={meeting} ids={decision.evidenceSegmentIds} />
                      <ReviewControls
                        status={decision.status}
                        onReview={(next) =>
                          actions.onReviewDecision(meeting.id, decision.id, next)
                        }
                      />
                    </li>
                  ))}
                </ul>
              </>
            )}

            {meeting.actionItems.length > 0 && (
              <>
                <h4 className="mt-heading">Action items</h4>
                <ul className="mt-claims">
                  {forReview(meeting.actionItems).map((item) => (
                    <ActionCard
                      key={item.id}
                      meeting={meeting}
                      item={item}
                      companionId={chosenCompanion}
                      busy={busy}
                      actions={actions}
                    />
                  ))}
                </ul>
              </>
            )}

            {meeting.questions.length > 0 && (
              <>
                <h4 className="mt-heading">Open questions</h4>
                <ul className="mt-claims">
                  {forReview(meeting.questions).map((question) => (
                    <li key={question.id} className={`mt-card is-${question.status}`}>
                      <p className="mt-claim-text">{question.text}</p>
                      <Evidence meeting={meeting} ids={question.evidenceSegmentIds} />
                      <ReviewControls
                        status={question.status}
                        onReview={(next) =>
                          actions.onReviewQuestion(meeting.id, question.id, next)
                        }
                      />
                    </li>
                  ))}
                </ul>
              </>
            )}

            <button
              type="button"
              className="text-btn mt-transcript-toggle"
              aria-expanded={showTranscript}
              onClick={() => setShowTranscript((open) => !open)}
            >
              {showTranscript ? "Hide transcript" : "Show transcript"}
            </button>

            {showTranscript && (
              <ol className="mt-transcript">
                {meeting.segments.map((segment) => (
                  <li key={segment.id} className="mt-segment" id={`mt-${segment.id}`}>
                    <span className="mt-segment-who">{speakerLabel(segment)}</span>
                    {segmentTime(segment).length > 0 && (
                      <span className="mt-segment-time">{segmentTime(segment)}</span>
                    )}
                    {/* Text, never markup: this is the least trusted string here. */}
                    <span className="mt-segment-text">{segment.text}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
    </aside>
  );
}
