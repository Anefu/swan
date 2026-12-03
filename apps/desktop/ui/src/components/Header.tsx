import { useEffect, useId, useMemo, useRef, useState } from "react";
import { RUN_LIVE } from "@ph/shared";
import { usePendingApprovals, useSelectedPersona, useStore } from "../store";
import { personaModelLine, personaStatus } from "../status";
import { cls } from "../util";
import { IconCheck, IconChevronDown, IconChevronLeft, IconPersonaAdd, IconSearch, IconSidebar, IconUpload } from "./icons";
import { HeaderTitle } from "./ConversationList";
import { Rail } from "./Rail";
import { Kbd, MOD } from "./ui";

/** Title bar: the list toggle, the persona picker and the conversation's name; the panel buttons and Swan settings on the right. */
export function Header() {
  const { state, actions } = useStore();
  const open = state.ui.listOpen;
  const onGoals = state.goalsOpen || !!(state.runPage && state.runs[state.runPage]?.goal);
  return (
    <header className="app-header">
      {state.selectedPersonaId && (
        <button
          type="button"
          className="icon-btn list-toggle"
          aria-label={open ? "Hide conversation list" : "Show conversation list"}
          aria-pressed={open}
          title={`${open ? "Hide" : "Show"} conversations (${MOD}\\)`}
          onClick={() => actions.toggleList()}
        >
          <IconSidebar size={18} />
        </button>
      )}
      {(state.goalPlaybooks?.length || state.goalsOpen || Object.values(state.runs).some((r) => r.goal && RUN_LIVE.includes(r.status))) && <GoalsButton />}
      {state.personas.length > 0 && !onGoals && <PersonaMenu />}
      {state.selectedPersonaId && !onGoals && <HeaderTitle personaId={state.selectedPersonaId} />}
      <Rail />
    </header>
  );
}

/** The way to the goals: the screen's name while it shows, the way back from one, with how many wait for you elsewhere. */
function GoalsButton() {
  const { state, actions } = useStore();
  const one = !!(state.runPage && (state.goalsOpen || state.runs[state.runPage]?.goal));
  const here = state.goalsOpen && !state.runPage;
  const waiting = here ? 0 : Object.values(state.runs).filter((r) => r.need && r.kind === "playbook" && r.id !== state.runPage && RUN_LIVE.includes(r.status)).length;
  return (
    <button type="button" className={cls("goals-btn", (here || one) && "is-on")} aria-current={here ? "page" : undefined} aria-label={one ? "Back to goals" : waiting ? `Goals, ${waiting} waiting for you` : "Goals"} onClick={() => actions.openGoals(true)}>
      {one && <IconChevronLeft size={16} />}
      Goals
      {waiting > 0 && <span className="goals-count">{waiting}</span>}
    </button>
  );
}

function PersonaMenu() {
  const { state, actions } = useStore();
  const persona = useSelectedPersona();
  const approvals = usePendingApprovals();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const showSearch = state.personas.length > 6;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return state.personas;
    return state.personas.filter((p) => p.name.toLowerCase().includes(q) || p.id.includes(q));
  }, [state.personas, query]);
  // After the personas: "New persona", then "Import persona…".
  const newIndex = filtered.length;
  const importIndex = filtered.length + 1;
  const count = filtered.length + 2;
  const fileRef = useRef<HTMLInputElement>(null);

  const close = (refocus = true) => {
    setOpen(false);
    setQuery("");
    if (refocus) triggerRef.current?.focus();
  };

  const openMenu = () => {
    setOpen(true);
    const i = state.personas.findIndex((p) => p.id === state.selectedPersonaId);
    setActive(Math.max(0, i));
  };

  // ⇧⌘K (⌘K opens the command palette, which lists the personas too)
  const seq = state.personaMenuSeq;
  const firstSeq = useRef(seq);
  useEffect(() => {
    if (seq !== firstSeq.current) openMenu();
  }, [seq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    if (showSearch) searchRef.current?.focus();
    else listRef.current?.focus();
    const onDown = (e: PointerEvent) => {
      if (!popRef.current?.contains(e.target as Node) && !triggerRef.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (active >= count) setActive(count - 1);
  }, [count, active]);

  useEffect(() => {
    if (!open) return;
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, open, listId]);

  const choose = (i: number) => {
    if (i === newIndex) {
      close(false);
      actions.openSettings({ isNew: true });
      return;
    }
    if (i === importIndex) {
      close(false);
      fileRef.current?.click();
      return;
    }
    const p = filtered[i];
    if (!p) return;
    actions.selectPersona(p.id);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % count);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + count) % count);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(count - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  return (
    // Keys are handled on the wrapper so they work even before focus has moved into the list.
    <div className="persona-menu" onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        id="persona-trigger"
        type="button"
        className={cls("persona-trigger", open && "is-open")}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Persona: ${persona?.name ?? "none"}. Switch persona (⇧${MOD}K)`}
        onClick={() => (open ? close() : openMenu())}
      >
        <span>{persona?.name ?? "Choose persona"}</span>
        <IconChevronDown size={14} />
      </button>
      <input
        ref={fileRef}
        type="file"
        accept=".yaml,.yml"
        hidden
        aria-label="Persona file to import"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void actions.startImport(file);
        }}
      />
      {open && (
        <div ref={popRef} className="popover persona-pop">
          {showSearch && (
            <label className="search-field">
              <IconSearch size={16} />
              <span className="sr-only">Find a persona</span>
              <input
                ref={searchRef}
                placeholder="Find a persona"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                role="combobox"
                aria-controls={listId}
                aria-expanded="true"
                aria-activedescendant={`${listId}-${active}`}
              />
            </label>
          )}
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Personas"
            tabIndex={showSearch ? -1 : 0}
            aria-activedescendant={`${listId}-${active}`}
            className="persona-list"
          >
            {filtered.map((p, i) => {
              const st = personaStatus(state, p, approvals);
              const selected = p.id === state.selectedPersonaId;
              return (
                <li
                  key={p.id}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={selected}
                  className={cls("persona-opt", i === active && "is-active")}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(i)}
                >
                  <span className="persona-check">{selected && <IconCheck size={16} />}</span>
                  <span className="persona-opt-main">
                    <span className={cls("persona-opt-name", selected && "strong")}>{p.name}</span>
                    <span className="persona-opt-model">{personaModelLine(state, p)}</span>
                  </span>
                  {st && <span className={cls("status-text", `tone-${st.tone}`)}>{st.text}</span>}
                </li>
              );
            })}
            {filtered.length === 0 && <li className="persona-none">No persona matches “{query}”.</li>}
            <li role="separator" className="sep" aria-hidden="true" />
            <li
              id={`${listId}-${newIndex}`}
              role="option"
              aria-selected={false}
              className={cls("persona-opt new", active === newIndex && "is-active")}
              onMouseEnter={() => setActive(newIndex)}
              onClick={() => choose(newIndex)}
            >
              <span className="persona-check">
                <IconPersonaAdd size={16} />
              </span>
              <span className="persona-opt-main">New persona</span>
            </li>
            <li
              id={`${listId}-${importIndex}`}
              role="option"
              aria-selected={false}
              className={cls("persona-opt new", active === importIndex && "is-active")}
              onMouseEnter={() => setActive(importIndex)}
              onClick={() => choose(importIndex)}
            >
              <span className="persona-check">
                <IconUpload size={16} />
              </span>
              <span className="persona-opt-main">Import persona…</span>
            </li>
          </ul>
          <div className="pop-hint">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> move · <Kbd>Enter</Kbd> open · <Kbd>Esc</Kbd> close
          </div>
        </div>
      )}
    </div>
  );
}
