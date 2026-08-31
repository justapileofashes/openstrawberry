import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  Layers,
  Plus,
  Route,
  SlidersHorizontal,
  Sparkles,
  Square
} from "lucide-react";
import {
  activeCompanion as findActiveCompanion,
  MAX_AGENTS,
  type AgentSnapshot
} from "../shared/agents.js";
import type { BrowserSnapshot } from "../shared/browser.js";
import { displayHostname } from "../shared/navigation.js";
import { tabAccessibleName } from "./browser-chrome.js";
import { Conversation } from "./Conversation.js";
import { ConversationList } from "./ConversationList.js";
import {
  canSubmitTask,
  defaultContextTabIds,
  encryptionNotice,
  isRunAdvancing,
  isRunFinished,
  statusLabel,
  toggleContextTab,
  visibleRun
} from "./agent-chrome.js";
import {
  agentReadiness,
  READINESS_LABEL,
  recentRuns,
  routeSummary,
  runMeta,
  runTone,
  skillCount
} from "./command-center.js";

/**
 * The new tab, as a place to start work rather than a place to configure it.
 *
 * Everything a run depends on is named on one strip under the composer — which
 * agent, where it routes, how many tabs it may read, which skills it carries —
 * and every item there is a statement rather than a field. Changing any of them
 * lands in the settings layer, which is the only surface that holds a form.
 */
