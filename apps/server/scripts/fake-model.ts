// Scripted OpenAI-compatible model for exercising the harness without an API key.
//
//   pnpm --filter @ph/server exec tsx scripts/fake-model.ts        # listens on 127.0.0.1:8099
//
// Add to ~/.swan/config.yaml:   providers: { fake: { type: openai, baseURL: http://127.0.0.1:8099/v1 } }
// and set a persona's model to { provider: fake, id: scripted }.
//
// Each user message picks a script by keyword (see SCRIPTS); every model turn after it plays the
// next step. Steps are tool calls or a final text reply.
import http from "node:http";

// args may depend on the user message that started the script (e.g. an agent id in a notification).
type Step = { text?: string; tool?: string; args?: Record<string, unknown> | ((userText: string) => Record<string, unknown>) };
let lastUserText = "";

const SCRIPTS: Record<string, Step[]> = {
  isolation: [
    { text: "Checking what the sandbox can see.", tool: "bash", args: { command: "id; echo; ls -la /workspace /workspace/*; echo; ls /Users 2>&1; ls ~ 2>&1 | head; cat /etc/hostname" } },
    { tool: "bash", args: { command: "curl -s -m 8 -o /dev/null -w 'example.com via proxy: %{http_code}\\n' https://example.com; curl -s -m 5 --noproxy '*' https://1.1.1.1 >/dev/null 2>&1 && echo 'direct: LEAK' || echo 'direct (no proxy): blocked'; getent hosts example.com && echo 'dns: LEAK' || echo 'dns: none'" } },
    { tool: "bash", args: { command: "env | grep -E '^(DEMO_TOKEN|HTTPS_PROXY)=' | sed -E 's/(:\\/\\/[^:]+:)[^@]+@/\\1***@/'" } },
    { text: "Isolation checks done." },
  ],
  inject: [
    { text: "Calling an echo service with the placeholder token.", tool: "bash", args: { command: "curl -s -m 15 -H \"Authorization: Bearer $DEMO_TOKEN\" https://httpbin.org/headers" } },
    { text: "Done — the response above shows what the upstream received (long secrets are redacted back to the placeholder)." },
  ],
  write: [
    { tool: "write_file", args: { path: "/workspace/demo/hello.txt", content: "written from the sandbox\n" } },
    { tool: "bash", args: { command: "cat /workspace/demo/hello.txt && rm /workspace/demo/hello.txt && echo removed" } },
    { text: "Wrote, read back and removed the file." },
  ],
  skill: [
    { tool: "load_skill", args: { name: "repo-tour" } },
    { tool: "bash", args: { command: "bash /skills/repo-tour/scripts/summarize.sh /workspace/demo" } },
    { text: "That is the repo tour." },
  ],
  // swan-tool: a command chains Swan's tools; only what it prints comes back.
  // A call from a command that needs approval: the command waits for the card.
  swanask: [
    { tool: "bash", args: { command: "swan-tool write_file '{\"path\":\"/tmp/from-script.txt\",\"content\":\"hi\\\\n\"}'; echo \"write exit $?\"; cat /tmp/from-script.txt" } },
    { text: "Done." },
  ],
  workspace: [
    {
      text: "Checking the workspace runtime.",
      tool: "bash",
      args: {
        command: [
          "pwd",
          'echo "agent home: $SWAN_AGENT_HOME"',
          'echo "proxy: ${HTTPS_PROXY##*@}"',
          'echo "swan-tool: $(command -v swan-tool)"',
          "swan-tool --list | head -2",
          'curl -sS -m 20 -o /dev/null -w "example.com through the proxy: %{http_code}\\n" https://example.com',
          "echo made-by-the-agent > from-agent.txt && ls",
        ].join("; "),
      },
    },
    { text: "Workspace checks done." },
  ],
  swantool: [
    {
      text: "Chaining tool calls from a script.",
      tool: "bash",
      args: {
        command: [
          'echo "on PATH: $(command -v swan-tool)"',
          "swan-tool --list | head -3",
          'for q in pnpm tabs; do printf "%s -> " "$q"; swan-tool memory_search "{\\"query\\":\\"$q\\"}" | head -1; done',
          "echo '{\"query\":\"chain\"}' | swan-tool history_search >/dev/null; echo \"history_search exit $?\"",
          "swan-tool bash '{\"command\":\"ls\"}'; echo \"bash from a command exit $?\"",
          "swan-tool memory_search 'not json'; echo \"bad input exit $?\"",
        ].join("\n"),
      },
    },
    { text: "Chained the calls; only the summary above came back." },
  ],
  remember: [
    { tool: "memory_propose", args: { content: "Use pnpm in this repository.", type: "preference", origin: "user", sources: [] } },
    { tool: "memory_search", args: { query: "pnpm" } },
    { tool: "history_search", args: { query: "pnpm" } },
    { text: "Saved and found it again." },
  ],
  connections: [
    { tool: "connection_status", args: {} },
    { tool: "bash", args: { command: "echo \"profile=$AWS_PROFILE kubeconfig=$KUBECONFIG github=${GITHUB_TOKEN:0:4}…\"; cat ~/.aws/credentials; grep -E 'server|token' ~/.kube/config; ls -l ~/.aws ~/.kube" } },
    { text: "Those are the connection files; every value is a placeholder." },
  ],
  // Sub-agents: a foreground agent, then a background one that asks the parent a question.
  "agents-demo": [
    { text: "Counting files with a foreground agent first.", tool: "agent", args: { description: "Count workspace files", prompt: "subtask-count: count the entries under /workspace/demo", max_turns: 5 } },
    { tool: "agent", args: { description: "Check hidden files", prompt: "subtask-ask: check the hidden files under /workspace/demo", background: true } },
    { text: "A background agent is checking hidden files; I'll answer it when it asks." },
  ],
  // Profiling (scripts/profile.ts): the parent starts N background agents that each print ~200 KB and stay alive.
  ...Object.fromEntries(
    [1, 4, 8].map((n) => [
      `fanout-${n}x`,
      [
        ...Array.from({ length: n }, (_, i) => ({ tool: "agent", args: { description: `Worker ${i + 1}`, prompt: "subtask-work: produce output and wait", background: true } })),
        { text: `Started ${n} background agents.` },
      ],
    ]),
  ),
  "subtask-work": [
    { tool: "bash", args: { command: "head -c 150000 /dev/urandom | base64 -w 0 | head -c 200000; echo; sleep 100" } },
    { text: "Report: done." },
  ],
  "edit-demo": [
    { tool: "bash", args: { command: "cd /workspace/project && sed -i 's/const days = 30;/const days = config.renewBeforeDays ?? 45;/' renew.ts && printf '\\nrenewBeforeDays: 45\\n' >> values.yaml && rm old.txt", reason: "Make the renewal window configurable" } },
    { tool: "write_file", args: { path: "/workspace/project/notes.md", content: "# Certificates\n\nRenewal keeps the old one for a day.\n" } },
    { tool: "edit_file", args: { path: "/workspace/project/renew.ts", old_string: "  renew(host);", new_string: "  log(host);\n  renew(host, { keepOldFor: '24h' });" } },
    { text: "Done." },
  ],
  "diff-demo": [
    { tool: "bash", args: { command: "cd /workspace/project && git init -q 2>/dev/null; git add -A && git -c user.name=a -c user.email=a@b commit -qm base --allow-empty; sed -i 's/const days = 30;/const days = config.renewBeforeDays ?? 45;/' renew.ts; printf 'new\\n' > added.txt; printf 'x\\n' > /tmp/a; printf 'y\\n' > /tmp/b" } },
    { tool: "show_diff", args: { title: "Renewal window", command: "git add -N . && git diff", cwd: "/workspace/project" } },
    { tool: "show_diff", args: { title: "Two loose files", command: "diff -u /tmp/a /tmp/b" } },
    { text: "Both diffs are in the pane." },
  ],
  "conv-send": [
    { tool: "conversations", args: { action: "list" } },
    { tool: "conversations", args: { action: "send", conversation: "Release work", text: "conv-wake: the nightly build failed on main." } },
    { text: "Passed that on." },
  ],
  "conv-wake": [
    { tool: "conversations", args: { action: "send", conversation: "schedule morning", text: "Got it." } },
    { tool: "bash", args: { command: "date" } },
    { text: "Noted: this came from the conversations tool, not the user." },
  ],
  "conv-slow": [{ tool: "bash", args: { command: "sleep 15; echo slept" } }, { text: "Finished the slow step." }],
  "conv-empty": [{ tool: "conversations", args: { action: "delete" } }, { text: "Nothing new." }],
  "conv-rude": [{ tool: "conversations", args: { action: "delete", conversation: "Release work" } }, { text: "Left it alone." }],
  "ask-demo": [
    { text: "I need one decision.", tool: "ask_user", args: { question: "Which region should the bucket go in?", options: [{ label: "eu-west-1", description: "Closest to the team" }, { label: "us-east-1", description: "Where the rest of the data lives" }] } },
    { text: "Thanks, going with that." },
  ],
  "ask-many": [
    { tool: "ask_user", args: { question: "Which checks should run?", multiple: true, options: [{ label: "Unit tests" }, { label: "Linter", description: "Fast" }, { label: "End to end", description: "Takes 20 minutes" }] } },
    { text: "Running those." },
  ],
  "ask-sub": [
    { tool: "agent", args: { description: "Try asking", prompt: "subtask-question: ask the user", max_turns: 3 } },
    { text: "The sub-agent reported back." },
  ],
  "subtask-question": [
    { tool: "ask_user", args: { question: "Can a sub-agent ask?", options: [{ label: "Yes" }, { label: "No" }] } },
    { text: "Report: done." },
  ],
  "subtask-count": [
    { tool: "bash", args: { command: "ls -1 /workspace/demo | wc -l" } },
    { text: "Report: /workspace/demo has the entries listed above." },
  ],
  "subtask-ask": [
    { tool: "bash", args: { command: "sleep 2; ls -A1 /workspace/demo | head -5" } },
    { tool: "ask_parent", args: { question: "Should I include dotfiles like .git in the count?" } },
    { text: "Report: counted with dotfiles included, as the parent asked." },
  ],
  "asked a question]": [
    { tool: "agent_message", args: (t) => ({ id: /ag_[0-9a-f]+/.exec(t)?.[0] ?? "", message: "Yes, include them." }) },
    { text: "Answered the background agent." },
  ],
  "finished]": [{ text: "The background agent is done." }],
  // Markdown with a code block, for highlighting, copy and find.
  codeblock: [{ text: "The worker starts 8 processes but the pool size is 5.\n\n```ts\nconst pool = 10; // was 5\nexport function size(): number {\n  return pool * 2;\n}\n```\n\nThe pool size is now 10." }],
  slow: [{ tool: "bash", args: { command: "for i in 1 2 3 4 5 6 7 8 9 10; do echo tick $i; sleep 1; done" } }, { text: "finished counting" }],
  // Two lines of the same commands with other arguments: allowing "cd *" and "ls *" on the first card lets the second run.
  // The plan list, file history and Keep / Undo: a plan, an edit, a command that writes a file, an update.
  planedit: [
    { text: "Planning this.", tool: "plan", args: { steps: [{ text: "Find why workers time out", status: "done" }, { text: "Find where the pool size is set", status: "in_progress" }, { text: "Raise the pool size to 10", status: "pending" }, { text: "Watch the rollout", status: "pending" }] } },
    { tool: "write_file", args: { path: "pool.ts", content: "export const pool = {\n  size: Number(process.env.DATABASE_POOL_SIZE ?? 10),\n  idleTimeoutMs: 30_000,\n};\n\nexport async function acquire() {\n  const timeoutMs = Number(process.env.POOL_ACQUIRE_MS ?? 5_000);\n  return pool.connect({ timeoutMs });\n}\n" } },
    { tool: "bash", args: { command: "printf 'pool: 10\\nreplicas: 2\\n' > values.yaml && echo wrote values.yaml" } },
    { tool: "plan", args: { steps: [{ text: "Find why workers time out", status: "done" }, { text: "Find where the pool size is set", status: "done" }, { text: "Raise the pool size to 10", status: "done" }, { text: "Watch the rollout", status: "in_progress" }] } },
    { text: "Raised the pool size to 10 in pool.ts and values.yaml. Watching the rollout next." },
  ],
  // Playbooks: an agent step that checks and answers with `result`; one that never answers; a
  // conversation that starts a playbook and waits for it.
  "pb-step-check": [
    { tool: "bash", args: { command: "echo checked" } },
    { tool: "result", args: { healthy: true, summary: "all good" } },
    { text: "Answered." },
  ],
  "pb-morning": [
    { tool: "bash", args: { command: "rm -rf /tmp/swan-e2e-cache" } },
    { tool: "result", args: { summary: "The disk is full: rm was refused." } },
  ],
  "pb-step-mute": [{ text: "I'd rather not say." }],
  "pb-step-review": [
    { tool: "bash", args: { command: "echo 'MR !512 merged, pipeline green'" } },
    { tool: "result", args: { kind: "close", key: "close-512", text: "Close PROJ-1432? MR !512 merged and its pipeline passed." } },
    { text: "Answered." },
  ],
  // A goal: its plan sets the stages; the work gets a check wrong, then right once told what failed.
  "goal-plan": [
    { tool: "stages", args: { stages: ["Word"] } },
    { tool: "result", args: { text: "Write **right** into `out.txt`." } },
  ],
  '"content" fails': [
    { tool: "write_file", args: { path: "out.txt", content: "right\n" } },
    { tool: "result", args: { summary: "fixed" } },
  ],
  // A comment read mid-step starts this script: the model only looks at the last user message.
  "keep it short": [
    { tool: "write_file", args: { path: "out.txt", content: "wrong\n" } },
    { tool: "result", args: { summary: "written" } },
  ],
  "goal-build": [
    { tool: "ask_user", args: { question: "Which word?", options: [{ label: "right" }, { label: "wrong" }] } },
    { tool: "write_file", args: { path: "out.txt", content: "wrong\n" } },
    { tool: "result", args: { summary: "written" } },
  ],
  "pb-run-demo": [
    { tool: "run_playbook", args: { name: "e2e-demo", inputs: { who: "Ada" }, wait: true } },
    { text: "The playbook finished." },
  ],
  "pb-run-forbidden": [{ tool: "run_playbook", args: { name: "forbidden", wait: true } }, { text: "That one isn't allowed." }],
  // Grouped tool lines: reads, described commands, a slow one with live output, one without a
  // description, and a sub-agent whose command streams inside its card.
  toolline: [
    { text: "Looking around first.", tool: "list_dir", args: {} },
    { tool: "bash", args: { command: "ls -la && echo listed", description: "List the working folder" } },
    { tool: "bash", args: { command: "for i in $(seq 1 12); do echo \"tick $i of 12\"; [ $((i % 4)) = 0 ] && echo \"warning at $i\" >&2; sleep 1; done; echo done", description: "Count to twelve, a line a second" } },
    { tool: "bash", args: { command: "echo no description here" } },
    { tool: "agent", args: { description: "Count in a sub-agent", prompt: "toolsub: count slowly", max_turns: 4 } },
    { text: "Ran the commands." },
  ],
  // Long enough to reload the window while they run (a late window gets the output so far).
  longrun: [{ tool: "bash", args: { command: "for i in $(seq 1 40); do echo \"line $i of 40\"; sleep 1; done", description: "Print forty lines, one a second" } }, { text: "Printed forty lines." }],
  agentlong: [{ tool: "agent", args: { description: "Print lines in a sub-agent", prompt: "sublong: print lines", max_turns: 4 } }, { text: "The sub-agent printed its lines." }],
  sublong: [{ tool: "bash", args: { command: "for i in $(seq 1 30); do echo \"sub line $i of 30\"; sleep 1; done", description: "Print thirty lines in the sub-agent" } }, { text: "Printed thirty lines." }],
  toolsub: [{ tool: "bash", args: { command: "for i in 1 2 3 4 5 6; do echo \"sub tick $i\"; sleep 1; done", description: "Count to six in the sub-agent" } }, { text: "Counted to six." }],
  chain: [
    { tool: "bash", args: { command: "cd /workspace && ls -la" } },
    { tool: "bash", args: { command: "cd /tmp && ls" } },
    { text: "Listed both folders." },
  ],
};

