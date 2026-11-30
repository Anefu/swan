import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Effort, ModelOption, PersonaSummary, SessionSummary, SlashCommand } from "@ph/shared";
import { api } from "../api";
import { usePendingApprovals, useStore, type DraftAttachment } from "../store";
import { isWorking, plural } from "../status";
import { ALL_EFFORTS, cls, EFFORT_LABEL, fmtBytes, loadPref, savePref } from "../util";
import { browse, isLongPaste, pasteLabel, remember, searchHistory, withPastes } from "../composer-text";
import { composeMessage, type DraftQuote } from "../quote";
import { IconArrowRight, IconArrowUp, IconFile, IconMessage, IconPaperclip, IconReply, IconStop, IconX } from "./icons";
import { MOD, Spinner } from "./ui";
import { addMention, insertMention, MentionChip, MentionMenu, mentionQuery, shortName, useMentionCandidates } from "./Mentions";

const SWAN_COMMANDS: SlashCommand[] = [
  { name: "dream", description: "Consolidate memory now", source: "swan" },
  { name: "stop", description: "Stop the agent and clear allowances", source: "swan" },
  { name: "usage", description: "Open usage for this persona", source: "swan" },
];

const commandCache = new Map<string, SlashCommand[]>();

// Earlier prompts, per persona, for ↑ in an empty message box.
const HISTORY_KEY = "swan.history.v1";
let history: Record<string, string[]> | null = null;
function historyOf(personaId: string): string[] {
  history ??= loadPref<Record<string, string[]>>(HISTORY_KEY, {});
  return history[personaId] ?? [];
}
function rememberPrompt(personaId: string, prompt: string) {
  const next = remember(historyOf(personaId), prompt);
  history = { ...history, [personaId]: next };
  savePref(HISTORY_KEY, history);
}

// Long pastes waiting to be sent, per persona; kept while the composer is away (another persona).
type Paste = { id: string; text: string };
const pastesByPersona = new Map<string, Paste[]>();

export const SHORTCUTS: Array<[string, string]> = [
  ["Enter", "Send"],
  ["Shift Enter", "New line"],
  ["Tab", "While it works: send after this turn"],
  ["↑", "Earlier prompts (in an empty box)"],
  ["Ctrl R", "Search earlier prompts"],
  ["/", "Commands and skills"],
  ["@", "Mention a file, folder or conversation"],
  ["Esc Esc", "Rewind the last message (in an empty box)"],
  ["⌃ T", "Show or hide the plan"],
  [`${MOD} F`, "Find in the conversation"],
  ["⌥ ↑  ⌥ ↓", "Previous or next prompt"],
  [`${MOD} .`, "Stop"],
  [`${MOD} N`, "New conversation"],
  [`${MOD} K`, "Commands, conversations, settings and personas"],
  [`⇧ ${MOD} K`, "Switch persona"],
  [`${MOD} \\`, "Conversation list"],
  [`${MOD} ,`, "Swan settings"],
  ["F2", "Rename the conversation"],
  ["?", "These shortcuts (in an empty box)"],
];

