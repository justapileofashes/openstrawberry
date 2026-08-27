/**
 * The meeting runtime, from the outside.
 *
 * The behaviour tests below matter, but the ones that matter most are the
 * boundary tests: no path reaches the renderer, no provider text reaches disk,
 * a deleted transcript stays deleted, and a run that comes back late cannot
 * overwrite what the user did while it was thinking.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MeetingManager, type MeetingDialogPort, type MeetingDispatchPort } from "./meeting-manager.js";
import { MeetingStore } from "./meeting-store.js";
import type { CipherPort } from "./secret-store.js";
import type { EncryptionState } from "../shared/agents.js";
import type { MeetingSnapshot } from "../shared/meetings.js";
import type { ProviderResult } from "../shared/provider-request.js";

const TRANSCRIPT = [
  "Ada: We should ship on Friday.",
  "Grace: I will cut the release branch on Thursday.",
  "Ada: Anything else outstanding?"
].join("\n");

/** Distinctive enough that a substring search cannot match it by accident. */
const PROVIDER_SECRET = "PROVIDER-ERROR-CANARY-9a1f77c3";

function bufferCipher(availability: EncryptionState = "available"): CipherPort {
  const shift = 42;
  return {
    availability: () => availability,
    encrypt: (plaintext) =>
      Buffer.from([...Buffer.from(plaintext, "utf8")].map((byte) => byte ^ shift)),
    decrypt: (ciphertext) =>
      Buffer.from([...ciphertext].map((byte) => byte ^ shift)).toString("utf8")
  };
}

let directory = "";
let published: MeetingSnapshot[] = [];
let openPath: string | null = null;
let savePath: string | null = null;
let lastSaveRequest: { readonly defaultName: string } | null = null;

const GOOD_EXTRACTION = JSON.stringify({
  decisions: [{ text: "Ship on Friday.", evidence: ["segment-1"] }],
  actionItems: [
    {
      title: "Cut the release branch",
      owner: "Grace",
      dueDate: "2026-03-05",
      evidence: ["segment-2"]
    }
  ],
  questions: [{ text: "Anything else outstanding?", evidence: ["segment-3"] }]
});

interface Harness {
  readonly manager: MeetingManager;
  readonly store: MeetingStore;
  readonly dispatch: ReturnType<typeof vi.fn>;
}

function build(options: {
  readonly availability?: EncryptionState;
  readonly reply?: ProviderResult | (() => Promise<ProviderResult>);
  /** Which agent ids exist. Defaults to the one every test dispatches to. */
  readonly companions?: readonly string[];
} = {}): Harness {
  const store = new MeetingStore({
    statePath: join(directory, "meetings.enc"),
    cipher: bufferCipher(options.availability ?? "available")
  });

  const reply = options.reply ?? ({ ok: true, text: GOOD_EXTRACTION } as ProviderResult);
  const dispatch = vi.fn(async () =>
    typeof reply === "function" ? await reply() : reply
  ) as unknown as ReturnType<typeof vi.fn>;

  const dialog: MeetingDialogPort = {
    openFile: async () => openPath,
    saveFile: async (request) => {
      lastSaveRequest = { defaultName: request.defaultName };
      return savePath;
    }
  };

  const existing = options.companions ?? ["companion-1"];

  const manager = new MeetingManager({
    store,
    dialog,
    dispatch: dispatch as unknown as MeetingDispatchPort,
    hasCompanion: (companionId) => existing.includes(companionId),
    publish: (snapshot) => published.push(snapshot),
    now: () => 1_700_000_000_000
  });

  return { manager, store, dispatch };
}

/** Imports a transcript and returns the new meeting's id. */
function seed(manager: MeetingManager, text: string = TRANSCRIPT): string {
  const result = manager.createFromText({ title: "Weekly sync", text });
  if (result.meetingId === null) throw new Error("seed failed");
  return result.meetingId;
}

/** Lets the in-flight provider promise settle. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openstrawberry-meeting-manager-"));
  published = [];
  openPath = null;
  savePath = null;
  lastSaveRequest = null;
});

/* -------------------------------------------------------------------------- */
/* Importing                                                                   */
/* -------------------------------------------------------------------------- */

