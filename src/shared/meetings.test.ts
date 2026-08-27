import { describe, expect, it } from "vitest";
import {
  applyReviewStatus,
  emptyMeetingSnapshot,
  emptyMeetingState,
  isTerminalDraftStatus,
  MAX_ACTION_ITEMS,
  MAX_DRAFT_BODY_LENGTH,
  MAX_EVIDENCE_REFERENCES,
  MAX_MEETING_TITLE_LENGTH,
  MAX_MEETINGS,
  MAX_SEGMENT_OFFSET_MS,
  MAX_TRANSCRIPT_SEGMENTS,
  MEETING_STATE_VERSION,
  meetingBodyText,
  meetingDate,
  meetingOffset,
  meetingText,
  parseCreateDraftPayload,
  parseCreateMeetingPayload,
  parseExportMeetingPayload,
  parseMeetingDetail,
  parseMeetingIdPayload,
  parseMeetings,
  parseReviewDecisionPayload,
  parseStartProcessingPayload,
  parseUpdateActionItemPayload,
  parseUpdateDraftPayload,
  resolveEvidence,
  segmentIdSet,
  summariseMeeting,
  withResolvedEvidence,
  type ActionDraft,
  type ActionItem,
  type MeetingDecision,
  type MeetingDetail,
  type TranscriptSegment
} from "./meetings.js";
import { IpcValidationError } from "./ipc-validation.js";

const RTL_OVERRIDE = "\u202E";

function segment(overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: "segment-1",
    speaker: "Ada",
    startMs: 1000,
    endMs: 4000,
    text: "We should ship on Friday.",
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
    segments: [segment()],
    decisions: [],
    actionItems: [],
    questions: [],
    drafts: [],
    extracted: false,
    extractionCoverage: null,
    ...overrides
  };
}

