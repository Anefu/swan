import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { RUN_LIVE, type ChatItem, type PlaybookSummary, type RunDetail, type RunIteration, type RunStep, type RunSummary, type Suggestion } from "@ph/shared";
import { api } from "../api";
import { usePendingApprovals, useSelectedPersona, useStore } from "../store";
import { cls, errorMessage, fmtDuration, fmtSpend, fmtUsd, relTime, useNow } from "../util";

const clockTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
import { Card, CardHead, focusPaneHead, PaneHead } from "./Cards";
import { renderItems } from "./Conversation";
import { AgentNames, PersonaName } from "./Items";
import { NeedCard } from "./Goals";
import { IconChevronLeft } from "./icons";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Fold, Spinner } from "./ui";

// ---------- what a run is doing ----------

const live = (r: RunSummary) => RUN_LIVE.includes(r.status);

/** "Sleeping · wakes at 16:00", "Waiting for you", "Done · CI is failed; nothing deployed". */
export function runStatusText(r: RunSummary, now: number, asking = false): string {
  // A step's approval card waits inside a running step.
  if (asking && (r.status === "running" || r.status === "waiting")) return "Waiting for you";
  switch (r.status) {
    case "sleeping":
      return r.wakeAt ? `Sleeping · wakes ${Date.parse(r.wakeAt) - now < 86_400_000 ? `at ${clockTime(r.wakeAt)}` : relTime(r.wakeAt, now).replace(/ ago$/, "")}` : "Sleeping";
    case "running":
      return r.statusDetail ? `Running · ${r.statusDetail}` : "Running";
    case "waiting":
      return "Waiting for you";
    case "queued":
      return r.statusDetail ?? "Queued";
    case "paused":
      return r.statusDetail ? `Paused · ${r.statusDetail}` : "Paused";
    case "done":
      return r.statusDetail && r.statusDetail !== "Finished" ? `Done · ${r.statusDetail}` : "Done";
    case "failed":
      return `Failed · ${r.statusDetail ?? ""}`;
    case "stopped":
      return "Stopped";
  }
}

function RunGlyph({ r }: { r: RunSummary }) {
  if (r.status === "running" || r.status === "queued") return <Spinner size={11} label="Running" />;
  if (r.status === "waiting" || r.status === "paused" || r.status === "failed")
    return (
      <span className={cls("glyph", r.status === "failed" ? "tone-error" : "tone-attention")} aria-hidden="true">
        !
      </span>
    );
  if (r.status === "sleeping") return <span className="run-ring" aria-hidden="true" />;
  return (
    <span className="glyph tone-muted" aria-hidden="true">
      ●
    </span>
  );
}

const runName = (r: RunSummary) => (
  <>
    {r.playbook}
    {r.key && <span className="mono small"> {r.key}</span>}
  </>
);

/** The short thing at the end of a run's row: elapsed, wake time, or Resume. */
function RunEnd({ r, now }: { r: RunSummary; now: number }) {
  const { actions } = useStore();
  if (r.status === "paused")
    return (
      <button
        type="button"
        className="link-btn small"
        onClick={(e) => {
          e.stopPropagation();
          void api.controlRun(r.id, "resume").catch((err) => actions.reportError(err, "Could not resume"));
        }}
      >
        Resume
      </button>
    );
  if (r.status === "sleeping" && r.wakeAt) return <span className="small muted">{clockTime(r.wakeAt)}</span>;
  if (live(r)) return <span className="small muted">{fmtDuration(now - Date.parse(r.startedAt))}</span>;
  return <span className="small muted">{relTime(r.endedAt ?? r.updatedAt, now)}</span>;
}

function RunRow({ r, now }: { r: RunSummary; now: number }) {
  const { actions } = useStore();
  const asking = usePendingApprovals().some((a) => a.sessionId === r.sessionId);
  const why = asking || r.status === "paused" || r.status === "failed" || r.status === "waiting" ? runStatusText(r, now, asking) : r.status === "running" && r.statusDetail ? r.statusDetail : null;
  return (
    <div className="rcard-row run-row">
      <RunGlyph r={r} />
      <button type="button" className="run-open grow" onClick={() => actions.openRun(r.id)} aria-label={`${r.playbook}${r.key ? ` ${r.key}` : ""}: ${runStatusText(r, now)}. Open`}>
        {runName(r)}
        {why && <span className="muted"> · {why}</span>}
      </button>
      <span className="end">
        <RunEnd r={r} now={now} />
      </span>
    </div>
  );
}

