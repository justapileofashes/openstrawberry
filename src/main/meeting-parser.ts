/**
 * Reading a transcript into turns.
 *
 * Three formats, because they are the three a user can actually produce without
 * new permissions: what a meeting tool copies to the clipboard, the subtitle
 * file it exports, and the JSON a transcription runtime writes. Nothing here
 * opens a live database, joins a call, or records anything.
 *
 * What shapes this module:
 *
 *   - **Every input is hostile.** A transcript arrives from a file the app did
 *     not write, in a format nothing validates, describing a meeting the app
 *     knows nothing about. Malformed records are skipped and counted; they never
 *     abort a read, because one bad cue in a two-hour transcript should cost the
 *     cue, not the transcript.
 *
 *   - **Bounds are applied while reading, not after.** The segment count, the
 *     per-segment length, and the total text budget are all checked as turns
 *     accumulate, so a pathological file is refused partway rather than parsed
 *     into memory and measured afterwards.
 *
 *   - **A long turn is split, not truncated.** Someone talking for ten minutes
 *     without a pause is a normal thing that produces one enormous record.
 *     Cutting it would silently lose what they said; splitting it at a word
 *     boundary keeps all of it and keeps each citation pointing at something a
 *     reviewer can read.
 *
 *   - **Ids are minted here.** `segment-1` upward, in reading order. The file
 *     may contain its own ids; they are not used, because a citation has to
 *     resolve against this app's own numbering and a file could name anything.
 *
 * Pure functions over strings: the caller does the reading, so this module is
 * testable without a filesystem and cannot reach one.
 */
import {
  MAX_MEETING_TEXT_CHARS,
  MAX_SEGMENT_TEXT_LENGTH,
  MAX_SPEAKER_LENGTH,
  MAX_TRANSCRIPT_SEGMENTS,
  MeetingWarnings,
  meetingOffset,
  meetingText,
  type MeetingWarning,
  type TranscriptSegment
} from "../shared/meetings.js";

/** The shapes this module can read. */
export type TranscriptFormat = "plain" | "subtitle" | "json";

export interface ParsedTranscript {
  readonly segments: readonly TranscriptSegment[];
  readonly warnings: readonly MeetingWarning[];
}

/**
 * How far apart two subtitle cues may be and still be one turn.
 *
 * Subtitle files break a sentence across cues every few seconds, which would
 * otherwise produce hundreds of two-word "turns" that are useless to cite and
 * expensive to send. Cues from the same speaker inside this gap are joined.
 */
const CUE_MERGE_GAP_MS = 2000;

/**
 * The ceiling on a merged run of cues.
 *
 * Deliberately far below `MAX_SEGMENT_TEXT_LENGTH`: merging exists to make turns
 * readable, and a citation pointing at four thousand characters is a citation
 * pointing at a page.
 */
const MAX_MERGED_CUE_LENGTH = 1000;

/** Picks a parser from a file extension. Unknown extensions read as plain. */
export function formatForExtension(extension: string): TranscriptFormat {
  switch (extension.toLowerCase()) {
    case ".srt":
    case ".vtt":
    case ".webvtt":
      return "subtitle";
    case ".json":
      return "json";
    default:
      return "plain";
  }
}

/* -------------------------------------------------------------------------- */
/* Accumulator                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Collects turns while enforcing every bound.
 *
 * Separate from the three parsers because all three need identical limits, and
 * three copies of a limit is how one of them ends up different.
 */
class SegmentBuilder {
  private readonly segments: TranscriptSegment[] = [];
  private used = 0;
  private next = 1;
  private full = false;

  public constructor(private readonly warnings: MeetingWarnings) {}

  public get count(): number {
    return this.segments.length;
  }

  public get isFull(): boolean {
    return this.full;
  }

  /**
   * Adds one turn, splitting it if it is too long to be one.
   *
   * Returns false once nothing more will be accepted, so a caller can stop
   * reading rather than iterating a large file to no effect.
   */
  public push(
    speaker: string | null,
    startMs: number | null,
    endMs: number | null,
    text: string
  ): boolean {
    if (this.full) return false;

    const cleaned = meetingText(text, Number.MAX_SAFE_INTEGER);
    if (cleaned.length === 0) return true;

    const cleanedSpeaker = meetingText(speaker, MAX_SPEAKER_LENGTH);
    const speakerLabel = cleanedSpeaker.length === 0 ? null : cleanedSpeaker;

    for (const chunk of splitText(cleaned, MAX_SEGMENT_TEXT_LENGTH)) {
      if (this.segments.length >= MAX_TRANSCRIPT_SEGMENTS) {
        this.warnings.add("segments-truncated");
        this.full = true;
        return false;
      }

      if (this.used + chunk.length > MAX_MEETING_TEXT_CHARS) {
        this.warnings.add("segments-truncated");
        this.full = true;
        return false;
      }

      this.used += chunk.length;
      this.segments.push({
        id: `segment-${this.next++}`,
        speaker: speakerLabel,
        // Every chunk of a split turn carries the whole turn's span. The file
        // gave one pair of offsets for the run of speech, and inventing a
        // narrower span per chunk would assert timing it never stated.
        startMs: meetingOffset(startMs),
        endMs: meetingOffset(endMs),
        text: chunk
      });
    }

    return true;
  }

