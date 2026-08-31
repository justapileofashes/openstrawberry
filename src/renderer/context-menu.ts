/**
 * The context-menu window's entire renderer.
 *
 * Every string it draws is built from a page's own content - a selection, a
 * link - so the same rule the bubble window follows applies with more force
 * here: text goes on screen as `textContent`, never as markup. The trusted
 * process has already stripped control characters and bidi overrides from the
 * labels; this file is the second half of that promise, and the reason a
 * hostile page cannot put an element into a window floating above it.
 *
 * The window has no application state. It is handed a menu, it draws it, and it
 * reports one action back with the sequence it arrived under.
 */
import "./styles.css";
import type { ContextMenuModel } from "../shared/context-menu.js";

interface ContextMenuBridge {
  readonly onModel: (listener: (sequence: number, model: unknown) => void) => void;
  readonly choose: (sequence: number, action: string) => void;
  readonly dismiss: () => void;
}

declare global {
  interface Window {
    readonly __osContextMenu?: ContextMenuBridge;
  }
}

const root = document.getElementById("menu");
const bridge = window.__osContextMenu;

/** The keyboard's idea of where it is. -1 is "nothing highlighted yet". */
let active = -1;

function draw(model: ContextMenuModel, sequence: number): void {
  if (root === null || bridge === undefined) return;

  root.replaceChildren();
  active = -1;

  const rows: HTMLElement[] = [];

  model.sections.forEach((section, index) => {
    if (index > 0) {
      const rule = document.createElement("span");
      rule.className = "cm-rule";
      rule.setAttribute("role", "separator");
      root.appendChild(rule);
    }

    for (const item of section.items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "cm-item";
      row.setAttribute("role", "menuitem");
      row.disabled = !item.enabled;

      const label = document.createElement("span");
      // The one line that matters: a label derived from page text is text.
      label.textContent = item.label;
      row.appendChild(label);

      if (item.accelerator !== undefined) {
        const key = document.createElement("span");
        key.className = "cm-key";
        key.textContent = item.accelerator;
        row.appendChild(key);
      }

      if (item.enabled) {
        row.addEventListener("click", () => bridge.choose(sequence, item.action));
        row.addEventListener("pointerenter", () => {
          active = rows.indexOf(row);
          paint(rows);
        });
        rows.push(row);
      }

      root.appendChild(row);
    }
  });

  if (model.linkHint !== null) {
    const hint = document.createElement("span");
    hint.className = "cm-hint";

    const caption = document.createElement("span");
    caption.className = "cm-hint-head";
    caption.textContent = "Goes to";

    const address = document.createElement("span");
    // A link's address is page content too.
    address.textContent = model.linkHint;

    hint.append(caption, address);
    root.appendChild(hint);
  }

  // The rows already carry the sequence in their click handlers, so the
  // keyboard path activates one rather than reporting an action itself.
  wireKeys(rows);
}

function paint(rows: readonly HTMLElement[]): void {
  rows.forEach((row, index) => {
    if (index === active) row.setAttribute("data-active", "");
    else row.removeAttribute("data-active");
  });
}

function wireKeys(rows: readonly HTMLElement[]): void {
  document.onkeydown = (event: KeyboardEvent): void => {
    if (bridge === undefined) return;

    if (event.key === "Escape") {
      event.preventDefault();
      bridge.dismiss();
      return;
    }
    if (rows.length === 0) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      active = active < 0 ? 0 : (active + 1) % rows.length;
      paint(rows);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      active = active < 0 ? rows.length - 1 : (active - 1 + rows.length) % rows.length;
      paint(rows);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      if (active < 0) return;
      event.preventDefault();
      rows[active]?.click();
    }
  };
}

if (root !== null && bridge !== undefined) {
  bridge.onModel((sequence, model) => draw(model as ContextMenuModel, sequence));

  // A click on the window's own padding is a click outside every item, and the
  // only thing it can reasonably mean is "not this".
  document.addEventListener("pointerdown", (event) => {
    if (event.target === document.body) bridge.dismiss();
  });
}
