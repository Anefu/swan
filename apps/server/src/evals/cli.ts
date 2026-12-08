#!/usr/bin/env tsx
/**
 * Tier 2 Swan Cost Eval CLI (GitHub Copilot).
 *
 * Runs reproducible cost-vs-quality benchmark matrices against a pinned temporary git worktree
 * of the Swan repository, with a fresh isolated temporary PH_HOME per matrix cell.
 *
 * Examples:
 *   pnpm cost-eval --dry-run --matrix all
 *   pnpm cost-eval --list-models
 *   pnpm cost-eval --matrix smoke --budget-credits 25
 *   pnpm cost-eval --matrix playbooks --flagship claude-opus-5-5,gemini-4-neon --worker gpt-6-luna,gemini-4-neon
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Effort, ProviderModel } from "@ph/shared";
import { DEFAULT_MODELS, canonicalModelId, resolveCopilotModel } from "./pricing.js";
import { analyzeSession, extractReplayTurns, inferAuditDir, loadAuditEventsForSession, loadSessionFile, renderSessionAnalysisMarkdown, type ReplayBaseline, type ReplayTurn } from "./replay.js";
import { renderMarkdownReport } from "./report.js";
import { buildMatrix, buildReplayMatrix, type EvalCellConfig, type MatrixName } from "./workloads.js";
import type { CellRunResult, CheckOutcome, DiffOutcome, WorkerInput } from "./worker.js";

const execFileAsync = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const WORKER_SCRIPT = path.join(HERE, "worker.ts");
const TSX_BIN = path.join(REPO_ROOT, "apps/server/node_modules/.bin/tsx");

interface CliOpts {
  matrix: MatrixName;
  flagships: string[];
  workers: string[];
  effort?: Effort;
  ref: string;
  trials: number;
  maxTurns?: number;
  budgetCredits?: number;
  cellCreditLimit?: number;
  runtime: "workspace" | "podman";
  judgeModel?: string;
  outDir?: string;
  only?: string[];
  analyzeSession?: string;
  replaySession?: string;
  taskSpec?: string;
  repoDir?: string;
  checks: string[];
  auditDir?: string;
  workspaceDir?: string;
  anonymize: boolean;
  maxUserTurns?: number;
  writeWorkspace: boolean;
  dryRun: boolean;
  listModels: boolean;
  help: boolean;
}

const MATRICES: MatrixName[] = ["smoke", "models", "rollover", "memory", "playbooks", "effort", "all"];

function parseArgs(argv: string[]): CliOpts {
  const opts: CliOpts = {
    matrix: "smoke",
    flagships: [],
    workers: [],
    ref: "HEAD",
    trials: 1,
    runtime: "workspace",
    checks: [],
    anonymize: false,
    writeWorkspace: false,
    dryRun: false,
    listModels: false,
    help: false,
  };
  const splitList = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (!v) throw new Error(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--list-models":
        opts.listModels = true;
        break;
      case "--matrix": {
        const m = next() as MatrixName;
        if (!MATRICES.includes(m)) throw new Error(`unknown --matrix "${m}"; choose one of: ${MATRICES.join(", ")}`);
        opts.matrix = m;
        break;
      }
      case "--flagship":
        opts.flagships.push(...splitList(next()));
        break;
      case "--worker":
        opts.workers.push(...splitList(next()));
        break;
      case "--effort":
        opts.effort = next() as Effort;
        break;
      case "--ref":
        opts.ref = next();
        break;
      case "--trials":
        opts.trials = Math.max(1, Number(next()));
        break;
      case "--max-turns":
        opts.maxTurns = Math.max(1, Number(next()));
        break;
      case "--budget-credits":
        opts.budgetCredits = Number(next());
        break;
      case "--cell-credits":
        opts.cellCreditLimit = Number(next());
        break;
      case "--runtime": {
        const r = next();
        if (r !== "workspace" && r !== "podman") throw new Error(`--runtime must be workspace or podman`);
        opts.runtime = r;
        break;
      }
      case "--judge":
        opts.judgeModel = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? next() : DEFAULT_MODELS.flagships[0];
        break;
      case "--out":
        opts.outDir = next();
        break;
      case "--only":
        opts.only = splitList(next());
        break;
      case "--analyze":
        opts.analyzeSession = next();
        break;
      case "--session":
        opts.replaySession = next();
        break;
      case "--task":
        opts.taskSpec = next();
        break;
      case "--repo":
        opts.repoDir = next();
        break;
      case "--check":
        opts.checks.push(next());
        break;
      case "--audit-dir":
        opts.auditDir = next();
        break;
      case "--workspace":
        opts.workspaceDir = next();
        break;
      case "--anonymize":
        opts.anonymize = true;
        break;
      case "--max-user-turns":
        opts.maxUserTurns = Math.max(1, Number(next()));
        break;
      case "--write":
        opts.writeWorkspace = true;
        break;
      default:
        throw new Error(`unknown option: ${a} (use --help)`);
    }
  }
  return opts;
}

function usage(): string {
  return `Swan Cost Eval CLI (GitHub Copilot)

Usage:
  pnpm cost-eval [options]

Options:
  --matrix <name>         Matrix: ${MATRICES.join(" | ")} (default: smoke)
  --flagship <models>     Comma-separated flagship model ids/aliases (default: ${DEFAULT_MODELS.flagships.join(",")})
  --worker <models>       Comma-separated worker model ids/aliases (default: ${DEFAULT_MODELS.workers.join(",")})
  --effort <level>        Override effort: low | medium | high | xhigh | max
  --ref <git-ref>         Pinned git ref to checkout into temp worktree (default: HEAD)
  --trials <n>            Trials per matrix cell (default: 1)
  --max-turns <n>         Cap turns per agent/step
  --budget-credits <n>    Stop remaining cells once cumulative Copilot credits reach <n>
  --cell-credits <n>      Per-cell Copilot credit cap
  --runtime <mode>        workspace (default) | podman
  --judge [model]         Run optional LLM rubric judge on verified findings (excluded from cell budget)
  --only <ids>            Comma-separated cell id filter
  --out <dir>             Output directory for results.json & summary.md
  --analyze <file.json>   Zero-cost offline cost profile of a past Swan session (+ sibling audit/)
  --session <file.json>   Replay user turns from a past Swan session across the chosen matrix
  --task <text|@file>     Estimate cost of implementing a task spec/PRD (inline text or @path/to/spec.md)
  --repo <path>           Local git repo to branch disposable worktrees from (default: this Swan repo)
  --check <cmd>           Verification command run after each cell (repeatable, e.g. --check "pnpm test")
  --audit-dir <dir>       Audit directory containing usage-*.jsonl (defaults to <session>/../audit)
  --workspace <dir>       Non-git folder to mount read-only during --session/--task (no --write allowed)
  --anonymize             Redact emails, tokens, and home paths before replaying --session turns
  --max-user-turns <n>    Replay only the first <n> user turns from --session
  --write                 Give each cell its own fresh read-write git worktree (auto-enabled with --check)
  --list-models           Query Copilot for enabled models and check flagship/worker resolution
  --dry-run               Print resolved matrix cells without calling Copilot
  -h, --help              Show this help
`;
}

async function runWorker(input: WorkerInput): Promise<unknown> {
  const phHome = await fs.mkdtemp(path.join(os.tmpdir(), "swan-cost-eval-home-"));
  const inFile = path.join(phHome, "eval-input.json");
  const outFile = path.join(phHome, "eval-output.json");
  await fs.writeFile(inFile, JSON.stringify(input, null, 2));

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(TSX_BIN, [WORKER_SCRIPT], {
        cwd: path.join(REPO_ROOT, "apps/server"),
        env: {
          ...process.env,
          PH_HOME: phHome,
          COST_EVAL_INPUT: inFile,
          COST_EVAL_OUTPUT: outFile,
        },
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`eval worker exited with code ${code}`))));
    });
    return JSON.parse(await fs.readFile(outFile, "utf8"));
  } finally {
    await fs.rm(phHome, { recursive: true, force: true }).catch(() => {});
  }
}

export async function withPinnedWorktree<T>(repoDir: string, ref: string, fn: (dir: string, sha: string) => Promise<T>): Promise<T> {
  const repo = path.resolve(repoDir);
  const sha = execFileSync("git", ["rev-parse", "--verify", ref], { cwd: repo, encoding: "utf8" }).trim();
  // Kept inside the gitignored reports dir (under $HOME) so both workspace and Podman runtimes can mount it.
  const wtRoot = path.join(REPO_ROOT, ".cost-eval-reports", ".worktrees");
  await fs.mkdir(wtRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(wtRoot, "wt-"));
  execFileSync("git", ["worktree", "add", "--detach", dir, sha], { cwd: repo, stdio: "ignore" });
  try {
    return await fn(dir, sha);
  } finally {
    try {
      execFileSync("git", ["worktree", "remove", "--force", dir], { cwd: repo, stdio: "ignore" });
    } catch {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Collect git diff + untracked file stats inside a cell's worktree after execution. */
