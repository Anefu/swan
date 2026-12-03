# Design: playbooks

Status (0.7.1: `suggest()`, `decisions()` and the suggestion inbox below are gone, `ask()` took their place; docs/design/goals.md): built on the `playbooks` branch (all seven stages below). What changed while building is
under "Decisions while building" at the end.

Agents forget steps. Asked to "deploy the new snapshot and keep an eye on it", an agent may skip the CI
check, deploy the wrong version or stop watching after a minute. Schedules and watchers don't help:
they start a turn with a prompt, and the order of the work is still up to the model.

A **playbook** is a small program that Swan runs: the control flow (sequence, conditionals, loops) is
code, so it happens the same way every time, and the steps that need judgement are agent calls with a
fixed input and a typed output. A playbook run can last minutes or weeks ("while this Jira ticket is
open, check everything about it every few hours and suggest what would move it forward").

## Principles

1. **Code decides the flow; agents decide within a step.** An agent step can't skip, reorder or add
   steps. It returns a typed value, and the code branches on that.
2. **Same guardrails as an agent.** Every command a playbook runs goes through the persona's sandbox,
   proxy, credentials and permission rules. A playbook adds no access of its own, except approvals it
   pre-states (below), and only the user can write those.
3. **Reproducible and resumable.** Every step's input and result is recorded. A run survives Swan
   restarts, stopped workspaces and code changes, and can be re-run with the same inputs.
4. **Every loop ends.** A run has limits on time, iterations, agent turns and spend, enforced by the
   runtime whatever the code says.
5. **State is the playbook's own.** What a run carries from one iteration to the next is declared by
   the playbook and depends on what it tracks. It is not the conversation and not memory. Agent steps
   still have the history and memory tools for the work itself.

## Examples

Deploy the latest green snapshot and watch it:

```ts
export const meta = {
  name: "deploy-snapshot",
  description: "Deploy the latest green snapshot of app to cluster X and watch it.",
  inputs: { project: "string = group/app", ref: "string = master" },
  concurrency: { key: "deploy-Y", ifRunning: "queue" },
  limits: { time: "2h" },
};

const ci = await run`glab ci status --branch ${inputs.ref} -R ${inputs.project} --output json`
  .json()
  .until((s) => ["success", "failed", "canceled"].includes(s.status), { every: "30s", timeout: "30m" });
if (ci.status !== "success") return end(`CI is ${ci.status}; nothing deployed`);

const version = await run`./scripts/snapshot-version.sh ${ci.sha}`.text(/^\d+\.\d+\.\d+-SNAPSHOT$/);

await run`helm upgrade Y ./chart --kube-context X --set image.tag=${version} --wait`
  .approval("when-present", { timeout: "1h" });

const watch = await agent({
  prompt: `Watch deployment Y on cluster X for 20 minutes after rolling out ${version}. Look for crash loops, readiness failures and error spikes.`,
  sees: { version },
  output: { healthy: "boolean", summary: "string" },
  limits: { turns: 40, time: "25m" },
});
if (!watch.healthy) await run`helm rollback Y --kube-context X`.approval("never");
await notify(`Deployed ${version}: ${watch.summary}`);
```

Shepherd a ticket until it closes:

```ts
export const meta = {
  name: "ticket-shepherd",
  inputs: { ticket: "string" },
  state: { seen: "string = ''", suggested: "string[] = []", answers: "string[] = []" },
  limits: { time: "60d", usdPerWeek: 5 },
};

for (;;) {
  for (const d of await decisions()) {
    // Answering a suggestion wakes the run, so an accepted one is carried out right away.
    let outcome = "";
    if (d.action === "accept") {
      const r = await agent({
        prompt: `The user accepted the suggestion below for ${inputs.ticket}. Check that it still applies, then carry it out and nothing more. Say what you did, or why you couldn't.`,
        sees: { ticket: inputs.ticket, suggestion: d.title, kind: d.kind },
        output: { done: "boolean", text: "string" },
      });
      outcome = `: ${r.done ? "done" : "not done"}, ${r.text}`;
      await notify(`${r.done ? "Done" : "Not done"}: ${r.text}`);
    }
    state.answers = [...state.answers, `${d.action} "${d.title}"${d.comment ? ` (the user: ${d.comment})` : ""}${outcome}`].slice(-10);
  }
  const t = await run`jira issue view ${inputs.ticket} --raw`.json();
  if (t.fields.status.statusCategory.key === "done") break;
  const related = await run`./scripts/ticket-context.sh ${inputs.ticket}`.json(); // MRs, pipelines, alerts
  const fp = hash({ updated: t.fields.updated, related });
  if (fp !== state.seen) {
    const a = await agent({
      prompt: "Review this ticket and everything linked to it. Is it done, blocked, or what would move it forward? Respect the user's answers to earlier suggestions, and don't repeat one they dismissed.",
      sees: { t, related, answers: state.answers, previous: state.suggested.slice(-5) },
      output: { kind: "close|fix|nudge|nothing", key: "string", text: "string" },
    });
    if (a.kind !== "nothing" && !state.suggested.includes(a.key)) {
      await suggest({ title: a.text, kind: a.kind, actions: ["accept", "dismiss"] });
      state.suggested.push(a.key);
    }
    state.seen = fp;
  }
  await checkpoint();
  await sleep("4h");
}
await notify(`${inputs.ticket} is closed; stopping.`);
```

## The language

A playbook is one TypeScript file: `export const meta` (a plain literal) and a body that runs top to
bottom. Control flow is the language's own: `if`, `for`, `while`, functions, `try`/`catch`.

### What a playbook can call

Everything that touches the world goes through these, so it is checked, recorded and replayable:

| Call | Does |
|---|---|
| `` run`cmd ${x}` `` | Runs a command in the persona's sandbox. `${…}` values are always shell-quoted: `1.0; curl evil` becomes one argument. Non-zero exit throws. |
| `.json()`, `.text(re?)`, `.lines()` | Parse the output; a pattern mismatch or bad JSON throws, so malformed output never flows on. |
| `.until(pred, { every, timeout })` | Re-run until the predicate holds (polling). |
| `.approval(mode, { timeout })` | `always` waits for the user; `when-present` asks if they are at Swan, otherwise follows `whenAway` (below); `never` is pre-approved. Without it, the persona's rules apply as for an agent. |
| `agent({ prompt, sees, output, tools?, model?, limits? })` | One agent call in a fresh context. It is given only `sees` (plus its tools, which include history and memory); it must return `output`'s shape (one retry, then it throws). |
| `approve(question, { timeout })` | A decision point with no command attached. |
| `suggest({ title, kind, actions })` | Posts a card to the inbox and returns at once. The answers come back through `decisions()`; what each one does is the playbook's code. |
| `decisions()` | The user's answers to this run's suggestions since the last call. An answer ends the `sleep()` the run is in, so call it first after sleeping. |
| `notify(text)` | A message to the user (receipt, and the persona's conversation if the run has one). |
| `sleep(d)`, `until(date)` | Durable waits (stored wake-up times, not timers). |
| `checkpoint()` | Saves `state` and starts a fresh record (below). |
| `end(reason)` | Ends the run successfully with a reason. |
| `playbook(name, inputs)` | Runs another playbook as a step and returns its result (one level deep). |
| `hash(x)`, `now()`, `inputs`, `state` | Deterministic helpers; `now()` is the recorded time, not the clock. |

### Failure model

A thrown error (non-zero exit, timeout, denied approval, bad output, limit reached) fails the run
unless the code catches it. `try`/`catch`/`finally` are the failure handlers; there is no separate
`on_failure` syntax. Errors that are probably temporary (network, 5xx, an expired credential) **pause**
the run and tell the user instead of failing it; "Resume" retries the step. In a goal nothing uncaught ends
the run: see docs/design/goals.md, "Goals you leave alone".

### Limits

`meta.limits`: `time` (whole run), `iterations` (loop bodies between checkpoints), `turns` (agent turns,
all steps), `usd` / `usdPerWeek` (model spend). Each `agent()` call has its own `limits` too. A limit
reached throws `LimitError`, so a playbook can catch it and report.

## State

A run's state is what the playbook declares in `meta.state` and what it tracks: a ticket's last seen
fingerprint, the suggestions already made, the version deployed last. It is not the conversation and
not the persona's memory, which stay what they are today: agent steps can search history and read and
write memory for the work itself.

State management is its own small subsystem, shared with the parts of Swan that already keep state:

- **Storage**: `~/.swan/playbooks/runs/<run id>/state.json`, written atomically (`writeFileAtomic`,
  as the tracker and trigger state are), validated against `meta.state` on load.
- **Shape**: declared types with defaults; anything outside the declared shape is rejected at
  `checkpoint()`, so state can't silently grow into a second memory.
- **Visible and editable**: the run's page shows its state; the user can edit it (e.g. clear
  `suggested` to get fresh suggestions). Edits are recorded.
- **Reused pieces**: the watchers' `seen` maps and failure/retry state (`triggers.ts`) and tracker
  items (a run can be linked to tracked items, and the Tracker shows which run follows an item).

## Runtime

### Isolation

The playbook body runs in an isolated JavaScript engine (QuickJS, via `quickjs-emscripten`) with no
file system, network, clock or randomness: only the calls above reach outside, and they run in Swan's
server under the persona's rules. Node's `vm` module is not an isolation boundary, so it isn't enough.

### Recording, replay and checkpoints

Every call is recorded with its input and result. To resume (after a restart, a stopped workspace, or a
long sleep), Swan re-runs the body from the last checkpoint and feeds recorded results back until it
reaches the first call that hasn't happened yet. That is why the body can't read the clock or
randomness directly: replay must take the same path.

`checkpoint()` saves `state` and drops the record, so a run that loops for weeks replays at most one
iteration. A playbook without `checkpoint()` keeps its whole record; it is meant for short runs.

### Versions

A run is pinned to the playbook's hash when it starts. When the user changes the playbook, live runs
pick up the new version at their next `checkpoint()` (state is plain data, so it carries across).
Runs without checkpoints finish on their own version.

### Waking up

Wake-up times are stored, not held in memory. When Swan starts, overdue runs wake once (a workspace
stopped over a weekend doesn't fire six times). Coder's autostop still stops everything: long runs
assume `coder schedule stop <ws> manual`, as background agents do.

### Concurrency

`meta.concurrency.key` (an expression over inputs) and `ifRunning`: `queue`, `skip` or `cancel`
(the older run). Two pipelines going green a minute apart don't deploy at the same time.

## Who can change a playbook

A playbook can pre-approve commands (`.approval("never")`), so it is policy, not data. Agents can't
write playbooks; an agent can propose a change, which the user reviews as a diff, as with persona
settings. A run records the hash of the playbook it ran.

This needs the workspace-mode gap closed first: there, commands run as the same user as Swan and can
write `~/.swan`. Either commands run as a separate user, or Swan only accepts playbook and persona
changes made through its own UI and API (and checks the hash before every run).

## Starting a run

- **By hand**: the Runs view or the persona's menu, with a form for `meta.inputs`.
- **From an agent**: a `run_playbook` tool (`run_playbook({ name, inputs, wait? })`). An agent asked to
  "deploy the new snapshot" calls the playbook instead of remembering the steps. With `wait`, the
  result comes back as the tool result, otherwise the run reports by message, as background agents do.
- **On a schedule or watcher**: `meta.on` takes the existing schedule and watcher shapes.
- **Later, from the relay**: a webhook source, with no change to playbooks.

Starting a run follows the persona's permission rules like any tool (`run_playbook` can be allowed,
asked or denied, per playbook name).

## Away and unattended

`when-present` approvals follow `meta.whenAway` (`deny`, the default, or `proceed`) when nobody is at
Swan. Steps without an approval mode follow the persona's `unattended` rules, as triggered turns do.

Accepting a suggestion (any answer but `dismiss`) counts as the user being there: from the `decisions()`
call that returns it to the next `decisions()` or `checkpoint()`, a triggered run asks as one started by
hand does. Deny rules hold, and if the user is away from Swan the unattended rules still apply.

`approve()` and `.approval("always")` wait for the user however long it takes (within `limits.time`).

## The suggestion inbox

`suggest()` cards collect in one inbox (a rail card: "Suggestions · 3"), grouped by run, each with the
run's actions ("Close ticket", "Apply fix", "Dismiss"). Answering wakes a sleeping run, which
reads the answer with `decisions()` and acts in code; a run that never calls it is left asleep. A suggestion the run
already made isn't shown again unless the run changes its `key`.

## What you see

- **Runs** (a rail card and pane): live runs with their playbook, inputs, current step or next wake-up,
  spend this week, and the last suggestion; pause, resume, stop.
- **A run's page**: its steps as a timeline (command, output folded, approval, timing), agent steps
  as the usual agent cards, its state, and for long runs one row per iteration.
- **Playbooks** (in persona settings): the list, an editor with a diff view for changes, and "Run".

## Testing

`swan playbook test <file>` runs a playbook with fakes for `run` and `agent` (a script of recorded
results or functions), so control flow can be tested without a cluster or a model. The same recording
format as real runs, so a real run can be saved as a test fixture.

## Build order

1. Runtime: QuickJS isolate, the calls `run` / `approval` / `notify` / `sleep` / `end`, recording and
   replay, limits, runs stored on disk, start by hand. Tests with fakes.
2. `agent()` with `sees` and typed output; `run_playbook` tool.
3. State and `checkpoint()`, version pinning, durable wake-ups, concurrency.
4. Runs pane and run page.
5. `suggest` / `decisions` and the inbox.
6. Schedules and watchers as `meta.on`.
7. Close the workspace-mode write gap (prerequisite for using `approval("never")` there).

## Decisions (30 Nov 2026)

1. **Where playbooks live**: both. In the persona's folder (changed only through Swan's UI) and in
   project repos; a new version from a repo needs the user's approval before it runs.
2. **Default when away** for `when-present`: `deny`.
3. **Language**: TypeScript only for now.
4. **Runs and conversations**: a run started from a conversation reports back into it. Runs started
   by a schedule, a watcher or another trigger get their own run page and no conversation. The same
   default applies to today's schedules and watchers: their turns get a run page, not a conversation.
5. **State schema syntax**: the compact form (decided while building, see below).
6. **Workspace-mode write gap**: closed before playbooks can pre-approve anything, by accepting
   persona and playbook changes only through Swan's UI and API and checking each playbook's hash
   before a run.

## Open questions (before the decisions)

1. **Where playbooks live.** In the persona's folder in `~/.swan` (only the user changes them, through
   the UI), or in a project repo next to the code they operate on (versioned with it; Swan then asks
   the user to approve each new version before running it). Possibly both.
2. **Default when away** for `when-present`: `deny` (proposed) or `proceed`.
3. **TypeScript only**, or also a YAML form for simple sequences that non-programmers can read?
4. **State schema syntax**: the compact `"string[] = []"` form above, or zod / JSON Schema.
5. **Runs and conversations**: does every run get a conversation of its own (agent steps and
   notifications appear there), or only runs started from a conversation?

## Decisions while building

Recorded as each stage was built; these override the text above where they differ.

1. **Engine.** QuickJS (`quickjs-emscripten-core` with the single-file release build, so the
   server bundle needs no `.wasm` beside it). TypeScript is stripped by Node's own
   `module.stripTypeScriptTypes` (strip mode keeps line numbers), so no compiler ships: enums and
   namespaces aren't supported. The body is wrapped in an async function, so top-level `await` and
   `return` work. `Date.now()`, `new Date()` and `Math.random()` throw; `new Date(iso)` works.
   A body that runs 5 seconds without calling anything is stopped (an endless loop); 64 MB memory.
2. **`run` values.** Plain words (`[A-Za-z0-9_/.,:=@%+^-]`) stay as they are so permission rules
   match them; anything else is single-quoted, a quote inside written `'"'"'` (no backslashes, so
   Swan can still split the line for the rules). Arrays become one word per element; `null` and
   `undefined` throw. Quoting can't stop option injection (`-rf` is one word): put `--` before a
   value that could start with `-`. The template's raw text is the command (backslashes as written).
   `await run\`…\`` gives `{ code, stdout, stderr }`; `.nothrow()` returns a non-zero exit instead of
   throwing; `.timeout(d)` sets the command's own timeout. Errors the body can catch:
   `RunError` (`code`, `stdout`, `stderr`), `OutputError`, `ApprovalError`, `TimeoutError`,
   `LimitError`, `StopError`, all subclasses of `PlaybookError`.
