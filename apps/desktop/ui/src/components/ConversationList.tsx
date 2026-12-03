import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "@ph/shared";
import { groupConversations, marker, matchesQuery, needsYou, rowTime, type Marker } from "../conversations";
import { usePendingApprovals, useStore } from "../store";
import { cls, useNow } from "../util";
import { GoalList } from "./Goals";
import { IconSearch } from "./icons";
import { NeedsYou, SideSection } from "./SideSection";
import { MOD, Spinner } from "./ui";

/** The persona's goals and conversations beside what is on screen, shown with ⌘\ (remembered). */
export function ConversationList({ personaId }: { personaId: string }) {
  const { state, actions } = useStore();
  const approvals = usePendingApprovals();
  const now = useNow();
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; confirm?: boolean } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const currentId = state.runPage || state.newGoal ? undefined : state.conversations[personaId];

  // A run's session is on its page, not in the list.
  const mine = useMemo(() => Object.values(state.sessions).filter((s) => s.personaId === personaId && !s.runId), [state.sessions, personaId]);
  const archived = mine.filter((s) => s.archived);
  const waiting = mine.filter((s) => !s.archived && needsYou(s, approvals)).length;
  const shown = (showArchived ? archived : mine.filter((s) => !s.archived)).filter((s) => matchesQuery(s, query));
  const groups = showArchived ? [{ name: "Archived", items: [...shown].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }] : groupConversations(shown, approvals, now);

  // ⌘J focuses the search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const open = (s: SessionSummary) => void actions.openConversation(personaId, s.id);

  return (
    <nav className="conv-list" aria-label="Goals and conversations">
      <label className="conv-search">
        <IconSearch size={15} />
        <span className="sr-only">Search goals and conversations</span>
        <input
          ref={searchRef}
          type="text"
          placeholder="Search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            } else if (e.key === "Enter") e.currentTarget.closest("nav")?.querySelector<HTMLElement>(".conv-groups .conv-row")?.click();
          }}
        />
        <span className="small muted" aria-hidden="true">
          {MOD}J
        </span>
      </label>
      <div className="conv-groups">
        <GoalList personaId={personaId} query={query} now={now} />
        <SideSection id="conversations" title="Conversations" waiting={waiting} query={query} add={{ label: "New conversation", keys: `${MOD}N`, run: () => void actions.newConversation(personaId) }}>
        {groups.map((g) => (
          <section key={g.name} aria-label={g.name}>
            <div className="conv-group small muted">{g.name}</div>
            {g.items.map((s) => (
              <Row
                key={s.id}
                s={s}
                current={s.id === currentId}
                mark={marker(s, approvals, state.seen[s.id], s.id === currentId)}
                time={rowTime(s.updatedAt, now)}
                renaming={renaming === s.id}
                onOpen={() => open(s)}
                onMenu={(x, y, confirm) => setMenu({ id: s.id, x, y, confirm })}
                onRenameStart={() => setRenaming(s.id)}
                onRenameEnd={() => setRenaming(null)}
              />
            ))}
          </section>
        ))}
        {shown.length === 0 && <p className="conv-none small muted">{query ? `No conversation matches “${query}”.` : showArchived ? "Nothing archived." : "No conversations yet."}</p>}
      {(archived.length > 0 || showArchived) && (
        <button type="button" className="link-btn small conv-archived" aria-pressed={showArchived} onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? "Back to conversations" : `Archived (${archived.length})`}
        </button>
      )}
        </SideSection>
      </div>
      {menu && state.sessions[menu.id] && (
        <RowMenu
          s={state.sessions[menu.id]!}
          at={menu}
          onClose={() => setMenu(null)}
          onRename={() => {
            setMenu(null);
            setRenaming(menu.id);
          }}
        />
      )}
    </nav>
  );
}

function MarkerGlyph({ mark }: { mark: Marker }) {
  if (mark === "running") return <Spinner size={11} />;
  if (mark === "unread") return <span className="conv-dot unread" aria-hidden="true" />;
  return <span className="conv-dot none" aria-hidden="true" />;
}

