import { PlanList, usePlanShortcut } from "./Plan";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ChatItem, QueuedMessage as QueuedMessageT, SessionSummary } from "@ph/shared";
import { agentLive, describeTool, runningVerb, type ToolItem } from "../receipts";
import { conversationSession, useSelectedPersona, useStore } from "../store";
import { sessionStatusLine, unreadyCredentials } from "../status";
import { BLOCKS, hiddenBlocks } from "../transcript";
import { cls, isEditableTarget, useNow } from "../util";
import { Composer } from "./Composer";
import { QuoteReply } from "./QuoteReply";
import { FindBar, jumpToPrompt } from "./FindBar";
import { IconArrowRight, IconWarning } from "./icons";
import {
  AgentLine,
  AgentNames,
  AssistantText,
  CredentialBlockedLine,
  Dots,
  HarnessReceipt,
  NoticeLine,
  PersonaName,
  SignInCard,
  Thinking,
  ToolGroup,
  ToolLine,
  UserMessage,
} from "./Items";
import { Spinner } from "./ui";

/** Where each conversation was left: the scroll offset, and how many blocks above were not drawn. */
const scrollMemory = new Map<string, { top: number; atBottom: boolean; hidden: number }>();


const FINISHED = new Set(["done", "error", "denied", "interrupted"]);

