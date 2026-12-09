# Swan

Swan is a Mac app for working with AI agents without handing them your computer. You give an agent
a job, such as fixing a bug, tidying a folder or checking a cloud account, and it works in a sandbox.
The sandbox sees only the folders you choose and reaches only the websites you allow. The agent can
use your tokens and passwords without ever seeing them, and it asks before doing anything you
haven't allowed.

## What you get

- **A sandbox for every agent.** Commands run in a Linux container that can see only the folders you
  add, read-only or read-write. The rest of your Mac doesn't exist to it.
- **Secrets that stay secret.** Agents get stand-ins for your credentials. Swan swaps in the real
  value on the way out, only to the website it belongs to, and only for requests you've allowed.
- **You decide what happens.** For each kind of action you choose: allowed, ask first, or never.
  When an agent wants something you haven't decided on, you get a card to allow it once, allow it
  always, or deny it.
- **No surprise network traffic.** Agents reach only the websites on their allowlist. Anything else
  is blocked and shows up in the Network panel, where you can allow it.
- **Personas.** Set an agent up once for a kind of work (its model, folders, credentials and rules)
  and keep as many conversations with it as you need. It remembers your preferences and decisions over time.
- **Your choice of model.** Claude (Anthropic), OpenAI, any OpenAI-compatible server including models
  running on your Mac, or your GitHub Copilot subscription.
- **More when you need it.** Skills, MCP servers, sub-agents that work in parallel, file and image
  attachments, and usage and cost tracking.

Everything stays on your Mac, in `~/.swan`. What leaves it: your conversations go to the model
provider you chose, and agents' requests go only to hosts you've allowed.

## What you need

