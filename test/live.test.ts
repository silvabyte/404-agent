/** What the agent is told is what's on the unit now, whoever changed it and however. */
import { afterAll, expect, test } from "bun:test";
import type { FakeSp404 } from "../src/device/fake";
import { setName } from "../src/formats/padblock";
import { onClock } from "./clock";
import { closeAll, connect } from "./agent";
import { run } from "./run";

afterAll(closeAll);

const KIT = ["909 KICK", "909 SNARE", "909 CH", "909 OH", "909 CLAP", "909 RIM", "909 LO TOM", "909 MID TOM", "909 HI TOM", "909 CRASH", "909 KICK LONG", "909 SNARE 2", "909 CH 2", "909 CLAP ACC", "909 RIDE", "909 KICK HARD"];
const loadKit = (unit: FakeSp404, bank = 0) => KIT.forEach((name, i) => unit.loadByHand(bank * 16 + i, name));
type Agent = Awaited<ReturnType<typeof connect>>;
const changes = async (a: Agent) => (await a.call("events", { since: 0, types: ["changed"] })).text.split("\n").slice(2).filter(Boolean).map((l) => JSON.parse(l));

/** How each tool that looks at the unit is asked. The last one stands for playing and scoring, which use the tempo and names. */
const LOOKS: Array<[string, Record<string, unknown>]> = [["project", {}], ["project", { project: 2 }], ["read_pattern", { slot: "A1" }], ["read_pad", { pad: "A2" }], ["read_pad", { pad: "B1", project: 2 }],
  ["analyze_sample", { pad: "A3" }], ["export_sample", { pad: "A3" }], ["list_files", { path: "ROLAND/SP-404MKII/PROJECT_01/SMPL" }], ["find_files", { path: "ROLAND/SP-404MKII", query: "bank1" }], ["find_sounds", { query: "snare", sources: ["pads"] }],
  ["read_file", { path: "ROLAND/SP-404MKII/PROJECT_01/PTN/PTN00001.BIN" }], ["save_pattern", { grid: "A1 |x... x... x... x...|\nA2 |.... x... .... x...|", name: "p" }], ["play_pattern", { slot: "A1", loops: 1 }]];
/** Tools that only look, and whose answer isn't the state of the unit (or is tested below). */
const OTHERS = ["events", "analyze_playing", "capture_playing", "compare_playing", "list_effects", "make_sound", "snapshot", "history", "changes"];

/** Everything an agent can see of the unit, less what's about the session itself. */
async function look(a: Agent) {
  const { unit, project } = (await a.call("status")).data;
  const answers: Record<string, unknown> = { unit, project };
  for (const [tool, args] of LOOKS) answers[`${tool} ${JSON.stringify(args)}`] = (await a.call(tool, args)).text.replaceAll(a.home, "~");
  await a.call("stop_playback");
  return answers;
}

test("every tool that looks at the unit is checked here for old answers", async () => {
  const tools = (await (await connect()).client.listTools()).tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
  // A new one? Add it to LOOKS, or to OTHERS if it doesn't tell what's on the unit.
  expect(tools.filter((t) => t !== "status" && !OTHERS.includes(t) && !LOOKS.some(([l]) => l === t))).toEqual([]);
});

test("a session that's been on for hours says the same as one that just connected, after any change by hand", () => onClock(async (clock) => {
  const old = await connect({ firmware: "auto" }), unit = old.session.fake!;
  // Everything that used to be remembered: names given from here, tempo, other projects, undone changes.
  await clock.until(old.call("set_pad", { pad: "A2", settings: { name: "MY SNARE" } }));
  await clock.until(old.call("set_project", { tempo: 90 }));
  await clock.until(old.call("load_sample", { pad: "B1", project: 2, synth: { seconds: 0.1, layers: [{ wave: "noise" }] }, name: "HAT" }));
  await clock.until(old.call("undo"));
  await clock.until(look(old));

  const byHand: Array<[string, () => void]> = [
    ["a kit", () => loadKit(unit)],
    ["the tempo", () => unit.turnTempo(138)],
    ["a bank's tempo", () => unit.turnTempo(141, 0)],
    ["a pad's name", () => setName(unit.padBlock(1), "RENAMED")],
    ["DOOM OS data", () => unit.putFile("dev:ROLAND/SP-404MKII/PROJECT_01/DOOMOS/BINDINGS.DAT", new Uint8Array(8))],
    ["a file of another project", () => { unit.files.set("dev:ROLAND/SP-404MKII/PROJECT_02/PADCONF.BIN", unit.files.get("dev:ROLAND/SP-404MKII/PROJECT_01/PADCONF.BIN")!.slice()); }],
    ["the project", () => { unit.status = { ...unit.status, project: 1, bank: 1 }; }],
  ];
  let agent = old;
  for (const [what, change] of byHand) {
    change();
    // Not a moment to notice: answers don't wait for the watching.
    const said = await clock.until(look(agent));
    await clock.until(run(agent.session.close()));
    const fresh = await connect({ firmware: "auto", unit });
    if (what === "DOOM OS data") expect(agent.session.firmware).toBe("doomos");
    expect({ what, ...said }).toEqual({ what, ...(await clock.until(look(fresh))) });
    agent = fresh;
  }
}), 30_000);

