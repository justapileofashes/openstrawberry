import { useEffect, useRef } from "react";
import { Shield, Sparkles } from "lucide-react";

import type { AgentRunState } from "../shared/agents.js";
import { outcomeLine, turnsFrom } from "./conversation-turns.js";

/**
 * The transcript, given the whole pane.
 *
 * The agent panel shows the same run as a log beside a page being read. Here
 * the run *is* the page, so it is drawn as turns: the person's words, the
 * agent's answers, what it did, and whatever it is waiting to be allowed.
 *
 * The column is 760px because that is the launcher composer's `max-width`, and
 * the composer is the one element that survives the move from the launcher into
 * this view. Measuring the transcript to it is what makes the two read as one
 * surface rather than two pages that happen to follow each other.
 */
export function Conversation({
  run,
  agentName,
  onDecide,
  onRevealTab
}: {
  readonly run: AgentRunState | null;
  readonly agentName: string;
  readonly onDecide: (approvalId: string, allow: boolean) => void;
  readonly onRevealTab: (tabId: string) => void;
}): React.JSX.Element {
  const turns = turnsFrom(run);
  const outcome = outcomeLine(run);
  const endRef = useRef<HTMLDivElement>(null);

  /*
   * Follow the newest turn. Anchored to a marker after the last turn rather than
   * to a scroll height, so it lands in the same place whether the turn that
   * arrived was a line of prose or a block of tool output.
   */
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [turns.length, run?.status]);

  return (
    <div className="cv" role="log" aria-label="Conversation" aria-live="polite">
      <div className="cv-column">
        {turns.map((turn) => {
          switch (turn.kind) {
            case "user":
              return (
                <div key={turn.id} className="cv-turn cv-user">
                  <div className="cv-said">{turn.text}</div>
                </div>
              );

            case "assistant":
              return (
                <div key={turn.id} className="cv-turn cv-agent">
                  <div className="cv-who">
                    <span className="cv-mark" aria-hidden="true">
                      <Sparkles size={11} strokeWidth={1.8} />
                    </span>
                    <span className="cv-who-name">{agentName}</span>
                  </div>
                  <p className="cv-prose">
                    {turn.text}
                    {turn.streaming && <span className="cv-caret" aria-hidden="true" />}
                  </p>
                </div>
              );

            case "thought":
              return (
                <p key={turn.id} className="cv-turn cv-thought">
                  {turn.text}
                </p>
              );

            case "act":
              return (
                <div key={turn.id} className="cv-turn cv-act" data-settled={turn.settled ? "" : undefined}>
                  <div className="cv-act-head">
                    {!turn.settled && (
                      <span className="cv-dots" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </span>
                    )}
                    <span className="cv-act-name">{turn.label}</span>
                    <span className="cv-act-gap" />
                    {turn.tabId !== null && (
                      <button
                        type="button"
                        className="cv-act-reveal"
                        onClick={() => onRevealTab(turn.tabId as string)}
                      >
                        Show tab
                      </button>
                    )}
                  </div>
                  {/*
                    Tool output is a page's own words, so it is text in a `pre`
                    and never markup - the same rule the agent panel follows.
                  */}
                  {turn.detail !== null && <pre className="cv-act-detail">{turn.detail}</pre>}
                </div>
              );

            case "error":
              return (
                <div key={turn.id} className="cv-turn cv-error" role="status">
                  <span className="cv-error-label">{turn.label}</span>
                  {turn.detail !== null && <pre className="cv-act-detail">{turn.detail}</pre>}
                </div>
              );

            case "gate":
              return (
                <div
                  key={turn.id}
                  className="cv-turn cv-gate"
                  role="alertdialog"
                  aria-label="Approval required"
                >
                  <Shield size={15} strokeWidth={1.6} aria-hidden="true" />
                  <div className="cv-gate-body">
                    <span className="cv-gate-summary">{turn.summary}</span>
                    <span className="cv-gate-reason">{turn.reason}</span>
                  </div>
                  <div className="cv-gate-actions">
                    <button
                      type="button"
                      className="cv-deny"
                      onClick={() => onDecide(turn.id, false)}
                    >
                      Not now
                    </button>
                    <button
                      type="button"
                      className="cv-allow"
                      onClick={() => onDecide(turn.id, true)}
                    >
                      Allow
                    </button>
                  </div>
                </div>
              );
          }
        })}

        {outcome !== null && <p className="cv-outcome">{outcome}</p>}
        <div ref={endRef} />
      </div>
    </div>
  );
}
