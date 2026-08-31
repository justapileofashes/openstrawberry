/**
 * The only thing the context-menu window can reach.
 *
 * Two channels and nothing else. The window renders a menu it is handed and
 * reports one action back; it has no access to the browser, the agents, or any
 * other channel the chrome can call. That matters more here than in most
 * preloads, because this window's contents are derived from a page's own text.
 */
import electron = require("electron");

const CONTEXT_MENU_MODEL_CHANNEL = "context-menu:model";
const CONTEXT_MENU_CHOOSE_CHANNEL = "context-menu:choose";
const CONTEXT_MENU_DISMISS_CHANNEL = "context-menu:dismiss";

electron.contextBridge.exposeInMainWorld("__osContextMenu", {
  /**
   * The menu to draw, with the sequence it belongs to.
   *
   * The sequence is opaque to the window and handed straight back, so a click
   * arriving after the menu has been replaced cannot act on the new target.
   */
  onModel: (listener: (sequence: number, model: unknown) => void): void => {
    electron.ipcRenderer.on(
      CONTEXT_MENU_MODEL_CHANNEL,
      (_event: electron.IpcRendererEvent, sequence: number, model: unknown) => {
        listener(sequence, model);
      }
    );
  },

  choose: (sequence: number, action: string): void => {
    electron.ipcRenderer.send(CONTEXT_MENU_CHOOSE_CHANNEL, sequence, action);
  },

  dismiss: (): void => {
    electron.ipcRenderer.send(CONTEXT_MENU_DISMISS_CHANNEL);
  }
});
