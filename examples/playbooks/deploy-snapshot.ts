// Deploy the latest green snapshot of app to cluster X and watch it (docs/design/playbooks.md).
// Test it without a cluster or a model: swan playbook test deploy-snapshot.ts
export const meta = {
  name: "deploy-snapshot",
  description: "Deploy the latest green snapshot of app to cluster X and watch it.",
  inputs: { project: "string = group/app", ref: "string = master" },
  concurrency: { key: "deploy-Y", ifRunning: "queue" },
  limits: { time: "2h" },
};

const ci = await run`glab ci status --branch ${inputs.ref} -R ${inputs.project} --output json`
  .json()
  .until((s) => ["success", "failed", "canceled"].includes(s.status), { every: "30s", timeout: "30m" });
if (ci.status !== "success") return end(`CI is ${ci.status}; nothing deployed`);

const version = await run`./scripts/snapshot-version.sh ${ci.sha}`.text(/^\d+\.\d+\.\d+-SNAPSHOT$/);

await run`helm upgrade Y ./chart --kube-context X --set image.tag=${version} --wait`
  .approval("when-present", { timeout: "1h" });

const watch = await agent({
  prompt: `Watch deployment Y on cluster X for 20 minutes after rolling out ${version}. Look for crash loops, readiness failures and error spikes.`,
  sees: { version },
  output: { healthy: "boolean", summary: "string" },
  limits: { turns: 40, time: "25m" },
});
if (!watch.healthy) await run`helm rollback Y --kube-context X`.approval("never");
await notify(`Deployed ${version}: ${watch.summary}`);