3. **Resuming after a checkpoint.** The body can't be resumed mid-loop from a dropped record, so:
   a run that hasn't checkpointed replays its whole record and continues exactly where it was; a run
   that has checkpointed starts its body again **from the top with the saved state**, once any wait
   it was in (its `sleep` after the checkpoint) has ended. Work between the checkpoint and the
   restart is done again, and code before the loop runs again: put `checkpoint()` at the end of
   each iteration, just before its wait, and guard one-time setup with state. While Swan keeps
   running, nothing changes: the body just continues.
4. **A step that was running when Swan stopped** (a command past its approval, an agent step) may
   have done its work, so the run pauses: "Resume" runs it again, "Stop" ends the run. Waits,
   approvals and suggestions just continue.
5. **New versions** are picked up at the next `checkpoint()` by restarting the body from the top
   with the saved state and the new code (the same mechanism as 3); runs without checkpoints finish
   on their own version. Versions are kept by hash in `playbooks/versions/<hash>.ts` and checked
   against the hash when loaded.
6. **Limits.** Defaults when `meta.limits` says nothing: `time` 7 days, `iterations` 10,000
   (`iterations` counts checkpoints), `turns` 500, no dollar limit; an `agent()` step defaults to 60
   turns. A record of more than 5,000 calls without a checkpoint is a `LimitError` (20,000 in a goal, which waits for you at any limit); the rounds of a `.until()` don't count. A body that keeps
   calling after a limit (catching `LimitError` in a loop) is stopped after 20 more calls. Spend
   limits count priced usage only (Anthropic rates in `usage.ts`); usage without a price (a
   subscription, a local model) can't be counted against a dollar limit.