export function Launcher({
  snapshot,
  browser,
  onOpenSettings
}: {
  readonly snapshot: AgentSnapshot;
  readonly browser: BrowserSnapshot;
  readonly onOpenSettings: () => void;
}): React.JSX.Element {
  const bridge = window.openstrawberry.agents;
  const [task, setTask] = useState("");
  const [contextTabIds, setContextTabIds] = useState<readonly string[]>(() =>
    defaultContextTabIds(browser)
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  /*
   * Set when this tab starts a run, cleared by "New". It is what keeps a
   * finished transcript on screen after the run stops - the answer is the point
   * of having asked - without a fresh tab inheriting one.
   */
  const [openedHere, setOpenedHere] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  const companion = useMemo(() => findActiveCompanion(snapshot), [snapshot]);
  const selectedIndex = useMemo(
    () => snapshot.companions.findIndex((entry) => entry.id === companion?.id),
    [snapshot.companions, companion]
  );
  const run = useMemo(() => visibleRun(snapshot), [snapshot]);
  const status = run?.status ?? null;
  const config = snapshot.config;
  const notice = encryptionNotice(config);

  /*
   * `Date.now()` at render rather than a ticking clock. The band is read at a
   * glance when a tab opens, and a timer redrawing "13 min ago" behind an idle
   * tab is work nobody asked for. A pushed snapshot re-renders it anyway.
   */
  const now = Date.now();
  const recent = useMemo(() => recentRuns(snapshot), [snapshot]);

  // Escape closes the picker, the way every other transient surface here does.
  useEffect(() => {
    if (!pickerOpen) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setPickerOpen(false);
    };
    const onPointerDown = (event: MouseEvent): void => {
      const element = pickerRef.current;
      if (element !== null && !element.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [pickerOpen]);

  const submittable = companion !== null && canSubmitTask(task, status);

  /*
   * Whether this tab is showing a conversation.
   *
   * Not simply "a run exists". `visibleRun` falls back to the most recent run
   * in the snapshot, so a brand new tab opened days later would arrive already
   * inside somebody's last conversation instead of at the launcher. A tab shows
   * a transcript when the run is still going - it needs watching - or when this
   * tab is the one that started it.
   */
  const live =
    isRunAdvancing(status) || status === "awaiting-approval" || status === "paused";
  const inChat = run !== null && (live || openedHere);

  const submit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (companion === null || !canSubmitTask(task, status)) return;
      void bridge.startRun(companion.id, task.trim(), contextTabIds);
      setOpenedHere(true);
      setTask("");
    },
    [bridge, companion, task, status, contextTabIds]
  );

  return (
    <div className="lx" data-mode={inChat ? "chat" : "hero"}>
      {/*
        One stage, two modes. The composer below is rendered once and never
        moves in the markup - `data-mode` is what sends the hero away and docks
        the composer at the foot of a transcript. Two surfaces with a composer
        each would be two composers to keep in step, and the moment a person
        pressed send the one they were typing in would be replaced by a
        different element holding the same text.
      */}
      {/*
        The conversation list, beside the transcript and only there. On the
        launcher the recent band below the composer already does this job, and
        in a narrower shape; two lists of the same runs on one screen would be
        one too many.
      */}
      {inChat && snapshot.runs.length > 1 && (
        <ConversationList
          runs={snapshot.runs}
          activeRunId={run?.id ?? null}
          now={now}
          onSelect={(runId) => {
            void bridge.selectRun(runId);
            setOpenedHere(true);
          }}
          onNew={() => setOpenedHere(false)}
        />
      )}

      <div className="lx-stage" data-mode={inChat ? "chat" : "hero"}>
        {inChat ? (
          <Conversation
            run={run}
            agentName={companion?.name ?? "Agent"}
            onDecide={(approvalId: string, allow: boolean) =>
              void bridge.resolveApproval(approvalId, allow ? "allow" : "deny")
            }
            onRevealTab={(tabId: string) =>
              void window.openstrawberry.browser.activateTab(tabId)
            }
          />
        ) : (
          <>
            <span className="eyebrow lx-eyebrow">Command center</span>

            <h1 className="lx-title">
              What should your agent <em>take on</em> next?
            </h1>

            <p className="lx-sub">
              It reads only the tabs you share, and asks before anything leaves this
              machine.
            </p>
          </>
        )}

        {notice !== null && !inChat && <p className="agent-notice lx-notice">{notice}</p>}

        <form className="lx-composer glass" onSubmit={submit}>
          <div className="lx-composer-row">
            <span className="lx-glyph" aria-hidden="true">
              <Bot size={14} strokeWidth={1.5} />
            </span>

            <textarea
              className="lx-input"
              value={task}
              rows={2}
              placeholder="Ask your agent to do something"
              spellCheck={false}
              aria-label="Task"
              disabled={companion === null}
              onChange={(event) => setTask(event.target.value)}
              onKeyDown={(event) => {
                // Enter sends, Shift+Enter breaks the line — the same contract
                // the companion panel's composer keeps.
                if (event.key !== "Enter" || event.shiftKey) return;
                event.preventDefault();
                submit(event);
              }}
            />

            {isRunAdvancing(status) && run !== null ? (
              <button
                type="button"
                className="lx-send"
                onClick={() => void bridge.cancelRun(run.id)}
                aria-label="Stop this run"
              >
                <Square size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="submit"
                className="lx-send"
                disabled={!submittable}
                aria-label="Start the run"
              >
                <ArrowUp size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>

          {/*
            The strip. Every entry states one thing the run depends on, and
            pressing any of them opens the settings layer — the fields live
            there, so nothing on this surface can be half-edited.
          */}
          <div className="lx-strip">
            <div className="lx-picker-host" ref={pickerRef}>
              {pickerOpen && (
                <div className="lx-picker glass" role="group" aria-label="Choose an agent">
                  <span className="lx-picker-head">Talk to</span>

                  {/*
                    The selection tick travels between rows rather than being
                    redrawn on the new one, so it reads as the same mark
                    relocated. That needs the row it is heading for, which CSS
                    cannot ask for — hence the index, and the fixed row height
                    the stylesheet pins to make the arithmetic exact.
                  */}
                  <ul
                    className="lx-picker-rows"
                    style={{ "--lx-tick": String(Math.max(selectedIndex, 0)) } as React.CSSProperties}
                    data-has-selection={selectedIndex >= 0}
                  >
                    {snapshot.companions.map((entry) => {
                      const readiness = agentReadiness(entry, config);
                      const selected = entry.id === companion?.id;

                      return (
                        <li key={entry.id}>
                          <button
                            type="button"
                            className={`lx-picker-row${selected ? " is-selected" : ""}`}
                            aria-current={selected}
                            onClick={() => {
                              void bridge.selectCompanion(entry.id);
                              setPickerOpen(false);
                            }}
                          >
                            <span className="lx-picker-name">{entry.name}</span>
                            <span className="lx-picker-role">{entry.role}</span>
                            <span className="lx-picker-route">
                              {routeSummary(entry, config)}
                            </span>
                            <span
                              className="lx-picker-state"
                              data-readiness={readiness}
                            >
                              {READINESS_LABEL[readiness]}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>

                  <div className="lx-picker-foot">
                    <span className="lx-picker-count">
                      {snapshot.companions.length} of {MAX_AGENTS}
                    </span>
                    <button type="button" className="text-btn" onClick={onOpenSettings}>
                      Manage in settings
                    </button>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="lx-agent"
                aria-expanded={pickerOpen}
                aria-label={`Agent: ${companion?.name ?? "none"}. Choose another.`}
                onClick={() => setPickerOpen((open) => !open)}
              >
                <span className="lx-agent-mark" aria-hidden="true">
                  <Check size={9} strokeWidth={2.2} />
                </span>
                {companion?.name ?? "No agent"}
                <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>

            <span className="lx-strip-rule" aria-hidden="true" />

            <button
              type="button"
              className="lx-chip"
              onClick={onOpenSettings}
              aria-label={`Routes through ${routeSummary(companion, config)}. Change it in settings.`}
            >
              <Route size={12} strokeWidth={1.5} aria-hidden="true" />
              <span className="lx-chip-text">{routeSummary(companion, config)}</span>
            </button>

            <button
              type="button"
              className={`lx-chip${contextTabIds.length > 0 ? " is-on" : ""}`}
              onClick={onOpenSettings}
              aria-label={`${contextTabIds.length} tabs shared with this run`}
            >
              <Layers size={12} strokeWidth={1.5} aria-hidden="true" />
              Tabs <b>{contextTabIds.length}</b>
            </button>

            <button
              type="button"
              className="lx-chip"
              onClick={onOpenSettings}
              aria-label={`${skillCount(companion)} skills attached to this agent`}
            >
              <Sparkles size={12} strokeWidth={1.5} aria-hidden="true" />
              Skills <b>{skillCount(companion)}</b>
            </button>

            <span className="lx-strip-gap" />

            {/*
              The way back out of a conversation.

              It only clears what this tab is showing; the run itself is
              untouched and stays in the snapshot, because a person leaving a
              transcript is not a person cancelling the work. Offered only once
              the run has stopped - a live run needs the Stop button beside the
              composer, and two ways to abandon something would be one too many.
            */}
            {inChat && !live && (
              <button
                type="button"
                className="lx-chip"
                onClick={() => setOpenedHere(false)}
              >
                <Plus size={12} strokeWidth={1.5} aria-hidden="true" />
                <span className="lx-chip-text">New</span>
              </button>
            )}

            {/*
              How to submit, unless a run is actually live. The status of a run
              that already finished is not news — it is the recent band's job,
              and echoing "Done" here reads as a verdict on what you are about
              to type.
            */}
            <span className="lx-hint">
              {status !== null && !isRunFinished(status)
                ? statusLabel(status)
                : "Enter to run"}
            </span>

            <button
              type="button"
              className="icon-btn"
              onClick={onOpenSettings}
              aria-label="Open settings"
            >
              <SlidersHorizontal size={15} strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
        </form>

        {/*
          What this run would be allowed to read, kept in sight rather than
          behind the count above. It is the panel's whole premise.

          It goes once a run is under way: the grant is fixed at the moment the
          run started, and a row of checkboxes that no longer changes anything
          would be offering a decision that has already been taken.
        */}
        {browser.tabs.length > 0 && !inChat && (
          <div className="lx-sharing" role="group" aria-label="Tabs shared with this run">
            <span className="lx-sharing-label">Sharing</span>
            {browser.tabs.map((tab) => {
              const shared = contextTabIds.includes(tab.id);
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={`agent-chip${shared ? " is-on" : ""}`}
                  aria-pressed={shared}
                  aria-label={`${shared ? "Stop sharing" : "Share"} ${tabAccessibleName(tab)}`}
                  onClick={() =>
                    setContextTabIds((current) => toggleContextTab(current, tab.id, browser))
                  }
                >
                  {displayHostname(tab.url)}
                </button>
              );
            })}
          </div>
        )}

        {recent.length > 0 && !inChat && (
          <section className="lx-recent" aria-labelledby="lx-recent-head">
            <div className="lx-recent-head">
              <span id="lx-recent-head" className="lx-recent-title">
                Recent runs
              </span>
            </div>

            <ul className="lx-recent-grid">
              {recent.map((entry) => (
                <li key={entry.id}>
                  {/*
                    A recent run is a task worth giving again rather than a
                    transcript to reopen. This surface can now show a transcript,
                    but only of the run it is watching: choosing which past run
                    is on screen would need the trusted process to publish that
                    choice, and until it does, offering it here would be a
                    button that appears to select and does not. Pressing it
                    selects the agent that ran it and puts the task back in the
                    composer, so the next run is one keystroke away.
                  */}
                  <button
                    type="button"
                    className="lx-run"
                    aria-label={`Reuse this task: ${entry.task}`}
                    onClick={() => {
                      void bridge.selectCompanion(entry.companionId);
                      setTask(entry.task);
                    }}
                  >
                    <span className="lx-run-state" data-tone={runTone(entry.status)}>
                      {statusLabel(entry.status)}
                    </span>
                    <span className="lx-run-task">{entry.task}</span>
                    <span className="lx-run-meta">{runMeta(entry, now)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