export function collectWorktreeDiff(worktreeDir: string): DiffOutcome {
  try {
    const shortstat = execFileSync("git", ["diff", "--shortstat", "HEAD"], { cwd: worktreeDir, encoding: "utf8" }).trim();
    const filesMatch = /(\d+)\s+files?\s+changed/.exec(shortstat);
    const insMatch = /(\d+)\s+insertions?\(\+\)/.exec(shortstat);
    const delMatch = /(\d+)\s+deletions?\(-\)/.exec(shortstat);
    const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: worktreeDir, encoding: "utf8" }).trim();
    const untrackedFiles = porcelain ? porcelain.split("\n").filter((l) => l.startsWith("??")).length : 0;
    const filesChanged = Number(filesMatch?.[1] ?? 0);
    const insertions = Number(insMatch?.[1] ?? 0);
    const deletions = Number(delMatch?.[1] ?? 0);
    const parts: string[] = [];
    if (filesChanged || insertions || deletions) parts.push(`+${insertions}/-${deletions} (${filesChanged}f)`);
    if (untrackedFiles) parts.push(`+${untrackedFiles} new`);
    return { filesChanged, insertions, deletions, untrackedFiles, summary: parts.join(", ") || "no changes" };
  } catch {
    return { filesChanged: 0, insertions: 0, deletions: 0, untrackedFiles: 0, summary: "n/a" };
  }
}

