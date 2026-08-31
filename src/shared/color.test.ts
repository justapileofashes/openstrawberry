import { describe, expect, it } from "vitest";

import {
  fromHsv,
  normalizeHex,
  parseHex,
  SPECULAR_TONES,
  toHex,
  toHsv
} from "./color.js";

describe("parseHex", () => {
  it("reads six-digit hex with and without the hash", () => {
    expect(parseHex("#dbe6fa")).toEqual({ r: 219, g: 230, b: 250 });
    expect(parseHex("dbe6fa")).toEqual({ r: 219, g: 230, b: 250 });
  });

  it("expands three-digit hex by doubling each digit", () => {
    expect(parseHex("#abc")).toEqual({ r: 170, g: 187, b: 204 });
  });

  it("is case insensitive and ignores surrounding space", () => {
    expect(parseHex("  #DBE6FA  ")).toEqual({ r: 219, g: 230, b: 250 });
  });

  it("answers null rather than guessing at a colour", () => {
    for (const bad of ["", "#", "#gg0000", "#12345", "rgb(1,2,3)", "wheat"]) {
      expect(parseHex(bad)).toBeNull();
    }
  });

  it("refuses eight-digit hex instead of dropping the alpha", () => {
    // shineColor feeds a gradient that applies its own alpha. A value carrying
    // a second opinion about opacity would be silently ignored downstream.
    expect(parseHex("#dbe6fa80")).toBeNull();
  });
});

describe("toHex", () => {
  it("pads single-digit components", () => {
    expect(toHex({ r: 0, g: 8, b: 10 })).toBe("#00080a");
  });

  it("clamps out-of-range components rather than wrapping them", () => {
    expect(toHex({ r: 300, g: -20, b: 128 })).toBe("#ff0080");
  });
});

describe("hsv round trip", () => {
  it("returns the colour it started with", () => {
    for (const hex of ["#dbe6fa", "#e8e3d5", "#a08278", "#ff0000", "#00ff00", "#0000ff"]) {
      const rgb = parseHex(hex);
      expect(rgb).not.toBeNull();
      expect(toHex(fromHsv(toHsv(rgb!)))).toBe(hex);
    }
  });

  it("keeps the slider's hue when the colour has none of its own", () => {
    // Black, white and grey all convert to the same pixel whatever the hue, so
    // without this the slider would snap back to red every time someone dragged
    // to the bottom of the field and stranded them there.
    expect(toHsv({ r: 0, g: 0, b: 0 }, 217).h).toBe(217);
    expect(toHsv({ r: 255, g: 255, b: 255 }, 217).h).toBe(217);
    expect(toHsv({ r: 128, g: 128, b: 128 }, 217).h).toBe(217);
  });

  it("reads a real hue when the colour has one, ignoring the fallback", () => {
    expect(Math.round(toHsv({ r: 255, g: 0, b: 0 }, 217).h)).toBe(0);
    expect(Math.round(toHsv({ r: 0, g: 255, b: 0 }, 217).h)).toBe(120);
    expect(Math.round(toHsv({ r: 0, g: 0, b: 255 }, 217).h)).toBe(240);
  });

  it("reports saturation and value on the unit interval", () => {
    const hsv = toHsv({ r: 219, g: 230, b: 250 });
    expect(hsv.s).toBeGreaterThan(0);
    expect(hsv.s).toBeLessThanOrEqual(1);
    expect(hsv.v).toBeCloseTo(250 / 255, 5);
  });
});

describe("fromHsv", () => {
  it("normalises a hue that has wrapped past either end", () => {
    expect(fromHsv({ h: 360, s: 1, v: 1 })).toEqual(fromHsv({ h: 0, s: 1, v: 1 }));
    expect(fromHsv({ h: -60, s: 1, v: 1 })).toEqual(fromHsv({ h: 300, s: 1, v: 1 }));
  });

  it("clamps saturation and value rather than producing out-of-gamut bytes", () => {
    expect(toHex(fromHsv({ h: 217, s: 4, v: 4 }))).toBe(toHex(fromHsv({ h: 217, s: 1, v: 1 })));
    expect(toHex(fromHsv({ h: 217, s: -1, v: -1 }))).toBe("#000000");
  });

  it("produces grey along the zero-saturation axis", () => {
    expect(fromHsv({ h: 217, s: 0, v: 1 })).toEqual({ r: 255, g: 255, b: 255 });
    expect(fromHsv({ h: 217, s: 0, v: 0 })).toEqual({ r: 0, g: 0, b: 0 });
  });
});

describe("normalizeHex", () => {
  it("canonicalises to lowercase six-digit form", () => {
    expect(normalizeHex("#ABC")).toBe("#aabbcc");
    expect(normalizeHex("DBE6FA")).toBe("#dbe6fa");
  });

  it("answers null while a value is still being typed", () => {
    expect(normalizeHex("#db")).toBeNull();
    expect(normalizeHex("")).toBeNull();
  });
});

describe("SPECULAR_TONES", () => {
  it("are all parseable, so no preset can render as an empty swatch", () => {
    for (const tone of SPECULAR_TONES) {
      expect(normalizeHex(tone.hex)).toBe(tone.hex);
    }
  });

  it("opens with the shine default", () => {
    expect(SPECULAR_TONES[0]?.hex).toBe("#dbe6fa");
  });
});
