/**
 * What the right-click menu offers, and what it refuses.
 *
 * Until now nothing in `src/main` listened for `context-menu` at all, so every
 * right-click - on a browsed page, on the chrome, on a link - opened Chromium's
 * stock grey menu. It is the one surface a person meets daily that nobody here
 * had designed, and it offered things this application cannot do: "View page
 * source" and "Inspect" are not reachable in a packaged build.
 *
 * This module decides the menu's contents. It is separate from the window that
 * draws it because the interesting part is not the drawing - it is the rules
 * about what may appear, and those want testing without a browser:
 *
 *   1. **No item is built from a URL the app would refuse to open.**
 *      `javascript:` and `data:` links exist on real pages; offering "Open in a
 *      new tab" for one and having it silently fail is worse than not offering
 *      it. Everything link-shaped is vetted with the same `isAllowedUrl` the
 *      address bar uses.
 *
 *   2. **Page text is data, not label.** A selection becomes a menu label, and
 *      a page chooses its own text. It is stripped of control characters and
 *      bidi overrides, collapsed to one line and truncated - an unbalanced
 *      right-to-left override in a label rewrites the items after it.
 *
 *   3. **The item that moves page content off the machine is kept apart.**
 *      Everything else here is local: navigation and the clipboard. Searching a
 *      selection hands it to whichever provider is configured, so it sits in its
 *      own section rather than beside Copy, where it could be hit on the way
 *      past.
 *
 * Sharing a tab and opening the reader need the chrome renderer to act as well
 * as the trusted process, which is what `CHROME_COMMAND_EVENT` is for: main
 * activates the tab and names a command the chrome already has.
 *
 * One item from the design is still missing, and deliberately. Taking rows off
 * a page needs a reviewed schema - the columns a person agreed to collect - and
 * there is no ad-hoc path to one. Offering it here would either invent a
 * dataset shape nobody reviewed, which is the thing `extraction.ts` exists to
 * prevent, or open the workflows panel and leave the page behind, which is not
 * what the item says. It belongs here once a workflow can be composed from a
 * page rather than only from the panel.
 */

import { isAllowedUrl } from "./navigation.js";

/** Every action the menu can ask the trusted process to perform. */
export type ContextAction =
  | "back"
  | "forward"
  | "reload"
  | "open-link-new-tab"
  | "copy-link"
  | "copy"
  | "cut"
  | "paste"
  | "select-all"
  | "search-selection"
  | "share-tab"
  | "read-page";

export interface ContextMenuItem {
  readonly action: ContextAction;
  readonly label: string;
  readonly enabled: boolean;
  /** Shown right-aligned and quiet. A reminder, not a binding this menu owns. */
  readonly accelerator?: string;
}

/** A run of items with a rule drawn above it. */
export interface ContextMenuSection {
  readonly items: readonly ContextMenuItem[];
}

export interface ContextMenuModel {
  readonly sections: readonly ContextMenuSection[];
  /**
   * The link's address, spelled out under the items rather than left to a
   * status bar that appears and vanishes. Null when the menu is not over a link
   * this application would open.
   */
  readonly linkHint: string | null;
  /** True when an item on this menu would send page content off the machine. */
  readonly sendsContent: boolean;
}

/** The subset of Electron's context-menu parameters this decision needs. */
export interface ContextTarget {
  readonly linkUrl: string;
  readonly selectionText: string;
  readonly isEditable: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly editFlags: {
    readonly canCut: boolean;
    readonly canCopy: boolean;
    readonly canPaste: boolean;
    readonly canSelectAll: boolean;
  };
}

/** How much of a selection a menu label may carry. */
export const MAX_SELECTION_LABEL = 32;

/** How much of a link this menu will print. */
export const MAX_LINK_HINT = 120;

/*
 * C0 and C1 controls, DEL, the LTR and RTL marks, the bidi embedding and
 * override run, and the isolate run.
 */
const UNSAFE_LABEL_CHARS = new RegExp(
  "[\\u0000-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]",
  "gu"
);

/**
 * Make a page's own text safe to use as a label.
 *
 * The overrides go first, because a label is rendered beside other labels and
 * an unbalanced one rewrites everything after it. Then whitespace collapses, so
 * a selection spanning paragraphs becomes one line rather than a menu item as
 * tall as the page.
 */
export function labelFromSelection(text: string): string {
  const flattened = text.replace(UNSAFE_LABEL_CHARS, " ").replace(/\s+/gu, " ").trim();

  if (flattened.length <= MAX_SELECTION_LABEL) return flattened;
  return `${flattened.slice(0, MAX_SELECTION_LABEL - 1)}…`;
}

/**
 * The address printed under a link's items, or null if it may not be offered.
 *
 * Deliberately stricter than `isAllowedUrl`, which admits `about:blank` because
 * that is the neutral page a tab starts on. As a *link* it is meaningless -
 * "Bookmark this link" would store a blank page - so this asks for a real web
 * address as well as an allowed one.
 */
export function linkHintFor(url: string): string | null {
  if (!isAllowedUrl(url)) return null;

  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return null;
  }
  if (scheme !== "http:" && scheme !== "https:") return null;

  if (url.length <= MAX_LINK_HINT) return url;
  return `${url.slice(0, MAX_LINK_HINT - 1)}…`;
}

/**
 * Build the menu for one right-click.
 *
 * Sections come out in a fixed order - link, edit or selection, search, page -
 * so an action never moves between menus. Where an item sits is muscle memory,
 * and a menu that reorders itself around the cursor spends it.
 */
