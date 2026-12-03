import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { PlaybookSummary, RunOrigin, RunSummary } from "@ph/shared";
import { parsePlaybook } from "../playbooks/source.js";
import { paths } from "../settings.js";
import { errMsg } from "../util.js";
import { zodTool, type ToolDef } from "./tools.js";

/** Listing playbooks only reads: allowed unless a rule says otherwise. */
export const PLAYBOOK_LIST = "playbooks";
/** Starting one follows the persona's rules, per playbook name: run_playbook(deploy-*). */
export const RUN_PLAYBOOK = "run_playbook";

/** What the tools need from the run manager (set once it exists). */
export interface PlaybookAccess {
  list(personaId: string): Promise<PlaybookSummary[]>;
  start(personaId: string, name: string, inputs: Record<string, unknown>, origin: RunOrigin): Promise<RunSummary>;
  waitFor(id: string, asResult: boolean): Promise<RunSummary>;
  unwait(id: string): void;
}

/** What a playbook can call, and a goal as an example: too long to carry in every context. */
async function reference(): Promise<string> {
  const read = (f: string) => fs.readFile(path.join(paths.examples, "playbooks", f), "utf8");
  return [
    "A playbook is one TypeScript file: `export const meta = {…}`, then its code, with top-level await. No imports, clock or randomness; the calls below are its only way out. Every call is recorded, so it goes on where it was after a restart.",
    "# The calls (playbook.d.ts)",
    await read("playbook.d.ts"),
    "# meta",
    "name; description; inputs and state: { field: \"string\" | \"number = 2\" | \"a|b\" | \"string[] = []\" | \"boolean?\" }; limits: { time, turns, iterations, usd, usdPerWeek, credits }; concurrency: { key, ifRunning: queue|skip|cancel }; on: schedules and watchers that start it; goal: { from: the input the user types, stages, repo, base, branch }, which lists it on the Goals screen.",
    "# An example: a goal from a ticket to a merge request",
    await read("ticket-to-mr.ts"),
  ].join("\n\n");
}

const describeRun = (r: RunSummary) => {
  const result = r.result === undefined || r.result === null ? "" : `\nResult: ${typeof r.result === "string" ? r.result : JSON.stringify(r.result)}`.slice(0, 8000);
  return `Run ${r.id} of ${r.playbook} ${r.status}${r.statusDetail ? `: ${r.statusDetail}` : ""}.${result}`;
};

export function playbookTools(o: { access: () => PlaybookAccess | undefined; personaId: string; sessionId: () => string; title: () => string; isRun: () => boolean }): ToolDef[] {
  return [
    zodTool({
      name: PLAYBOOK_LIST,
      description:
        "List this persona's playbooks: fixed procedures (deploys, checks, follow-ups) that Swan runs step by step, the same way every time. When the user asks for something a playbook does, run the playbook with run_playbook instead of doing the steps yourself. " +
        "To write or change one for the user, get `reference: true` first: what a playbook can call, with an example that takes a ticket to a merge request. Try a draft with `check`, then save it as .swan/playbooks/<name>.ts in a project folder, where the user reviews and approves it.",
      schema: z.object({
        reference: z.boolean().optional().describe("How to write a playbook, instead of the list"),
        check: z.string().max(200_000).optional().describe("A playbook's whole text: says what is wrong with it, without running it"),
      }),
      preview: (i) => (i.check !== undefined ? "check a draft" : i.reference ? "how to write one" : "list playbooks"),
      async run(i) {
        if (i.check !== undefined) {
          try {
            const pb = await parsePlaybook(i.check);
            return { text: `It reads as a playbook: ${pb.meta.name}(${Object.keys(pb.inputs).join(", ")})${pb.meta.goal ? ", a goal" : ""}. Its commands and agent steps weren't tried.` };
          } catch (e) {
            return { text: errMsg(e), isError: true };
          }
        }
        if (i.reference) return { text: await reference() };
        const a = o.access();
        if (!a) return { text: "Playbooks aren't available here.", isError: true };
        const list = await a.list(o.personaId);
        if (!list.length) return { text: "This persona has no playbooks." };
        return {
          text: list
            .map((p) => {
              const inputs = p.inputs.map((i) => `${i.name}: ${i.type}${i.optional ? "?" : ""}${i.default !== undefined ? ` = ${JSON.stringify(i.default)}` : ""}`).join(", ");
              const state = p.errors.length ? ` (can't run: ${p.errors[0]})` : p.trust !== "approved" ? " (waiting for the user's approval of a new version)" : "";
              return `- ${p.name}(${inputs})${p.description ? `: ${p.description}` : ""}${state}`;
            })
            .join("\n"),
        };
      },
    }),
    zodTool({
      name: RUN_PLAYBOOK,
      description: [
        "Start one of this persona's playbooks (list them with the playbooks tool). It runs its steps in order, under this persona's rules; you don't do them yourself.",
        "With wait: true its result comes back as this call's result (best for short ones); otherwise it runs on, and you get a message when it ends. The user sees it on the Runs pane either way.",
      ].join(" "),
      schema: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/).describe("The playbook's name"),
        inputs: z.record(z.string(), z.unknown()).optional().describe("Its inputs, as the playbooks tool lists them"),
        wait: z.boolean().optional().describe("Wait for it to finish and get its result (default false)"),
      }),
      preview: (i) => `${i.name}${i.inputs && Object.keys(i.inputs).length ? ` ${JSON.stringify(i.inputs).slice(0, 100)}` : ""}`,
      primaryArg: (i) => i.name,
      async run(i, ctx) {
        const a = o.access();
        if (!a) return { text: "Playbooks aren't available here.", isError: true };
        if (o.isRun()) return { text: "A playbook's step can't start playbooks: the playbook does that in code with playbook().", isError: true };
        let r: RunSummary;
        try {
          r = await a.start(o.personaId, i.name, i.inputs ?? {}, { kind: "agent", label: `conversation ${JSON.stringify(o.title())}`, sessionId: o.sessionId() });
        } catch (e) {
          return { text: errMsg(e), isError: true };
        }
        if (!i.wait) return { text: `Started run ${r.id} of ${r.playbook}${r.status === "queued" ? ` (queued: ${r.statusDetail ?? "another run holds its key"})` : ""}. You'll get a message when it ends.` };
        const stopped = new Promise<null>((res) => ctx.signal.addEventListener("abort", () => res(null), { once: true }));
        const end = await Promise.race([a.waitFor(r.id, true), stopped]);
        if (!end) {
          a.unwait(r.id);
          return { text: `Stopped waiting: run ${r.id} of ${r.playbook} goes on, and reports by message when it ends.`, isError: true };
        }
        return { text: describeRun(end), isError: end.status !== "done" };
      },
    }),
  ];
}