function Row({
  s,
  current,
  mark,
  time,
  renaming,
  onOpen,
  onMenu,
  onRenameStart,
  onRenameEnd,
}: {
  s: SessionSummary;
  current: boolean;
  mark: Marker;
  time: string;
  renaming: boolean;
  onOpen: () => void;
  onMenu: (x: number, y: number, confirm?: boolean) => void;
  onRenameStart: () => void;
  onRenameEnd: () => void;
}) {
  const { actions } = useStore();
  const more = useRef<HTMLButtonElement>(null);
  if (renaming) return <RenameField s={s} onDone={onRenameEnd} className="conv-row is-renaming" />;
  const state = mark === "needs-you" ? "needs you" : mark === "running" ? "working" : mark === "unread" ? "unread" : null;
  return (
    <div className={cls("conv-row-wrap", current && "is-current")}>
      <button
        type="button"
        className={cls("conv-row", mark === "unread" && "is-unread")}
        aria-current={current ? "true" : undefined}
        aria-label={`${s.title}${state ? `, ${state}` : ""}`}
        onClick={onOpen}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu(e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          const mod = e.metaKey || e.ctrlKey;
          if (e.key === "F2") {
            e.preventDefault();
            onRenameStart();
          } else if (mod && (e.key === "Backspace" || e.key === "Delete")) {
            e.preventDefault();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            if (isBusy(s)) onMenu(r.right, r.bottom + 4, true);
            else void actions.deleteConversation(s.personaId, s.id);
          } else if (mod && e.key.toLowerCase() === "e") {
            e.preventDefault();
            void actions.archiveConversation(s.personaId, s.id, !s.archived);
          }
        }}
      >
        <MarkerGlyph mark={mark} />
        <span className="conv-title" title={s.title}>
          {s.title}
        </span>
        <span className="small muted conv-time">{mark === "needs-you" ? <NeedsYou /> : time}</span>
      </button>
      <button
        ref={more}
        type="button"
        className="icon-btn sm conv-more"
        aria-label={`More for ${s.title}`}
        aria-haspopup="menu"
        onClick={() => {
          const r = more.current!.getBoundingClientRect();
          onMenu(r.right, r.bottom + 4);
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="19" cy="12" r="1.7" />
        </svg>
      </button>
    </div>
  );
}

/** Delete is at once (Undo in the toast); only a conversation at work asks first, since it stops. */
const isBusy = (s: SessionSummary) => s.status === "running" || s.status === "starting" || s.status === "awaiting_approval";

function RowMenu({ s, at, onClose, onRename }: { s: SessionSummary; at: { x: number; y: number; confirm?: boolean }; onClose: () => void; onRename: () => void }) {
  const { actions } = useStore();
  const ref = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(!!at.confirm);
  const running = isBusy(s);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [confirming]);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [onClose]);

  // Keep the menu inside the window.
  const width = 200;
  const left = Math.max(8, Math.min(at.x - width, window.innerWidth - width - 8));
  const top = Math.min(at.y, window.innerHeight - 220);
  const item = (label: string, run: () => void, hint?: string, tone?: string) => (
    <button
      type="button"
      role="menuitem"
      className={cls("menu-item", tone)}
      onClick={() => {
        run();
      }}
    >
      <span>{label}</span>
      {hint && <span className="small muted">{hint}</span>}
    </button>
  );
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={s.title}
      className="popover row-menu"
      style={{ left, top, width }}
      onKeyDown={(e) => {
        const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
        } else if (e.key === "Tab") onClose();
      }}
    >
      {confirming ? (
        <div className="row-menu-confirm">
          <p className="small">Stop and delete “{s.title}”?</p>
          <div className="row gap">
            {item(
              "Delete",
              () => {
                onClose();
                void actions.deleteConversation(s.personaId, s.id);
              },
              undefined,
              "danger",
            )}
            {item("Cancel", () => setConfirming(false))}
          </div>
        </div>
      ) : (
        <>
          {item("Rename", onRename, "F2")}
          {item("Fork", () => {
            onClose();
            void actions.forkConversation(s.personaId, s.id);
          })}
          {item(
            s.archived ? "Unarchive" : "Archive",
            () => {
              onClose();
              void actions.archiveConversation(s.personaId, s.id, !s.archived);
            },
            `${MOD}E`,
          )}
          <div className="menu-sep" aria-hidden="true" />
          {item(
            "Delete",
            () => {
              if (running) setConfirming(true);
              else {
                onClose();
                void actions.deleteConversation(s.personaId, s.id);
              }
            },
            `${MOD}⌫`,
            "danger",
          )}
        </>
      )}
    </div>
  );
}

/** Rename in place: Enter or leaving the field saves, Esc puts the old name back. */
export function RenameField({ s, onDone, className }: { s: SessionSummary; onDone: () => void; className?: string }) {
  const { actions } = useStore();
  const [title, setTitle] = useState(s.title);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const t = title.replace(/\s+/g, " ").trim();
    if (save && t && t !== s.title) void actions.renameConversation(s.id, t.slice(0, 120));
    onDone();
  };
  return (
    <div className={cls("rename-field", className)}>
      <label className="sr-only" htmlFor={`rename-${s.id}`}>
        Conversation name
      </label>
      <input
        ref={ref}
        id={`rename-${s.id}`}
        value={title}
        maxLength={120}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(false);
          }
        }}
      />
      <span className="small muted" aria-hidden="true">
        Enter saves · Esc
      </span>
    </div>
  );
}

/** The conversation's name in the header: double-click or F2 renames it in place. */
export function HeaderTitle({ personaId }: { personaId: string }) {
  const { state, actions } = useStore();
  const sid = state.conversations[personaId];
  const s = sid ? state.sessions[sid] : undefined;
  const [renaming, setRenaming] = useState(false);
  const seq = state.renameSeq;
  const handled = useRef(seq?.seq ?? 0);
  useEffect(() => {
    if (seq && seq.seq !== handled.current && seq.sessionId === sid) {
      handled.current = seq.seq;
      setRenaming(true);
    }
  }, [seq, sid]);
  if (!s) return null;
  if (renaming) return <RenameField s={s} onDone={() => setRenaming(false)} className="header-rename" />;
  return (
    <button
      type="button"
      className="header-title"
      title="Double-click to rename (F2)"
      aria-label={`Conversation: ${s.title}. Double-click or F2 to rename`}
      onDoubleClick={() => setRenaming(true)}
      onClick={() => actions.toggleList(true)}
    >
      <span>{s.title}</span>
      {s.forkedFrom && <span className="small muted header-forked">↳ from {s.forkedFrom}</span>}
    </button>
  );
}
