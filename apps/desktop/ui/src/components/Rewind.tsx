import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatItem, RewindInfo, RewindMode } from "@ph/shared";
import { api } from "../api";
import { useStore } from "../store";
import { cls, errorMessage } from "../util";
import { Spinner } from "./ui";

const OPTIONS: { mode: RewindMode; label: string; hint: string }[] = [
  { mode: "both", label: "Files and conversation", hint: "As if this message was never sent" },
  { mode: "conversation", label: "Conversation only", hint: "Keep the files as they are now" },
  { mode: "files", label: "Files only", hint: "Keep the conversation" },
];

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/** What changed after the message, in one line. */
export function afterLine(info: RewindInfo): string {
  const parts: string[] = [];
  if (info.files) parts.push(`${n(info.files, "file", "files")} changed`);
  if (info.commands) parts.push(`${n(info.commands, "command", "commands")} ran`);
  if (!parts.length) return "No files changed and no commands ran after it";
  return `${parts.join(" and ")} after it`;
}

/** "Rewind to before this message": files and conversation, the conversation only, or the files only. */
export function RewindMenu({ sessionId, itemId, onClose }: { sessionId: string; itemId: string; onClose: (focusBack: boolean) => void }) {
  const { actions } = useStore();
  const [info, setInfo] = useState<RewindInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<RewindMode | null>(null);
  const [active, setActive] = useState(0);
  const [overwrite, setOverwrite] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    api.rewindInfo(sessionId, itemId).then(
      (i) => alive && setInfo(i),
      (e) => alive && setError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [sessionId, itemId]);
  const usable = (m: RewindMode) => m === "files" || !info || info.canRewindConversation;
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>(`[data-i="${active}"]`)?.focus();
  }, [active, info]);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [onClose]);

  const run = async (mode: RewindMode) => {
    if (busy || !usable(mode)) return;
    setBusy(mode);
    const r = await actions.rewind(sessionId, itemId, mode, { overwriteEdits: overwrite });
    setBusy(null);
    onClose(false);
    if (r && mode !== "files") document.getElementById("composer-input")?.focus();
  };

  return (
    <div
      ref={ref}
      className="popover rewind-menu"
      role="menu"
      aria-label="Rewind to before this message"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setActive((a) => (a + (e.key === "ArrowDown" ? 1 : OPTIONS.length - 1)) % OPTIONS.length);
        }
      }}
    >
      <div className="rewind-head">
        <span className="strong">Rewind to before this message</span>
        <span className="small muted">{error ? error : info ? afterLine(info) : <Spinner size={10} />}</span>
      </div>
      {OPTIONS.map((o, i) => (
        <button
          key={o.mode}
          type="button"
          role="menuitem"
          data-i={i}
          className={cls("rewind-option", i === active && "is-active")}
          disabled={!!busy || !usable(o.mode)}
          onMouseEnter={() => setActive(i)}
          onClick={() => void run(o.mode)}
        >
          <span>
            {o.label} {busy === o.mode && <Spinner size={10} />}
          </span>
          <span className="small muted">{usable(o.mode) ? o.hint : "Not for messages sent before Swan 0.6"}</span>
        </button>
      ))}
      {!!info?.edited.length && (
        <div className="rewind-edited">
          <p className="small">
            {info.edited.length === 1 ? (
              <>
                <span className="mono">{info.edited[0]}</span> changed after the agent's last edit, so it's kept as it is.
              </>
            ) : (
              <>
                {info.edited.length} files changed after the agent's last edit, so they're kept as they are:{" "}
                <span className="mono">{info.edited.slice(0, 3).join(", ")}</span>
                {info.edited.length > 3 ? ` and ${info.edited.length - 3} more` : ""}.
              </>
            )}
          </p>
          <label className="check-row small">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
            <span>Overwrite {info.edited.length === 1 ? "my edits to it" : "my edits to them"} too</span>
          </label>
        </div>
      )}
      <p className="small muted rewind-note">
        Commands can't be undone{info?.lost ? `, and ${n(info.lost, "file a command changed", "files commands changed")} can't be put back` : ""}. Rewound messages go back in the box to edit.
      </p>
    </div>
  );
}

/** "Edit and resend": the message in place; sending rewinds files and conversation to before it, then sends the edit. */
export function EditMessage({ item, sessionId, onDone }: { item: Extract<ChatItem, { kind: "user" }>; sessionId: string; onDone: () => void }) {
  const { actions } = useStore();
  const [text, setText] = useState(item.text);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 320)}px`;
  }, [text]);
  useEffect(() => {
    const ta = ref.current;
    ta?.focus();
    ta?.setSelectionRange(ta.value.length, ta.value.length);
  }, []);
  const send = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    const r = await actions.rewind(sessionId, item.id, "both", { quiet: true, toBox: false });
    if (r) await actions.sendMessage(sessionId, value, (item.attachments ?? []).map((a) => a.id), undefined, item.mentions);
    setBusy(false);
    onDone();
  };
  return (
    <div className="edit-message">
      <textarea
        ref={ref}
        value={text}
        aria-label="Edit your message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onDone();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
        spellCheck
      />
      <div className="edit-message-foot">
        <span className="small muted grow">Sending rewinds files and conversation to before this message.</span>
        <button type="button" className="btn ghost sm" onClick={onDone} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="btn primary sm" onClick={() => void send()} disabled={busy || !text.trim()}>
          {busy ? <Spinner size={10} /> : "Resend"}
        </button>
      </div>
    </div>
  );
}
