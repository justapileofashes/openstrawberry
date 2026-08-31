/**
 * The window the right-click menu is drawn in.
 *
 * A menu over a page cannot be DOM. A tab is a `WebContentsView` and the
 * compositor draws it above the chrome's own document, so a popover in the
 * chrome would open *underneath* the page it was invoked on. The alternative
 * the platform offers is Electron's `Menu`, which takes the operating system's
 * appearance and none of this application's - which is the thing being fixed.
 *
 * So the menu is a small frameless window, the same trick `bubble-layer.ts`
 * uses. It differs from the bubble in the two ways that matter:
 *
 *   - It **takes focus and clicks**, because it is a surface rather than a
 *     decal. That is also why it closes on blur: a menu that outlived the click
 *     that dismissed it would be a window floating over an application that has
 *     moved on.
 *   - It is **sized before it is shown**, from `menuWindowSize`. A window that
 *     measured itself after painting would appear at one size and jump to
 *     another, which is exactly the flicker a native menu never has.
 *
 * The sequence number is the safety property. Every menu raised increments it,
 * and a chosen action is honoured only if it carries the current one - so a
 * click that lands after the menu has been replaced, or after the page beneath
 * it navigated, does nothing instead of acting on a target nobody looked at.
 */
import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";

import {
  actionsOn,
  menuWindowSize,
  type ContextAction,
  type ContextMenuModel
} from "../shared/context-menu.js";

export const CONTEXT_MENU_MODEL_CHANNEL = "context-menu:model";
export const CONTEXT_MENU_CHOOSE_CHANNEL = "context-menu:choose";
export const CONTEXT_MENU_DISMISS_CHANNEL = "context-menu:dismiss";

export interface ContextMenuLayerOptions {
  readonly parent: BrowserWindow;
  readonly load: (window: BrowserWindow) => Promise<void>;
  readonly preloadPath: string;
}

/** Where the menu was raised, in screen coordinates. */
export interface MenuOrigin {
  readonly x: number;
  readonly y: number;
}

export class ContextMenuLayer {
  private readonly parent: BrowserWindow;
  private readonly load: (window: BrowserWindow) => Promise<void>;
  private readonly preloadPath: string;

  private window: BrowserWindow | null = null;
  private loading: Promise<BrowserWindow | null> | null = null;
  private destroyed = false;

  private sequence = 0;
  /** What the open menu is allowed to do, and who to tell when it does it. */
  private pending: {
    readonly sequence: number;
    readonly allowed: ReadonlySet<ContextAction>;
    readonly perform: (action: ContextAction) => void;
  } | null = null;

  private readonly onParentChanged = (): void => this.hide();

  public constructor(options: ContextMenuLayerOptions) {
    this.parent = options.parent;
    this.load = options.load;
    this.preloadPath = options.preloadPath;

    /*
     * Move and resize only.
     *
     * The parent's `blur` looks like the right signal to close on and is
     * exactly wrong: raising this menu takes focus *from* the parent, so the
     * parent blurs the instant the menu appears and the menu would dismiss
     * itself before anyone saw it. What closes it is its own blur, registered
     * on the menu window below.
     */
    this.parent.on("move", this.onParentChanged);
    this.parent.on("resize", this.onParentChanged);

    ipcMain.on(CONTEXT_MENU_CHOOSE_CHANNEL, this.onChoose);
    ipcMain.on(CONTEXT_MENU_DISMISS_CHANNEL, this.onDismiss);
  }

  private readonly onChoose = (event: IpcMainEvent, sequence: unknown, action: unknown): void => {
    // Sender check first: this channel performs navigation and clipboard work,
    // and only the window this layer built may ask for it.
    if (this.window === null || event.sender !== this.window.webContents) return;

    const pending = this.pending;
    this.hide();

    if (pending === null) return;
    if (sequence !== pending.sequence) return;
    if (typeof action !== "string") return;
    // The menu may only do what the menu offered. A window asking for an action
    // that was disabled, or never on it, is refused rather than trusted.
    if (!pending.allowed.has(action as ContextAction)) return;

    pending.perform(action as ContextAction);
  };