/** Grows the message box with its text, up to its CSS max-height; past that it scrolls. */
function fitHeight(ta: HTMLTextAreaElement | null) {
  if (!ta) return;
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 260)}px`;
}

function useCommands(persona: PersonaSummary): SlashCommand[] {
  const { state } = useStore();
  const [cmds, setCmds] = useState<SlashCommand[] | null>(() => commandCache.get(persona.id) ?? null);
  const skillsKey = persona.skills.join(",");
  useEffect(() => {
    let alive = true;
    setCmds(commandCache.get(persona.id) ?? null);
    api
      .commands(persona.id)
      .then((list) => {
        commandCache.set(persona.id, list);
        if (alive) setCmds(list);
      })
      .catch(() => {
        if (alive) setCmds(null);
      });
    return () => {
      alive = false;
    };
  }, [persona.id, skillsKey]);
  return useMemo(() => {
    if (cmds) return [...cmds.filter((c) => c.source === "swan"), ...cmds.filter((c) => c.source === "skill")];
    // Fallback while the server has no commands endpoint: Swan commands, then the persona's skills.
    const skills = persona.skills.map<SlashCommand>((name) => ({
      name,
      description: state.skills.find((s) => s.name === name)?.description ?? "Load and follow this skill",
      source: "skill",
    }));
    return [...SWAN_COMMANDS, ...skills];
  }, [cmds, persona.skills, state.skills]);
}

export function Composer({
  persona,
  session,
  sessionId,
}: {
  persona: PersonaSummary;
  session: SessionSummary | null;
  sessionId: string | null;
}) {
  const { state, actions } = useStore();
  const text = state.composer[persona.id] ?? "";
  const setText = (t: string) => actions.setComposer(persona.id, t);
  const [sending, setSending] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [historyAt, setHistoryAt] = useState<number | null>(null);
  const [historySearch, setHistorySearch] = useState<string | null>(null);
  const [showKeys, setShowKeys] = useState(false);
  const [pastes, setPastesState] = useState<Paste[]>(() => pastesByPersona.get(persona.id) ?? []);
  const setPastes = (p: Paste[]) => {
    pastesByPersona.set(persona.id, p);
    setPastesState(p);
  };
  useEffect(() => {
    setPastesState(pastesByPersona.get(persona.id) ?? []);
    setHistoryAt(null);
    setHistorySearch(null);
  }, [persona.id]);
  const commands = useCommands(persona);
  // @-mentions: the query at the caret, its candidates, and what the draft mentions so far.
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState<number | null>(null); // the @ the user closed the menu on
  const mentions = state.mentions[persona.id] ?? [];
  const setMentions = (m: typeof mentions) => actions.setMentions(persona.id, m);
  const typedAt = text.startsWith("/") ? null : mentionQuery(text, caret);
  // A mention already made (a rewound message comes back with its chips) doesn't open the menu again.
  const mq = typedAt && !mentions.some((m) => shortName(m) === typedAt.query) ? typedAt : null;
  const candidates = useMentionCandidates(persona.id, sessionId, mq && mentionDismissed !== mq.start ? mq.query : null);
  const mentionOpen = !!mq && mentionDismissed !== mq.start && candidates.length > 0;
  const mentionId = useId();
  useEffect(() => setMentionIndex(0), [mq?.query, candidates.length]);
  const lastEscape = useRef(0);
  const working = isWorking(session);
  const items = sessionId ? state.transcripts[sessionId]?.items : undefined;
  const asked = useMemo(() => !!items?.some((it) => it.kind === "tool_call" && it.name === "ask_user" && it.status === "pending_approval"), [items]);
  const menuId = useId();

  const slashQuery = /^\/(\S*)$/.exec(text)?.[1] ?? null;
  const matches = useMemo(() => {
    if (slashQuery === null) return [];
    const q = slashQuery.toLowerCase();
    const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = commands.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
    return [...starts, ...contains];
  }, [slashQuery, commands]);
  const menuOpen = slashQuery !== null && !menuDismissed && matches.length > 0;

  useEffect(() => setMenuIndex(0), [slashQuery]);
  useEffect(() => {
    if (slashQuery === null) setMenuDismissed(false);
  }, [slashQuery]);

  // Auto-grow, and again when the width changes (window or side panel), since the text re-wraps.
  useLayoutEffect(() => fitHeight(taRef.current), [text]);
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    let width = ta.clientWidth;
    const ro = new ResizeObserver(() => {
      if (ta.clientWidth === width) return;
      width = ta.clientWidth;
      fitHeight(ta);
    });
    ro.observe(ta);
    return () => ro.disconnect();
  }, []);

  const atts = state.attachments[persona.id] ?? [];
  const uploading = atts.some((a) => a.status === "uploading");
  const failed = atts.some((a) => a.status === "error");
  const ready = atts.filter((a) => a.status === "done" && a.meta);
  const quotes = state.quotes[persona.id] ?? [];
  const setQuotes = (q: DraftQuote[]) => actions.setQuotes(persona.id, q);
  // A comment on a diff with nothing written isn't sent, so on its own it is no message.
  const sendable = quotes.filter((q) => !q.on || q.reply.trim());
  const canSend = (!!text.trim() || ready.length > 0 || sendable.length > 0 || pastes.length > 0 || mentions.length > 0) && !uploading && !failed && !sending;

  // A quote added from the conversation gets the cursor in its reply box. A comment on a diff is
  // written in the Changes pane, so it keeps the cursor there.
  const quotesRef = useRef<HTMLDivElement>(null);
  const quoteCount = useRef(quotes.length);
  useEffect(() => {
    if (quotes.length > quoteCount.current && !quotes[quotes.length - 1]?.on)
      quotesRef.current?.querySelector<HTMLTextAreaElement>(".quote-card:last-child textarea")?.focus();
    quoteCount.current = quotes.length;
  }, [quotes.length]);
  const blockReason = uploading ? "Waiting for uploads to finish" : failed ? "Remove the attachments that failed first" : null;

  const submit = async (typed: string, mode: "steer" | "next" = "steer") => {
    const sentQuotes = quotes;
    const sentPastes = pastes;
    const raw = withPastes(typed, sentPastes.map((p) => p.text));
    const value = sentQuotes.length ? composeMessage(sentQuotes, raw) : raw.trim();
    const sentMentions = mentions;
    if (sending || (!value && ready.length === 0 && sentMentions.length === 0)) return;
    if (blockReason) {
      actions.toast("info", `${blockReason}.`);
      return;
    }
    if (value === "/usage" && ready.length === 0 && sentQuotes.length === 0) {
      setText("");
      actions.openUsage();
      return;
    }
    if (!sessionId) {
      actions.toast("warn", "The conversation is still opening. Your draft is kept.");
      return;
    }
    setSending(true);
    const ok = await actions.sendMessage(
      sessionId,
      value,
      ready.map((a) => a.meta!.id),
      working ? mode : undefined,
      sentMentions,
    );
    setSending(false);
    if (ok) {
      if (typed.trim() && !typed.startsWith("/")) rememberPrompt(persona.id, typed);
      setHistoryAt(null);
      setText("");
      if (sentPastes.length) setPastes([]);
      if (sentQuotes.length) setQuotes([]);
      if (sentMentions.length) setMentions([]);
      actions.clearAttachments(
        persona.id,
        ready.map((a) => a.key),
      );
    }
    taRef.current?.focus();
  };

  const fileRef = useRef<HTMLInputElement>(null);
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0) {
      const pasted = e.clipboardData.getData("text/plain");
      if (pasted && isLongPaste(pasted)) {
        e.preventDefault();
        setPastes([...pastes, { id: crypto.randomUUID(), text: pasted }]);
      }
      return;
    }
    // Screenshots arrive as files only; keep normal text paste when text is present too.
    if (!e.clipboardData.types.includes("text/plain")) e.preventDefault();
    actions.addAttachments(persona.id, files);
  };

  const pick = (c: SlashCommand, run: boolean) => {
    const t = `/${c.name}${c.source === "swan" ? "" : " "}`;
    if (run && c.source === "swan") {
      void submit(t);
      return;
    }
    setText(t);
    setMenuDismissed(true);
    taRef.current?.focus();
  };

  const pickMention = (m: (typeof candidates)[number]) => {
    if (!mq) return;
    const { score: _s, detail: _d, ...mention } = m;
    const next = insertMention(text, mq, mention);
    setText(next.text);
    setMentions(addMention(mentions, mention));
    setCaret(next.caret);
    window.setTimeout(() => {
      taRef.current?.focus();
      taRef.current?.setSelectionRange(next.caret, next.caret);
    }, 0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen) {
      const n = candidates.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIndex((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        pickMention(candidates[mentionIndex] ?? candidates[0]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMentionDismissed(mq!.start);
        return;
      }
    }
    // Esc Esc in an empty box: rewind the last message.
    if (e.key === "Escape" && !text && !quotes.length && !mentions.length && sessionId) {
      const now = Date.now();
      if (now - lastEscape.current < 600) {
        lastEscape.current = 0;
        const last = [...(items ?? [])].reverse().find((it) => it.kind === "user" && !it.trigger);
        if (last) {
          e.preventDefault();
          actions.askRewind(sessionId, last.id);
        }
        return;
      }
      lastEscape.current = now;
    }
    const question = e.key === "?" || (e.key === "/" && e.shiftKey);
    if (showKeys && !question) setShowKeys(false);
    const ta = e.currentTarget;
    const plainKey = !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing;
    if (question && plainKey && !text && !quotes.length) {
      e.preventDefault();
      setShowKeys(!showKeys);
      return;
    }
    if (e.key === "r" && e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setHistorySearch(historySearch === null ? "" : null);
      return;
    }
    if (!menuOpen && plainKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      // ↑ in an empty box, or while browsing at the first line; ↓ while browsing at the last line.
      const atStart = !text.slice(0, ta.selectionStart).includes("\n"); // on the first line
      const atEnd = !text.slice(ta.selectionEnd).includes("\n"); // on the last line
      const browsing = historyAt !== null;
      if ((e.key === "ArrowUp" && (!text || (browsing && atStart))) || (e.key === "ArrowDown" && browsing && atEnd)) {
        const step = browse(historyOf(persona.id), historyAt, e.key === "ArrowUp" ? "up" : "down");
        if (step) {
          e.preventDefault();
          setHistoryAt(step.at);
          setText(step.text);
          window.setTimeout(() => {
            const end = e.key === "ArrowUp" ? 0 : step.text.length;
            taRef.current?.setSelectionRange(end, end);
          }, 0);
          return;
        }
      }
    }
    if (menuOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuIndex((i) => (i + 1) % matches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuIndex((i) => (i - 1 + matches.length) % matches.length);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        pick(matches[menuIndex], false);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        pick(matches[menuIndex], true);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuDismissed(true);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit(text);
    } else if (e.key === "Tab" && !e.shiftKey && working && (text.trim() || ready.length) && !e.nativeEvent.isComposing) {
      // While the agent works, Tab sends the message for after this turn instead of now.
      e.preventDefault();
      void submit(text, "next");
    }
  };

  const swanMatches = matches.filter((c) => c.source === "swan");
  const skillMatches = matches.filter((c) => c.source === "skill");
  const optId = (i: number) => `${menuId}-o${i}`;

  return (
    <div className="composer-area">
      {mentionOpen && mq && (
        <MentionMenu id={mentionId} list={candidates} query={mq.query} active={mentionIndex} onHover={setMentionIndex} onPick={pickMention} />
      )}
      {menuOpen && (
        <div className="popover command-menu" role="listbox" id={menuId} aria-label="Commands">
          {swanMatches.length > 0 && <div className="menu-group">Swan</div>}
          {swanMatches.map((c) => {
            const i = matches.indexOf(c);
            return <CommandOption key={`s-${c.name}`} id={optId(i)} c={c} active={i === menuIndex} onHover={() => setMenuIndex(i)} onPick={() => pick(c, true)} />;
          })}
          {skillMatches.length > 0 && <div className={cls("menu-group", swanMatches.length > 0 && "sep-top")}>Skills</div>}
          {skillMatches.map((c) => {
            const i = matches.indexOf(c);
            return <CommandOption key={`k-${c.name}`} id={optId(i)} c={c} active={i === menuIndex} onHover={() => setMenuIndex(i)} onPick={() => pick(c, false)} />;
          })}
        </div>
      )}
      {showKeys && <ShortcutHelp onClose={() => setShowKeys(false)} />}
      {historySearch !== null && (
        <HistorySearch
          list={historyOf(persona.id)}
          query={historySearch}
          onQuery={setHistorySearch}
          onPick={(p) => {
            setHistorySearch(null);
            if (p !== null) setText(p);
            taRef.current?.focus();
          }}
        />
      )}
      <div className={cls("composer", text.startsWith("/") && "is-command")}>
        {quotes.length > 0 && (
          <div className="quote-cards" ref={quotesRef} aria-label="Quoted passages">
            {quotes.map((q, i) => (
              <QuoteCard
                key={q.id}
                quote={q}
                onReply={(reply) => setQuotes(quotes.map((x) => (x.id === q.id ? { ...x, reply } : x)))}
                onRemove={(moveFocus) => {
                  setQuotes(quotes.filter((x) => x.id !== q.id));
                  if (!moveFocus) return;
                  const prev = quotesRef.current?.querySelectorAll<HTMLTextAreaElement>(".quote-card textarea")[i - 1];
                  (prev ?? taRef.current)?.focus();
                }}
                onSend={() => void submit(text)}
              />
            ))}
          </div>
        )}
        {(atts.length > 0 || pastes.length > 0 || mentions.length > 0) && (
          <ul className="att-chips" aria-label="Attachments and mentions">
            {mentions.map((m) => (
              <li key={`${m.kind}:${m.path ?? m.id}`}>
                <MentionChip m={m} onRemove={() => setMentions(mentions.filter((x) => x !== m))} />
              </li>
            ))}
            {pastes.map((p) => (
              <li key={p.id} className="att-chip paste-chip" title={p.text.slice(0, 400)}>
                <button
                  type="button"
                  className="paste-open"
                  aria-label={`Pasted text, ${pasteLabel(p.text)}. Put it in the message box`}
                  onClick={() => {
                    setPastes(pastes.filter((x) => x.id !== p.id));
                    setText(text ? `${text}\n${p.text}` : p.text);
                    taRef.current?.focus();
                  }}
                >
                  <span>Pasted text</span>
                  <span className="small muted">{pasteLabel(p.text)}</span>
                </button>
                <button type="button" className="icon-btn sm" aria-label="Remove pasted text" onClick={() => setPastes(pastes.filter((x) => x.id !== p.id))}>
                  <IconX size={12} />
                </button>
              </li>
            ))}
            {atts.map((a) => (
              <AttachmentChip key={a.key} a={a} onRemove={() => actions.removeAttachment(persona.id, a.key)} />
            ))}
          </ul>
        )}
        {/* One line when empty; grows with the text. Model and effort are below the box. */}
        <div className="composer-row">
          <button
            type="button"
            className="icon-btn sm attach-btn"
            aria-label="Attach files"
            title="Attach files (or paste, or drop them here)"
            onClick={() => fileRef.current?.click()}
          >
            <IconPaperclip size={16} />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length) actions.addAttachments(persona.id, files);
              e.target.value = "";
              taRef.current?.focus();
            }}
          />
          <label htmlFor="composer-input" className="sr-only">
            Message {persona.name}
          </label>
          <textarea
            id="composer-input"
            ref={taRef}
            rows={1}
            value={text}
            placeholder={quotes.length ? `Anything else for ${persona.name}? (optional)` : asked ? `Answer ${persona.name}'s question…` : `Message ${persona.name}`}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart);
              if (historyAt !== null) setHistoryAt(null);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onBlur={() => setShowKeys(false)}
            onPaste={onPaste}
            role="combobox"
            aria-expanded={menuOpen || mentionOpen}
            aria-controls={mentionOpen ? mentionId : menuOpen ? menuId : undefined}
            aria-activedescendant={mentionOpen ? `${mentionId}-o${mentionIndex}` : menuOpen ? optId(menuIndex) : undefined}
            aria-autocomplete="list"
            spellCheck
          />
          <SendStopButton
            canSend={canSend}
            blockReason={blockReason}
            sending={sending || uploading}
            working={working}
            onSend={() => void submit(text)}
            onStop={sessionId ? () => void actions.interrupt(sessionId) : undefined}
          />
        </div>
      </div>
      <div className="composer-pickers">
        <DecisionsShortcut className="compact" />
        {!text && !working && <span className="small muted keys-hint">? for shortcuts</span>}
        <span className="grow" />
        <ModelSelectors persona={persona} />
        <ContextRing session={session} />
      </div>
    </div>
  );
}

