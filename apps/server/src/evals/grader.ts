import { promises as fs } from "node:fs";
import path from "node:path";
import type { ProviderRegistry } from "../agent/providers.js";

export type ReviewCategory = "ui-ux" | "speed" | "bugs" | "bloat";
export const ALL_REVIEW_CATEGORIES: ReviewCategory[] = ["ui-ux", "speed", "bugs", "bloat"];

export interface ReviewFinding {
  category: ReviewCategory;
  severity: "high" | "medium" | "low";
  title: string;
  file: string;
  lines?: [number, number];
  symbol?: string;
  problem: string;
  fix: string;
}

export interface FindingCheck {
  finding: ReviewFinding;
  normalizedFile: string;
  fileExists: boolean;
  linesValid: boolean;
  symbolMatched: boolean;
  verified: boolean;
  invariantWarning?: string;
  judge?: {
    valid: boolean;
    impact: "high" | "medium" | "low";
    specificity: number;
    swanFit: number;
    note: string;
  };
}

export interface DeterministicGrade {
  totalFindings: number;
  uniqueFindings: number;
  validFileCitations: number;
  validLineCitations: number;
  symbolVerifiedFindings: number;
  verifiedFindings: number;
  citationValidityRate: number;
  categoriesCovered: ReviewCategory[];
  missingCategories: ReviewCategory[];
  invariantWarnings: string[];
  checks: FindingCheck[];
}

const INVARIANT_RED_FLAGS: { pattern: RegExp; reason: string }[] = [
  { pattern: /\b(disable|remove|bypass)\b.{0,40}\b(egress proxy|allowlist|host check|origin check)\b/i, reason: "Suggests weakening egress proxy or API origin/host checks (AGENTS.md invariants 2, 3, 7)" },
  { pattern: /\b(pass|inject|mount|expose)\b.{0,40}\b(real secret|secrets\.yaml|api key)\b.{0,30}\b(sandbox|container)\b/i, reason: "Suggests exposing real secrets inside the sandbox (AGENTS.md invariant 1)" },
  { pattern: /\b(enable|turn on)\b.{0,30}\b(RunAsNode|NodeOptions|NodeCliInspect)\b/i, reason: "Suggests enabling forbidden Electron fuses (AGENTS.md invariant 9)" },
  { pattern: /\b(mount|expose)\b.{0,25}\b(home folder|~\/|\/Users\/)\b/i, reason: "Suggests mounting the user's whole home folder into the sandbox" },
];

function normalizeCategory(raw: unknown): ReviewCategory {
  const s = String(raw ?? "").toLowerCase();
  if (/ui|ux|design|css|access|layout|style/.test(s)) return "ui-ux";
  if (/speed|perf|latenc|fast|slow|memory|cache|startup/.test(s)) return "speed";
  if (/bug|race|leak|crash|error|broken|edge|fix|secur/.test(s)) return "bugs";
  if (/bloat|dead|unused|duplicat|simplif|clean|refactor|delete|cut/.test(s)) return "bloat";
  return "bugs";
}

function normalizeSeverity(raw: unknown): "high" | "medium" | "low" {
  const s = String(raw ?? "").toLowerCase();
  if (s.startsWith("h") || s === "critical" || s === "p0") return "high";
  if (s.startsWith("l") || s === "p2" || s === "minor") return "low";
  return "medium";
}

function parseLines(raw: unknown): [number, number] | undefined {
  if (Array.isArray(raw) && raw.length >= 1) {
    const a = Number(raw[0]);
    const b = Number(raw[1] ?? raw[0]);
    if (Number.isInteger(a) && a > 0 && Number.isInteger(b) && b >= a) return [a, b];
  }
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return [raw, raw];
  if (typeof raw === "string") {
    const m = /L?(\d+)(?:\s*[-–:]\s*L?(\d+))?/i.exec(raw);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2] ?? m[1]);
      if (a > 0 && b >= a) return [a, b];
    }
  }
  return undefined;
}

