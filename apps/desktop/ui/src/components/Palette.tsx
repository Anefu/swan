import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { planVisible, RUN_LIVE, type PlaybookSummary } from "@ph/shared";
import { api } from "../api";
import { goalTitle, startable } from "../goals";
import { remember, searchPalette, type PaletteItem } from "../palette";
import { isWorking } from "../status";
import { conversationSession, shownSessionId, useStore, type DockMode } from "../store";
import { cls, loadPref, savePref } from "../util";
import { IconDiff, IconMessage, IconPlay, IconPlus, IconRewind, IconSearch, IconSettings, IconUser } from "./icons";
import { MOD } from "./ui";

const RECENT_KEY = "swan.palette.v1"; // { recent: ids, newest first }

const PERSONA_SECTIONS: [string, string, string?][] = [
  ["name", "Name and instructions"],
  ["folders", "Folders"],
  ["hosts", "Network", "hosts websites allow"],
  ["connections", "Credentials", "connections tokens secrets"],
  ["permissions", "Permissions", "rules allow ask deny tools commands"],
  ["tools", "Skills and tools", "mcp servers"],
  ["subagents", "Sub-agents", "agents"],
  ["triggers", "Schedules", "watchers reminders"],
  ["away", "While you're away", "unattended"],
  ["playbooks", "Playbooks", "automation procedures runs"],
  ["memory", "Memory"],
];
const SWAN_SECTIONS: [string, string, string?][] = [
  ["swan-providers", "Model providers", "api keys anthropic openai copilot"],
  ["swan-connections", "Connections", "credentials sign in"],
  ["swan-sandbox", "Sandbox", "podman container"],
  ["swan-notify", "Notifications", "dock badge sound"],
  ["swan-appearance", "Appearance", "text size highlight editor"],
];
const DOCKS: [DockMode, string, string?][] = [
  ["overview", "Show overview"],
  ["memory", "Show memory"],
  ["usage", "Show usage", "tokens cost"],
  ["network", "Show network", "egress hosts requests"],
  ["attachments", "Show attachments", "files"],
  ["tracker", "Show tracked work", "tracker tickets merge requests"],
  ["triggers", "Show schedules and watchers", "triggers"],
  ["runs", "Show runs", "playbooks automation"],
];

const when = (iso: string) => {
  const d = new Date(iso);
  const days = (Date.now() - d.getTime()) / 86_400_000;
  if (days < 1 && d.getDate() === new Date().getDate()) return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (days < 6) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

function Icon({ kind }: { kind: PaletteItem["icon"] }) {
  const p = { size: 16, className: "palette-icon" };
  switch (kind) {
    case "chat":
      return <IconMessage {...p} />;
    case "persona":
      return <IconUser {...p} />;
    case "settings":
      return <IconSettings {...p} />;
    case "rewind":
      return <IconRewind {...p} />;
    case "diff":
      return <IconDiff {...p} />;
    case "play":
      return <IconPlay {...p} />;
    case "plus":
      return <IconPlus {...p} />;
    default:
      return <IconPlay {...p} />;
  }
}

function Marked({ text, at }: { text: string; at?: number[] }) {
  if (!at?.length) return <>{text}</>;
  const set = new Set(at);
  const out: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const on = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === on) j++;
    out.push(on ? <strong key={i}>{text.slice(i, j)}</strong> : text.slice(i, j));
    i = j;
  }
  return <>{out}</>;
}

/**
 * ⌘K: one search over conversations (every persona), actions, personas and settings. Arrow keys
 * move, Enter opens, Esc closes; with nothing typed, recent picks come first.
 */
