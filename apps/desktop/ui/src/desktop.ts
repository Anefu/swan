import type { EditorChoice } from "./store";

/** The notification settings the app keeps (apps/desktop/main/notify.ts). */
export interface NotifySettings {
  when: "off" | "background" | "always";
  needsYou: boolean;
  finished: boolean;
  suggestions: boolean;
  sound: boolean;
  badge: boolean;
}

/** What the app's preload offers the page (apps/desktop/main/preload.ts); absent in a plain browser. */
interface SwanDesktop {
  getNotifySettings(): Promise<NotifySettings | null>;
  setNotifySettings(s: NotifySettings): Promise<NotifySettings | null>;
  openInEditor(paths: string[], line: number | undefined, editor: EditorChoice): Promise<boolean>;
  takeOpenRequest(): Promise<string | null>;
  onOpenConversation(cb: (sessionId: string) => void): () => void;
}

export function desktop(): SwanDesktop | null {
  return (window as unknown as { swanDesktop?: SwanDesktop }).swanDesktop ?? null;
}
