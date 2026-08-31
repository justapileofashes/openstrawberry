import { useRef, useState } from "react";
import { Check, Download, Pause, Play, Plus, Trash2, X } from "lucide-react";
import { useFocusTrap } from "./focus-trap.js";
import {
  buildWorkflowDraft,
  describeArmOutcome,
  describeNextRun,
  describeReach,
  describeRun,
  describeStatus,
  describeStep,
  emptyWorkflowForm,
  isRunLive,
  previewAuthority,
  WorkflowFormError,
  type WorkflowForm
} from "./workflow-chrome.js";
import type { WorkflowSnapshot } from "../shared/workflow-runs.js";
import type { WorkflowDraft } from "../shared/workflows.js";
import { SelectField } from "./SelectField.js";

const WEEKDAYS: readonly string[] = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday"
];

/**
 * The form for a new workflow.
 *
 * Deliberately small. It builds one of two shapes against one address, which is
 * enough to be useful and little enough that the review card below it is the
 * whole truth about what will happen. A richer editor belongs behind this, not
 * instead of it: the thing that must not be skipped is reading the authority.
 */
function NewWorkflow({
  onCreate
}: {
  readonly onCreate: (draft: WorkflowDraft) => void;
}): React.JSX.Element {
  const [form, setForm] = useState<WorkflowForm>(emptyWorkflowForm());
  const [error, setError] = useState<string | null>(null);
  const authority = previewAuthority(form);

  const patch = (change: Partial<WorkflowForm>): void => {
    setForm((current) => ({ ...current, ...change }));
    setError(null);
  };

  const submit = (): void => {
    try {
      onCreate(buildWorkflowDraft(form));
      setForm(emptyWorkflowForm());
      setError(null);
    } catch (cause) {
      setError(cause instanceof WorkflowFormError ? cause.message : "That could not be saved.");
    }
  };

  return (
    <section className="wf-new">
      <h3>New workflow</h3>

      <label className="wf-field">
        <span>Name</span>
        <input
          type="text"
          value={form.name}
          onChange={(event) => patch({ name: event.target.value })}
          placeholder="Friday invoice sweep"
        />
      </label>

      <label className="wf-field">
        <span>Page</span>
        <input
          type="text"
          value={form.address}
          onChange={(event) => patch({ address: event.target.value })}
          placeholder="https://example.com/orders"
        />
      </label>
      <p className="set-hint">
        This address is the whole of what the workflow may reach. It cannot follow a link
        somewhere else.
      </p>

      {/* A div rather than a label: the control is a button, and a button
          inside a label is two things competing for the same click. */}
      <div className="wf-field">
        <span>What it does</span>
        <SelectField
          label="What it does"
          value={form.shape}
          options={[
            { value: "extract", label: "Collect rows into a file" },
            { value: "read", label: "Read the page" }
          ]}
          onChange={(shape) => patch({ shape })}
        />
      </div>

      {form.shape === "extract" && (
        <label className="wf-field">
          <span>Columns</span>
          <input
            type="text"
            value={form.columns}
            onChange={(event) => patch({ columns: event.target.value })}
            placeholder="Product, Price, Status"
          />
        </label>
      )}

      <label className="wf-toggle">
        <input
          type="checkbox"
          checked={form.weekly}
          onChange={(event) => patch({ weekly: event.target.checked })}
        />
        <span>Run every week</span>
      </label>

      {form.weekly && (
        <div className="wf-schedule">
          <div className="wf-field">
            <span>Day</span>
            <SelectField
              label="Day"
              value={String(form.weekday)}
              options={WEEKDAYS.map((day, index) => ({ value: String(index), label: day }))}
              onChange={(weekday) => patch({ weekday: Number(weekday) })}
            />
          </div>

          <label className="wf-field">
            <span>Time</span>
            <input
              type="time"
              value={`${String(Math.floor(form.minuteOfDay / 60)).padStart(2, "0")}:${String(
                form.minuteOfDay % 60
              ).padStart(2, "0")}`}
              onChange={(event) => {
                const [hours, minutes] = event.target.value.split(":");
                patch({ minuteOfDay: Number(hours ?? 0) * 60 + Number(minutes ?? 0) });
              }}
            />
          </label>
        </div>
      )}

      <label className="wf-toggle">
        <input
          type="checkbox"
          checked={form.unattended}
          onChange={(event) => patch({ unattended: event.target.checked })}
        />
        <span>Open the page without asking each time</span>
      </label>
      <p className="set-hint">
        {form.unattended
          ? "It will open the page you named on its own. It still cannot submit a form, send anything, or change an account without asking."
          : "It will ask before opening the page, every run."}{" "}
        Scheduled runs happen only while OpenStrawberry is open.
      </p>

      {/*
        The review sentence comes from the workflow this form would build, not
        from the form. A summary written beside the thing it summarises is one
        that can drift from it.
      */}
      {authority !== null && <p className="wf-authority">{authority}</p>}

      {error !== null && <p className="wf-error">{error}</p>}

      <button type="button" className="text-btn" onClick={submit}>
        <Plus size={13} strokeWidth={1.5} aria-hidden="true" /> Save as draft
      </button>
    </section>
  );
}

/**
 * Workflows: the library, the run history, and whatever is waiting for an answer.
 *
 * A workflow is inert until it is armed, and arming names the version that was
 * on screen - so the button carries what the reader read, and a workflow that
 * changed underneath refuses rather than arming something else.
 */
