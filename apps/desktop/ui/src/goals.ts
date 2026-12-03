import { RUN_LIVE, type PlaybookSummary, type RunChecks, type RunSummary } from "@ph/shared";
import { readable } from "./util";

// What the pane on the left says of goals, worked out from the runs (docs/design/goals.md).

export const WEEK_MS = 7 * 86_400_000;

export interface GoalGroups {
  you: RunSummary[]; // can't go on without you, the longest wait first
  working: RunSummary[];
  others: RunSummary[]; // a pipeline, a reviewer
  hold: RunSummary[]; // paused by the user, the last one first
  failed: RunSummary[]; // this week
  finished: RunSummary[]; // done, stopped, or failed longer ago; newest first
}

const isLive = (r: RunSummary) => RUN_LIVE.includes(r.status);

/** Goals, and any other playbook's run that waits for you: one place for what needs an answer. */
export function groupGoals(runs: RunSummary[], now: number): GoalGroups {
  const g: GoalGroups = { you: [], working: [], others: [], hold: [], failed: [], finished: [] };
  const newest = new Map<string, string>(); // a goal started again replaces the one that failed
  const same = (r: RunSummary) => `${r.personaId}/${r.playbook}/${JSON.stringify(r.inputs)}`;
  for (const r of runs) if (r.goal && r.startedAt > (newest.get(same(r)) ?? "")) newest.set(same(r), r.startedAt);
  for (const r of runs) {
    if (r.kind !== "playbook" || r.origin.kind === "playbook") continue;
    if (isLive(r)) {
      if (r.need) g.you.push(r);
      else if (!r.goal) continue;
      else if (r.status === "paused") g.hold.push(r);
      else if (r.waitingOn) g.others.push(r);
      else g.working.push(r);
    } else if (r.status === "failed" && newest.get(same(r)) !== r.startedAt) continue;
    else if (r.goal) (r.status === "failed" && now - Date.parse(r.endedAt ?? r.updatedAt) < WEEK_MS ? g.failed : g.finished).push(r);
  }
  const by = (f: (r: RunSummary) => string | undefined) => (a: RunSummary, b: RunSummary) => (f(a) ?? "").localeCompare(f(b) ?? "");
  g.you.sort(by((r) => r.need!.since));
  g.working.sort(by((r) => r.startedAt));
  g.others.sort(by((r) => r.waitingOn!.since));
  g.hold.sort(by((r) => r.updatedAt)).reverse();
  g.failed.sort(by((r) => r.endedAt)).reverse();
  g.finished.sort(by((r) => r.endedAt)).reverse();
  return g;
}

/** Playbooks a goal can be started with now; the others wait for your approval or can't run. */
export const startable = (list: PlaybookSummary[] | null): PlaybookSummary[] => (list ?? []).filter((p) => p.trust === "approved" && !p.errors.length);

export function checksText(c: RunChecks): string | null {
  const running = c.list.find((x) => x.status === "running");
  if (running) return `Checking ${running.name}`;
  const bad = c.list.find((x) => x.status === "failed");
  return bad ? `Fixing ${bad.name}, try ${c.try} of ${c.tries}` : null;
}

/** One line: what it needs, what it is doing, or what it waits on. */
export const goalLine = (r: RunSummary, clock: (iso: string) => string): string => readable(lineOf(r, clock));

function lineOf(r: RunSummary, clock: (iso: string) => string): string {
  const n = r.need;
  if (n && isLive(r)) {
    if (n.kind === "stuck") return `Stuck: ${n.what}`;
    if (n.kind === "approval") return n.tool === "bash" ? `Run ${n.what}?` : `Allow ${n.what}?`;
    if (n.kind === "paused") return `Paused: ${n.what}`;
    return n.what;
  }
  switch (r.status) {
    case "queued":
      return r.statusDetail ?? "Waiting for another goal to finish";
    case "paused":
      return "Paused by you";
    case "failed":
      return r.statusDetail ?? "Failed";
    case "stopped":
      return "Stopped by you";
    case "done":
      return r.statusDetail && r.statusDetail !== "Finished" ? r.statusDetail : "Done";
    case "sleeping":
      return r.waitingOn?.what ?? (r.wakeAt ? `Sleeping until ${clock(r.wakeAt)}` : "Sleeping");
    default:
      return r.waitingOn?.what ?? (r.checks ? checksText(r.checks) : null) ?? r.statusDetail ?? "Working";
  }
}

/** Found by its name, its ticket, or what it was started with. */
export function matchesGoal(r: RunSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || [goalTitle(r), r.key, r.playbook, r.goal?.link?.label, ...Object.values(r.inputs)].some((v) => typeof v === "string" && v.toLowerCase().includes(q));
}

export function goalTitle(r: RunSummary): string {
  return r.goal?.title ?? `${r.playbook}${r.key ? ` ${r.key}` : ""}`;
}