/** A passage quoted from the conversation, on one line, with its own reply box. */
function QuoteCard({
  quote,
  onReply,
  onRemove,
  onSend,
}: {
  quote: DraftQuote;
  onReply: (reply: string) => void;
  onRemove: (moveFocus: boolean) => void;
  onSend: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => fitHeight(ref.current), [quote.reply]);
  const oneLine = quote.text.replace(/\s+/g, " ").trim();
  const where = quote.on?.label;
  return (
    <div className="quote-card">
      <div className="quote-head">
        {where ? <IconMessage size={14} className="quote-icon" /> : <IconReply size={14} className="quote-icon" />}
        <span className="quote-text" title={where ? `${where}\n${quote.text}` : quote.text}>
          {where ? <span className="quote-where">{where}</span> : `“${oneLine}”`}
        </span>
        <button type="button" className="icon-btn sm" aria-label={where ? `Remove the comment on ${where}` : "Remove this quote"} onClick={() => onRemove(false)}>
          <IconX size={14} />
        </button>
      </div>
      <textarea
        ref={ref}
        rows={1}
        value={quote.reply}
        aria-label={where ? `Your comment on ${where}` : `Your reply to “${oneLine.slice(0, 80)}”`}
        placeholder={where ? "Your comment…" : "Your reply to this…"}
        onChange={(e) => onReply(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onSend();
          } else if (e.key === "Backspace" && !quote.reply) {
            e.preventDefault();
            onRemove(true);
          }
        }}
        spellCheck
      />
    </div>
  );
}

