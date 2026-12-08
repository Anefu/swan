import type { Effort } from "@ph/shared";
import { DEFAULT_MODELS, canonicalModelId } from "./pricing.js";

export type EvalWorkload = "swan-review" | "swan-memory" | "session-replay";
export type EvalMode = "conversation" | "subagents" | "playbook";
export type MatrixName = "smoke" | "models" | "rollover" | "memory" | "playbooks" | "effort" | "all";

export interface EvalCellConfig {
  id: string;
  matrix: MatrixName;
  description: string;
  workload: EvalWorkload;
  mode: EvalMode;
  flagshipModel: string;
  workerModel?: string;
  auxModel?: string;
  effort?: Effort;
  rolloverStrategy: "full" | "minimal" | "retrieval";
  rolloverAt: number;
  contextLimitTokens: number;
  toolOutputLimit: number;
  autoBrief: boolean;
  briefTokens: number;
  autoDream: boolean;
  distractorMemories: number;
  subagentContext: "brief" | "fork";
  playbookSharedContext: boolean;
  playbookScopedTools: boolean;
  playbookVerifyStage: boolean;
  maxTurns: number;
  timeoutMs: number;
  creditLimit?: number;
}

const BASE_CELL: Omit<EvalCellConfig, "id" | "matrix" | "description" | "flagshipModel"> = {
  workload: "swan-review",
  mode: "conversation",
  effort: "high",
  rolloverStrategy: "full",
  rolloverAt: 0.75,
  contextLimitTokens: 200_000,
  toolOutputLimit: 30_000,
  autoBrief: true,
  briefTokens: 1500,
  autoDream: false,
  distractorMemories: 0,
  subagentContext: "brief",
  playbookSharedContext: false,
  playbookScopedTools: false,
  playbookVerifyStage: true,
  maxTurns: 40,
  timeoutMs: 12 * 60_000,
};

export interface MatrixOptions {
  flagships?: string[];
  workers?: string[];
  effort?: Effort;
  maxTurns?: number;
  creditLimit?: number;
}

