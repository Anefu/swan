import { useEffect, useId, useMemo, useRef, useState } from "react";
import { RUN_LIVE, type ChatItem, type PlaybookSummary, type RunDetail, type RunIteration, type RunStep, type RunSummary } from "@ph/shared";
import { api } from "../api";
import { usePendingApprovals, useSelectedPersona, useStore } from "../store";
import { stepOutput } from "../goals";
import { cls, errorMessage, fmtDuration, readable, relTime, useNow } from "../util";

import { Card, CardHead, focusPaneHead, PaneHead } from "./Cards";
import { renderItems } from "./Conversation";
import { useLoad } from "./MemoryUsagePane";
import { Empty, Fold, Spinner } from "./ui";
import { IconChevronDown } from "./icons";

// ---------- what a run is doing ----------

const clockTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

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
  if (live(r)) return <span className="small muted">{now - Date.parse(r.startedAt) < 3_600_000 ? fmtDuration(now - Date.parse(r.startedAt)) : relTime(r.startedAt, now)}</span>;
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
  suggest: "suggest", // these two until 0.7.0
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
  // And what the sub-agents it started did.
  const helpers = new Set(nested.flatMap((it) => (it.id !== item?.id && it.kind === "tool_call" && it.name === "agent" ? [it.id] : [])));
  if (helpers.size) nested.push(...items.filter((it) => it.kind === "tool_call" && !!it.parentId && helpers.has(it.parentId)));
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
  const { actions } = useStore();
  const canOpen = !!step.detail || nested.length > 0 || !!step.runId;
  return (
    <li className="run-step">
      <button type="button" className="run-step-line" aria-expanded={canOpen ? open : undefined} disabled={!canOpen} onClick={() => setOpen(!open)}>
        <span className="muted run-step-kind">{STEP_VERB[step.kind]}</span>
        <span className={cls("grow", step.kind === "run" && "mono small")}>{readable(step.label)}</span>
        <span className={cls("small", step.status === "waiting" && step.kind !== "sleep" ? "tone-attention" : step.status === "error" ? "tone-error" : "muted")}>{step.status === "error" && !meta ? "Failed" : meta}</span>
      </button>
      {open && (
        <div className="run-step-detail">
          {nested.length > 0 ? (
            <div className="items">{renderItems(nested, sessionId, persona, null)}</div>
          ) : (
            step.detail && <pre className="code-plain">{readable(step.detail)}</pre>
          )}
          {step.runId && (
            <button type="button" className="link-btn small" onClick={() => actions.openRun(step.runId!)}>
              Open the playbook's run
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** What a step's card did, with what the sub-agents it started did. */
function nestedItems(item: ChatItem | undefined, items: ChatItem[]): ChatItem[] {
  if (!item) return [];
  const nested = items.filter((it) => it.id === item.id || (it.kind === "tool_call" && it.parentId === item.id));
  const helpers = new Set(nested.flatMap((it) => (it.id !== item.id && it.kind === "tool_call" && it.name === "agent" ? [it.id] : [])));
  if (helpers.size) nested.push(...items.filter((it) => it.kind === "tool_call" && !!it.parentId && helpers.has(it.parentId)));
  return nested;
}

/** One step of a goal's stage: an agent's (which, its prompt and answer) or the playbook code's (its output). */
function StageStep({ step, items, sessionId, persona }: { step: RunStep; items: ChatItem[]; sessionId: string; persona: ReturnType<typeof useSelectedPersona> }) {
  const [open, setOpen] = useState(false);
  const [work, setWork] = useState(false);
  const id = useId();
  const { actions } = useStore();
  const agent = step.kind === "agent";
  const item = step.itemId ? items.find((it) => it.id === step.itemId) : undefined;
  const card = item?.kind === "tool_call" ? item : undefined;
  const prompt = card && typeof (card.input as { prompt?: unknown })?.prompt === "string" ? (card.input as { prompt: string }).prompt : undefined;
  const model = card?.agent ? `${card.agent.model.provider}/${card.agent.model.id}` : undefined;
  const output = stepOutput(step.detail);
  const nested = work ? nestedItems(item, items) : [];
  const meta = step.status === "waiting" ? "Waiting" : step.status === "running" ? "Working" : step.durationMs !== undefined ? fmtDuration(step.durationMs) : "";
  return (
    <li className="stage-step">
      <button type="button" className="stage-step-line" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span className={cls("step-tag", agent && "is-agent")}>{agent ? "Agent" : step.kind === "playbook" ? "Playbook" : "Code"}</span>
        <span className={cls("grow", step.kind === "run" && "mono small")}>{readable(step.label)}</span>
        <span className={cls("small", step.status === "error" ? "tone-error" : step.status === "waiting" ? "tone-attention" : "muted")}>{step.status === "error" && !meta ? "Failed" : meta}</span>
        <IconChevronDown size={14} className={cls("stage-step-chev", open && "is-open")} />
      </button>
      {open && (
        <div className="stage-step-detail" id={id}>
          {agent ? (
            <>
              <p className="small muted">
                {card?.agent?.name && !["auto", "playbook"].includes(card.agent.name) ? `${card.agent.name} · ` : ""}
                {model ?? "The conversation's model"}
                {card?.agent ? ` · ${card.agent.turns} ${card.agent.turns === 1 ? "turn" : "turns"}` : ""}
              </p>
              <h4>Prompt</h4>
              <pre className="code-plain">{prompt ?? readable(step.label)}</pre>
              <h4>Output</h4>
              <pre className="code-plain">{output || (step.status === "running" ? "Still working" : "None")}</pre>
            </>
          ) : (
            <>
              <h4>{step.kind === "run" ? "Output" : "Result"}</h4>
              <pre className="code-plain">{output ? readable(output) : "None"}</pre>
            </>
          )}
          {item && (
            <button type="button" className="link-btn small" aria-expanded={work} onClick={() => setWork(!work)}>
              {work ? "Hide" : "Show"} {agent ? "what it did" : "the command"}
            </button>
          )}
          {step.runId && (
            <button type="button" className="link-btn small" onClick={() => actions.openRun(step.runId!)}>
              Open the playbook's run
            </button>
          )}
          {nested.length > 0 && <div className="items">{renderItems(nested, sessionId, persona, null)}</div>}
        </div>
      )}
    </li>
  );
}

/** A goal's stage, opened from the stage line: who runs it and the steps done in it. */
export function StageSteps({ name, code, steps, items, sessionId, persona, onClose }: { name: string; code: boolean; steps: RunStep[]; items: ChatItem[]; sessionId: string; persona: ReturnType<typeof useSelectedPersona>; onClose: () => void }) {
  const ms = steps.reduce((n, s) => n + (s.durationMs ?? 0), 0);
  return (
    <section className="stage-panel" aria-label={`Stage ${name}`}>
      <div className="stage-panel-head">
        <span className={cls("step-tag", !code && "is-agent")}>{code ? "Code stage" : "Agent stage"}</span>
        <span className="small muted grow">
          {code ? "Run by the playbook" : "Set by the agent"} · {steps.length} {steps.length === 1 ? "step" : "steps"}
          {ms > 0 ? ` · ${fmtDuration(ms)}` : ""}
        </span>
        <button type="button" className="link-btn small" onClick={onClose}>
          Close
        </button>
      </div>
      {steps.length ? (
        <ol className="stage-steps">
          {steps.map((s) => (
            <StageStep key={s.id} step={s} items={items} sessionId={sessionId} persona={persona} />
          ))}
        </ol>
      ) : (
        <p className="small muted">Nothing done in this stage yet.</p>
      )}
    </section>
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
  const attention = it.steps.some((s) => (s.status === "waiting" && s.kind !== "sleep") || s.status === "error" );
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

/** A run's state and its steps as a timeline (one row per check-in for long runs): under "Every step" of its page. */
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
