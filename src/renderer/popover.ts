/**
 * Where a popover goes, and why it cannot simply be `position: absolute`.
 *
 * The drawn controls - the select, the colour picker, the calendar, the clock -
 * all hang a panel off a trigger. The obvious implementation puts that panel in
 * the trigger's own subtree and positions it absolutely, and it is wrong here:
 * every one of those controls sits inside a scrolling container. The provider
 * dialog's body is `overflow-y: auto`, the settings panel scrolls, the meetings
 * list scrolls. An absolutely-positioned child of a scroll container is clipped
 * by it, so the panel arrives cropped - which is exactly the thing a native
 * popup never did, because the platform drew it outside the window entirely.
 *
 * So the panel is portalled to the document and positioned in viewport
 * coordinates. That buys back the escape, and costs the placement arithmetic
 * below: nothing keeps a fixed element attached to its trigger, so the position
 * has to be computed, flipped when there is no room, and clamped so a panel
 * near an edge stays on screen.
 */

/** The part of a `DOMRect` this module needs. */
export interface Anchor {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface PopoverPlacement {
  readonly top: number;
  readonly left: number;
  /** True when the panel was flipped above the trigger for want of room below. */
  readonly above: boolean;
  /**
   * How tall the panel may be here. Handed to `max-height` so a panel with more
   * content than the viewport can hold scrolls internally rather than running
   * off the bottom of the screen.
   */
  readonly maxHeight: number;
}

/** The gap between a trigger and its panel, matching `--s-1`. */
const GAP = 4;

/** How close to the window edge a panel may sit. */
const MARGIN = 8;

/**
 * Place a panel against its trigger.
 *
 * Below by default, flipped above only when below genuinely does not fit and
 * above fits better - a panel that flips on a near-miss appears to jump around
 * as content changes by a row.
 *
 * `align` picks which edge the panel is hung from: `start` for lists that should
 * line up with the field, `end` for a control sitting at the end of a row, where
 * hanging from the left would push the panel off the panel's own edge.
 */
export function popoverPlacement({
  anchor,
  width,
  height,
  viewport,
  align = "start"
}: {
  readonly anchor: Anchor;
  readonly width: number;
  readonly height: number;
  readonly viewport: Viewport;
  readonly align?: "start" | "end" | "stretch";
}): PopoverPlacement {
  const below = viewport.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;

  const flip = height > below && above > below;
  const maxHeight = Math.max(0, flip ? above : below);

  const top = flip ? Math.max(MARGIN, anchor.top - GAP - Math.min(height, above)) : anchor.bottom + GAP;

  let left: number;
  if (align === "end") left = anchor.right - width;
  else if (align === "stretch") left = anchor.left;
  else left = anchor.left;

  // Clamp last, so a panel wider than its trigger near either edge slides back
  // on screen rather than being cut off by the window.
  const maxLeft = Math.max(MARGIN, viewport.width - width - MARGIN);
  left = Math.min(Math.max(MARGIN, left), maxLeft);

  return { top, left, above: flip, maxHeight };
}