/** Send, with Stop beside it while the agent works: Enter steers its next step, Tab waits for the turn to end. */
function SendStopButton({
  canSend,
  blockReason,
  sending,
  working,
  onSend,
  onStop,
}: {
  canSend: boolean;
  blockReason: string | null;
  sending: boolean;
  working: boolean;
  onSend: () => void;
  onStop?: () => void;
}) {
  return (
    <>
      {working && onStop && (
        <button type="button" className="round-btn stop" aria-label={`Stop (${MOD}.)`} title={`Stop (${MOD}.)`} onClick={onStop}>
          <IconStop size={12} />
        </button>
      )}
      <button
        type="button"
        className="round-btn"
        aria-label={blockReason ? `Send (${blockReason.toLowerCase()})` : working ? "Send; read before its next step" : "Send"}
        title={blockReason ?? (working ? "Send: read before its next step (Tab: after this turn)" : "Send (Enter)")}
        disabled={!canSend}
        onClick={onSend}
      >
        {sending ? <Spinner size={12} /> : <IconArrowUp size={16} />}
      </button>
    </>
  );
}

const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** How full the conversation's context is, as a small ring; the breakdown is in its tooltip. */
function ContextRing({ session }: { session: SessionSummary | null }) {
  const c = session?.context;
  if (!c || c.limitTokens <= 0) return null;
  const used = Math.min(1, c.usedTokens / c.limitTokens);
  const pct = Math.round(used * 100);
  const r = 7.5;
  const len = 2 * Math.PI * r;
  const tone = used >= 0.85 ? "var(--attention)" : "var(--accent)";
  const breakdown = `Conversation ${fmtK(c.parts.messages)}, tools ${fmtK(c.parts.tools)}, instructions and memory ${fmtK(c.parts.system)}`;
  const text = `Context: ${pct}% used · ${100 - pct}% left (${fmtK(c.usedTokens)} of ${fmtK(c.limitTokens)}${c.estimated ? ", estimated" : ""}). ${breakdown}.`;
  return (
    <span className="context-ring small" title={text} aria-label={text} role="img">
      <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r={r} fill="none" stroke="var(--raised)" strokeWidth="3" />
        <circle cx="10" cy="10" r={r} fill="none" stroke={tone} strokeWidth="3" strokeDasharray={`${used * len} ${len}`} transform="rotate(-90 10 10)" strokeLinecap="round" />
      </svg>
      {pct}%
    </span>
  );
}

