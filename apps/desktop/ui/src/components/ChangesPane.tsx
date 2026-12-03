import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { RUN_LIVE, type ChangedFile, type ChangeLine, type ChangesScope, type TrackedChanges, type TrackedFile } from "@ph/shared";
import { api, remoteHost } from "../api";
import { desktop } from "../desktop";
import { hostCandidates } from "../editor-path";
import { composeMessage, diffQuote, type DraftQuote } from "../quote";
import { shownRun, shownSessionId, useSelectedPersona, useStore } from "../store";
import { cls, errorMessage, isEditableTarget } from "../util";
import { PaneHead } from "./Cards";
import { IconCheck, IconChevronDown, IconChevronRight, IconExternal, IconPlus, IconX } from "./icons";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Kbd, Spinner } from "./ui";

const FOLD_OVER = 600; // lines; longer files start folded

export function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="change-counts">
      {additions > 0 && <span className="change-add">+{additions}</span>}
      {additions > 0 && deletions > 0 && " "}
      {deletions > 0 && <span className="change-del">−{deletions}</span>}
    </span>
  );
}

/** What differs in the middle of a line, marked; the rest of the line stays plain. */
function marked(text: string, other: string | undefined): ReactNode {
  if (other === undefined || text.length > 2000 || other.length > 2000) return text;
  let start = 0;
  while (start < text.length && start < other.length && text[start] === other[start]) start++;
  let end = 0;
  while (end < text.length - start && end < other.length - start && text[text.length - 1 - end] === other[other.length - 1 - end]) end++;
  const mid = text.slice(start, text.length - end);
  // A line that changed throughout is clearer unmarked.
  if (!mid || start + end < 4) return text;
  return (
    <>
      {text.slice(0, start)}
      <span className="change-word">{mid}</span>
      {text.slice(text.length - end)}
    </>
  );
}

/** Pairs each removed line with the added line in the same place, where a run replaced as many as it added. */
function partners(lines: ChangeLine[]): Map<number, string> {
  const out = new Map<number, string>();
  for (let i = 0; i < lines.length; ) {
    if (lines[i]!.kind !== "del") {
      i++;
      continue;
    }
    let d = i;
    while (lines[d]?.kind === "del") d++;
    let a = d;
    while (lines[a]?.kind === "add") a++;
    if (d - i === a - d)
      for (let k = 0; k < d - i; k++) {
        out.set(i + k, lines[d + k]!.text);
        out.set(d + k, lines[i + k]!.text);
      }
    i = a;
  }
  return out;
}

/** Lines being picked for a new comment: pressed on `from`, dragged to `to`, in one hunk. */
type Pick = { path: string; hunk: number; from: number; to: number };

/** What the diff's rows need to take comments. */
type Commenting = {
  note: string; // when a comment is sent
  comments: DraftQuote[];
  pick: Pick | null;
  onPick: (p: Pick | null) => void;
  onAdd: (p: Pick) => void;
  onReply: (id: string, reply: string) => void;
  onRemove: (id: string) => void;
};

const inRange = (i: number, a: number, b: number) => i >= Math.min(a, b) && i <= Math.max(a, b);