  private readonly onDismiss = (event: IpcMainEvent): void => {
    if (this.window === null || event.sender !== this.window.webContents) return;
    this.hide();
  };

  /**
   * Raise a menu at a point on screen.
   *
   * `perform` is called with the chosen action, once, or not at all. The layer
   * never performs anything itself: what an action means belongs to the caller
   * that knows which tab was clicked.
   */
  public async show(
    model: ContextMenuModel,
    origin: MenuOrigin,
    perform: (action: ContextAction) => void
  ): Promise<void> {
    if (this.destroyed) return;

    const window = await this.ensureWindow();
    if (window === null || window.isDestroyed()) return;

    this.sequence += 1;
    const sequence = this.sequence;
    this.pending = { sequence, allowed: new Set(actionsOn(model)), perform };

    const size = menuWindowSize(model);
    const bounds = this.placeOnScreen(origin, size);

    window.setBounds(bounds);
    window.webContents.send(CONTEXT_MENU_MODEL_CHANNEL, sequence, model);
    window.showInactive();
    // Focus after showing: a menu that cannot be driven from the keyboard is
    // half a menu, and `show()` alone does not move focus on every platform.
    window.focus();
  }

  /**
   * Keep the menu on the display it was raised on.
   *
   * A menu near the right edge opens to the left of the cursor and one near the
   * bottom opens upward, which is what every platform does and what a person
   * expects without noticing. `screen` is asked for the display under the point
   * rather than the primary one, so this is right on a second monitor.
   */
  private placeOnScreen(
    origin: MenuOrigin,
    size: { readonly width: number; readonly height: number }
  ): Electron.Rectangle {
    const area = screen.getDisplayNearestPoint(origin).workArea;

    const x =
      origin.x + size.width > area.x + area.width
        ? Math.max(area.x, origin.x - size.width)
        : origin.x;
    const y =
      origin.y + size.height > area.y + area.height
        ? Math.max(area.y, origin.y - size.height)
        : origin.y;

    return { x: Math.round(x), y: Math.round(y), width: size.width, height: size.height };
  }

  public hide(): void {
    this.pending = null;
    if (this.window !== null && !this.window.isDestroyed() && this.window.isVisible()) {
      this.window.hide();
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.pending = null;

    this.parent.off("move", this.onParentChanged);
    this.parent.off("resize", this.onParentChanged);

    ipcMain.off(CONTEXT_MENU_CHOOSE_CHANNEL, this.onChoose);
    ipcMain.off(CONTEXT_MENU_DISMISS_CHANNEL, this.onDismiss);

    if (this.window !== null && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
  }

  private async ensureWindow(): Promise<BrowserWindow | null> {
    if (this.window !== null && !this.window.isDestroyed()) return this.window;
    if (this.loading !== null) return this.loading;

    this.loading = (async () => {
      const window = new BrowserWindow({
        parent: this.parent,
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        // The menu draws its own glass and its own shadow; the platform's would
        // be a second rectangle behind a rounded panel.
        backgroundColor: "#00000000",
        webPreferences: {
          preload: this.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      });

      window.setMenuBarVisibility(false);
      // Closing on blur is what makes this behave like a menu rather than a
      // window: clicking anywhere else dismisses it, including on the page.
      window.on("blur", () => this.hide());

      try {
        await this.load(window);
      } catch (cause) {
        console.error("[context-menu] failed to load menu document:", cause);
        if (!window.isDestroyed()) window.destroy();
        this.window = null;
        return null;
      }

      if (this.destroyed) {
        if (!window.isDestroyed()) window.destroy();
        return null;
      }

      this.window = window;
      return window;
    })();

    try {
      return await this.loading;
    } finally {
      this.loading = null;
    }
  }
}