describe("MeetingManager import", () => {
  it("creates a meeting from pasted text and selects it", () => {
    const { manager } = build();
    const result = manager.createFromText({ title: "Weekly sync", text: TRANSCRIPT });

    expect(result.cancelled).toBe(false);
    expect(result.meetingId).not.toBeNull();
    expect(result.snapshot.activeMeetingId).toBe(result.meetingId);
    expect(result.snapshot.activeMeeting?.segments).toHaveLength(3);
    expect(result.snapshot.activeMeeting?.sourceKind).toBe("pasted");
    expect(result.snapshot.activeMeeting?.extracted).toBe(false);
  });

  it("publishes the new state", () => {
    const { manager } = build();
    manager.createFromText({ title: "Weekly sync", text: TRANSCRIPT });

    expect(published.at(-1)?.meetings).toHaveLength(1);
  });

  it("reports an empty transcript instead of creating an empty meeting", () => {
    const { manager, store } = build();
    const result = manager.createFromText({ title: "Weekly sync", text: "   \n\n  " });

    expect(result.meetingId).toBeNull();
    expect(result.warnings.map((warning) => warning.code)).toContain("transcript-empty");
    expect(store.list()).toEqual([]);
  });

  it("warns that a transcript is not being kept when the platform cannot encrypt", () => {
    const { manager } = build({ availability: "unavailable" });
    const result = manager.createFromText({ title: "Weekly sync", text: TRANSCRIPT });

    // Not a failure. The meeting works for this session and the panel says so.
    expect(result.meetingId).not.toBeNull();
    expect(result.warnings.map((warning) => warning.code)).toContain("storage-unavailable");
    expect(result.snapshot.storage.durable).toBe(false);
  });

  it("reads a picked file and names the meeting after it", async () => {
    openPath = join(directory, "Product review.srt");
    writeFileSync(
      openPath,
      ["1", "00:00:01,000 --> 00:00:04,000", "Ada: We should ship.", ""].join("\n")
    );

    const { manager } = build();
    const result = await manager.importFromFile();

    expect(result.cancelled).toBe(false);
    expect(result.snapshot.activeMeeting?.title).toBe("Product review");
    expect(result.snapshot.activeMeeting?.sourceKind).toBe("subtitle-file");
  });

  it("never returns the path it read", async () => {
    openPath = join(directory, "secret-folder-name.txt");
    writeFileSync(openPath, TRANSCRIPT);

    const { manager } = build();
    const result = await manager.importFromFile();

    expect(JSON.stringify(result)).not.toContain("secret-folder-name.txt");
    expect(JSON.stringify(result)).not.toContain(directory);
  });

  it("reports a cancelled picker without touching the store", async () => {
    openPath = null;
    const { manager, store } = build();
    const result = await manager.importFromFile();

    expect(result).toMatchObject({ cancelled: true, meetingId: null, warnings: [] });
    expect(store.list()).toEqual([]);
  });

  it("refuses a file past the byte ceiling and says why", async () => {
    openPath = join(directory, "huge.txt");
    writeFileSync(openPath, "x".repeat(5 * 1024 * 1024));

    const { manager } = build();
    const result = await manager.importFromFile();

    expect(result.meetingId).toBeNull();
    expect(result.warnings.map((warning) => warning.code)).toContain("file-too-large");
  });

  it("reports an unreadable file rather than throwing", async () => {
    openPath = join(directory, "does-not-exist.txt");

    const { manager } = build();
    const result = await manager.importFromFile();

    expect(result.meetingId).toBeNull();
    expect(result.warnings.map((warning) => warning.code)).toContain("file-unreadable");
  });

  it("reads a file the filter let through with an unexpected extension as prose", async () => {
    openPath = join(directory, "notes.rtf");
    writeFileSync(openPath, TRANSCRIPT);

    const { manager } = build();
    const result = await manager.importFromFile();

    expect(result.snapshot.activeMeeting?.segments).toHaveLength(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Snapshots                                                                   */
/* -------------------------------------------------------------------------- */

describe("MeetingManager snapshots", () => {
  it("sends the transcript only for the meeting that is open", () => {
    const { manager } = build();
    seed(manager, "Ada: First meeting content SENTINEL-ONE.");
    const second = seed(manager, "Grace: Second meeting content SENTINEL-TWO.");

    manager.setActive({ meetingId: second });
    const snapshot = manager.snapshot();

    expect(JSON.stringify(snapshot)).toContain("SENTINEL-TWO");
    // Forty meetings in a list is no reason to hold forty transcripts.
    expect(JSON.stringify(snapshot)).not.toContain("SENTINEL-ONE");
  });

  it("reports an empty snapshot when there is nothing at all", () => {
    const { manager } = build();
    expect(manager.snapshot()).toEqual({
      meetings: [],
      activeMeetingId: null,
      activeMeeting: null,
      processing: null,
      storage: { encryption: "available", durable: true }
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Processing                                                                  */
/* -------------------------------------------------------------------------- */

describe("MeetingManager processing", () => {
  it("extracts decisions, actions, and questions with their citations", async () => {
    const { manager } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    const meeting = manager.snapshot().activeMeeting;
    expect(meeting?.extracted).toBe(true);
    expect(meeting?.decisions).toHaveLength(1);
    expect(meeting?.decisions[0]?.evidenceSegmentIds).toEqual(["segment-1"]);
    expect(meeting?.actionItems[0]?.owner).toBe("Grace");
    expect(meeting?.questions).toHaveLength(1);
    expect(manager.snapshot().processing?.status).toBe("succeeded");
  });

  it("sends the transcript to the provider through the one dispatch port", async () => {
    const { manager, dispatch } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(dispatch).toHaveBeenCalledTimes(1);
    const request = dispatch.mock.calls[0]?.[0] as { companionId: string; prompt: string };
    expect(request.companionId).toBe("companion-1");
    expect(request.prompt).toContain("We should ship on Friday.");
  });

  it("everything the model returns is born unreviewed", async () => {
    const { manager } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    const meeting = manager.snapshot().activeMeeting;
    expect(meeting?.decisions.every((decision) => decision.status === "suggested")).toBe(true);
    expect(meeting?.actionItems.every((item) => item.status === "suggested")).toBe(true);
  });

  it("refuses to run two jobs at once", async () => {
    let release: (() => void) | null = null;
    const { manager, dispatch } = build({
      reply: () =>
        new Promise<ProviderResult>((resolve) => {
          release = () => resolve({ ok: true, text: GOOD_EXTRACTION });
        })
    });

    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });

    expect(dispatch).toHaveBeenCalledTimes(1);
    release?.();
    await settle();
  });

  it("maps a provider failure onto a code and keeps its text off the record", async () => {
    const { manager, store } = build({
      reply: { ok: false, code: "unauthorised" }
    });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().processing).toMatchObject({
      status: "failed",
      error: "provider-refused"
    });
    expect(store.get(meetingId)?.extracted).toBe(false);
  });

  it("never lets provider reply text reach the store or the snapshot", async () => {
    // The reply is remote content. Nothing it says survives as a message.
    const { manager } = build({
      reply: { ok: true, text: `I refuse. ${PROVIDER_SECRET}` }
    });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().processing?.error).toBe("malformed-result");
    expect(JSON.stringify(manager.snapshot())).not.toContain(PROVIDER_SECRET);

    for (const name of ["meetings.enc"]) {
      const path = join(directory, name);
      if (!existsSync(path)) continue;
      expect(bufferCipher().decrypt(readFileSync(path))).not.toContain(PROVIDER_SECRET);
    }
  });

  it("fails rather than reading a malformed reply as a meeting with nothing in it", async () => {
    const { manager, store } = build({ reply: { ok: true, text: "Sorry, I cannot." } });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().processing?.error).toBe("malformed-result");
    expect(store.get(meetingId)?.extracted).toBe(false);
  });

  it("treats a dispatch port that throws as an internal failure, not a verdict", async () => {
    const { manager } = build({
      reply: () => Promise.reject(new Error("port exploded"))
    });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().processing).toMatchObject({ status: "failed", error: "internal" });
  });

  it("drops citations the model invented", async () => {
    const { manager } = build({
      reply: {
        ok: true,
        text: JSON.stringify({
          decisions: [{ text: "Ship.", evidence: ["segment-1", "segment-404"] }],
          actionItems: [],
          questions: []
        })
      }
    });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().activeMeeting?.decisions[0]?.evidenceSegmentIds).toEqual([
      "segment-1"
    ]);
  });

  it("cancels a run and settles the state", async () => {
    const { manager } = build({ reply: () => new Promise<ProviderResult>(() => undefined) });
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    expect(manager.snapshot().processing?.status).toBe("running");

    manager.cancelProcessing({ meetingId });
    expect(manager.snapshot().processing?.status).toBe("cancelled");
  });

  it("does not write back over a meeting the user deleted while it was thinking", async () => {
    let release: ((result: ProviderResult) => void) | null = null;
    const { manager, store } = build({
      reply: () =>
        new Promise<ProviderResult>((resolve) => {
          release = resolve;
        })
    });

    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    manager.deleteMeeting({ meetingId });

    release?.({ ok: true, text: GOOD_EXTRACTION });
    await settle();

    // A resurrected transcript would be the app keeping something a user asked
    // it to forget.
    expect(store.get(meetingId)).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it("refuses to process a meeting that is not there", () => {
    const { manager, dispatch } = build();
    manager.startProcessing({
      meetingId: "meeting-404",
      companionId: "companion-1",
      replaceExisting: false
    });

    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stops publishing and settles once destroyed", async () => {
    let release: ((result: ProviderResult) => void) | null = null;
    const { manager } = build({
      reply: () =>
        new Promise<ProviderResult>((resolve) => {
          release = resolve;
        })
    });

    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });

    manager.destroy();
    const before = published.length;

    release?.({ ok: true, text: GOOD_EXTRACTION });
    await settle();

    expect(published.length).toBe(before);
  });
});

/* -------------------------------------------------------------------------- */
/* Which companion                                                             */
/* -------------------------------------------------------------------------- */

/**
 * That a companion exists is checked here, not left to the panel.
 *
 * It matters more than it looks. Dispatching an id that names no agent does not
 * fail: `resolvedProvider` reads a missing companion as "follow the
 * orchestrator", which is a real route with a real key. So an id that was never
 * an agent, or one deleted while this panel sat open, would silently send a
 * transcript to whichever provider the orchestrator is configured with.
 */
describe("MeetingManager companions", () => {
  it("refuses to read a transcript for a companion that does not exist", async () => {
    const { manager, store, dispatch } = build({ companions: [] });
    const meetingId = seed(manager);

    manager.startProcessing({
      meetingId,
      companionId: "companion-404",
      replaceExisting: false
    });
    await settle();

    // No request, so no credential was read and nothing left the machine.
    expect(dispatch).not.toHaveBeenCalled();
    expect(store.get(meetingId)?.extracted).toBe(false);
    expect(manager.snapshot().processing).toMatchObject({
      status: "failed",
      error: "unknown-companion"
    });
  });

  it("refuses to write a draft for a companion that does not exist", async () => {
    const { manager, dispatch } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();
    const calls = dispatch.mock.calls.length;

    manager.createDraft({
      meetingId,
      actionItemId: "action-1",
      kind: "email",
      companionId: "companion-404"
    });
    await settle();

    expect(dispatch.mock.calls.length).toBe(calls);
    expect(manager.snapshot().activeMeeting?.drafts).toEqual([]);
    expect(manager.snapshot().processing?.error).toBe("unknown-companion");
  });

  it("stops honouring a companion the moment it is deleted", async () => {
    // The roster is read on every call rather than captured, so a panel holding
    // a selection from a second ago cannot spend a key that no longer has an
    // agent attached to it.
    const roster = ["companion-1"];
    const { manager, dispatch } = build({ companions: roster });
    const meetingId = seed(manager);

    roster.length = 0;

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(dispatch).not.toHaveBeenCalled();
    expect(manager.snapshot().processing?.error).toBe("unknown-companion");
  });
});

/* -------------------------------------------------------------------------- */
/* Re-reading                                                                  */
/* -------------------------------------------------------------------------- */

describe("MeetingManager re-processing", () => {
  const DRAFT_REPLY = JSON.stringify({
    targetLabel: "The release team",
    body: "Grace is cutting the release branch on Thursday."
  });

  /** A meeting read once, reviewed, and with a draft written against it. */
  async function reviewed(): Promise<{
    readonly manager: MeetingManager;
    readonly store: MeetingStore;
    readonly dispatch: ReturnType<typeof vi.fn>;
    readonly meetingId: string;
  }> {
    let current: ProviderResult = { ok: true, text: GOOD_EXTRACTION };
    const { manager, store, dispatch } = build({ reply: () => Promise.resolve(current) });

    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "confirmed" });

    current = { ok: true, text: DRAFT_REPLY };
    manager.createDraft({
      meetingId,
      actionItemId: "action-1",
      kind: "email",
      companionId: "companion-1"
    });
    await settle();

    current = { ok: true, text: GOOD_EXTRACTION };
    return { manager, store, dispatch, meetingId };
  }

  it("refuses a second reading that does not say it means to replace the first", async () => {
    const { manager, store, dispatch, meetingId } = await reviewed();

    const before = store.get(meetingId);
    const calls = dispatch.mock.calls.length;

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    // Not merely "does not overwrite": it does not even ask the provider, so a
    // panel that forgot the acknowledgement costs nothing and destroys nothing.
    expect(dispatch.mock.calls.length).toBe(calls);
    expect(store.get(meetingId)).toEqual(before);
    expect(manager.snapshot().processing).toMatchObject({
      status: "failed",
      error: "replace-unconfirmed"
    });
  });

  it("replaces the previous reading once the caller acknowledges it", async () => {
    const { manager, meetingId } = await reviewed();
    expect(manager.snapshot().activeMeeting?.decisions[0]?.status).toBe("confirmed");

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: true });
    await settle();

    expect(manager.snapshot().processing?.status).toBe("succeeded");
    // The replacement is total and the user was told so before it happened.
    // What must never happen is this being reached without being asked.
    expect(manager.snapshot().activeMeeting?.decisions[0]?.status).toBe("suggested");
  });

  /*
   * The bug this exists to stop.
   *
   * Ids are minted per extraction and count from one, so the second reading
   * produces its own `action-1`. Keeping drafts "whose action item still
   * exists" therefore kept the old draft and silently re-parented it onto a
   * different piece of work - an email about a release branch filed under an
   * item about something else, reading exactly like a draft written for it.
   */
  it("never re-parents a draft onto a regenerated action item", async () => {
    const { manager, store, meetingId } = await reviewed();

    const before = store.get(meetingId);
    expect(before?.drafts).toHaveLength(1);
    expect(before?.drafts[0]?.actionItemId).toBe("action-1");

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: true });
    await settle();

    const after = store.get(meetingId);
    // The id collides, which is precisely why matching on it is not identity.
    expect(after?.actionItems[0]?.id).toBe("action-1");
    expect(after?.drafts).toEqual([]);
  });

  it("survives a restart with the replacement in place and nothing running", async () => {
    const { manager, meetingId } = await reviewed();
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: true });
    await settle();

    const reopened = new MeetingStore({
      statePath: join(directory, "meetings.enc"),
      cipher: bufferCipher()
    });

    expect(reopened.get(meetingId)?.drafts).toEqual([]);
    expect(reopened.get(meetingId)?.extracted).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Coverage                                                                    */
