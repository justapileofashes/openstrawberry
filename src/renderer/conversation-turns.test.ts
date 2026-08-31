import { describe, expect, it } from "vitest";

import type { AgentRunState, AgentStep, AgentStepKind } from "../shared/agents.js";
import { groupRunsByDay, isAdvancing, outcomeLine, turnsFrom } from "./conversation-turns.js";

let sequence = 0;

function step(kind: AgentStepKind, label: string, detail: string | null = null): AgentStep {
  sequence += 1;
  return { id: `s${sequence}`, kind, label, detail, tabId: null, at: 1_700_000_000_000 + sequence };
}

function run(over: Partial<AgentRunState> = {}): AgentRunState {
  return {
    id: "run-1",
    companionId: "agent-1",
    task: "Pull the plan names and prices",
    status: "acting",
    steps: [],
    pendingApproval: null,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    ...over
  };
}

describe("turnsFrom", () => {
  it("returns nothing for no run, rather than throwing", () => {
    expect(turnsFrom(null)).toEqual([]);
  });

  it("opens with the person's own words", () => {
    const turns = turnsFrom(run({ steps: [] }));
    expect(turns[0]).toMatchObject({ kind: "user", text: "Pull the plan names and prices" });
  });

  it("omits an empty task rather than drawing a blank bubble", () => {
    expect(turnsFrom(run({ task: "   " }))).toEqual([]);
  });

  it("folds a tool call and its result into one act", () => {
    // Two records of a single act. Drawn separately, the transcript claims the
    // agent did twice as much as it did.
    const turns = turnsFrom(
      run({
        steps: [step("tool-call", "page_rows"), step("tool-result", "page_rows", "5 rows")]
      })
    );
    const acts = turns.filter((turn) => turn.kind === "act");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ label: "page_rows", detail: "5 rows", settled: true });
  });

  it("pairs a result whose label extends the call's", () => {
    const turns = turnsFrom(
      run({
        steps: [step("tool-call", "page_rows"), step("tool-result", "page_rows · 5 rows", "ok")]
      })
    );
    expect(turns.filter((turn) => turn.kind === "act")).toHaveLength(1);
  });

  it("leaves an unanswered call unsettled, which is the working state", () => {
    const turns = turnsFrom(run({ steps: [step("tool-call", "page_rows")] }));
    const act = turns.find((turn) => turn.kind === "act");
    expect(act).toMatchObject({ settled: false, detail: null });
  });

  it("does not swallow a result belonging to a different call", () => {
    const turns = turnsFrom(
      run({ steps: [step("tool-call", "page_rows"), step("tool-result", "screenshot", "x")] })
    );
    expect(turns.filter((turn) => turn.kind === "act")).toHaveLength(2);
  });

  it("keeps an orphan result rather than leaving a hole in the account", () => {
    const turns = turnsFrom(run({ steps: [step("tool-result", "page_rows", "5 rows")] }));
    expect(turns.filter((turn) => turn.kind === "act")).toHaveLength(1);
  });

  it("gives a message its detail, falling back to the label", () => {
    const turns = turnsFrom(
      run({
        steps: [step("message", "short", "the full answer"), step("message", "only a label")]
      })
    );
    const messages = turns.filter((turn) => turn.kind === "assistant");
    expect(messages[0]).toMatchObject({ text: "the full answer" });
    expect(messages[1]).toMatchObject({ text: "only a label" });
  });

  it("marks only the last assistant turn as streaming, and only while advancing", () => {
    const turns = turnsFrom(
      run({
        status: "acting",
        steps: [step("message", "first"), step("message", "second")]
      })
    );
    const messages = turns.filter((turn) => turn.kind === "assistant");
    expect(messages[0]).toMatchObject({ streaming: false });
    expect(messages[1]).toMatchObject({ streaming: true });
  });

  it("never leaves a caret on a finished run", () => {
    for (const status of ["done", "failed", "cancelled", "idle"] as const) {
      const turns = turnsFrom(run({ status, steps: [step("message", "answer")] }));
      const messages = turns.filter((turn) => turn.kind === "assistant");
      expect(messages.every((turn) => turn.kind === "assistant" && !turn.streaming)).toBe(true);
    }
  });

  it("puts a pending approval last, after everything that has happened", () => {
    const turns = turnsFrom(
      run({
        status: "awaiting-approval",
        steps: [step("message", "about to save")],
        pendingApproval: {
          id: "a1",
          runId: "run-1",
          toolName: "save_file",
          summary: "Write a file to your machine",
          reason: "This tool writes outside the browser",
          tabId: null
        }
      })
    );
    expect(turns.at(-1)).toMatchObject({ kind: "gate", summary: "Write a file to your machine" });
  });

  it("keeps an error as its own turn", () => {
    const turns = turnsFrom(
      run({ status: "failed", steps: [step("error", "Stopped at the row limit", "50 of 120")] })
    );
    expect(turns.at(-1)).toMatchObject({
      kind: "error",
      label: "Stopped at the row limit",
      detail: "50 of 120"
    });
  });

  it("preserves the order things happened in", () => {
    const turns = turnsFrom(
      run({
        steps: [
          step("thought", "reading the page"),
          step("tool-call", "page_rows"),
          step("tool-result", "page_rows", "5 rows"),
          step("message", "I found five rows")
        ]
      })
    );
    expect(turns.map((turn) => turn.kind)).toEqual(["user", "thought", "act", "assistant"]);
  });
});

