import { Plus } from "lucide-react";

import type { AgentRunState } from "../shared/agents.js";
import { groupRunsByDay } from "./conversation-turns.js";

/**
 * The conversations this machine still holds, beside the one being read.
 *
 * Until the trusted process could be asked which run to show, this list could
 * not exist: the transcript resolved to whatever `visibleRun` picked, so a row
 * here would have looked like a choice and done nothing. `agent:select-run` is
 * what made it honest.
 *
 * The list is bounded by the runtime rather than by this component -
 * `MAX_RUNS_RETAINED` is twenty - so there is no pagination to design and no
 * promise of history that outlives what is actually kept.
 */
export function ConversationList({
  runs,
  activeRunId,
  now,
  onSelect,
  onNew
}: {
  readonly runs: readonly AgentRunState[];
  readonly activeRunId: string | null;
  readonly now: number;
  readonly onSelect: (runId: string) => void;
  readonly onNew: () => void;
}): React.JSX.Element {
  const groups = groupRunsByDay(runs, now);

  return (
    <aside className="cl" aria-label="Conversations">
      <div className="cl-head">
        <span className="cl-title">Conversations</span>
        <button type="button" className="cl-new" onClick={onNew} aria-label="Start a new conversation">
          <Plus size={13} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>

      <div className="cl-scroll">
        {groups.map((group) => (
          <div key={group.label} className="cl-group">
            <span className="cl-day">{group.label}</span>

            {group.runs.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="cl-row"
                data-active={entry.id === activeRunId ? "" : undefined}
                aria-current={entry.id === activeRunId}
                onClick={() => onSelect(entry.id)}
              >
                {/*
                  The task, as the person wrote it. Truncation is the
                  stylesheet's job rather than a slice here, so a wider pane
                  shows more of it instead of the same clipped string.
                */}
                <span className="cl-task">{entry.task}</span>
                <span className="cl-meta">{describeAge(entry, now)}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </aside>
  );
}

/**
 * How long ago, in the coarsest unit that is still true.
 *
 * A conversation list is read at a glance, and "13 days ago" answers the
 * question a person is actually asking better than a timestamp does.
 */
function describeAge(run: AgentRunState, now: number): string {
  const elapsed = Math.max(0, now - run.startedAt);
  const minutes = Math.floor(elapsed / 60_000);

  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr`;

  const days = Math.floor(hours / 24);
  return `${days} d`;
}