/* -------------------------------------------------------------------------- */

describe("MeetingManager transcript coverage", () => {
  /** Long enough that the prompt budget stops it well short of the end. */
  function oversized(turns: number): string {
    return Array.from(
      { length: turns },
      (_, index) => `Ada: ${"ship the thing ".repeat(28)}${index}`
    ).join("\n");
  }

  it("reports that only part of a long transcript was sent", async () => {
    const { manager } = build();
    const meetingId = seed(manager, oversized(400));

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    const coverage = manager.snapshot().processing?.coverage;
    expect(coverage?.truncated).toBe(true);
    expect(coverage?.segmentsTotal).toBe(400);
    expect(coverage?.segmentsIncluded).toBeLessThan(400);
    expect(coverage?.segmentsIncluded).toBeGreaterThan(0);
  });

  it("keeps the disclosure on the meeting after the run that produced it", async () => {
    const { manager, store } = build();
    const meetingId = seed(manager, oversized(400));

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    // The progress line clears; the claims do not. A partial reading that stops
    // saying it was partial is a partial reading presented as a whole one.
    expect(store.get(meetingId)?.extractionCoverage).toEqual(
      manager.snapshot().processing?.coverage
    );
  });

  it("says a short transcript was covered whole rather than saying nothing", async () => {
    const { manager } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    expect(manager.snapshot().activeMeeting?.extractionCoverage).toEqual({
      segmentsIncluded: 3,
      segmentsTotal: 3,
      truncated: false
    });
  });

  it("carries no coverage claim for a draft, which is not read from the transcript", async () => {
    const { manager } = build();
    const meetingId = seed(manager);

    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    manager.createDraft({
      meetingId,
      actionItemId: "action-1",
      kind: "email",
      companionId: "companion-1"
    });

    expect(manager.snapshot().processing?.coverage).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Review                                                                      */
/* -------------------------------------------------------------------------- */

describe("MeetingManager review", () => {
  async function processed(): Promise<{ manager: MeetingManager; meetingId: string }> {
    const { manager } = build();
    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();
    return { manager, meetingId };
  }

  it("records a confirmation and a dismissal", async () => {
    const { manager, meetingId } = await processed();

    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "confirmed" });
    expect(manager.snapshot().activeMeeting?.decisions[0]?.status).toBe("confirmed");

    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "dismissed" });
    expect(manager.snapshot().activeMeeting?.decisions[0]?.status).toBe("dismissed");
  });

  it("refuses to un-review a claim a person already ruled on", async () => {
    const { manager, meetingId } = await processed();

    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "confirmed" });
    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "suggested" });

    expect(manager.snapshot().activeMeeting?.decisions[0]?.status).toBe("confirmed");
  });

  it("edits one field of an action item without blanking the others", async () => {
    const { manager, meetingId } = await processed();

    manager.updateActionItem({ meetingId, actionItemId: "action-1", title: "Cut it early" });

    const item = manager.snapshot().activeMeeting?.actionItems[0];
    expect(item?.title).toBe("Cut it early");
    expect(item?.owner).toBe("Grace");
    expect(item?.dueDate).toBe("2026-03-05");
  });

  it("clears an owner when explicitly told to", async () => {
    const { manager, meetingId } = await processed();

    manager.updateActionItem({ meetingId, actionItemId: "action-1", owner: null });
    expect(manager.snapshot().activeMeeting?.actionItems[0]?.owner).toBeNull();
  });

  it("marks an action item completed", async () => {
    const { manager, meetingId } = await processed();

    manager.updateActionItem({ meetingId, actionItemId: "action-1", status: "completed" });
    expect(manager.snapshot().activeMeeting?.actionItems[0]?.status).toBe("completed");
  });

  it("ignores an edit naming a meeting or a record that is not there", async () => {
    const { manager, meetingId } = await processed();
    const before = manager.snapshot().activeMeeting;

    manager.updateDecision({
      meetingId: "meeting-404",
      decisionId: "decision-1",
      status: "confirmed"
    });
    manager.updateActionItem({ meetingId, actionItemId: "action-404", title: "Nope" });

    expect(manager.snapshot().activeMeeting?.decisions).toEqual(before?.decisions);
    expect(manager.snapshot().activeMeeting?.actionItems).toEqual(before?.actionItems);
  });

  it("survives a restart with the review intact", async () => {
    const { manager, meetingId } = await processed();
    manager.updateDecision({ meetingId, decisionId: "decision-1", status: "confirmed" });

    const reopened = new MeetingStore({
      statePath: join(directory, "meetings.enc"),
      cipher: bufferCipher()
    });

    expect(reopened.get(meetingId)?.decisions[0]?.status).toBe("confirmed");
    // Nothing resumes on its own.
    expect(
      new MeetingManager({
        store: reopened,
        dialog: { openFile: async () => null, saveFile: async () => null },
        dispatch: (async () => ({ ok: true, text: "" })) as MeetingDispatchPort,
        hasCompanion: () => true,
        publish: () => undefined
      }).snapshot().processing
    ).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Drafts                                                                      */
/* -------------------------------------------------------------------------- */

describe("MeetingManager drafts", () => {
  const DRAFT_REPLY = JSON.stringify({
    targetLabel: "The release team",
    body: "Grace is cutting the release branch on Thursday."
  });

  async function withAction(reply: ProviderResult): Promise<{
    readonly manager: MeetingManager;
    readonly meetingId: string;
  }> {
    let current: ProviderResult = { ok: true, text: GOOD_EXTRACTION };
    const { manager } = build({ reply: () => Promise.resolve(current) });

    const meetingId = seed(manager);
    manager.startProcessing({ meetingId, companionId: "companion-1", replaceExisting: false });
    await settle();

    current = reply;
    return { manager, meetingId };
  }

  it("writes a draft against an action item", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: DRAFT_REPLY });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "email", companionId: "companion-1" });
    await settle();

    const draft = manager.snapshot().activeMeeting?.drafts[0];
    expect(draft?.kind).toBe("email");
    expect(draft?.actionItemId).toBe("action-1");
    expect(draft?.targetLabel).toBe("The release team");
    expect(draft?.body).toContain("release branch");
  });

  it("creates every draft inert", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: DRAFT_REPLY });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "email", companionId: "companion-1" });
    await settle();

    // Nothing in this release can move a draft past `approved`, and approval is
    // a person clicking.
    expect(manager.snapshot().activeMeeting?.drafts[0]?.status).toBe("draft");
  });

  it("refuses a routable target the model tried to supply", async () => {
    const { manager, meetingId } = await withAction({
      ok: true,
      text: JSON.stringify({ targetLabel: "ada@example.com", body: "Hello." })
    });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "email", companionId: "companion-1" });
    await settle();

    expect(manager.snapshot().activeMeeting?.drafts[0]?.targetLabel).toBeNull();
  });

  it("carries the action item's citations onto the draft", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: DRAFT_REPLY });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "task", companionId: "companion-1" });
    await settle();

    expect(manager.snapshot().activeMeeting?.drafts[0]?.evidenceSegmentIds).toEqual(["segment-2"]);
  });

  it("fails without storing an empty draft", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: '{"body":""}' });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "email", companionId: "companion-1" });
    await settle();

    expect(manager.snapshot().activeMeeting?.drafts).toEqual([]);
    expect(manager.snapshot().processing?.error).toBe("malformed-result");
  });

  it("refuses to draft against an action item that is not there", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: DRAFT_REPLY });

    manager.createDraft({ meetingId, actionItemId: "action-404", kind: "email", companionId: "companion-1" });
    await settle();

    expect(manager.snapshot().activeMeeting?.drafts).toEqual([]);
  });

  it("lets a person approve and cancel a draft", async () => {
    const { manager, meetingId } = await withAction({ ok: true, text: DRAFT_REPLY });

    manager.createDraft({ meetingId, actionItemId: "action-1", kind: "email", companionId: "companion-1" });
    await settle();

    const draftId = manager.snapshot().activeMeeting?.drafts[0]?.id ?? "";
    manager.updateDraft({ meetingId, draftId, status: "approved" });
    expect(manager.snapshot().activeMeeting?.drafts[0]?.status).toBe("approved");

    manager.updateDraft({ meetingId, draftId, body: "Rewritten by hand." });
    expect(manager.snapshot().activeMeeting?.drafts[0]?.body).toBe("Rewritten by hand.");

    manager.updateDraft({ meetingId, draftId, status: "cancelled" });
    expect(manager.snapshot().activeMeeting?.drafts[0]?.status).toBe("cancelled");
  });
});

