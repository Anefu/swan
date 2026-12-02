// A goal's stages (docs/design/goals.md): the playbook names the ones its code runs, the agent and the
// user set the rest. Everything here is a plain change to GoalState, so a run keeps it in its summary.

import type { GoalStage, GoalState } from "@ph/shared";
import { AGENT_STAGES, concurrencyKey, STAGE_MAX, type Playbook } from "./source.js";

const MAX_STAGES = 20;

export class StageError extends Error {}

/** The goal a run starts with, or undefined when its playbook isn't one. */
export function goalOf(pb: Playbook, inputs: Record<string, unknown>): GoalState | undefined {
  const g = pb.meta.goal;
  if (!g) return undefined;
  const at = g.stages.indexOf(AGENT_STAGES);
  const named = g.stages.filter((s) => s !== AGENT_STAGES);
  return {
    title: String(inputs[g.from] ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || pb.meta.name,
    stages: named.map((name) => ({ name, status: "todo", code: true })),
    slot: at < 0 ? named.length : at,
  };
}

/** The branch and repository folder of a goal's own checkout, from meta.goal. */
export function checkoutOf(pb: Playbook, inputs: Record<string, unknown>, runId: string): { repo: string; base?: string; branch: string } | null {
  const g = pb.meta.goal;
  if (!g?.repo) return null;
  const word = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 60).replace(/-+$/, "");
  const named = g.branch ? concurrencyKey(g.branch, inputs).replace(/[^A-Za-z0-9/_.-]+/g, "-").replace(/\.{2,}/g, "-").replace(/^[-./]+|[-./]+$/g, "") : word(String(inputs[g.from] ?? ""));
  return { repo: concurrencyKey(g.repo, inputs), ...(g.base ? { base: g.base } : {}), branch: named || `goal-${runId.slice(-6)}` };
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const copy = (g: GoalState): GoalState => ({ ...g, stages: g.stages.map((s) => ({ ...s })) });

/** The stages still to do that the agent and the user may change. */
export const openStages = (g: GoalState) => g.stages.filter((s) => !s.code && s.status === "todo").map((s) => s.name);

/** Replace the agent's stages that haven't started: adding, renaming, reordering and dropping are all this. */
export function setStages(g: GoalState, names: string[]): GoalState {
  const next = names.map(clean).filter(Boolean);
  const long = next.find((n) => n.length > STAGE_MAX);
  if (long) throw new StageError(`"${long.slice(0, 60)}" is too long: a stage's name is at most ${STAGE_MAX} characters.`);
  const kept = g.stages.filter((s) => s.code || s.status !== "todo");
  const taken = new Set(kept.map((s) => s.name.toLowerCase()));
  for (const n of next) {
    if (taken.has(n.toLowerCase())) throw new StageError(`There is already a stage "${n}": give each stage its own name, and list only the ones still to do.`);
    taken.add(n.toLowerCase());
  }
  if (kept.length + next.length > MAX_STAGES) throw new StageError(`A goal has at most ${MAX_STAGES} stages.`);
  // After the agent's last stage, or at the playbook's "..." before there is one; never before what has begun.
  const lastOwn = kept.findLastIndex((s) => !s.code);
  const lastBegun = kept.findLastIndex((s) => s.status !== "todo");
  let slot = lastOwn + 1;
  if (lastOwn < 0) {
    let code = 0;
    slot = 0;
    while (slot < kept.length && code < g.slot) if (kept[slot++]!.code) code++;
  }
  slot = Math.max(slot, lastBegun + 1);
  return { ...g, stages: [...kept.slice(0, slot), ...next.map((name): GoalStage => ({ name, status: "todo" })), ...kept.slice(slot)] };
}

/** The playbook's code moves to a stage: those before it are done, or skipped if they never began. */
export function enterStage(g: GoalState, name: string): GoalState {
  const n = clean(name).slice(0, STAGE_MAX);
  if (!n) throw new StageError("stage() needs a name");
  const next = copy(g);
  let at = next.stages.findIndex((s) => s.name.toLowerCase() === n.toLowerCase());
  if (at < 0) {
    at = next.stages.findLastIndex((s) => s.status !== "todo") + 1;
    next.stages.splice(at, 0, { name: n, status: "todo", code: true });
  }
  next.stages.forEach((s, i) => {
    if (i === at) s.status = "current";
    else if (i < at) s.status = s.status === "todo" ? "skipped" : s.status === "current" ? "done" : s.status;
    else if (s.status !== "skipped" || s.code) s.status = "todo"; // going back: what follows is ahead again
  });
  return next;
}

/**
 * The agent's next stage. `resume`: the body started again from the top (after a checkpoint and a
 * restart), so the agent's stage it was in is given once more.
 */
export function nextStage(g: GoalState, resume: boolean): { goal: GoalState; name: string | null } {
  const cur = g.stages.find((s) => s.status === "current");
  if (resume && cur && !cur.code) return { goal: g, name: cur.name };
  const next = copy(g);
  const at = next.stages.findIndex((s) => !s.code && s.status === "todo");
  if (at < 0) {
    for (const s of next.stages) if (s.status === "current" && !s.code) s.status = "done";
    return { goal: next, name: null };
  }
  next.stages.forEach((s, i) => {
    if (i === at) s.status = "current";
    else if (s.status === "current") s.status = "done";
    else if (i < at && s.status === "todo") s.status = "skipped";
  });
  return { goal: next, name: next.stages[at]!.name };
}

/** The run ended. Done: what it was in is done, and what it never reached was skipped. */
export function endStages(g: GoalState, done: boolean): GoalState {
  if (!done) return g;
  return { ...g, stages: g.stages.map((s) => ({ ...s, status: s.status === "current" ? "done" : s.status === "todo" ? "skipped" : s.status })) };
}

/** For the timeline: what changed in the open stages. */
export function describeStages(names: string[]): string {
  return names.length ? `set the stages still to do: ${names.join(", ")}` : "dropped the stages still to do";
}