function Hunk({ hunk, path, index, c, head, focused, label }: { hunk: ChangedFile["hunks"][number]; path: string; index: number; c: Commenting; head?: ReactNode; focused?: boolean; label?: string }) {
  const pair = partners(hunk.lines);
  const mine = c.comments.filter((q) => q.on!.path === path && q.on!.hunk === index);
  const picking = c.pick?.path === path && c.pick.hunk === index ? c.pick : null;
  return (
    <>
      <div className={cls("change-row change-hunk", focused && "is-focused")} data-hunk={label}>
        <span className="change-gutter" />
        <span className="change-no" />
        <span className="change-no" />
        <span className="change-text">{hunk.header}</span>
        {head}
      </div>
      {hunk.lines.map((l, i) => (
        <div key={i}>
          <div
            className={cls(
              "change-row",
              l.kind === "add" && "is-add",
              l.kind === "del" && "is-del",
              (mine.some((q) => inRange(i, q.on!.from, q.on!.to)) || (picking && inRange(i, picking.from, picking.to))) && "is-commented",
            )}
            onMouseEnter={() => picking && c.onPick({ ...picking, to: i })}
          >
            <span className="change-gutter">
              <button
                type="button"
                className="change-add-comment"
                aria-label={`Comment on line ${l.new ?? l.old} of ${path}`}
                title="Comment on this line (drag for several)"
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  c.onPick({ path, hunk: index, from: i, to: i });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    c.onAdd({ path, hunk: index, from: i, to: i });
                  }
                }}
              >
                <IconPlus size={12} />
              </button>
            </span>
            <span className="change-no">{l.old}</span>
            <span className="change-no">{l.new}</span>
            <span className="sr-only">{l.kind === "add" ? "added" : l.kind === "del" ? "removed" : ""}</span>
            <span className="change-text">{marked(l.text, pair.get(i))}</span>
          </div>
          {mine
            .filter((q) => q.on!.to === i)
            .map((q) => (
              <CommentBox key={q.id} quote={q} note={c.note} onReply={(r) => c.onReply(q.id, r)} onRemove={() => c.onRemove(q.id)} />
            ))}
        </div>
      ))}
    </>
  );
}

/** A comment under the lines it is about. It waits in the draft until that is sent. */
function CommentBox({ quote, note, onReply, onRemove }: { quote: DraftQuote; note: string; onReply: (r: string) => void; onRemove: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const where = quote.on!.label;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [quote.reply]);
  // A new comment gets the cursor.
  useEffect(() => {
    if (!quote.reply) ref.current?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="change-comment">
      <textarea
        ref={ref}
        rows={2}
        value={quote.reply}
        aria-label={`Your comment on ${where}`}
        placeholder="Your comment…"
        onChange={(e) => onReply(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !quote.reply.trim()) onRemove();
        }}
        // A comment left empty is dropped.
        onBlur={() => !quote.reply.trim() && onRemove()}
        spellCheck
      />
      <div className="change-comment-foot">
        <span className="small muted">{note}</span>
        <button type="button" className="icon-btn sm" aria-label={`Remove the comment on ${where}`} onMouseDown={(e) => e.preventDefault()} onClick={onRemove}>
          <IconX size={14} />
        </button>
      </div>
    </div>
  );
}

function FileChanges({ file, c, onOpen }: { file: ChangedFile; c: Commenting; onOpen?: (file: ChangedFile) => void }) {
  const [open, setOpen] = useState(file.additions + file.deletions <= FOLD_OVER || c.comments.some((q) => q.on!.path === file.path));
  return (
    <section className="change-file">
      <div className="change-head-row">
        <button type="button" className="change-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          <span className="change-path" title={file.path}>
            {file.oldPath && `${file.oldPath} → `}
            {file.path}
          </span>
          {file.status === "added" && <span className="muted small">new</span>}
          {file.status === "deleted" && <span className="muted small">deleted</span>}
          <Counts additions={file.additions} deletions={file.deletions} />
        </button>
        {onOpen && file.status !== "deleted" && !file.binary && (
          <button type="button" className="icon-btn sm change-open" aria-label={`Open ${file.path} in your editor`} title="Open in your editor" onClick={() => onOpen(file)}>
            <IconExternal size={13} />
          </button>
        )}
      </div>
      {open && (
        <div className="change-code">
          {file.binary && <p className="small muted change-note">Binary file; nothing to show.</p>}
          {file.hunks.map((h, i) => (
            <Hunk key={i} hunk={h} path={file.path} index={i} c={c} />
          ))}
          {file.truncated && <p className="small muted change-note">Too long to show in full.</p>}
          {!file.binary && !file.hunks.length && <p className="small muted change-note">Only its permissions or name changed.</p>}
        </div>
      )}
    </section>
  );
}

type Choice = "turn" | "conversation" | { diff: string };

/** "payments-api/config/pool.ts": the path from the persona folder that holds it, named as the folder is. */
export function shortPath(p: string, folders: { mountPath: string }[]): string {
  const f = [...folders].sort((a, b) => b.mountPath.length - a.mountPath.length).find((x) => p === x.mountPath || p.startsWith(`${x.mountPath.replace(/\/$/, "")}/`));
  if (!f) return p;
  const name = f.mountPath.replace(/\/$/, "").split("/").pop() ?? "";
  return `${name}${p.slice(f.mountPath.replace(/\/$/, "").length)}`;
}
const TRACKED = (c: Choice): c is ChangesScope => typeof c === "string";