/* -------------------------------------------------------------------------- */
/* Export                                                                      */
/* -------------------------------------------------------------------------- */

describe("MeetingManager export", () => {
  it("writes Markdown to the file the user named", async () => {
    savePath = join(directory, "export.md");
    const { manager } = build();
    const meetingId = seed(manager);

    const result = await manager.exportMeeting({ meetingId, format: "markdown" });

    expect(result).toEqual({ cancelled: false, written: true });
    const written = readFileSync(savePath, "utf8");
    expect(written).toContain("# Weekly sync");
    expect(written).toContain("We should ship on Friday.");
  });

  it("writes JSON that reads back as the same meeting", async () => {
    savePath = join(directory, "export.json");
    const { manager, store } = build();
    const meetingId = seed(manager);

    await manager.exportMeeting({ meetingId, format: "json" });

    const parsed = JSON.parse(readFileSync(savePath, "utf8")) as { id: string };
    expect(parsed.id).toBe(store.get(meetingId)?.id);
  });

  it("suggests a filename derived from the title, stripped of anything hostile", async () => {
    savePath = join(directory, "export.md");
    const { manager } = build();
    const result = manager.createFromText({
      title: "../../etc/passwd: Q3 review",
      text: TRANSCRIPT
    });

    await manager.exportMeeting({ meetingId: result.meetingId ?? "", format: "markdown" });

    expect(lastSaveRequest?.defaultName).toBe("etcpasswd-Q3-review.md");
    expect(lastSaveRequest?.defaultName).not.toContain("/");
    expect(lastSaveRequest?.defaultName).not.toContain("..");
  });

  it("reports a cancelled save without writing", async () => {
    savePath = null;
    const { manager } = build();
    const meetingId = seed(manager);

    expect(await manager.exportMeeting({ meetingId, format: "markdown" })).toEqual({
      cancelled: true,
      written: false
    });
  });

  it("never returns the path it wrote", async () => {
    savePath = join(directory, "export.md");
    const { manager } = build();
    const meetingId = seed(manager);

    const result = await manager.exportMeeting({ meetingId, format: "markdown" });
    expect(JSON.stringify(result)).not.toContain(directory);
  });

  it("reports a failed write as not written rather than naming the path", async () => {
    // A directory is not a file; the write fails and the reason stays here.
    savePath = directory;
    const { manager } = build();
    const meetingId = seed(manager);

    expect(await manager.exportMeeting({ meetingId, format: "markdown" })).toEqual({
      cancelled: false,
      written: false
    });
  });

  it("exports nothing for a meeting that is not there", async () => {
    const { manager } = build();
    expect(await manager.exportMeeting({ meetingId: "meeting-404", format: "json" })).toEqual({
      cancelled: false,
      written: false
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Deletion                                                                    */
/* -------------------------------------------------------------------------- */

describe("MeetingManager deletion", () => {
  it("removes the meeting and clears the selection", () => {
    const { manager } = build();
    const meetingId = seed(manager);

    const snapshot = manager.deleteMeeting({ meetingId });
    expect(snapshot.meetings).toEqual([]);
    expect(snapshot.activeMeetingId).toBeNull();
    expect(snapshot.activeMeeting).toBeNull();
  });

  it("leaves no trace of the transcript on disk", () => {
    const { manager } = build();
    const meetingId = seed(manager, "Ada: DELETE-CANARY-3f9b said in confidence.");
    manager.deleteMeeting({ meetingId });

    const path = join(directory, "meetings.enc");
    if (existsSync(path)) {
      expect(bufferCipher().decrypt(readFileSync(path))).not.toContain("DELETE-CANARY-3f9b");
    }
  });
});

