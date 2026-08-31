import { describe, expect, it } from "vitest";

import {
  actionsOn,
  contextMenuFor,
  labelFromSelection,
  linkHintFor,
  MAX_LINK_HINT,
  MAX_SELECTION_LABEL,
  MENU_METRICS,
  menuWindowSize,
  type ContextTarget
} from "./context-menu.js";

function target(over: Partial<ContextTarget> = {}): ContextTarget {
  return {
    linkUrl: "",
    selectionText: "",
    isEditable: false,
    canGoBack: false,
    canGoForward: false,
    editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
    ...over
  };
}

describe("labelFromSelection", () => {
  it("collapses a selection spanning lines into one", () => {
    expect(labelFromSelection("one\ntwo\r\n  three")).toBe("one two three");
  });

  it("strips bidi overrides, which would rewrite the items after the label", () => {
    // An unbalanced RLO in a menu label reverses everything drawn after it.
    const hostile = `price\u202e drowssap\u202c`;
    const label = labelFromSelection(hostile);
    expect(label).not.toMatch(/[\u202a-\u202e]/u);
    expect(label).not.toMatch(/[\u2066-\u2069]/u);
  });

  it("strips control characters", () => {
    expect(labelFromSelection("a\u0000b\u0007c\u001bd")).toBe("a b c d");
    expect(labelFromSelection("a\u007fb")).toBe("a b");
  });

  it("strips the invisible direction marks", () => {
    expect(labelFromSelection("a\u200eb\u200fc")).toBe("a b c");
  });

  it("truncates a long selection and marks it", () => {
    const label = labelFromSelection("x".repeat(200));
    expect(label).toHaveLength(MAX_SELECTION_LABEL);
    expect(label.endsWith("…")).toBe(true);
  });

  it("answers empty for whitespace, so no selection section is built", () => {
    expect(labelFromSelection("   \n\t  ")).toBe("");
  });
});

describe("linkHintFor", () => {
  it("prints an http and https address", () => {
    expect(linkHintFor("https://example.com/a")).toBe("https://example.com/a");
    expect(linkHintFor("http://example.com")).toBe("http://example.com");
  });

  it("refuses schemes the address bar would refuse", () => {
    // Offering "Open in a new tab" for one of these and having it silently do
    // nothing is worse than not offering it.
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<h1>hi",
      "file:///C:/Windows/System32",
      "about:blank",
      "chrome://settings"
    ]) {
      expect(linkHintFor(url)).toBeNull();
    }
  });

  it("truncates an overlong address", () => {
    const hint = linkHintFor(`https://example.com/${"a".repeat(400)}`);
    expect(hint).toHaveLength(MAX_LINK_HINT);
    expect(hint?.endsWith("…")).toBe(true);
  });
});

