# Design: goals

Status: built, 2 Dec 2026; "What goals replace" on 3 Dec. Where it differs from the text
below, see "Decisions while building".
Screens: the "Goals" page of https://claude.ai/artifact/2MTnT3WzcfDybtAfbncp6A.

Swan's home becomes a list of goals, usually tickets, each on its way to a merge request. You start a
goal, answer what it asks, and get an MR. Conversations stay for side questions.

A goal is a playbook run (docs/design/playbooks.md), shown differently. **The playbook is yours**: it
decides the prompts and the checks (unit tests, the repo's e2e tests, lint). Swan ships no ticket-to-MR
playbook; it shows any playbook that declares itself one. The stages belong to the goal, and its agent
can change them.

## Where goals are

In the pane on the left, above the persona's conversations (since 3 Dec 2026; before that they had a home screen, see
"No home screen" below).

- **Start**: + beside Goals, or ⇧⌘N, opens one line: a ticket, or what you want done. Its page opens once it has started.
  With several goal playbooks, the button names the one you used last, with an arrow to pick another. Watchers and
  schedules start goals too.
- **The list**: what needs you, the longest wait first; what failed this week; what is at work or waits on others, with the
  stage it is in; **On hold**, which you paused; and Finished, folded. Hovering a row says what it is doing.
- **Another persona's goals** are in its own pane. The number at the top right and the Dock icon count what waits for you
  in all of them, and a click goes there. ⌘K finds any goal.

## A goal's page

The run page, with what matters first: the stages, what it needs from you, the checks, then what happened so
far, newest first. Steps, state and commands are still there under "Watch the agent".

- **A plan**: what changes, what it assumes, what must pass, and the stages it set. Approve it, or send
  it back with a comment.
- **Work**: each check with its result and tries; a failing one shows its last output.
- **The MR**: its pipeline and approval, and a way to GitLab. Swan never merges.
- **Comment**: the agent that is working reads it before its next step. If none is, the run wakes and
  the playbook gets it from `comments()`.

## Stages

Stages are data on the goal, not fixed by Swan.

- Every agent step in a goal has a `stages` tool: add, rename, reorder or drop stages that haven't started.
  Finished stages and the current one stay as they are. A small fix may have two stages, a migration eight.
- The playbook may name stages its own code runs, and where the agent's go:
  `stages: ["Plan", "...", "Review", "MR"]`. The agent can't drop the named ones, because the code will run
  them anyway. Leave `stages` out and the whole list is the agent's.
- The playbook walks the agent's stages with `nextStage()`, so a stage the agent adds is really worked on,
  with the playbook's checks.
- You can edit the list on the goal's page, under the same rules.
- Changes are listed under "So far". They don't need a new approval. The goal's limits (time, turns, spend)
  hold however many stages there are.

## What a playbook needs to say

```ts
export const meta = {
  name: "ticket-to-mr",
  inputs: { ticket: "string" },
  goal: { from: "ticket", stages: ["Plan", "...", "Review", "MR"] },
};

const t = await run`jira issue view ${inputs.ticket} --raw`.json();
await stage("Plan", { title: t.fields.summary });

let plan, answer;
const notes = [];
do {
  plan = await agent({ prompt: "Plan this ticket and set the stages the work needs.", sees: { t, plan, notes }, output: { text: "string" } });
  answer = await ask("Approve the plan", { detail: plan.text, options: ["Approve plan", "Send back"] });
  if (answer.comment) notes.push(answer.comment);
} while (answer.option !== "Approve plan");

let s;
while ((s = await nextStage())) {
  await agent({
    prompt: `Do this stage of the plan: ${s}`,
    sees: { t, plan, notes },
    output: { summary: "string" },
    check: {
      "Unit tests": () => run`./gradlew test`,
      "Payouts e2e": () => run`./gradlew :payouts:e2eTest`,
      "Lint": () => run`./gradlew lint`,
    },
    tries: 5,
  });
}
await stage("Review"); // …then stage("MR")
```

