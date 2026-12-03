// Shepherd a ticket until it closes: check it every 4 hours, ask about what would move it forward, and carry out
// what you agree to (docs/design/playbooks.md). Test it without Jira or a model: swan playbook test ticket-shepherd.ts
export const meta = {
  name: "ticket-shepherd",
  inputs: { ticket: "string" },
  state: { seen: "string = ''", asked: "string[] = []", answers: "string[] = []" },
  limits: { time: "60d", usdPerWeek: 5 },
};

for (;;) {
  const t = await run`jira issue view ${inputs.ticket} --raw`.json();
  if (t.fields.status.statusCategory.key === "done") break;
  const related = await run`./scripts/ticket-context.sh ${inputs.ticket}`.json(); // MRs, pipelines, alerts
  const fp = hash({ updated: t.fields.updated, related });
  if (fp !== state.seen) {
    const a = await agent({
      prompt: "Review this ticket and everything linked to it. Is it done, blocked, or what would move it forward? Respect the user's earlier answers, and don't ask again about something they said no to.",
      sees: { t, related, answers: state.answers },
      output: { kind: "close|fix|nudge|nothing", key: "string", text: "string" },
    });
    if (a.kind !== "nothing" && !state.asked.includes(a.key)) {
      // Withdrawn after a while: by then the ticket may look different.
      const said = await ask(a.text, { options: ["Do it", "No"], timeout: "1d" });
      if (said) {
        let outcome = "";
        if (said.option === "Do it") {
          const r = await agent({
            prompt: `The user agreed to the proposal below for ${inputs.ticket}. Check that it still applies, then carry it out and nothing more. Say what you did, or why you couldn't.`,
            sees: { ticket: inputs.ticket, proposal: a.text, kind: a.kind, comment: said.comment },
            output: { done: "boolean", text: "string" },
          });
          outcome = `: ${r.done ? "done" : "not done"}, ${r.text}`;
          await notify(`${r.done ? "Done" : "Not done"}: ${r.text}`);
        }
        state.asked = [...state.asked, a.key];
        state.answers = [...state.answers, `${said.option ?? "Answered"} to "${a.text}"${said.comment ? ` (the user: ${said.comment})` : ""}${outcome}`].slice(-10);
      }
    }
    state.seen = fp;
  }
  await checkpoint();
  await sleep("4h");
}
await notify(`${inputs.ticket} is closed; stopping.`);