/** Build the ordered list of benchmark cells for a named cost-eval matrix. */
export function buildMatrix(name: MatrixName, opts: MatrixOptions = {}): EvalCellConfig[] {
  const flagships = (opts.flagships?.length ? opts.flagships : [...DEFAULT_MODELS.flagships]).map(canonicalModelId);
  const workers = (opts.workers?.length ? opts.workers : [...DEFAULT_MODELS.workers]).map(canonicalModelId);
  const primaryFlagship = flagships[0]!;
  const primaryWorker = workers[0]!;
  const base = {
    ...BASE_CELL,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.creditLimit ? { creditLimit: opts.creditLimit } : {}),
  };

  const cell = (id: string, matrix: MatrixName, description: string, patch: Partial<EvalCellConfig>): EvalCellConfig => ({
    ...base,
    id,
    matrix,
    description,
    flagshipModel: primaryFlagship,
    ...patch,
  });

  if (name === "smoke") {
    return [
      cell("smoke-conv", "smoke", `Single conversation on ${primaryFlagship}`, { mode: "conversation", maxTurns: opts.maxTurns ?? 20 }),
      cell("smoke-pb-mixed", "smoke", `2-stage playbook (${primaryWorker} workers + ${primaryFlagship} verifier)`, {
        mode: "playbook",
        flagshipModel: primaryFlagship,
        workerModel: primaryWorker,
        playbookScopedTools: true,
        maxTurns: opts.maxTurns ?? 20,
      }),
    ];
  }

  if (name === "models") {
    const out: EvalCellConfig[] = [];
    for (const f of flagships) {
      out.push(cell(`conv-${f}`, "models", `Single conversation on ${f}`, { mode: "conversation", flagshipModel: f }));
    }
    for (const f of flagships) {
      for (const w of workers) {
        out.push(
          cell(`pb-${f}-w-${w}`, "models", `Playbook: ${w} area reviewers + ${f} verifier`, {
            mode: "playbook",
            flagshipModel: f,
            workerModel: w,
            playbookScopedTools: true,
          }),
        );
      }
    }
    return out;
  }

  if (name === "rollover") {
    // Cap contextLimitTokens to 64k so full-codebase reviews reliably trigger 1–2 rollovers.
    return [
      cell("roll-full-75", "rollover", "rolloverStrategy=full @ 75% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("roll-minimal-75", "rollover", "rolloverStrategy=minimal @ 75% (64k cap)", { rolloverStrategy: "minimal", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("roll-retrieval-75", "rollover", "rolloverStrategy=retrieval @ 75% (64k cap)", { rolloverStrategy: "retrieval", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("roll-full-55", "rollover", "rolloverStrategy=full @ 55% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.55, contextLimitTokens: 64_000, autoDream: true }),
      cell("roll-full-90", "rollover", "rolloverStrategy=full @ 90% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.9, contextLimitTokens: 64_000, autoDream: true }),
      cell("roll-aux-worker", "rollover", `rolloverStrategy=full @ 75% with auxModel=${primaryWorker}`, {
        rolloverStrategy: "full",
        rolloverAt: 0.75,
        contextLimitTokens: 64_000,
        autoDream: true,
        auxModel: primaryWorker,
      }),
    ];
  }

  if (name === "memory") {
    return [
      cell("mem-off", "memory", "autoBrief=false, autoDream=false", { workload: "swan-memory", autoBrief: false, briefTokens: 0, autoDream: false, distractorMemories: 0 }),
      cell("mem-500-clean", "memory", "briefTokens=500, 0 distractors, autoDream=true", { workload: "swan-memory", autoBrief: true, briefTokens: 500, autoDream: true, distractorMemories: 0 }),
      cell("mem-1500-clean", "memory", "briefTokens=1500, 0 distractors, autoDream=true", { workload: "swan-memory", autoBrief: true, briefTokens: 1500, autoDream: true, distractorMemories: 0 }),
      cell("mem-1500-noisy50", "memory", "briefTokens=1500, 50 distractors, autoDream=true", { workload: "swan-memory", autoBrief: true, briefTokens: 1500, autoDream: true, distractorMemories: 50 }),
      cell("mem-4000-noisy150", "memory", "briefTokens=4000, 150 distractors, autoDream=true", { workload: "swan-memory", autoBrief: true, briefTokens: 4000, autoDream: true, distractorMemories: 150 }),
      cell("mem-1500-aux-worker", "memory", `briefTokens=1500, 50 distractors, auxModel=${primaryWorker}`, {
        workload: "swan-memory",
        autoBrief: true,
        briefTokens: 1500,
        autoDream: true,
        distractorMemories: 50,
        auxModel: primaryWorker,
      }),
    ];
  }

  if (name === "playbooks") {
    return [
      cell("pb-baseline-conv", "playbooks", `Single conversation on ${primaryFlagship}`, { mode: "conversation" }),
      cell("pb-subagents-brief", "playbooks", `Parallel sub-agents (brief) with ${primaryWorker}`, { mode: "subagents", workerModel: primaryWorker, subagentContext: "brief" }),
      cell("pb-subagents-fork", "playbooks", `Parallel sub-agents (fork) on ${primaryFlagship}`, { mode: "subagents", workerModel: primaryFlagship, subagentContext: "fork" }),
      cell("pb-fresh-steps", "playbooks", `Playbook: fresh steps on ${primaryFlagship}`, { mode: "playbook", workerModel: primaryFlagship, playbookSharedContext: false, playbookScopedTools: false }),
      cell("pb-shared-as", "playbooks", `Playbook: shared context (as: reviewer) on ${primaryFlagship}`, { mode: "playbook", workerModel: primaryFlagship, playbookSharedContext: true, playbookScopedTools: false }),
      cell("pb-fresh-scoped", "playbooks", `Playbook: fresh steps + scoped tools on ${primaryFlagship}`, { mode: "playbook", workerModel: primaryFlagship, playbookSharedContext: false, playbookScopedTools: true }),
      cell("pb-mixed-routing", "playbooks", `Playbook: ${primaryWorker} workers + ${primaryFlagship} verifier (scoped)`, {
        mode: "playbook",
        workerModel: primaryWorker,
        playbookSharedContext: false,
        playbookScopedTools: true,
      }),
    ];
  }

  if (name === "effort") {
    return [
      cell("effort-low", "effort", `${primaryFlagship} effort=low`, { effort: "low" }),
      cell("effort-medium", "effort", `${primaryFlagship} effort=medium`, { effort: "medium" }),
      cell("effort-high", "effort", `${primaryFlagship} effort=high`, { effort: "high" }),
    ];
  }

  // "all": representative cross-section across every dimension without redundant duplicates.
  return [
    ...buildMatrix("models", opts),
    ...buildMatrix("rollover", opts),
    ...buildMatrix("memory", opts),
    ...buildMatrix("playbooks", opts).filter((c) => c.id !== "pb-baseline-conv"),
    ...buildMatrix("effort", opts).filter((c) => c.id !== "effort-high"),
  ];
}

