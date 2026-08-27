import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { MeetingStore, MAX_STORED_STATE_CHARS } from "./meeting-store.js";
import type { CipherPort } from "./secret-store.js";
import {
  MAX_MEETINGS,
  type MeetingDetail,
  type TranscriptSegment
} from "../shared/meetings.js";
import type { EncryptionState } from "../shared/agents.js";

/**
 * A distinctive line, so a substring search over the file cannot match it by
 * accident. If this ever appears in plaintext on disk, the store has failed at
 * the one thing it exists to do.
 */
const CANARY = "We are letting Dana go in March. STORE-CANARY-4f81c2";

/** A reversible stand-in for the OS keychain. Obviously not plaintext. */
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

function segment(overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: "segment-1",
    speaker: "Ada",
    startMs: 1000,
    endMs: 4000,
    text: CANARY,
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
    ...overrides
  };
}

let directory = "";
let statePath = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openstrawberry-meetings-"));
  statePath = join(directory, "meetings.enc");
});

function build(availability: EncryptionState = "available"): MeetingStore {
  return new MeetingStore({ statePath, cipher: bufferCipher(availability) });
}

/* -------------------------------------------------------------------------- */
/* Storing                                                                     */
/* -------------------------------------------------------------------------- */

describe("MeetingStore", () => {
  it("starts empty", () => {
    const store = build();
    expect(store.list()).toEqual([]);
    expect(store.activeMeetingId()).toBeNull();
    expect(store.active()).toBeNull();
  });

  it("keeps a meeting and reads it back after a restart", () => {
    const store = build();
    store.upsert(meetingWith());
    store.setActive("meeting-1");

    const reopened = build();
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.get("meeting-1")?.segments[0]?.text).toBe(CANARY);
    expect(reopened.activeMeetingId()).toBe("meeting-1");
    expect(reopened.active()?.title).toBe("Weekly sync");
  });

  it("replaces a meeting under the same id rather than adding a second", () => {
    const store = build();
    store.upsert(meetingWith());
    store.upsert(meetingWith({ title: "Renamed" }));

    expect(store.list()).toHaveLength(1);
    expect(store.get("meeting-1")?.title).toBe("Renamed");
  });

  it("summarises without carrying transcript text", () => {
    const store = build();
    store.upsert(meetingWith());

    const summaries = store.summaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.segmentCount).toBe(1);
    expect(JSON.stringify(summaries)).not.toContain(CANARY);
  });

  it("lists newest first", () => {
    const store = build();
    store.upsert(meetingWith({ id: "meeting-1", updatedAt: 1_700_000_000_000 }));
    store.upsert(meetingWith({ id: "meeting-2", updatedAt: 1_700_000_500_000 }));

    expect(store.summaries().map((summary) => summary.id)).toEqual(["meeting-2", "meeting-1"]);
  });
});

/* -------------------------------------------------------------------------- */
/* Encryption                                                                  */
/* -------------------------------------------------------------------------- */