- A Mac with Apple silicon (M1 or later) and macOS 13 or later.
- [Podman](https://podman.io), the free tool that runs the sandboxes: `brew install podman`, or
  [Podman Desktop](https://podman-desktop.io).
- A model: an Anthropic or OpenAI API key, a GitHub Copilot subscription, or a model server running
  on your Mac (Ollama, LM Studio, `mlx_lm.server`, vLLM).

## Install

1. In Terminal, run:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/Anefu/swan/main/install.sh | bash
   ```
   It downloads the latest release, checks it against the release's checksums and puts Swan in
   Applications. [install.sh](install.sh) is short; read it first if you like.
2. Open Swan. If Podman has no machine yet, click **Set up Podman** (a one-time download of about
   1 GB). Swan then builds its sandbox, which takes a minute or two the first time.

You can also download `Swan-<version>-arm64.dmg` from
[Releases](https://github.com/Anefu/swan/releases) and drag Swan to Applications. Builds are not
signed by Apple yet, so macOS blocks a downloaded app the first time: choose System Settings →
Privacy & Security → Open Anyway, or run `xattr -dr com.apple.quarantine /Applications/Swan.app`.
The install script avoids this, because files `curl` downloads aren't marked as downloaded.

## Getting started

1. **Add a model.** Click the swan icon at the top right to open **Swan settings** (or press ⌘,),
   and add a key under **Model providers**. For Copilot, see [GitHub Copilot](#github-copilot).
2. **Make a persona.** Swan starts with two examples, Demo and GitHub helper. To make your own, open
   the persona menu at the top left and choose **New persona**: give it a name and a model, add the
   folders it may see ("Can read" or "Can change"), and choose what it may do without asking. The
   gear icon opens the current persona's settings.
3. **Give it a job.** Type what you want done. When the agent wants to run a command, change a file
   or reach a new website, a card asks you first. **Stop** interrupts it at any time.
4. **Keep an eye on it.** The Overview panel (the list icon) shows what the agent is working on, its
   sub-agents, credentials, memory, attachments and network activity.

Type `/` in the message box for commands: `/dream` tidies the persona's memory (Swan also
runs it when a context fills up and when a conversation goes quiet), `/stop` stops the
agent and clears what you allowed for this run, `/usage` shows usage, and `/<skill>` asks the agent
to use one of the persona's skills.

## Main ideas

- **Persona**: an agent set up for a kind of work, with its own model, instructions, folders,
  skills, credentials, allowed websites and permissions. A persona can have many conversations, which share its
  memory, tracker and folders; long ones continue in a fresh context with a summary, and nothing is lost.
- **Folders**: the only parts of your Mac an agent sees, at `/workspace/<name>`. Swan refuses
  folders that would expose your whole home folder, system folders or its own data.
- **Permissions**: per tool, `allow`, `ask` or `deny`, and for commands patterns such as `cd *` or
  `npm test*`. Deny wins over ask, and ask over allow, so an ask rule can carve an exception out of
  a broad allow rule (as for credentials). A command that joins several, like `cd app && npm test`,
  is allowed when every part is. A command's card names the parts no rule covers and offers to
  allow them with any arguments (`ls *`, `npm test *`) for this conversation, or always (saved to
  the persona). On every card A allows once, ⇧A for this conversation, D denies. Shells and
  interpreters such as `bash` or `python` are never offered that way.
- **Credentials**: tokens and keys agents may use, each limited to its websites and to the requests
  the persona's rules allow. See [docs/CREDENTIALS.md](docs/CREDENTIALS.md).
- **Allowed websites**: each persona lists the hosts its agent may reach. Private and local
  addresses on your network are never reachable.
- **Memory**: preferences, decisions and facts the agent saves for the persona, which you can review
  and edit under Memory. It never leaves the persona.
- **Skills**: folders of instructions and scripts (the Agent Skills format) the agent loads when a
  task needs them.
- **MCP servers**: extra tools for the agent. Ones that run as a command run inside the sandbox; ones
  at a URL are called from your Mac with the real credentials. Their tools aren't sent with every request:
  the agent sees one line per server, finds the tool it needs with `mcp_search` and calls it with `mcp_call`,
  under that tool's own permission rules. Add `alwaysLoad: true` to a server to send all its tools every time,
  and name MCP tools in a playbook step's `tools: [...]` to give that step exactly those.
- **Tools in the sandbox**: git, curl, Python, Node and more are there; add others such as kubectl
  or the AWS CLI under a persona's `sandbox.tools`
  ([how](docs/DESKTOP.md#tools-in-the-sandbox)), or give a persona an image of your own
  ([how](docs/DESKTOP.md#a-personas-own-image)).
- **Settings that need a fresh sandbox** (folders, skills, MCP servers, environment variables)
  restart it by themselves between turns; the conversation carries on.
- **Sub-agents**: the agent can hand parts of a task to focused helpers that work in parallel or in
  the background, with the same sandbox and rules.
- **Chaining tools**: a command the agent runs can call Swan's other tools with `swan-tool <tool>
  '<json>'`, so a script can loop over results and pass one tool's output to the next. Only what the
  script prints goes back to the model, which saves tokens on work over many items. Each call is
  checked and shown in the conversation like a direct one (marked "from a command"), and asks you
  when it would anyway.
- **Sharing a persona**: **Export…** at the bottom of a persona's settings saves a
  `.swan-persona.yaml` file with its settings, the connections it uses and, if you choose, its skills;
  never secret values. **Import persona…** in the persona menu shows what the persona may reach before
  anything is saved: you pick its name, point its folders at yours, and choose whether to add sign-in
  tools that run on your Mac. Connections and skills you already have are kept.

- **Changes**: the agent shows you diffs with `show_diff`, as many as there are things to review, and
  the +/− button at the top right opens them. Each comes from a command in the sandbox (`git diff`,
  `git show`, `diff -u`), under the persona's rules for commands. They show what the agent chose to
  show, so treat them as a reading aid, not proof.
- **The pane on the left** (⌘\): the persona's **Goals** and **Conversations**, each with a + to start one. Click a
  name to fold it; the search (⌘J) covers both. The number at the top right counts what waits for you in any persona
  and takes you there.
- **Conversations** are listed as Active, Today, Previous 7 days and Older, with what runs, what needs you and what's unread; ⌘N starts a new one
  (or opens the one you haven't written in yet). Each row's ⋯ or right-click menu renames (F2, or
  double-click the title), forks, archives or deletes it. A delete can be undone: deleted
  conversations stay in Swan's trash for 30 days. **Fork** makes a copy to take in another
  direction ("X 2"): the same messages and files, and the agent picks up where the original was,
  with a sandbox of its own and nothing you had allowed "for this conversation". Each keeps working
  in the background with its own sandbox, and shows its status in the list. They share the persona's folders, so Swan warns when two are at work in them. Agents can manage them with the `conversations` tool: list, rename and delete them, and send a
  result to another one, in the same persona or another (a new conversation there, or one you
  name). Changing a conversation you started, and
  sending to another persona, ask you first; an unattended run may still send, but can't rename or
  delete what you started.
- **Questions**: when the agent needs you to choose, it shows options in the conversation and waits.
  Pick one (a number key, or several, then Send), type an answer in the message box, or let the
  persona decide. Unattended runs can't ask.
- **Writing while it works**: Enter sends a message the agent reads before its next step; Tab keeps
  it until the turn ends, then starts a turn with it. Until it's read it waits, dimmed, with Edit and
  Remove; Stop (beside Send) puts it back in the message box.
- **Tracker**: the merge requests, tickets, docs and deploys the agent creates or follows, with their status (in
  progress, waiting, done, dropped), and each goal's merge request. Open it from the Overview. The search also covers
  what is done, and an item leads back to the conversation or goal it came from. You can add items and change their
  status too. Nothing is removed by itself.
- **Schedules and watchers**: work that starts without you. See below.
- **Playbooks**: procedures Swan runs step by step, the same way every time. See below.

### Schedules and watchers

Ask the agent ("remind me at 17:00 to…"; it has `schedule` and `watch` tools), or add them in a
persona's Settings under **Schedules and watchers** (with GitLab, GitHub and Jira
starting points), or in its YAML. A watcher checks an API every so often from the persona's sandbox,
so its requests use the persona's allowed hosts and credentials like the agent's own; it remembers
what it has seen (the first check only records), and starts one run for everything new.

Each start is a run of one agent step, with a page of its own on the **Runs** pane (not in the conversation list). Its
agent ends with a sentence or two that you are notified with, or nothing when there is nothing to tell. A run goes on
after a restart. To start a playbook instead, put the schedule or watcher in its `meta.on` (below): a watcher then
starts one run for each new item.

An agent can pass a result on to another conversation: say so in the prompt ("if this affects the release, send it to the
conversation called Release work"). That starts a turn there, once it is free. Its agent is told the message came from the
tool, not from you; the turn runs under the same unattended rules, can reply or pass it on (up to 3 sends in one chain),
counts toward `maxTurnsPerDay`, and clears anything you had allowed there "for this conversation".

```yaml
schedules:
  - name: morning
    at: "09:00"                # or every: 1h, or once: "2026-11-03 17:00" for a reminder
    days: [mon, tue, wed, thu, fri]
    prompt: Look at my open merge requests and tickets, and summarise what needs me today.

watchers:
  - name: assigned-tickets
    every: 5m
    get: https://jira.example.com/rest/api/3/search?jql=assignee%3DcurrentUser()&fields=summary
    items: issues              # where the list is in the response ("" for the top level)
    id: key                    # what identifies an item
    prompt: "Assigned to you: {{item.key}} {{item.fields.summary}}. Say how you'd approach it."

  - name: reviews
    every: 5m
    get: https://gitlab.example.com/api/v4/merge_requests?scope=all&state=opened&reviewer_username=me
    prompt: "You were asked to review {{item.title}} ({{item.web_url}}). Say what you would raise."

  - name: mr-comments          # every MR in the tracker that is in progress or waiting (a goal follows its own)
    every: 2m
    forEach: { tracker: { kind: mr } }
    get: "{{gitlabApi tracker.url}}/notes?sort=desc&per_page=50"   # githubApi for GitHub PRs
    skip: { system: true }
    prompt: "New comment on {{tracker.title}} from {{item.author.username}}: {{item.body}}"

unattended:                    # what a triggered run may do; anything else that would ask is refused
                               # (always allowed: watch, and conversations(send); permissions.deny still wins)
  allow: [read, "bash(git *)"]
  credentials:
    gitlab/GITLAB_TOKEN: ["POST /api/v4/projects/*/merge_requests/*/notes"]   # ask rules allowed unattended
  maxTurnsPerDay: 30
```

`changed: fields.updated` makes an edited item count as new again; `run: [script, args]` instead of
`get` runs a command in the sandbox that prints one JSON object per line. Triggered runs never
reach new hosts, and text from watched items is treated as data, not instructions. The Triggers
screen in the Overview shows each one's last and next run and errors, with Test, Run now and a
switch to pause them. A schedule missed while Swan was closed runs once on start if it was missed
by less than two hours.

A complete persona, `config.yaml` and `secrets.yaml` using every setting:
[examples/reference/](examples/reference/).

### Playbooks

Agents can skip steps. A playbook is a small TypeScript program Swan runs for a persona: the order of
the work (sequence, conditions, loops) is code, and the parts that need judgement are agent steps
with a fixed input and a typed answer. Runs can last minutes or weeks, survive restarts and stopped
workspaces, and stop at their limits whatever the code says.

```ts
export const meta = {
  name: "ticket-shepherd",
  inputs: { ticket: "string" },
  state: { seen: "string = ''", asked: "string[] = []" },
  limits: { time: "60d", usdPerWeek: 5 },
};

for (;;) {
  const t = await run`jira issue view ${inputs.ticket} --raw`.json();  // every ${} is shell-quoted
  if (t.fields.status.statusCategory.key === "done") break;
  if (hash(t.fields.updated) !== state.seen) {
    const a = await agent({ prompt: "What would move this ticket forward?", sees: { t }, output: { kind: "close|fix|nothing", key: "string", text: "string" } });
    if (a.kind !== "nothing" && !state.asked.includes(a.key)) {
      const said = await ask(a.text, { options: ["Do it", "No"], timeout: "1d" });  // null when nobody answered in time
      if (said?.option === "Do it") await agent({ prompt: `Carry this out for ${inputs.ticket}`, sees: { proposal: a.text }, output: { done: "boolean", text: "string" } });
      if (said) state.asked.push(a.key);
    }
    state.seen = hash(t.fields.updated);
  }
  await checkpoint();
  await sleep("4h");
}
```

- **Where they live**: in a persona's Settings under **Automation › Playbooks** (saved in
  `~/.swan/personas/<id>/playbooks/`), or in a project repo, `.swan/playbooks/*.ts` in any of the
  persona's folders. A version only runs once it is saved or approved in Swan: a file changed
  outside Swan, or a new version from a repo, shows its diff and waits for **Approve**.
- **Starting one**: **Run…** in Settings or the Runs pane, "Run <name>…" in ⌘K (a form for its
  inputs), an agent's `run_playbook` tool (rules match its name: `run_playbook(deploy-*)`), or
  `meta.on`, which takes the schedule and watcher shapes above with `inputs` instead of a prompt.
- **Same guardrails as an agent**: commands and agent steps run in the persona's sandbox with its
  proxy, credentials and rules. `.approval("never")` pre-approves a command (deny rules still
  hold), `"always"` waits for you, `"when-present"` asks if you're at Swan and otherwise follows
  `meta.whenAway` (`deny` by default).
- **What you see**: the Runs card and pane, and a page per run: what it waits for you with, a box for comments, its steps
  (one row per check-in for long runs), its state, which you can edit, Pause, Resume and Stop. `ask()` puts a yellow shield on
  its row in the pane on the left, on the Dock icon and in a notification; a run a schedule or watcher started may
  ask for approvals while it acts on your answer.
- **Writing one**: ask the persona. Its `playbooks` tool has the reference and an example, and checks a draft; it lands in
  `.swan/playbooks` of a project for you to approve. Or **Add** one in Settings, which starts from a goal.
- **Testing**: `swan playbook test deploy-snapshot.ts` runs one against fakes for its commands and
  agent steps, with virtual time (`pnpm swan playbook test …` in this repository). Two examples
  with tests: [examples/playbooks/](examples/playbooks/).

The language, the runtime and the decisions behind them: [docs/design/playbooks.md](docs/design/playbooks.md).

### Goals

A goal goes from a ticket (or a sentence) to a merge request without you in the message box. It is a
playbook with `meta.goal`; write one that fits how you work, and start one with the + beside
**Goals** in the pane on the left (⇧⌘N). The list has what needs you first, then what is at work or waits on others with its
stage, what you put **On hold** (Pause on its page), and what is finished. Goals are removed 60 days after they ended;
their merge requests stay in the tracker.

```ts
export const meta = {
  name: "ticket-to-mr",
  inputs: { ticket: "string" },
  goal: { from: "ticket", stages: ["Plan", "...", "MR"], repo: "api" },
};

const t = await run`jira issue view ${inputs.ticket} --raw`.json();
await stage("Plan", { title: t.fields.summary });
const notes = [];
let plan, answer;
do {
  plan = await agent({ prompt: "Plan this ticket and set the stages the work needs.", sees: { t, plan, notes }, output: { text: "string" } });
  answer = await ask("Approve the plan", { detail: plan.text, options: ["Approve plan", "Send back"] });
  if (answer.comment) notes.push(answer.comment);
} while (answer.option !== "Approve plan");

// Its own checkout is new: set it up here (npm ci, cp ../../../.env .). flock: one e2e run at a time, whichever goal.
const check = { "Unit tests": () => run`./gradlew test`, "e2e": () => run`flock /tmp/e2e.lock ./gradlew e2eTest`.timeout("2h") };
let s;
while ((s = await nextStage())) {
  await agent({ prompt: `Do this stage of the plan, and commit it: ${s}`, sees: { t, plan, notes }, output: { summary: "string" }, check });
}

await stage("MR");
const mr = await agent({ prompt: "Push the branch and open a merge request for the ticket.", sees: { t, plan }, output: { url: "string" } });
await stage("MR", { link: mr.url });
const handled = [];
for (;;) {
  const m = await run`glab mr view ${mr.url} --output json`.json();
  if (m.state !== "opened") return m.state;
  const threads = await run`glab api ${`projects/:fullpath/merge_requests/${m.iid}/discussions?per_page=100`}`.json();
  const open = threads.map((d) => d.notes.at(-1)).filter((n) => !n.system && !n.resolved && n.author.username !== m.author.username);
  const news = [
    ...open.map((n) => `comment ${n.id} by ${n.author.name}`),
    ...(m.head_pipeline?.status === "failed" ? [`pipeline ${m.head_pipeline.id} failed`] : []),
    ...(m.has_conflicts ? [`conflicts with ${m.target_branch} at ${m.sha}`] : []),
  ].filter((n) => !handled.includes(n));
  const said = await comments();
  if (news.length || said.length) {
    await agent({ prompt: "Handle what is new on this merge request and what the user asks (glab shows the comments and job logs). Push what you change, and answer the comments.", sees: { mr, news, said }, output: { summary: "string" }, check });
    handled.push(...news);
  }
  await waiting("a review");
  await sleep("15m"); // a comment wakes it sooner
}
```

- **Checks** are your commands, run by Swan, not the agent's word. The first that fails goes back to the
  same agent with what it printed, then all of them run again. After `tries` (5) the goal is stuck and
  waits: what you say starts a new round, and **Go on without** leaves that check out for the rest of the goal.
  The agent can't change which checks run. A goal's commands may take 30 minutes, or what `.timeout("2h")` says.
- **Stages** belong to the goal. You name the ones your code runs, and `"..."` is where the agent's go; it
  can add, rename, reorder or drop those that haven't started, and so can you. Without `stages`, all are
  the agent's.
- **Comments** on a goal's page reach the agent at work before its next step, or the next agent that works;
  `comments()` returns what none has read. A goal's agent may also ask you something itself.
- **While you're away** a goal waits where a conversation's agent would be refused: what needs your approval waits for
  you, marked with a yellow shield, except what `unattended.allow` permits, which goes ahead. New websites and credentials that
  ask are still refused, because they hold a request open. "Allow for this goal" lasts until the goal ends.
- **Errors** don't end a goal. It waits, and **Try again** repeats only the call that failed. After a mistake in the
  playbook, save a corrected version first: the goal goes on with it if it takes the same path up to there. A model
  provider's trouble, or a command that couldn't connect, is tried again after 1, 5 and 15 minutes first. At a limit
  (`limits`: 30 days and 2,000 agent turns by default), **Go on** gives as much again. `limits.usd` counts models with a
  price; for Copilot use `limits.credits`.
- **Memory and context**: each agent step starts fresh, with the persona's memory as it is then, the step's
  prompt and what you pass in `sees`. Give steps the same name, `as: "builder"`, to go on in one
  context: the agent remembers its earlier stages, at the price of a longer history on every turn. Leave a
  reviewer unnamed, so it looks with fresh eyes. A context that fills up is summarised and the step goes on.
  What you say in a goal (comments, what you write with an answer) is consolidated into the persona's memory ten minutes
  after the last of it and when the goal ends, unless `memory.autoDream` is off. Nothing is done when you said nothing.
  Agents save what tools showed them, and their own conclusions, without asking ("the e2e tests need a seeded
  database"); the goal's page lists it. To be asked, put `memory_propose` and `memory_update` in the persona's Ask list.
- **Sub-agents**: an agent in a goal can hand parts of its work to sub-agents that work at the same time, and goes on with
  their reports. The goal's page shows what each is doing, with Stop. They share the goal's checkout, for research and for
  edits to separate files; for larger parts the agent gives one a branch and checkout of its own (`<goal's branch>--<task>`,
  with `repo` only) and merges it. They have the goal's rules and permissions, hear your comments, and count towards its
  limits. Four work at once, or what the persona's **Sub-agents** settings say (0: none). Models split work when it pays; to
  insist, say so in the step's prompt ("give each service to its own sub-agent"). To keep them out of a step, give it
  `tools` without `agent`. When your playbook knows the parts itself, `Promise.all` over `agent()` steps works too, in the
  shared checkout.
- **Models**: a step runs on the persona's model, or on its own: `agent({ model: "copilot/gpt-5", … })`, the provider's name in
  Swan and the model's id. Its sub-agents use the same one unless the agent picks another for them. Steps that share a context
  (`as`) should share a model too: a context can't go on in another one, so that agent starts fresh.
- **`repo`** (a folder, from the persona's working directory) gives each goal a git worktree and branch of
  its own, in `<repo>/.swan/goals`, so goals don't touch each other's files or yours. It starts from the
  remote's default branch (or `base`), is named after the ticket (or `branch`), and goes when the goal ends unless it
  has uncommitted changes (its page then shows where, and can remove it); the branch stays. Swan never merges.
- **Restarts**: questions keep waiting, an agent goes on where it was, and a check runs again. Any other
  command that was running waits for you to say Resume.
- **Changes**: the goal's page shows what its branch changed so far; a comment on a line goes to the agent.
- `suggest()` and `decisions()` are gone since 0.7.1: `ask()` asks. A playbook that still uses them waits and says what to
  write instead.

## Models

Models are set up in Swan settings → Model providers, or under `providers` in
`~/.swan/config.yaml`. Keys are used only by Swan itself; no agent can ever see or use them.

- **Anthropic**: Claude, with an API key.
- **OpenAI and compatible servers**: OpenAI with an API key, or any OpenAI-compatible server, such as
  a model running on your Mac.

The model and effort below the message box are for that conversation only, from its next turn. With another model it
goes on in a fresh context that starts with a summary of what came before. What new conversations and goals run on is in the
persona's settings, under **Model**; changing that leaves conversations that have started as they are.

Under **Memory**, /dream can have a cheaper model of its own. Checkpoints stay on the conversation's model, since a
weak summary harms all that follows.

Every request carries every earlier tool output, so Swan keeps them small: `read_file` stops at whole lines within
the output limit and says where to read on. A large output starts with its id, and once the agent has what it needs
from it, it marks it with `drop_outputs` and a line on what mattered. Swan removes marked outputs in batches (about
20k tokens, or when the context would roll over anyway), because changing earlier messages costs a cache break, or a
rebuilt session on Copilot. `history_read` gets a dropped output back.

### GitHub Copilot

Swan can use your Copilot subscription through GitHub's official
[Copilot SDK](https://github.com/github/copilot-sdk).

1. On your personal GitHub account, create a fine-grained personal access token with the
   **Copilot Requests** permission. Classic `ghp_` tokens don't work.
2. Add it in Swan settings → Model providers → GitHub Copilot.
3. Pick a Copilot model in the persona's settings → Model, or below the message box for one conversation. Which ones
   you see depends on your plan.

Good to know: the first time a Copilot provider is used, Swan downloads the Copilot SDK and its
runtime (~60 MB, from the npm registry or `mirrors.npm`, checked against the versions Swan was built
with) into `~/.swan/copilot-sdk`; nothing Copilot-related is installed otherwise. Usage counts
against your Copilot plan. After you stop the agent or restart Swan,
earlier turns are passed to Copilot as text, so it may lose some detail of past tool calls. Images
reach Copilot models, PDFs don't.

## Privacy and safety

- Your conversations, including file contents the agent reads, go to your model provider. Check
  that this is allowed for the data you give it.
- Credentials and keys stay on your Mac: in `~/.swan/secrets.yaml`, readable only by your user, or
  with your own sign-in tools. Agents, logs and the UI see stand-ins, names and fingerprints.
- An agent can send what it reads to any website you allow. Keep each persona's list short.
- Swan has no analytics or telemetry of its own.
- Swan is young (version 0.x) and has not had an independent security review. How it works and what
  it defends against: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Behind a company proxy

If your network reaches the internet only through a proxy or internal mirrors (an Artifactory, for
example), see [docs/DESKTOP.md](docs/DESKTOP.md#behind-a-proxy-or-internal-mirrors). Agents' traffic
goes through the proxy too. Agents reach internal hosts (private addresses) only when you list them
in the persona's Settings under Allowed hosts → On your company network.

## In a cloud workspace

Swan can run in a Linux cloud workspace (a Coder workspace, say) so its agents keep working after
you close your laptop. Install the server there, start it with `swan-server start`, and connect the Mac app to it over
SSH (see [docs/DESKTOP.md](docs/DESKTOP.md)). The same command in the workspace's startup script brings Swan and its
goals back after a stop; the app says when the server there needs an update. In the workspace's `~/.swan/config.yaml`:

```yaml
runtime:
  type: workspace        # run commands directly in the workspace instead of a Podman container each
  passEnv: [GOPATH]      # extra variables commands get from Swan's environment (never tokens or keys)
proxy: { url: http://proxy.internal:3128, remoteDns: true }   # your workspace's proxy, if it has one
awayAfterSeconds: 60     # no Swan window for this long: you're away
```

- **The workspace is the sandbox.** Commands run as the workspace's user, with persona folders at
  their real paths and each conversation's own files under `~/.swan/agents/<id>`. Read-only folders
  aren't enforced, and nothing stops a command from ignoring the proxy or reading Swan's files: the
  workspace's own network policy is the boundary, and Swan should hold no secrets there beyond the
  model sign-in it needs. Because commands could also edit Swan's files, a persona file changed
  outside Swan keeps its approved settings until you accept the change in Settings (with a diff),
  and playbooks run only in versions you saved or approved.
- **Commands get your login shell's environment.** Swan reads it once (`bash -l`) and again when
  one of your shell profiles changes, then runs each command with `bash -c`: variables and `PATH`
  from the profile are there, shell functions and aliases defined in it are not.
- **Swan's proxy still applies.** Commands get `HTTPS_PROXY` pointing at Swan's proxy, which
  forwards to the `proxy` above. Website approvals, per-site rules, connections and swan-tool work
  as on the Mac, and commands trust Swan's certificate through `SSL_CERT_FILE` and friends.
  If the workspace can't resolve public names itself, `remoteDns: true` lets the proxy resolve them;
  Swan then can't check those addresses, so the proxy decides where they go.
- **While you're away**, anything that would ask you follows each persona's `unattended` rules, as
  in a scheduled run, including asks that were waiting when you left. Allowed calls go ahead; the
  rest are refused and the agent works around them. When a window connects again, Swan asks you.
  [Goals](#goals) wait for you instead.
- **Coder may stop the workspace on its schedule** while an agent works: Coder counts only open
  sessions (SSH, terminals, IDEs) as activity, and nothing inside the workspace can extend it
  without your Coder token. Turn autostop off for that workspace from your Mac with
  `coder schedule stop <workspace> manual` (it applies from the next start), or ask your Coder admin
  to raise the template's activity bump.

## Your data

Everything is in `~/.swan`:

| Path | What |
|---|---|
| `config.yaml` | Model providers, credentials (`connections`), proxy and mirrors, ports. Restart Swan after editing, except `connections`, which apply at once |
| `secrets.yaml`, `secrets.env` | Keys and credential values (readable only by you) |
| `personas/<id>.yaml` | Personas (also editable in Settings) |
| `personas/<id>/playbooks/` | A persona's playbooks |
| `playbooks/` | Runs (`runs/<id>/`: their state, record and steps), approved versions by hash |
| `skills/` | Skills |
| `sessions/` | Conversations, and the hidden ones of runs (removed with their run 60 days after it ended) |
| `memory/` | Each persona's memory |
| `attachments/` | Files you attached |
| `audit/` | Every outbound request the agents made (hosts and decisions, never values), and every model request with its usage |
| `ca/` | Swan's own certificate authority, trusted only inside the sandbox |
| `copilot-runtime/` | Copilot's working files |
| `copilot-sdk/` | The Copilot SDK and runtime, downloaded on first use |
| `connections/` | Your sign-in tools' working folders |
| `api-token`, `server.json` | How the app talks to its server |

Swan's log is at `~/Library/Logs/Swan/server.log` (Help → Show Server Log). Data from before Swan
was renamed, in `~/.persona-harness`, is moved to `~/.swan` on first start.

## Updating and uninstalling

To update, quit Swan and run the install command again (end it with `bash -s -- 0.1.3` for a
specific version), or replace the app with a new DMG. Your data stays. Builds are unsigned, so
macOS may ask again for access to folders such as Documents.

To remove Swan completely:
1. Quit Swan and delete `/Applications/Swan.app`.
2. Delete `~/.swan`, `~/Library/Application Support/Swan` and `~/Library/Logs/Swan`.
3. Remove Swan's Podman resources: `podman rm -f ph-relay`, `podman network rm ph-internal`, and the
   `localhost/persona-harness-sandbox` images (`podman images`). Or remove the whole Podman machine
   with `podman machine rm`.
4. Revoke any tokens you created for it.

## Limits

- macOS on Apple silicon only for now. Intel Macs, Linux and Windows may come later.
- Not yet signed or notarized by Apple, and no automatic updates.

## Building from source and contributing

Node 22.12 or later and pnpm 10.

```bash
pnpm install
pnpm start      # build and open the app
pnpm package    # Swan.app and a DMG in apps/desktop/release
pnpm dev        # the server with auto-restart, and the UI with hot reload in the app window
pnpm typecheck && pnpm test   # no network, Podman or API keys needed
```

- How Swan works and its threat model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- The desktop app, test instances and releases: [docs/DESKTOP.md](docs/DESKTOP.md)
- Conventions and the security rules every change keeps: [AGENTS.md](AGENTS.md)
- To try Swan without an API key, `apps/server/scripts/fake-model.ts` is a scripted model; its
  header explains how to use it.

```
apps/server       The server: agent loop, model providers, MCP, sandbox, egress proxy, API
apps/desktop      The Mac app: Electron (main/) and the React UI (ui/)
packages/shared   Types shared by the server and the app
packages/aws-sigv4  AWS request signing
tools/aws-stub    A local AWS and Kubernetes stand-in for testing sign-in tools
sandbox/          The sandbox image
examples/         Example personas, skills and a complete reference configuration
```

## License

Swan is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Anefu; see [NOTICE](NOTICE).
Contributions are accepted under the same license.