describe("isAdvancing", () => {
  it("is true only while work is actually happening", () => {
    expect(isAdvancing("planning")).toBe(true);
    expect(isAdvancing("acting")).toBe(true);
  });

  it("is false for every state that is waiting or over", () => {
    for (const status of ["idle", "awaiting-approval", "paused", "done", "failed", "cancelled"] as const) {
      expect(isAdvancing(status)).toBe(false);
    }
    expect(isAdvancing(null)).toBe(false);
  });

  it("is false while awaiting approval, which is waiting on a person", () => {
    // A caret here would claim the agent is still writing when it is blocked.
    expect(isAdvancing("awaiting-approval")).toBe(false);
  });
});

describe("groupRunsByDay", () => {
  const at = (year: number, month: number, day: number, hour = 12): number =>
    new Date(year, month - 1, day, hour).getTime();

  const now = at(2026, 8, 31, 9);

  it("groups by the local calendar, not by a 24-hour window", () => {
    // Eleven last night is yesterday at nine this morning. Subtracting
    // milliseconds would still be calling it today.
    const groups = groupRunsByDay(
      [
        run({ id: "a", startedAt: at(2026, 8, 31, 8) }),
        run({ id: "b", startedAt: at(2026, 8, 30, 23) })
      ],
      now
    );
    expect(groups.map((group) => group.label)).toEqual(["Today", "Yesterday"]);
  });

  it("puts anything older in one bucket", () => {
    const groups = groupRunsByDay(
      [
        run({ id: "a", startedAt: at(2026, 8, 20) }),
        run({ id: "b", startedAt: at(2025, 1, 1) })
      ],
      now
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBe("Earlier");
    expect(groups[0]?.runs).toHaveLength(2);
  });

  it("orders newest first, within a group and across them", () => {
    const groups = groupRunsByDay(
      [
        run({ id: "old", startedAt: at(2026, 8, 20) }),
        run({ id: "early-today", startedAt: at(2026, 8, 31, 6) }),
        run({ id: "late-today", startedAt: at(2026, 8, 31, 8) })
      ],
      now
    );
    expect(groups[0]?.label).toBe("Today");
    expect(groups[0]?.runs.map((entry) => entry.id)).toEqual(["late-today", "early-today"]);
    expect(groups.at(-1)?.label).toBe("Earlier");
  });

  it("answers empty for no runs, so the list can hide itself", () => {
    expect(groupRunsByDay([], now)).toEqual([]);
  });

  it("does not mutate the array it was given", () => {
    const runs = [
      run({ id: "a", startedAt: at(2026, 8, 20) }),
      run({ id: "b", startedAt: at(2026, 8, 31) })
    ];
    groupRunsByDay(runs, now);
    expect(runs.map((entry) => entry.id)).toEqual(["a", "b"]);
  });
});

describe("outcomeLine", () => {
  it("says what became of the work rather than naming a status", () => {
    expect(outcomeLine(run({ status: "failed" }))).toContain("collected is above");
    expect(outcomeLine(run({ status: "cancelled" }))).toContain("collected is above");
    expect(outcomeLine(run({ status: "done" }))).toBe("Finished.");
  });

  it("says nothing while the run is still going", () => {
    expect(outcomeLine(run({ status: "acting" }))).toBeNull();
    expect(outcomeLine(run({ status: "planning" }))).toBeNull();
    expect(outcomeLine(null)).toBeNull();
  });
});