export function Palette() {
  const { state, actions } = useStore();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState<string[]>(() => {
    const r = loadPref<{ recent: string[] }>(RECENT_KEY, { recent: [] }).recent;
    return Array.isArray(r) ? r.filter((x) => typeof x === "string") : [];
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const before = useRef<HTMLElement | null>(null);
  useEffect(() => {
    before.current = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
  }, []);

  const pid = state.selectedPersonaId;
  const persona = state.personas.find((p) => p.id === pid);
  const session = state.newGoal || state.runPage ? null : conversationSession(state, pid);
  // On a run or a new goal, the conversation behind them isn't what its actions should be about.
  const sid = pid && !state.newGoal && !state.runPage ? state.conversations[pid] : undefined;
  const changes = shownSessionId(state);
  const goals = startable(state.goalPlaybooks).some((p) => p.personaId === pid);
  const items = sid ? state.transcripts[sid]?.items : undefined;
  const lastMessage = useMemo(() => [...(items ?? [])].reverse().find((it) => it.kind === "user" && !it.trigger), [items]);
  const names = useMemo(() => new Map(state.personas.map((p) => [p.id, p.name])), [state.personas]);
  const [playbooks, setPlaybooks] = useState<PlaybookSummary[] | null>(null);
  useEffect(() => {
    void api.playbooks().then(setPlaybooks, () => setPlaybooks([]));
  }, []);

  const all = useMemo<(PaletteItem & { run: () => void })[]>(() => {
    const out: (PaletteItem & { run: () => void })[] = [];
    const open = (personaId: string, sessionId: string) => {
      if (personaId !== actions.getState().selectedPersonaId) actions.selectPersona(personaId);
      void actions.openConversation(personaId, sessionId);
    };
    if (goals) out.push({ id: "a:goals", group: "Actions", label: "New goal", hint: `⇧${MOD} N`, keywords: "start ticket", icon: "plus", run: () => actions.openNewGoal(true) });
    if (pid) out.push({ id: "a:new", group: "Actions", label: "New conversation", hint: `${MOD} N`, icon: "plus", run: () => void actions.newConversation(pid) });
    if (changes) out.push({ id: "a:changes", group: "Actions", label: "Show changes", keywords: "diff keep undo review", icon: "diff", run: () => actions.openDock("changes") });
    if (sid && lastMessage) out.push({ id: "a:rewind", group: "Actions", label: "Rewind…", hint: "Esc Esc", keywords: "undo restore checkpoint", icon: "rewind", run: () => actions.askRewind(sid, lastMessage.id) });
    if (session && isWorking(session)) out.push({ id: "a:stop", group: "Actions", label: "Stop the agent", hint: `${MOD} .`, icon: "action", run: () => void actions.interrupt(session.id) });
    out.push({ id: "a:list", group: "Actions", label: state.ui.listOpen ? "Hide goals and conversations" : "Show goals and conversations", hint: `${MOD} \\`, keywords: "toggle sidebar list", icon: "action", run: () => actions.toggleList() });
    if (session && planVisible(session.plan, isWorking(session))) out.push({ id: "a:plan", group: "Actions", label: state.ui.planOpen ? "Hide the plan" : "Show the plan", hint: "⌃T", keywords: "steps todo", icon: "action", run: () => actions.setUiPrefs({ planOpen: !state.ui.planOpen }) });
    if (pid && sid) out.push({ id: "a:fork", group: "Actions", label: "Fork this conversation", icon: "action", run: () => void actions.forkConversation(pid, sid) });
    if (sid) out.push({ id: "a:rename", group: "Actions", label: "Rename this conversation", hint: "F2", icon: "action", run: () => actions.startRename(sid) });
    if (pid) out.push({ id: "a:settings", group: "Actions", label: `${persona?.name ?? "Persona"} settings`, icon: "settings", run: () => actions.openSettings() });
    out.push({ id: "a:swan", group: "Actions", label: "Swan settings", hint: `${MOD} ,`, icon: "settings", run: () => actions.openSwanSettings() });
    if (pid) for (const [mode, label, kw] of DOCKS) out.push({ id: `a:dock:${mode}`, group: "Actions", label, keywords: kw, icon: "action", run: () => actions.openDock(mode) });

    // "Run deploy-snapshot…": the inputs form, then the run's page.
    for (const p of playbooks ?? []) {
      if (p.trust !== "approved" || p.errors.length) continue;
      out.push({ id: `r:${p.personaId}:${p.name}`, group: "Playbooks", label: `Run ${p.name}…`, detail: names.get(p.personaId) ?? p.personaId, keywords: `playbook ${p.description}`, icon: "play", run: () => actions.openRunDialog({ personaId: p.personaId, name: p.name }) });
    }
    for (const r of Object.values(state.runs)) {
      if (!r.goal) continue;
      out.push({
        id: `g:${r.id}`,
        group: "Goals",
        label: goalTitle(r),
        detail: `${names.get(r.personaId) ?? r.personaId} · ${r.need && RUN_LIVE.includes(r.status) ? "needs you" : when(r.updatedAt)}`,
        keywords: [r.key, ...Object.values(r.inputs)].filter((v) => typeof v === "string").join(" "),
        icon: "play",
        ts: r.updatedAt,
        run: () => actions.openRun(r.id),
      });
    }
    for (const c of Object.values(state.sessions)) {
      if (c.archived || c.runId || (c.messages ?? 1) === 0) continue;
      out.push({
        id: `c:${c.id}`,
        group: "Conversations",
        label: c.title,
        detail: `${names.get(c.personaId) ?? c.personaId} · ${when(c.updatedAt)}`,
        icon: "chat",
        ts: c.updatedAt,
        run: () => open(c.personaId, c.id),
      });
    }
    for (const p of state.personas)
      out.push({ id: `p:${p.id}`, group: "Personas", label: p.name, detail: p.id === pid ? "Current" : p.description.slice(0, 60), keywords: `switch persona ${p.id}`, icon: "persona", run: () => actions.selectPersona(p.id) });

    if (persona) {
      for (const [section, title, kw] of PERSONA_SECTIONS)
        out.push({ id: `s:${persona.id}:${section}`, group: "Settings", label: `${persona.name} › ${title}`, keywords: kw, icon: "settings", run: () => actions.openSettings({ section }) });
      for (const ref of persona.credentials) {
        const name = ref.split("/").slice(1).join("/") || ref;
        out.push({ id: `s:${persona.id}:connections:${ref}`, group: "Settings", label: `${persona.name} › Credentials › ${name}`, keywords: ref, icon: "settings", run: () => actions.openSettings({ section: "connections" }) });
      }
    }
    for (const [anchor, title, kw] of SWAN_SECTIONS)
      out.push({
        id: `w:${anchor}`,
        group: "Settings",
        label: `Swan › ${title}`,
        keywords: kw,
        icon: "settings",
        run: () => {
          actions.openSwanSettings();
          window.setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ block: "start", behavior: "smooth" }), 80);
        },
      });
    return out;
  }, [state.sessions, state.runs, state.personas, state.ui.listOpen, state.ui.planOpen, pid, sid, changes, goals, persona, session, lastMessage, names, actions, playbooks]);

  const sections = useMemo(() => searchPalette(query, all, recent), [query, all, recent]);
  const flat = sections.flatMap((s) => s.items);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);

  const close = (restore = true) => {
    actions.openPalette(false);
    if (restore) before.current?.focus?.();
  };
  const choose = (i: number) => {
    const item = flat[i];
    if (!item) return;
    const run = all.find((x) => x.id === item.id)?.run;
    const next = remember(recent, item.id);
    setRecent(next);
    savePref(RECENT_KEY, { recent: next });
    close(false);
    run?.();
  };

  let n = -1;
  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <label className="palette-search">
          <IconSearch size={18} className="palette-icon" />
          <span className="sr-only">Search goals, conversations, actions and settings</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            placeholder="Search goals, conversations, actions and settings"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={flat.length ? `${listId}-${active}` : undefined}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (flat.length) setActive((a) => (a + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(active);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                close();
              } else if (e.key === "Tab") e.preventDefault();
            }}
            spellCheck={false}
          />
        </label>
        <div className="palette-sep" aria-hidden="true" />
        <div className="palette-list" role="listbox" id={listId} aria-label="Results">
          {!flat.length && <p className="small muted palette-empty">Nothing matches “{query}”.</p>}
          {sections.map((s) => (
            <div key={s.group} role="group" aria-label={s.group}>
              <div className="small muted palette-group">{s.group}</div>
              {s.items.map((it) => {
                const i = ++n;
                return (
                  <button
                    key={it.id}
                    id={`${listId}-${i}`}
                    type="button"
                    role="option"
                    aria-selected={i === active}
                    tabIndex={-1}
                    className={cls("palette-option", i === active && "is-active")}
                    onMouseMove={() => i !== active && setActive(i)}
                    onClick={() => choose(i)}
                  >
                    <Icon kind={it.icon} />
                    <span className="palette-label">
                      <Marked text={it.label} at={it.at} />
                    </span>
                    {(it.detail || it.hint) && <span className="small muted">{it.hint ?? it.detail}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