function AttachmentChip({ a, onRemove }: { a: DraftAttachment; onRemove: () => void }) {
  const label = `${a.name}, ${fmtBytes(a.size)}${a.status === "uploading" ? ", uploading" : a.status === "error" ? `, failed: ${a.error}` : ""}`;
  return (
    <li className={cls("att-chip", a.status === "error" && "is-error")} title={a.meta?.sandboxPath ?? a.error ?? a.name}>
      {a.previewUrl ? <img src={a.previewUrl} alt="" className="att-thumb" /> : <IconFile size={16} className="att-icon" />}
      <span className="att-text">
        <span className="att-name">{a.name}</span>
        <span className={cls("att-meta", a.status === "error" && "tone-error")}>
          {a.status === "error" ? a.error : a.status === "uploading" ? `${Math.round(a.progress * 100)}%` : fmtBytes(a.size)}
        </span>
      </span>
      {a.status === "uploading" && <Spinner size={10} />}
      <span className="sr-only">{label}</span>
      <button type="button" className="icon-btn sm" aria-label={`Remove ${a.name}`} onClick={onRemove}>
        <IconX size={12} />
      </button>
      {a.status === "uploading" && <span className="att-progress" style={{ width: `${Math.round(a.progress * 100)}%` }} aria-hidden="true" />}
    </li>
  );
}

