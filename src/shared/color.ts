/**
 * Colour conversion for the picker that replaced `input[type="color"]`.
 *
 * The platform dialog took a hex string and gave one back, and everything in
 * between was Windows' problem. Owning the popover means owning the round trip,
 * so this module is the whole of it: parsing what is stored, converting to the
 * two-dimensional field plus hue slider a person actually manipulates, and
 * converting back.
 *
 * Two properties matter more than the arithmetic:
 *
 *   1. **Parsing never throws and never guesses.** A stored value can be
 *      anything - a shortened `#abc`, a value hand-edited to nonsense, an empty
 *      string from a cleared field. `parseHex` answers `null` rather than
 *      inventing a colour, and every caller decides what to do with that. A
 *      picker that silently resolves garbage to black loses the person's actual
 *      setting the moment they mistype.
 *
 *   2. **Hue survives a round trip through grey.** Black and white have no hue
 *      to recover - every hue converts to the same pixel - so a naive
 *      `hex -> hsv -> hex` cycle through the field's bottom edge would reset the
 *      slider to red and strand the person there. `toHsv` therefore takes the
 *      hue currently on the slider and keeps it when the colour cannot supply
 *      one of its own.
 */

/** A colour as the picker manipulates it: hue in degrees, the rest 0..1. */
export interface Hsv {
  /** 0..360. Meaningful even when saturation or value is zero. */
  readonly h: number;
  /** 0..1. */
  readonly s: number;
  /** 0..1. */
  readonly v: number;
}

/** Red, green, blue, each 0..255. */
export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const HEX_PATTERN = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

function clamp(value: number, low: number, high: number): number {
  if (Number.isNaN(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/**
 * Parse `#rgb` or `#rrggbb`, with or without the hash, in either case.
 *
 * Returns `null` for everything else, including the empty string. Note that
 * eight-digit hex is refused rather than truncated: `shineColor` feeds a
 * gradient that applies its own alpha, so a value carrying a second opinion
 * about opacity is a value someone will be surprised by.
 */
export function parseHex(input: string): Rgb | null {
  const match = HEX_PATTERN.exec(input.trim());
  if (match === null) return null;

  const digits = match[1] ?? "";
  const full =
    digits.length === 3
      ? // eslint-disable-next-line prefer-template
        digits[0]! + digits[0]! + digits[1]! + digits[1]! + digits[2]! + digits[2]!
      : digits;

  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16)
  };
}

/** Format as `#rrggbb`, lowercase. Components are clamped and rounded. */
export function toHex({ r, g, b }: Rgb): string {
  const part = (value: number): string =>
    Math.round(clamp(value, 0, 255))
      .toString(16)
      .padStart(2, "0");

  return `#${part(r)}${part(g)}${part(b)}`;
}

/**
 * Convert to the field's coordinates.
 *
 * `fallbackHue` is what the slider currently shows. It is used when the colour
 * is a shade of grey, which has no hue of its own - see the note at the top of
 * this file about why that matters.
 */
export function toHsv(rgb: Rgb, fallbackHue = 0): Hsv {
  const r = clamp(rgb.r, 0, 255) / 255;
  const g = clamp(rgb.g, 0, 255) / 255;
  const b = clamp(rgb.b, 0, 255) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const span = max - min;

  let h = fallbackHue;
  if (span > 0) {
    if (max === r) h = 60 * (((g - b) / span) % 6);
    else if (max === g) h = 60 * ((b - r) / span + 2);
    else h = 60 * ((r - g) / span + 4);
  }

  return {
    h: ((h % 360) + 360) % 360,
    s: max === 0 ? 0 : span / max,
    v: max
  };
}

/** Convert back from the field's coordinates. */
export function fromHsv({ h, s, v }: Hsv): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);

  const chroma = val * sat;
  const second = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const base = val - chroma;

  let r = 0;
  let g = 0;
  let b = 0;

  if (hue < 60) [r, g, b] = [chroma, second, 0];
  else if (hue < 120) [r, g, b] = [second, chroma, 0];
  else if (hue < 180) [r, g, b] = [0, chroma, second];
  else if (hue < 240) [r, g, b] = [0, second, chroma];
  else if (hue < 300) [r, g, b] = [second, 0, chroma];
  else [r, g, b] = [chroma, 0, second];

  return {
    r: Math.round((r + base) * 255),
    g: Math.round((g + base) * 255),
    b: Math.round((b + base) * 255)
  };
}

/**
 * Normalise anything into a hex string, or answer `null`.
 *
 * The picker's text field calls this on every keystroke, so a half-typed value
 * has to read as "not yet a colour" rather than as an error.
 */
export function normalizeHex(input: string): string | null {
  const rgb = parseHex(input);
  return rgb === null ? null : toHex(rgb);
}

/**
 * The tones the design system already has.
 *
 * Not a palette invented for the picker: the default specular blue followed by
 * `--accent`, `--accent-warm`, `--good` and `--bad`, which is every colour the
 * stylesheet names. Anything else is reachable through the field above them.
 */
export const SPECULAR_TONES: readonly { readonly hex: string; readonly label: string }[] = [
  { hex: "#dbe6fa", label: "Specular" },
  { hex: "#e8e3d5", label: "Accent" },
  { hex: "#d6cdb6", label: "Warm" },
  { hex: "#c8c2b3", label: "Good" },
  { hex: "#a08278", label: "Bad" }
];