/** Build a matrix tailored for replaying a past conversation's user turns across Swan configs. */
export function buildReplayMatrix(name: MatrixName, opts: MatrixOptions = {}): EvalCellConfig[] {
  const flagships = (opts.flagships?.length ? opts.flagships : [...DEFAULT_MODELS.flagships]).map(canonicalModelId);
  const workers = (opts.workers?.length ? opts.workers : [...DEFAULT_MODELS.workers]).map(canonicalModelId);
  const primaryFlagship = flagships[0]!;
  const primaryWorker = workers[0]!;
  const base = {
    ...BASE_CELL,
    workload: "session-replay" as const,
    mode: "conversation" as const,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
    ...(opts.creditLimit ? { creditLimit: opts.creditLimit } : {}),
  };

  const cell = (id: string, matrix: MatrixName, description: string, patch: Partial<EvalCellConfig>): EvalCellConfig => ({
    ...base,
    id,
    matrix,
    description,
    flagshipModel: primaryFlagship,
    ...patch,
  });

  if (name === "smoke") {
    return [
      cell("replay-default", "smoke", `Replay with default settings (${primaryFlagship}, full@75%)`, {}),
      cell("replay-minimal-med", "smoke", `Replay with minimal@75% + effort=medium (${primaryFlagship})`, { rolloverStrategy: "minimal", effort: "medium" }),
    ];
  }

  if (name === "models") {
    const allModels = [...new Set([...flagships, ...workers])];
    return allModels.map((m) => cell(`replay-${m}`, "models", `Replay on ${m}`, { flagshipModel: m }));
  }

  if (name === "rollover") {
    return [
      cell("replay-full-75", "rollover", "rolloverStrategy=full @ 75% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("replay-minimal-75", "rollover", "rolloverStrategy=minimal @ 75% (64k cap)", { rolloverStrategy: "minimal", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("replay-retrieval-75", "rollover", "rolloverStrategy=retrieval @ 75% (64k cap)", { rolloverStrategy: "retrieval", rolloverAt: 0.75, contextLimitTokens: 64_000, autoDream: true }),
      cell("replay-full-55", "rollover", "rolloverStrategy=full @ 55% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.55, contextLimitTokens: 64_000, autoDream: true }),
      cell("replay-full-90", "rollover", "rolloverStrategy=full @ 90% (64k cap)", { rolloverStrategy: "full", rolloverAt: 0.9, contextLimitTokens: 64_000, autoDream: true }),
      cell("replay-aux-worker", "rollover", `rolloverStrategy=full @ 75% with auxModel=${primaryWorker}`, {
        rolloverStrategy: "full",
        rolloverAt: 0.75,
        contextLimitTokens: 64_000,
        autoDream: true,
        auxModel: primaryWorker,
      }),
    ];
  }

  if (name === "memory") {
    return [
      cell("replay-mem-off", "memory", "autoBrief=false, autoDream=false", { autoBrief: false, briefTokens: 0, autoDream: false }),
      cell("replay-mem-500", "memory", "briefTokens=500, autoDream=true", { autoBrief: true, briefTokens: 500, autoDream: true }),
      cell("replay-mem-1500", "memory", "briefTokens=1500, autoDream=true", { autoBrief: true, briefTokens: 1500, autoDream: true }),
      cell("replay-mem-4000", "memory", "briefTokens=4000, autoDream=true", { autoBrief: true, briefTokens: 4000, autoDream: true }),
      cell("replay-mem-aux-worker", "memory", `briefTokens=1500, auxModel=${primaryWorker}`, { autoBrief: true, briefTokens: 1500, autoDream: true, auxModel: primaryWorker }),
    ];
  }

  if (name === "effort") {
    return [
      cell("replay-effort-low", "effort", `${primaryFlagship} effort=low`, { effort: "low" }),
      cell("replay-effort-medium", "effort", `${primaryFlagship} effort=medium`, { effort: "medium" }),
      cell("replay-effort-high", "effort", `${primaryFlagship} effort=high`, { effort: "high" }),
    ];
  }

  if (name === "playbooks") {
    // Replayed conversations compare single-agent vs sub-agent context & tool output limit knobs.
    return [
      cell("replay-default-30k", "playbooks", "Conversation default (toolOutputLimit=30k)", { toolOutputLimit: 30_000 }),
      cell("replay-output-12k", "playbooks", "Tighter tool output cap (toolOutputLimit=12k)", { toolOutputLimit: 12_000 }),
      cell("replay-output-60k", "playbooks", "Wider tool output cap (toolOutputLimit=60k)", { toolOutputLimit: 60_000 }),
    ];
  }

  return [
    ...buildReplayMatrix("models", opts),
    ...buildReplayMatrix("rollover", opts),
    ...buildReplayMatrix("memory", opts),
    ...buildReplayMatrix("effort", opts).filter((c) => c.id !== "replay-effort-high"),
  ];
}

export const SWAN_REVIEW_JSON_SPEC = [
  "Return a single fenced ```json block with this exact shape (followed by a concise prioritized summary):",
  '{"findings": [{"category": "ui-ux|speed|bugs|bloat", "severity": "high|medium|low", "title": "short title", "file": "repo-relative path", "lines": [startLine, endLine], "symbol": "exact function/class/token name", "problem": "specific evidence from code", "fix": "concrete minimal change"}]}',
  "Rules:",
  "- Cover all 4 categories: ui-ux (including visual design, accessibility, ergonomics), speed (latency, rendering, startup, I/O), bugs (races, edge cases, state/error handling), bloat (dead code, duplication, unnecessary complexity).",
  "- Cite ONLY files, line numbers, and symbols you directly inspected in this repository.",
  "- Respect Swan's security invariants in AGENTS.md and its minimal UI design tokens in apps/desktop/ui/src/styles.css.",
  "- Aim for 8 to 16 high-signal, verified findings rather than padded generic advice.",
].join("\n");

export function reviewPromptForCell(cell: EvalCellConfig): string {
  const base = [
    "Review the Swan codebase in your working directory and suggest concrete, high-signal changes to improve UI/UX (including design), speed/performance, fix bugs, and cut code bloat.",
    "Start by reading AGENTS.md and surveying apps/server/src, apps/desktop/ui/src, apps/desktop/main, and packages/shared/src.",
  ];
  if (cell.mode === "subagents") {
    const workerSpec = cell.workerModel ? `copilot/${cell.workerModel}` : "your own model";
    base.push(
      `Split the audit into 4 parallel \`agent\` sub-agent calls in one turn — one each for: (1) UI/UX & design (apps/desktop/ui/src), (2) speed & performance (apps/server/src & apps/desktop), (3) bugs & edge cases (apps/server/src & apps/desktop/main), and (4) code bloat & dead/duplicated code. Pass \`context: "${cell.subagentContext}"\` and \`model: "${workerSpec}"\` to each sub-agent, then verify and merge their findings into one clean report.`,
    );
  }
  base.push("", SWAN_REVIEW_JSON_SPEC);
  return base.join("\n");
}

/** Generate a real Swan TypeScript playbook for the `playbook` review mode. */
export function reviewPlaybookSource(cell: EvalCellConfig): string {
  const workerModel = cell.workerModel ?? cell.flagshipModel;
  const scopedTools = cell.playbookScopedTools ? `, tools: ["read_file", "list_dir", "grep", "bash"]` : "";
  const asClause = cell.playbookSharedContext ? `, as: "reviewer"` : "";
  const creditLimit = cell.creditLimit ? `, limits: { credits: ${cell.creditLimit}, turns: ${cell.maxTurns * 6} }` : `, limits: { turns: ${cell.maxTurns * 6} }`;
  const workerModelOpt = `, model: "copilot/${workerModel}"`;
  const flagshipModelOpt = `, model: "copilot/${cell.flagshipModel}"`;

  const areas = [
    { key: "ui-ux", title: "UI/UX & Design", focus: "apps/desktop/ui/src (layout, styles.css tokens, accessibility, keyboard flow, uncluttered UX)" },
    { key: "speed", title: "Speed & Performance", focus: "apps/server/src and apps/desktop (startup, rendering, I/O, polling, context/caching hot paths)" },
    { key: "bugs", title: "Bugs & Edge Cases", focus: "apps/server/src and apps/desktop/main (races, error handling, state persistence, lifecycle)" },
    { key: "bloat", title: "Code Bloat & Simplification", focus: "apps/server/src, apps/desktop, packages/shared (dead code, duplication, over-engineered helpers)" },
  ];

  // Shared context (`as:`) must run sequentially; fresh steps can run in parallel via Promise.all.
  const areaCalls = cell.playbookSharedContext
    ? areas
        .map(
          (a, i) => `const r${i} = await agent({
  prompt: ${JSON.stringify(`Audit Swan for ${a.title} in ${a.focus}. Read AGENTS.md first if you haven't. Find 3-5 concrete, verified issues with exact repo-relative file paths, line ranges, symbols, and minimal fixes. Return JSON text in findingsJson matching {"findings":[...]}.`)},
  sees: { area: ${JSON.stringify(a.key)} },
  output: { findingsJson: "string" }${asClause}${workerModelOpt}${scopedTools},
  maxTurns: ${Math.max(8, Math.floor(cell.maxTurns / 2))}
});`,
        )
        .join("\n")
    : `const [r0, r1, r2, r3] = await Promise.all([
${areas
  .map(
    (a) => `  agent({
    prompt: ${JSON.stringify(`Audit Swan for ${a.title} in ${a.focus}. Read AGENTS.md first. Find 3-5 concrete, verified issues with exact repo-relative file paths, line ranges, symbols, and minimal fixes. Return JSON text in findingsJson matching {"findings":[...]}.`)},
    sees: { area: ${JSON.stringify(a.key)} },
    output: { findingsJson: "string" }${workerModelOpt}${scopedTools},
    maxTurns: ${Math.max(8, Math.floor(cell.maxTurns / 2))}
  })`,
  )
  .join(",\n")}
]);`;

  const verifyStage = cell.playbookVerifyStage
    ? `const final = await agent({
  prompt: ${JSON.stringify(`Verify and deduplicate these candidate Swan audit findings against the actual source files. Drop any false positive, hallucinated line number, or suggestion that weakens AGENTS.md security invariants or adds dense UI clutter. Produce the final verified report.\n\n${SWAN_REVIEW_JSON_SPEC}`)},
  sees: { uiUx: r0.findingsJson, speed: r1.findingsJson, bugs: r2.findingsJson, bloat: r3.findingsJson },
  output: { report: "string" }${flagshipModelOpt}${scopedTools},
  maxTurns: ${Math.max(8, Math.floor(cell.maxTurns / 2))}
});
return final.report;`
    : `return JSON.stringify({ findings: [r0, r1, r2, r3].flatMap((r) => { try { const j = JSON.parse(r.findingsJson); return Array.isArray(j) ? j : (j.findings ?? []); } catch { return []; } }) });`;

  return `export const meta = {
  name: "cost-eval-swan-review",
  inputs: { target: "string" }${creditLimit}
};

${areaCalls}
${verifyStage}
`;
}

/** Seed memories for the `swan-memory` amortization workload. */
export function swanMemoryConventions(): { type: "preference" | "decision" | "procedure"; content: string; pinned?: boolean }[] {
  return [
    {
      type: "preference",
      content: "Swan UI must stay minimal and uncluttered: reuse existing CSS tokens in apps/desktop/ui/src/styles.css without inventing new colour palettes.",
      pinned: true,
    },
    {
      type: "decision",
      content: "Wire protocol types live in packages/shared/src/index.ts; both apps/server and apps/desktop import them from @ph/shared.",
    },
    {
      type: "procedure",
      content: "Run verification with `pnpm typecheck && pnpm test`; tests use Vitest with temporary PH_HOME and never touch ~/.swan.",
    },
    {
      type: "decision",
      content: "Security invariants are non-negotiable: secrets stay host-side, egress proxy checks DNS once, Electron RunAsNode/NodeOptions/NodeCliInspect fuses stay off.",
    },
  ];
}

export function swanMemoryFollowupPrompt(): string {
  return [
    "Based on what you already know about Swan's conventions and by inspecting only the specific files needed, perform a focused review of apps/desktop/ui/src and apps/server/src/usage.ts + apps/server/src/memory.ts for UI/UX, speed, bugs, and code bloat.",
    "Avoid re-reading docs unnecessarily if you already know the repo conventions; focus your turns directly on code inspection.",
    "",
    SWAN_REVIEW_JSON_SPEC,
  ].join("\n");
}
