import { describe, expect, it } from "vitest";
import {
  canDraft,
  describeCoverage,
  describeError,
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
  isFatalWarning,
  isProcessing,
  isProcessingMeeting,
  replacementCost,
  reviewLabel,
  segmentTime,
  sourceLabel,
  speakerLabel,
  summaryLine
} from "./meeting-chrome.js";
import { emptyConfigStatus, type AgentCompanion } from "../shared/agents.js";
import {
  ACTION_STATUSES,
  DRAFT_KINDS,
  DRAFT_STATUSES,
  MEETING_ERROR_CODES,
  MEETING_SOURCE_KINDS,
  MEETING_WARNING_CODES,
  REVIEW_STATUSES,
  type ActionDraft,
  type ActionItem,
  type MeetingDetail,
  type MeetingSummary,
  type TranscriptSegment
} from "../shared/meetings.js";

function segment(overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: "segment-1",
    speaker: "Ada",
    startMs: 65_000,
    endMs: 70_000,
    text: "We should ship on Friday.",
    ...overrides
  };
}

function draftWith(overrides: Partial<ActionDraft> = {}): ActionDraft {
  return {
    id: "draft-1",
    actionItemId: "action-1",
    kind: "email",
    targetLabel: "The release team",
    body: "Cutting the branch on Friday.",
    status: "draft",
    evidenceSegmentIds: ["segment-1"],
    createdAt: 1_700_000_000_000,
    ...overrides
  };
}

function actionWith(overrides: Partial<ActionItem> = {}): ActionItem {
  return {
    id: "action-1",
    title: "Cut the release branch",
    owner: "Ada",
    dueDate: "2026-03-04",
    evidenceSegmentIds: ["segment-1"],
    status: "suggested",
    ...overrides
  };
}

function meetingWith(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: "meeting-1",
    title: "Weekly sync",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    sourceKind: "pasted",
    segments: [segment({ id: "segment-1" }), segment({ id: "segment-2", text: "Second." })],
    decisions: [],
    actionItems: [],
    questions: [],
    drafts: [],
    extracted: false,
    extractionCoverage: null,
    ...overrides
  };
}

function summaryWith(overrides: Partial<MeetingSummary> = {}): MeetingSummary {
  return {
    id: "meeting-1",
    title: "Weekly sync",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    sourceKind: "pasted",
    segmentCount: 12,
    decisionCount: 2,
    actionItemCount: 3,
    draftCount: 0,
    extracted: true,
    ...overrides
  };
}

/* -------------------------------------------------------------------------- */
/* Labels                                                                      */
/* -------------------------------------------------------------------------- */

describe("reviewLabel", () => {
  it("never presents model output as a fact", () => {
    // The difference between a model proposing something and the app knowing it
    // is the premise of the whole panel.
    expect(reviewLabel("suggested")).toBe("Suggested");
    expect(reviewLabel("suggested")).not.toMatch(/decided|found|detected/iu);
  });

  it("attributes a confirmation to the person who made it", () => {
    expect(reviewLabel("confirmed")).toBe("Confirmed by you");
  });

  it("covers every status", () => {
    for (const status of [...REVIEW_STATUSES, ...ACTION_STATUSES]) {
      expect(reviewLabel(status).length).toBeGreaterThan(0);
    }
  });
});

describe("sourceLabel", () => {
  it("covers every source kind and never implies a recording", () => {
    for (const kind of MEETING_SOURCE_KINDS) {
      const label = sourceLabel(kind);
      expect(label.length).toBeGreaterThan(0);
      // This build captures no audio, and a label implying otherwise would be a
      // claim the app cannot keep.
      expect(label).not.toMatch(/record|captur|listen/iu);
    }
  });
});

describe("draftLabel", () => {
  it("covers every kind", () => {
    for (const kind of DRAFT_KINDS) {
      expect(draftLabel(kind).length).toBeGreaterThan(0);
    }
  });
});

describe("draftStatusLabel", () => {
  it("always answers whether the draft has left the app", () => {
    for (const status of DRAFT_STATUSES) {
      expect(draftStatusLabel(draftWith({ status })).length).toBeGreaterThan(0);
    }

    expect(draftStatusLabel(draftWith({ status: "draft" }))).toContain("not sent");
    // Approving is not sending, and the label has to say so or a reviewer will
    // assume approval did something.
    expect(draftStatusLabel(draftWith({ status: "approved" }))).toContain("not sent");
  });
});