| New | Does |
|---|---|
| `meta.goal` | Lists the playbook's runs on the home screen. `from` is the input the typed text fills; `stages` is the starting list (optional). |
| `stage(name, { title?, link? })` | Moves to a stage the code runs; also sets the goal's title and the MR's link. |
| `nextStage()` | Moves to the agent's next stage and returns its name, or null when none are left. |
| `ask(question, { detail?, options?, timeout? })` | Waits for an answer and returns `{ option?, comment? }`. With a timeout, the question is withdrawn and it returns null. `approve()` stays for a plain yes or no. |
| `comments()` | Your comments since the last call. A new one ends the `sleep()` the run is in. |
| `agent({ check, tries })` | When the agent says it is done, Swan runs the checks in order and stops at the first failure. The output goes back to **the same agent, with its context**, and all checks run again. After `tries` (5) the run is stuck and waits for you, or throws `CheckError` with `stuck: "throw"`. |
| `waiting(what)` | Puts the run under "Waiting on others" until its next agent step or stage. |

In a goal, an agent may also ask you a question itself (`ask_user`, refused in playbook steps today).

A goal that runs out of tries doesn't fail: it shows as "Stuck" and waits for you. Your comment goes to the
same agent, with a fresh set of tries.

**The checks are the playbook's, not the agent's.** The agent can change its stages, but not which commands
run. It can still edit test files in the repo, since most tickets need new tests. A playbook that wants to
protect some adds a check for it: `` run`git diff --exit-code origin/main -- e2e/` ``.

## What goals replace

**Suggestions** (the Overview card and its count, `suggest()` and `decisions()`). `ask()` covers them, and the
question is in the goal's row instead of a second inbox. A playbook that shouldn't stop for an answer,
such as `ticket-shepherd`, uses a timeout: `ask("Close PROJ-1432?", { options: ["Close", "Leave it"], timeout: "4h" })`,
then looks at the ticket again. What was built for suggestions moves to `ask()`: the comment, waking the run,
the Dock count, and letting a watcher's run ask for approvals once you have answered.

**The tracker** (the Overview card, its pane, the `track` and `tracker_list` tools). A goal already holds its
ticket, its MR and its status. Two things use the tracker today and need an answer first:

- Watchers can repeat over tracked items (`forEach: { tracker: { kind: mr } }`, for new MR comments). This
  becomes `forEach: { goals: mr }`. A goal's own playbook can also watch its MR itself.
- The tracker can follow things no goal made, such as a colleague's MR. That becomes a goal of its own, with a
  playbook that only watches.

Order matters: goals ship first, then both are removed in a later release. That release updates
`ticket-shepherd`. Live runs that still call `suggest()` pause and say what to change, watchers that still use
the tracker show an error with the new form, and the tracker's files stay on disk.

The Overview keeps the cards about the conversation, and Runs for schedules and watchers that aren't goals.

## Waiting time

Swan records when a run starts waiting for you and when you answer. The home screen shows the week's total;
clicking it opens a small panel over the list that splits it by what was asked. A command you keep approving
offers "Always allow…", which opens the usual rule dialog. Time while a goal waits on others isn't counted.

## One checkout per goal

Two goals in one repo would overwrite each other, so each needs its own git worktree and branch, removed
once the MR is merged or the goal is stopped. Swan has nothing for this yet. Until it does, goals in the same
repo run one at a time (`meta.concurrency`).

## Build order

1. `check` and `tries` on `agent()`, continuing in the same context, also after a restart.
2. `meta.goal`, stages and the `stages` tool, `ask()`, `comments()`, `waiting()`.
3. The home screen and the goal page.
4. A checkout per goal.
5. Waiting time.
6. Remove suggestions and the tracker.

## Decided (2 Dec 2026)

1. **Opening screen**: Goals, once a goal playbook exists.
2. **Every persona in one list**, with the persona's name shown only when there are several.
3. **The checkout** is Swan's, from `meta.goal.repo`.

