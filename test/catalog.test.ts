/** Finding sounds by style, over DOOM OS, the SD card and the pads. */
import { afterAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { encodeWav } from "../src/audio/pcm";
import { DOOM_INSTRUMENTS } from "../src/catalog/doomos";
import { pickSound } from "../src/doomos/sounds";
import { roleOf } from "../src/catalog/roles";
import { searchCard, searchDoom } from "../src/catalog/search";
import { readRequest } from "../src/catalog/tags";
import type { FakeSp404 } from "../src/device/fake";
import { closeAll, connect } from "./agent";
import { onClock } from "./clock";
import { run } from "./run";

afterAll(closeAll);

const wav = encodeWav({ rate: 48000, channels: 1, samples: new Int16Array(2400).fill(1000) });
const MACHINES = "SD:IMPORT/drum_machines";

/** A card like a real one: hundreds of machines, each spelling its sounds its own way. */
function fillCard(unit: FakeSp404) {
  for (let i = 0; i < 320; i++) unit.dirs.add(`sd:IMPORT/drum_machines/Nobody-X${i}`);
  const machines: Record<string, string[]> = {
    "Linn-LM-2": ["Kick Hard.wav", "Snare Hard.wav", "Cl Hat.wav", "Open Hat.wav", "Clap.wav"],
    "Oberheim-DMX": ["01.wav", "Kick01.wav", "Snare01.wav", "Hat_C.wav", "Clap.wav", "._Clap.wav", "readme.txt"],
    "EMU-SP1200": ["Kick1.wav", "Snare1.wav", "Clhh1.wav"],
    "Roland-TR808": ["BD0000.WAV", "SD0000.WAV", "Cow.wav"],
    "Seeburg-Rhythm-Prince": ["BassDrum1.wav", "CYM.wav"],
    "Zoom-RT-123/Gated Set": ["Snr 1.wav"],
    "Zoom-RT-123/Toms": ["01.wav"],
  };
  for (const [m, files] of Object.entries(machines)) for (const f of files) unit.putFile(`sd:IMPORT/drum_machines/${m}/${f}`, wav);
}

test("80s new wave beats: picks from the whole stack, ready to load", async () => {
  const { call, session } = await connect({ firmware: "doomos" });
  fillCard(session.fake!);
  await call("load_sample", { pad: "C5", project: 2, synth: { seconds: 0.1, layers: [{ wave: "noise" }] }, name: "DMX SNARE" });

  const r = await call("find_sounds", { query: "make me some 80s new-wave beats" });
  const { doomos, card, pads } = r.data;
  expect(card.map((c: any) => c.folder).slice(0, 2).sort()).toEqual([`${MACHINES}/Linn-LM-2`, `${MACHINES}/Oberheim-DMX`]);
  expect(card.map((c: any) => c.folder)).not.toContain(`${MACHINES}/Seeburg-Rhythm-Prince`);
  expect(doomos.builtInKits.map((k: any) => k.kit)).toEqual(expect.arrayContaining(["707", "CR78"]));
  expect(doomos.builtInKits.map((k: any) => k.kit)).not.toContain("TRAP");
  expect(doomos.kits[0].kit).toBe("new wave");
  expect(Object.keys(r.data.feel)).toEqual(["new wave", "80s"]);
  expect(doomos.instruments.map((i: any) => i.type)).toEqual(expect.arrayContaining(["BASS", "FMOP"]));
  expect(pads).toContainEqual({ project: 2, pads: { C5: "DMX SNARE" } });
  // Hundreds of folders on the card, and an answer an agent can afford.
  expect(r.text.length).toBeLessThan(6000);

  const dmx = card.find((c: any) => c.folder.endsWith("DMX"));
  const loaded = await call("load_kit", { pads: ["kick", "snare", "closed hat", "clap"].map((s, i) => ({ pad: `B${i + 1}`, file: `${dmx.folder}/${dmx.sounds[s]}` })) });
  expect(loaded.data.loaded).toEqual(["Kick01", "Snare01", "Hat_C", "Clap"].map((n, i) => expect.stringContaining(`B${i + 1} ${n}`)));
  const synths = await call("load_kit", { pads: doomos.instruments.slice(0, 4).map((x: any, i: number) => ({ pad: `C${i + 1}`, instrument: x.sounds[0] })) });
  expect(synths.data.loaded).toHaveLength(4);
  expect(synths.data).not.toHaveProperty("problem");
});

test("a kind of sound, or one machine's, wherever it is", async () => {
  const { call, session } = await connect({ firmware: "doomos" });
  fillCard(session.fake!);
  await call("set_pad", { pad: "A2", settings: { name: "808 COWBELL" } });
  await call("set_pad", { pad: "A3", settings: { name: "CHAT FM" } });
  const find = async (query: string) => (await call("find_sounds", { query })).data;

  const cowbell = await find("808 cowbell");
  expect(cowbell.doomos.instruments.map((i: any) => i.type)).toEqual(["CB08"]);
  expect(cowbell.doomos.builtInKits).toMatchObject([{ kit: "808", pads: { cowbell: [15] } }]);
  expect(cowbell.card).toMatchObject([{ folder: `${MACHINES}/Roland-TR808`, sounds: { cowbell: "Cow.wav" } }]);
  expect(cowbell.pads).toEqual([{ project: 1, pads: { A2: "808 COWBELL" } }]);

  const fm = await find("use the FM synth");
  expect(fm.doomos.instruments.map((i: any) => i.type)).toEqual(["FMOP"]);
  expect(fm.pads).toEqual([{ project: 1, pads: { A3: "CHAT FM" } }]);
  expect((await find("wave synth")).doomos.instruments[0].type).toBe("WAVE");
  expect((await find("a bell")).doomos.instruments.find((i: any) => i.type === "FMOP").sounds).toEqual(["fm bell"]);
  expect((await find("acid bass")).doomos.instruments[0].sounds[0]).toBe("acid bass");
  expect((await find("gritty boom bap snare")).card[0]).toMatchObject({ folder: `${MACHINES}/EMU-SP1200`, sounds: { snare: "Snare1.wav" } });
  // Known from the folder alone: a style in its name, and files that are only numbered.
  expect((await find("gated snare")).card).toMatchObject([{ folder: `${MACHINES}/Zoom-RT-123/Gated Set` }]);
  expect((await find("zoom toms")).card).toMatchObject([{ folder: `${MACHINES}/Zoom-RT-123/Toms`, sounds: { tom: "01.wav" } }]);
});

test("a request is answered from what's understood of it, and says what isn't", async () => {
  const { call, session } = await connect({ firmware: "doomos" });
  fillCard(session.fake!);
  const find = async (query: string) => (await call("find_sounds", { query })).data;
  // An engine asked for by name plays any part that has notes.
  for (const [query, type, sound] of [["FM bass", "FMOP", "fm bass"], ["an fm bell", "FMOP", "fm bell"], ["use the WAVE instrument on pad A1", "WAVE", undefined], ["detroit techno stabs", "FMOP", undefined], ["ambient pad", "WAVE", "wave pad"]] as const) {
    const on = (await find(query)).doomos.instruments.find((i: any) => i.type === type);
    expect([query, on?.type]).toEqual([query, type]);
    if (sound) expect(on.sounds).toContain(sound);
  }
  expect((await find("the DUST kit")).doomos.builtInKits.map((k: any) => k.kit)).toEqual(["DUST"]);
  // A word it doesn't know picks sounds by name. If none has it, the rest of the request still counts.
  const odd = await find("squelchy 808 kick");
  expect(odd.notKnown).toEqual(["squelchy"]);
  expect(odd.card).toMatchObject([{ folder: `${MACHINES}/Roland-TR808`, sounds: { kick: "BD0000.WAV" } }]);
  const artist = await find("depeche mode");
  expect(artist).toMatchObject({ notKnown: ["depeche", "mode"], doomos: { kits: [], instruments: [], builtInKits: [] }, card: [], pads: [], note: expect.stringContaining("other style words") });
});

test("only what's there: no DOOM OS on stock firmware, and no card is no reason to say nothing", async () => {
  const { call } = await connect({ firmware: "stock" });
  const r = (await call("find_sounds", { query: "dusty kick", path: "SD:NOPE" })).data;
  expect(r.doomos).toBeUndefined();
  expect(r.pads).toEqual([{ project: 1, pads: { A1: "KICK DUSTY" } }]);
  expect((await call("find_sounds", { query: "kick", sources: ["card"] })).data).not.toHaveProperty("pads");
  expect((await call("find_sounds", { query: "some sounds please" })).isError).toBe(true);
});

test("a big card: likely folders first, and the rest only when asked or needed", () => onClock(async (clock) => {
  // Every folder takes a second to list, as a full one does on the real link.
  const folders = Array.from({ length: 300 }, (_, i) => ({ name: i === 250 ? "Linn-LM-1" : i % 5 ? `Nobody-X${i}` : `Nobody-Mode-X${i}`, isDir: true }));
  const client = { listDir: (path: string) => Effect.promise(() => new Promise<void>((done) => { clock.in(1000, done); })).pipe(Effect.as(
    path === "SD:IMPORT" ? folders : [{ name: "Kick.wav", isDir: false }])) };
  const search = (query: string, everywhere = false) => clock.until(run(searchCard(client, "SD:IMPORT", readRequest(query), { limit: 6, budgetMs: 40_000, everywhere })));
  const start = clock.now();
  const likely = await search("80s new wave kick");
  expect(likely.folders).toMatchObject([{ folder: "SD:IMPORT/Linn-LM-1", sounds: { kick: "Kick.wav" } }]);
  expect(clock.now() - start).toBeLessThan(5_000);
  // Nothing fits: it doesn't go through the whole card to say so, not even with many folders that have one of the words.
  const none = clock.now(), hopeless = await search("depeche mode");
  expect(hopeless.folders).toEqual([]);
  expect(hopeless.left).toBeGreaterThan(0);
  expect(clock.now() - none).toBeLessThan(8_000);
  // Everywhere, it goes on for as long as an agent will wait.
  const all = await search("80s new wave kick", true);
  expect(all.folders).toEqual(likely.folders);
  expect(all.searched).toBeGreaterThan(likely.searched);
}));

describe("names", () => {
  test("what a sound is, in the spellings sample libraries use", () => {
    const names: Record<string, string[]> = {
      kick: ["BD0010", "Bassdrum-01", "Bass Drum 2", "909Kik", "KCK_LONG", "TR808Kick"], snare: ["SnareDrumh", "SD 03", "09snare", "808 SN"], rim: ["Sst", "RimShot2", "Side Stick"], clap: ["HandClap", "Clp1", "CP"],
      "closed hat": ["Chh", "Hat_C01", "HiHat Closed", "HH Cl", "Closedhat"], "open hat": ["Ohh", "Hat_O", "Open HH", "Hat Open-01"], hat: ["HH1", "Hihat"], tom: ["Tomhh", "TomLo", "LT"], crash: ["8splash", "Crash"],
      conga: ["Congalll"], cowbell: ["Cowb", "Cow Bell"], shaker: ["Cabasa", "Maracas"], bass: ["Synth Bass", "SubBass"],
    };
    for (const [role, list] of Object.entries(names)) for (const n of list) expect([n, roleOf(n)]).toEqual([n, role]);
    expect(roleOf("SAMPLE10")).toBeUndefined();
  });

  test("a machine is known by any of its names, and not taken for another maker's", () => {
    const machine = (q: string) => readRequest(q).machines;
    for (const same of [["LinnDrum", "Linn-LM-2"], ["808", "Roland TR-808", "tr808"], ["Casio-RZ-1", "RZ1"]]) for (const n of same) expect([n, machine(n)]).toEqual([n, machine(same[0]!)]);
    expect(machine("MC-909")).not.toEqual(machine("909"));
    expect(machine("Boss-PS-2")).not.toEqual(machine("Yamaha-PS-2"));
  });

  test("every DOOM OS instrument can be found by its name and by its type", () => {
    for (const { type, name } of DOOM_INSTRUMENTS) for (const n of [type, name]) expect([n, searchDoom(readRequest(n), 20).instruments.map((i) => i.type)]).toEqual([n, expect.arrayContaining([type])]);
    // The names DOOM OS's browser shows work for loading too, but for its Bell: that's a cowbell, and asking for a bell isn't.
    for (const { type, name } of DOOM_INSTRUMENTS) for (const n of [type, ...(name === "Bell" ? [] : [name])]) expect([n, pickSound(n).instrument.type]).toEqual([n, type]);
  });

  test("styles are understood however they're written", () => {
    for (const [said, genre] of [["R&B", "r&b"], ["drum & bass", "drum and bass"], ["hip-hop", "hip hop"], ["Newwave", "new wave"], ["lo-fi goth", "post-punk"]] as const) expect([said, readRequest(said).genre]).toEqual([said, [genre]]);
    expect(readRequest("eighties, 1970s").era).toEqual(["80s", "70s"]);
  });
});

test("a machine's own name isn't read as a sound", async () => {
  const { call, session } = await connect({ firmware: "stock" });
  const unit = session.fake!;
  for (const f of ["Simmons-SDS5/SDS5 Tom 1.wav", "Simmons-SDS5/SDS5 Snare.wav", "Roland-CR78/CR78 Bass.wav", "Roland-CR78/CR78 Guiro.wav"]) unit.putFile(`sd:IMPORT/${f}`, wav);
  const card = async (query: string) => (await call("find_sounds", { query, sources: ["card"] })).data.card;
  // SD is a snare drum and CR a crash, but not in SDS5 and CR78.
  expect((await card("simmons toms"))[0].sounds).toEqual({ tom: "SDS5 Tom 1.wav" });
  expect((await card("cr78"))[0].sounds).toMatchObject({ bass: "CR78 Bass.wav" });
  expect((await card("cr78"))[0].sounds).not.toHaveProperty("crash");
});

test("a likely folder is opened, however long it took to find out it's there", () => onClock(async (clock) => {
  // A full top folder takes longer to list than a search with nothing to show goes on for.
  const tree: Record<string, Array<{ name: string; isDir: boolean }>> = {
    "SD:IMPORT": [{ name: "Linn-LM-1", isDir: true }, { name: "Nobody-X1", isDir: true }], "SD:IMPORT/Linn-LM-1": [{ name: "Kick.wav", isDir: false }],
  };
  const client = { listDir: (path: string) => Effect.promise(() => new Promise<void>((done) => { clock.in(6000, done); })).pipe(Effect.as(tree[path] ?? [])) };
  const r = await clock.until(run(searchCard(client, "SD:IMPORT", readRequest("80s new wave kick"), { limit: 6, budgetMs: 40_000 })));
  expect(r.folders).toMatchObject([{ folder: "SD:IMPORT/Linn-LM-1", sounds: { kick: "Kick.wav" } }]);
  // And the one that says nothing for itself is left alone.
  expect(r).toMatchObject({ searched: 2, left: 1 });
}));