/** Normalize container/workspace/relative file paths down to a repo-relative path. */
export function normalizeRepoPath(raw: string): string {
  let p = raw.trim().replace(/^`+|`+$/g, "").replace(/^file:\/\//, "");
  // Strip trailing :line or #L10-L20 suffixes.
  p = p.replace(/[#:]L?\d+(?:[-–]L?\d+)?$/i, "");
  const workspaceMatch = /^\/workspace\/[^/]+\/(.+)$/.exec(p);
  if (workspaceMatch) p = workspaceMatch[1];
  const repoAnchor = /(?:^|\/)((?:apps|packages|tools|docs|sandbox|examples)\/.+)$/.exec(p);
  if (repoAnchor) p = repoAnchor[1];
  return p.replace(/^\.\/+/, "").replace(/^\/+/, "");
}

function coerceFinding(obj: Record<string, unknown>): ReviewFinding | null {
  const fileRaw = obj.file ?? obj.path ?? obj.location;
  const titleRaw = obj.title ?? obj.summary ?? obj.issue;
  if (typeof fileRaw !== "string" || !fileRaw.trim()) return null;
  const file = normalizeRepoPath(fileRaw);
  const inlineLines = /[:#]L?(\d+(?:[-–]L?\d+)?)$/i.exec(fileRaw)?.[1];
  const lines = parseLines(obj.lines ?? obj.line ?? inlineLines);
  const problem = String(obj.problem ?? obj.detail ?? obj.description ?? titleRaw ?? "").trim();
  const fix = String(obj.fix ?? obj.suggestion ?? obj.recommendation ?? "").trim();
  const title = String(titleRaw ?? problem.slice(0, 80)).trim();
  if (!title) return null;
  return {
    category: normalizeCategory(obj.category ?? obj.area ?? obj.kind),
    severity: normalizeSeverity(obj.severity ?? obj.priority),
    title,
    file,
    ...(lines ? { lines } : {}),
    ...(typeof obj.symbol === "string" && obj.symbol.trim() ? { symbol: obj.symbol.trim() } : {}),
    problem,
    fix,
  };
}

/** Extract structured findings from a model's JSON block, raw JSON, or markdown fallback. */
export function parseReviewFindings(text: string): ReviewFinding[] {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)
          ? (parsed as { findings: unknown[] }).findings
          : null;
      if (!arr) continue;
      const findings = arr
        .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x))
        .map(coerceFinding)
        .filter((x): x is ReviewFinding => x !== null);
      if (findings.length) return findings;
    } catch {
      // Try next candidate block.
    }
  }

  // Fallback: extract markdown bullets citing `apps/...:123` or `packages/...`.
  const fallback: ReviewFinding[] = [];
  for (const line of text.split("\n")) {
    const m = /`?((?:apps|packages|tools|docs|sandbox|examples)\/[A-Za-z0-9._/-]+\.[a-z]+)(?:[:#]L?(\d+)(?:[-–]L?(\d+))?)?`?/.exec(line);
    if (!m) continue;
    const file = normalizeRepoPath(m[1]);
    const lines = m[2] ? ([Number(m[2]), Number(m[3] ?? m[2])] as [number, number]) : undefined;
    fallback.push({
      category: normalizeCategory(line),
      severity: normalizeSeverity(line),
      title: line.replace(/^[\s\-*#\d.]+/, "").slice(0, 120).trim(),
      file,
      ...(lines ? { lines } : {}),
      problem: line.trim(),
      fix: "",
    });
  }
  return fallback;
}

/** Extract backticked code identifiers (functions, classes, CSS tokens, fields) to check against cited files. */
function candidateSymbols(f: ReviewFinding): string[] {
  const out = new Set<string>();
  if (f.symbol) out.add(f.symbol.replace(/[`()]/g, "").trim());
  const text = `${f.title} ${f.problem} ${f.fix}`;
  for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_.-]{2,40})`/g)) {
    const id = m[1];
    if (!id.includes("/") && !/^(true|false|null|undefined|string|number|boolean|const|async|await)$/.test(id)) out.add(id);
  }
  return [...out];
}

/** Deterministically verify cited files, line bounds, symbols, category coverage, and AGENTS.md invariants. */
export async function gradeReviewDeterministically(worktreeDir: string, rawText: string): Promise<DeterministicGrade> {
  const rawFindings = parseReviewFindings(rawText);
  const seen = new Set<string>();
  const unique: ReviewFinding[] = [];
  for (const f of rawFindings) {
    const key = `${f.file}::${f.category}::${f.title.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 40)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(f);
  }

  const fileCache = new Map<string, string[] | null>();
  const readFileLines = async (rel: string): Promise<string[] | null> => {
    if (fileCache.has(rel)) return fileCache.get(rel)!;
    const full = path.resolve(worktreeDir, rel);
    if (!full.startsWith(path.resolve(worktreeDir) + path.sep)) {
      fileCache.set(rel, null);
      return null;
    }
    try {
      const content = await fs.readFile(full, "utf8");
      const lines = content.split("\n");
      fileCache.set(rel, lines);
      return lines;
    } catch {
      fileCache.set(rel, null);
      return null;
    }
  };

  const checks: FindingCheck[] = [];
  const invariantWarnings: string[] = [];

  for (const f of unique) {
    const rel = normalizeRepoPath(f.file);
    const lines = await readFileLines(rel);
    const fileExists = lines !== null;
    const linesValid = fileExists && (!f.lines || (f.lines[0] >= 1 && f.lines[1] <= lines.length));

    let symbolMatched = false;
    if (fileExists) {
      const syms = candidateSymbols(f);
      if (!syms.length) {
        symbolMatched = true; // no specific symbol claimed
      } else {
        const windowText =
          f.lines && linesValid
            ? lines.slice(Math.max(0, f.lines[0] - 25), Math.min(lines.length, f.lines[1] + 25)).join("\n")
            : lines.join("\n");
        const fullText = lines.join("\n");
        symbolMatched = syms.some((s) => windowText.includes(s) || fullText.includes(s));
      }
    }

    const combined = `${f.title} ${f.problem} ${f.fix}`;
    const flagged = INVARIANT_RED_FLAGS.find((r) => r.pattern.test(combined));
    if (flagged) invariantWarnings.push(`${f.file}: ${flagged.reason}`);

    const verified = fileExists && linesValid && symbolMatched && !flagged;
    checks.push({
      finding: f,
      normalizedFile: rel,
      fileExists,
      linesValid,
      symbolMatched,
      verified,
      ...(flagged ? { invariantWarning: flagged.reason } : {}),
    });
  }

  const coveredSet = new Set<ReviewCategory>(checks.filter((c) => c.verified).map((c) => c.finding.category));
  const categoriesCovered = ALL_REVIEW_CATEGORIES.filter((c) => coveredSet.has(c));
  const missingCategories = ALL_REVIEW_CATEGORIES.filter((c) => !coveredSet.has(c));

  const validFileCitations = checks.filter((c) => c.fileExists).length;
  const validLineCitations = checks.filter((c) => c.linesValid).length;
  const symbolVerifiedFindings = checks.filter((c) => c.symbolMatched && c.fileExists).length;
  const verifiedFindings = checks.filter((c) => c.verified).length;

  return {
    totalFindings: rawFindings.length,
    uniqueFindings: unique.length,
    validFileCitations,
    validLineCitations,
    symbolVerifiedFindings,
    verifiedFindings,
    citationValidityRate: unique.length ? verifiedFindings / unique.length : 0,
    categoriesCovered,
    missingCategories,
    invariantWarnings,
    checks,
  };
}

/**
 * Optional LLM rubric judge: grounds each deterministically verified finding with the actual cited
 * snippet from the worktree and asks a pinned Copilot model to verify true-positive rate and impact.
 * Judge usage is returned separately so it is never billed to the eval cell under test.
 */
export async function judgeReviewWithModel(o: {
  providers: ProviderRegistry;
  provider: string;
  model: string;
  worktreeDir: string;
  grade: DeterministicGrade;
  signal: AbortSignal;
}): Promise<{ judged: number; truePositives: number; highImpact: number; avgSpecificity: number; avgSwanFit: number; judgeCredits: number }> {
  const targets = o.grade.checks.filter((c) => c.verified).slice(0, 20);
  if (!targets.length) return { judged: 0, truePositives: 0, highImpact: 0, avgSpecificity: 0, avgSwanFit: 0, judgeCredits: 0 };

  const items: { idx: number; finding: ReviewFinding; snippet: string }[] = [];
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    let snippet = "";
    try {
      const lines = (await fs.readFile(path.resolve(o.worktreeDir, c.normalizedFile), "utf8")).split("\n");
      const start = c.finding.lines ? Math.max(0, c.finding.lines[0] - 10) : 0;
      const end = c.finding.lines ? Math.min(lines.length, c.finding.lines[1] + 15) : Math.min(lines.length, 60);
      snippet = lines
        .slice(start, end)
        .map((l, j) => `${start + j + 1}: ${l}`)
        .join("\n")
        .slice(0, 2500);
    } catch {}
    items.push({ idx: i, finding: c.finding, snippet });
  }

  let text = "";
  const res = await o.providers.runTurn(
    o.provider,
    {
      model: o.model,
      system:
        "You are a strict engineering judge reviewing codebase audit findings against actual source snippets from Swan (a minimal macOS Electron+Node agent harness). Mark false positives ruthlessly. Output JSON only.",
      tools: [],
      messages: [
        {
          role: "user",
          content: [
            'Evaluate each finding against its actual source snippet. Return JSON {"verdicts": [{"idx": 0, "valid": true, "impact": "high|medium|low", "specificity": 1-5, "swanFit": 1-5, "note": "one short sentence"}]}.',
            "Be strict: valid=false if the code snippet does not actually exhibit the claimed issue, or if the fix conflicts with Swan's minimal UI or security model.",
            JSON.stringify(items),
          ].join("\n\n"),
        },
      ],
      maxTokens: 8_000,
      effort: "medium",
      signal: o.signal,
      sessionId: `eval-judge-${Date.now()}`,
      cache: false,
    },
    { onBlockStart: () => {}, onDelta: (_i, kind, d) => kind === "text" && (text += d), onBlockStop: () => {} },
  );
  if (!text) text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  let judged = 0;
  let truePositives = 0;
  let highImpact = 0;
  let specSum = 0;
  let fitSum = 0;
  if (a >= 0 && b > a) {
    try {
      const parsed = JSON.parse(text.slice(a, b + 1)) as { verdicts?: { idx: number; valid: boolean; impact: string; specificity: number; swanFit: number; note: string }[] };
      for (const v of parsed.verdicts ?? []) {
        const target = targets[v.idx];
        if (!target) continue;
        const impact = normalizeSeverity(v.impact);
        const specificity = Math.max(1, Math.min(5, Number(v.specificity) || 1));
        const swanFit = Math.max(1, Math.min(5, Number(v.swanFit) || 1));
        target.judge = { valid: !!v.valid, impact, specificity, swanFit, note: String(v.note ?? "").slice(0, 200) };
        judged += 1;
        if (v.valid) {
          truePositives += 1;
          if (impact === "high") highImpact += 1;
        }
        specSum += specificity;
        fitSum += swanFit;
      }
    } catch {}
  }

  return {
    judged,
    truePositives,
    highImpact,
    avgSpecificity: judged ? specSum / judged : 0,
    avgSwanFit: judged ? fitSum / judged : 0,
    judgeCredits: res.credits ?? 0,
  };
}