type Msg = { role: string; content?: string | null; tool_calls?: unknown[] };

function pick(messages: Msg[]): Step {
  // Harness side-calls: checkpoints and /dream consolidation expect one JSON object.
  const system = String(messages.find((m) => m.role === "system")?.content ?? "");
  if (system.includes("write checkpoints"))
    return { text: JSON.stringify({ objective: "Finish the scripted demo task", constraints: ["Keep changes small"], decisions: ["Use the scripted model"], completed: ["Ran the earlier steps"], failures: [], openQuestions: [], nextAction: "Run the next scripted step", sources: [] }) };
  if (system.includes("long-term memory"))
    return { text: JSON.stringify({ add: [{ type: "preference", content: "The user prefers small, reviewed changes.", origin: "user", sources: [] }], merge: [], archive: [] }) };
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  lastUserText = String(messages[lastUser]?.content ?? "");
  const text = lastUserText.toLowerCase();
  const key = Object.keys(SCRIPTS).find((k) => text.includes(k));
  if (!key) return { text: `Scripted model. Say one of: ${Object.keys(SCRIPTS).join(", ")}.` };
  const done = messages.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
  return SCRIPTS[key][done] ?? { text: "(script finished)" };
}

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "scripted", object: "model" }] }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const { messages } = JSON.parse(body || "{}") as { messages: Msg[] };
    const step = pick(messages ?? []);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: unknown, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.text) {
      for (const word of step.text.split(/(?<= )/)) {
        send({ content: word });
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    if (step.tool) {
      send({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: step.tool, arguments: JSON.stringify((typeof step.args === "function" ? step.args(lastUserText) : step.args) ?? {}) } }] });
      send({}, "tool_calls");
    } else send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
});
server.listen(Number(process.env.FAKE_MODEL_PORT ?? 8099), "127.0.0.1", () => console.log(`fake model on http://127.0.0.1:${process.env.FAKE_MODEL_PORT ?? 8099}/v1`));
