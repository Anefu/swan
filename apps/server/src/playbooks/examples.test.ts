import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../settings.js";
import { testPlaybookFile } from "./testing.js";

// The design doc's two examples, against fakes: no cluster, no Jira, no model.
describe("example playbooks", () => {
  for (const name of ["deploy-snapshot", "ticket-shepherd"]) {
    it(`${name} passes its tests`, async () => {
      const out = await testPlaybookFile(path.join(REPO_ROOT, "examples", "playbooks", `${name}.ts`));
      for (const o of out) expect(o.failures, `${o.name}: ${o.status} ${o.detail}\ncalls: ${o.calls.join("\n")}`).toEqual([]);
      expect(out.length).toBeGreaterThan(1);
    });
  }
});