/** One changed file against its copy, with Keep and Undo for the file and each hunk. */
function TrackedFileView({
  file,
  c,
  focused,
  busy,
  onKeep,
  onUndo,
  onOpen,
}: {
  file: TrackedFile;
  c: Commenting;
  focused: number | null; // the hunk with keyboard focus
  busy: boolean;
  onKeep: (hunk?: number) => void;
  onUndo: (hunk?: number) => void;
  onOpen?: () => void;
}) {
  const folders = useSelectedPersona()?.folders ?? [];
  const [open, setOpen] = useState(!file.kept && file.additions + file.deletions <= FOLD_OVER);
  useEffect(() => {
    if (focused !== null) setOpen(true);
  }, [focused]);
  const allKept = file.kept || (file.hunks.length > 0 && file.hunks.every((h) => h.kept));
  return (
    <section className={cls("change-file", allKept && "is-kept")}>
      <div className="change-head-row">
        <button type="button" className="change-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          {allKept && <IconCheck size={13} className="kept-mark" aria-label="Kept" />}
          <span className="change-path" title={file.path}>
            {shortPath(file.path, folders)}
          </span>
          {file.status === "added" && <span className="muted small">new</span>}
          {file.status === "deleted" && <span className="muted small">deleted</span>}
          {allKept ? <span className="muted small">kept</span> : <Counts additions={file.additions} deletions={file.deletions} />}
        </button>
        {onOpen && file.status !== "deleted" && (
          <button type="button" className="icon-btn sm change-open" aria-label={`Open ${file.path} in your editor`} title="Open in your editor" onClick={onOpen}>
            <IconExternal size={13} />
          </button>
        )}
        {file.restorable && (
          <button type="button" className="link-btn small muted-link" disabled={busy} onClick={() => onUndo()} aria-label={`Undo all changes to ${file.path}`}>
            Undo file
          </button>
        )}
        {!allKept && (
          <button type="button" className="link-btn small" disabled={busy} onClick={() => onKeep()} aria-label={`Keep ${file.path} as it is`}>
            Keep file
          </button>
        )}
      </div>
      {open && (
        <div className="change-code">
          {!file.restorable && <p className="small muted change-note">A command changed this file and Swan had no copy of it, so it can't be undone.</p>}
          {file.restorable && file.binary && <p className="small muted change-note">Binary or too large to show; Undo file puts it back as it was.</p>}
          {file.hunks.map((h, i) =>
            h.kept && !file.kept ? (
              <p key={i} className="small muted change-note change-kept-hunk">
                <IconCheck size={12} /> Kept {h.header.replace(/ @@.*/, " @@")}
              </p>
            ) : (
              <Hunk
                key={i}
                hunk={h}
                path={file.path}
                index={i}
                c={c}
                focused={focused === i}
                label={`${file.path}#${i}`}
                head={
                  !file.kept && (
                    <span className="hunk-actions">
                      <button type="button" className="btn ghost sm" disabled={busy} onClick={() => onUndo(i)}>
                        Undo
                      </button>
                      <button type="button" className="btn sm" disabled={busy} onClick={() => onKeep(i)}>
                        Keep
                      </button>
                    </span>
                  )
                }
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}

/** What the agent changed since the latest message (or in the whole conversation), from Swan's own copies. */
function TrackedView({
  sessionId,
  scope,
  c,
  canOpen,
  openFile,
  onData,
}: {
  sessionId: string;
  scope: ChangesScope;
  c: Commenting;
  canOpen: boolean;
  openFile: (path: string) => void;
  onData: (d: TrackedChanges | null) => void;
}) {
  const { state, actions } = useStore();
  const rev = state.changesRev[sessionId] ?? 0;
  const folders = useSelectedPersona()?.folders ?? [];
  const [tick, setTick] = useState(0);
  const loaded = useLoad(() => api.changes(sessionId, scope), [sessionId, scope, rev, tick]);
  const data = loaded.data?.scope === scope ? loaded.data : undefined;
  onData(data ?? null);
  const [busy, setBusy] = useState(false);
  const [focus, setFocus] = useState<{ file: number; hunk: number } | null>(null);
  const files = data?.files ?? [];
  const open = files.filter((f) => !f.kept);
  const adds = open.reduce((n, f) => n + f.additions, 0);
  const dels = open.reduce((n, f) => n + f.deletions, 0);

  const act = async (fn: () => Promise<unknown>, what: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      actions.toast("warn", files.reduce((msg, f) => msg.split(f.path).join(shortPath(f.path, folders)), errorMessage(e)), what);
    } finally {
      setBusy(false);
      setTick((t) => t + 1);
    }
  };
  const keep = (f: TrackedFile, hunk?: number) => act(() => api.keepChanges(sessionId, [f.path], scope, hunk), "Keep");
  const undo = (f: TrackedFile, hunk?: number) => act(() => api.undoChanges(sessionId, [{ path: f.path, hash: f.hash }], scope, hunk), "Undo");
  const undoAll = () =>
    act(async () => {
      const r = await api.undoChanges(sessionId, open.filter((f) => f.restorable).map((f) => ({ path: f.path, hash: f.hash })), scope);
      if (r.refused.length) actions.toast("warn", `${r.refused.length} not undone: ${r.refused.map((x) => x.reason).join(" ")}`, "Undo all");
    }, "Undo all");
  const keepAll = () => act(() => api.keepChanges(sessionId, open.map((f) => f.path), scope), "Keep all");

  // Y keeps and U undoes the focused hunk; ↓ / ↑ move between hunks.
  const ref = useRef<HTMLDivElement>(null);
  const hunks = files.flatMap((f, fi) => (f.kept ? [] : f.hunks.flatMap((h, hi) => (h.kept ? [] : [{ file: fi, hunk: hi }]))));
  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
    const at = focus ? hunks.findIndex((h) => h.file === focus.file && h.hunk === focus.hunk) : -1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "j" || e.key === "k") {
      if (!hunks.length) return;
      e.preventDefault();
      const next = hunks[Math.max(0, Math.min(hunks.length - 1, at + (e.key === "ArrowDown" || e.key === "j" ? 1 : -1)))]!;
      setFocus(next);
      window.setTimeout(() => ref.current?.querySelector(`[data-hunk="${CSS.escape(`${files[next.file]!.path}#${next.hunk}`)}"]`)?.scrollIntoView({ block: "nearest" }), 0);
    } else if ((e.key === "y" || e.key === "u") && focus && at >= 0 && !busy) {
      e.preventDefault();
      const f = files[focus.file]!;
      void (e.key === "y" ? keep(f, focus.hunk) : undo(f, focus.hunk));
    }
  };

  if (loaded.error) return <p className="foot-error">{loaded.error}</p>;
  if (!data) return <Spinner />;
  return (
    <div ref={ref} className="tracked" tabIndex={-1} onKeyDown={onKey} aria-label="Changed files; Y keeps and U undoes a change, arrows move between changes">
      <div className="tracked-bar">
        <span className="muted small">
          {files.length ? (
            <>
              {files.length} {files.length === 1 ? "file" : "files"} {open.length ? <Counts additions={adds} deletions={dels} /> : "· all kept"}
            </>
          ) : scope === "turn" ? (
            "No file changes in the latest turn"
          ) : (
            "No file changes in this conversation"
          )}
        </span>
        <span className="grow" />
        {open.some((f) => f.restorable) && (
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void undoAll()}>
            Undo all
          </button>
        )}
        {open.length > 0 && (
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => void keepAll()}>
            Keep all
          </button>
        )}
      </div>
      {(data.commands > 0 || data.partial) && (
        <p className="small muted change-note tracked-note">
          {data.commands > 0 && `${data.commands} ${data.commands === 1 ? "command" : "commands"} ran: what they did outside these files can't be undone.`}
          {data.partial && " A folder has too many files to watch in full, so some changes made by commands may be missing."}
        </p>
      )}
      {files.map((f, fi) => (
        <TrackedFileView
          key={f.path}
          file={f}
          c={c}
          busy={busy}
          focused={focus?.file === fi ? focus.hunk : null}
          onKeep={(h) => void keep(f, h)}
          onUndo={(h) => void undo(f, h)}
          onOpen={canOpen ? () => openFile(f.path) : undefined}
        />
      ))}
      {files.some((f) => !f.kept) && (
        <p className="small muted tracked-keys">
          <Kbd>Y</Kbd> keep · <Kbd>U</Kbd> undo · <Kbd>↓</Kbd>/<Kbd>↑</Kbd> next and previous change · comments go with your next message
        </p>
      )}
    </div>
  );
}

/**
 * What changed: the files the agent touched, against Swan's copies (this turn, or the whole
 * conversation), with Keep and Undo; and the diffs the agent chose to show, newest first.
 */
export function ChangesPane({ onClose }: { onClose: () => void }) {
  const persona = useSelectedPersona();
  const { state, actions } = useStore();
  const run = shownRun(state);
  const id = shownSessionId(state) ?? "";
  const [picked, setPicked] = useState<Choice | null>(null);
  const rev = state.changesRev[id] ?? 0;
  const list = useLoad(() => (id ? api.diffs(id) : Promise.resolve([])), [id, rev]);
  const diffs = list.data;
  const writable = !!persona?.folders.some((f) => f.mode === "rw");
  // With no writable folder there is nothing of Swan's own to show: the agent's newest diff opens.
  // A run has no turns, only what it changed.
  const choice: Choice = picked ?? ((writable && !run) || !diffs?.length ? "turn" : { diff: diffs[0]!.id });
  const current = !TRACKED(choice) ? diffs?.find((d) => d.id === choice.diff) : undefined;
  const loaded = useLoad(() => (current ? api.diff(id, current.id) : Promise.resolve(undefined)), [id, current?.id]);
  const view = loaded.data?.id === current?.id ? loaded.data : undefined;
  const error = list.error ?? (current ? loaded.error : null);
  useEffect(() => setPicked(null), [id]);

  // A file opens in the editor chosen in Appearance, on this Mac only (a remote Swan's files are elsewhere).
  const bridge = desktop();
  const canOpen = !!bridge && !remoteHost() && !!persona?.folders.length;
  const openAt = async (path: string, line: number | undefined, cwd?: string) => {
    if (!bridge || !persona) return;
    const ok = await bridge.openInEditor(hostCandidates(path, cwd, persona.folders), line, state.ui.editor).catch(() => false);
    if (!ok) actions.toast("info", `Couldn't find ${path} in ${persona.name}'s folders on this Mac.`);
  };
  const openFile = (f: ChangedFile) => void openAt(f.path, f.hunks[0]?.lines.find((l) => l.new !== undefined)?.new, view?.cwd);

  // Comments wait in the draft with quotes from the conversation, and go with the next message; a run's are sent from here.
  const draft = run ? `run:${run.id}` : persona?.id;
  const quotes = state.quotes[draft ?? ""] ?? [];
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const setQuotes = (q: DraftQuote[]) => {
    quotesRef.current = q;
    if (draft) actions.setQuotes(draft, q);
  };
  const [sending, setSending] = useState(false);
  const send = async () => {
    setSending(true);
    // One by one: each fits, and one that can't be sent stays.
    for (const q of quotes) {
      if (!(await actions.commentOnRun(run!.id, composeMessage([q], "")))) break;
      setQuotes(quotesRef.current.filter((x) => x.id !== q.id));
    }
    setSending(false);
  };
  const diffKey = TRACKED(choice) ? `tracked:${choice}` : (view?.id ?? "");
  const [pick, setPick] = useState<Pick | null>(null);
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const trackedRef = useRef<TrackedChanges | null>(null);
  const linesRef = useRef<(p: Pick) => ChangeLine[] | undefined>(() => undefined);
  linesRef.current = (p) => (TRACKED(choice) ? trackedRef.current : view)?.files.find((f) => f.path === p.path)?.hunks[p.hunk]?.lines;
  // Releasing the mouse anywhere ends the pick and opens a comment on those lines; Enter on a line's button does it at once.
  const finish = (p: Pick) => {
    setPick(null);
    const lines = linesRef.current(p);
    if (!lines || !diffKey) return;
    const from = Math.min(p.from, p.to);
    const to = Math.max(p.from, p.to);
    const { label, text } = diffQuote(p.path, lines.slice(from, to + 1));
    setQuotes([...quotesRef.current, { id: crypto.randomUUID(), text, reply: "", on: { diffId: diffKey, path: p.path, hunk: p.hunk, from, to, label } }]);
  };
  useEffect(() => {
    if (!pick) return;
    const up = () => pickRef.current && finish(pickRef.current);
    document.addEventListener("mouseup", up);
    return () => document.removeEventListener("mouseup", up);
  }, [!!pick]); // eslint-disable-line react-hooks/exhaustive-deps
  const commenting: Commenting = {
    note: run ? "Sent with the button below" : "Sent with your next message",
    comments: quotes.filter((q) => q.on && q.on.diffId === diffKey),
    pick,
    onPick: (p) => setPick(p),
    onAdd: finish,
    onReply: (qid, reply) => setQuotes(quotesRef.current.map((q) => (q.id === qid ? { ...q, reply } : q))),
    onRemove: (qid) => setQuotes(quotesRef.current.filter((q) => q.id !== qid)),
  };
  const value = TRACKED(choice) ? choice : `d:${choice.diff}`;
  return (
    <div className="pane">
      <PaneHead title="Changes" sub={current ? <Counts additions={current.additions} deletions={current.deletions} /> : undefined} onClose={onClose} closeLabel="Close changes">
        <label className="mini-select">
          <span className="sr-only">Compare</span>
          <select value={value} onChange={(e) => setPicked(e.target.value.startsWith("d:") ? { diff: e.target.value.slice(2) } : (e.target.value as ChangesScope))}>
            {!run && <option value="turn">This turn</option>}
            {!run && <option value="conversation">Whole conversation</option>}
            {run && !diffs?.length && <option value="turn">Nothing yet</option>}
            {!!diffs?.length && (
              <optgroup label={run ? "Changes" : "Shown by the agent"}>
                {diffs.map((d) => (
                  <option key={d.id} value={`d:${d.id}`}>
                    {d.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
      </PaneHead>
      <div className="pane-body changes-body">
        {error && <p className="foot-error">{error}</p>}
        {TRACKED(choice) && run ? (
          <Empty title="No changes to show">
            <p className="small muted">{run.goal?.checkout ? "Open them from the goal's page." : "Only goals with a checkout of their own show what they changed."}</p>
          </Empty>
        ) : TRACKED(choice) ? (
          id && (writable || choice === "conversation") ? (
            <TrackedView sessionId={id} scope={choice} c={commenting} canOpen={canOpen} openFile={(p) => void openAt(p, undefined)} onData={(d) => (trackedRef.current = d)} />
          ) : (
            <Empty title="Nothing to compare">
              <p className="small muted">{persona?.name ?? "This persona"} has no folder it can change. Diffs the agent shows you appear under “Shown by the agent”.</p>
            </Empty>
          )
        ) : (
          <>
            {!error && current && !view && <Spinner />}
            {view && <p className="small muted change-command">{view.command}</p>}
            {view?.files.map((f) => (
              <FileChanges key={f.path} file={f} c={commenting} onOpen={canOpen ? openFile : undefined} />
            ))}
          </>
        )}
      </div>
      {run && quotes.length > 0 && (
        <div className="changes-send">
          {/* On a diff that has been read anew since, or of a goal that is over. */}
          {quotes
            .filter((q) => !commenting.comments.includes(q))
            .map((q) => (
              <div key={q.id} className="row gap">
                <span className="grow small muted">
                  {q.on?.label ?? "Earlier changes"}: {q.reply.trim() || "(empty)"}
                </span>
                <button type="button" className="icon-btn sm" aria-label={`Remove the comment on ${q.on?.label ?? "earlier changes"}`} onClick={() => commenting.onRemove(q.id)}>
                  <IconX size={14} />
                </button>
              </div>
            ))}
          <div className="row gap end">
            <span className="grow small muted">{RUN_LIVE.includes(run.status) ? "The agent reads them before its next step." : "Not sent: it is over."}</span>
            {RUN_LIVE.includes(run.status) && (
              <button type="button" className="btn sm primary" disabled={sending} onClick={() => void send()}>
                Send {quotes.length} {quotes.length === 1 ? "comment" : "comments"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
