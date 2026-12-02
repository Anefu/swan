// Shepherd a ticket until it closes: check it every 4 hours, suggest what would move it
// forward, and carry out what you accept
// (docs/design/playbooks.md). Test it without Jira or a model: swan playbook test ticket-shepherd.ts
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
      await suggest({ title: a.text, kind: a.kind, key: a.key, actions: ["accept", "dismiss"] });
      state.suggested.push(a.key);
    }
    state.seen = fp;
  }
  await checkpoint();
  await sleep("4h");
}
await notify(`${inputs.ticket} is closed; stopping.`);