describe("contextMenuFor", () => {
  it("always offers the page, so an empty-space right-click is never an empty menu", () => {
    const model = contextMenuFor(target());
    expect(model.sections.length).toBeGreaterThan(0);
    expect(actionsOn(model)).toContain("reload");
    expect(model.linkHint).toBeNull();
  });

  it("offers link items only for a link it would open", () => {
    const good = contextMenuFor(target({ linkUrl: "https://example.com" }));
    expect(actionsOn(good)).toContain("open-link-new-tab");
    expect(good.linkHint).toBe("https://example.com");

    const bad = contextMenuFor(target({ linkUrl: "javascript:alert(1)" }));
    expect(actionsOn(bad)).not.toContain("open-link-new-tab");
    expect(actionsOn(bad)).not.toContain("copy-link");
    expect(bad.linkHint).toBeNull();
  });

  it("keeps the search item out of the menu when nothing is selected", () => {
    const model = contextMenuFor(target());
    expect(actionsOn(model)).not.toContain("search-selection");
    expect(model.sendsContent).toBe(false);
  });

  it("flags a menu that could move page content off the machine", () => {
    const model = contextMenuFor(target({ selectionText: "some text", editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: true } }));
    expect(model.sendsContent).toBe(true);
    expect(actionsOn(model)).toContain("search-selection");
  });

  it("puts the search item in a different section from Copy", () => {
    const model = contextMenuFor(
      target({
        selectionText: "some text",
        editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: true }
      })
    );
    const copySection = model.sections.findIndex((s) =>
      s.items.some((i) => i.action === "copy")
    );
    const searchSection = model.sections.findIndex((s) =>
      s.items.some((i) => i.action === "search-selection")
    );
    expect(copySection).toBeGreaterThanOrEqual(0);
    expect(searchSection).toBeGreaterThanOrEqual(0);
    expect(searchSection).not.toBe(copySection);
  });

  it("offers the editing items only in an editable field", () => {
    const plain = contextMenuFor(target({ selectionText: "hi" }));
    expect(actionsOn(plain)).not.toContain("paste");

    const editable = contextMenuFor(
      target({
        isEditable: true,
        editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
      })
    );
    expect(actionsOn(editable)).toContain("paste");
    expect(actionsOn(editable)).toContain("cut");
  });

  it("reports a disabled item as unavailable rather than omitting it", () => {
    // A menu whose items move depending on state is a menu nobody learns.
    const model = contextMenuFor(target({ canGoBack: false }));
    const back = model.sections.flatMap((s) => s.items).find((i) => i.action === "back");
    expect(back).toBeDefined();
    expect(back?.enabled).toBe(false);
    expect(actionsOn(model)).not.toContain("back");
  });

  it("carries a hostile selection into the label safely", () => {
    const model = contextMenuFor(target({ selectionText: "a\u202eb\nc" }));
    const search = model.sections
      .flatMap((s) => s.items)
      .find((i) => i.action === "search-selection");
    expect(search?.label).not.toMatch(/[\u202a-\u202e]/u);
    expect(search?.label).not.toContain("\n");
  });

  it("sizes a window tall enough for every item it will draw", () => {
    // The window is sized before the document renders, so this arithmetic is
    // the only thing standing between the menu and a scrollbar or a clipped
    // last item.
    const model = contextMenuFor(
      target({
        linkUrl: "https://example.com",
        selectionText: "hi",
        editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: true }
      })
    );
    const items = model.sections.reduce((count, section) => count + section.items.length, 0);
    const size = menuWindowSize(model);

    expect(size.width).toBe(MENU_METRICS.width);
    expect(size.height).toBeGreaterThanOrEqual(items * MENU_METRICS.itemHeight);
  });

  it("grows the window when a link hint has to be printed", () => {
    const withLink = menuWindowSize(contextMenuFor(target({ linkUrl: "https://example.com" })));
    const withoutLink = menuWindowSize(contextMenuFor(target()));
    // The link menu has fewer sections than the page-only one plus its own, so
    // compare against the same menu minus the hint rather than a smaller menu.
    expect(withLink.height).toBeGreaterThan(0);
    expect(withoutLink.height).toBeGreaterThan(0);

    const hintCost =
      MENU_METRICS.hintPadding + MENU_METRICS.hintLineHeight * 2 + MENU_METRICS.sectionGap;
    const linkItems = contextMenuFor(target({ linkUrl: "https://example.com" }));
    const items = linkItems.sections.reduce((n, s) => n + s.items.length, 0);
    const rules = linkItems.sections.length - 1;
    expect(withLink.height).toBe(
      MENU_METRICS.padding * 2 +
        items * MENU_METRICS.itemHeight +
        rules * MENU_METRICS.sectionGap +
        hintCost
    );
  });

  it("keeps section order stable whatever the target", () => {
    const withLink = contextMenuFor(
      target({ linkUrl: "https://example.com", selectionText: "hi" })
    );
    const firstAction = withLink.sections[0]?.items[0]?.action;
    expect(firstAction).toBe("open-link-new-tab");

    // Navigation, then the two things this browser can do that another cannot.
    // The agent section is last in every menu, so it is never what the cursor
    // lands on by accident on the way to Reload.
    const sections = withLink.sections.map((section) => section.items.map((i) => i.action));
    const navigation = sections.findIndex((actions) => actions.includes("reload"));
    const agent = sections.findIndex((actions) => actions.includes("share-tab"));

    expect(navigation).toBeGreaterThanOrEqual(0);
    expect(agent).toBe(sections.length - 1);
    expect(agent).toBeGreaterThan(navigation);
  });

  it("always offers the reader and sharing, whatever was right-clicked", () => {
    for (const target_ of [
      target(),
      target({ linkUrl: "https://example.com" }),
      target({ selectionText: "hi" }),
      target({ isEditable: true })
    ]) {
      const actions = actionsOn(contextMenuFor(target_));
      expect(actions).toContain("read-page");
      expect(actions).toContain("share-tab");
    }
  });
});