export function Conversation() {
  const { state, actions } = useStore();
  usePlanShortcut();
  const persona = useSelectedPersona();
  const pid = persona?.id ?? null;
  const session = conversationSession(state, pid);
  const sid = pid ? state.conversations[pid] : undefined;
  const transcript = sid ? state.transcripts[sid] : undefined;
  const items = useMemo(() => transcript?.items ?? [], [transcript]);
  const error = pid ? state.conversationError[pid] : undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  const oldestPendingId = useMemo(() => {
    for (const it of items) if (it.kind === "tool_call" && it.status === "pending_approval") return it.id;
    return null;
  }, [items]);

  // The same map until a name changes: every tool line reads it.
  const namesRef = useRef<ReadonlyMap<string, string>>(new Map());
  const agentNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const it of items) if (it.kind === "tool_call" && it.agent) m.set(it.agent.id, describeTool(it).target || it.agent.id);
    const old = namesRef.current;
    return m.size === old.size && [...m].every(([k, v]) => old.get(k) === v) ? old : (namesRef.current = m);
  }, [items]);

  // Only the latest blocks are drawn at first; scrolling up, finding or jumping to one draws the rest.
  const blocks = useMemo(() => (sid ? renderItems(items, sid, persona, oldestPendingId) : []), [items, sid, persona, oldestPendingId]);
  const shownId = transcript ? sid : undefined;
  const [win, setWin] = useState<{ sid?: string; hidden: number }>({ hidden: 0 });
  const wanted = win.sid === shownId ? win.hidden : shownId ? startAt(shownId, blocks.length) : 0;
  if (win.sid !== shownId) setWin({ sid: shownId, hidden: wanted });
  const hidden = hiddenBlocks(wanted, blocks.length);
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  const fetching = useRef(false);
  const showEarlier = (n = Infinity) => {
    if (!hidden) {
      // All that this client has is on screen: the server has more.
      if (shownId && transcript?.earlier && !fetching.current) {
        fetching.current = true;
        const el = contentRef.current?.querySelector(".items")?.firstElementChild;
        anchor.current = el && (scrollRef.current?.scrollTop ?? 0) < 1 ? { el, top: el.getBoundingClientRect().top } : null;
        void actions.loadEarlier(shownId).finally(() => (fetching.current = false));
      }
      return;
    }
    const el = contentRef.current?.querySelector(".items")?.firstElementChild;
    // Blocks are added above what is on screen. The browser keeps that in place, even mid smooth scroll,
    // except at the very top, where the layout effect does.
    anchor.current = el && (scrollRef.current?.scrollTop ?? 0) < 1 ? { el, top: el.getBoundingClientRect().top } : null;
    setWin({ sid: shownId, hidden: Math.max(0, hidden - n) });
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const a = anchor.current;
    anchor.current = null;
    if (!el) return;
    if (a?.el.isConnected && !stick.current) el.scrollTop += a.el.getBoundingClientRect().top - a.top;
    if (hidden && el.scrollHeight < el.clientHeight * 2) showEarlier(BLOCKS); // short blocks: fill the view and some to scroll
  }, [hidden, shownId, transcript?.earlier]); // eslint-disable-line react-hooks/exhaustive-deps
  const background = useMemo(
    () => items.filter((it): it is ToolItem => it.kind === "tool_call" && it.name === "agent" && !!it.agent?.background && agentLive(it)),
    [items],
  );
  const [stoppingAll, setStoppingAll] = useState(false);

  // Restore the remembered position when a conversation comes on screen. Positions are saved on scroll.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !shownId) return;
    const mem = scrollMemory.get(shownId);
    if (mem && !mem.atBottom) {
      el.scrollTop = mem.top;
      stick.current = false;
      setAtBottom(false);
    } else {
      el.scrollTop = el.scrollHeight;
      stick.current = true;
      setAtBottom(true);
    }
  }, [shownId]);

  // Stay pinned to the bottom while the reader is there, including when content grows in place (streaming, expanding).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items]);
  useEffect(() => {
    const el = scrollRef.current;
    const inner = contentRef.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    stick.current = bottom;
    if (bottom !== atBottom) setAtBottom(bottom);
    if (shownId) scrollMemory.set(shownId, { top: el.scrollTop, atBottom: bottom, hidden });
    if ((hidden || transcript?.earlier) && el.scrollTop < el.clientHeight * 1.5) showEarlier(BLOCKS);
  };

  // ⌘F finds in the conversation; ⌥↑ / ⌥↓ jump between the messages you sent.
  const [finding, setFinding] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        if (finding) {
          const inp = document.getElementById("find-input") as HTMLInputElement | null;
          inp?.focus();
          inp?.select();
        } else setFinding(true);
        return;
      }
      if (e.altKey && !mod && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        const t = e.target as HTMLElement | null;
        const editing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
        if (editing && !(t instanceof HTMLTextAreaElement && t.id === "composer-input" && !t.value)) return;
        const root = contentRef.current;
        const sc = scrollRef.current;
        const jump = () => !!root && !!sc && jumpToPrompt(root, sc, e.key === "ArrowUp" ? "up" : "down");
        let jumped = jump();
        if (!jumped && hidden && e.key === "ArrowUp") {
          stick.current = false;
          flushSync(() => showEarlier());
          jumped = jump();
        }
        if (jumped) {
          e.preventDefault();
          stick.current = false;
        }
      }
      // The start of the conversation, not of what is drawn.
      if (hidden && (e.key === "Home" || (e.metaKey && e.key === "ArrowUp")) && !isEditableTarget(e.target)) {
        e.preventDefault();
        stick.current = false;
        flushSync(() => showEarlier());
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [finding, hidden, shownId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setFinding(false), [sid]);
  // Finding needs the whole conversation, and so does a message something asks for that isn't drawn.
  const asked = state.rewindAsk;
  useEffect(() => {
    if (finding || (asked && asked.sessionId === sid && !document.getElementById(`item-${asked.itemId}`))) showEarlier();
  }, [finding, asked]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  // "Review" and memory source links.
  const handledApproval = useRef(0);
  useEffect(() => {
    const f = state.focusApproval;
    if (!f || f.seq === handledApproval.current || f.sessionId !== sid) return;
    const el = document.getElementById(`approval-${f.toolUseId}`) ?? document.getElementById(`item-${f.toolUseId}`);
    if (!el) return showEarlier(); // retried once drawn, or when the transcript arrives
    handledApproval.current = f.seq;
    stick.current = false;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.focus({ preventScroll: true });
  }, [state.focusApproval, sid, items, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  const handledItem = useRef(0);
  useEffect(() => {
    const f = state.focusItem;
    if (!f || f.seq === handledItem.current || f.sessionId !== sid) return;
    const el = document.getElementById(`item-${f.itemId}`);
    if (!el) return showEarlier();
    handledItem.current = f.seq;
    stick.current = false;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("flash");
    window.setTimeout(() => el.classList.remove("flash"), 1600);
  }, [state.focusItem, sid, items, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!persona) return null;

  // Working, streaming and approvals are shown in the transcript; the line above the composer is for other states.
  const statusRaw = items.length === 0 && session?.status === "stopped" ? null : sessionStatusLine(session);
  const status = session?.status === "running" || session?.status === "starting" ? null : statusRaw;
  const backgroundText =
    background.length === 0
      ? null
      : background.length === 1
        ? `1 agent working in the background: ${describeTool(background[0]).target}`
        : `${background.length} agents working in the background`;
  const unready = unreadyCredentials(state, persona);

  let body: ReactNode;
  if (error && !transcript) {
    body = (
      <div className="convo-state" role="alert">
        <p>
          <strong>Could not open the conversation.</strong> {error}
        </p>
        <button type="button" className="btn" onClick={() => void actions.loadConversation(persona.id)}>
          Try again
        </button>
      </div>
    );
  } else if (!transcript) {
    body = (
      <div className="convo-state">
        <Spinner size={14} /> Opening the conversation…
      </div>
    );
  } else if (items.length === 0) {
    body = (
      <div className="convo-state">
        <p>What should {persona.name} work on?</p>
      </div>
    );
  } else {
    body = hidden ? blocks.slice(hidden) : blocks;
  }

  return (
    <div
      className="convo"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) actions.addAttachments(persona.id, files);
      }}
    >
      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <span>Drop files to attach them to your next message</span>
        </div>
      )}
      {finding && (
        <FindBar
          root={contentRef}
          scroller={scrollRef}
          onClose={() => {
            setFinding(false);
            document.getElementById("composer-input")?.focus();
          }}
        />
      )}
      <QuoteReply
        scrollRef={scrollRef}
        onQuote={(text) => actions.setQuotes(persona.id, [...(actions.getState().quotes[persona.id] ?? []), { id: crypto.randomUUID(), text, reply: "" }])}
      />
      <div className="convo-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="column" ref={contentRef}>
          {/* The header names the persona; the heading is for screen readers only. */}
          <h1 className="sr-only">{persona.name}</h1>
          {persona.errors.length > 0 && (
            <div className="line-banner warn" role="status">
              <IconWarning size={16} />
              <span>
                <strong>This persona cannot start:</strong> {persona.errors[0]}
                {persona.errors.length > 1 && ` (and ${persona.errors.length - 1} more)`}
              </span>
              <button type="button" className="btn sm" onClick={() => actions.openSettings()}>
                Open Settings
              </button>
            </div>
          )}
          {unready.missing.length + unready.signIn.length > 0 && (
            <div className="line-banner warn" role="status">
              <IconWarning size={16} />
              <span>
                {unready.missing.length > 0 && (
                  <>
                    No value for <span className="mono">{unready.missing.join(", ")}</span>.{" "}
                  </>
                )}
                {unready.signIn.length > 0 && (
                  <>
                    <span className="mono">{unready.signIn.join(", ")}</span> {unready.signIn.length > 1 ? "need" : "needs"} a sign-in.{" "}
                  </>
                )}
                Requests that need {unready.missing.length + unready.signIn.length > 1 ? "them" : "it"} go out without the credential.
              </span>
              <button type="button" className="btn sm" onClick={actions.openSwanSettings}>
                Open connections
              </button>
            </div>
          )}
          <div className={cls("items", transcript?.source === "stale" && "is-stale")}>
            <PersonaName.Provider value={persona.name}>
            <AgentNames.Provider value={agentNames}>
              {body}
              <WorkingLine session={session} items={items} />
              {sid && session?.pending?.map((q) => <QueuedMessage key={q.id} q={q} sessionId={sid} />)}
            </AgentNames.Provider>
            </PersonaName.Provider>
          </div>
        </div>
      </div>
      <div className="column composer-wrap">
        {!atBottom && (
          <button type="button" className="jump-latest" onClick={jumpToLatest}>
            Jump to latest <IconArrowRight size={13} className="rot90" />
          </button>
        )}
        {(status || backgroundText) && (
          <div className="session-status" role="status" aria-live="polite">
            {status && <span className={`tone-${status.tone}`}>{status.text}</span>}
            {backgroundText && sid && (
              <>
                <span className="tone-muted">
                  {status ? " · " : ""}
                  {backgroundText}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  aria-label="Stop all background agents"
                  disabled={stoppingAll}
                  onClick={async () => {
                    setStoppingAll(true);
                    await actions.stopAgent(sid, "all");
                    setStoppingAll(false);
                  }}
                >
                  {stoppingAll ? "Stopping…" : "Stop all"}
                </button>
              </>
            )}
          </div>
        )}
        <PlanList session={session} />
        <Composer persona={persona} session={session} sessionId={sid ?? null} />
      </div>
    </div>
  );
}