  public list(): readonly TranscriptSegment[] {
    return this.segments;
  }
}

/**
 * Splits text at word boundaries into chunks no longer than the limit.
 *
 * Falls back to a hard cut for a "word" longer than the whole limit, which is
 * not language but is a thing a file can contain.
 */
function splitText(text: string, limit: number): readonly string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    const breakAt = window.lastIndexOf(" ");
    const cut = breakAt > limit * 0.5 ? breakAt : limit;

    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/* -------------------------------------------------------------------------- */
/* Timestamps                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Reads `hh:mm:ss.mmm`, `mm:ss`, and the comma-decimal form subtitles use.
 *
 * Returns null rather than zero for anything unreadable: a turn with no timing
 * and a turn at the very start of the meeting are different, and rendering the
 * first as `0:00` is an invention.
 */
export function parseTimecode(value: string): number | null {
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/u.exec(value.trim());
  if (match === null) return null;

  const hours = match[1] === undefined ? 0 : Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2] ?? "0", 10);
  const seconds = Number.parseInt(match[3] ?? "0", 10);
  const fraction = match[4] === undefined ? 0 : Number.parseInt(match[4].padEnd(3, "0"), 10);

  if (minutes > 59 || seconds > 59) return null;

  return hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + fraction;
}

/* -------------------------------------------------------------------------- */
/* Plain text                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * A speaker prefix.
 *
 * Requires whitespace after the colon, which is what keeps `https://example.com`
 * and `14:30` from reading as speakers. The name itself may not contain the
 * punctuation that marks a sentence, because "So, what did we decide:" is a
 * sentence and not a name.
 */
const SPEAKER_PATTERN = /^([^:\n]{1,80}):[ \t]+(.*)$/u;

/** A leading timestamp, bracketed, parenthesised, or bare. */
const LEADING_TIME_PATTERN =
  /^[[(<]?((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)[\])>]?[ \t]*(?:-|–)?[ \t]*/u;

function looksLikeSpeaker(candidate: string): boolean {
  const name = candidate.trim();
  if (name.length === 0 || name.length > MAX_SPEAKER_LENGTH) return false;
  // Sentence punctuation means this was prose, not a label.
  if (/[,;?!]/u.test(name)) return false;
  // A name is a handful of words, not a clause.
  if (name.split(/\s+/u).length > 6) return false;
  return true;
}

/**
 * Reads free text.
 *
 * A line that names a speaker starts a turn; a line that does not continues the
 * one before it, which is how a wrapped paragraph stays one turn rather than
 * becoming six. A blank line ends the current turn, because that is what a blank
 * line means in every transcript format anyone hand-writes.
 */
function parsePlainTranscript(text: string, builder: SegmentBuilder): void {
  let speaker: string | null = null;
  let startMs: number | null = null;
  let buffer: string[] = [];

  const flush = (): boolean => {
    if (buffer.length === 0) return true;
    const joined = buffer.join(" ");
    buffer = [];
    return builder.push(speaker, startMs, null, joined);
  };

  for (const rawLine of text.split(/\r\n?|\n/u)) {
    const line = rawLine.trim();

    if (line.length === 0) {
      if (!flush()) return;
      speaker = null;
      startMs = null;
      continue;
    }

    let rest = line;
    let lineStart: number | null = null;

    const timeMatch = LEADING_TIME_PATTERN.exec(rest);
    if (timeMatch !== null && timeMatch[1] !== undefined) {
      lineStart = parseTimecode(timeMatch[1]);
      if (lineStart !== null) rest = rest.slice(timeMatch[0].length);
    }

    const speakerMatch = SPEAKER_PATTERN.exec(rest);
    if (speakerMatch !== null && looksLikeSpeaker(speakerMatch[1] ?? "")) {
      if (!flush()) return;
      speaker = (speakerMatch[1] ?? "").trim();
      startMs = lineStart;
      const body = (speakerMatch[2] ?? "").trim();
      if (body.length > 0) buffer.push(body);
      continue;
    }

    // No speaker on this line. A timestamp alone still starts a new turn - it is
    // how timestamped transcripts mark one - but bare prose continues.
    if (lineStart !== null && buffer.length > 0) {
      if (!flush()) return;
      startMs = lineStart;
    } else if (lineStart !== null && buffer.length === 0) {
      startMs = lineStart;
    }

    buffer.push(rest);
  }

  flush();
}

/* -------------------------------------------------------------------------- */
/* Subtitles                                                                   */
/* -------------------------------------------------------------------------- */

const CUE_TIMING_PATTERN =
  /^((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,3}:)?\d{1,2}:\d{1,2}(?:[.,]\d{1,3})?)/u;

