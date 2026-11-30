import { z } from "zod";
import { PLAN_MIN_STEPS, planVisible, type ChatItem, type PlanState, type PlanStep } from "@ph/shared";
import { nowIso } from "../util.js";
import { zodTool, type ToolDef } from "./tools.js";

export const PLAN = "plan";

const StepSchema = z.object({
  text: z.string().min(1).max(200).describe("The step, short and concrete: 'Find where the pool size is set'"),
  status: z.enum(["pending", "in_progress", "done"]),
});
const PlanSchema = z.object({ steps: z.array(StepSchema).max(30).describe("Every step, in order: the whole list each time") });

const counts = (steps: PlanStep[]) => `${steps.filter((s) => s.status === "done").length} of ${steps.length} done`;

/**
 * The agent's checklist for the task at hand: it sets the whole list each time. The app shows it
 * above the message box once it has PLAN_MIN_STEPS steps. A playbook run will fill the same
 * SessionSummary.plan with source "playbook".
 */
export function planTool(o: { set: (plan: PlanState | undefined) => void }): ToolDef {
  return zodTool({
    name: PLAN,
    description: [
      "Set the steps of the task you're working on, for the user to follow. Use it for work of three or more steps: list them at the start, then call it again as you go, marking a step in_progress before you start it (one at a time) and done as soon as it is finished.",
      "Send the whole list each time; add, reword or drop steps as the task changes. An empty list clears the plan. Skip it for quick questions and one-step tasks.",
    ].join(" "),
    schema: PlanSchema,
    preview: (i) => (i.steps.length ? counts(i.steps) : "cleared"),
    async run(i, ctx) {
      const steps = i.steps.map((s) => ({ text: s.text.replace(/\s+/g, " ").trim(), status: s.status }));
      o.set(steps.length ? { source: "agent", steps, updatedAt: nowIso(), itemId: ctx.toolUseId } : undefined);
      const shown = steps.length >= PLAN_MIN_STEPS ? "" : steps.length ? " (the user sees a plan from 3 steps)" : "";
      return { text: steps.length ? `Plan updated: ${counts(steps)}.${shown}` : "Plan cleared." };
    },
  });
}

/** The plan the transcript last set: what a rewound conversation goes back to. */
export function planFromItems(items: ChatItem[]): PlanState | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== "tool_call" || it.name !== PLAN || it.status !== "done" || it.parentId) continue;
    const r = PlanSchema.safeParse(it.input);
    if (!r.success) continue;
    return r.data.steps.length ? { source: "agent", steps: r.data.steps, updatedAt: it.ts, itemId: it.id } : undefined;
  }
  return undefined;
}

export { planVisible };
