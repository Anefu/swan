# Swan Cost Evals

Two-tier evaluation suite for measuring and guarding Swan's model costs across **Context & Rollover**, **Memory**, **Playbooks & Goals**, **Sub-agents**, **Effort**, and **Copilot Runtime Behavior**.

## Tier 1: Offline CI Cost-Regression Tests

Runs automatically as part of `pnpm test` (`apps/server/src/evals/*.test.ts`) with zero network, zero Podman, and zero API keys:

- **Prompt & tool schema budgets** (`cost-invariants.test.ts`): caps conversation `systemPart1` and `frozen.tools` sizes, verifies conversation-only tools are stripped from playbook steps, and verifies scoped `tools: [...]` shrinks schema size further.
- **Prompt-cache prefix stability**: checks `systemPart1` & `tools` stability across epochs/rollovers, `fork()`, and `auxCall` (`cache: false`).
- **Rollover strategies**: verifies `retrieval` makes 0 checkpoint calls and `tailRoom` scales `full` > `minimal` > `retrieval`.
- **Memory brief & aux model**: checks `briefTokens` packing, oversized-record skipping, `autoBrief: false`, and `auxModel` override for `/dream` & `checkpoint`.
- **Playbooks & Copilot continuity**: checks `as:` named context and `sessionKey` reuse, credit budget enforcement, and generated review playbooks parsing via QuickJS (`workloads.test.ts`).
- **Deterministic review grader** (`grader.test.ts`): checks file/line/symbol verification and `AGENTS.md` invariant checks.

## Tier 2: Live GitHub Copilot Benchmarks

Runs real tasks against a **pinned temporary git worktree** of Swan, with a **fresh isolated temporary `PH_HOME`** per matrix cell (never touches `~/.swan` or your working tree).

### Prerequisites

Either export `COPILOT_GITHUB_TOKEN` (fine-grained PAT with **Copilot Requests**) or be signed in via `gh auth login` (the runner falls back to `useLoggedInUser: true`).

### Quick Commands

```bash
# Preview every cell in a matrix without spending any credits
pnpm cost-eval --dry-run --matrix all

# Verify enabled Copilot models on your plan & check alias resolution
pnpm cost-eval --list-models

# Fast 2-cell smoke test (single conversation vs 2-stage mixed-model playbook)
pnpm cost-eval --matrix smoke --budget-credits 25

# Compare flagship (opus 5.5, gemini 4 neon) & worker (gpt 6 luna, gemini 4 neon) pools
pnpm cost-eval --matrix models --budget-credits 80

# Sweep rolloverStrategy (full/minimal/retrieval), rolloverAt (55/75/90%), and auxModel
pnpm cost-eval --matrix rollover --budget-credits 60

# Sweep memory autoBrief, briefTokens, distractors (0/50/150), autoDream, and auxModel
pnpm cost-eval --matrix memory --budget-credits 50

# Compare conversation vs parallel sub-agents (brief/fork) vs playbooks (fresh/as:/scoped/mixed)
pnpm cost-eval --matrix playbooks --budget-credits 80

# Add an optional pinned LLM rubric judge (judge credits tracked separately from cell costs)
pnpm cost-eval --matrix playbooks --judge claude-opus-5-5 --budget-credits 80
```

## Profiling & Replaying Past Copilot Sessions

Swan saves conversations in `~/.swan/sessions/<id>.json` and per-request usage/credits in `~/.swan/audit/usage-*.jsonl`. Both commands are strictly read-only on your `~/.swan` files:

```bash
# 1. Zero-cost offline cost profile (breaks down credits, purpose overhead, epochs, tool outputs, Copilot rebuilds)
pnpm cost-eval --analyze ~/.swan/sessions/<id>.json

# 2. Preview a live replay matrix without spending credits
pnpm cost-eval --session ~/.swan/sessions/<id>.json --matrix rollover --dry-run

# 3. Live replay against a pinned Swan worktree (or --workspace /path/to/repo, mounted read-only)
pnpm cost-eval --session ~/.swan/sessions/<id>.json --matrix models --budget-credits 40
pnpm cost-eval --session ~/.swan/sessions/<id>.json --matrix rollover --anonymize --max-user-turns 6 --budget-credits 40

# 4. Estimate implementation cost of a complex task on ANY local git repo (fresh disposable worktree per cell + checks)
pnpm cost-eval --session ~/.swan/sessions/<id>.json \
  --repo /path/to/your-repo --ref <base-commit> --write \
  --check "pnpm typecheck" --check "pnpm test" \
  --matrix models --budget-credits 80

# Or from a PRD / task spec file:
pnpm cost-eval --task @/path/to/prd.md \
  --repo /path/to/your-repo --ref main --write \
  --check "./gradlew test" \
  --matrix models --budget-credits 80
```

Reports are written incrementally after every cell to `.cost-eval-reports/<run-id>/summary.md` and `results.json`.
