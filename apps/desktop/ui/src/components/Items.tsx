import { createContext, memo, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AgentRun, ApprovalDecision, ChatItem, PersonaSummary } from "@ph/shared";
import {
  AGENT_CONTROL_TOOLS,
  agentLive,
  agentState,
  consequence,
  decisionForKey,
  describeTool,
  mountFor,
  runningVerb,
  str,
  summarizeTools,
  TOOL_STATUS_TEXT,
  type ToolItem,
} from "../receipts";
import { attachmentFileUrl } from "../api";
import { attachmentPreviews, modelLabel, useStore } from "../store";
import { basename, cls, EFFORT_LABEL, exitCode, fmtBytes, fmtDuration, isEditableTarget, isRecord, prettyJson, readable, toolDisplayName, useNow } from "../util";
import { DeviceCodePanel } from "./DeviceCode";
import { IconChevronDown, IconChevronRight, IconEdit, IconFile, IconFork, IconRepeat, IconRewind } from "./icons";
import { EditMessage, RewindMenu } from "./Rewind";
import { MentionChip } from "./Mentions";
import { splitQuotes } from "../quote";
import { isLongText, lineCount, pasteLabel, splitPastes } from "../composer-text";
import { Markdown } from "./Markdown";
import { CopyButton, Fold, Kbd, Spinner } from "./ui";
import { useLiveOutput } from "../live-output";

// ---------- Messages ----------