/** Blocks to leave out when a conversation opens: as it was left, or all but the latest. */
function startAt(sid: string, total: number): number {
  const mem = scrollMemory.get(sid);
  return mem && !mem.atBottom ? mem.hidden : Math.max(0, total - BLOCKS);
}

/** Items as the conversation shows them: tool calls grouped, sub-agents' calls under their agent. Also a run's page. */
export function renderItems(all: ChatItem[], sid: string, persona: Parameters<typeof ToolLine>[0]["persona"], oldestPendingId: string | null) {
  // Sub-agent calls (parentId) leave the main flow and render under their agent line.
  const childrenOf = new Map<string, ToolItem[]>();
  const items: ChatItem[] = [];
  for (const it of all) {
    if (it.kind === "tool_call" && it.parentId) {
      const list = childrenOf.get(it.parentId) ?? [];
      list.push(it as ToolItem);
      childrenOf.set(it.parentId, list);
    } else items.push(it);
  }
  const out: ReactNode[] = [];
  let i = 0;
  while (i < items.length) {
    const it = items[i];
    if (it.kind === "tool_call") {
      const run: ToolItem[] = [];
      while (i < items.length && items[i].kind === "tool_call") run.push(items[i++] as ToolItem);
      // A sub-agent that asked or runs in the background keeps its line, even once its call has returned.
      const settled = (t: ToolItem) =>
        FINISHED.has(t.status) && !(t.name === "agent" && agentLive(t)) && !(childrenOf.get(t.id) ?? []).some((c) => !FINISHED.has(c.status));
      // Calls fold into one live line as they run and finish; decisions and agents at work keep their own lines.
      // An answered question stays in view: it is part of the conversation.
      const groupable = (t: ToolItem) => t.name !== "ask_user" && (settled(t) || (t.status === "running" && t.name !== "agent"));
      const grouped = run.filter(groupable);
      const rest = grouped.length >= 2 ? run.filter((t) => !groupable(t)) : run;
      if (grouped.length >= 2) out.push(<ToolGroup key={`g-${grouped[0].id}`} items={grouped} sessionId={sid} persona={persona} childrenOf={childrenOf} />);
      for (const t of rest)
        out.push(
          t.name === "agent" ? (
            <AgentLine
              key={t.id}
              item={t}
              sessionId={sid}
              persona={persona}
              subItems={childrenOf.get(t.id) ?? []}
              nested={(childrenOf.get(t.id) ?? []).flatMap((c) => (c.name === "agent" ? (childrenOf.get(c.id) ?? []) : []))}
              oldestPendingId={oldestPendingId}
            />
          ) : (
            <ToolLine key={t.id} item={t} sessionId={sid} persona={persona} promptOpen={t.id === oldestPendingId} />
          ),
        );
      continue;
    }
    const next = items[i + 1];
    switch (it.kind) {
      case "user":
        out.push(<UserMessage key={it.id} item={it} sessionId={sid} />);
        break;
      case "assistant_text":
        out.push(<AssistantText key={it.id} item={it} />);
        break;
      case "thinking":
        out.push(<Thinking key={it.id} item={it} endTs={next?.ts ?? null} />);
        break;
      case "notice":
        out.push(<NoticeLine key={it.id} item={it} />);
        break;
      case "receipt":
        out.push(<HarnessReceipt key={it.id} item={it} />);
        break;
      case "sign_in":
        out.push(<SignInCard key={it.id} item={it} />);
        break;
      case "credential_blocked":
        out.push(<CredentialBlockedLine key={it.id} item={it} persona={persona} />);
        break;
    }
    i++;
  }
  return out;
}