export function WorkflowsPanel({
  snapshot,
  now,
  onCreate,
  onSetArmed,
  onStart,
  onCancel,
  onDelete,
  onDecide,
  onSaveArtifact,
  onClose
}: {
  readonly snapshot: WorkflowSnapshot;
  readonly now: number;
  readonly onCreate: (draft: WorkflowDraft) => void;
  readonly onSetArmed: (workflowId: string, version: number, armed: boolean) => void;
  readonly onStart: (workflowId: string) => void;
  readonly onCancel: () => void;
  readonly onDelete: (workflowId: string) => void;
  readonly onDecide: (runId: string, approvalId: string, allow: boolean) => void;
  readonly onSaveArtifact: (runId: string, artifactId: string) => void;
  readonly onClose: () => void;
}): React.JSX.Element {
  const trapRef = useRef<HTMLElement>(null);
  useFocusTrap(trapRef);

  const nextRun = describeNextRun(snapshot.nextRunAt, now);
  const pending = snapshot.pendingApproval;

  return (
    <aside className="settings glass" role="dialog" ref={trapRef} aria-label="Workflows">
      <header className="set-head">
        <div>
          <span className="eyebrow">Agents</span>
          <h2>Workflows</h2>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close workflows">
          <X size={15} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </header>

      <div className="set-body">
        {/*
          The storage disclosure, stated where it is true rather than hidden in a
          settings page: on a machine that cannot encrypt, these workflows last
          only as long as this session.
        */}
        {!snapshot.storage.durable && (
          <p className="wf-error">
            This system cannot encrypt stored data, so workflows are kept for this session only.
          </p>
        )}

        {pending !== null && (
          <section className="wf-gate">
            <p className="wf-gate-summary">{pending.summary}</p>
            <p className="set-hint">{pending.reason}</p>
            <div className="pl-decide">
              <button
                type="button"
                className="text-btn"
                onClick={() => onDecide(pending.runId, pending.id, true)}
              >
                Allow
              </button>
              <button
                type="button"
                className="text-btn"
                onClick={() => onDecide(pending.runId, pending.id, false)}
              >
                Deny
              </button>
            </div>
          </section>
        )}

        {nextRun !== null && <p className="set-hint">{nextRun}</p>}

        {snapshot.workflows.length === 0 ? (
          <p className="pl-empty">
            No workflows yet. A workflow is saved as a draft, and does nothing until you arm it.
          </p>
        ) : (
          snapshot.workflows.map((workflow) => (
            <section key={workflow.id} className="wf-row">
              <div className="pl-plan-head">
                <div>
                  <h3 className="pl-goal">{workflow.name}</h3>
                  <p className="pl-plan-meta">
                    {describeStatus(workflow)} &middot; v{workflow.version} &middot;{" "}
                    {workflow.stepCount} {workflow.stepCount === 1 ? "step" : "steps"}
                  </p>
                  <p className="pl-step-meta">{describeReach(workflow)}</p>
                </div>

                <div className="pl-plan-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={snapshot.activeRunId !== null}
                    onClick={() => onStart(workflow.id)}
                    aria-label={`Run ${workflow.name} now`}
                  >
                    <Play size={14} strokeWidth={1.5} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() =>
                      onSetArmed(workflow.id, workflow.version, workflow.status !== "enabled")
                    }
                    aria-label={
                      workflow.status === "enabled"
                        ? `Pause ${workflow.name}`
                        : `Arm ${workflow.name}`
                    }
                  >
                    {workflow.status === "enabled" ? (
                      <Pause size={14} strokeWidth={1.5} aria-hidden="true" />
                    ) : (
                      <Check size={14} strokeWidth={1.5} aria-hidden="true" />
                    )}
                  </button>

                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => onDelete(workflow.id)}
                    aria-label={`Delete ${workflow.name}`}
                  >
                    <Trash2 size={14} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </section>
          ))
        )}

        <NewWorkflow onCreate={onCreate} />

        {snapshot.runs.length > 0 && (
          <section className="wf-runs">
            <h3>Runs</h3>

            {/* Newest first: the one that just happened is the one being read. */}
            {[...snapshot.runs].reverse().map((run) => (
              <article key={run.id} className={`wf-run is-${run.status}`}>
                <div className="pl-plan-head">
                  <div>
                    <h4 className="pl-goal">{run.workflowName}</h4>
                    <p className="pl-plan-meta">
                      {run.status} &middot; {run.trigger === "schedule" ? "scheduled" : "started by you"}{" "}
                      &middot; v{run.workflowVersion}
                    </p>
                    <p className="pl-step-meta">{describeRun(run)}</p>
                  </div>

                  {isRunLive(run) && (
                    <div className="pl-plan-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={onCancel}
                        aria-label={`Stop ${run.workflowName}`}
                      >
                        <X size={14} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>

                <ul className="pl-steps">
                  {run.steps.map((step) => (
                    <li key={step.stepId} className={`pl-step is-${step.status}`}>
                      <div className="pl-step-head">
                        <span className="pl-step-title">{step.title}</span>
                        <span className="pl-step-status">{describeStep(step)}</span>
                      </div>
                    </li>
                  ))}
                </ul>

                {run.artifacts.map((artifact) => (
                  <button
                    key={artifact.id}
                    type="button"
                    className="text-btn"
                    onClick={() => onSaveArtifact(run.id, artifact.id)}
                  >
                    <Download size={13} strokeWidth={1.5} aria-hidden="true" /> Save {artifact.label}
                  </button>
                ))}
              </article>
            ))}
          </section>
        )}
      </div>
    </aside>
  );
}

export { describeArmOutcome };