/** A turn a schedule or watcher started: a line like a tool call, its prompt behind it. */
function TriggerLine({ item }: { item: Extract<ChatItem, { kind: "user" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="line-item" id={`item-${item.id}`}>
      <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="glyph" aria-hidden="true">
          <IconRepeat size={12} />
        </span>
        <span className="line-muted">Started by {item.trigger} · unattended</span>
        <IconChevronRight className="chev" size={14} />
      </button>
      {open && <div className="line-detail thinking-text">{item.text}</div>}
    </div>
  );
}

export const UserMessage = memo(function UserMessage({ item, sessionId }: { item: Extract<ChatItem, { kind: "user" }>; sessionId?: string }) {
  if (item.trigger) return <TriggerLine item={item} />;
  return <SentMessage item={item} sessionId={sessionId} />;
});

/** The last request to open a rewind menu that was answered: its message may only just have been drawn. */
let rewindHandled = 0;

function SentMessage({ item, sessionId }: { item: Extract<ChatItem, { kind: "user" }>; sessionId?: string }) {
  const atts = item.attachments ?? [];
  const [preview, setPreview] = useState<{ url: string; name: string; trigger: HTMLElement | null } | null>(null);
  // If the server cannot serve an image, fall back to this session's local copy, then to a file chip.
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const { state, actions } = useStore();
  const [editing, setEditing] = useState(false);
  const [rewinding, setRewinding] = useState(false);
  const rewindBtn = useRef<HTMLButtonElement>(null);
  // Esc Esc in an empty message box, or Rewind in the palette, opens the menu here.
  const asked = state.rewindAsk;
  useEffect(() => {
    if (!asked || asked.seq === rewindHandled || asked.itemId !== item.id || asked.sessionId !== sessionId) return;
    rewindHandled = asked.seq;
    setRewinding(true);
    document.getElementById(`item-${item.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [asked, item.id, sessionId]);
  return (
    <div className={cls("msg-user", rewinding && "is-rewinding")} id={`item-${item.id}`}>
      <span className="sr-only">You said:</span>
      <div className="user-col">
        {atts.length > 0 && (
          <ul className="att-row" aria-label="Attachments">
            {atts.map((a) => {
              const remote = a.kind === "image" && sessionId && !broken.has(a.id) ? attachmentFileUrl(sessionId, a.id) : undefined;
              const url = a.kind === "image" ? (remote ?? attachmentPreviews.get(a.id)) : undefined;
              return (
                <li key={a.id}>
                  {url ? (
                    <button
                      type="button"
                      className="att-thumb-btn"
                      aria-label={`Preview ${a.name}`}
                      title={`${a.name} · ${fmtBytes(a.size)} · ${a.sandboxPath}`}
                      onClick={(e) => setPreview({ url, name: a.name, trigger: e.currentTarget })}
                    >
                      <img
                        src={url}
                        alt={a.name}
                        onError={() => remote && setBroken((b) => new Set(b).add(a.id))}
                      />
                    </button>
                  ) : (
                    <span className="att-chip sent" tabIndex={0} title={`In the sandbox at ${a.sandboxPath}`}>
                      <IconFile size={14} className="att-icon" />
                      <span className="att-text">
                        <span className="att-name">{a.name}</span>
                        <span className="att-meta">
                          {a.kind === "image" ? "Image" : a.kind === "pdf" ? "PDF" : "File"} · {fmtBytes(a.size)}
                        </span>
                      </span>
                      <span className="sr-only">, in the sandbox at {a.sandboxPath}</span>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {editing && sessionId ? (
          <EditMessage item={item} sessionId={sessionId} onDone={() => setEditing(false)} />
        ) : (
          <>
            {item.mentions && item.mentions.length > 0 && (
              <ul className="mention-row sent" aria-label="Mentioned">
                {item.mentions.map((m, i) => (
                  <li key={i}>
                    <MentionChip m={m} />
                  </li>
                ))}
              </ul>
            )}
            {item.text && (
              <div className="user-block">
                {splitPastes(item.text, item.pastes).map((p, i) => (p.paste ? <SentPaste key={i} text={p.text} /> : <FoldedText key={i} text={p.text} />))}
              </div>
            )}
          </>
        )}
        {(item.text || item.mentions?.length) && !editing && (
          <div className={cls("msg-actions", rewinding && "is-open")} role="toolbar" aria-label="Message actions">
            {item.text && <CopyButton text={item.text} label="Copy" />}
            {sessionId && (
              <>
                <button type="button" className="icon-btn sm" aria-label="Edit and resend" title="Edit and resend" onClick={() => setEditing(true)}>
                  <IconEdit size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label="Fork from here"
                  title="Fork from here: a new conversation up to this message"
                  onClick={() => {
                    const personaId = actions.getState().sessions[sessionId]?.personaId;
                    if (personaId) void actions.forkFrom(personaId, sessionId, item.id);
                  }}
                >
                  <IconFork size={15} />
                </button>
                <button
                  ref={rewindBtn}
                  type="button"
                  className={cls("icon-btn sm", rewinding && "is-on")}
                  aria-label="Rewind to here"
                  aria-haspopup="menu"
                  aria-expanded={rewinding}
                  title="Rewind to before this message"
                  onClick={() => setRewinding(!rewinding)}
                >
                  <IconRewind size={15} />
                </button>
              </>
            )}
          </div>
        )}
        {rewinding && sessionId && (
          <RewindMenu
            sessionId={sessionId}
            itemId={item.id}
            onClose={(focusBack) => {
              setRewinding(false);
              if (focusBack) rewindBtn.current?.focus();
            }}
          />
        )}
      </div>
      {preview && (
        <ImagePreview
          url={preview.url}
          name={preview.name}
          onClose={() => {
            const t = preview.trigger;
            setPreview(null);
            t?.focus();
          }}
        />
      )}
    </div>
  );
}

function ImagePreview({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="preview-overlay" role="dialog" aria-modal="true" aria-label={`Preview of ${name}`} onClick={onClose}>
      <img src={url} alt={name} onClick={(e) => e.stopPropagation()} />
      <div className="preview-bar">
        <span>{name}</span>
        <button ref={ref} type="button" className="btn sm" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

/** Assistant prose flows as plain markdown at full column width. */
export const AssistantText = memo(function AssistantText({ item }: { item: Extract<ChatItem, { kind: "assistant_text" }> }) {
  return (
    <div className="msg-model" id={`item-${item.id}`}>
      <Markdown text={item.text} streaming={item.streaming} />
      {!item.streaming && item.text.trim() && (
        <div className="msg-actions" role="toolbar" aria-label="Message actions">
          <CopyButton text={item.text} label="Copy as Markdown" />
        </div>
      )}
    </div>
  );
});

function seconds(fromIso: string, toIso: string | null): number | null {
  if (!toIso) return null;
  const s = Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000);
  return Number.isFinite(s) && s >= 0 ? s : null;
}

export const Thinking = memo(function Thinking({ item, endTs }: { item: Extract<ChatItem, { kind: "thinking" }>; endTs: string | null }) {
  const [open, setOpen] = useState(false);
  const secs = item.streaming ? null : seconds(item.ts, endTs);
  const label = item.streaming ? "Thinking" : secs !== null && secs > 0 ? `Thought for ${secs}s` : "Thought";
  return (
    <div className="line-item" id={`item-${item.id}`}>
      <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="glyph" aria-hidden="true">
          ∴
        </span>
        <span className={cls("line-muted", item.streaming && "shimmer")}>
          {label}
          {item.streaming && <Dots />}
        </span>
        <IconChevronRight className="chev" size={14} />
      </button>
      {open && <div className="line-detail thinking-text">{item.text || "…"}</div>}
    </div>
  );
});

export function Dots() {
  return (
    <span className="dots" aria-hidden="true">
      <span>.</span>
      <span>.</span>
      <span>.</span>
    </span>
  );
}

// ---------- Notices and harness receipts (same line style) ----------

export function NoticeLine({ item }: { item: Extract<ChatItem, { kind: "notice" }> }) {
  const [open, setOpen] = useState(false);
  const lines = item.text.split("\n");
  const long = lines.length > 1 || item.text.length > 140;
  const label = item.level === "error" ? "Error" : item.level === "warn" ? "Warning" : "Notice";
  const tone = item.level === "error" ? "tone-error" : item.level === "warn" ? "tone-attention" : "tone-muted";
  const body = (
    <>
      <span className={cls("glyph", tone)} aria-hidden="true">
        {item.level === "info" ? "i" : "!"}
      </span>
      <span className={cls("line-verb", item.level !== "info" && tone)}>{label}</span>
      <span className="line-target plain">{long && !open ? `${lines[0].slice(0, 140)}${lines[0].length > 140 ? "…" : ""}` : lines[0]}</span>
    </>
  );
  return (
    <div className="line-item" id={`item-${item.id}`} role={item.level === "error" ? "alert" : undefined}>
      {long ? (
        <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
          {body}
          <IconChevronRight className="chev" size={14} />
        </button>
      ) : (
        <div className="line static">{body}</div>
      )}
      {open && <pre className="line-detail code-plain">{item.text}</pre>}
    </div>
  );
}

export function HarnessReceipt({ item }: { item: Extract<ChatItem, { kind: "receipt" }> }) {
  const agent = item.action === "agent";
  const glyph = item.action === "dream" ? "✦" : item.action === "rollover" ? "↻" : item.action === "steer" ? "↳" : agent ? "●" : "/";
  // Background-agent receipts look like the agent line they report on; a question needs attention.
  const tone =
    item.status === "error"
      ? "tone-error"
      : item.action === "dream"
        ? "tone-accent"
        : agent
          ? /question/i.test(item.title)
            ? "tone-attention"
            : "tone-muted"
          : "tone-muted";
  return (
    <div className="line-item" id={`item-${item.id}`}>
      <div className="line static">
        {item.status === "running" ? (
          <Spinner size={11} />
        ) : (
          <span className={cls("glyph", tone)} aria-hidden="true">
            {glyph}
          </span>
        )}
        <span className="line-verb">{item.title}</span>
        {item.detail && <span className="line-meta">{item.detail}</span>}
        {item.status === "error" && !agent && <span className="line-status tone-error">Failed</span>}
      </div>
    </div>
  );
}

// ---------- Connections ----------

/** A command connection needs a sign-in. The code is for the user; the agent never sees it. */
export function SignInCard({ item }: { item: Extract<ChatItem, { kind: "sign_in" }> }) {
  const { actions } = useStore();
  const [busy, setBusy] = useState(false);
  const active = item.state === "starting" || item.state === "waiting";
  if (!active) {
    const failed = item.state === "failed";
    const text =
      item.state === "done"
        ? `Signed in to ${item.connection}`
        : item.state === "cancelled"
          ? `Sign-in to ${item.connection} cancelled`
          : `Sign-in to ${item.connection} failed${item.message ? `: ${item.message}` : ""}`;
    return (
      <div className="line-item" id={`item-${item.id}`}>
        <div className="line static">
          <span className={cls("glyph", failed ? "tone-error" : "tone-muted")} aria-hidden="true">
            {failed ? "!" : item.state === "done" ? "●" : "◌"}
          </span>
          <span className="line-target plain">{text}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="line-item is-pending" id={`item-${item.id}`}>
      <div className="line static">
        <span className="glyph tone-attention" aria-hidden="true">
          ●
        </span>
        <span className="line-verb">Sign in to {item.connection}</span>
      </div>
      <div className="prompt" role="group" aria-label={`Sign in to ${item.connection}`}>
        <DeviceCodePanel
          code={item.state === "waiting" ? (item.code ?? null) : null}
          busy={busy}
          onCancel={async () => {
            setBusy(true);
            await actions.connectionAction(item.connection, "cancel");
            setBusy(false);
          }}
        />
      </div>
    </div>
  );
}

/** Requests that went out without a credential because no rule allowed them. */
export function CredentialBlockedLine({
  item,
  persona,
}: {
  item: Extract<ChatItem, { kind: "credential_blocked" }>;
  persona: PersonaSummary | null;
}) {
  const { actions } = useStore();
  const [open, setOpen] = useState(false);
  const latest = item.operations[item.operations.length - 1] ?? "";
  const others = item.operations.slice(0, -1).reverse();
  const slash = item.credential.indexOf("/");
  const connection = item.credential.slice(0, slash);
  const name = item.credential.slice(slash + 1);
  const body = (
    <>
      <span className="glyph tone-attention" aria-hidden="true">
        ⊘
      </span>
      <span className="line-verb">Blocked</span>
      <span className="line-target mono">{latest}</span>
      <span className="line-meta">
        with {item.credential}: {item.rule ? `rule "${item.rule}"` : "no rule"}
        {item.count > 1 && ` · ×${item.count}`}
      </span>
    </>
  );
  return (
    <div className="line-item" id={`item-${item.id}`}>
      <div className="row gap">
        {others.length > 0 ? (
          <button type="button" className="line grow" aria-expanded={open} onClick={() => setOpen(!open)}>
            {body}
            <IconChevronRight className="chev" size={14} />
          </button>
        ) : (
          <div className="line static grow">{body}</div>
        )}
        {persona && (
          <button
            type="button"
            className="link-btn line-action"
            title={`Opens Settings with an allow rule for ${item.suggestion}`}
            aria-label={`Add rule allowing ${item.suggestion} with ${item.credential}`}
            onClick={() =>
              actions.addRuleInSettings(persona.id, connection, { credential: name, api: item.api, allow: [item.suggestion], ask: [], deny: [] })
            }
          >
            Add rule…
          </button>
        )}
      </div>
      {open && (
        <div className="line-detail">
          <span className="small muted">Also sent without the credential:</span>
          <ul className="plain-list small mono">
            {others.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// ---------- Tool lines ----------

/** Sub-agent id -> its `agent` call's description, for lines that name an agent by id. */
export const AgentNames = createContext<ReadonlyMap<string, string>>(new Map());

function ToolGlyph({ item }: { item: ToolItem }) {
  switch (item.status) {
    case "running":
      return <Spinner size={11} />;
    case "pending_approval":
      return <span className="glyph tone-attention" aria-hidden="true">●</span>;
    case "error":
      return <span className="glyph tone-error" aria-hidden="true">✕</span>;
    case "denied":
      return <span className="glyph tone-error" aria-hidden="true">⊘</span>;
    case "interrupted":
      return <span className="glyph tone-muted" aria-hidden="true">◌</span>;
    default:
      // Success is the normal case: neutral. Colour is for failures and waiting.
      return <span className={cls("glyph", item.isError ? "tone-error" : "tone-muted")} aria-hidden="true">●</span>;
  }
}

/** One quiet line per tool call; expanding shows input and output under a thin rule. */
export const ToolLine = memo(function ToolLine({
  item,
  sessionId,
  persona,
  promptOpen,
}: {
  item: ToolItem;
  sessionId: string;
  persona: PersonaSummary | null;
  /** The oldest waiting call shows its decision prompt without being expanded. */
  promptOpen: boolean;
}) {
  const [open, setOpen] = useState(false);
  const d = describeTool(item, useContext(AgentNames));
  const pending = item.status === "pending_approval";
  const isQuestion = item.name === "ask_user";
  const status = isQuestion && pending ? "Waiting for you" : TOOL_STATUS_TEXT[item.status];
  const isNet = item.name === "network_access";
  const isCred = item.name === "credential_use";
  // Network and credential asks are decisions, not commands: their output is a one-line outcome.
  const isAsk = isNet || isCred || isQuestion;
  const meta: string[] = [];
  if (isAsk && !isQuestion && item.output && !pending) meta.push(item.output);
  if (item.via) meta.push("from a command");
  if (d.result) meta.push(d.result);
  if (item.durationMs !== undefined && !isAsk && !AGENT_CONTROL_TOOLS.has(item.name)) meta.push(fmtDuration(item.durationMs));
  const showPrompt = pending && (promptOpen || open);
  // A running command shows what it prints so far; its result replaces that when it ends.
  const streams = item.name === "bash" && item.status === "running";
  // A decision card is its own headline: the line above it would say the same.
  const cardOnly = pending && promptOpen && !open;
  return (
    <div className={cls("line-item", pending && "is-pending")} id={`item-${item.id}`}>
      {!cardOnly && (
        <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ToolGlyph item={item} />
          {d.label ? (
            <span className="line-label">{d.label}</span>
          ) : (
            <>
              <span className="line-verb">{item.status === "running" ? runningVerb(d.verb) : d.verb}</span>
              {d.target && !(isQuestion && showPrompt) && <span className={cls("line-target", !d.prose && "mono")}>{d.target}</span>}
            </>
          )}
          {meta.length > 0 && <span className="line-meta">· {meta.join(" · ")}</span>}
          {status && item.status !== "running" && (
            <span className={cls("line-status", pending ? "tone-attention" : item.status === "interrupted" ? "tone-muted" : "tone-error")}>
              {status}
            </span>
          )}
          {streams && !open ? (
            <span className="line-live">
              View live output
              <IconChevronRight size={13} />
            </span>
          ) : (
            <IconChevronRight className="chev" size={14} />
          )}
        </button>
      )}
      {open && !isAsk && (
        <div className="line-detail">
          <ToolInput item={item} />
          {streams && <LiveTail id={item.id} />}
          {item.output !== undefined && (
            <Section label={item.isError ? "Error output" : "Output"} copy={readable(item.output)}>
              <pre className={cls("code-plain", item.isError && "tone-error")}>{readable(item.output) || "(empty)"}</pre>
            </Section>
          )}
          <Facts item={item} />
        </div>
      )}
      {open && isAsk && !pending && (
        <div className="line-detail">
          {isQuestion ? <p className="small">{item.output}</p> : <Facts item={item} />}
        </div>
      )}
      {showPrompt &&
        (isQuestion ? (
          <QuestionPrompt item={item} sessionId={sessionId} />
        ) : isNet ? (
          <NetworkPrompt item={item} sessionId={sessionId} />
        ) : isCred ? (
          <CredentialPrompt item={item} sessionId={sessionId} />
        ) : (
          <ApprovalPrompt item={item} sessionId={sessionId} persona={persona} showInput={!open} />
        ))}
    </div>
  );
});

/** A running command's output so far: follows new lines until the reader scrolls up, and again once they scroll back down. */
function LiveTail({ id }: { id: string }) {
  const live = useLiveOutput(id);
  const ref = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [live?.text]);
  const onScroll = () => {
    const el = ref.current;
    if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  return (
    <Section label="Live output">
      <pre ref={ref} className="code-plain live-tail" onScroll={onScroll} tabIndex={0} aria-label="Live output" aria-live="off">
        {live?.text || "Waiting for output…"}
      </pre>
      {live && live.dropped > 0 && <p className="muted small">Showing the last 256 KB.</p>}
    </Section>
  );
}

function Facts({ item }: { item: ToolItem }) {
  const code = item.name === "bash" ? exitCode(item.output) : null;
  return (
    <dl className="facts small">
      <dt>Tool</dt>
      <dd className="mono">{item.name}</dd>
      {item.via && (
        <>
          <dt>Called by</dt>
          <dd>a command, with swan-tool; its result went to the command, not the model</dd>
        </>
      )}
      {item.durationMs !== undefined && (
        <>
          <dt>Duration</dt>
          <dd>{fmtDuration(item.durationMs)}</dd>
        </>
      )}
      {code !== null && (
        <>
          <dt>Exit status</dt>
          <dd>{code}</dd>
        </>
      )}
      {item.approvalReason && (
        <>
          <dt>Matched rule</dt>
          <dd className="mono">{item.approvalReason}</dd>
        </>
      )}
      {item.denyReason && (
        <>
          <dt>Deny reason</dt>
          <dd>{item.denyReason}</dd>
        </>
      )}
      {(item.name === "network_access" || item.name === "credential_use") && item.output && (
        <>
          <dt>Outcome</dt>
          <dd>{item.output}</dd>
        </>
      )}
    </dl>
  );
}

/**
 * Consecutive tool calls fold into one summary line ("Read 4 files, ran 3 commands"); while some
 * run it counts them ("Ran 3 commands, 1 still running") and only those show under it. Expanded,
 * the calls sit in one outlined box, a row each.
 */
const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const NO_ITEMS: ToolItem[] = [];

export const ToolGroup = memo(function ToolGroup({
  items,
  sessionId,
  persona,
  childrenOf,
}: {
  items: ToolItem[];
  sessionId: string;
  persona: PersonaSummary | null;
  childrenOf: Map<string, ToolItem[]>;
}) {
  const [open, setOpen] = useState(false);
  const running = items.filter((i) => i.status === "running");
  const failed = items.filter((i) => i.status === "error" || (i.isError && i.status !== "denied")).length;
  const denied = items.filter((i) => i.status === "denied").length;
  const ms = items.reduce((a, i) => a + (i.durationMs ?? 0), 0);
  // ms sums sequential and parallel calls alike; it is busy time, not wall time.
  return (
    <div className="line-item group" id={`item-${items[0].id}`}>
      <button type="button" className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
        {running.length ? (
          <Spinner size={11} />
        ) : (
          <span className={cls("glyph", failed ? "tone-error" : "tone-muted")} aria-hidden="true">
            ●
          </span>
        )}
        <span className="line-verb">{summarizeTools(items, true)}</span>
        <span className="line-meta">
          {failed > 0 && `· ${failed} failed `}
          {denied > 0 && `· ${denied} denied `}
          {ms > 0 && `· ${fmtDuration(ms)}`}
        </span>
        <IconChevronRight className="chev" size={14} />
      </button>
      {!open &&
        running.map((it) => (
          <div key={it.id} className={cls("group-running line-meta", !describeTool(it).label && "mono")}>
            {describeTool(it).label ?? (it.inputPreview || describeTool(it).target)}
          </div>
        ))}
      {open && (
        <div className="group-body group-box">
          {items.map((it) =>
            it.name === "agent" ? (
              <AgentLine key={it.id} item={it} sessionId={sessionId} persona={persona} subItems={childrenOf.get(it.id) ?? []} oldestPendingId={null} />
            ) : (
              <ToolLine key={it.id} item={it} sessionId={sessionId} persona={persona} promptOpen={false} />
            ),
          )}
        </div>
      )}
    </div>
  );
}, (a, b) =>
  a.sessionId === b.sessionId && a.persona === b.persona && sameList(a.items, b.items) && a.items.every((it) => sameList(a.childrenOf.get(it.id) ?? NO_ITEMS, b.childrenOf.get(it.id) ?? NO_ITEMS)));

function Section({ label, copy, children }: { label: string; copy?: string; children: ReactNode }) {
  return (
    <div className="section">
      <div className="section-label">
        <span>{label}</span>
        {copy ? <CopyButton text={copy} label={`Copy ${label.toLowerCase()}`} /> : null}
      </div>
      {children}
    </div>
  );
}

/** Line diff: common leading/trailing lines become context. */
export function DiffView({ oldText, newText }: { oldText: string; newText: string }) {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const rows: Array<{ sign: " " | "-" | "+"; text: string }> = [];
  for (let i = Math.max(0, pre - 2); i < pre; i++) rows.push({ sign: " ", text: a[i] });
  for (let i = pre; i < a.length - suf; i++) rows.push({ sign: "-", text: a[i] });
  for (let i = pre; i < b.length - suf; i++) rows.push({ sign: "+", text: b[i] });
  for (let i = a.length - suf; i < Math.min(a.length, a.length - suf + 2); i++) rows.push({ sign: " ", text: a[i] });
  return (
    <pre className="code diff" aria-label="Proposed change">
      {rows.map((r, i) => (
        <span key={i} className={cls("diff-line", r.sign === "-" ? "del" : r.sign === "+" ? "add" : "ctx")}>
          <span className="diff-sign" aria-label={r.sign === "-" ? "removed" : r.sign === "+" ? "added" : undefined}>
            {r.sign}
          </span>
          {r.text || " "}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

function ToolInput({ item }: { item: ToolItem }) {
  const tool = toolDisplayName(item.name).tool;
  const input = item.input;
  if (isRecord(input) && !toolDisplayName(item.name).server) {
    const path = str(input, ["path", "file_path", "filePath", "file"]);
    if (tool === "bash") {
      const cmd = str(input, ["command", "cmd"]);
      const cwd = str(input, ["cwd"]);
      if (cmd)
        return (
          <Section label={cwd ? `Command in ${cwd}` : "Command"} copy={cmd}>
            <pre className="code">
              <span className="sh-prompt" aria-hidden="true">
                ${" "}
              </span>
              {cmd}
            </pre>
          </Section>
        );
    }
    if (tool === "agent_message") {
      const m = str(input, ["message"]);
      if (m !== null)
        return (
          <Section label="Message" copy={m}>
            <pre className="code-plain">{m}</pre>
          </Section>
        );
    }
    if (tool === "edit_file") {
      const o = str(input, ["old_string"]);
      const n = str(input, ["new_string"]);
      if (o !== null || n !== null)
        return (
          <Section label={path ?? "Change"}>
            <DiffView oldText={o ?? ""} newText={n ?? ""} />
          </Section>
        );
    }
    if (tool === "write_file") {
      const c = str(input, ["content"]);
      if (c !== null) {
        const lines = c.split("\n");
        const shown = lines.slice(0, 200);
        return (
          <Section label={path ?? "New content"} copy={c}>
            <pre className="code diff">
              {shown.map((l, i) => (
                <span key={i} className="diff-line add">
                  <span className="diff-sign">+</span>
                  {l || " "}
                  {"\n"}
                </span>
              ))}
            </pre>
            {lines.length > shown.length && <p className="muted small">{lines.length - shown.length} more lines not shown.</p>}
          </Section>
        );
      }
    }
  }
  const text = prettyJson(input);
  return (
    <Section label="Input" copy={text}>
      <pre className="code">{text || "(none)"}</pre>
    </Section>
  );
}

// ---------- Decision cards ----------
// One shape for every decision: the command or host as the headline; Allow · Allow for this
// conversation ▾ · Deny; one Details fold. The same keys on every card while it has focus:
// A allows once, ⇧A for this conversation, D denies. "Always" has no key.

interface DecideHandle {
  decide(d: ApprovalDecision, pattern?: string): void;
  startDeny(): void;
}

function useDecisionKeys(handle: React.MutableRefObject<DecideHandle | null>) {
  return (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;
    const d = decisionForKey(e.key, e.shiftKey);
    if (!d) return;
    e.preventDefault();
    if (d === "deny") handle.current?.startDeny();
    else handle.current?.decide(d);
  };
}

function useAutoFocus(ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const ae = document.activeElement;
    if (!ae || ae === document.body) ref.current?.focus({ preventScroll: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

/** True while focus is inside the element: key hints show only then. */
function useFocusWithin() {
  const [inside, setInside] = useState(false);
  return {
    inside,
    props: {
      onFocus: () => setInside(true),
      onBlur: (e: React.FocusEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setInside(false);
      },
    },
  };
}

interface MenuChoice {
  label: ReactNode;
  hint?: string;
  decision: ApprovalDecision;
  pattern?: string;
}

/** The frame every decision card shares. */
function DecisionCard({
  item,
  sessionId,
  headline,
  children,
  details,
  more,
  sessionTitle,
}: {
  item: ToolItem;
  sessionId: string;
  headline: ReactNode;
  children?: ReactNode;
  details?: ReactNode;
  more: MenuChoice[];
  /** Tooltip for "Allow for this conversation": what it covers. */
  sessionTitle: string;
}) {
  const scope = useScope(sessionId);
  const ref = useRef<HTMLDivElement>(null);
  const handle = useRef<DecideHandle | null>(null);
  const onKeyDown = useDecisionKeys(handle);
  const focus = useFocusWithin();
  const [showDetails, setShowDetails] = useState(false);
  useAutoFocus(ref);
  const label = typeof headline === "string" ? headline : "Decision needed";
  return (
    <div ref={ref} id={`approval-${item.id}`} className="prompt decision" tabIndex={0} role="group" aria-label={label} onKeyDown={onKeyDown} {...focus.props}>
      <p className="decision-head">
        <span className="decision-dot" aria-hidden="true" />
        <strong>{headline}</strong>
      </p>
      {children}
      {item.reason && <p className="muted decision-why">{item.reason}</p>}
      <DecisionButtons
        item={item}
        sessionId={sessionId}
        handleRef={handle}
        more={more}
        sessionTitle={sessionTitle}
        details={details ? { open: showDetails, toggle: () => setShowDetails(!showDetails) } : undefined}
      />
      {details && showDetails && <div className="decision-details small">{details}</div>}
      {focus.inside && (
        <p className="prompt-keys">
          <Kbd>A</Kbd> allow · <Kbd>⇧A</Kbd> for this {scope.name} · <Kbd>D</Kbd> deny
        </p>
      )}
    </div>
  );
}

/** What a permission "for this …" lasts for: a run's are its own, until it ends. */
function useScope(sessionId: string): { name: string; until: string } {
  const { state } = useStore();
  const run = Object.values(state.runs).find((r) => r.sessionId === sessionId);
  return run ? { name: run.goal ? "goal" : "run", until: `the ${run.goal ? "goal" : "run"} ends` } : { name: "conversation", until: "the conversation is stopped" };
}

/** The agent's question, inline: a number or a click answers; "Type an answer" goes to the message box. */
function QuestionPrompt({ item, sessionId }: { item: ToolItem; sessionId: string }) {
  const { actions } = useStore();
  const input = item.input as { question?: string; options?: { label: string; description?: string }[]; multiple?: boolean };
  const options = input.options ?? [];
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const persona = useContext(PersonaName);
  useAutoFocus(ref);

  const send = async (chosen: string[]) => {
    if (busy) return;
    setBusy(true);
    const ok = await actions.approve(sessionId, item.id, { decision: "allow", answer: { selected: chosen } });
    if (!ok) setBusy(false);
  };
  const choose = (label: string) => {
    if (input.multiple) setSelected((s) => (s.includes(label) ? s.filter((x) => x !== label) : [...s, label]));
    else void send([label]);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const o = options[Number(e.key) - 1];
    if (!o || isEditableTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    choose(o.label);
  };

  return (
    <div ref={ref} id={`approval-${item.id}`} className="prompt decision question" tabIndex={0} role="group" aria-label={`Question: ${input.question ?? ""}`} onKeyDown={onKeyDown}>
      <p className="decision-head">
        <span className="decision-dot" aria-hidden="true" />
        <strong>{input.question}</strong>
      </p>
      {options.length > 0 && (
        <div className="question-options">
          {options.map((o, i) => {
            const on = selected.includes(o.label);
            return (
              <button
                key={o.label}
                type="button"
                className={cls("question-option", on && "is-on")}
                aria-pressed={input.multiple ? on : undefined}
                disabled={busy}
                onClick={() => choose(o.label)}
              >
                {i < 9 && <Kbd>{i + 1}</Kbd>}
                <span className="grow">
                  {o.label}
                  {o.description && <span className="muted"> · {o.description}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <div className="question-actions">
        {input.multiple && selected.length > 0 && (
          <button type="button" className="btn sm primary" disabled={busy} onClick={() => void send(selected)}>
            {busy && <Spinner size={10} />}
            Send
          </button>
        )}
        <button type="button" className="link-btn" disabled={busy} onClick={() => document.getElementById("composer-input")?.focus()}>
          Type an answer
        </button>
        <button type="button" className="link-btn muted" disabled={busy} onClick={() => void send([])}>
          Let {persona || "the agent"} decide
        </button>
      </div>
    </div>
  );
}

/** The persona's name, for "Let X decide" and "Always allow for X". */
export const PersonaName = createContext("");

function ApprovalPrompt({
  item,
  sessionId,
  persona,
  showInput,
}: {
  item: ToolItem;
  sessionId: string;
  persona: PersonaSummary | null;
  showInput: boolean;
}) {
  const scope = useScope(sessionId);
  const path = str(item.input, ["path", "file_path"]);
  const folder = path ? mountFor(path, persona) : null;
  const tool = toolDisplayName(item.name).tool;
  const command = tool === "bash" ? str(item.input, ["command", "cmd"]) : null;
  const headline = command !== null ? "Run this command?" : tool === "edit_file" || tool === "write_file" ? `${tool === "edit_file" ? "Edit" : "Write"} ${path ? basename(path) : "a file"}?` : `Use ${item.name}?`;
  // "npm test *": the commands this line needs, with any arguments (none for shells and interpreters).
  const patterns = item.allowPatterns ?? [];
  const listed = patterns.map((p) => `“${p}”`).join(", ");
  // An ask rule beats an allow rule, so "always" would not stop the asking: not offered then.
  const fromAskRule = item.approvalReason?.startsWith("ask:") ?? false;
  const name = persona?.name ?? "this persona";
  const more: MenuChoice[] =
    patterns.length && !fromAskRule ? [{ label: `Always allow for ${name}`, hint: `Adds ${listed} to its allow rules`, decision: "allow_always" }] : [];
  return (
    <DecisionCard
      item={item}
      sessionId={sessionId}
      headline={headline}
      more={more}
      sessionTitle={`Allows ${patterns.length ? `${listed}, with any arguments,` : command !== null ? "this exact command" : item.name} until ${scope.until}. It never edits the persona.`}
      details={
        <dl className="facts small">
          <dt>Rule</dt>
          <dd className="mono">{item.approvalReason || `${item.name} resolves to “ask” for this persona`}</dd>
          {item.uncoveredCommands && (
            <>
              <dt>Not covered</dt>
              <dd className="mono">{item.uncoveredCommands.join(", ")}</dd>
            </>
          )}
          {folder && (
            <>
              <dt>Folder</dt>
              <dd className="mono">
                {folder.mountPath} → {folder.hostPath} ({folder.mode === "rw" ? "read-write" : "read-only"})
              </dd>
            </>
          )}
          <dt>Effect</dt>
          <dd>{consequence(item, persona)}</dd>
        </dl>
      }
    >
      {command !== null ? <pre className="decision-code mono">{command}</pre> : showInput && <ToolInput item={item} />}
    </DecisionCard>
  );
}

/** The sandbox asked for a host that is not on the allowlist; the request waits. */
function NetworkPrompt({ item, sessionId }: { item: ToolItem; sessionId: string }) {
  const scope = useScope(sessionId);
  const host = str(item.input, ["host"]) ?? item.inputPreview;
  const target = item.inputPreview || host;
  const name = useContext(PersonaName) || "this persona";
  const wildcard = item.allowPatterns?.[0];
  const more: MenuChoice[] = [
    { label: `Always allow for ${name}`, hint: "Adds it to the persona's hosts", decision: "allow_always" },
    ...(wildcard ? [{ label: <>Allow <span className="mono">{wildcard}</span> for this {scope.name}</>, decision: "allow_session" as const, pattern: wildcard }] : []),
  ];
  return (
    <DecisionCard
      item={item}
      sessionId={sessionId}
      headline={
        <>
          Connect to <span className="mono">{target}</span>?
        </>
      }
      more={more}
      sessionTitle={`Allows ${host} until ${scope.until}. Allow alone lasts until this turn ends.`}
    >
      <p className="muted">Not on this persona's hosts; the request waits. Deny blocks it until the agent is stopped.</p>
    </DecisionCard>
  );
}

/** A credential ask: an `ask` rule matched and the request waits. */
function CredentialPrompt({ item, sessionId }: { item: ToolItem; sessionId: string }) {
  const scope = useScope(sessionId);
  const credential = str(item.input, ["credential"]) ?? "";
  const operation = str(item.input, ["operation"]) ?? item.inputPreview;
  const rule = str(item.input, ["rule"]);
  const name = useContext(PersonaName) || "this persona";
  return (
    <DecisionCard
      item={item}
      sessionId={sessionId}
      headline={
        <>
          Use <span className="mono">{credential}</span>?
        </>
      }
      more={[{ label: `Always allow for ${name}`, hint: rule ? `Makes “${rule}” an allow rule` : "Makes the rule an allow rule", decision: "allow_always" }]}
      sessionTitle={`Allows requests that match this rule until ${scope.until}. It never edits the persona.`}
      details={
        rule ? (
          <dl className="facts small">
            <dt>Rule</dt>
            <dd className="mono">ask: {rule}</dd>
          </dl>
        ) : undefined
      }
    >
      <pre className="decision-code mono">{operation}</pre>
    </DecisionCard>
  );
}

function DecisionButtons({
  item,
  sessionId,
  handleRef,
  more,
  sessionTitle,
  details,
}: {
  item: ToolItem;
  sessionId: string;
  handleRef: React.MutableRefObject<DecideHandle | null>;
  more: MenuChoice[];
  sessionTitle: string;
  details?: { open: boolean; toggle: () => void };
}) {
  const scope = useScope(sessionId);
  const { actions } = useStore();
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [denying, setDenying] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reason, setReason] = useState("");
  const reasonRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const decide = async (decision: ApprovalDecision, pattern?: string) => {
    if (busy) return;
    setBusy(decision);
    setMenuOpen(false);
    const body = decision === "deny" && reason.trim() ? { decision, reason: reason.trim() } : { decision, ...(pattern ? { pattern } : {}) };
    const ok = await actions.approve(sessionId, item.id, body);
    if (!ok) setBusy(null);
  };
  handleRef.current = { decide: (d, p) => void decide(d, p), startDeny: () => setDenying(true) };

  useEffect(() => {
    if (denying) reasonRef.current?.focus();
  }, [denying]);
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onDown = (e: PointerEvent) => {
      if (!menuRef.current?.parentElement?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menuOpen]);

  if (denying) {
    return (
      <form
        className="deny-form"
        onSubmit={(e) => {
          e.preventDefault();
          void decide("deny");
        }}
      >
        <label className="field grow">
          <span className="field-label">Reason for the agent (optional)</span>
          <input
            ref={reasonRef}
            className="input"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDenying(false);
              }
            }}
            disabled={busy !== null}
          />
        </label>
        <div className="deny-actions">
          <button type="submit" className="btn sm danger" disabled={busy !== null}>
            {busy === "deny" && <Spinner size={10} />}
            Deny
          </button>
          <button type="button" className="btn sm" onClick={() => setDenying(false)} disabled={busy !== null}>
            Cancel
          </button>
        </div>
      </form>
    );
  }
  return (
    <div className="prompt-actions">
      <button type="button" className="btn sm primary" disabled={busy !== null} onClick={() => void decide("allow")}>
        {busy === "allow" && <Spinner size={10} />}
        Allow
      </button>
      <div className="split-btn">
        <button type="button" className="btn sm" disabled={busy !== null} title={sessionTitle} onClick={() => void decide("allow_session")}>
          {busy === "allow_session" && <Spinner size={10} />}
          Allow for this {scope.name}
        </button>
        {more.length > 0 && (
          <button
            type="button"
            className="btn sm split-more"
            aria-label="More ways to allow"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={busy !== null}
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <IconChevronDown size={14} />
          </button>
        )}
        {menuOpen && (
          <div
            ref={menuRef}
            role="menu"
            className="popover decision-menu"
            onKeyDown={(e) => {
              const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
              const i = items.indexOf(document.activeElement as HTMLElement);
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setMenuOpen(false);
              } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
              }
              e.stopPropagation(); // not the card's A / D keys
            }}
          >
            {more.map((m, i) => (
              <button key={i} type="button" role="menuitem" className="menu-item stacked" onClick={() => void decide(m.decision, m.pattern)}>
                <span>{m.label}</span>
                {m.hint && <span className="small muted">{m.hint}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <button type="button" className="btn sm ghost" disabled={busy !== null} onClick={() => setDenying(true)}>
        Deny
      </button>
      {details && (
        <>
          <span className="grow" />
          <button type="button" className="link-btn small muted" aria-expanded={details.open} onClick={details.toggle}>
            Details
          </button>
        </>
      )}
    </div>
  );
}

// ---------- Sub-agents ----------

/** The parent-facing reply to a background start or a question; not a report. */
function isHandoff(output: string): boolean {
  return /^\s*\{\s*"status"\s*:\s*"(running|question)"/.test(output);
}

function agentGlyph(item: ToolItem, state: AgentRun["state"] | null, live: boolean, attention: boolean): ToolItem["status"] {
  if (attention || item.status === "pending_approval") return "pending_approval";
  if (live) return "running";
  if (state === "stopped") return "interrupted";
  if (state === "error") return "error";
  return item.status === "running" ? "done" : item.status;
}

function agentStatus(item: ToolItem, state: AgentRun["state"] | null, live: boolean): { text: string; tone: string } | null {
  if (state === "asking") return { text: "Asked a question", tone: "tone-attention" };
  if (live) return null;
  if (state === "stopped") return { text: item.status === "interrupted" ? "Interrupted" : "Stopped", tone: "tone-muted" };
  if (state === "error" || item.status === "error") return { text: "Failed", tone: "tone-error" };
  const t = item.status === "running" ? null : TOOL_STATUS_TEXT[item.status];
  return t ? { text: t, tone: item.status === "interrupted" ? "tone-muted" : "tone-error" } : null;
}

const NONE: ToolItem[] = [];

/** An `agent` call: one line; its own tool calls and its report show indented when expanded. */
export const AgentLine = memo(function AgentLine({
  item,
  sessionId,
  persona,
  subItems,
  nested = NONE,
  oldestPendingId,
}: {
  item: ToolItem;
  sessionId: string;
  persona: PersonaSummary | null;
  subItems: ToolItem[];
  /** What the agents it started did: those of a goal's agent. */
  nested?: ToolItem[];
  oldestPendingId: string | null;
}) {
  const { actions } = useStore();
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const now = useNow(agentLive(item) || item.status === "pending_approval" ? 1000 : 3_600_000); // a finished one has no clock
  const d = describeTool(item);
  const run = item.agent;
  const st = agentState(item);
  const live = agentLive(item);
  const asking = st === "asking";
  const pendingChild = [...subItems, ...nested].some((c) => c.status === "pending_approval");
  const expanded = open || pendingChild;
  const started = Date.parse(run?.startedAt ?? item.ts);
  const ms = run?.endedAt
    ? Date.parse(run.endedAt) - started
    : (item.durationMs ?? (live || item.status === "pending_approval" ? Math.max(0, now - started) : undefined));
  const uses = subItems.filter((c) => c.name !== "ask_parent").length;
  // The model, sub-agent and context are in the details; the line says what and how far.
  const meta: string[] = [`${uses} ${uses === 1 ? "step" : "steps"}`];
  // A paused agent's clock says nothing useful; the status says it is waiting.
  if (!asking && ms !== undefined && Number.isFinite(ms) && ms >= 0) meta.push(fmtDuration(ms));
  const status =
    pendingChild || item.status === "pending_approval" ? { text: "Decision needed", tone: "tone-attention" } : agentStatus(item, st, live);
  const lastChild = subItems[subItems.length - 1];
  const lastAsk = [...subItems].reverse().find((c) => c.name === "ask_parent");
  const peek = asking
    ? `Asked: ${run?.question ?? (lastAsk ? describeTool(lastAsk).target : "")}`
    : lastChild
      ? `${describeTool(lastChild).verb} ${describeTool(lastChild).target}`
      : null;
  const report = !live && item.output !== undefined && !isHandoff(item.output) ? readable(item.output) : undefined;
  const canStop = !!(run?.background || run?.helper) && live;

  const line = (
    <button type="button" className={cls("line", canStop && "grow")} aria-expanded={expanded} onClick={() => setOpen(!open)}>
      <ToolGlyph item={{ ...item, status: agentGlyph(item, st, live, pendingChild || asking) }} />
      <span className="line-verb">Agent</span>
      <span className="line-target">{d.target}</span>
      <span className="line-meta">· {meta.join(" · ")}</span>
      {status && <span className={cls("line-status", status.tone)}>{status.text}</span>}
      <IconChevronRight className="chev" size={14} />
    </button>
  );
  return (
    <div className={cls("line-item agent", pendingChild && "is-pending")} id={`item-${item.id}`}>
      {canStop && run ? (
        <div className="row gap">
          {line}
          <button
            type="button"
            className="link-btn line-action"
            aria-label={`Stop the agent ${d.target}`}
            disabled={stopping}
            onClick={async () => {
              setStopping(true);
              await actions.stopAgent(sessionId, run.id);
              setStopping(false);
            }}
          >
            {stopping ? "Stopping…" : "Stop"}
          </button>
        </div>
      ) : (
        line
      )}
      {!expanded && live && peek && <div className="agent-peek line-meta">⎿ {peek}</div>}
      {expanded && (
        <div className="group-body agent-body">
          {run && <AgentFacts item={item} run={run} persona={persona} />}
          {subItems.length === 0 && live && <p className="line-meta">No tool calls yet.</p>}
          {subItems.map((c) =>
            c.name === "ask_parent" ? (
              <AskParentLines key={c.id} item={c} />
            ) : c.name === "agent" && c.agent ? (
              <AgentLine key={c.id} item={c} sessionId={sessionId} persona={persona} subItems={nested.filter((x) => x.parentId === c.id)} oldestPendingId={oldestPendingId} />
            ) : (
              <ToolLine key={c.id} item={c} sessionId={sessionId} persona={persona} promptOpen={c.id === oldestPendingId} />
            ),
          )}
          {report !== undefined && open && (
            <div className="agent-report">
              <div className="section-label">
                <span>Report</span>
                <CopyButton text={report} label="Copy report" />
              </div>
              <div className="msg-model">
                <Markdown text={report || "(empty)"} />
              </div>
            </div>
          )}
        </div>
      )}
      {item.status === "pending_approval" && (
        <ApprovalPrompt item={item} sessionId={sessionId} persona={persona} showInput={!open} />
      )}
    </div>
  );
}, (a, b) => a.item === b.item && a.sessionId === b.sessionId && a.persona === b.persona && a.oldestPendingId === b.oldestPendingId && sameList(a.subItems, b.subItems) && sameList(a.nested ?? NONE, b.nested ?? NONE));

function AgentFacts({ item, run, persona }: { item: ToolItem; run: AgentRun; persona: PersonaSummary | null }) {
  const { state } = useStore();
  // AgentRun does not say whether the parent chose the model. It did for "auto", for a sub-agent
  // configured as auto (known once Settings has loaded the persona), and when it passed a model.
  const configured = persona ? state.drafts[persona.id]?.base.subagents?.agents.find((a) => a.name === run.name) : undefined;
  // Older transcripts have no `auto`: fall back to what the call and the persona say.
  const byParent =
    run.auto ??
    (run.name === "auto" || configured?.model === "auto" || (isRecord(item.input) && (typeof item.input.model === "string" || typeof item.input.effort === "string")));
  const model = [modelLabel(state, run.model), run.model.effort && `${EFFORT_LABEL[run.model.effort].toLowerCase()} effort`].filter(Boolean).join(" · ");
  return (
    <dl className="facts small agent-facts">
      <dt>Sub-agent</dt>
      <dd>{run.name === "auto" ? "Auto" : byParent ? `${run.name} (Auto)` : run.name}</dd>
      <dt>Model</dt>
      <dd>
        {model}
        {byParent && ", chosen by the parent"}
      </dd>
      <dt>Context</dt>
      <dd>{run.context === "fork" ? "Forked from this conversation" : "Brief only"}</dd>
      <dt>Runs</dt>
      <dd>{run.background ? "In the background" : run.helper ? "Beside the goal’s other sub-agents" : "While this conversation waits"}</dd>
      <dt>Turns</dt>
      <dd>
        {run.turns} of {run.maxTurns}
      </dd>
      <dt>Brief</dt>
      <dd className="agent-brief">{run.brief}</dd>
    </dl>
  );
}

/** A sub-agent's `ask_parent` call: the question, then the answer once the parent replies. */
function AskParentLines({ item }: { item: ToolItem }) {
  const question = str(item.input, ["question"]) ?? item.inputPreview;
  const answered = item.status === "done" && !item.isError && item.output !== undefined;
  return (
    <>
      <div className="line-item" id={`item-${item.id}`}>
        <div className="line static">
          <span className="glyph tone-attention" aria-hidden="true">
            ?
          </span>
          <span className="line-verb">Asked the parent</span>
          <span className="line-target plain">{question}</span>
          {!answered && item.status !== "running" && <span className="line-status tone-muted">Not answered</span>}
        </div>
      </div>
      {answered && (
        <div className="line-item">
          <div className="line static">
            <span className="glyph tone-muted" aria-hidden="true">
              ↳
            </span>
            <span className="line-verb">Answer</span>
            <span className="line-target plain">{readable(item.output ?? "")}</span>
          </div>
        </div>
      )}
    </>
  );
}

/** What was pasted into a sent message, folded to a chip that opens it in place. */
function SentPaste({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="sent-paste-wrap">
      <button type="button" className="sent-paste" aria-expanded={open} aria-controls={id} title={open ? undefined : text.slice(0, 400)} onClick={() => setOpen(!open)}>
        <IconFile size={14} className="att-icon" />
        <span>Pasted text</span>
        <span className="small muted">{pasteLabel(text)}</span>
        <IconChevronDown size={13} className={cls("sent-paste-chev", open && "is-open")} />
      </button>
      {open && (
        <div className="sent-paste-text" id={id}>
          {text}
        </div>
      )}
    </div>
  );
}

/** Text of a sent message, with its quotes; a long one shows its first lines and "Show all". */
function FoldedText({ text }: { text: string }) {
  const long = isLongText(text);
  const [open, setOpen] = useState(false);
  const id = useId();
  const body = /^>( |$)/m.test(text)
    ? splitQuotes(text).map((p, i) => (
        <div key={i} className={p.quote ? "user-quote" : "user-reply"}>
          {p.text}
        </div>
      ))
    : text;
  if (!long) return <>{body}</>;
  return (
    <>
      <div className={cls("user-fold", !open && "is-folded")} id={id}>
        {body}
      </div>
      <button type="button" className="show-all" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? "Show less" : `Show all · ${lineCount(text)} lines`}
        <IconChevronDown size={13} className={cls("sent-paste-chev", open && "is-open")} />
      </button>
    </>
  );
}