## Decisions while building

1. **Stuck waits by default.** A playbook can't be asked whether it will catch an error, so `agent()` takes
   `stuck: "wait"` (the default) or `"throw"` for `CheckError`.
2. **`waiting(what)`** has one argument. It holds through polling, until the next agent step or stage.
3. **Comments without `comments()`** go to the run's next agent step, so a simple playbook needs no code for them.
4. **After a restart** a goal's agent goes on in its saved context, told to look at what is there first, and a
   check that was running runs again. Any other command asks first, as in other runs. An `ask()` answered
   since the last checkpoint isn't asked again.
5. **Checkouts** are in `<repo>/.swan/goals/<branch>`, kept out of `git status` by `.git/info/exclude`. In the
   Podman sandbox their paths are the sandbox's, so use the branch, not the folder, from the Mac.
6. **Other playbooks' questions** are in "Waiting for you" too: one place for everything that needs an answer.
7. **The last group** says "finished this week": Swan doesn't know that a goal's MR was merged. Failed goals have a
   group of their own for a week, until they are started again.
8. **The waiting panel** has no "Always allow…": the approval card already offers it, with the persona's rules.
9. **Limits** for goals default to 30 days and 2,000 agent turns.
10. **Found on the way, for every playbook**: stopping a paused run froze the server; stopping one during a step
    could abort the engine all runs share; quitting Swan made running commands look failed.

## Memory and context (2 Dec 2026, after 0.7.0)

1. **Memory is the persona's**, so a goal consolidates what was said in it itself. Handing it to a conversation first
   would fill that conversation with a ticket's details, and there is no single main conversation.
2. **What counts as your words**: a comment, what you write with an answer, and your answer to an agent's own
   question. Picking an `ask()` option isn't (approving a plan says nothing lasting). The question and the plan
   are kept beside them as the agent's, so a memory can only cite what you wrote as yours.
3. **When**: ten minutes after the last thing you said, and when the goal ends; also after a restart, for runs of the
   last week. Only your words and what they answer are read, not the goal's steps.
4. **Fresh steps get the memory brief as it is then**, and today's date. A kept context keeps its prompt, so its
   cache and reasoning stay valid.
5. **A full context** (`rolloverAt`, or the provider refusing it) is summarised as in a conversation, and the step goes on
   with its task in full, the summary, its most recent events and comments it hadn't read. Before, the step failed.
6. **Named agents** (`as`) are opt-in. Whether one context across stages costs less than rereading the code
   each time hasn't been measured.

## Goals you leave alone (3 Dec 2026)

From the review in review-2026-12.md, batch 1.

1. **Approvals wait**, the agent's too, not only the playbook's. An agent that works around a refusal may do the job
   badly; one that waits loses a night at most. `unattended.allow` still lets calls through, deny rules hold, and new
   websites and credentials that ask are refused while nobody is there, because they hold a request open.
2. **An uncaught error pauses.** Trying again opens the call it came from in the record and replays the rest, its answers in
   the order they first came, so parallel branches take the same path. Calls that followed from the failure are dropped;
   calls in other branches that were still open are made again. A command that finished after the failure isn't run a second
   time unasked: its result can be used. After a `checkpoint()` the body starts from the top with its state, as after a
   restart, and says so. A restart never goes on by itself with a goal that was waiting or paused.
3. **A corrected playbook** is tried at Try again: if it makes the same calls up to the one that failed, which may differ, the goal goes on with it;
   otherwise with its own version. Its limits count when they are higher.
4. **At a limit** the goal waits too; Go on gives what the playbook gives from the start. `LimitError` is for other runs.
   An agent step in a goal has 200 turns by default (60 elsewhere).
5. **Permissions "for this goal"** are kept with the goal, through its sandbox stopping and restarts.
6. **Polling** with `.until()` keeps one round in the record. A loop of your own keeps everything, up to 20,000 calls;
   `checkpoint()` empties it.

## Cheaper steps (3 Dec 2026)

