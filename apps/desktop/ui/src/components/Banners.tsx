import { useEffect, useState } from "react";
import type { RuntimeStatus } from "@ph/shared";
import { appVersion, remoteHost } from "../api";
import { useStore } from "../store";
import { cls, loadPref, runtimeLevel, runtimeProblems, savePref, versionGap } from "../util";
import { IconAlert, IconCheck, IconInfo, IconUnplug, IconWarning, IconX } from "./icons";
import { CopyButton, Spinner } from "./ui";

function useCountdown(target: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!target) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [target]);
  return target ? Math.max(0, Math.ceil((target - now) / 1000)) : null;
}

/** One quiet line when live updates dropped. A reconnect never replays a tool or approval action. */
export function ConnectionLine() {
  const { state, actions } = useStore();
  const secs = useCountdown(state.ws.status === "closed" ? state.ws.nextRetryAt : null);
  if (!state.loaded || state.ws.status === "open") return null;
  if (state.ws.status === "connecting" && state.ws.attempt === 0) return null;
  return (
    <div className="line-banner warn" role="status">
      <IconUnplug size={16} />
      <span>
        <strong>{state.server === "unreachable" ? `Cannot reach the Swan server${remoteHost() ? ` on ${remoteHost()}` : ""}.` : "Reconnecting."}</strong>{" "}
        {state.ws.status === "connecting" ? "Trying now…" : secs !== null ? `Next try in ${secs} s.` : ""} What you see may be out of
        date; nothing is replayed automatically.
      </span>
      <button type="button" className="btn sm" onClick={actions.retryConnection} disabled={state.ws.status === "connecting"}>
        Retry now
      </button>
    </div>
  );
}

type PodmanNeed = NonNullable<RuntimeStatus["needs"]>;

export function PodmanNeedText({ needs }: { needs: PodmanNeed }) {
  const host = remoteHost();
  if (host && needs === "install") return <>Podman is not installed on {host}. Install it there, then check again.</>;
  return needs === "install" ? (
    <>
      Podman is not installed. Install it with <code>brew install podman</code> or{" "}
      <a href="https://podman-desktop.io" target="_blank" rel="noopener noreferrer">
        Podman Desktop
      </a>
      , then check again.
    </>
  ) : (
    <>Podman has no machine yet. Setting one up downloads about 1 GB, once.</>
  );
}

export function PodmanActions({ needs }: { needs: PodmanNeed }) {
  const { actions } = useStore();
  return needs === "install" ? (
    <>
      {!remoteHost() && <CopyButton text="brew install podman" label="Copy command" showLabel />}
      <button type="button" className="btn sm" onClick={() => void actions.prepareRuntime("retry")}>
        Check again
      </button>
    </>
  ) : (
    <button type="button" className="btn sm primary" onClick={() => void actions.prepareRuntime("setup")}>
      Set up Podman
    </button>
  );
}

export function RuntimeLine() {
  const { state, actions } = useStore();
  const r = state.runtime;
  const level = runtimeLevel(r);
  if (!r || level === "ok" || level === "unknown") return null;
  if (r.needs && !r.busy) {
    // Before the first persona, the first-run card shows this as its first step.
    if (state.personas.length === 0) return null;
    return (
      <div className="line-banner warn" role="status">
        <IconWarning size={16} />
        <span>
          <PodmanNeedText needs={r.needs} />
        </span>
        <PodmanActions needs={r.needs} />
      </div>
    );
  }
  const text = r.busy
    ? `Sandbox: ${r.busy}…`
    : !r.available
      ? `${r.runtime || "Container runtime"} is not available.`
      : `Sandbox not ready: ${runtimeProblems(r).join(", ") || r.errors[0] || "unknown problem"}.`;
  return (
    <div className={cls("line-banner", r.busy ? "info" : "warn")} role="status">
      {r.busy ? <Spinner size={14} /> : <IconWarning size={16} />}
      <span>{text}</span>
      <button type="button" className="btn sm" onClick={actions.openSwanSettings}>
        Open Swan settings
      </button>
    </div>
  );
}

const VERSION_KEY = "swan.versionLine.v1"; // the pair of versions the line was closed for

/** A Swan on another machine is updated on its own: say when it isn't the app's version, and what to run. */
export function VersionLine() {
  const { state } = useStore();
  const host = remoteHost();
  const app = appVersion();
  const gap = versionGap(app, state.serverVersion);
  const pair = `${app}/${state.serverVersion}`;
  const [closed, setClosed] = useState(() => loadPref(VERSION_KEY, { pair: "" }).pair);
  if (!host || !gap || closed === pair) return null;
  const server = state.serverVersion === "older" ? "an older version" : state.serverVersion;
  const update = `curl -fsSL https://raw.githubusercontent.com/Anefu/swan/main/install-server.sh | bash -s -- ${app} && swan-server restart`;
  return (
    <div className="line-banner info" role="status">
      <IconInfo size={16} />
      <span>
        Swan on {host} is {server}, this app is {app}.{" "}
        {gap === "server" ? "Until it is updated, parts of the app may not work. Goals go on after the restart." : "Update the app to match."}
      </span>
      {gap === "server" && <CopyButton text={update} label="Copy the command to run there" showLabel />}
      <button
        type="button"
        className="icon-btn sm"
        aria-label="Close"
        onClick={() => {
          savePref(VERSION_KEY, { pair });
          setClosed(pair);
        }}
      >
        <IconX size={14} />
      </button>
    </div>
  );
}

