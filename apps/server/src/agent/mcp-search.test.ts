import { describe, expect, it } from "vitest";
import { mcpServerLines, searchMcp } from "./mcp-search.js";
import { mcpTool } from "./tools.js";

const t = (server: string, tool: string, description: string) =>
  mcpTool({ server, tool, qualifiedName: `mcp__${server}__${tool}`, description, inputSchema: { type: "object" }, call: async () => ({ text: "" }) });
const tools = [
  t("gitlab", "get_merge_request", "Get a merge request"),
  t("gitlab", "list_merge_request_notes", "Comments on a merge request"),
  t("gitlab", "get_pipeline", "A pipeline and its jobs"),
  t("jira", "get_issue", "Get a Jira issue"),
];

describe("mcp_search", () => {
  it("finds tools by what they do, names first", () => {
    expect(searchMcp(tools, "merge request comments").map((x) => x.name)).toEqual(["mcp__gitlab__list_merge_request_notes", "mcp__gitlab__get_merge_request"]);
    expect(searchMcp(tools, "issue", "jira").map((x) => x.name)).toEqual(["mcp__jira__get_issue"]);
    expect(searchMcp(tools, "mcp__gitlab__get_pipeline").map((x) => x.name)).toEqual(["mcp__gitlab__get_pipeline"]);
    expect(searchMcp(tools, "weather")).toEqual([]);
  });

  it("describes each server in one line", () => {
    expect(mcpServerLines(tools)).toEqual(["- gitlab (3 tools): get_merge_request, list_merge_request_notes, get_pipeline", "- jira (1 tool): get_issue"]);
  });
});
