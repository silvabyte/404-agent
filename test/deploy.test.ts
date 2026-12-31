/** What the workflows may do, and where. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "../.github/workflows");
interface Job {
  if?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  strategy?: { matrix: { include: Array<{ os: string }> } };
  steps?: Array<{ uses?: string }>;
}
interface Workflow {
  on: Record<string, { branches?: string[] } | null>;
  permissions?: { contents?: string };
  jobs: Record<string, Job>;
}

const read = (file: string) => {
  const text = readFileSync(join(dir, file), "utf8");
  return { text, flow: Bun.YAML.parse(text.replace(/^on:/m, '"on":')) as Workflow }; // bare "on" is a yes in YAML
};

// A branch deployed by accident once (a manual run picks its branch).
test("a workflow that can deploy or release runs on main only", () => {
  const live: string[] = [];
  for (const file of readdirSync(dir)) {
    const { text, flow } = read(file);
    if (!text.includes("secrets.") && flow.permissions?.contents !== "write") continue;
    live.push(file);
    expect([file, Object.keys(flow.on).filter((on) => !["push", "workflow_run", "workflow_dispatch"].includes(on))]).toEqual([file, []]);
    for (const on of ["push", "workflow_run"]) if (on in flow.on) expect([file, on, flow.on[on]?.branches]).toEqual([file, on, ["main"]]);
    for (const job of Object.values(flow.jobs)) expect(job.if).toMatch(/^github\.ref == 'refs\/heads\/main'( && \(|$)/);
  }
  expect(live.sort()).toEqual(["release.yml", "server.yml", "site.yml"]);
});

/** Where GitHub would run it. Its expressions read as JavaScript, except that a missing field is null all the way down. */
const runner = (runsOn: string, github: object, vars: object = {}): unknown =>
  runsOn.startsWith("${{") ? new Function("github", "vars", "fromJSON", `return ${runsOn.slice(3, -2).replace(/\.(?=[a-z])/gi, "?.")}`)(github, vars, JSON.parse) : runsOn;

test("Linux jobs run on the Beelink, and a stranger's code never does", () => {
  const ours = { repository: "silvabyte/404-agent", repository_owner: "silvabyte" };
  const pull = (repo: object | null) => ({ ...ours, event_name: "pull_request", event: { pull_request: { head: { repo } } } });
  const beelink = ["self-hosted", "Linux", "X64"];
  let linux = 0;
  for (const file of readdirSync(dir)) for (const [name, job] of Object.entries(read(file).flow.jobs)) {
    if (!job["runs-on"]) continue; // another workflow's jobs
    for (const on of job.strategy?.matrix.include.map((m) => m.os) ?? [job["runs-on"]]) {
      if (/^(macos|windows)-latest$/.test(on)) continue;
      linux++;
      const where = (github: object, vars?: object) => [file, name, runner(on, github, vars)];
      expect(where({ ...ours, event_name: "push", event: {} })).toEqual([file, name, beelink]);
      expect(where(pull({ full_name: "silvabyte/404-agent" }))).toEqual([file, name, beelink]);
      expect(where(pull({ full_name: "someone/404-agent" }))).toEqual([file, name, "ubuntu-latest"]);
      expect(where(pull(null))).toEqual([file, name, "ubuntu-latest"]); // the fork is gone
      expect(where({ repository: "someone/404-agent", repository_owner: "someone", event_name: "push", event: {} })).toEqual([file, name, "ubuntu-latest"]);
      expect(where({ ...ours, event_name: "push", event: {} }, { LINUX_RUNNERS: "github" })).toEqual([file, name, "ubuntu-latest"]);
      // It would write over Mat's own bun.
      expect([file, name, job.steps!.some((s) => s.uses?.startsWith("oven-sh/setup-bun"))]).toEqual([file, name, false]);
    }
  }
  expect(linux).toBeGreaterThan(0);
});

test("a job that hangs is over in minutes, not GitHub's six hours", () => {
  for (const file of readdirSync(dir)) for (const [name, job] of Object.entries(read(file).flow.jobs)) {
    if (!job["runs-on"]) continue; // another workflow's jobs
    expect([file, name, job["timeout-minutes"]]).toEqual([file, name, expect.any(Number)]);
    expect([file, name, job["timeout-minutes"]! <= 20]).toEqual([file, name, true]);
  }
});