7. **Temporary errors**: the sandbox can't start; a model provider's rate limit, 5xx or lost connection (by the
   error's type and status, not its words); and a command whose stderr says the name didn't resolve or the
   connection was refused. These are tried again after 1, 5 and 15 minutes, then pause the run. A command whose
   connection broke off or whose gateway answered 502/503/504 may have done its work, and an expired sign-in needs
   you, so those pause at once. A check's failure is for its agent, whatever it says. Anything else is an error
   the body can catch. An agent step goes on in its kept context in a goal, or with checks or a name.
8. **Testing format.** `swan playbook test <playbook.ts> [<tests>]` (in the repo:
   `pnpm swan playbook test …`; on the Linux server package: `bin/swan-server playbook test …`).
   Tests default to `<name>.test.json` (or `.test.ts`/`.test.mjs`, whose default export may use
   functions) next to the playbook: `{ cases: [{ name, inputs, state, fakes, record, decisions,
   away, spend, expect }] }`. A fake answers the first matching call (`run`/`agent`/`approve` are
   globs; `repeat` keeps it); `record` takes a real run's `record.jsonl` entries. Time is virtual. See
   `examples/playbooks/`.
9. **Agent steps.** An `agent()` step is a sub-agent on the run's hidden session (so it is the usual
   agent card on the run's page, and its tool calls go through the persona's rules, or its
   unattended rules in a triggered run). Its brief holds the prompt and `sees` as JSON, marked as
   data; it answers with a `result` tool whose schema is `output` (compact form, nested objects
   allowed). It can't ask the user, manage conversations, start agents or set the plan. Ending
   without a valid answer gets one retry in the same context, then `OutputError`. `tools` limits it
   to those tool names; `model` is `"provider/model"`; `limits.turns` (default 60) and
   `limits.time` apply, and the run's spend limits are checked before each of its model turns.
