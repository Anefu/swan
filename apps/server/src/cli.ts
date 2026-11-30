// `swan playbook test <playbook.ts> [<tests>]`: run a playbook against fakes and report each case.
// The server's entry hands over here when its first argument is "playbook".

import { testPlaybookFile } from "./playbooks/testing.js";

const USAGE = `Usage: swan playbook test <playbook.ts> [<tests.json|tests.ts>]

Runs the playbook with fakes for its commands, agent steps and approvals, so its control flow is
tested without a cluster or a model. The tests default to <name>.test.json (or .test.ts) next to it.`;

export async function cli(args: string[]): Promise<number> {
  const [cmd, file, tests] = args;
  if (cmd !== "test" || !file) {
    console.error(USAGE);
    return 2;
  }
  let out;
  try {
    out = await testPlaybookFile(file, tests);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  let failed = 0;
  for (const o of out) {
    const ok = !o.failures.length;
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${o.name} (${o.status}${o.detail ? `: ${o.detail}` : ""})`);
    for (const f of o.failures) console.log(`    ${f}`);
    if (!ok) console.log(`    calls: ${o.calls.map((c) => `\n      ${c}`).join("")}`);
  }
  console.log(`\n${out.length - failed} of ${out.length} passed`);
  return failed ? 1 : 0;
}