interface Cue {
  readonly speaker: string | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly text: string;
}

/**
 * A WebVTT voice tag, as `<v.class.class Speaker Name>`.
 *
 * The class segment excludes `.` as well as whitespace and `>`, and that
 * exclusion is load-bearing rather than tidiness. Written as `\.[^\s>]+`, the
 * body of a segment could itself contain dots, so a run like `.a.a.a.a` could be
 * cut into groups in exponentially many ways - and on a cue that never supplies
 * the `\s+` this pattern needs next, the engine tries all of them. Measured on
 * the shape a cue can trivially have, that is roughly four times the work for
 * every two extra segments: eighty milliseconds at twenty-four segments, about
 * five seconds at thirty, and hours not far past that. This parser runs in the
 * trusted process, so a single line in an imported subtitle file would hang the
 * whole application rather than fail the import.
 *
 * Excluding the separator from the segment body makes the split unambiguous:
 * there is exactly one way to read `.a.a.a`, so there is nothing to backtrack
 * through. It is also the more faithful reading of the format, where a dot is
 * what separates one class from the next and never appears inside one.
 */
const VOICE_TAG_PATTERN = /<v(?:\.[^\s>.]+)*\s+([^>]{1,80})>/u;

/** Strips the markup a cue may carry, keeping any voice tag's speaker name. */
function readCueText(lines: readonly string[]): { speaker: string | null; text: string } {
  const joined = lines.join(" ");

  let speaker: string | null = null;
  const voice = VOICE_TAG_PATTERN.exec(joined);
  if (voice !== null && voice[1] !== undefined) speaker = voice[1].trim();

  const stripped = joined.replace(/<[^>]*>/gu, "").trim();

  if (speaker === null) {
    const prefixed = SPEAKER_PATTERN.exec(stripped);
    if (prefixed !== null && looksLikeSpeaker(prefixed[1] ?? "")) {
      return { speaker: (prefixed[1] ?? "").trim(), text: (prefixed[2] ?? "").trim() };
    }
  }

  return { speaker, text: stripped };
}

/**
 * Reads SRT and WebVTT.
 *
 * The two differ in a header, a decimal separator, and optional cue settings,
 * none of which change how a cue is found: a timing line, and the lines under it
 * until the block ends. Anything else - a `NOTE`, a `STYLE` block, a sequence
 * number, a blank run - is skipped rather than counted as malformed, because
 * none of it is a defect in the file.
 */
function parseSubtitleTranscript(text: string, builder: SegmentBuilder): readonly Cue[] {
  const lines = text.split(/\r\n?|\n/u);
  const cues: Cue[] = [];

  let index = 0;
  while (index < lines.length) {
    const line = (lines[index] ?? "").trim();
    index += 1;

    const timing = CUE_TIMING_PATTERN.exec(line);
    if (timing === null) continue;

    const body: string[] = [];
    while (index < lines.length) {
      const next = lines[index] ?? "";
      if (next.trim().length === 0) break;
      // A following timing line means the previous cue had no text at all.
      if (CUE_TIMING_PATTERN.test(next.trim())) break;
      body.push(next.trim());
      index += 1;
    }

    const { speaker, text: cueText } = readCueText(body);
    if (cueText.length === 0) continue;

    cues.push({
      speaker,
      startMs: parseTimecode(timing[1] ?? ""),
      endMs: parseTimecode(timing[2] ?? ""),
      text: cueText
    });

    if (cues.length > MAX_TRANSCRIPT_SEGMENTS * 4) break;
  }

  mergeCues(cues, builder);
  return cues;
}

/**
 * Joins consecutive cues from one speaker into a turn.
 *
 * Subtitle files break sentences every few seconds. Left alone that produces
 * hundreds of fragments, each of which is a worse thing to cite than the
 * sentence it came from and all of which cost prompt space.
 */