/** Once, after tool permissions became deny → ask → allow: the ask rules that now win over an allow rule. */
export function RuleOrderLine() {
  const { state, actions } = useStore();
  const [open, setOpen] = useState(false);
  const note = state.ruleOrder;
  if (!note) return null;
  const count = note.personas.reduce((n, p) => n + p.rules.length, 0);
  return (
    <div className="line-banner info rule-order" role="status">
      <IconInfo size={16} />
      <span className="grow">
        Rules now apply deny, then ask, then allow. {count === 1 ? "1 ask rule now asks" : `${count} ask rules now ask`} where an allow rule let calls
        through.{" "}
        <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Hide" : "Show"}
        </button>
        {open && (
          <ul className="rule-order-list small">
            {note.personas.flatMap((p) =>
              p.rules.map((r) => (
                <li key={`${p.personaId} ${r.ask}`}>
                  {p.name}: ask <span className="mono">{r.ask}</span> over allow <span className="mono">{r.allow.join(", ")}</span>
                </li>
              )),
            )}
          </ul>
        )}
      </span>
      <button type="button" className="btn sm" onClick={() => void actions.dismissRuleOrder()}>
        Got it
      </button>
    </div>
  );
}

/** Full-screen states before the app can work at all. */
export function ServerGate() {
  const { state, actions } = useStore();
  const secs = useCountdown(state.ws.status === "closed" ? state.ws.nextRetryAt : null);
  let title: string;
  let body: React.ReactNode = null;
  if (state.server === "no-token") {
    title = "Swan server not running";
    body = (
      <>
        <p>
          The page has no API token yet. The server writes it to <code>~/.swan/api-token</code> when it starts (in development:{" "}
          <code>pnpm dev</code> at the repository root).
        </p>
        <p className="muted">
          <Spinner size={10} /> Waiting for the server. This page reloads by itself.
        </p>
        <button type="button" className="btn primary" onClick={() => window.location.reload()}>
          Reload now
        </button>
      </>
    );
  } else if (state.server === "unauthorized") {
    title = "API token rejected";
    body = (
      <>
        <p>The server did not accept this page's token. It probably restarted with a new one.</p>
        <button type="button" className="btn primary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </>
    );
  } else if (state.server === "unreachable") {
    title = "Cannot reach the Swan server";
    body = (
      <>
        <p>Nothing answers on <code>/api</code>. Swan restarts its server if it stopped; Help → Show Server Log says why.</p>
        <p className="muted">{state.ws.status === "connecting" ? "Trying again…" : secs !== null ? `Next try in ${secs} s.` : ""}</p>
        <button type="button" className="btn primary" onClick={actions.retryConnection}>
          Retry now
        </button>
      </>
    );
  } else {
    title = "Connecting…";
  }
  return (
    <div className="gate">
      <div className="wordmark gate-mark">Swan</div>
      <div className="card gate-card" role="status">
        <h1>
          {state.server === "loading" && <Spinner size={14} />} {title}
        </h1>
        {body}
      </div>
    </div>
  );
}

export function Toasts() {
  const { state, actions } = useStore();
  return (
    <div className="toasts" aria-live="polite">
      {state.toasts.map((t) => (
        <ToastView key={t.id} {...t} onDismiss={actions.dismissToast} />
      ))}
    </div>
  );
}

function ToastView({
  id,
  kind,
  title,
  text,
  action,
  onDismiss,
}: {
  id: number;
  kind: "info" | "success" | "warn" | "error";
  title?: string;
  text: string;
  action?: { label: string; run: () => void };
  onDismiss: (id: number) => void;
}) {
  const [hover, setHover] = useState(false);
  useEffect(() => {
    if (hover) return;
    // Time to reach an Undo.
    const t = window.setTimeout(() => onDismiss(id), kind === "error" ? 9000 : action ? 8000 : 5000);
    return () => window.clearTimeout(t);
  }, [hover, id, kind, action, onDismiss]);
  const Icon = kind === "success" ? IconCheck : kind === "error" ? IconAlert : kind === "warn" ? IconWarning : IconInfo;
  const prefix = kind === "error" ? "Error" : kind === "warn" ? "Warning" : null;
  if (action)
    return (
      <div className="toast toast-action" role="status" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
        <span className="toast-text grow">{text}</span>
        <button
          type="button"
          className="link-btn toast-undo"
          onClick={() => {
            action.run();
            onDismiss(id);
          }}
        >
          {action.label}
        </button>
        <button type="button" className="icon-btn sm" aria-label="Dismiss" onClick={() => onDismiss(id)}>
          <IconX />
        </button>
      </div>
    );
  return (
    <div
      className={cls("toast", `toast-${kind}`)}
      role={kind === "error" ? "alert" : "status"}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
    >
      <Icon className="toast-icon" size={16} />
      <div className="toast-body">
        {(title ?? prefix) && <div className="toast-title">{title ?? prefix}</div>}
        <div className="toast-text">{text}</div>
      </div>
      <button type="button" className="icon-btn sm" aria-label="Dismiss" onClick={() => onDismiss(id)}>
        <IconX />
      </button>
    </div>
  );
}