export function contextMenuFor(target: ContextTarget): ContextMenuModel {
  const sections: ContextMenuSection[] = [];

  const linkHint = target.linkUrl === "" ? null : linkHintFor(target.linkUrl);
  const selection = labelFromSelection(target.selectionText);
  const hasSelection = selection.length > 0;

  // A link the app would refuse to navigate to contributes nothing, rather than
  // contributing three items that fail when clicked.
  if (linkHint !== null) {
    sections.push({
      items: [
        { action: "open-link-new-tab", label: "Open in a new tab", enabled: true },
        { action: "copy-link", label: "Copy link", enabled: true }
      ]
    });
  }

  if (target.isEditable) {
    sections.push({
      items: [
        { action: "cut", label: "Cut", enabled: target.editFlags.canCut, accelerator: "Ctrl X" },
        { action: "copy", label: "Copy", enabled: target.editFlags.canCopy, accelerator: "Ctrl C" },
        {
          action: "paste",
          label: "Paste",
          enabled: target.editFlags.canPaste,
          accelerator: "Ctrl V"
        },
        {
          action: "select-all",
          label: "Select all",
          enabled: target.editFlags.canSelectAll,
          accelerator: "Ctrl A"
        }
      ]
    });
  } else if (hasSelection) {
    sections.push({
      items: [
        { action: "copy", label: "Copy", enabled: target.editFlags.canCopy, accelerator: "Ctrl C" }
      ]
    });
  }

  /*
   * The one section that can move page content off this machine - a search
   * hands the selection to the configured provider - kept apart from Copy so it
   * cannot be hit on the way past.
   */
  if (hasSelection) {
    sections.push({
      items: [
        {
          action: "search-selection",
          label: `Search for “${selection}”`,
          enabled: true
        }
      ]
    });
  }

  /*
   * The page itself, always present: a right-click on empty space is the common
   * case and must never produce an empty menu.
   */
  sections.push({
    items: [
      { action: "back", label: "Back", enabled: target.canGoBack, accelerator: "Alt ←" },
      {
        action: "forward",
        label: "Forward",
        enabled: target.canGoForward,
        accelerator: "Alt →"
      },
      { action: "reload", label: "Reload", enabled: true, accelerator: "Ctrl R" }
    ]
  });

  /*
   * The two things this browser can do that another cannot, and the reason a
   * right-click here is worth designing rather than inheriting.
   *
   * Neither sends anything on its own. "Share this tab" opens the agent panel
   * with this tab as the one it would read - the run still has to be typed and
   * sent - and the reader is entirely local.
   */
  sections.push({
    items: [
      { action: "share-tab", label: "Share this tab with an agent", enabled: true },
      { action: "read-page", label: "Read this page", enabled: true, accelerator: "Ctrl E" }
    ]
  });

  return { sections, linkHint, sendsContent: hasSelection };
}

/**
 * The menu for a right-click on the application's own chrome.
 *
 * Deliberately not the page menu. Back, Forward and Reload belong to a page,
 * and offering them over the tab rail or the composer would be the chrome
 * claiming to be a document. What the chrome does have is text: an address bar,
 * a composer, a name field. So this offers the clipboard and nothing else.
 *
 * Returns null when there is nothing to act on, and the caller then shows no
 * menu at all - which is what a native application does when you right-click
 * its furniture, and is better than a menu of four disabled items.
 */
export function chromeContextMenuFor(target: ContextTarget): ContextMenuModel | null {
  const selection = labelFromSelection(target.selectionText);

  if (target.isEditable) {
    return {
      sections: [
        {
          items: [
            { action: "cut", label: "Cut", enabled: target.editFlags.canCut, accelerator: "Ctrl X" },
            {
              action: "copy",
              label: "Copy",
              enabled: target.editFlags.canCopy,
              accelerator: "Ctrl C"
            },
            {
              action: "paste",
              label: "Paste",
              enabled: target.editFlags.canPaste,
              accelerator: "Ctrl V"
            },
            {
              action: "select-all",
              label: "Select all",
              enabled: target.editFlags.canSelectAll,
              accelerator: "Ctrl A"
            }
          ]
        }
      ],
      linkHint: null,
      sendsContent: false
    };
  }

  if (selection.length > 0) {
    return {
      sections: [
        {
          items: [
            { action: "copy", label: "Copy", enabled: target.editFlags.canCopy, accelerator: "Ctrl C" }
          ]
        }
      ],
      linkHint: null,
      sendsContent: false
    };
  }

  return null;
}

/** Every action on a model, flattened - the set the trusted process will honour. */
export function actionsOn(model: ContextMenuModel): readonly ContextAction[] {
  return model.sections.flatMap((section) =>
    section.items.filter((item) => item.enabled).map((item) => item.action)
  );
}

/*
 * The menu's own metrics, which have to live here rather than only in CSS.
 *
 * The window is sized by the trusted process before the document has rendered -
 * a window that resized itself after paint would appear at one size and jump to
 * another - so main and the stylesheet have to agree on these numbers. They are
 * exported so a test can hold them to it.
 */
export const MENU_METRICS = {
  width: 232,
  itemHeight: 28,
  sectionGap: 9,
  padding: 4,
  hintLineHeight: 15,
  hintPadding: 14
} as const;

/** How large a window this menu needs, in CSS pixels. */
export function menuWindowSize(model: ContextMenuModel): {
  readonly width: number;
  readonly height: number;
} {
  const items = model.sections.reduce((count, section) => count + section.items.length, 0);
  const rules = Math.max(0, model.sections.length - 1);

  const hint =
    model.linkHint === null
      ? 0
      : MENU_METRICS.hintPadding + MENU_METRICS.hintLineHeight * 2 + MENU_METRICS.sectionGap;

  return {
    width: MENU_METRICS.width,
    height:
      MENU_METRICS.padding * 2 +
      items * MENU_METRICS.itemHeight +
      rules * MENU_METRICS.sectionGap +
      hint
  };
}
