// The window's only bridge to the main process: notification settings, opening a conversation from a
// notification, and opening a changed file in an editor. Nothing else from Electron or Node reaches
// the page (sandboxed, context-isolated).
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("swanDesktop", {
  getNotifySettings: () => ipcRenderer.invoke("swan:notify-get"),
  setNotifySettings: (s: unknown) => ipcRenderer.invoke("swan:notify-set", s),
  openInEditor: (paths: unknown, line: unknown, editor: unknown) => ipcRenderer.invoke("swan:open-in-editor", paths, line, editor),
  takeOpenRequest: () => ipcRenderer.invoke("swan:take-open"),
  onOpenConversation: (cb: (sessionId: string) => void) => {
    const h = (_e: unknown, id: unknown) => {
      if (typeof id === "string") cb(id);
    };
    ipcRenderer.on("swan:open", h);
    return () => {
      ipcRenderer.removeListener("swan:open", h);
    };
  },
});
