import { describe, expect, it } from "vitest";

import { popoverPlacement, type Anchor } from "./popover.js";

const VIEWPORT = { width: 1200, height: 800 };

function anchorAt(top: number, left: number, width = 200, height = 26): Anchor {
  return { top, left, right: left + width, bottom: top + height, width };
}

describe("popoverPlacement", () => {
  it("sits below the trigger when there is room", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, 40),
      width: 200,
      height: 180,
      viewport: VIEWPORT
    });
    expect(placed.above).toBe(false);
    expect(placed.top).toBe(130); // 100 + 26 + 4
    expect(placed.left).toBe(40);
  });

  it("flips above when below cannot hold it and above can", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(700, 40),
      width: 200,
      height: 180,
      viewport: VIEWPORT
    });
    expect(placed.above).toBe(true);
    // 700 - 4 - 180
    expect(placed.top).toBe(516);
  });

  it("stays below on a near miss rather than jumping for a few pixels", () => {
    // Below has 766 - 700 = 66px; above has 692. The panel is 60px, which fits
    // below, so it must not flip just because above is roomier.
    const placed = popoverPlacement({
      anchor: anchorAt(700, 40),
      width: 200,
      height: 60,
      viewport: VIEWPORT
    });
    expect(placed.above).toBe(false);
  });

  it("stays below when neither side fits but below is larger", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(300, 40),
      width: 200,
      height: 900,
      viewport: VIEWPORT
    });
    expect(placed.above).toBe(false);
    expect(placed.maxHeight).toBeGreaterThan(0);
  });

  it("reports a max height so an over-tall panel scrolls instead of overflowing", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, 40),
      width: 200,
      height: 4000,
      viewport: VIEWPORT
    });
    // 800 - 126 - 4 - 8
    expect(placed.maxHeight).toBe(662);
  });

  it("never reports a negative max height", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(799, 40),
      width: 200,
      height: 100,
      viewport: VIEWPORT
    });
    expect(placed.maxHeight).toBeGreaterThanOrEqual(0);
  });

  it("hangs from the trigger's right edge when asked", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, 900, 120),
      width: 260,
      height: 180,
      viewport: VIEWPORT,
      align: "end"
    });
    // right edge 1020, minus the panel's 260
    expect(placed.left).toBe(760);
  });

  it("clamps a panel that would run off the right edge", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, 1150, 40),
      width: 260,
      height: 180,
      viewport: VIEWPORT
    });
    expect(placed.left).toBe(1200 - 260 - 8);
  });

  it("clamps a panel that would run off the left edge", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, -40),
      width: 260,
      height: 180,
      viewport: VIEWPORT
    });
    expect(placed.left).toBe(8);
  });

  it("keeps a flipped panel below the top margin", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(30, 40),
      width: 200,
      height: 600,
      viewport: { width: 1200, height: 200 }
    });
    expect(placed.top).toBeGreaterThanOrEqual(8);
  });

  it("survives a viewport narrower than the panel without going negative", () => {
    const placed = popoverPlacement({
      anchor: anchorAt(100, 10),
      width: 400,
      height: 180,
      viewport: { width: 200, height: 800 }
    });
    expect(placed.left).toBeGreaterThanOrEqual(8);
  });
});
