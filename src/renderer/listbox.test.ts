import { describe, expect, it } from "vitest";

import { isTypeaheadKey, nextOptionIndex, typeaheadIndex } from "./listbox.js";

const LABELS = ["Every day", "Every weekday", "Mondays", "Every 6 hours"] as const;

describe("nextOptionIndex", () => {
  it("moves one step and wraps at both ends", () => {
    expect(nextOptionIndex(0, 4, "ArrowDown")).toBe(1);
    expect(nextOptionIndex(3, 4, "ArrowDown")).toBe(0);
    expect(nextOptionIndex(1, 4, "ArrowUp")).toBe(0);
    expect(nextOptionIndex(0, 4, "ArrowUp")).toBe(3);
  });

  it("enters an unhighlighted list from the end nearest the key", () => {
    expect(nextOptionIndex(-1, 4, "ArrowDown")).toBe(0);
    expect(nextOptionIndex(-1, 4, "ArrowUp")).toBe(3);
  });

  it("jumps to either end", () => {
    expect(nextOptionIndex(2, 4, "Home")).toBe(0);
    expect(nextOptionIndex(2, 4, "End")).toBe(3);
  });

  it("answers null for keys that are not navigation", () => {
    for (const key of ["Enter", "Escape", "Tab", "a", " "]) {
      expect(nextOptionIndex(0, 4, key)).toBeNull();
    }
  });

  it("answers null for an empty list rather than returning -1 or 0", () => {
    // A component that trusted a number here would highlight an option that is
    // not on screen.
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
      expect(nextOptionIndex(-1, 0, key)).toBeNull();
    }
  });
});

describe("typeaheadIndex", () => {
  it("finds the first option with the prefix", () => {
    expect(typeaheadIndex(LABELS, "m", -1)).toBe(2);
  });

  it("is case insensitive", () => {
    expect(typeaheadIndex(LABELS, "MON", -1)).toBe(2);
  });

  it("walks through options sharing a first letter when it is repeated", () => {
    const first = typeaheadIndex(LABELS, "e", -1);
    expect(first).toBe(0);
    const second = typeaheadIndex(LABELS, "e", first!);
    expect(second).toBe(1);
    const third = typeaheadIndex(LABELS, "e", second!);
    expect(third).toBe(3);
    // and back round
    expect(typeaheadIndex(LABELS, "e", third!)).toBe(0);
  });

  it("re-matches in place for a longer prefix instead of skipping ahead", () => {
    // Typing "e" lands on "Every day"; typing the "v" after it must not jump to
    // "Every weekday" just because the search started one later.
    expect(typeaheadIndex(LABELS, "ev", 0)).toBe(0);
  });

  it("answers null when nothing matches, and for an empty prefix", () => {
    expect(typeaheadIndex(LABELS, "z", -1)).toBeNull();
    expect(typeaheadIndex(LABELS, "", -1)).toBeNull();
    expect(typeaheadIndex(LABELS, "   ", -1)).toBeNull();
  });

  it("answers null for an empty list", () => {
    expect(typeaheadIndex([], "a", -1)).toBeNull();
  });

  it("handles a from-index outside the list without throwing", () => {
    expect(typeaheadIndex(LABELS, "m", 99)).toBe(2);
    expect(typeaheadIndex(LABELS, "m", -99)).toBe(2);
  });
});

describe("isTypeaheadKey", () => {
  const key = (over: Partial<Parameters<typeof isTypeaheadKey>[0]>) => ({
    key: "a",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...over
  });

  it("accepts a single printable character", () => {
    expect(isTypeaheadKey(key({}))).toBe(true);
    expect(isTypeaheadKey(key({ key: "7" }))).toBe(true);
  });

  it("rejects named keys", () => {
    for (const name of ["Enter", "ArrowDown", "Escape", "Tab", "Backspace"]) {
      expect(isTypeaheadKey(key({ key: name }))).toBe(false);
    }
  });

  it("rejects space, which toggles the control instead", () => {
    expect(isTypeaheadKey(key({ key: " " }))).toBe(false);
  });

  it("rejects a character with a modifier held", () => {
    expect(isTypeaheadKey(key({ ctrlKey: true }))).toBe(false);
    expect(isTypeaheadKey(key({ metaKey: true }))).toBe(false);
    expect(isTypeaheadKey(key({ altKey: true }))).toBe(false);
  });

  it("treats an astral character as one keystroke", () => {
    // "😀".length is 2, so a naive length check would refuse it.
    expect(isTypeaheadKey(key({ key: "😀" }))).toBe(true);
  });
});