10. **Agents and playbooks.** Two tools: `playbooks` (lists them; allowed by default, it only
    reads) and `run_playbook({ name, inputs, wait })`, whose permission rules match the playbook's
    name (`run_playbook(deploy-*)`). A run started from a conversation shows its steps in that
    conversation's plan list (`source: "playbook"`) and reports back there when it ends, unless the
    agent waited for it; a step of a playbook can't call `run_playbook` (use `playbook()` in code).
11. **State schema: the compact form.** `meta.inputs`, `meta.state` and an `agent()` step's
    `output` use one syntax: `"string"`, `"number = 3"`, `"integer"`, `"boolean?"`, `"string[] = []"`,
    `"object"`, `"any"`, `"close|fix|nothing"` (one of these words), or a nested object of such specs.
    A default after `=` is bare text for strings (`"string = master"`), otherwise JSON (single quotes
    are accepted: `"string[] = ['a']"`). Chosen over zod or JSON Schema because meta is a plain
    literal read before any code runs, every field fits on one line, and the same specs give the
    agent step's tool its JSON Schema. Every state field needs a default (or `?`). State outside the
    declared shape is refused at `checkpoint()`; `checkpoint(summary)` names the iteration on the run's
    page (otherwise its last suggestion or notification, or "Nothing new").