/** Run verification check commands inside a cell's worktree after the agent finishes. */
export async function runWorktreeChecks(worktreeDir: string, commands: string[], timeoutMs = 10 * 60_000): Promise<CheckOutcome[]> {
  const out: CheckOutcome[] = [];
  for (const command of commands) {
    const t0 = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync("bash", ["-lc", command], { cwd: worktreeDir, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
      const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
      out.push({ command, passed: true, exitCode: 0, durationMs: Date.now() - t0, outputTail: combined.slice(-1200) });
    } catch (e) {
      const err = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      const combined = [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").trim();
      out.push({
        command,
        passed: false,
        exitCode: typeof err.code === "number" ? err.code : 1,
        durationMs: Date.now() - t0,
        outputTail: combined.slice(-1200),
      });
    }
  }
  return out;
}

/** Compute the effective mid-cell credit cap from both --cell-credits and remaining --budget-credits. */
export function effectiveCellCreditLimit(cellCreditLimit: number | undefined, budgetCredits: number | undefined, spentCredits: number): number | undefined {
  const remaining = budgetCredits !== undefined ? Math.max(0.01, Number((budgetCredits - spentCredits).toFixed(4))) : undefined;
  if (cellCreditLimit !== undefined && remaining !== undefined) return Math.min(cellCreditLimit, remaining);
  return remaining ?? cellCreditLimit;
}

async function resolveTaskText(spec: string): Promise<string> {
  if (spec.startsWith("@") && spec.length > 1) return (await fs.readFile(path.resolve(spec.slice(1)), "utf8")).trim();
  return spec.trim();
}

function printDryRun(cells: EvalCellConfig[], ref: string) {
  console.log(`\nDry run — ${cells.length} cell(s) on ref ${ref}:\n`);
  console.log("| Cell | Mode | Workload | Flagship | Worker | Aux | Rollover | Memory | Playbook opts |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const c of cells) {
    const roll = `${c.rolloverStrategy}@${Math.round(c.rolloverAt * 100)}% (${Math.round(c.contextLimitTokens / 1000)}k)`;
    const mem = c.autoBrief ? `brief=${c.briefTokens}, dream=${c.autoDream}, dist=${c.distractorMemories}` : `off, dream=${c.autoDream}`;
    const asName = c.workload === "swan-review" ? "as:reviewer" : "as:builder";
    const pb = c.mode === "playbook" ? `${c.playbookSharedContext ? asName : "fresh"}, ${c.playbookScopedTools ? "scoped-tools" : "all-tools"}` : c.mode === "subagents" ? `ctx=${c.subagentContext}` : "—";
    console.log(`| ${c.id} | ${c.mode} | ${c.workload} | ${c.flagshipModel} | ${c.workerModel ?? "—"} | ${c.auxModel ?? "—"} | ${roll} | ${mem} | ${pb} |`);
  }
  console.log("");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    return;
  }

  const flagships = (opts.flagships.length ? opts.flagships : [...DEFAULT_MODELS.flagships]).map(canonicalModelId);
  const workers = (opts.workers.length ? opts.workers : [...DEFAULT_MODELS.workers]).map(canonicalModelId);

  if (opts.listModels) {
    const dummyCell = buildMatrix("smoke", { flagships, workers })[0]!;
    const out = (await runWorker({ cell: dummyCell, trial: 1, worktreeDir: REPO_ROOT, runtime: opts.runtime, listModelsOnly: true })) as { models: ProviderModel[] };
    console.log("\nEnabled GitHub Copilot models:");
    for (const m of out.models.filter((x) => x.enabled)) {
      console.log(`  - ${m.id} (${m.name})${m.reasoningEfforts.length ? ` [efforts: ${m.reasoningEfforts.join(",")}]` : ""}`);
    }
    console.log("\nConfigured model resolution:");
    for (const req of [...new Set([...flagships, ...workers])]) {
      const r = resolveCopilotModel(req, out.models);
      console.log(`  ${req} -> ${r.matched ? r.id : `NOT MATCHED (candidates: ${r.candidates.slice(0, 6).join(", ")})`}`);
    }
    return;
  }

  if (opts.analyzeSession) {
    const session = await loadSessionFile(opts.analyzeSession);
    const auditDir = opts.auditDir ?? inferAuditDir(opts.analyzeSession);
    const events = await loadAuditEventsForSession(session.summary.id, auditDir);
    const analysis = analyzeSession(session, events);
    const md = renderSessionAnalysisMarkdown(analysis);
    console.log(md);
    if (opts.outDir) {
      const outDir = path.resolve(opts.outDir);
      await fs.mkdir(outDir, { recursive: true });
      await fs.writeFile(path.join(outDir, "analysis.json"), JSON.stringify(analysis, null, 2));
      await fs.writeFile(path.join(outDir, "analysis.md"), md);
      console.log(`Saved to ${path.join(outDir, "analysis.md")}`);
    }
    return;
  }

  if (opts.replaySession && opts.taskSpec) {
    throw new Error("use either --session or --task, not both");
  }
  const writeMode = opts.writeWorkspace || (opts.checks.length > 0 && !opts.workspaceDir);
  if (writeMode && opts.workspaceDir) {
    throw new Error("--write (and --check with edits) require a git repo (--repo) so each cell gets a disposable worktree, never a live --workspace folder");
  }
  const repoDir = path.resolve(opts.repoDir ?? REPO_ROOT);

  let replayTurns: ReplayTurn[] | undefined;
  let baseline: ReplayBaseline | undefined;
  if (opts.replaySession) {
    const session = await loadSessionFile(opts.replaySession);
    const auditDir = opts.auditDir ?? inferAuditDir(opts.replaySession);
    const events = await loadAuditEventsForSession(session.summary.id, auditDir);
    baseline = analyzeSession(session, events).baseline;
    const extracted = extractReplayTurns(session, { anonymize: opts.anonymize, maxTurns: opts.maxUserTurns });
    if (!extracted.turns.length) throw new Error(`no replayable user turns found in ${opts.replaySession}`);
    replayTurns = extracted.turns;
    baseline = { ...baseline, userTurns: replayTurns.length };
  } else if (opts.taskSpec) {
    const text = await resolveTaskText(opts.taskSpec);
    if (!text) throw new Error("--task text is empty");
    replayTurns = [{ index: 1, itemId: "task_1", ts: new Date().toISOString(), text, hadAttachments: false }];
  }

  const isReplayOrTask = !!(opts.replaySession || opts.taskSpec);
  const matrixOpts = {
    flagships,
    workers,
    effort: opts.effort,
    maxTurns: opts.maxTurns,
    creditLimit: opts.cellCreditLimit,
  };
  let cells = isReplayOrTask
    ? buildReplayMatrix(opts.matrix, { ...matrixOpts, workload: opts.taskSpec ? "task-implement" : "session-replay" })
    : buildMatrix(opts.matrix, matrixOpts);
  if (opts.only?.length) cells = cells.filter((c) => opts.only!.includes(c.id));
  if (!cells.length) throw new Error("no eval cells matched");

  const refLabel = opts.workspaceDir ? path.resolve(opts.workspaceDir) : `${path.basename(repoDir)}@${opts.ref}`;

  if (opts.dryRun) {
    if (baseline && replayTurns) {
      console.log(`\nReplaying session "${baseline.title}" (${baseline.sessionId}) — ${replayTurns.length} user turn(s), original: ${baseline.credits !== null ? `${baseline.credits.toFixed(2)} credits` : "no audit credits"}`);
    } else if (opts.taskSpec && replayTurns) {
      console.log(`\nEstimating task implementation (${replayTurns[0]!.text.slice(0, 80)}${replayTurns[0]!.text.length > 80 ? "…" : ""}) · mode=${writeMode ? "rw (fresh worktree/cell)" : "ro"}${opts.checks.length ? ` · checks=${opts.checks.length}` : ""}`);
    }
    printDryRun(cells, refLabel);
    return;
  }

  const runId = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${opts.replaySession ? "replay-" : opts.taskSpec ? "task-" : ""}${opts.matrix}`;
  const outDir = path.resolve(opts.outDir ?? path.join(REPO_ROOT, ".cost-eval-reports", runId));
  await fs.mkdir(outDir, { recursive: true });

  const sha = opts.workspaceDir ? "" : execFileSync("git", ["rev-parse", "--verify", opts.ref], { cwd: repoDir, encoding: "utf8" }).trim();
  console.log(`Swan Cost Eval (${runId}) — ${cells.length} cell(s) × ${opts.trials} trial(s) on ${refLabel}${sha ? ` (${sha.slice(0, 10)})` : ""}`);
  const results: CellRunResult[] = [];
  let totalCredits = 0;

  const runOneCell = async (cell: EvalCellConfig, trial: number, dir: string) => {
    const effectiveLimit = effectiveCellCreditLimit(cell.creditLimit, opts.budgetCredits, totalCredits);
    const boundedCell: EvalCellConfig = effectiveLimit !== undefined ? { ...cell, creditLimit: effectiveLimit } : cell;
    console.log(
      `\n▶ [${results.length + 1}/${cells.length * opts.trials}] ${cell.id}${opts.trials > 1 ? ` (trial ${trial})` : ""}: ${cell.description}${effectiveLimit !== undefined ? ` [cap ${effectiveLimit.toFixed(1)} cr]` : ""}`,
    );
    const res = (await runWorker({
      cell: boundedCell,
      trial,
      worktreeDir: dir,
      workspaceMode: writeMode ? "rw" : "ro",
      runtime: opts.runtime,
      judgeModel: opts.judgeModel,
      ...(replayTurns ? { replayTurns } : {}),
      ...(opts.checks.length ? { checks: opts.checks } : {}),
    })) as CellRunResult;

    if (writeMode) {
      res.diff = collectWorktreeDiff(dir);
    }
    if (opts.checks.length) {
      res.checks = await runWorktreeChecks(dir, opts.checks);
    }

    results.push(res);
    totalCredits += res.cost.totals.credits;
    const parts: string[] = [
      res.status,
      `${res.cost.totals.credits.toFixed(2)} credits`,
      `${res.cost.totals.requests} reqs`,
    ];
    if (cell.workload === "session-replay" || cell.workload === "task-implement") parts.push(`${res.replayTurnsCompleted ?? 0}/${replayTurns?.length ?? 0} turns`);
    else if (res.grade) parts.push(`${res.grade.verifiedFindings}/${res.grade.uniqueFindings} verified`);
    if (res.checks?.length) parts.push(`${res.checks.filter((c) => c.passed).length}/${res.checks.length} checks`);
    if (res.diff) parts.push(res.diff.summary);
    parts.push(`${Math.round(res.durationMs / 1000)}s`);
    console.log(`  ✓ ${parts.join(" · ")}`);

    // Save incremental report after every cell so partial runs are never lost.
    const md = renderMarkdownReport({ runId, matrix: opts.matrix, gitRef: refLabel, gitSha: sha, results, baseline });
    await fs.writeFile(path.join(outDir, "results.json"), JSON.stringify({ runId, matrix: opts.matrix, gitRef: refLabel, gitSha: sha, baseline, results }, null, 2));
    await fs.writeFile(path.join(outDir, "summary.md"), md);
  };

  if (opts.workspaceDir) {
    const resolved = path.resolve(opts.workspaceDir);
    outerWs: for (const cell of cells) {
      for (let trial = 1; trial <= opts.trials; trial++) {
        if (opts.budgetCredits !== undefined && totalCredits >= opts.budgetCredits) {
          console.log(`Stopping: cumulative credits (${totalCredits.toFixed(2)}) reached --budget-credits (${opts.budgetCredits}).`);
          break outerWs;
        }
        await runOneCell(cell, trial, resolved);
      }
    }
  } else if (writeMode) {
    // Write mode: every cell/trial gets its own fresh disposable worktree so edits never leak between cells.
    outerRw: for (const cell of cells) {
      for (let trial = 1; trial <= opts.trials; trial++) {
        if (opts.budgetCredits !== undefined && totalCredits >= opts.budgetCredits) {
          console.log(`Stopping: cumulative credits (${totalCredits.toFixed(2)}) reached --budget-credits (${opts.budgetCredits}).`);
          break outerRw;
        }
        await withPinnedWorktree(repoDir, opts.ref, async (wtDir) => runOneCell(cell, trial, wtDir));
      }
    }
  } else {
    // Read-only mode: one shared pinned worktree is safe and faster.
    await withPinnedWorktree(repoDir, opts.ref, async (wtDir) => {
      outerRo: for (const cell of cells) {
        for (let trial = 1; trial <= opts.trials; trial++) {
          if (opts.budgetCredits !== undefined && totalCredits >= opts.budgetCredits) {
            console.log(`Stopping: cumulative credits (${totalCredits.toFixed(2)}) reached --budget-credits (${opts.budgetCredits}).`);
            break outerRo;
          }
          await runOneCell(cell, trial, wtDir);
        }
      }
    });
  }

  console.log(`\nReport written to:\n  ${path.join(outDir, "summary.md")}\n  ${path.join(outDir, "results.json")}`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