/* -------------------------------------------------------------------------- */
/* Errors and processing                                                       */
/* -------------------------------------------------------------------------- */

describe("describeError", () => {
  it("covers every code with something a user can act on", () => {
    for (const code of MEETING_ERROR_CODES) {
      const text = describeError(code);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/unknown error/iu);
    }
  });

  it("names the next move for the failures that have one", () => {
    expect(describeError("no-credential")).toMatch(/command center/iu);
    expect(describeError("provider-unavailable")).toMatch(/try again/iu);
    expect(describeError("malformed-result")).toMatch(/another model/iu);
  });
});

describe("describeProcessing", () => {
  const base = {
    meetingId: "meeting-1",
    error: null,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    coverage: null
  } as const;

  it("distinguishes reading from drafting", () => {
    expect(describeProcessing({ ...base, status: "running", stage: "extract" })).toContain(
      "Reading"
    );
    expect(describeProcessing({ ...base, status: "running", stage: "drafts" })).toContain(
      "draft"
    );
  });

  it("renders a failure as the error's own advice", () => {
    expect(
      describeProcessing({
        ...base,
        status: "failed",
        stage: "extract",
        error: "no-credential"
      })
    ).toBe(describeError("no-credential"));
  });

  it("says something even when a failure carries no code", () => {
    expect(
      describeProcessing({ ...base, status: "failed", stage: "extract", error: null }).length
    ).toBeGreaterThan(0);
  });
});

describe("describeCoverage", () => {
  it("says nothing when the model saw the whole transcript", () => {
    // A notice on every reading is a notice nobody reads by the third one.
    expect(
      describeCoverage({ segmentsIncluded: 40, segmentsTotal: 40, truncated: false })
    ).toBeNull();
    expect(describeCoverage(null)).toBeNull();
  });

  it("names both numbers when it did not", () => {
    const text = describeCoverage({
      segmentsIncluded: 180,
      segmentsTotal: 460,
      truncated: true
    });

    // "Part of it" tells a reviewer nothing. "The first 180 of 460" tells them
    // where their own reading has to start.
    expect(text).toContain("180");
    expect(text).toContain("460");
    expect(text).toMatch(/not reflected/iu);
  });
});

describe("describeProviderRoute", () => {
  const config = emptyConfigStatus();

  function companionWith(overrides: Partial<AgentCompanion> = {}): AgentCompanion {
    return {
      id: "companion-1",
      name: "Reader",
      role: "analyst",
      skillPaths: [],
      provider: "anthropic",
      model: null,
      baseUrl: null,
      command: null,
      tuning: { providerLabel: null, supportsImages: null, contextWindow: null, temperature: null },
      ...overrides
    };
  }

  it("says a hosted provider is sent the transcript, and names it", () => {
    const text = describeProviderRoute(companionWith(), config);

    expect(text).toContain("Anthropic");
    expect(text).toMatch(/over the internet/iu);
  });

  it("does not claim a local runtime sends anything anywhere", () => {
    const text = describeProviderRoute(companionWith({ provider: "ollama" }), config);

    expect(text).toMatch(/does not leave the device/iu);
    expect(text).not.toMatch(/over the internet/iu);
  });

  it("says a CLI is handed the transcript without promising what it does next", () => {
    // The program runs here; where it sends the text afterwards is its own
    // business, and claiming otherwise would be a promise this app cannot keep.
    const text = describeProviderRoute(companionWith({ provider: "claude-code" }), config);

    expect(text).toMatch(/on this machine/iu);
    expect(text).toMatch(/up to that tool/iu);
  });

  it("describes the orchestrator's route for an agent that follows it", () => {
    // The agent named no provider, so the honest answer is where the
    // orchestrator would actually go - not silence.
    const text = describeProviderRoute(companionWith({ provider: null }), config);
    expect(text).toContain("Anthropic");
  });

  it("still answers when no companion is chosen at all", () => {
    expect(describeProviderRoute(null, config).length).toBeGreaterThan(0);
  });
});

