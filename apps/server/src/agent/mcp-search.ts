// MCP tools on demand: instead of every MCP tool's schema going with every request, the model sees one
// line per server and two fixed tools. mcp_search returns the schemas it asks for, as text; mcp_call runs
// one of them. The tool list never changes during a context, so Copilot's live session and Claude's
// prompt cache survive a newly needed tool. Permissions apply to the real tool name (session.runOne).
import { z } from "zod";
import { zodTool, type ToolDef } from "./tools.js";

export const MCP_SEARCH = "mcp_search";
export const MCP_CALL = "mcp_call";

const MAX_RESULTS = 8;

/** Words of a name or description, lowercased: "get_merge_request" → get, merge, request. */
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);

/** The tools that best match the query: name hits count most, then description hits. */
export function searchMcp(tools: ToolDef[], query: string, server?: string): ToolDef[] {
  const pool = server ? tools.filter((t) => t.server === server) : tools;
  const exact = pool.find((t) => t.name === query.trim());
  if (exact) return [exact];
  const q = words(query);
  if (!q.length) return pool.slice(0, MAX_RESULTS);
  const scored = pool.map((t) => {
    const name = new Set(words(t.name));
    const desc = words(t.description);
    let score = 0;
    for (const w of q) {
      if (name.has(w)) score += 3;
      else if ([...name].some((n) => n.startsWith(w) || w.startsWith(n))) score += 2;
      if (desc.includes(w)) score += 1;
    }
    return { t, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS)
    .map((s) => s.t);
}

/** What mcp_search returns for one tool: enough to call it. */
export function describeMcp(t: ToolDef): string {
  return [`## ${t.name}`, t.description.replace(/^\[MCP [^\]]*\]\s*/, ""), `Input schema: ${JSON.stringify(t.inputSchema)}`].join("\n");
}

/** One line per server for the system prompt. */
export function mcpServerLines(tools: ToolDef[]): string[] {
  const by = new Map<string, ToolDef[]>();
  for (const t of tools) by.set(t.server ?? "?", [...(by.get(t.server ?? "?") ?? []), t]);
  return [...by].map(([server, ts]) => {
    const names = ts.map((t) => (t.name.startsWith("mcp__") && t.name.indexOf("__", 5) > 0 ? t.name.slice(t.name.indexOf("__", 5) + 2) : t.name));
    const shown = names.slice(0, 12).join(", ");
    return `- ${server} (${ts.length} tool${ts.length === 1 ? "" : "s"}): ${shown}${names.length > 12 ? ", …" : ""}`;
  });
}

export function mcpSearchTool(all: () => ToolDef[]): ToolDef {
  return zodTool({
    name: MCP_SEARCH,
    description:
      "Find tools of the MCP servers listed in the system prompt and get their input schemas. Search by what you want to do (\"merge request comments\") or by a tool's full name. Then call the tool with mcp_call.",
    schema: z.object({
      query: z.string().min(1).describe("What the tool should do, or its exact name"),
      server: z.string().optional().describe("Only this server's tools"),
    }),
    preview: (i) => (i.server ? `${i.server}: ${i.query}` : i.query),
    async run(i) {
      const tools = all();
      if (i.server && !tools.some((t) => t.server === i.server))
        return { text: `No MCP server "${i.server}". Servers: ${[...new Set(tools.map((t) => t.server))].join(", ") || "none"}.`, isError: true };
      const found = searchMcp(tools, i.query, i.server);
      if (!found.length) return { text: `No MCP tool matches "${i.query}". Try other words, or name a server to list its tools.` };
      return { text: found.map(describeMcp).join("\n\n") };
    },
  });
}

export const McpCallInput = z.object({
  tool: z.string().min(1).describe("The tool's full name, as mcp_search gave it (mcp__server__tool)"),
  arguments: z.record(z.string(), z.unknown()).default({}).describe("Its input, matching the schema mcp_search gave"),
});

/** Runs nothing itself: the session hands the call to the named tool, under that tool's permission rules. */
export function mcpCallTool(): ToolDef {
  return zodTool({
    name: MCP_CALL,
    description: "Call an MCP tool found with mcp_search, by its full name, with arguments matching its input schema.",
    schema: McpCallInput,
    preview: (i) => i.tool,
    async run() {
      return { text: "mcp_call is handled by the session", isError: true };
    },
  });
}