Batch 2 of the review.

1. **Copilot's own session** stays open after an agent answers (the last three of a run, until its sandbox stops), so a
   failed check goes on in it. Something said while tools ran is sent as the SDK's "immediate" message before their
   results. Both are tested against a scripted SDK only, not against Copilot. A named agent whose next answer has another
   shape still starts a new session, because the shape is part of its tools.
2. **A step has no tools that would only refuse** (sub-agents, until "Sub-agents in goals" below; conversations, the plan) and none about the user's
   conversation (track, schedule, watch, show_diff, run_playbook) unless `tools` names them, and a prompt to match.
3. **Full contexts** are handled in the sub-agent's own loop, so a conversation's sub-agents get it too.
4. **The memory brief** of a step starts, after pinned ones, with memories that share uncommon words with its prompt
   and the goal's title. Only matters once there are more than fit.

## Less to learn (3 Dec 2026)

Batch 4 of the review.

1. **One page for every run.** A goal adds its stages, checks, changes and history to it; another run starts with its steps open.
2. **The Goals screen stays** while there is a goal playbook, approved or not, or a goal at work. One that changed
   outside Swan has a line with Review.
3. **Changes** are `git diff` from where the branch left the base, with new files, read through a copy of the index so an
   agent at work isn't disturbed. Comments on lines go to the goal. Shortcuts for the conversation do nothing while a
   goal is on screen.
4. **Every trigger starts a playbook.** A schedule or watcher with a prompt is a run of a built-in one of one step, with an
   agent that has a conversation's tools except sub-agents. "Turn" runs are gone; old ones still open.
5. **The tracker and suggestions are gone** (the tracker came back, see below). No `forEach: { goals: mr }`: a goal follows its own MR. A persona whose watcher
   still has `forEach` loads, and that watcher says what to do. A live run that calls `suggest()` or `decisions()` waits
   and goes on, from its state, with a corrected version.

## No home screen (3 Dec 2026)

1. **Goals and conversations share the pane on the left.** The home screen made them two places, with no way to see both.
   The persona picker stays, also on a goal. How long runs had waited for you is gone (the number told nobody what to do), and a playbook that needs Review is a row under Goals.
2. **On hold** is for goals you paused. One that stopped on an error needs you. While on hold, a playbook asks nothing new;
   an agent in the middle of a step finishes it.
3. **The tracker is back**, for finding old work: runs are removed after 60 days, the tracker keeps everything. It has a
   search, and a goal's merge request is put in it. A watcher with `forEach: { tracker }` leaves those out, as the goal
   follows its own. `suggest()` and `decisions()` stay gone.

## Sub-agents in goals (3 Dec 2026)

For work that splits: one ticket that touches three services needn't be done one after the other.

1. **The agent decides, not the playbook.** It knows the parts only once it has planned. An agent step in a goal has the
   `agent` tool; several calls in one response run side by side, and it waits for them. There is no background and no
   `ask_parent`: a step has no conversation for a late report to arrive in.
2. **Files.** Sharing the checkout is enough for research and for edits to separate files, and costs no set-up. Builds, tests
   and commits get in each other's way there, so `own_checkout` gives a sub-agent a worktree beside the goal's, on
   `<goal's branch>--<task>` from its last commit. Swan removes the worktree when nothing is uncommitted. The agent merges the
   branch, as it knows what both sides meant. The checks run on the result, as always.
3. **Nothing new to allow.** Same sandbox, rules, "Allow for this goal" and unattended rules. Turns and spend count towards
   the goal, and a sub-agent has up to the persona's `subagents.maxTurns`. `maxBackground` is how many work at once; more wait.
4. **Trouble.** A sub-agent waits 1, 5 and 15 minutes for a provider that fails, so its work isn't thrown away. When the step
   is cut off (a restart, a limit), the agent is told which reports it never read, and which parts to start again: the same
   description goes on in the checkout it had.
5. Sub-agents can't start sub-agents, and other playbooks' steps have none.