/** One muted line while the model works and nothing streams: "Working… 14s" or "Running npm test…". */
function WorkingLine({ session, items }: { session: SessionSummary | null; items: ChatItem[] }) {
  const now = useNow(session?.status === "running" || session?.status === "starting" ? 1000 : 3_600_000);
  const names = useContext(AgentNames);
  if (!session || (session.status !== "running" && session.status !== "starting")) return null;
  const last = items[items.length - 1];
  if (last && (last.kind === "assistant_text" || last.kind === "thinking") && last.streaming) return null;
  let text = session.status === "starting" ? session.statusDetail || "Starting the sandbox" : "Working";
  let tool: string | null = null;
  let ownCall = false;
  // Background agents and waiting questions are not what the parent is doing now.
  const background = new Set<string>();
  for (const it of items) if (it.kind === "tool_call" && it.agent?.background) background.add(it.id);
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (
      it.kind === "tool_call" &&
      it.status === "running" &&
      it.name !== "ask_parent" &&
      !background.has(it.id) &&
      !(it.parentId && background.has(it.parentId))
    ) {
      const d = describeTool(it, names);
      tool = d.label ?? `${runningVerb(d.verb) === d.verb ? "Running" : runningVerb(d.verb)} ${d.target}`.trim();
      // A call of the conversation's own shows on its line above; one inside a sub-agent is folded away.
      ownCall = !it.parentId;
      break;
    }
    if (it.kind === "user") break;
  }
  let since: string | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user") {
      since = items[i].ts;
      break;
    }
  }
  // The model's own account of what it is doing leads;
  // the running command follows it.
  const intent = session.status === "running" ? session.intent : undefined;
  if (intent) text = intent;
  else if (tool && !ownCall) text = tool;
  const secs = since ? Math.max(0, Math.round((now - Date.parse(since)) / 1000)) : null;
  return (
    <div className="working" role="status" aria-live="off">
      <span className="glyph tone-accent working-glyph" aria-hidden="true">
        ✻
      </span>
      <span className="shimmer working-text">
        {text}
        <Dots />
      </span>
      {intent && tool && <span className="line-meta working-tool">· {tool}</span>}
      {secs !== null && <span className="line-meta">{secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`}</span>}
    </div>
  );
}

/** A message sent while the agent worked: dimmed until it is read, and editable or removable until then. */
function QueuedMessage({ q, sessionId }: { q: QueuedMessageT; sessionId: string }) {
  const { actions } = useStore();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(q.text);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (busy) return;
    if (text.trim() === q.text) return setEditing(false);
    setBusy(true);
    const ok = text.trim() ? await actions.editQueued(sessionId, q.id, text) : await actions.removeQueued(sessionId, q.id);
    setBusy(false);
    if (ok) setEditing(false);
  };
  const when = q.mode === "next" ? "sent when this turn ends" : "read before its next step";
  return (
    <div className="msg-queued" aria-label={`Queued message, ${when}`}>
      {editing ? (
        <div className="queued-edit">
          <label className="sr-only" htmlFor={`queued-${q.id}`}>
            Edit queued message
          </label>
          <textarea
            id={`queued-${q.id}`}
            autoFocus
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void save();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setText(q.text);
                setEditing(false);
              }
            }}
          />
          <div className="queued-meta small muted">
            <span className="grow">Enter saves · Esc</span>
            <button type="button" className="link-btn small" disabled={busy} onClick={() => void save()}>
              Save
            </button>
          </div>
        </div>
      ) : (
        <div className="user-block">{q.text || (q.attachments?.length ? `${q.attachments.length} attached` : "")}</div>
      )}
      {!editing && (
        <div className="queued-meta small muted">
          <span>Queued · {when}</span>
          <button
            type="button"
            className="link-btn small"
            onClick={() => {
              setText(q.text);
              setEditing(true);
            }}
          >
            Edit
          </button>
          <button type="button" className="link-btn small" onClick={() => void actions.removeQueued(sessionId, q.id)}>
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