function CommandOption({
  id,
  c,
  active,
  onHover,
  onPick,
}: {
  id: string;
  c: SlashCommand;
  active: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <div
      ref={ref}
      id={id}
      role="option"
      aria-selected={active}
      className={cls("command-opt", active && "is-active")}
      onMouseEnter={onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      <span className="command-name mono">/{c.name}</span>
      <span className="command-desc">{c.description}</span>
    </div>
  );
}

const SEP = "\u0001";

function ModelSelectors({ persona }: { persona: PersonaSummary }) {
  const { state, actions } = useStore();
  const [busy, setBusy] = useState(false);
  const current = state.models?.find((m) => m.provider === persona.model.provider && m.id === persona.model.id) ?? null;
  const options: ModelOption[] = state.models ?? [];
  const groups = useMemo(() => {
    const g = new Map<string, ModelOption[]>();
    for (const m of options) {
      const list = g.get(m.provider) ?? [];
      list.push(m);
      g.set(m.provider, list);
    }
    return [...g.entries()];
  }, [options]);
  const efforts: Effort[] = current ? current.efforts : state.models ? [] : persona.model.effort ? ALL_EFFORTS : [];

  const change = async (body: { provider: string; id: string; effort?: Effort }) => {
    setBusy(true);
    await actions.setModel(persona.id, body);
    setBusy(false);
  };

  return (
    <>
      <label className="mini-select">
        <span className="sr-only">Model</span>
        <select
          value={`${persona.model.provider}${SEP}${persona.model.id}`}
          disabled={busy || !state.models}
          title={state.models ? "Model for the next turn (saved to the persona)" : "Model list unavailable"}
          onChange={(e) => {
            const [provider, id] = e.target.value.split(SEP);
            const next = options.find((m) => m.provider === provider && m.id === id);
            const effort = persona.model.effort && next?.efforts.includes(persona.model.effort) ? persona.model.effort : undefined;
            void change({ provider, id, effort });
          }}
        >
          {!current && (
            <option value={`${persona.model.provider}${SEP}${persona.model.id}`}>{persona.model.id}</option>
          )}
          {groups.map(([provider, list]) => (
            <optgroup key={provider} label={provider}>
              {list.map((m) => (
                <option key={m.id} value={`${m.provider}${SEP}${m.id}`} disabled={!m.ready && m !== current}>
                  {m.label}
                  {m.preview ? " · Preview" : ""}
                  {!m.ready ? " · needs key" : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {efforts.length > 0 && (
        <label className="mini-select">
          <span className="sr-only">Effort</span>
          <select
            value={persona.model.effort ?? ""}
            disabled={busy}
            title="Reasoning effort for the next turn (saved to the persona)"
            onChange={(e) => {
              const effort = (e.target.value || undefined) as Effort | undefined;
              void change({ provider: persona.model.provider, id: persona.model.id, effort });
            }}
          >
            {!persona.model.effort && <option value="">Effort: default</option>}
            {efforts.map((ef) => (
              <option key={ef} value={ef}>
                Effort: {EFFORT_LABEL[ef]}
              </option>
            ))}
          </select>
        </label>
      )}
      {busy && <Spinner size={12} label="Saving model" />}
    </>
  );
}

/** "N decisions · Review", reachable in one action from every main view and pane. */
export function DecisionsShortcut({ className }: { className?: string }) {
  const { actions } = useStore();
  const approvals = usePendingApprovals();
  if (approvals.length === 0) return null;
  return (
    <button type="button" className={cls("decisions-btn", className)} onClick={() => actions.jumpToApproval()}>
      {plural(approvals.length, "decision")} · Review
      <IconArrowRight size={14} />
    </button>
  );
}

/** "?" in an empty message box: every keyboard shortcut, in a small panel above the box. */
function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="popover shortcut-help" role="dialog" aria-label="Keyboard shortcuts">
      <div className="row gap">
        <span className="strong grow">Keyboard shortcuts</span>
        <button type="button" className="icon-btn sm" aria-label="Close shortcuts" onMouseDown={(e) => e.preventDefault()} onClick={onClose}>
          <IconX size={13} />
        </button>
      </div>
      <dl className="shortcut-list">
        {SHORTCUTS.map(([k, what]) => (
          <Fragment key={k}>
            <dt>
              <kbd className="kbd">{k}</kbd>
            </dt>
            <dd>{what}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}

/** Ctrl+R: search earlier prompts; Enter puts the chosen one in the box. */
function HistorySearch({ list, query, onQuery, onPick }: { list: string[]; query: string; onQuery: (q: string) => void; onPick: (p: string | null) => void }) {
  const [active, setActive] = useState(0);
  const found = searchHistory(list, query);
  const id = useId();
  useEffect(() => setActive(0), [query]);
  return (
    <div className="popover command-menu history-search">
      <label className="history-field">
        <span className="small muted">Earlier prompts</span>
        <input
          autoFocus
          className="mono"
          value={query}
          role="combobox"
          aria-label="Search earlier prompts"
          aria-expanded={found.length > 0}
          aria-controls={id}
          aria-activedescendant={found.length ? `${id}-${active}` : undefined}
          onChange={(e) => onQuery(e.target.value)}
          onBlur={() => onPick(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape" || (e.key === "r" && e.ctrlKey)) {
              e.preventDefault();
              e.stopPropagation();
              onPick(null);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (found.length) setActive((active + (e.key === "ArrowDown" ? 1 : -1) + found.length) % found.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              onPick(found[active] ?? null);
            }
          }}
        />
      </label>
      <div role="listbox" id={id} aria-label="Earlier prompts">
        {found.length === 0 && <p className="small muted history-none">{list.length ? "No earlier prompt matches." : "No earlier prompts yet."}</p>}
        {found.map((p, i) => (
          <div
            key={p}
            id={`${id}-${i}`}
            role="option"
            aria-selected={i === active}
            className={cls("command-opt", i === active && "is-active")}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(p);
            }}
          >
            <span className="history-text">{p}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
