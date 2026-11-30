import { useEffect, useState, type ReactNode } from "react";
import type { Mention, MentionCandidate } from "@ph/shared";
import { fuzzyScore } from "@ph/shared";
import { api } from "../api";
import { cls } from "../util";
import { shortName } from "../mentions";
export { addMention, insertMention, mentionQuery, shortName } from "../mentions";
import { IconFile, IconFolder, IconMessage, IconX } from "./icons";

function Icon({ kind }: { kind: Mention["kind"] }) {
  return kind === "folder" ? <IconFolder size={14} /> : kind === "conversation" ? <IconMessage size={14} /> : <IconFile size={14} />;
}

/** The matched characters of `text` in bold. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const at = new Set(fuzzyScore(query, text)?.at ?? []);
  if (!at.size) return <>{text}</>;
  const out: ReactNode[] = [];
  let run = "";
  let bold = false;
  for (let i = 0; i <= text.length; i++) {
    const b = at.has(i);
    if (i === text.length || b !== bold) {
      if (run) out.push(bold ? <strong key={i}>{run}</strong> : run);
      run = "";
      bold = b;
    }
    if (i < text.length) run += text[i];
  }
  return <>{out}</>;
}

export function MentionChip({ m, onRemove }: { m: Mention; onRemove?: () => void }) {
  const title = m.kind === "conversation" ? `Conversation “${m.label}”` : m.path;
  return (
    <span className="att-chip mention-chip" title={title}>
      <Icon kind={m.kind} />
      <span className={cls(m.kind !== "conversation" && "mono")}>{shortName(m)}</span>
      {onRemove && (
        <button type="button" className="icon-btn sm" aria-label={`Remove ${shortName(m)}`} onClick={onRemove}>
          <IconX size={12} />
        </button>
      )}
    </span>
  );
}

/** Candidates for `query`, fetched as the user types (the server walks the folders and keeps the list briefly). */
export function useMentionCandidates(personaId: string, sessionId: string | null, query: string | null): MentionCandidate[] {
  const [list, setList] = useState<MentionCandidate[]>([]);
  useEffect(() => {
    if (query === null) {
      setList([]);
      return;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      api.mentions(personaId, query, sessionId ?? undefined).then(
        (l) => alive && setList(l),
        () => alive && setList([]),
      );
    }, 60);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [personaId, sessionId, query]);
  return list;
}

const GROUPS: { kind: Mention["kind"]; title: string }[] = [
  { kind: "file", title: "Files" },
  { kind: "folder", title: "Folders" },
  { kind: "conversation", title: "Conversations" },
];

export function MentionMenu({ id, list, query, active, onHover, onPick }: { id: string; list: MentionCandidate[]; query: string; active: number; onHover: (i: number) => void; onPick: (m: MentionCandidate) => void }) {
  return (
    <div className="popover command-menu mention-menu" role="listbox" id={id} aria-label="Mention a file, folder or conversation">
      {GROUPS.map((g) => {
        const items = list.filter((c) => c.kind === g.kind);
        if (!items.length) return null;
        return (
          <div key={g.kind}>
            <div className="menu-group">{g.title}</div>
            {items.map((c) => {
              const i = list.indexOf(c);
              return (
                <button
                  key={`${c.kind}:${c.path ?? c.id}`}
                  id={`${id}-o${i}`}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  className={cls("command-opt menu-btn", i === active && "is-active")}
                  onMouseEnter={() => onHover(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPick(c)}
                >
                  <span className="mention-icon">
                    <Icon kind={c.kind} />
                  </span>
                  <span className={cls("grow", c.kind !== "conversation" && "mono")}>
                    <Highlight text={c.label} query={query} />
                  </span>
                  {c.detail && <span className="small muted">{new Date(c.detail).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>}
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