function decisionWith(overrides: Partial<MeetingDecision> = {}): MeetingDecision {
  return {
    id: "decision-1",
    text: "Ship on Friday.",
    evidenceSegmentIds: ["segment-1"],
    status: "suggested",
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

/* -------------------------------------------------------------------------- */
/* Text                                                                        */
/* -------------------------------------------------------------------------- */

describe("meetingText", () => {
  it("strips bidi overrides, which would make a stored line display as another", () => {
    expect(meetingText(`ship${RTL_OVERRIDE} on Friday`, 100)).toBe("ship on Friday");
  });

  it("strips control characters and collapses whitespace", () => {
    expect(meetingText("a\u0000b\t\t c\n\nd", 100)).toBe("ab c d");
  });

  it("bounds the length and does not leave a trailing space", () => {
    expect(meetingText("aaa bbb ccc", 8)).toBe("aaa bbb");
  });

  it("reads a non-string as empty rather than coercing it", () => {
    for (const value of [null, undefined, 42, {}, []]) {
      expect(meetingText(value, 100)).toBe("");
    }
  });

  it("scrubs anything shaped like a credential", () => {
    // Found by the redaction canary: a provider that echoes back the key it was
    // called with produces a well-formed extraction whose decision text is a
    // live API key. This gate is where every meeting string passes, so it is
    // where that is caught - and it also covers somebody reading a key aloud.
    const scrubbed = meetingText("the key is sk-ant-abcdefghijklmnop1234 ok", 200);

    expect(scrubbed).not.toContain("sk-ant-abcdefghijklmnop1234");
    expect(scrubbed).toContain("the key is");
    expect(scrubbed).toContain("ok");
  });

  it("leaves ordinary text alone", () => {
    // The patterns are anchored on issuer prefixes, not entropy, so a commit
    // hash or a long identifier in a transcript survives intact.
    const text = "we reverted 9450122ab3f4e5d6c7b8a9012345678901234567 before lunch";
    expect(meetingText(text, 200)).toBe(text);
  });
});

describe("meetingBodyText", () => {
  it("keeps line breaks, because a draft is read as paragraphs", () => {
    expect(meetingBodyText("Hi,\n\nHere is the plan.\n", 200)).toBe("Hi,\n\nHere is the plan.");
  });

  it("normalises CRLF and collapses runs of blank lines", () => {
    expect(meetingBodyText("a\r\n\r\n\r\n\r\nb", 200)).toBe("a\n\nb");
  });

  it("still strips what would not display as itself", () => {
    expect(meetingBodyText(`plan${RTL_OVERRIDE}\nnext`, 200)).toBe("plan\nnext");
  });

  it("bounds the length", () => {
    expect(meetingBodyText("x".repeat(MAX_DRAFT_BODY_LENGTH + 500), MAX_DRAFT_BODY_LENGTH)).toHaveLength(
      MAX_DRAFT_BODY_LENGTH
    );
  });
});

describe("meetingDate", () => {
  it("accepts a real calendar day", () => {
    expect(meetingDate("2026-03-04")).toBe("2026-03-04");
  });

  it("refuses a day that does not exist", () => {
    // Parses as a string, names no date. Storing it would show a deadline no
    // calendar can accept.
    expect(meetingDate("2026-02-30")).toBeNull();
    expect(meetingDate("2026-13-01")).toBeNull();
  });

  it("refuses anything that is not a bare YYYY-MM-DD", () => {
    for (const value of [
      "2026-3-4",
      "04/03/2026",
      "2026-03-04T09:00:00Z",
      "tomorrow",
      "",
      null,
      1_700_000_000_000
    ]) {
      expect(meetingDate(value)).toBeNull();
    }
  });
});

describe("meetingOffset", () => {
  it("floors and bounds an offset", () => {
    expect(meetingOffset(1500.9)).toBe(1500);
    expect(meetingOffset(MAX_SEGMENT_OFFSET_MS * 10)).toBe(MAX_SEGMENT_OFFSET_MS);
  });

  it("reports no timing rather than inventing zero", () => {
    for (const value of [null, undefined, "1000", -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(meetingOffset(value)).toBeNull();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Evidence                                                                    */
/* -------------------------------------------------------------------------- */

describe("resolveEvidence", () => {
  const ids = segmentIdSet([segment({ id: "segment-1" }), segment({ id: "segment-2" })]);

  it("keeps only citations that name a segment of this meeting", () => {
    expect(resolveEvidence(["segment-1", "segment-9", "segment-2"], ids)).toEqual([
      "segment-1",
      "segment-2"
    ]);
  });

  it("collapses duplicates and preserves order", () => {
    expect(resolveEvidence(["segment-2", "segment-1", "segment-2"], ids)).toEqual([
      "segment-2",
      "segment-1"
    ]);
  });

  it("caps the list", () => {
    const many = Array.from({ length: 50 }, (_, index) => `segment-${index}`);
    const wide = segmentIdSet(many.map((id) => segment({ id })));
    expect(resolveEvidence(many, wide)).toHaveLength(MAX_EVIDENCE_REFERENCES);
  });

  it("ignores non-strings", () => {
    expect(resolveEvidence([null, 7, {}, "segment-1"], ids)).toEqual(["segment-1"]);
  });
});

describe("withResolvedEvidence", () => {
  it("drops dangling citations across every claim type", () => {
    const meeting = withResolvedEvidence(
      meetingWith({
        decisions: [decisionWith({ evidenceSegmentIds: ["segment-1", "segment-404"] })],
        actionItems: [actionWith({ evidenceSegmentIds: ["segment-404"] })],
        questions: [
          {
            id: "question-1",
            text: "Who signs off?",
            evidenceSegmentIds: ["segment-1", "nope"],
            status: "suggested"
          }
        ],
        drafts: [draftWith({ evidenceSegmentIds: ["segment-404"] })]
      })
    );

    expect(meeting.decisions[0]?.evidenceSegmentIds).toEqual(["segment-1"]);
    expect(meeting.actionItems[0]?.evidenceSegmentIds).toEqual([]);
    expect(meeting.questions[0]?.evidenceSegmentIds).toEqual(["segment-1"]);
    expect(meeting.drafts[0]?.evidenceSegmentIds).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Review transitions                                                          */
/* -------------------------------------------------------------------------- */

describe("applyReviewStatus", () => {
  it("records a review", () => {
    expect(applyReviewStatus("suggested", "confirmed")).toBe("confirmed");
    expect(applyReviewStatus("confirmed", "dismissed")).toBe("dismissed");
  });

  it("refuses to un-review, so a later pass cannot erase a decision a person made", () => {
    expect(applyReviewStatus("confirmed", "suggested")).toBe("confirmed");
    expect(applyReviewStatus("dismissed", "suggested")).toBe("dismissed");
  });

  it("leaves an unreviewed claim alone", () => {
    expect(applyReviewStatus("suggested", "suggested")).toBe("suggested");
  });
});

describe("isTerminalDraftStatus", () => {
  it("treats anything that reached an outside system as final", () => {
    expect(isTerminalDraftStatus("executed")).toBe(true);
    expect(isTerminalDraftStatus("failed")).toBe(true);
    expect(isTerminalDraftStatus("cancelled")).toBe(true);
  });

  it("leaves a local draft editable", () => {
    expect(isTerminalDraftStatus("draft")).toBe(false);
    expect(isTerminalDraftStatus("approved")).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Payload validation                                                          */
/* -------------------------------------------------------------------------- */

describe("parseCreateMeetingPayload", () => {
  it("cleans the title and keeps the transcript verbatim", () => {
    const payload = parseCreateMeetingPayload({
      title: `  Weekly${RTL_OVERRIDE} sync  `,
      text: "Ada: hello\nGrace: hi"
    });

    expect(payload.title).toBe("Weekly sync");
    // Line breaks survive: the parser needs them to find turns.
    expect(payload.text).toBe("Ada: hello\nGrace: hi");
  });

  it("refuses a title that was only characters that do not display", () => {
    expect(() => parseCreateMeetingPayload({ title: RTL_OVERRIDE, text: "a" })).toThrow(
      IpcValidationError
    );
  });

  it("refuses a missing or over-long title", () => {
    expect(() => parseCreateMeetingPayload({ text: "a" })).toThrow(IpcValidationError);
    expect(() =>
      parseCreateMeetingPayload({ title: "x".repeat(MAX_MEETING_TITLE_LENGTH + 1), text: "a" })
    ).toThrow(IpcValidationError);
  });

  it("refuses a transcript past the bound rather than truncating it", () => {
    expect(() =>
      parseCreateMeetingPayload({ title: "Sync", text: "x".repeat(500_000) })
    ).toThrow(IpcValidationError);
  });

  it("refuses a prototype-polluting payload", () => {
    const hostile = JSON.parse('{"__proto__":{"x":1},"title":"a","text":"b"}') as unknown;
    expect(() => parseCreateMeetingPayload(hostile)).toThrow(IpcValidationError);
  });
});

describe("parseMeetingIdPayload", () => {
  it("accepts a minted identifier", () => {
    expect(parseMeetingIdPayload({ meetingId: "meeting-1" })).toEqual({ meetingId: "meeting-1" });
  });

  it("refuses anything that is not one", () => {
    for (const value of ["../secrets", "meeting 1", "", null, 7]) {
      expect(() => parseMeetingIdPayload({ meetingId: value })).toThrow(IpcValidationError);
    }
  });
});

describe("parseStartProcessingPayload", () => {
  it("requires both handles", () => {
    expect(
      parseStartProcessingPayload({ meetingId: "meeting-1", companionId: "companion-2" })
    ).toEqual({
      meetingId: "meeting-1",
      companionId: "companion-2",
      replaceExisting: false
    });

    expect(() => parseStartProcessingPayload({ meetingId: "meeting-1" })).toThrow(
      IpcValidationError
    );
  });

  /*
   * The default is the safe one, and it has to be, because this flag is the
   * only thing standing between a re-run and every review a person has done.
   * A payload that forgot it - a replay, an older caller, a hand-written
   * message - must read as "do not replace" rather than as consent.
   */
  it("treats an absent acknowledgement as a refusal to replace", () => {
    for (const raw of [
      { meetingId: "meeting-1", companionId: "companion-2" },
      { meetingId: "meeting-1", companionId: "companion-2", replaceExisting: undefined },
      { meetingId: "meeting-1", companionId: "companion-2", replaceExisting: null }
    ]) {
      expect(parseStartProcessingPayload(raw).replaceExisting).toBe(false);
    }
  });

  it("carries an explicit acknowledgement through", () => {
    expect(
      parseStartProcessingPayload({
        meetingId: "meeting-1",
        companionId: "companion-2",
        replaceExisting: true
      }).replaceExisting
    ).toBe(true);
  });

  it("refuses anything but a boolean, rather than reading a truthy value as consent", () => {
    for (const value of ["true", 1, {}, []]) {
      expect(() =>
        parseStartProcessingPayload({
          meetingId: "meeting-1",
          companionId: "companion-2",
          replaceExisting: value
        })
      ).toThrow(IpcValidationError);
    }
  });
});

describe("parseReviewDecisionPayload", () => {
  it("accepts the three review statuses", () => {
    expect(
      parseReviewDecisionPayload({
        meetingId: "meeting-1",
        decisionId: "decision-1",
        status: "confirmed"
      }).status
    ).toBe("confirmed");
  });

  it("refuses a status outside the set", () => {
    expect(() =>
      parseReviewDecisionPayload({
        meetingId: "meeting-1",
        decisionId: "decision-1",
        status: "completed"
      })
    ).toThrow(IpcValidationError);
  });
});

describe("parseUpdateActionItemPayload", () => {
  it("omits fields that were not sent, so a patch cannot blank what it did not touch", () => {
    const payload = parseUpdateActionItemPayload({
      meetingId: "meeting-1",
      actionItemId: "action-1",
      title: "New title"
    });

    expect(payload).toEqual({
      meetingId: "meeting-1",
      actionItemId: "action-1",
      title: "New title"
    });
    expect("owner" in payload).toBe(false);
    expect("dueDate" in payload).toBe(false);
  });

  it("distinguishes clearing a field from not sending it", () => {
    const payload = parseUpdateActionItemPayload({
      meetingId: "meeting-1",
      actionItemId: "action-1",
      owner: null,
      dueDate: null
    });

    expect(payload.owner).toBeNull();
    expect(payload.dueDate).toBeNull();
  });

  it("treats an owner that cleans to nothing as cleared", () => {
    expect(
      parseUpdateActionItemPayload({
        meetingId: "meeting-1",
        actionItemId: "action-1",
        owner: RTL_OVERRIDE
      }).owner
    ).toBeNull();
  });

  it("refuses a due date that is not a real day rather than silently dropping it", () => {
    expect(() =>
      parseUpdateActionItemPayload({
        meetingId: "meeting-1",
        actionItemId: "action-1",
        dueDate: "2026-02-30"
      })
    ).toThrow(IpcValidationError);
  });

  it("refuses an empty title", () => {
    expect(() =>
      parseUpdateActionItemPayload({
        meetingId: "meeting-1",
        actionItemId: "action-1",
        title: "   "
      })
    ).toThrow(IpcValidationError);
  });

  it("accepts every action status", () => {
    for (const status of ["suggested", "confirmed", "dismissed", "completed"]) {
      expect(
        parseUpdateActionItemPayload({
          meetingId: "meeting-1",
          actionItemId: "action-1",
          status
        }).status
      ).toBe(status);
    }
  });
});

describe("parseCreateDraftPayload", () => {
  it("accepts the shipped draft kinds", () => {
    for (const kind of ["email", "calendar", "task", "document"]) {
      expect(
        parseCreateDraftPayload({
          meetingId: "meeting-1",
          actionItemId: "action-1",
          kind,
          companionId: "companion-1"
        }).kind
      ).toBe(kind);
    }
  });

  it("refuses a kind outside the closed set", () => {
    expect(() =>
      parseCreateDraftPayload({
        meetingId: "meeting-1",
        actionItemId: "action-1",
        kind: "sms",
        companionId: "companion-1"
      })
    ).toThrow(IpcValidationError);
  });

  it("requires the companion that will write it", () => {
    expect(() =>
      parseCreateDraftPayload({
        meetingId: "meeting-1",
        actionItemId: "action-1",
        kind: "email"
      })
    ).toThrow(IpcValidationError);
  });
});

describe("parseUpdateDraftPayload", () => {
  it("lets the renderer draft, approve, and cancel", () => {
    for (const status of ["draft", "approved", "cancelled"]) {
      expect(
        parseUpdateDraftPayload({ meetingId: "meeting-1", draftId: "draft-1", status }).status
      ).toBe(status);
    }
  });

  it("refuses the statuses that would claim something happened outside the app", () => {
    // A renderer that could set these could make an unsent draft claim it was
    // sent, and nothing downstream would know otherwise.
    for (const status of ["executed", "failed"]) {
      expect(() =>
        parseUpdateDraftPayload({ meetingId: "meeting-1", draftId: "draft-1", status })
      ).toThrow(IpcValidationError);
    }
  });

  it("cleans a body it is given", () => {
    expect(
      parseUpdateDraftPayload({
        meetingId: "meeting-1",
        draftId: "draft-1",
        body: `Hi\u0000,\r\n\r\nHere${RTL_OVERRIDE} it is.`
      }).body
    ).toBe("Hi,\n\nHere it is.");
  });
});

describe("parseExportMeetingPayload", () => {
  it("takes an id and a format, and has nowhere to put a path", () => {
    expect(parseExportMeetingPayload({ meetingId: "meeting-1", format: "markdown" })).toEqual({
      meetingId: "meeting-1",
      format: "markdown"
    });
  });

  it("refuses a format outside the closed set", () => {
    for (const format of ["pdf", "../../etc/passwd", "docx"]) {
      expect(() => parseExportMeetingPayload({ meetingId: "meeting-1", format })).toThrow(
        IpcValidationError
      );
    }
  });

  it("ignores a destination the renderer tried to smuggle in", () => {
    const payload = parseExportMeetingPayload({
      meetingId: "meeting-1",
      format: "json",
      path: "C:\\Windows\\System32\\evil.json"
    });

    expect(payload).toEqual({ meetingId: "meeting-1", format: "json" });
  });
});

/* -------------------------------------------------------------------------- */
/* Snapshots                                                                   */
/* -------------------------------------------------------------------------- */

describe("summariseMeeting", () => {
  it("reports counts, so a list costs no transcript", () => {
    const summary = summariseMeeting(
      meetingWith({
        segments: [segment({ id: "segment-1" }), segment({ id: "segment-2" })],
        decisions: [decisionWith()],
        actionItems: [actionWith()],
        drafts: [draftWith()]
      })
    );

    expect(summary).toEqual({
      id: "meeting-1",
      title: "Weekly sync",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      sourceKind: "pasted",
      segmentCount: 2,
      decisionCount: 1,
      actionItemCount: 1,
      draftCount: 1,
      extracted: false
    });

    expect(JSON.stringify(summary)).not.toContain("We should ship on Friday");
  });
});

describe("emptyMeetingSnapshot", () => {
  it("reports storage as unavailable until a store says otherwise", () => {
    expect(emptyMeetingSnapshot()).toEqual({
      meetings: [],
      activeMeetingId: null,
      activeMeeting: null,
      processing: null,
      storage: { encryption: "unavailable", durable: false }
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Persistence                                                                 */
/* -------------------------------------------------------------------------- */

describe("parseMeetingDetail", () => {
  it("round-trips a well-formed meeting", () => {
    const meeting = meetingWith({
      decisions: [decisionWith()],
      actionItems: [actionWith()],
      drafts: [draftWith()],
      extracted: true
    });

    expect(parseMeetingDetail(JSON.parse(JSON.stringify(meeting)) as unknown)).toEqual(meeting);
  });

  it("refuses a meeting with no usable turns", () => {
    expect(parseMeetingDetail({ ...meetingWith(), segments: [] })).toBeNull();
    expect(parseMeetingDetail({ ...meetingWith(), segments: [{ id: "segment-1", text: "" }] })).toBeNull();
  });

  it("reads back how much of the transcript was read", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith({ extracted: true }),
      extractionCoverage: { segmentsIncluded: 1, segmentsTotal: 40, truncated: true }
    });

    expect(meeting?.extractionCoverage).toEqual({
      segmentsIncluded: 1,
      segmentsTotal: 40,
      truncated: true
    });
  });

  it("refuses a coverage claim the file cannot support", () => {
    /*
     * This is the one field whose whole job is to be believed. A stored record
     * saying a model saw more turns than the meeting has - or saying nothing
     * checkable at all - is a reassurance nobody can verify, and showing it
     * would be worse than showing none: the reader would stop looking.
     */
    for (const coverage of [
      { segmentsIncluded: 90, segmentsTotal: 40, truncated: false },
      { segmentsIncluded: -1, segmentsTotal: 40, truncated: true },
      { segmentsIncluded: 1, segmentsTotal: "lots", truncated: true },
      { segmentsIncluded: 1, truncated: true },
      "all of it",
      null
    ]) {
      expect(
        parseMeetingDetail({ ...meetingWith(), extractionCoverage: coverage })
          ?.extractionCoverage
      ).toBeNull();
    }
  });

  it("derives the truncation flag from the counts rather than trusting it", () => {
    // The flag and the counts can disagree in a file somebody edited. The
    // counts are the half a reader can check, so they win.
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      extractionCoverage: { segmentsIncluded: 3, segmentsTotal: 40, truncated: false }
    });

    expect(meeting?.extractionCoverage?.truncated).toBe(true);
  });

  it("refuses a meeting with no id or no title", () => {
    expect(parseMeetingDetail({ ...meetingWith(), id: "../escape" })).toBeNull();
    expect(parseMeetingDetail({ ...meetingWith(), title: "   " })).toBeNull();
  });

  it("drops duplicate segment ids rather than letting a citation be ambiguous", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      segments: [segment({ id: "segment-1" }), segment({ id: "segment-1", text: "Different" })]
    });

    expect(meeting?.segments).toHaveLength(1);
    expect(meeting?.segments[0]?.text).toBe("We should ship on Friday.");
  });

  it("caps the segment count", () => {
    const many = Array.from({ length: MAX_TRANSCRIPT_SEGMENTS + 100 }, (_, index) =>
      segment({ id: `segment-${index}` })
    );

    expect(parseMeetingDetail({ ...meetingWith(), segments: many })?.segments).toHaveLength(
      MAX_TRANSCRIPT_SEGMENTS
    );
  });

  it("caps the action item count", () => {
    const many = Array.from({ length: MAX_ACTION_ITEMS + 40 }, (_, index) =>
      actionWith({ id: `action-${index}` })
    );

    expect(parseMeetingDetail({ ...meetingWith(), actionItems: many })?.actionItems).toHaveLength(
      MAX_ACTION_ITEMS
    );
  });

  it("re-resolves citations on read, so a hand-edited file cannot carry a dead one", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      decisions: [decisionWith({ evidenceSegmentIds: ["segment-1", "segment-999"] })]
    });

    expect(meeting?.decisions[0]?.evidenceSegmentIds).toEqual(["segment-1"]);
  });

  it("drops a draft whose action item is gone", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      actionItems: [],
      drafts: [draftWith()]
    });

    expect(meeting?.drafts).toEqual([]);
  });

  it("reads an unknown status back as unreviewed rather than trusting the file", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      actionItems: [actionWith({ status: "shipped" as ActionItem["status"] })],
      decisions: [decisionWith({ status: "approved" as MeetingDecision["status"] })]
    });

    expect(meeting?.actionItems[0]?.status).toBe("suggested");
    expect(meeting?.decisions[0]?.status).toBe("suggested");
  });

  it("drops an end offset that precedes its start, and keeps the words", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      segments: [segment({ startMs: 5000, endMs: 1000 })]
    });

    expect(meeting?.segments[0]?.endMs).toBeNull();
    expect(meeting?.segments[0]?.startMs).toBe(5000);
    expect(meeting?.segments[0]?.text).toBe("We should ship on Friday.");
  });

  it("never lets updatedAt precede createdAt", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      createdAt: 1_700_000_000_000,
      updatedAt: 5
    });

    expect(meeting?.updatedAt).toBe(1_700_000_000_000);
  });

  it("strips a bidi override that survived into the file", () => {
    const meeting = parseMeetingDetail({
      ...meetingWith(),
      segments: [segment({ text: `ship${RTL_OVERRIDE} on Friday` })]
    });

    expect(meeting?.segments[0]?.text).toBe("ship on Friday");
  });
});

