// Shepherd a ticket until it closes: check it every 4 hours and suggest what would move it forward
// (docs/design/playbooks.md). Test it without Jira or a model: swan playbook test ticket-shepherd.ts
export const meta = {
  name: "ticket-shepherd",
  inputs: { ticket: "string" },
  state: { seen: "string = ''", suggested: "string[] = []" },
  limits: { time: "60d", usdPerWeek: 5 },
};

for (;;) {
  const t = await run`jira issue view ${inputs.ticket} --raw`.json();
  if (t.fields.status.statusCategory.key === "done") break;
  const related = await run`./scripts/ticket-context.sh ${inputs.ticket}`.json(); // MRs, pipelines, alerts
  const fp = hash({ updated: t.fields.updated, related });
  if (fp !== state.seen) {
    const a = await agent({
      prompt: "Review this ticket and everything linked to it. Is it done, blocked, or what would move it forward?",
      sees: { t, related, decisions: await decisions(), previous: state.suggested.slice(-5) },
      output: { kind: "close|fix|nudge|nothing", key: "string", text: "string" },
    });
    if (a.kind !== "nothing" && !state.suggested.includes(a.key)) {
      await suggest({ title: a.text, kind: a.kind, key: a.key, actions: ["accept", "dismiss"] });
      state.suggested.push(a.key);
    }
    state.seen = fp;
  }
  await checkpoint();
  await sleep("4h");
}
await notify(`${inputs.ticket} is closed; stopping.`);