// ---------- rail cards ----------

/** Live runs of the persona: what each is doing, and a way to its page. */
export function RunsCard({ personaId }: { personaId: string }) {
  const { state, actions } = useStore();
  const runs = useMemo(() => Object.values(state.runs).filter((r) => r.personaId === personaId && live(r)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [state.runs, personaId]);
  const now = useNow(runs.some((r) => r.status === "running" || r.status === "queued") ? 1000 : 30_000);
  if (!runs.length && !Object.values(state.runs).some((r) => r.personaId === personaId)) return null;
  return (
    <Card>
      <CardHead
        id="ov-runs"
        title="Runs"
        summary={runs.length ? String(runs.length) : "None running"}
        onOpen={() => {
          actions.openDock("runs");
          focusPaneHead();
        }}
      />
      {runs.length > 0 && (
        <div className="rcard-rows">
          {runs.slice(0, 6).map((r) => (
            <RunRow key={r.id} r={r} now={now} />
          ))}
        </div>
      )}
    </Card>
  );
}

const DISMISS = "dismiss"; // the action id whose button asks for a comment

/** One suggestion: its title and why, cut short until expanded, and the run's actions. Dismissing asks why first (optional). */
function SuggestionItem({ s }: { s: Suggestion }) {
  const { actions } = useStore();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false); // something is hidden, so there is something to expand
  const [dismissing, setDismissing] = useState(false);
  const [comment, setComment] = useState("");
  const dismissRef = useRef<HTMLButtonElement>(null);
  const textId = useId();
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || open) return;
    const measure = () => setCut([...el.children].some((c) => c.scrollHeight > c.clientHeight + 1));
    measure();
    const ro = new ResizeObserver(measure); // the rail's width changes the wrapping
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, s.title, s.detail]);
  const answer = async (a: string, why?: string) => {
    if (busy) return;
    setBusy(true);
    await actions.answerSuggestion(s.id, a, why?.trim() || undefined);
    setBusy(false);
  };
  const keep = () => {
    flushSync(() => setDismissing(false));
    dismissRef.current?.focus();
  };
  return (
    <div className="suggestion">
      <div ref={textRef} id={textId} className={cls("suggestion-text", !open && "is-cut")}>
        <div>{s.title}</div>
        {s.detail && <div className="small muted">{s.detail}</div>}
      </div>
      <div className="row gap small muted">
        <button type="button" className="link-btn inline small" onClick={() => actions.openRun(s.runId)}>
          {s.playbook}
        </button>
        {(cut || open) && (
          <button type="button" className="link-btn inline small" aria-expanded={open} aria-controls={textId} aria-label={`${open ? "Show less of" : "Show all of"} “${s.title.slice(0, 80)}”`} onClick={() => setOpen(!open)}>
            {open ? "Show less" : "Show more"}
          </button>
        )}
      </div>
      {dismissing ? (
        <form
          className="suggestion-why"
          onSubmit={(e) => {
            e.preventDefault();
            void answer(DISMISS, comment);
          }}
        >
          <textarea
            className="input"
            autoFocus
            rows={2}
            maxLength={4000}
            value={comment}
            placeholder="Why? (optional)"
            aria-label={`Why dismiss “${s.title.slice(0, 80)}”? Optional`}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void answer(DISMISS, comment);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                keep();
              }
            }}
          />
          <div className="row gap">
            <button type="submit" className="btn sm primary" disabled={busy}>
              {s.actions.find((a) => a.id === DISMISS)?.label}
            </button>
            <button type="button" className="btn sm ghost" disabled={busy} onClick={keep}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="row gap">
          {s.actions.map((a, i) => (
            <button
              key={a.id}
              ref={a.id === DISMISS ? dismissRef : undefined}
              type="button"
              className={cls("btn sm", i === 0 && s.actions.length > 1 ? "primary" : "ghost")}
              disabled={busy}
              onClick={() => (a.id === DISMISS ? setDismissing(true) : void answer(a.id))}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The suggestion inbox: playbooks' suggestions waiting for an answer, every persona's, grouped by run. */
export function SuggestionsCard() {
  const { state, actions } = useStore();
  const list = state.suggestions;
  const open = state.ui.suggestionsOpen;
  const rowsId = useId();
  if (!list.length) return null;
  const byRun = new Map<string, Suggestion[]>();
  for (const s of list) byRun.set(s.runId, [...(byRun.get(s.runId) ?? []), s]);
  return (
    <Card line={!open}>
      <CardHead title="Suggestions" summary={String(list.length)} open={open} controls={rowsId} onToggle={() => actions.setUiPrefs({ suggestionsOpen: !open })} />
      {open && (
        <div className="rcard-rows suggestions" id={rowsId}>
          {[...byRun.values()].flat().map((s) => (
            <SuggestionItem key={s.id} s={s} />
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------- the Runs pane ----------

export function RunsPane({ onBack }: { onBack: () => void }) {
  const persona = useSelectedPersona();
  const { state, actions } = useStore();
  const id = persona?.id ?? "";
  const all = useMemo(() => Object.values(state.runs).filter((r) => r.personaId === id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [state.runs, id]);
  const now = useNow(1000);
  const rev = state.playbooksRev[id] ?? 0;
  const { data: playbooks } = useLoad(() => (id ? api.playbooks(id) : Promise.resolve([])), [id, rev]);
  const running = all.filter(live);
  const ended = all.filter((r) => !live(r)).slice(0, 30);
  return (
    <div className="pane">
      <PaneHead title="Runs" sub={persona?.name} onBack={onBack} backLabel="Back to overview" />
      <div className="pane-body">
        {!all.length && (
          <Empty title="No runs yet">
            {playbooks?.length ? "Run a playbook below, from the palette (⌘K) or ask the agent." : "Playbooks are fixed procedures Swan runs step by step. Add one in Settings › Playbooks."}
          </Empty>
        )}
        {running.length > 0 && (
          <section className="run-list" aria-label="Running">
            {running.map((r) => (
              <RunRow key={r.id} r={r} now={now} />
            ))}
          </section>
        )}
        {playbooks && playbooks.length > 0 && (
          <>
            <h3 className="section-label">Playbooks</h3>
            <ul className="plain-list">
              {playbooks.map((p) => (
                <li key={p.name} className="row gap">
                  <span className="grow">
                    {p.name}
                    {p.description && <span className="muted small"> · {p.description}</span>}
                  </span>
                  <button type="button" className="btn sm" disabled={p.trust !== "approved" || p.errors.length > 0} title={p.trust !== "approved" ? "Approve this version in Settings › Playbooks first" : undefined} onClick={() => actions.openRunDialog({ personaId: id, name: p.name })}>
                    Run…
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        {ended.length > 0 && (
          <>
            <h3 className="section-label">Finished</h3>
            <section className="run-list">
              {ended.map((r) => (
                <RunRow key={r.id} r={r} now={now} />
              ))}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

// ---------- a run's page ----------

const STEP_VERB: Record<RunStep["kind"], string> = {
  run: "run",
  agent: "agent",
  ask: "ask",
  comment: "comment",
  stage: "stage",
  approve: "approve",
  notify: "notify",
  suggest: "suggest",
  decisions: "answers",
  sleep: "sleep",
  checkpoint: "saved",
  end: "end",
  playbook: "playbook",
  log: "log",
  error: "error",
};

function StepRow({ step, items, sessionId, persona }: { step: RunStep; items: ChatItem[]; sessionId: string; persona: ReturnType<typeof useSelectedPersona> }) {
  const [open, setOpen] = useState(false);
  const item = step.itemId ? items.find((it) => it.id === step.itemId) : undefined;
  const nested = item ? items.filter((it) => it.id === item.id || (it.kind === "tool_call" && it.parentId === item.id)) : [];
  const meta =
    step.status === "waiting"
      ? step.kind === "sleep"
        ? "Sleeping"
        : "Waiting for you"
      : step.status === "running"
        ? "…"
        : step.durationMs !== undefined && step.kind !== "checkpoint" && step.kind !== "sleep"
          ? fmtDuration(step.durationMs)
          : "";
  const canOpen = !!step.detail || nested.length > 0;
  return (
    <li className="run-step">
      <button type="button" className="run-step-line" aria-expanded={canOpen ? open : undefined} disabled={!canOpen} onClick={() => setOpen(!open)}>
        <span className="muted run-step-kind">{STEP_VERB[step.kind]}</span>
        <span className={cls("grow", step.kind === "run" && "mono small")}>{step.label}</span>
        <span className={cls("small", step.status === "waiting" && step.kind !== "sleep" ? "tone-attention" : step.status === "error" ? "tone-error" : "muted")}>{step.status === "error" && !meta ? "Failed" : meta}</span>
      </button>
      {open && (
        <div className="run-step-detail">
          {nested.length > 0 ? (
            <div className="items">{renderItems(nested, sessionId, persona, null)}</div>
          ) : (
            <pre className="code-plain">{step.detail}</pre>
          )}
        </div>
      )}
    </li>
  );
}

function IterationRow({ it, items, sessionId, persona, defaultOpen, now }: { it: RunIteration; items: ChatItem[]; sessionId: string; persona: ReturnType<typeof useSelectedPersona>; defaultOpen: boolean; now: number }) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  // The wait before an iteration isn't its work: time and steps count from its first step after it.
  const work = it.steps.filter((s) => s.kind !== "sleep" && s.kind !== "checkpoint" && s.kind !== "log");
  const from = work[0] ? Date.parse(work[0].at) : Date.parse(it.startedAt);
  const ms = (it.endedAt ? Date.parse(it.endedAt) : now) - from;
  const shown = it.steps.filter((s) => s.kind !== "checkpoint" || it.steps.length === 1);
  const attention = it.steps.some((s) => (s.status === "waiting" && s.kind !== "sleep") || s.status === "error" || s.kind === "suggest");
  const day = new Date(it.startedAt).toDateString() === new Date(now).toDateString();
  return (
    <li className={cls("run-iter", open && "is-open")}>
      <button type="button" className="run-iter-line" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className="mono small run-iter-time">{day ? clockTime(it.startedAt) : new Date(it.startedAt).toLocaleDateString([], { day: "numeric", month: "short" })}</span>
        <span className={cls("run-dot", attention && "attention")} aria-hidden="true" />
        <span className="grow">{it.summary || (it.endedAt ? "Nothing new" : it.steps.at(-1)?.kind === "sleep" && it.steps.at(-1)?.status === "waiting" ? it.steps.at(-1)!.label : "In progress")}</span>
        <span className="small muted">{work.length ? `${work.length} ${work.length === 1 ? "step" : "steps"} · ${fmtDuration(Math.max(0, ms))}` : ""}</span>
      </button>
      {open && (
        <ol className="run-steps" id={bodyId}>
          {shown.map((s) => (
            <StepRow key={s.id} step={s} items={items} sessionId={sessionId} persona={persona} />
          ))}
        </ol>
      )}
    </li>
  );
}

function StateEditor({ detail, onSaved }: { detail: RunDetail; onSaved: (d: RunDetail) => void }) {
  const { actions } = useStore();
  const [text, setText] = useState(() => JSON.stringify(detail.state ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = JSON.stringify(detail.state ?? {}, null, 2);
  const id = useId();
  useEffect(() => setText(base), [base]);
  const save = async () => {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      setError("That isn't JSON.");
      return;
    }
    setBusy(true);
    try {
      onSaved(await api.editRunState(detail.run.id, v as Record<string, unknown>));
      setError(null);
      actions.toast("success", "Saved: the run uses it from now on.", "State");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const keys = Object.keys(detail.state ?? {});
  return (
    <Fold className="run-state" summary={<><span className="strong">State</span><span className="muted small"> {keys.length ? keys.join(", ") : "none"}{detail.stateEdits.length ? ` · edited ${detail.stateEdits.length}×` : ""}</span></>}>
      <label className="sr-only" htmlFor={id}>
        The run's state, as JSON
      </label>
      <textarea id={id} className="input mono run-state-text" rows={Math.min(14, text.split("\n").length + 1)} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} readOnly={!live(detail.run)} />
      {error && <p className="field-error">{error}</p>}
      {live(detail.run) && (
        <div className="row gap end">
          <span className="hint grow">Checked against the playbook's meta.state; the run uses it at once.</span>
          <button type="button" className="btn sm" disabled={busy || text === base} onClick={() => setText(base)}>
            Reset
          </button>
          <button type="button" className="btn sm primary" disabled={busy || text === base} onClick={() => void save()}>
            Save
          </button>
        </div>
      )}
    </Fold>
  );
}

/** A run's state and its steps as a timeline: on its page, and under "Every step" of a goal. */
export function RunSteps({ detail, items, persona, now, onSaved }: { detail: RunDetail; items: ChatItem[]; persona: ReturnType<typeof useSelectedPersona>; now: number; onSaved: (d: RunDetail) => void }) {
  const its = detail.iterations;
  return (
    <>
      {detail.state !== null && Object.keys(detail.state).length > 0 && <StateEditor detail={detail} onSaved={onSaved} />}
      <ol className="run-iters" aria-label={its.length > 1 ? "Check-ins" : "Steps"}>
        {[...its].reverse().map((it, i) => (
          <IterationRow key={`${it.n}-${it.startedAt}`} it={it} items={items} sessionId={detail.run.sessionId} persona={persona} defaultOpen={i === 0 || its.length === 1} now={now} />
        ))}
      </ol>
    </>
  );
}

/** A run's page: its steps as a timeline (one row per iteration for long runs), its state, and its controls. */
export function RunPage({ runId }: { runId: string }) {
  const { state, actions } = useStore();
  const persona = useSelectedPersona();
  const rev = state.runStepRev[runId] ?? 0;
  const summary = state.runs[runId];
  const { data, error, setData } = useLoad(() => api.run(runId), [runId, rev, summary?.status, summary?.updatedAt]);
  const now = useNow(1000);
  const head = useRef<HTMLButtonElement>(null);
  useEffect(() => head.current?.focus(), [runId]);
  const r = summary ?? data?.run;
  // The host session's items, live over the socket when subscribed, otherwise as loaded.
  const items = (r && state.transcripts[r.sessionId]?.items) ?? data?.items ?? [];
  const agentNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const it of items) if (it.kind === "tool_call" && it.agent) m.set(it.agent.id, String((it.input as { description?: string })?.description ?? it.inputPreview));
    return m;
  }, [items]);
  const pending = items.filter((it) => it.kind === "tool_call" && it.status === "pending_approval" && !it.parentId);
  const pendingNested = items.filter((it) => it.kind === "tool_call" && it.status === "pending_approval" && it.parentId);
  const [busy, setBusy] = useState<string | null>(null);
  const control = async (action: "pause" | "resume" | "stop" | "wake") => {
    setBusy(action);
    try {
      await api.controlRun(runId, action);
    } catch (e) {
      actions.reportError(e, "Could not change the run");
    } finally {
      setBusy(null);
    }
  };
  if (!r) {
    return (
      <div className="run-page column">
        {error ? <Empty title="Can't show this run">{error}</Empty> : <Spinner label="Loading the run" />}
      </div>
    );
  }
  const need = live(r) ? r.need : undefined;
  const spend = r.usdWeek === null ? fmtSpend(r) || "spend unknown (no price for this model)" : `${fmtUsd(r.usdWeek)}${r.limits.usdPerWeek ? ` of ${fmtUsd(r.limits.usdPerWeek)}` : ""} this week`;
  const started = new Date(r.startedAt).toLocaleDateString([], { day: "numeric", month: "short" });
  return (
    <div className="run-page column">
      <div className="run-head">
        <button ref={head} type="button" className="icon-btn" aria-label="Back to the conversation" onClick={() => actions.openRun(null)}>
          <IconChevronLeft size={18} />
        </button>
        <h2 className="run-title">
          {r.playbook}
          {r.key && <span className="mono muted"> {r.key}</span>}
        </h2>
        <span className="grow" />
        {r.status === "sleeping" && (
          <button type="button" className="btn" disabled={!!busy} onClick={() => void control("wake")}>
            Run now
          </button>
        )}
        {live(r) && r.status !== "paused" && r.status !== "queued" && (
          <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void control("pause")}>
            Pause
          </button>
        )}
        {r.status === "paused" && (
          <button type="button" className="btn primary" disabled={!!busy} onClick={() => void control("resume")}>
            Resume
          </button>
        )}
        {live(r) && (
          <button type="button" className="btn ghost" disabled={!!busy} onClick={() => void control("stop")}>
            Stop
          </button>
        )}
        {!live(r) && persona && (
          <button type="button" className="btn ghost" onClick={() => actions.openRunDialog({ personaId: r.personaId, name: r.playbook })}>
            Run again…
          </button>
        )}
      </div>
      <div className="muted run-meta" role="status" aria-live="polite">
        <span className={cls(r.status === "failed" && "tone-error", (r.status === "waiting" || r.status === "paused" || pending.length > 0) && "tone-attention")}>{runStatusText(r, now, pending.length + pendingNested.length > 0)}</span>
        <span>
          Started {started} by {r.origin.label}
          {r.iterations > 0 && ` · ${r.iterations} ${r.iterations === 1 ? "check-in" : "check-ins"}`}
        </span>
        <span>{spend}</span>
        <span>
          {r.kind === "turn" ? "Triggered turn" : `Playbook v${r.version}`}
        </span>
      </div>
      {Object.keys(r.inputs).length > 0 && (
        <p className="small muted run-inputs">
          {Object.entries(r.inputs)
            .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
            .join(" · ")}
        </p>
      )}
      {(pending.length > 0 || pendingNested.length > 0) && (
        <div className="items run-pending">
          <PersonaName.Provider value={persona?.name ?? ""}>
            <AgentNames.Provider value={agentNames}>{renderItems(pending, r.sessionId, persona, pending[0]?.id ?? null)}</AgentNames.Provider>
          </PersonaName.Provider>
        </div>
      )}
      {need && (need.kind === "ask" || need.kind === "question" || need.kind === "stuck") && <NeedCard key={need.id} r={r} need={need} />}
      {r.kind === "turn" ? (
        <div className="items">
          <PersonaName.Provider value={persona?.name ?? ""}>
            <AgentNames.Provider value={agentNames}>{renderItems(items, r.sessionId, persona, pending[0]?.id ?? null)}</AgentNames.Provider>
          </PersonaName.Provider>
        </div>
      ) : (
        <PersonaName.Provider value={persona?.name ?? ""}>
          <AgentNames.Provider value={agentNames}>
            {data && <RunSteps detail={data} items={items} persona={persona} now={now} onSaved={setData} />}
          </AgentNames.Provider>
        </PersonaName.Provider>
      )}
      {!data && !error && <Spinner label="Loading steps" />}
    </div>
  );
}

// ---------- running a playbook ----------

/** The inputs form for a playbook ("Run deploy-snapshot…"): one field per input, defaults filled in. */
export function RunDialog() {
  const { state, actions } = useStore();
  const d = state.runDialog;
  const [pb, setPb] = useState<PlaybookSummary | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement | HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!d) return;
    setPb(null);
    setError(null);
    void api.playbooks(d.personaId).then(
      (list) => {
        const p = list.find((x) => x.name === d.name) ?? null;
        setPb(p);
        if (!p) setError(`No playbook ${d.name}.`);
        setValues(Object.fromEntries((p?.inputs ?? []).map((i) => [i.name, i.default === undefined ? "" : typeof i.default === "string" ? i.default : JSON.stringify(i.default)])));
        window.setTimeout(() => first.current?.focus(), 0);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [d]);
  if (!d) return null;
  const close = () => actions.openRunDialog(null);
  const submit = async () => {
    if (!pb) return;
    const inputs: Record<string, unknown> = {};
    for (const i of pb.inputs) {
      const raw = values[i.name] ?? "";
      if (raw === "" && i.optional) continue;
      if (i.type === "string" || /^[a-z0-9_|-]+$/i.test(i.type) && i.type.includes("|")) inputs[i.name] = raw;
      else {
        try {
          inputs[i.name] = JSON.parse(raw);
        } catch {
          setError(`${i.name}: write it as JSON (${i.type}).`);
          return;
        }
      }
    }
    setBusy(true);
    const ok = await actions.startRun(d.personaId, d.name, inputs);
    setBusy(false);
    if (ok) close();
  };
  return (
    <div className="palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form
        className="palette run-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Run ${d.name}`}
        onKeyDown={(e) => e.key === "Escape" && close()}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2>Run {d.name}</h2>
        {pb?.description && <p className="muted">{pb.description}</p>}
        {!pb && !error && <Spinner label="Loading the playbook" />}
        {pb?.inputs.map((i, n) => (
          <label key={i.name} className="field">
            <span className="field-label">
              {i.name} <span className="muted small mono">{i.type}{i.optional ? "" : " · required"}</span>
            </span>
            <input
              ref={n === 0 ? (el) => void (first.current = el) : undefined}
              className={cls("input", i.type !== "string" && "mono")}
              value={values[i.name] ?? ""}
              required={!i.optional}
              onChange={(e) => setValues({ ...values, [i.name]: e.target.value })}
            />
          </label>
        ))}
        {pb && pb.inputs.length === 0 && <p className="hint">It takes no inputs.</p>}
        {pb && pb.whenAway === "deny" && <p className="hint">Steps that ask when you're here are refused while you're away.</p>}
        {error && <p className="field-error">{error}</p>}
        <div className="row gap end">
          <button type="button" className="btn ghost" onClick={close}>
            Cancel
          </button>
          <button ref={pb && !pb.inputs.length ? (el) => void (first.current = el) : undefined} type="submit" className="btn primary" disabled={!pb || busy}>
            Run
          </button>
        </div>
      </form>
    </div>
  );
}