describe("replacementCost", () => {
  it("counts what a second reading would throw away", () => {
    const cost = replacementCost(
      meetingWith({
        decisions: [
          { id: "decision-1", text: "Ship.", evidenceSegmentIds: [], status: "confirmed" },
          { id: "decision-2", text: "Wait.", evidenceSegmentIds: [], status: "dismissed" }
        ],
        actionItems: [actionWith({ status: "completed" })],
        drafts: [draftWith()]
      })
    );

    expect(cost).toEqual({ reviewed: 2, dismissed: 1, drafts: 1 });
  });

  it("counts nothing for a reading nobody has touched", () => {
    const cost = replacementCost(
      meetingWith({
        decisions: [
          { id: "decision-1", text: "Ship.", evidenceSegmentIds: [], status: "suggested" }
        ]
      })
    );

    expect(cost).toEqual({ reviewed: 0, dismissed: 0, drafts: 0 });
  });
});

describe("describeReplacement", () => {
  it("names the work that goes, so the warning is a decision rather than a phrase", () => {
    const text = describeReplacement({ reviewed: 9, dismissed: 2, drafts: 3 });

    expect(text).toContain("9 items you have reviewed");
    expect(text).toContain("2 items you dismissed");
    expect(text).toContain("3 drafts");
  });

  it("agrees with itself about plurals", () => {
    const text = describeReplacement({ reviewed: 1, dismissed: 0, drafts: 1 });

    expect(text).toContain("1 item you have reviewed");
    expect(text).toContain("1 draft");
    expect(text).not.toContain("1 drafts");
    expect(text).not.toMatch(/dismissed/iu);
  });

  it("does not warn about work that does not exist", () => {
    // A warning listing nothing is how a warning becomes something people
    // learn to click through.
    const text = describeReplacement({ reviewed: 0, dismissed: 0, drafts: 0 });

    expect(text).toMatch(/nothing here has been reviewed/iu);
    expect(text).not.toMatch(/\d/u);
  });
});