describe("MeetingStore encryption", () => {
  it("never writes a transcript in plaintext", () => {
    const store = build();
    store.upsert(meetingWith());

    for (const name of readdirSync(directory)) {
      const contents = readFileSync(join(directory, name), "utf8");
      expect(contents).not.toContain(CANARY);
    }
  });

  it("does not leave the title readable in a directory listing either", () => {
    // A meeting's title is frequently the most disclosing thing about it, so it
    // lives in the ciphertext with everything else rather than in a sidecar.
    const store = build();
    store.upsert(meetingWith({ title: "Q3 redundancies" }));

    for (const name of readdirSync(directory)) {
      expect(readFileSync(join(directory, name), "utf8")).not.toContain("Q3 redundancies");
    }
  });

  it("refuses to write anything when the platform cannot encrypt", () => {
    for (const availability of ["unavailable", "no-keyring"] as const) {
      const store = build(availability);
      store.upsert(meetingWith());

      // The meeting is usable for this session...
      expect(store.list()).toHaveLength(1);
      // ...and nothing went to disk.
      expect(existsSync(statePath)).toBe(false);
      expect(store.isDurable()).toBe(false);
      expect(store.storageState()).toEqual({ encryption: availability, durable: false });
    }
  });

  it("reports durable storage when the platform can encrypt", () => {
    const store = build();
    store.upsert(meetingWith());
    expect(store.storageState()).toEqual({ encryption: "available", durable: true });
  });

  it("treats a cipher that throws while being asked as no encryption at all", () => {
    const store = new MeetingStore({
      statePath,
      cipher: {
        availability: () => {
          throw new Error("keychain locked");
        },
        encrypt: () => Buffer.alloc(0),
        decrypt: () => ""
      }
    });

    expect(store.storageState().encryption).toBe("unavailable");
    store.upsert(meetingWith());
    expect(existsSync(statePath)).toBe(false);
  });

  it("stops promising durability once a write has been refused", () => {
    const store = new MeetingStore({
      statePath,
      cipher: {
        availability: () => "available",
        encrypt: () => {
          throw new Error("disk full");
        },
        decrypt: () => ""
      }
    });

    store.upsert(meetingWith());
    expect(store.list()).toHaveLength(1);
    expect(store.isDurable()).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Damaged state                                                               */
/* -------------------------------------------------------------------------- */

describe("MeetingStore recovery", () => {
  it("reads a corrupt file as no meetings rather than failing to open", () => {
    writeFileSync(statePath, Buffer.from("not ciphertext at all"));
    expect(build().list()).toEqual([]);
  });

  it("reads an empty file as no meetings", () => {
    writeFileSync(statePath, Buffer.alloc(0));
    expect(build().list()).toEqual([]);
  });

  it("reads ciphertext of the wrong version as no meetings", () => {
    const cipher = bufferCipher();
    writeFileSync(
      statePath,
      cipher.encrypt(JSON.stringify({ version: 99, meetings: [meetingWith()] }))
    );

    expect(build().list()).toEqual([]);
  });

  it("skips a meeting it cannot read without losing the rest", () => {
    const cipher = bufferCipher();
    writeFileSync(
      statePath,
      cipher.encrypt(
        JSON.stringify({
          version: 1,
          meetings: [{ id: "broken" }, meetingWith({ id: "meeting-2" })],
          activeMeetingId: null
        })
      )
    );

    expect(build().list().map((meeting) => meeting.id)).toEqual(["meeting-2"]);
  });

  it("does not try to read anything when encryption is unavailable", () => {
    const store = build();
    store.upsert(meetingWith());

    // The file exists and is decryptable, but this run cannot trust the
    // platform, so it does not open it.
    expect(build("no-keyring").list()).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Deleting                                                                    */
/* -------------------------------------------------------------------------- */

describe("MeetingStore deletion", () => {
  it("removes a meeting and says whether it did", () => {
    const store = build();
    store.upsert(meetingWith());

    expect(store.remove("meeting-404")).toBe(false);
    expect(store.remove("meeting-1")).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("leaves no copy of a deleted transcript anywhere on disk", () => {
    const store = build();
    store.upsert(meetingWith({ id: "meeting-1" }));
    store.upsert(meetingWith({ id: "meeting-2", segments: [segment({ text: "Kept." })] }));
    store.remove("meeting-1");

    for (const name of readdirSync(directory)) {
      const raw = readFileSync(join(directory, name));
      expect(bufferCipher().decrypt(raw)).not.toContain(CANARY);
    }

    expect(build().list().map((meeting) => meeting.id)).toEqual(["meeting-2"]);
  });

  it("clears the selection when the selected meeting is deleted", () => {
    const store = build();
    store.upsert(meetingWith());
    store.setActive("meeting-1");
    store.remove("meeting-1");

    expect(store.activeMeetingId()).toBeNull();
  });

  it("removes the file entirely once the last meeting is gone", () => {
    const store = build();
    store.upsert(meetingWith());
    expect(existsSync(statePath)).toBe(true);

    store.remove("meeting-1");
    // Not an empty state file: its existence would say the user once had one.
    expect(existsSync(statePath)).toBe(false);
  });

  it("clears everything at once", () => {
    const store = build();
    store.upsert(meetingWith({ id: "meeting-1" }));
    store.upsert(meetingWith({ id: "meeting-2" }));
    store.setActive("meeting-2");
    store.clear();

    expect(store.list()).toEqual([]);
    expect(store.activeMeetingId()).toBeNull();
    expect(existsSync(statePath)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Selection                                                                   */
/* -------------------------------------------------------------------------- */

describe("MeetingStore selection", () => {
  it("refuses to select a meeting that is not there", () => {
    const store = build();
    store.setActive("meeting-404");
    expect(store.activeMeetingId()).toBeNull();
  });

  it("clears the selection when asked", () => {
    const store = build();
    store.upsert(meetingWith());
    store.setActive("meeting-1");
    store.setActive(null);

    expect(store.activeMeetingId()).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Bounds                                                                      */
/* -------------------------------------------------------------------------- */

describe("MeetingStore bounds", () => {
  it("keeps the most recently updated meetings and drops the rest", () => {
    const store = build();

    for (let index = 0; index < MAX_MEETINGS + 10; index += 1) {
      store.upsert(
        meetingWith({ id: `meeting-${index}`, updatedAt: 1_700_000_000_000 + index * 1000 })
      );
    }

    const kept = store.list();
    expect(kept).toHaveLength(MAX_MEETINGS);
    expect(kept.some((meeting) => meeting.id === "meeting-0")).toBe(false);
    expect(kept.some((meeting) => meeting.id === `meeting-${MAX_MEETINGS + 9}`)).toBe(true);
  });

  it("drops the oldest until the state fits the budget", () => {
    // A small budget, so the rule is exercised without writing twenty-four
    // megabytes through the cipher on every one of these upserts.
    const store = new MeetingStore({
      statePath,
      cipher: bufferCipher(),
      maxStateChars: 12_000
    });

    const chunk = "x".repeat(2000);
    for (let index = 0; index < 20; index += 1) {
      store.upsert(
        meetingWith({
          id: `meeting-${index}`,
          updatedAt: 1_700_000_000_000 + index * 1000,
          segments: [segment({ id: "segment-1", text: chunk })]
        })
      );
    }

    const kept = store.list();
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(20);
    // What survives is the most recent, not an arbitrary slice.
    expect(kept.at(-1)?.id).toBe("meeting-19");
    expect(kept.some((meeting) => meeting.id === "meeting-0")).toBe(false);
  });

  it("keeps one meeting even when that meeting alone exceeds the budget", () => {
    // Dropping to nothing would silently discard the import a user just made.
    const store = new MeetingStore({ statePath, cipher: bufferCipher(), maxStateChars: 100 });
    store.upsert(meetingWith({ segments: [segment({ text: "x".repeat(5000) })] }));

    expect(store.list()).toHaveLength(1);
  });

  it("uses the shipped ceiling when none is injected", () => {
    expect(MAX_STORED_STATE_CHARS).toBeGreaterThan(1_000_000);
  });
});
