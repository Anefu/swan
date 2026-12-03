import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { RUN_LIVE, type ChatItem, type GoalStage, type GoalWaits, type PlaybookSummary, type RunDetail, type RunNeed, type RunStep, type RunSummary } from "@ph/shared";
import { api } from "../api";
import { checksText, goalLine, goalTitle, groupGoals, inlineOptions, startable } from "../goals";
import { useSelectedPersona, useStore } from "../store";
import { cls, fmtDuration, fmtSpend, fmtUsd, loadPref, relTime, savePref, useNow } from "../util";
import { renderItems } from "./Conversation";
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight } from "./icons";
import { AgentNames, PersonaName } from "./Items";
import { Markdown } from "./Markdown";
import { useLoad } from "./MemoryUsagePane";
import { RunSteps } from "./Runs";
import { Empty, Spinner } from "./ui";

const live = (r: RunSummary) => RUN_LIVE.includes(r.status);
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const keyOf = (p: PlaybookSummary) => `${p.personaId}/${p.name}`;
const LAST_KEY = "swan.goals.v1"; // { playbook: the one a goal was last started with }

/** "42m", "1h 10m", "2d": how long something has waited. */
function long(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.round(m / 1440)}d`;
}

// ---------- the list ----------

function StageTrack({ stages, ask }: { stages: GoalStage[]; ask: boolean }) {
  const shown = stages.filter((s) => s.status !== "skipped");
  const at = shown.findIndex((s) => s.status === "current");
  const name = at >= 0 ? shown[at]!.name : shown.length && shown.every((s) => s.status === "done") ? "Done" : "Starting";
  return (
    <span className={cls("goal-track", ask && "is-ask")}>
      <span className="goal-track-name">{name}</span>
      {shown.length > 0 && (
        <span className="goal-segs" role="img" aria-label={at >= 0 ? `Stage ${at + 1} of ${shown.length}` : `${shown.length} stages`}>
          {shown.map((s, i) => (
            <span key={i} className={`goal-seg is-${s.status}`} />
          ))}
        </span>
      )}
    </span>
  );
}

function GoalRow({ r, now, type, persona }: { r: RunSummary; now: number; type: boolean; persona: string | null }) {
  const { actions } = useStore();
  const [busy, setBusy] = useState(false);
  const need = live(r) ? r.need : undefined;
  const options = inlineOptions(r);
  const open = () => actions.openRun(r.id);
  const since = need?.since ?? r.waitingOn?.since ?? (live(r) ? r.startedAt : (r.endedAt ?? r.updatedAt));
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    await fn();
    setBusy(false);
  };
  const title = goalTitle(r);
  const kind = [type && r.goal ? r.playbook : null, persona].filter(Boolean).join(" · ");
  const button = need && !options && (need.kind === "paused" ? (need.action ?? "Resume") : need.kind === "stuck" ? "See why" : need.kind === "question" || !need.detail ? "Answer" : "Review");
  return (
    <li className="goal-row">
      <div className="goal-main">
        <div className="goal-name">
          <button type="button" className="goal-open" title={title} onClick={open}>
            {title}
          </button>
          {r.key && r.key !== title && <span className="mono muted goal-key" title={r.key}>{r.key}</span>}
          {kind && (
            <span className="muted goal-type" title={kind}>
              {kind}
            </span>
          )}
        </div>
        <div className={cls("goal-line", !need && "muted", r.status === "failed" && "tone-error")}>{goalLine(r, clock)}</div>
      </div>
      {(options || button) && (
        <div className="goal-acts">
          {options?.map((o) => (
            <button key={o} type="button" className="btn sm" disabled={busy} aria-label={`${o}: ${need!.what}`} onClick={() => void act(() => actions.replyToRun(r.id, need!.id, { option: o }))}>
              {o}
            </button>
          ))}
          {options && (
            <button type="button" className="btn sm ghost" onClick={open}>
              Other…
            </button>
          )}
          {button && (
            <button
              type="button"
              className={cls("btn sm", button === "Review" && "primary")}
              disabled={busy}
              aria-label={`${button}: ${title}`}
              onClick={() => (need!.kind === "paused" ? void act(() => api.controlRun(r.id, "resume").catch((e) => actions.reportError(e, "Could not resume"))) : open())}
            >
              {button}
            </button>
          )}
        </div>
      )}
      <StageTrack stages={r.goal?.stages ?? []} ask={!!need} />
      <span className={cls("goal-time", need ? "tone-attention" : "muted")}>{relTime(since, now)}</span>
    </li>
  );
}

function Section({ title, note, runs, now, types, personas }: { title: string; note?: string; runs: RunSummary[]; now: number; types: boolean; personas: Map<string, string> | null }) {
  const id = useId();
  if (!runs.length) return null;
  return (
    <section aria-labelledby={id}>
      <div className="goal-sec">
        <h2 id={id}>{title}</h2>
        {note && <span>{note}</span>}
      </div>
      <ul className="goal-list">
        {runs.map((r) => (
          <GoalRow key={r.id} r={r} now={now} type={types} persona={personas?.get(r.personaId) ?? null} />
        ))}
      </ul>
    </section>
  );
}

function StartGoal({ playbooks, names }: { playbooks: PlaybookSummary[]; names: Map<string, string> }) {
  const { actions } = useStore();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(() => loadPref(LAST_KEY, { playbook: "" }).playbook);
  const p = playbooks.find((x) => keyOf(x) === picked) ?? playbooks[0]!;
  const several = new Set(playbooks.map((x) => x.personaId)).size > 1;
  const inputId = useId();
  const submit = async () => {
    const said = text.trim();
    if (!said || busy) return;
    setBusy(true);
    if (await actions.startGoal(p, said)) {
      setText("");
      savePref(LAST_KEY, { playbook: keyOf(p) });
    }
    setBusy(false);
  };
  return (
    <form
      className="goal-start"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="sr-only" htmlFor={inputId}>
        Ticket or goal
      </label>
      <input id={inputId} value={text} placeholder="Start a goal: a ticket, or what you want done" autoComplete="off" onChange={(e) => setText(e.target.value)} />
      {/* What it starts is part of the button, and only there once there is something to start. */}
      {text.trim() && (
        <span className="goal-go">
          <button type="submit" className="btn sm primary" disabled={busy}>
            Start{playbooks.length > 1 ? ` ${p.name}` : ""}
          </button>
          {playbooks.length > 1 && (
            <span className="btn sm primary goal-go-pick">
              <IconChevronDown size={14} />
              <select aria-label="Start another type of goal" title="Start another type of goal" value={keyOf(p)} onChange={(e) => setPicked(e.target.value)}>
                {playbooks.map((x) => (
                  <option key={keyOf(x)} value={keyOf(x)}>
                    {x.name}
                    {several ? ` · ${names.get(x.personaId) ?? x.personaId}` : ""}
                  </option>
                ))}
              </select>
            </span>
          )}
        </span>
      )}
    </form>
  );
}

/** "Waited for you 5h 20m this week", and what it was for. */
function Waited({ rev }: { rev: string }) {
  const { data } = useLoad<GoalWaits>(() => api.goalWaits(7), [rev]);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", down);
    return () => document.removeEventListener("pointerdown", down);
  }, [open]);
  if (!data || data.totalMs < 60_000) return null;
  return (
    <div
      className="goal-waited"
      ref={box}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button ref={button} type="button" className="goal-foot-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        Waited for you {long(data.totalMs)} this week
      </button>
      {open && (
        <div className="goal-waits" id={id}>
          <table>
            <thead>
              <tr>
                <th scope="col">Asked for</th>
                <th scope="col">Times</th>
                <th scope="col">Typical wait</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.slice(0, 8).map((w) => (
                <tr key={`${w.kind}/${w.what}`}>
                  <td className={cls(w.command && "mono")}>{w.what}</td>
                  <td>{w.times}</td>
                  <td>{long(w.typicalMs)}</td>
                  <td>{long(w.totalMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Swan's home once a playbook can start a goal: what needs you, what is being worked on, what waits on others. */
export function GoalsPage() {
  const { state, actions } = useStore();
  const now = useNow(15_000);
  const g = useMemo(() => groupGoals(Object.values(state.runs), now), [state.runs, now]);
  const names = useMemo(() => new Map(state.personas.map((p) => [p.id, p.name])), [state.personas]);
  const all = state.goalPlaybooks ?? [];
  const playbooks = startable(all);
  const waiting = all.filter((p) => !playbooks.includes(p));
  const shown = [...g.you, ...g.working, ...g.others, ...g.failed, ...g.finished];
  const personas = new Set([...shown, ...playbooks].map((x) => x.personaId)).size > 1 ? names : null;
  const types = new Set([...shown.filter((r) => r.goal).map((r) => r.playbook), ...playbooks.map((p) => p.name)]).size > 1;
  const [finished, setFinished] = useState(false);
  const finishedId = useId();
  return (
    <div className="goals-scroll">
      <div className="goals">
        <h1 className="sr-only">Goals</h1>
        {playbooks.length > 0 && <StartGoal playbooks={playbooks} names={names} />}
        {waiting.map((p) => (
          <p key={keyOf(p)} className="goal-review">
            <span className="grow">
              <span className="strong">{p.name}</span> {p.errors.length ? `can’t run: ${p.errors[0]}` : p.trust === "new" ? "has a new version from its repository" : "changed outside Swan"}
            </span>
            <button
              type="button"
              className="btn sm"
              onClick={() => actions.openSettings({ section: "playbooks", personaId: p.personaId })}
            >
              Review
            </button>
          </p>
        ))}
        {shown.length === 0 && playbooks.length > 0 && <Empty title="No goals yet">Start one from a ticket, or say what you want done.</Empty>}
        <Section title="Waiting for you" note={g.you.length > 1 ? "Longest wait first" : undefined} runs={g.you} now={now} types={types} personas={personas} />
        <Section title="Working" runs={g.working} now={now} types={types} personas={personas} />
        <Section title="Waiting on others" runs={g.others} now={now} types={types} personas={personas} />
        <Section title="Failed this week" runs={g.failed} now={now} types={types} personas={personas} />
        {finished && (
          <div id={finishedId}>
            <Section title="Finished this week" runs={g.finished} now={now} types={types} personas={personas} />
          </div>
        )}
        <div className="goal-foot">
          {g.finished.length > 0 && (
            <button type="button" className="goal-foot-btn" aria-expanded={finished} aria-controls={finishedId} onClick={() => setFinished(!finished)}>
              {g.finished.length} finished this week
              <IconChevronRight size={14} className={cls("goal-chev", finished && "is-open")} />
            </button>
          )}
          <span className="grow" />
          <Waited rev={`${g.you.length}/${g.finished.length}/${g.working.length}`} />
        </div>
      </div>
    </div>
  );
}

// ---------- one goal ----------

/** The stages in a line, and the way to change those still to do. */
function Stages({ r }: { r: RunSummary }) {
  const { actions } = useStore();
  const stages = r.goal!.stages.filter((s) => s.status !== "skipped");
  const open = stages.filter((s) => s.status === "todo" && !s.code).map((s) => s.name);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => {
    setText(null);
    window.setTimeout(() => edit.current?.focus(), 0);
  };
  const save = async () => {
    setBusy(true);
    const ok = await actions.setRunStages(r.id, text!.split("\n").map((l) => l.trim()).filter(Boolean));
    setBusy(false);
    if (ok) close();
  };
  return (
    <>
      <ol className="goal-stages" aria-label="Stages">
        {stages.map((s, i) => (
          <li key={i} className={cls(`is-${s.status}`, !!r.need && s.status === "current" && "is-ask")} aria-current={s.status === "current" ? "step" : undefined}>
            {s.status === "done" && <IconCheck size={14} />}
            {s.name}
            {s.status === "done" && <span className="sr-only"> (done)</span>}
          </li>
        ))}
        {live(r) && text === null && (
          <li className="goal-stages-edit">
            <button ref={edit} type="button" className="link-btn small" onClick={() => setText(open.join("\n"))}>
              Edit<span className="sr-only"> the stages</span>
            </button>
          </li>
        )}
      </ol>
      {text !== null && (
        <form
          className="goal-stage-form"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              close();
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label className="small muted" htmlFor={id}>
            The agent’s stages still to do, one on each line
          </label>
          <textarea id={id} className="input" autoFocus rows={Math.max(3, text.split("\n").length + 1)} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="row gap">
            <button type="submit" className="btn sm primary" disabled={busy}>
              Save
            </button>
            <button type="button" className="btn sm ghost" onClick={close}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </>
  );
}

/** What the goal waits for you with, and the way to answer. */
export function NeedCard({ r, need }: { r: RunSummary; need: RunNeed }) {
  const { actions } = useStore();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const send = async (option?: string) => {
    if (busy) return;
    setBusy(true);
    await actions.replyToRun(r.id, need.id, { option, comment: text.trim() || undefined });
    setBusy(false);
  };
  const options = need.options ?? [];
  const stuck = need.kind === "stuck";
  return (
    <section className="goal-need" aria-label={need.what}>
      <h2>{stuck ? `Stuck: ${need.what}` : need.what}</h2>
      {need.detail && <div className="goal-detail">{stuck ? <pre className="goal-output">{need.detail}</pre> : <Markdown text={need.detail} />}</div>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <label className="sr-only" htmlFor={id}>
          {stuck ? "What should it try?" : "Comment"}
        </label>
        <textarea
          id={id}
          className="input goal-say"
          rows={2}
          maxLength={4000}
          value={text}
          placeholder={stuck ? "What should it try? (optional)" : options.length ? (need.kind === "question" ? "Or answer in your own words" : "Comment (optional)") : "Your answer"}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="row gap">
          {/* Stuck: leaving the check out comes after trying again. */}
          {(stuck ? [] : options).map((o, i) => (
            <button key={o} type="button" className={cls("btn", i === 0 && need.kind === "ask" && "primary")} disabled={busy} onClick={() => void send(o)}>
              {o}
            </button>
          ))}
          {(stuck || !options.length || need.kind === "question") && (
            <button type="submit" className={cls("btn", (stuck || !options.length) && "primary")} disabled={busy || (!stuck && !text.trim())}>
              {stuck ? "Try again" : "Send"}
            </button>
          )}
          {stuck &&
            options.map((o) => (
              <button key={o} type="button" className="btn ghost" disabled={busy} onClick={() => void send(o)}>
                {o}
              </button>
            ))}
        </div>
      </form>
    </section>
  );
}

function Checks({ r }: { r: RunSummary }) {
  const c = r.checks!;
  const fixing = live(r) && !r.need && !c.list.some((x) => x.status === "running");
  return (
    <section className="goal-checks">
      <h2>Checks</h2>
      <ul>
        {c.list.map((x) => (
          <li key={x.name}>
            <div className="goal-check">
              <span className={cls("goal-check-glyph", `is-${x.status}`)} aria-hidden="true">
                {x.status === "passed" ? <IconCheck size={15} /> : x.status === "failed" ? "×" : x.status === "running" ? <Spinner size={11} /> : null}
              </span>
              <span className="goal-check-name">{x.name}</span>
              <span className={cls("grow", x.status !== "failed" && "muted")}>
                {x.status === "passed" ? "Passed" : x.status === "running" ? "Running" : x.status === "todo" ? "Not run yet" : x.status === "skipped" ? "Left out, as you said" : `Failed${x.failures > 1 ? ` ${x.failures} times` : ""}${fixing ? ", fixing it now" : ""}`}
              </span>
              <span className="muted small">{x.status === "failed" ? `Try ${c.try} of ${c.tries}` : x.status === "passed" ? fmtDuration(x.durationMs) : ""}</span>
            </div>
            {x.status === "failed" && x.output && r.need?.kind !== "stuck" && <pre className="goal-output">{x.output.split("\n").slice(-12).join("\n")}</pre>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What its agents saved to memory: nobody was asked, so it is said here. */
function remembered(d: RunDetail): RunStep[] {
  return d.items.flatMap((it) => {
    if (it.kind !== "tool_call" || it.status !== "done" || (it.name !== "memory_propose" && it.name !== "memory_update")) return [];
    const text = String((it.input as { content?: string }).content ?? "");
    return [{ id: it.id, kind: "log" as const, label: `${it.name === "memory_propose" ? "Remembered" : "Corrected a memory"}: ${text}`, status: "done" as const, at: it.ts }];
  });
}

/** What happened, for a person: stages, answers, comments and messages. Commands are under "Every step". */
function History({ detail, now }: { detail: RunDetail; now: number }) {
  const stages = new Set(detail.run.goal?.stages.map((s) => s.name));
  const list = detail.iterations
    .flatMap((i) => i.steps)
    .filter((s) => ["stage", "comment", "notify", "error"].includes(s.kind) || ((s.kind === "ask" || s.kind === "approve") && s.status !== "waiting") || (s.kind === "agent" && s.label.startsWith("Fix ")) || (s.kind === "log" && s.label.startsWith("Working on branch")))
    .concat(remembered(detail))
    .sort((a, b) => a.at.localeCompare(b.at))
    .reverse(); // after sorting, so what happened in the same moment stays in order
  const when = (iso: string) => {
    const d = new Date(iso);
    if (d.toDateString() === new Date(now).toDateString()) return clock(iso);
    return `${now - d.getTime() < 6 * 86_400_000 ? d.toLocaleDateString([], { weekday: "short" }) : d.toLocaleDateString([], { day: "numeric", month: "short" })} ${clock(iso)}`;
  };
  const text = (s: RunStep): ReactNode => (s.kind === "stage" && stages.has(s.label) ? `Started ${s.label}` : s.label);
  return (
    <section className="goal-history">
      <h2>So far</h2>
      <ol>
        {list.map((s) => (
          <li key={s.id}>
            <time className="muted small" dateTime={s.at}>
              {when(s.at)}
            </time>
            <span className={cls("grow", s.kind === "error" && "tone-error")}>{text(s)}</span>
          </li>
        ))}
        <li>
          <time className="muted small" dateTime={detail.run.startedAt}>
            {when(detail.run.startedAt)}
          </time>
          <span className="grow">
            Started by {detail.run.origin.label}
            {detail.run.key ? ` from ${detail.run.key}` : ""}
          </span>
        </li>
      </ol>
    </section>
  );
}

/** The goal is over and its checkout still there, because of changes that aren't committed. */
function KeptCheckout({ r }: { r: RunSummary }) {
  const { actions } = useStore();
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const c = r.goal!.checkout!;
  const remove = async () => {
    setBusy(true);
    await api.removeCheckout(r.id).catch((e) => actions.reportError(e, "Could not remove the checkout"));
    setBusy(false);
  };
  return (
    <div className="goal-kept">
      <span className="grow">
        Its checkout is still there, with changes that aren’t committed: <span className="mono">{c.path}</span>
      </span>
      {sure ? (
        <>
          <button type="button" className="btn sm danger" disabled={busy} onClick={() => void remove()}>
            Remove with its changes
          </button>
          <button type="button" className="btn sm ghost" disabled={busy} onClick={() => setSure(false)}>
            Keep
          </button>
        </>
      ) : (
        <button type="button" className="btn sm ghost" onClick={() => setSure(true)}>
          Remove…
        </button>
      )}
    </div>
  );
}

function CommentBox({ r }: { r: RunSummary }) {
  const { actions } = useStore();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const id = useId();
  return (
    <form
      className="goal-start goal-comment"
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim() || busy) return;
        setBusy(true);
        void actions.commentOnRun(r.id, text).then((ok) => {
          if (ok) setText("");
          setBusy(false);
        });
      }}
    >
      <label className="sr-only" htmlFor={id}>
        Comment
      </label>
      <input id={id} value={text} maxLength={4000} autoComplete="off" placeholder={r.status === "running" ? "Comment: the agent reads it before its next step" : "Comment"} onChange={(e) => setText(e.target.value)} />
      <button type="submit" className="btn sm" disabled={!text.trim() || busy}>
        Comment
      </button>
    </form>
  );
}

/** What the goal changed so far, in the Changes pane, where lines can be commented on. */
function ChangesLine({ r }: { r: RunSummary }) {
  const { actions } = useStore();
  const [busy, setBusy] = useState(false);
  const [none, setNone] = useState(false);
  const c = r.goal!.checkout!;
  const show = async () => {
    setBusy(true);
    try {
      const { diff } = await api.runChanges(r.id);
      setNone(!diff);
      if (diff) actions.openDock("changes");
    } catch (e) {
      actions.reportError(e, "Could not read the changes");
    }
    setBusy(false);
  };
  return (
    <div className="goal-kept">
      <span className="grow">
        {none ? "Nothing changed yet on" : "Changes on"} <span className="mono">{c.branch}</span>
      </span>
      <button type="button" className="btn sm" disabled={busy} onClick={() => void show()}>
        {busy && <Spinner size={10} />}
        Show
      </button>
    </div>
  );
}

const DAY = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });

/**
 * A run's page. A goal has its stages, checks and history on it; any run has what it waits for you with, a
 * comment box and every step. A run that isn't a goal starts with its steps open.
 */
export function RunPage({ runId }: { runId: string }) {
  const { state, actions } = useStore();
  const persona = useSelectedPersona();
  const summary = state.runs[runId];
  const rev = state.runStepRev[runId] ?? 0;
  const { data, error, setData } = useLoad(() => api.run(runId), [runId, rev, summary?.status]);
  const now = useNow(10_000);
  const head = useRef<HTMLHeadingElement>(null);
  const r = summary ?? data?.run;
  const there = !!r;
  useEffect(() => head.current?.focus(), [runId, there]);
  const [steps, setSteps] = useState<boolean | null>(null);
  const stepsId = useId();
  const [busy, setBusy] = useState(false);
  const items: ChatItem[] = (r && state.transcripts[r.sessionId]?.items) ?? data?.items ?? [];
  const agentNames = useMemo(() => new Map(items.flatMap((it) => (it.kind === "tool_call" && it.agent ? [[it.agent.id, String((it.input as { description?: string })?.description ?? it.inputPreview)] as const] : []))), [items]);
  if (!r) return <div className="goals-scroll">{error ? <Empty title="Can't show this run">{error}</Empty> : <Spinner label="Loading the run" />}</div>;
  const control = async (action: "pause" | "resume" | "stop" | "wake") => {
    setBusy(true);
    await api.controlRun(runId, action).catch((e) => actions.reportError(e, `Could not change the ${goal ? "goal" : "run"}`));
    setBusy(false);
  };
  const goal = r.goal;
  const open = steps ?? !goal;
  const pending = items.filter((it) => it.kind === "tool_call" && it.status === "pending_approval");
  const need = live(r) ? r.need : undefined;
  const ago = (iso: string | undefined) => relTime(iso, now).replace(/^now$/, "just now");
  const again = !live(r) && goal ? startable(state.goalPlaybooks).find((p) => p.personaId === r.personaId && p.name === r.playbook) : undefined;
  const status = need
    ? `Waiting for you · ${ago(need.since)}`
    : r.waitingOn && live(r)
      ? `${r.waitingOn.what} · ${ago(r.waitingOn.since)}`
      : r.status === "running"
        ? `Working · ${ago(r.startedAt)}`
        : live(r)
          ? goalLine(r, clock)
          : r.status === "done"
            ? `Done · ${ago(r.endedAt)}`
            : goalLine(r, clock);
  const title = goal ? goalTitle(r) : r.playbook;
  const inputs = goal ? [] : Object.entries(r.inputs);
  const facts = [
    goal ? r.playbook : null,
    r.version ? `version ${r.version}` : null,
    r.iterations > 0 ? `${r.iterations} ${r.iterations === 1 ? "check-in" : "check-ins"}` : null,
    fmtSpend(r) || null,
    r.limits.usdPerWeek && r.usdWeek !== null ? `${fmtUsd(r.usdWeek)} of ${fmtUsd(r.limits.usdPerWeek)} this week` : null,
  ].filter(Boolean);
  return (
    <div className="goals-scroll">
      <article className="goals goal-page">
        <header>
          <div className="goal-head">
            {/* From the goals, the header's button leads back. */}
            {!goal && !state.goalsOpen && (
              <button type="button" className="icon-btn" aria-label="Back to the conversation" onClick={() => actions.openRun(null)}>
                <IconChevronLeft size={18} />
              </button>
            )}
            <h1 ref={head} tabIndex={-1} title={title}>
              {title}
            </h1>
            {r.key && r.key !== title && (
              <span className="mono muted goal-key" title={r.key}>
                {r.key}
              </span>
            )}
            <span className="grow" />
            {(r.status === "paused" || need?.kind === "paused") && (
              <button type="button" className="btn sm primary" disabled={busy} onClick={() => void control("resume")}>
                {need?.action ?? "Resume"}
              </button>
            )}
            {r.status === "sleeping" && (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void control("wake")}>
                Check now
              </button>
            )}
            {live(r) && r.status !== "paused" && r.status !== "queued" && !need && (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void control("pause")}>
                Pause
              </button>
            )}
            {live(r) && (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void control("stop")}>
                Stop
              </button>
            )}
            {again && (
              <button type="button" className="btn sm" disabled={busy} onClick={() => void actions.startGoal(again, String(r.inputs[again.goal!.from] ?? "")).then((ok) => ok && actions.openGoals(true))}>
                Start again
              </button>
            )}
            {!live(r) && !goal && r.version > 0 && (
              <button type="button" className="btn sm" onClick={() => actions.openRunDialog({ personaId: r.personaId, name: r.playbook })}>
                Run again…
              </button>
            )}
          </div>
          <div className="goal-sub">
            {goal && <Stages key={runId} r={r} />}
            <span className={cls("goal-status", need ? "tone-attention" : r.status === "failed" ? "tone-error" : "muted")} role="status">
              {status}
            </span>
          </div>
          {inputs.length > 0 && <p className="small muted run-inputs">{inputs.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(" · ")}</p>}
        </header>
        {need && (need.kind === "ask" || need.kind === "question" || need.kind === "stuck") && <NeedCard key={need.id} r={r} need={need} />}
        {need?.kind === "paused" && (
          <div className="goal-paused">
            <p>{need.what}</p>
            {need.detail && <p className="muted">{need.detail}</p>}
          </div>
        )}
        <PersonaName.Provider value={persona?.name ?? ""}>
          <AgentNames.Provider value={agentNames}>
            {pending.length > 0 && <div className="items">{renderItems(pending.map((it) => (it.kind === "tool_call" && it.parentId ? { ...it, parentId: undefined } : it)), r.sessionId, persona, pending[0]?.id ?? null)}</div>}
            {goal?.link && (
              <section className="goal-link">
                <span className="grow goal-link-name" title={title}>
                  <span className="strong">{goal.link.label}</span> {title}
                </span>
                <a className="btn sm primary" href={goal.link.url} target="_blank" rel="noreferrer">
                  Open
                </a>
              </section>
            )}
            {r.status === "running" && !need && (
              <div className="goal-now">
                <Spinner size={11} />
                <span className="grow">{(r.checks && checksText(r.checks)) ?? r.statusDetail ?? "Working"}</span>
              </div>
            )}
            {r.checks && <Checks r={r} />}
            {goal?.checkout && live(r) && <ChangesLine r={r} />}
            {!live(r) && goal?.checkout?.kept && <KeptCheckout r={r} />}
            {data && goal && <History detail={{ ...data, run: r }} now={now} />}
            {error && !data && <p className="tone-error">{error}</p>}
            {!data && !error && <Spinner label={goal ? "Loading the goal" : "Loading the run"} />}
            <div className="goal-foot">
              <button type="button" className="goal-foot-btn" aria-expanded={open} aria-controls={stepsId} onClick={() => setSteps(!open)}>
                Every step
                <IconChevronRight size={14} className={cls("goal-chev", open && "is-open")} />
              </button>
              <span className="grow" />
              <span className="muted small">
                {!goal && `Started ${DAY(r.startedAt)} by ${r.origin.label} · `}
                {facts.join(" · ")}
              </span>
            </div>
            {open && data && (
              <div id={stepsId}>
                {/* A schedule's or watcher's turn from before 0.7.1 is a transcript. */}
                {data.iterations.length ? <RunSteps detail={data} items={items} persona={persona} now={now} onSaved={setData} /> : <div className="items">{renderItems(items, r.sessionId, persona, null)}</div>}
              </div>
            )}
          </AgentNames.Provider>
        </PersonaName.Provider>
      </article>
      {live(r) && (!need || need.kind === "approval" || need.kind === "paused") && (
        <div className="goals goal-comment-bar">
          <CommentBox key={runId} r={r} />
        </div>
      )}
    </div>
  );
}
