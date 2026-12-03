// A schedule or watcher with a prompt instead of a playbook: a playbook of one step, so it is a run like any other,
// with its page, its limits, and going on after a restart.
import { hashSource, parsePlaybook, type Playbook } from "./source.js";

const SOURCE = `export const meta = { name: "prompt", inputs: { prompt: "string" }, limits: { time: "1d", turns: 200 } };
const answer = await agent({
  as: "agent",
  prompt: inputs.prompt + "\\n\\nThe summary in your answer is what the user is notified with: one or two sentences. Leave it empty when there is nothing they should know.",
  tools: ["*"],
  limits: { turns: 200 },
  output: { summary: "string" },
});
return answer.summary;
`;

let parsed: Promise<Playbook> | undefined;
export const PROMPT_HASH = hashSource(SOURCE);
export const promptPlaybook = () => (parsed ??= parsePlaybook(SOURCE));
export const promptSource = SOURCE;