function mergeCues(cues: readonly Cue[], builder: SegmentBuilder): void {
  let speaker: string | null = null;
  let startMs: number | null = null;
  let endMs: number | null = null;
  let parts: string[] = [];

  const flush = (): boolean => {
    if (parts.length === 0) return true;
    const joined = parts.join(" ");
    parts = [];
    return builder.push(speaker, startMs, endMs, joined);
  };

  for (const cue of cues) {
    const sameSpeaker = cue.speaker === speaker;
    const contiguous =
      endMs !== null && cue.startMs !== null && cue.startMs - endMs <= CUE_MERGE_GAP_MS;
    const room = parts.join(" ").length + cue.text.length <= MAX_MERGED_CUE_LENGTH;

    if (parts.length > 0 && sameSpeaker && contiguous && room) {
      parts.push(cue.text);
      endMs = cue.endMs;
      continue;
    }

    if (!flush()) return;
    speaker = cue.speaker;
    startMs = cue.startMs;
    endMs = cue.endMs;
    parts.push(cue.text);
  }

  flush();
}

/* -------------------------------------------------------------------------- */
/* JSON                                                                        */
/* -------------------------------------------------------------------------- */

const SPEAKER_KEYS = ["speaker", "speakerName", "speaker_name", "name", "who"] as const;
const TEXT_KEYS = ["text", "content", "transcript", "value", "utterance"] as const;
const SEGMENT_KEYS = ["segments", "transcript", "results", "utterances", "items"] as const;

function readString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}

/**
 * Reads a start or end offset.
 *
 * Two conventions, distinguished by the key rather than by guessing at the
 * magnitude: `startMs` is milliseconds, `start` is seconds, which is what
 * transcription runtimes emit. Guessing from the number instead would read a
 * ninety-minute meeting's `start: 5400` as five seconds or five thousand,
 * depending on which rule of thumb was chosen.
 */
function readOffset(
  record: Record<string, unknown>,
  millisecondKeys: readonly string[],
  secondKeys: readonly string[]
): number | null {
  for (const key of millisecondKeys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }

  for (const key of secondKeys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value * 1000;
    // Whisper-style output sometimes stringifies these.
    if (typeof value === "string") {
      const timecode = parseTimecode(value);
      if (timecode !== null) return timecode;
    }
  }

  return null;
}

/**
 * Reads a JSON transcript.
 *
 * Accepts a bare array or an object holding one under any of the names the
 * common tools use. A record missing its text is skipped and counted; a file
 * that is not JSON at all is reported as malformed rather than parsed as prose,
 * because the caller said it was JSON and silently falling back would hide that
 * the user picked the wrong file.
 */
function parseJsonTranscript(
  text: string,
  builder: SegmentBuilder,
  warnings: MeetingWarnings
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^﻿/u, "")) as unknown;
  } catch {
    warnings.add("file-malformed");
    return;
  }

  let records: readonly unknown[] = [];
  if (Array.isArray(parsed)) {
    records = parsed;
  } else if (typeof parsed === "object" && parsed !== null) {
    const root = parsed as Record<string, unknown>;
    for (const key of SEGMENT_KEYS) {
      if (Array.isArray(root[key])) {
        records = root[key] as readonly unknown[];
        break;
      }
    }
  }

  if (records.length === 0) {
    warnings.add("file-malformed");
    return;
  }

  let skipped = 0;

  for (const raw of records) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      skipped += 1;
      continue;
    }

    const record = raw as Record<string, unknown>;
    const body = readString(record, TEXT_KEYS);
    if (body === null) {
      skipped += 1;
      continue;
    }

    const startMs = readOffset(record, ["startMs", "start_ms", "offsetMs"], [
      "start",
      "startTime",
      "start_time",
      "startSeconds"
    ]);
    const endMs = readOffset(record, ["endMs", "end_ms"], ["end", "endTime", "end_time"]);

    if (!builder.push(readString(record, SPEAKER_KEYS), startMs, endMs, body)) break;
  }

  if (skipped > 0) warnings.add("records-skipped", skipped);
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Reads a transcript into turns.
 *
 * Never throws. Every failure is a warning code beside whatever was salvaged,
 * because a caller showing this to a user needs to say what happened, and a
 * partially readable file is more useful than an exception.
 */
export function parseTranscript(text: string, format: TranscriptFormat): ParsedTranscript {
  const warnings = new MeetingWarnings();
  const builder = new SegmentBuilder(warnings);

  switch (format) {
    case "subtitle":
      parseSubtitleTranscript(text, builder);
      // A subtitle file with no readable cue is the wrong file, or a broken one.
      // Falling back to reading it as prose would import the timing lines as
      // things people said.
      if (builder.count === 0) warnings.add("file-malformed");
      break;
    case "json":
      parseJsonTranscript(text, builder, warnings);
      break;
    case "plain":
      parsePlainTranscript(text, builder);
      break;
  }

  if (builder.count === 0 && !warnings.has("file-malformed")) {
    warnings.add("transcript-empty");
  }

  return { segments: builder.list(), warnings: warnings.list() };
}
