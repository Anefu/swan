/// <reference path="./playbook.d.ts" />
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