test("a kit loaded over pads named from here: grids, the project and the next hit have the kit's names", () => onClock(async (clock) => {
  const a = await connect(), unit = a.session.fake!;
  await clock.until(a.call("set_pad", { pad: "A2", settings: { name: "MY SNARE" } }));
  await clock.pass(5000);
  loadKit(unit);
  unit.hit(1);
  expect((await clock.until(a.call("events", { since: 0, types: ["pad"] }))).text).toContain('"pad":"A2","name":"909 SNARE"');
  expect((await clock.until(a.call("read_pattern", { slot: "A1" }))).text).toContain("A2  909 SNARE    |");
  const pads = (await clock.until(a.call("project"))).data.pads;
  expect(pads.map((p: any) => p.name)).toEqual(KIT);
}));

test("changes by hand are noticed on their own, one event for a kit, and none for what the agent did", () => onClock(async (clock) => {
  const a = await connect(), unit = a.session.fake!;
  await clock.pass(40_000);
  // The agent's own changes, here and in another project, and taking them back.
  await clock.until(a.call("load_kit", { pads: [{ pad: "A1", synth: { seconds: 0.1, layers: [{ wave: "sine" }] }, name: "MINE" }, { pad: "C3", synth: { seconds: 0.1, layers: [{ wave: "sine" }] } }] }));
  await clock.until(a.call("set_project", { tempo: 77, project: 2 }));
  await clock.until(a.call("set_project", { tempo: 99 }));
  await clock.until(a.call("write_pattern", { slot: "A3", grid: "A1 |x... x... x... x...|" }));
  await clock.until(a.call("undo", { steps: 2 }));
  await clock.pass(60_000);
  expect(await changes(a)).toEqual([]);
  expect((await a.call("events", { since: 0, types: ["selection"] })).text).toContain("events: 1");

  // DOOM OS puts a kit on pad by pad, here in a bank that isn't selected.
  KIT.forEach((name, i) => clock.in(i * 700, () => unit.loadByHand(16 + i, name)));
  await clock.pass(60_000);
  const [kit, ...more] = await changes(a);
  expect(more).toEqual([]);
  expect(kit).toMatchObject({ project: 1, what: "pads", bank: "B" });
  expect(kit.pads.map((p: any) => p.name)).toEqual(KIT);

  // The tempo knob, on its way to 120.
  for (const [i, bpm] of [100, 105, 111, 118, 120].entries()) clock.in(i * 300, () => unit.turnTempo(bpm));
  await clock.pass(10_000);
  expect((await changes(a)).slice(1)).toMatchObject([{ what: "settings", settings: { tempo: 120 } }]);
  expect((await clock.until(a.call("status"))).data.changedByHand).toHaveLength(2);
}), 30_000);

test("while a change switches projects for a moment, other calls still see the project the person is in", () => onClock(async (clock) => {
  const a = await connect();
  const change = a.call("load_sample", { pad: "B1", project: 2, synth: { seconds: 0.5, layers: [{ wave: "sine" }] }, name: "THERE" });
  const seen = await clock.until(Promise.all([a.call("status"), a.call("project"), a.call("read_pad", { pad: "A1" }), a.call("status")]));
  await clock.until(change);
  expect(seen.map((r) => r.data.unit?.project ?? r.data.project)).toEqual([1, 1, 1, 1]);
  expect(seen[2]!.data.name).toBe("KICK DUSTY");
}));

test("the tempo they hear: a pattern plays at it, a take is scored at it, and it's set in one step", () => onClock(async (clock) => {
  const a = await connect(), unit = a.session.fake!;
  // Hand-set to bank tempos after connecting.
  unit.turnTempo(140, 0);
  expect((await clock.until(a.call("status"))).data.project).toMatchObject({ tempo: 88, tempoNow: { bpm: 140, from: "bank A" } });
  expect((await clock.until(a.call("play_pattern", { slot: "A1", loops: 1 }))).data.bpm).toBe(140);
  await a.call("stop_playback");
  await clock.pass(20_000);
  for (let i = 0; i < 8; i++) clock.in(i * (60_000 / 140), () => unit.hit(0));
  await clock.pass(4000);
  const take = await clock.until(a.call("compare_playing", { grid: "A1 |x... x... x... x...|", seconds: 6 }));
  expect(take.data).toMatchObject({ tempoSource: "project", score: { percent: 100 } });

  const heard = async () => (await clock.until(a.call("status"))).data.project.tempoNow.bpm;
  expect((await clock.until(a.call("set_project", { tempoHeard: 92 }))).data.tempoNow).toEqual({ bpm: 92, from: "bank A" });
  expect(await heard()).toBe(92);
  await clock.until(a.call("undo"));
  expect(await heard()).toBe(140);
  await clock.until(a.call("set_project", { tempoSelect: "project", tempoHeard: 101 }));
  const now = (await clock.until(a.call("project"))).data;
  expect(now.tempoNow).toEqual({ bpm: 101, from: "project" });
  expect(now.settings.banks[0].tempo).toBe(140);
}));
