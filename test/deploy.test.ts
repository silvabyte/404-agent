/** Nothing but main goes live. A branch deployed by accident once (a manual run picks its branch). */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "../.github/workflows");
interface Workflow {
  on: Record<string, { branches?: string[] } | null>;
  permissions?: { contents?: string };
  jobs: Record<string, { if?: string }>;
}

test("a workflow that can deploy or release runs on main only", () => {
  const live: string[] = [];
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), "utf8");
    const flow = Bun.YAML.parse(text.replace(/^on:/m, '"on":')) as Workflow; // bare "on" is a yes in YAML
    if (!text.includes("secrets.") && flow.permissions?.contents !== "write") continue;
    live.push(file);
    expect([file, Object.keys(flow.on).filter((on) => !["push", "workflow_run", "workflow_dispatch"].includes(on))]).toEqual([file, []]);
    for (const on of ["push", "workflow_run"]) if (on in flow.on) expect([file, on, flow.on[on]?.branches]).toEqual([file, on, ["main"]]);
    for (const job of Object.values(flow.jobs)) expect(job.if).toMatch(/^github\.ref == 'refs\/heads\/main'( && \(|$)/);
  }
  expect(live.sort()).toEqual(["release.yml", "server.yml", "site.yml"]);
});
