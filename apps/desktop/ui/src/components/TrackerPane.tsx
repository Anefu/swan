import { useState } from "react";
import type { TrackerItem, TrackStatus } from "@ph/shared";
import { api } from "../api";
import { useSelectedPersona, useStore } from "../store";
import { cls, errorMessage, relTime, useNow } from "../util";
import { PaneHead } from "./Cards";
import { IconChevronRight, IconPlus, IconSearch, IconX } from "./icons";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Spinner } from "./ui";

/** Every word is somewhere in the item: its title, link, note or kind. */
export function matchesItem(it: TrackerItem, query: string): boolean {
  const text = `${it.title} ${it.url} ${it.note ?? ""} ${it.kind}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((w) => text.includes(w));
}

const GROUPS: { status: TrackStatus; label: string }[] = [
  { status: "in_progress", label: "In progress" },
  { status: "waiting", label: "Waiting" },
  { status: "done", label: "Done" },
  { status: "dropped", label: "Dropped" },
];

/** The persona's tracked work: what the agent registered, by status. */
export function TrackerPane({ onBack }: { onBack: () => void }) {
  const persona = useSelectedPersona();
  const { state, actions } = useStore();
  const id = persona?.id ?? "";
  const rev = state.trackerRev[id] ?? 0;
  const { data, error } = useLoad(() => api.tracker(id), [id, rev]);
  const [adding, setAdding] = useState(false);
  // Open work shows by default; done and dropped fold away. Every group can be folded.
  const [shown, setShown] = useState<Record<string, boolean>>({ in_progress: true, waiting: true });
  const now = useNow();

  const act = (p: Promise<unknown>) => p.catch((e) => actions.reportError(e, "Could not change the tracker"));
  const [query, setQuery] = useState("");
  const q = query.trim();
  const items = [...(data ?? [])].filter((it) => !q || matchesItem(it, q)).sort((a, b) => b.updated.localeCompare(a.updated));

  return (
    <div className="pane">
      <PaneHead title="Tracker" sub={persona?.name} onBack={onBack} backLabel="Back to overview">
        {!adding && (
          <button type="button" className="link-btn" onClick={() => setAdding(true)}>
            <IconPlus /> Add
          </button>
        )}
      </PaneHead>
      <div className="pane-body">
        {adding && <AddItem personaId={id} onDone={() => setAdding(false)} />}
        {error && <p className="foot-error">{error}</p>}
        {!data && !error && <Spinner />}
        {!!data?.length && (
          <label className="conv-search tracker-search">
            <IconSearch size={15} />
            <span className="sr-only">Search tracked work</span>
            <input type="text" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        )}
        {q && !items.length && <p className="small muted">Nothing tracked matches “{q}”.</p>}
        {data && data.length === 0 && !adding && (
          <Empty title="Nothing tracked yet">
            <p className="small muted">The agent adds the merge requests, tickets and docs it creates or follows, and a goal its merge request. You can add one too.</p>
          </Empty>
        )}
        {GROUPS.map((g) => {
          const list = items.filter((i) => i.status === g.status);
          if (!list.length) return null;
          const open = !!q || !!shown[g.status];
          return (
            <section key={g.status} className="tracked" aria-label={g.label}>
              <h3>
                <button type="button" aria-expanded={open} disabled={!!q} onClick={() => setShown((s) => ({ ...s, [g.status]: !s[g.status] }))}>
                  {g.label} ({list.length})
                  {!q && <IconChevronRight size={13} className={cls("goal-chev", open && "is-open")} />}
                </button>
              </h3>
              {open && (
                <ul>
                  {list.map((it) => (
                    <Item key={it.url} it={it} now={now} onStatus={(s) => act(api.track(id, { url: it.url, status: s }))} onRemove={() => act(api.untrack(id, it.url))} />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function Item({ it, now, onStatus, onRemove }: { it: TrackerItem; now: number; onStatus: (s: TrackStatus) => void; onRemove: () => void }) {
  const { state, actions } = useStore();
  const { itemId, sessionId, runId } = it;
  return (
    <li>
      <div className="tracked-head">
        <a className="grow" href={it.url} target="_blank" rel="noreferrer">
          {it.title}
        </a>
        <span className="small muted">{relTime(it.updated, now)}</span>
      </div>
      <div className="tracked-sub small muted">
        <span className="grow">
          {it.kind}
          {it.note && ` · ${it.note}`}
          {runId && state.runs[runId] ? (
            <>
              {" · "}
              <button type="button" className="link-btn inline" onClick={() => actions.openRun(runId)}>
                Goal
              </button>
            </>
          ) : (
            itemId &&
            sessionId && (
              <>
                {" · "}
                <button type="button" className="link-btn inline" aria-label={`Show ${it.title} in its conversation`} onClick={() => actions.jumpToItem(state.sessions[sessionId]?.personaId ?? state.selectedPersonaId!, itemId, sessionId)}>
                  Conversation
                </button>
              </>
            )
          )}
        </span>
        {/* Seldom needed, as the agent and the goals keep it current: there on hover and with the keyboard. */}
        <span className="tracked-acts">
          <select aria-label={`Status of ${it.title}`} value={it.status} onChange={(e) => onStatus(e.target.value as TrackStatus)}>
            {GROUPS.map((g) => (
              <option key={g.status} value={g.status}>
                {g.label}
              </option>
            ))}
          </select>
          <button type="button" className="icon-btn sm" onClick={onRemove} title="Remove" aria-label={`Remove ${it.title} from the tracker`}>
            <IconX size={13} />
          </button>
        </span>
      </div>
    </li>
  );
}

function AddItem({ personaId, onDone }: { personaId: string; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    try {
      await api.track(personaId, { url: url.trim(), title: title.trim() || undefined, kind: kind.trim() || undefined });
      onDone();
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input className="input" aria-label="URL" placeholder="https://gitlab.example.com/team/app/-/merge_requests/12" value={url} onChange={(e) => setUrl(e.target.value)} autoFocus />
      <input className="input" aria-label="Title" placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
      <input className="input" aria-label="Kind" placeholder="mr, ticket, doc…" value={kind} onChange={(e) => setKind(e.target.value)} />
      {error && <span className="field-error">{error}</span>}
      <div className="row gap end">
        <button type="submit" className="btn sm primary">
          Add
        </button>
        <button type="button" className="btn sm" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