12. **Editing state** on the run's page is checked against `meta.state`, saved, recorded, and
    reaches the running body at once (its `state` object changes in place).
13. **Concurrency keys** are strings with `${inputs.name}` (or `${name}`) filled in, shared by all
    personas: they name a resource ("deploy-Y"). `queue` starts the next run when the holder ends,
    `skip` refuses to start (the caller is told which run holds the key), `cancel` stops the holders.
14. **Suggestions.** `suggest({ title, detail?, kind, key?, actions })`: `key` defaults to the title;
    actions are ids (`"accept"`, `"dismiss"`, shown capitalised) or `{ id, label }` (`{ id: "close",
    label: "Close ticket" }`), at most four. A run's open suggestions go when it ends (nothing could
    act on them). The button with the id `dismiss` asks
    for an optional comment, which the answer carries as `comment`. `decisions()` returns each answer once,
    and again if Swan restarts before the round's `checkpoint()`, when the round's steps run again too. An answer ends at most one `sleep()` (the one
    the run is in, or its next if it is busy), never an `until()`. A new suggestion is an OS notification
    under "Playbook suggestions" (Swan settings › Notifications); a run's `notify()` and its end are
    notifications under "Finished or failed", and a click opens the run's page. A run's own session
    never raises "finished" notifications of its own.
