import {
  isTerminalStatus,
  type AgentRunState,
  type AgentRunStatus,
  type AgentStep
} from "../shared/agents.js";

/**
 * A run, read as a conversation.
 *
 * The chat page draws the same `AgentRunState` the agent panel does, and this
 * module is the whole of the difference between them. A panel 380px wide shows
 * a run as a log - every step, one line each, in the order they happened, which
 * is right when the page beside it is the thing being read. Given the whole
 * pane, that same log reads as machine output rather than as an answer.
 *
 * So the steps are grouped into turns:
 *
 *   - The task becomes the opening turn, because a person's own words are the
 *     first thing they should see in something shaped like a conversation.
 *   - `message` steps are prose and get the full measure.
 *   - A `tool-call` and the `tool-result` that follows it are **one** turn. They
 *     are two records of a single act, and drawn separately the transcript
 *     reads as though the agent did twice as much as it did.
 *   - `thought` is quiet, and never gets the weight of an answer.
 *   - An `error` keeps its own shape: a run that stopped is not a run that
 *     answered, and the design's rule is that a partial result reads as partial.
 *   - A pending approval is always last, because it is the only turn that is
 *     waiting for the reader rather than telling them something.
 *
 * Nothing here reads or writes state. It is a projection of the snapshot the
 * trusted process already publishes, which is what keeps the chat page and the
 * panel incapable of disagreeing about what happened.
 */

export type ConversationTurn =
  | { readonly kind: "user"; readonly id: string; readonly text: string }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly at: number;
      /** True for the last assistant turn while the run is still advancing. */
      readonly streaming: boolean;
    }
  | { readonly kind: "thought"; readonly id: string; readonly text: string; readonly at: number }
  | {
      readonly kind: "act";
      readonly id: string;
      readonly label: string;
      /** The result's detail, when the act has finished and produced one. */
      readonly detail: string | null;
      /** False while the call has no result yet - the working state. */
      readonly settled: boolean;
      readonly tabId: string | null;
      readonly at: number;
    }
  | {
      readonly kind: "error";
      readonly id: string;
      readonly label: string;
      readonly detail: string | null;
      readonly at: number;
    }
  | {
      readonly kind: "gate";
      readonly id: string;
      readonly summary: string;
      readonly reason: string;
      readonly tabId: string | null;
    };

/**
 * Whether the run is still producing turns, so the last one carries a caret.
 *
 * Every non-terminal status is listed rather than inferred: `paused` and
 * `awaiting-approval` are both waiting on a person, and a caret on either would
 * claim the agent is still writing when it is blocked on the reader.
 */
export function isAdvancing(status: AgentRunStatus | null): boolean {
  if (status === null) return false;
  if (isTerminalStatus(status)) return false;
  return status === "planning" || status === "acting";
}

function pairsWith(call: AgentStep, result: AgentStep | undefined): boolean {
  if (result === undefined) return false;
  if (result.kind !== "tool-result") return false;
  /*
   * Same label, or a result that names the call it answers. The runtime writes
   * both shapes depending on the tool, and a pairing that only matched one
   * would split half the acts back into two turns.
   */
  return result.label === call.label || result.label.startsWith(call.label);
}

/**
 * Project a run into turns.
 *
 * `null` in gives an empty transcript rather than throwing, because the page
 * renders before a run exists and the composer is what creates one.
 */
export function turnsFrom(run: AgentRunState | null): readonly ConversationTurn[] {
  if (run === null) return [];

  const turns: ConversationTurn[] = [];

  if (run.task.trim().length > 0) {
    turns.push({ kind: "user", id: `${run.id}-task`, text: run.task });
  }

  const steps = run.steps;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;

    switch (step.kind) {
      case "message":
        turns.push({
          kind: "assistant",
          id: step.id,
          text: step.detail ?? step.label,
          at: step.at,
          streaming: false
        });
        break;

      case "thought":
        turns.push({ kind: "thought", id: step.id, text: step.label, at: step.at });
        break;

      case "tool-call": {
        // Swallow the result that answers this call: one act, one turn.
        const next = steps[index + 1];
        const settled = pairsWith(step, next);
        turns.push({
          kind: "act",
          id: step.id,
          label: step.label,
          detail: settled ? (next?.detail ?? null) : null,
          settled,
          tabId: step.tabId,
          at: step.at
        });
        if (settled) index += 1;
        break;
      }

      case "tool-result":
        // A result with no call before it. Rare, but it is still something that
        // happened, and dropping it would leave a hole in the account.
        turns.push({
          kind: "act",
          id: step.id,
          label: step.label,
          detail: step.detail,
          settled: true,
          tabId: step.tabId,
          at: step.at
        });
        break;

      case "error":
        turns.push({
          kind: "error",
          id: step.id,
          label: step.label,
          detail: step.detail,
          at: step.at
        });
        break;
    }
  }

  /*
   * The caret goes on the last assistant turn, and only while the run is
   * advancing. A finished run showing a blinking cursor claims to still be
   * writing.
   */
  if (isAdvancing(run.status)) {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn?.kind === "assistant") {
        turns[index] = { ...turn, streaming: true };
        break;
      }
    }
  }

  if (run.pendingApproval !== null) {
    turns.push({
      kind: "gate",
      id: run.pendingApproval.id,
      summary: run.pendingApproval.summary,
      reason: run.pendingApproval.reason,
      tabId: run.pendingApproval.tabId
    });
  }

  return turns;
}

/**
 * One line saying where the run got to, for the strip under the transcript.
 *
 * Deliberately not a status word on its own: "failed" alone tells a reader
 * nothing about whether their work survived.
 */
export function outcomeLine(run: AgentRunState | null): string | null {
  if (run === null) return null;

  switch (run.status) {
    case "done":
      return "Finished.";
    case "failed":
      return "Stopped before finishing. What it collected is above.";
    case "cancelled":
      return "Cancelled. What it collected is above.";
    case "paused":
      return "Paused.";
    case "awaiting-approval":
      return "Waiting for you.";
    default:
      return null;
  }
}
