/**
 * Single-cell worker process for Tier 2 live Copilot cost evals.
 * Spawned by cli.ts with a fresh temporary PH_HOME so every matrix cell runs with completely
 * isolated Swan state, memory, proxy, and Copilot SDK runtime.
 *
 * Env inputs:
 *   PH_HOME           Fresh temp directory (must be inside os.tmpdir())
 *   COST_EVAL_INPUT   Path to JSON file containing { cell, worktreeDir, runtime, judgeModel? }
 *   COST_EVAL_OUTPUT  Path where CellRunResult JSON is written
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { ProviderError, ProviderRegistry, type TurnTrace } from "../agent/providers.js";
import { SessionManager, type Presence } from "../agent/session.js";
import { AttachmentStore } from "../attachments.js";
import { ModelCatalog } from "../catalog.js";
import { ConnectionManager } from "../connections/manager.js";
import { DiffStore } from "../diffs.js";
import { MemoryStore } from "../memory.js";
import { PersonaStore } from "../personas.js";
import { SessionRunHosts } from "../playbooks/host.js";
import { PlaybookLibrary } from "../playbooks/library.js";
import { RunManager } from "../playbooks/manager.js";
import { CertAuthority } from "../proxy/ca.js";
import { EgressProxy } from "../proxy/egress.js";
import { useWorkspaceLayout } from "../sandbox/layout.js";
import { PodmanRuntime } from "../sandbox/podman.js";
import type { SandboxRuntime } from "../sandbox/runtime.js";
import { WorkspaceRuntime } from "../sandbox/workspace.js";
import { SecretStore } from "../secrets.js";
import { ensureHome, loadSettings, paths } from "../settings.js";
import { SkillRegistry } from "../skills.js";
import { SnapshotStore } from "../snapshots.js";
import { TrackerStore } from "../tracker.js";
import { UsageLedger } from "../usage.js";
import { errMsg } from "../util.js";
import { gradeReviewDeterministically, judgeReviewWithModel, type DeterministicGrade } from "./grader.js";
import { summarizeTraces, type CostSummary } from "./metrics.js";
import { resolveCopilotModel } from "./pricing.js";
import type { ReplayTurn } from "./replay.js";
import { reviewPlaybookSource, reviewPromptForCell, swanMemoryConventions, swanMemoryFollowupPrompt, taskPlaybookSource, taskSubagentPrompt, type EvalCellConfig } from "./workloads.js";

export interface WorkerInput {
  cell: EvalCellConfig;
  trial: number;
  worktreeDir: string;
  workspaceMode?: "ro" | "rw";
  runtime: "workspace" | "podman";
  judgeModel?: string;
  listModelsOnly?: boolean;
  replayTurns?: ReplayTurn[];
  checks?: string[];
}

export interface CheckOutcome {
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  outputTail: string;
}

export interface DiffOutcome {
  filesChanged: number;
  insertions: number;
  deletions: number;
  untrackedFiles: number;
  summary: string;
}

export interface CellRunResult {
  cell: EvalCellConfig;
  trial: number;
  status: "ok" | "error" | "timeout" | "budget_exceeded";
  error?: string;
  resolvedModels: { flagship: string; worker?: string; aux?: string };
  durationMs: number;
  outputText: string;
  replayTurnsCompleted?: number;
  checks?: CheckOutcome[];
  diff?: DiffOutcome;
  traces: TurnTrace[];
  cost: CostSummary;
  grade?: DeterministicGrade;
  judgeSummary?: {
    judged: number;
    truePositives: number;
    highImpact: number;
    avgSpecificity: number;
    avgSwanFit: number;
    judgeCredits: number;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForSessionIdle(sessions: SessionManager, sessionId: string, timeoutMs: number, shouldStop?: () => boolean): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let sawRunning = false;
  while (Date.now() < deadline) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error("session disappeared");
    if (shouldStop?.()) {
      await s.stop();
      break;
    }
    if (s.summary.status === "running" || s.summary.status === "starting") sawRunning = true;
    // Never hang headless evals on an interactive approval or question card.
    for (const p of s.pendingApprovals()) {
      if (p.name === "ask_user") {
        s.approve(p.toolUseId, { decision: "allow", answer: { selected: [], other: "Proceed autonomously with your best engineering judgement; no human is available during this benchmark." } });
      } else {
        s.approve(p.toolUseId, { decision: "deny", reason: "headless cost-eval run does not allow external network or extra approvals" });
      }
    }
    if (s.summary.status === "error") throw new Error(s.summary.statusDetail ?? "session entered error state");
    if (sawRunning && s.summary.status === "idle" && s.summary.queued === 0) break;
    await sleep(300);
  }
  const s = sessions.get(sessionId);
  if (!s) throw new Error("session disappeared");
  if (!shouldStop?.() && Date.now() >= deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for session to finish`);
  return s.items.filter((it) => it.kind === "assistant_text").map((it) => it.text).join("\n\n");
}

async function main() {
  const home = process.env.PH_HOME ?? "";
  if (!home || !path.resolve(home).startsWith(path.resolve(os.tmpdir()))) {
    throw new Error("worker must run with PH_HOME inside os.tmpdir()");
  }
  const inputPath = process.env.COST_EVAL_INPUT;
  const outputPath = process.env.COST_EVAL_OUTPUT;
  if (!inputPath || !outputPath) throw new Error("COST_EVAL_INPUT and COST_EVAL_OUTPUT are required");

  const input = JSON.parse(await fs.readFile(inputPath, "utf8")) as WorkerInput;
  const { cell, trial, worktreeDir } = input;
  const t0 = Date.now();

  await ensureHome();
  const hasToken = !!process.env.COPILOT_GITHUB_TOKEN;
  const configObj = {
    port: 0,
    proxyPort: 0,
    runtime: { type: input.runtime },
    providers: {
      copilot: {
        type: "copilot",
        ...(hasToken ? { apiKeySecret: "COPILOT_GITHUB_TOKEN" } : { useLoggedInUser: true }),
      },
    },
    defaultModel: { provider: "copilot", id: cell.flagshipModel },
    contextLimitTokens: cell.contextLimitTokens,
    rolloverAt: cell.rolloverAt,
    rolloverStrategy: cell.rolloverStrategy,
    toolOutputLimit: cell.toolOutputLimit,
  };
  await fs.writeFile(paths.config, YAML.stringify(configObj), { mode: 0o600 });

  const settings = await loadSettings();
  useWorkspaceLayout(settings.runtime.type === "workspace");

  const secrets = new SecretStore();
  await secrets.tryLoad();
  const connections = new ConnectionManager(secrets, settings);
  await connections.loadConfig();
  const skills = new SkillRegistry(settings);
  await skills.load();
  const providers = new ProviderRegistry(settings, secrets);

  // Discover live Copilot models so friendly names match exact catalog ids.
  const copilotModels = await providers.listModels("copilot");
  if (input.listModelsOnly) {
    await fs.writeFile(outputPath, JSON.stringify({ models: copilotModels }, null, 2));
    await providers.shutdown();
    return;
  }

  const flagshipRes = resolveCopilotModel(cell.flagshipModel, copilotModels);
  const workerRes = cell.workerModel ? resolveCopilotModel(cell.workerModel, copilotModels) : undefined;
  const auxRes = cell.auxModel ? resolveCopilotModel(cell.auxModel, copilotModels) : undefined;
  const resolvedModels = {
    flagship: flagshipRes.id,
    ...(workerRes ? { worker: workerRes.id } : {}),
    ...(auxRes ? { aux: auxRes.id } : {}),
  };

  // Write isolated eval persona pointing read-only at the pinned Swan worktree.
  const personaId = "cost-eval";
  const personaYaml = YAML.stringify({
    name: "CostEval",
    description: cell.description,
    model: { provider: "copilot", id: resolvedModels.flagship, ...(cell.effort ? { effort: cell.effort } : {}) },
    instructions:
      cell.workload === "session-replay" || cell.workload === "task-implement"
        ? "You are working autonomously in a headless implementation benchmark. Proceed using your best engineering judgement without waiting on human answers."
        : "You are a thorough senior engineer auditing the Swan codebase. Always verify file paths, line numbers, and symbols before citing them.",
    folders: [{ path: worktreeDir, mount: "/workspace/swan", mode: input.workspaceMode ?? "ro" }],
    skills: [],
    network: { allow: [], internal: [], otherCredentials: [] },
    subagents: { agents: [], maxBackground: 4, maxTurns: cell.maxTurns },
    memory: {
      autoBrief: cell.autoBrief,
      briefTokens: cell.briefTokens,
      autoDream: cell.autoDream,
    },
    permissions: { default: "allow", allow: [], ask: [], deny: [] },
    unattended: { allow: ["*"], credentials: {}, maxTurnsPerDay: 200 },
  });
  await fs.writeFile(path.join(paths.personas, `${personaId}.yaml`), personaYaml, { mode: 0o600 });

  const personas = new PersonaStore(settings, connections, skills);
  await personas.load();
  const loadedPersona = personas.get(personaId);
  if (!loadedPersona?.config || loadedPersona.errors.length) {
    throw new Error(`eval persona failed validation: ${loadedPersona?.errors.join("; ") ?? "missing"}`);
  }

  const ca = await CertAuthority.load();
  const proxy = new EgressProxy(connections, ca, { ownSubnets: [settings.runtime.subnet] });
  settings.proxyPort = await proxy.listen(0);

  const runtime: SandboxRuntime = settings.runtime.type === "workspace" ? new WorkspaceRuntime(settings, ca, []) : new PodmanRuntime(settings, ca, []);
  await runtime.init();
  const memory = new MemoryStore();
  const tracker = new TrackerStore();
  const diffs = new DiffStore();
  const snapshots = new SnapshotStore();
  const usage = new UsageLedger();
  const catalog = new ModelCatalog(settings, secrets, providers);
  const attachments = new AttachmentStore();
  const presence: Presence = { away: false };

  const traces: TurnTrace[] = [];
  let creditsSoFar = 0;
  let requestsSoFar = 0;
  let budgetHit = false;
  let turnLimitHit = false;
  let activeSessionId: string | null = null;
  let runsRef: RunManager | null = null;
  let sessionsRef: SessionManager | null = null;

  // Hard turn ceiling across the whole cell so a single conversation can never run 100+ turns past maxTurns.
  const hardRequestCap = cell.mode === "playbook" ? Math.max(cell.maxTurns * 3, 24) : cell.maxTurns;

  // Pre-turn guard: refuse to dispatch any further model call once creditLimit or hardRequestCap is reached.
  const origRunTurn = providers.runTurn.bind(providers);
  providers.runTurn = async (provider, req, cb) => {
    if (budgetHit) throw new ProviderError(`cell credit limit (${cell.creditLimit}) reached`, "quota");
    if (turnLimitHit) throw new ProviderError(`cell turn limit (${hardRequestCap}) reached`, "quota");
    return origRunTurn(provider, req, cb);
  };

  const stopTracing = providers.onTrace((ev) => {
    traces.push(ev);
    requestsSoFar += 1;
    if (ev.credits) creditsSoFar += ev.credits;
    if (cell.creditLimit !== undefined && creditsSoFar >= cell.creditLimit) {
      budgetHit = true;
      runsRef?.stopAll();
      if (activeSessionId) sessionsRef?.get(activeSessionId)?.interrupt();
    } else if (requestsSoFar >= hardRequestCap) {
      turnLimitHit = true;
      runsRef?.stopAll();
      if (activeSessionId) sessionsRef?.get(activeSessionId)?.interrupt();
    }
  });

  const sessions = new SessionManager({
    settings,
    runtime,
    presence,
    proxy,
    connections,
    personas,
    skills,
    providers,
    memory,
    tracker,
    diffs,
    snapshots,
    usage,
    attachments,
    catalog,
    ...(resolvedModels.aux ? { auxModel: { provider: "copilot", id: resolvedModels.aux, effort: "medium" } } : {}),
    broadcast: () => {},
    onApprovalsChanged: () => {},
  });
  sessionsRef = sessions;

  const playbooks = new PlaybookLibrary(personas);
  const runs = new RunManager(
    playbooks,
    new SessionRunHosts(sessions, () => {}),
  );
  runsRef = runs;
  usage.on("recorded", (e) => runs.recordUsage(e.sessionId, e.costUsd, e.ts, e.credits));

  let status: CellRunResult["status"] = "ok";
  let error: string | undefined;
  let outputText = "";
  let replayTurnsCompleted: number | undefined;

  try {
    // Seed memories for memory-amortization cells or distractor sweeps.
    if (cell.workload === "swan-memory") {
      for (const c of swanMemoryConventions()) {
        await memory.add(personaId, { ...c, origin: "user", sources: ["user"], by: "user" });
      }
      for (let i = 0; i < cell.distractorMemories; i++) {
        await memory.add(personaId, {
          type: i % 2 === 0 ? "observation" : "episode",
          content: `Historical project note #${i + 1}: Legacy service batch-${i} used port ${8000 + i} during QA migration in Q${(i % 4) + 1}.`,
          origin: "observation",
          sources: [],
          by: "agent",
        });
      }
    }

    const effectiveCell: EvalCellConfig = {
      ...cell,
      flagshipModel: resolvedModels.flagship,
      ...(resolvedModels.worker ? { workerModel: resolvedModels.worker } : {}),
    };

    const isTaskOrReplay = cell.workload === "session-replay" || cell.workload === "task-implement";
    if (isTaskOrReplay && cell.mode === "playbook") {
      const turns = input.replayTurns ?? [];
      if (!turns.length) throw new Error(`${cell.workload} playbook cell received no prompt/turns`);
      const combinedTask = turns.length === 1 ? turns[0]!.text : turns.map((t, i) => `User turn ${i + 1}:\n${t.text}`).join("\n\n");
      const source = taskPlaybookSource(effectiveCell, combinedTask, input.checks ?? []);
      await playbooks.save(personaId, "cost-eval-task", source);
      const started = await runs.start(personaId, "cost-eval-task", { target: "task" }, { kind: "hand", label: cell.id });
      const finished = await Promise.race([
        runs.waitFor(started.id),
        sleep(cell.timeoutMs).then(() => {
          runs.stopAll();
          throw new Error(`playbook timed out after ${Math.round(cell.timeoutMs / 1000)}s`);
        }),
      ]);
      if (finished.status !== "done") {
        status = budgetHit ? "budget_exceeded" : "error";
        error = budgetHit
          ? `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr)`
          : turnLimitHit
            ? `cell turn limit (${hardRequestCap}) reached`
            : (finished.statusDetail ?? `playbook ended with status ${finished.status}`);
      } else {
        replayTurnsCompleted = turns.length;
      }
      outputText = typeof finished.result === "string" ? finished.result : JSON.stringify(finished.result ?? "");
    } else if (isTaskOrReplay) {
      const turns = input.replayTurns ?? [];
      if (!turns.length) throw new Error(`${cell.workload} cell received no replayTurns`);
      const s = sessions.create(personaId, cell.id);
      activeSessionId = s.id;
      replayTurnsCompleted = 0;
      const outputs: string[] = [];
      const perTurnTimeout = Math.max(60_000, Math.floor(cell.timeoutMs / Math.max(1, turns.length)));
      for (let idx = 0; idx < turns.length; idx++) {
        if (budgetHit || turnLimitHit) break;
        const prompt = idx === 0 && cell.mode === "subagents" ? taskSubagentPrompt(turns[idx]!.text, effectiveCell) : turns[idx]!.text;
        await s.sendMessage(prompt);
        const turnOut = await waitForSessionIdle(sessions, s.id, perTurnTimeout, () => budgetHit || turnLimitHit);
        outputs.push(turnOut);
        if (!budgetHit && !turnLimitHit) replayTurnsCompleted += 1;
      }
      if (cell.autoDream && !budgetHit && !turnLimitHit) await s.dream();
      await s.stop();
      activeSessionId = null;
      outputText = outputs.at(-1) ?? "";
      if (budgetHit) {
        status = "budget_exceeded";
        error = `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr) after ${replayTurnsCompleted}/${turns.length} turns`;
      } else if (turnLimitHit) {
        status = "budget_exceeded";
        error = `cell turn limit (${hardRequestCap}) reached after ${replayTurnsCompleted}/${turns.length} turns`;
      }
    } else if (cell.mode === "playbook") {
      const source = reviewPlaybookSource(effectiveCell);
      await playbooks.save(personaId, "cost-eval-swan-review", source);
      const started = await runs.start(personaId, "cost-eval-swan-review", { target: "swan" }, { kind: "hand", label: cell.id });
      const finished = await Promise.race([
        runs.waitFor(started.id),
        sleep(cell.timeoutMs).then(() => {
          runs.stopAll();
          throw new Error(`playbook timed out after ${Math.round(cell.timeoutMs / 1000)}s`);
        }),
      ]);
      if (finished.status !== "done") {
        status = budgetHit ? "budget_exceeded" : "error";
        error = budgetHit
          ? `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr)`
          : turnLimitHit
            ? `cell turn limit (${hardRequestCap}) reached`
            : (finished.statusDetail ?? `playbook ended with status ${finished.status}`);
      }
      outputText = typeof finished.result === "string" ? finished.result : JSON.stringify(finished.result ?? "");
    } else if (cell.workload === "swan-memory") {
      // Session 1: brief discovery + user correction, then /dream if enabled.
      const s1 = sessions.create(personaId, `${cell.id}-seed`);
      activeSessionId = s1.id;
      await s1.sendMessage("Remember: when auditing Swan UI, always check keyboard focus rings and never introduce new CSS colour variables outside apps/desktop/ui/src/styles.css. Acknowledge briefly.");
      await waitForSessionIdle(sessions, s1.id, Math.min(cell.timeoutMs, 120_000), () => budgetHit || turnLimitHit);
      if (cell.autoDream && !budgetHit && !turnLimitHit) await s1.dream();
      await s1.stop();
      activeSessionId = null;

      // Session 2: fresh conversation relying on memory brief.
      if (!budgetHit && !turnLimitHit) {
        const s2 = sessions.create(personaId, `${cell.id}-eval`);
        activeSessionId = s2.id;
        await s2.sendMessage(swanMemoryFollowupPrompt());
        outputText = await waitForSessionIdle(sessions, s2.id, cell.timeoutMs, () => budgetHit || turnLimitHit);
        await s2.stop();
        activeSessionId = null;
      }
      if (budgetHit) {
        status = "budget_exceeded";
        error = `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr)`;
      } else if (turnLimitHit) {
        status = "budget_exceeded";
        error = `cell turn limit (${hardRequestCap}) reached`;
      }
    } else {
      const s = sessions.create(personaId, cell.id);
      activeSessionId = s.id;
      await s.sendMessage(reviewPromptForCell(effectiveCell));
      outputText = await waitForSessionIdle(sessions, s.id, cell.timeoutMs, () => budgetHit || turnLimitHit);
      await s.stop();
      activeSessionId = null;
      if (budgetHit) {
        status = "budget_exceeded";
        error = `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr)`;
      } else if (turnLimitHit) {
        status = "budget_exceeded";
        error = `cell turn limit (${hardRequestCap}) reached`;
      }
    }
  } catch (e) {
    const msg = errMsg(e);
    status = budgetHit || turnLimitHit ? "budget_exceeded" : /timed out/i.test(msg) ? "timeout" : "error";
    error = budgetHit ? `cell credit limit (${cell.creditLimit}) reached (${creditsSoFar.toFixed(2)} cr)` : turnLimitHit ? `cell turn limit (${hardRequestCap}) reached` : msg;
  } finally {
    stopTracing();
  }

  const cost = summarizeTraces(traces);
  const grade = cell.workload !== "session-replay" && cell.workload !== "task-implement" && outputText.trim() ? await gradeReviewDeterministically(worktreeDir, outputText) : undefined;

  let judgeSummary: CellRunResult["judgeSummary"];
  if (input.judgeModel && grade && grade.verifiedFindings > 0) {
    try {
      const judgeRes = resolveCopilotModel(input.judgeModel, copilotModels);
      judgeSummary = await judgeReviewWithModel({
        providers,
        provider: "copilot",
        model: judgeRes.id,
        worktreeDir,
        grade,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      error = error ? `${error}; judge failed: ${errMsg(e)}` : `judge failed: ${errMsg(e)}`;
    }
  }

  runs.detachAll();
  await sessions.shutdown().catch(() => {});
  proxy.close();
  await providers.shutdown().catch(() => {});

  const result: CellRunResult = {
    cell,
    trial,
    status,
    ...(error ? { error } : {}),
    resolvedModels,
    durationMs: Date.now() - t0,
    outputText,
    ...(replayTurnsCompleted !== undefined ? { replayTurnsCompleted } : {}),
    traces,
    cost,
    ...(grade ? { grade } : {}),
    ...(judgeSummary ? { judgeSummary } : {}),
  };
  await fs.writeFile(outputPath, JSON.stringify(result, null, 2));
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
