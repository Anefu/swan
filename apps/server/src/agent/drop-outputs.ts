// Tool outputs the model no longer needs. Every later request carries every earlier output, so a large one
// it has read keeps costing. The model marks them with drop_outputs; Swan removes them in batches, because
// changing earlier messages breaks the prompt cache (Claude) or forces a rebuild of the live session
// (Copilot): one break for many outputs is worth it, one per output is not.
//
// The marks are the drop_outputs calls in the messages themselves, so they need no state of their own and
// survive a restart with the context.
import type { ContentBlockParam, MessageParam } from "./providers.js";
import { z } from "zod";
import { zodTool, type ToolDef } from "./tools.js";

export const DROP_OUTPUTS = "drop_outputs";
/** Outputs at least this long carry their id, so the model can name them. */
export const DROPPABLE_CHARS = 2_000;
/** Marked outputs this large together are removed at once (about 20k tokens). */
export const DROP_BATCH_CHARS = 80_000;
const DROPPED = "[Output dropped";

export const DropInput = z.object({
  ids: z.array(z.string().min(1)).min(1).max(50).describe("The ids of the outputs, from their [output id: …] line"),
  keep: z.string().min(1).max(2000).describe("What still matters from them, in a line or two: it stays in their place"),
});

export const outputHeader = (id: string) => `[output id: ${id}]\n`;

export function dropTool(): ToolDef {
  return zodTool({
    name: DROP_OUTPUTS,
    description:
      "Mark large tool outputs you no longer need, once you have taken what matters from them. They are removed from your context later, in batches, each replaced by your line; history_read with the id gets one back. Call it alongside your other tool calls.",
    schema: DropInput,
    preview: (i) => `${i.ids.length} output${i.ids.length === 1 ? "" : "s"}`,
    async run(i) {
      return { text: `Marked ${i.ids.length} output${i.ids.length === 1 ? "" : "s"}. ${i.ids.length === 1 ? "It is" : "They are"} removed from your context at the next good moment.` };
    },
  });
}

const blocks = (m: MessageParam): ContentBlockParam[] => (typeof m.content === "string" ? [] : ((m.content ?? []) as ContentBlockParam[]));
const resultText = (b: Extract<ContentBlockParam, { type: "tool_result" }>) =>
  typeof b.content === "string" ? b.content : (b.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
const resultSize = (b: Extract<ContentBlockParam, { type: "tool_result" }>) =>
  typeof b.content === "string" ? b.content.length : (b.content ?? []).reduce((n, c) => n + (c.type === "text" ? c.text.length : c.type === "image" ? 4_000 : 0), 0);

/** The outputs marked and not yet removed: tool_use id → the line that replaces it. */
export function pendingDrops(messages: MessageParam[]): Map<string, { keep: string; size: number }> {
  const marks = new Map<string, string>();
  for (const m of messages)
    if (m.role === "assistant")
      for (const b of blocks(m))
        if (b.type === "tool_use" && b.name === DROP_OUTPUTS) {
          const p = DropInput.safeParse(b.input);
          if (p.success) for (const id of p.data.ids) marks.set(id, p.data.keep);
        }
  const out = new Map<string, { keep: string; size: number }>();
  if (!marks.size) return out;
  for (const m of messages)
    if (m.role === "user")
      for (const b of blocks(m))
        if (b.type === "tool_result" && marks.has(b.tool_use_id) && !resultText(b).startsWith(DROPPED)) out.set(b.tool_use_id, { keep: marks.get(b.tool_use_id)!, size: resultSize(b) });
  return out;
}

/**
 * Remove the marked outputs when they come to a batch, or when the context is too full anyway. Changes the
 * messages in place (the array the next request sends) and returns the characters removed.
 */
export function applyDrops(messages: MessageParam[], o: { full?: boolean } = {}): number {
  const pending = pendingDrops(messages);
  const total = [...pending.values()].reduce((n, p) => n + p.size, 0);
  if (!pending.size || (total < DROP_BATCH_CHARS && !o.full)) return 0;
  let saved = 0;
  for (const m of messages)
    if (m.role === "user")
      for (const b of blocks(m)) {
        if (b.type !== "tool_result") continue;
        const p = pending.get(b.tool_use_id);
        if (!p) continue;
        const note = `${DROPPED} by the agent (${p.size} characters). What mattered: ${p.keep}\nhistory_read ${b.tool_use_id} gets it back.]`;
        saved += Math.max(0, p.size - note.length);
        b.content = note;
      }
  return saved;
}