describe("parseMeetings", () => {
  it("reads a stored file", () => {
    const state = parseMeetings({
      version: MEETING_STATE_VERSION,
      meetings: [meetingWith()],
      activeMeetingId: "meeting-1"
    });

    expect(state.meetings).toHaveLength(1);
    expect(state.activeMeetingId).toBe("meeting-1");
  });

  it("reads an unknown version as empty rather than guessing at its fields", () => {
    expect(
      parseMeetings({ version: 99, meetings: [meetingWith()], activeMeetingId: "meeting-1" })
    ).toEqual(emptyMeetingState());
  });

  it("reads garbage as empty", () => {
    for (const value of [null, undefined, 7, "{}", [], { meetings: [meetingWith()] }]) {
      expect(parseMeetings(value)).toEqual(emptyMeetingState());
    }
  });

  it("forgets an active id that names no surviving meeting", () => {
    expect(
      parseMeetings({
        version: MEETING_STATE_VERSION,
        meetings: [meetingWith()],
        activeMeetingId: "meeting-404"
      }).activeMeetingId
    ).toBeNull();
  });

  it("caps the retained meetings and drops duplicates", () => {
    const many = Array.from({ length: MAX_MEETINGS + 20 }, (_, index) =>
      meetingWith({ id: `meeting-${index}` })
    );

    expect(
      parseMeetings({
        version: MEETING_STATE_VERSION,
        meetings: [...many, meetingWith({ id: "meeting-0" })],
        activeMeetingId: null
      }).meetings
    ).toHaveLength(MAX_MEETINGS);
  });

  it("skips a meeting it cannot read without losing the rest", () => {
    const state = parseMeetings({
      version: MEETING_STATE_VERSION,
      meetings: [{ id: "broken" }, meetingWith({ id: "meeting-2" })],
      activeMeetingId: null
    });

    expect(state.meetings.map((meeting) => meeting.id)).toEqual(["meeting-2"]);
  });
});