describe("isProcessing", () => {
  const base = {
    meetingId: "meeting-1",
    stage: "extract",
    error: null,
    startedAt: 0,
    updatedAt: 0,
    coverage: null
  } as const;

  it("is true only while work is in flight", () => {
    expect(isProcessing({ ...base, status: "running" })).toBe(true);
    expect(isProcessing({ ...base, status: "queued" })).toBe(true);
    expect(isProcessing({ ...base, status: "succeeded" })).toBe(false);
    expect(isProcessing({ ...base, status: "failed" })).toBe(false);
    expect(isProcessing(null)).toBe(false);
  });

  it("distinguishes which meeting is busy", () => {
    const state = { ...base, status: "running" } as const;
    expect(isProcessingMeeting(state, "meeting-1")).toBe(true);
    expect(isProcessingMeeting(state, "meeting-2")).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Warnings and storage                                                        */
/* -------------------------------------------------------------------------- */

describe("describeWarning", () => {
  it("covers every code", () => {
    for (const code of MEETING_WARNING_CODES) {
      expect(describeWarning({ code, count: 1 }).length).toBeGreaterThan(0);
    }
  });

  it("agrees with itself about plurals", () => {
    expect(describeWarning({ code: "records-skipped", count: 1 })).toBe(
      "1 record could not be read and was skipped."
    );
    expect(describeWarning({ code: "records-skipped", count: 4 })).toBe(
      "4 records could not be read and were skipped."
    );
  });

  it("warns plainly that an unencrypted session is not being kept", () => {
    const text = describeWarning({ code: "storage-unavailable", count: 0 });
    expect(text).toMatch(/session only/iu);
    expect(text).toMatch(/not be saved/iu);
  });
});

describe("describeStorage", () => {
  it("says nothing when transcripts are being kept", () => {
    // The banner exists to disclose a limitation, not to reassure on every
    // screen.
    expect(describeStorage({ encryption: "available", durable: true })).toBeNull();
  });

  it("explains a keyringless system in its own terms", () => {
    expect(describeStorage({ encryption: "no-keyring", durable: false })).toMatch(/keyring/iu);
    expect(describeStorage({ encryption: "unavailable", durable: false })).toMatch(
      /no encryption/iu
    );
  });
});

describe("isFatalWarning", () => {
  it("separates warnings that mean nothing was imported from the rest", () => {
    expect(isFatalWarning({ code: "file-too-large", count: 0 })).toBe(true);
    expect(isFatalWarning({ code: "transcript-empty", count: 0 })).toBe(true);
    expect(isFatalWarning({ code: "segments-truncated", count: 0 })).toBe(false);
    expect(isFatalWarning({ code: "storage-unavailable", count: 0 })).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Transcript                                                                  */
/* -------------------------------------------------------------------------- */

describe("segmentTime", () => {
  it("formats an offset and shows nothing when there is none", () => {
    expect(segmentTime(segment({ startMs: 65_000 }))).toBe("1:05");
    expect(segmentTime(segment({ startMs: null }))).toBe("");
  });
});

describe("speakerLabel", () => {
  it("names an unnamed speaker rather than rendering a blank", () => {
    expect(speakerLabel(segment({ speaker: null }))).toBe("Unknown speaker");
    expect(speakerLabel(segment({ speaker: "Ada" }))).toBe("Ada");
  });
});

describe("evidenceFor", () => {
  it("returns the cited turns in transcript order", () => {
    const meeting = meetingWith();
    expect(
      evidenceFor(meeting, ["segment-2", "segment-1"]).map((entry) => entry.id)
    ).toEqual(["segment-1", "segment-2"]);
  });

  it("returns nothing for a citation that names no turn", () => {
    // An empty quote box that looks like the transcript said nothing would be
    // worse than no box.
    expect(evidenceFor(meetingWith(), ["segment-404"])).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Lists                                                                       */
/* -------------------------------------------------------------------------- */

describe("forReview", () => {
  it("sinks dismissed items instead of hiding them", () => {
    // Hiding them would make the only way back a re-run that costs a call.
    const ordered = forReview([
      actionWith({ id: "action-1", status: "dismissed" }),
      actionWith({ id: "action-2", status: "suggested" }),
      actionWith({ id: "action-3", status: "completed" })
    ]);

    expect(ordered.map((item) => item.id)).toEqual(["action-2", "action-3", "action-1"]);
  });

  it("leaves a list with nothing dismissed in its original order", () => {
    const items = [
      actionWith({ id: "action-1" }),
      actionWith({ id: "action-2", status: "confirmed" })
    ];

    expect(forReview(items).map((item) => item.id)).toEqual(["action-1", "action-2"]);
  });
});

describe("draftsFor", () => {
  it("returns only the drafts of one action item", () => {
    const meeting = meetingWith({
      drafts: [
        draftWith({ id: "draft-1", actionItemId: "action-1" }),
        draftWith({ id: "draft-2", actionItemId: "action-2" })
      ]
    });

    expect(draftsFor(meeting, "action-1").map((draft) => draft.id)).toEqual(["draft-1"]);
  });
});

describe("draftActionsFor", () => {
  it("offers approval only on an unapproved draft", () => {
    expect(draftActionsFor(draftWith({ status: "draft" })).canApprove).toBe(true);
    expect(draftActionsFor(draftWith({ status: "approved" })).canApprove).toBe(false);
  });

  it("offers nothing on a draft that already left the application", () => {
    for (const status of ["executed", "failed", "cancelled"] as const) {
      expect(draftActionsFor(draftWith({ status }))).toEqual({
        canEdit: false,
        canApprove: false,
        canCancel: false
      });
    }
  });
});

describe("canDraft", () => {
  it("refuses to draft against something a person dismissed", () => {
    expect(canDraft(actionWith({ status: "dismissed" }))).toBe(false);
    expect(canDraft(actionWith({ status: "suggested" }))).toBe(true);
    expect(canDraft(actionWith({ status: "completed" }))).toBe(true);
  });
});

describe("summaryLine", () => {
  it("says a meeting has not been read yet", () => {
    expect(summaryLine(summaryWith({ extracted: false, segmentCount: 12 }))).toBe(
      "12 turns - not read yet"
    );
  });

  it("counts what was found once it has", () => {
    expect(summaryLine(summaryWith({ decisionCount: 1, actionItemCount: 3 }))).toBe(
      "1 decision - 3 actions"
    );
  });

  it("mentions drafts only when there are some", () => {
    expect(summaryLine(summaryWith({ draftCount: 2 }))).toContain("2 drafts");
    expect(summaryLine(summaryWith({ draftCount: 0 }))).not.toContain("draft");
  });

  it("agrees with itself about plurals", () => {
    expect(summaryLine(summaryWith({ extracted: false, segmentCount: 1 }))).toBe(
      "1 turn - not read yet"
    );
  });
});
