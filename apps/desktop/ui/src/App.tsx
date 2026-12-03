import { useEffect } from "react";
import { api } from "./api";
import { desktop } from "./desktop";
import { ConnectionLine, RuleOrderLine, RuntimeLine, ServerGate, Toasts, VersionLine } from "./components/Banners";
import { Conversation } from "./components/Conversation";
import { ConversationList } from "./components/ConversationList";
import { closeDockAndRestoreFocus, Dock, useMediaQuery } from "./components/Dock";
import { FirstRun } from "./components/FirstRun";
import { NewGoal, RunPage } from "./components/Goals";
import { Header } from "./components/Header";
import { Palette } from "./components/Palette";
import { RunDialog } from "./components/Runs";
import { startable } from "./goals";
import { conversationSession, useStore } from "./store";
import { isWorking } from "./status";

const isEditable = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

function useGlobalShortcuts(overlay: boolean) {
  const { actions } = useStore();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = actions.getState();
      const mod = e.metaKey || e.ctrlKey;
      const away = s.newGoal || !!s.runPage; // the conversation isn't on screen: its shortcuts would act unseen
      if (mod && !e.altKey && e.key.toLowerCase() === "k") {
        if (s.personas.length === 0) return;
        e.preventDefault();
        // ⌘K opens the palette (personas are in it); ⇧⌘K the persona menu.
        if (e.shiftKey) actions.openPersonaMenu();
        else actions.openPalette(!s.paletteOpen);
      } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "n") {
        if (!s.selectedPersonaId) return;
        e.preventDefault();
        void actions.newConversation(s.selectedPersonaId);
      } else if (mod && !e.altKey && e.shiftKey && e.key.toLowerCase() === "n") {
        if (!startable(s.goalPlaybooks).some((p) => p.personaId === s.selectedPersonaId)) return;
        e.preventDefault();
        actions.openNewGoal(true);
      } else if (mod && !e.altKey && !e.shiftKey && e.key === "\\") {
        e.preventDefault();
        actions.toggleList();
      } else if (e.key === "F2" && !mod && !isEditable(e.target) && !away) {
        const sid = s.selectedPersonaId ? s.conversations[s.selectedPersonaId] : undefined;
        if (!sid) return;
        e.preventDefault();
        actions.startRename(sid);
      } else if (mod && !e.altKey && !e.shiftKey && e.key === ",") {
        e.preventDefault();
        actions.openSwanSettings();
      } else if (mod && e.key === "." && !away) {
        const session = conversationSession(s, s.selectedPersonaId);
        if (session && isWorking(session)) {
          e.preventDefault();
          void actions.interrupt(session.id);
        }
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        const dock = s.ui.dock;
        if (!dock) return;
        const inDock = (document.activeElement as HTMLElement | null)?.closest(".dock");
        if (overlay || inDock) {
          e.preventDefault();
          closeDockAndRestoreFocus(dock, () => actions.openDock(null));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [actions, overlay]);
}

/** A notification was clicked in the app: show that conversation (it may belong to another persona). */
function useOpenFromNotifications() {
  const { state, actions } = useStore();
  const ready = state.loaded;
  useEffect(() => {
    const bridge = desktop();
    if (!bridge || !ready) return;
    const open = async (sessionId: string) => {
      // A run's session: its page.
      const run = Object.values(actions.getState().runs).find((r) => r.sessionId === sessionId || r.id === sessionId);
      if (run) return actions.openRun(run.id);
      let personaId: string | undefined = actions.getState().sessions[sessionId]?.personaId;
      if (!personaId) personaId = await api.session(sessionId).then((r) => r.session.personaId, () => undefined);
      if (personaId) void actions.openConversation(personaId, sessionId);
    };
    void bridge.takeOpenRequest().then((id) => {
      if (id) void open(id);
    });
    return bridge.onOpenConversation((id) => void open(id));
  }, [ready, actions]);
}

export function App() {
  const { state } = useStore();
  const overlay = useMediaQuery("(max-width: 1000px)");
  useGlobalShortcuts(overlay);
  useOpenFromNotifications();

  const gated = state.server === "no-token" || state.server === "unauthorized" || !state.loaded;
  if (gated) {
    return (
      <>
        <ServerGate />
        <Toasts />
      </>
    );
  }

  const noPersonas = state.personas.length === 0;
  const dock = state.ui.dock;
  return (
    <div className="app">
      <Header />
      <div className="workspace">
        {state.ui.listOpen && state.selectedPersonaId && <ConversationList personaId={state.selectedPersonaId} />}
        <main className="main">
          <ConnectionLine />
          <RuntimeLine />
          <VersionLine />
          <RuleOrderLine />
          {noPersonas ? <FirstRun /> : state.runPage ? <RunPage runId={state.runPage} /> : state.newGoal ? <NewGoal /> : <Conversation />}
        </main>
        {dock && <Dock mode={dock} overlay={overlay} />}
      </div>
      {state.paletteOpen && <Palette />}
      {state.runDialog && <RunDialog />}
      <Toasts />
    </div>
  );
}