15. **`meta.on`** is a list of the persona's schedule shapes (`{ name, at, days }`, `{ name, every }`,
    `{ name, once }`) and watcher shapes (`{ name, every, get | run, items, id, changed, skip,
    forEach }`), each with `inputs` instead of a prompt. Input values that are strings are templates
    over the watcher's item (`{{item.key}}`, `{{tracker.url}}`). A watcher starts one run per new item
    (at most 20 a check). Only the approved version's `meta.on` counts, so a change outside Swan can't
    add a trigger. They share the persona's pause and daily limit (`unattended.maxTurnsPerDay` counts
    triggered turns and runs) and appear in the Schedules pane as `playbook.name` ("Runs ticket-shepherd
    · every 5m"), with Run now and Test. A run that can't start says why there (changed outside
    Swan, bad inputs, skipped for its concurrency key).
16. **Triggered turns are runs.** A persona's own schedules and watchers still start an agent turn,
    but in a session of its own that hosts a run (`kind: "turn"`): it shows on the Runs pane and its
    page (the turn's transcript), not in the conversation list. Its status follows the turn, Stop
    interrupts it, and its end notifies like a run's. A turn that was going when Swan stopped is
    marked failed on the next start, as a conversation's would be.
17. **The workspace-mode write gap (stage 7).** Closed as decided, by accepting changes only through
    Swan: playbooks since stage 1 in every mode (approved hashes, a diff to approve, a hash check
    before each run and resume, pinned versions checked against their hash); persona files in
    workspace mode (`personas/.approved/` keeps the hash and a copy of what Swan wrote or the user
    accepted; a file changed otherwise keeps its approved settings until Accept, with a diff, or
    Discard). With Podman an edit on disk is the user's own and still applies at once. The first
    start of this version trusts the persona files as they are. Swan reads its approval records
    once at start, so editing them while it runs does nothing. What stays open, by the nature of
    one user: a command can read the API token and call the API, or forge the records and restart
    Swan. Running commands as a separate user is the full fix, if that threat matters.
18. **Where persona playbooks live**: `PH_HOME/personas/<id>/playbooks/<name>.ts` (the persona's
    folder; the persona watcher ignores subfolders). Repo playbooks are `.swan/playbooks/*.ts` in
    any of the persona's folders; the persona's own wins a name clash. Files ending `.test.ts` or
    `.d.ts` aren't playbooks. `examples/playbooks/playbook.d.ts` declares the globals for editors.
19. **⌘K** lists every approved playbook as "Run <name>…" (the inputs form, then the run's page).
