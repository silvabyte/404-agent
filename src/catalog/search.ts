/**
 * One search over every sound the unit can use: DOOM OS's instruments and kits, the SD card, and pads in the projects.
 *
 * Nothing from the unit is remembered. A card with hundreds of folders is still quick to search, because most of what's
 * asked can be told from folder names: the ones that fit best are listed first, and it stops when no other can do better.
 */
import { Effect } from "effect";
import type { Sp404Client } from "../device/client";
import type { DeviceError, UnitError } from "../errors";
import { padLabel } from "../formats/pads";
import { readPadNames } from "../live/view";
import { instrumentOf } from "../doomos/instruments";
import { KITS } from "../doomos/sounds";
import { describeDoom, describeSound, DOOM_INSTRUMENTS, DOOM_KITS, partOf, soundsOn } from "./doomos";
import { addTags, machinesIn } from "./machines";
import { DRUMS, isA, roleOf, words } from "./roles";
import { describeName, inOrder, near, type Described, type Wanted } from "./tags";

/** How well something fits, by name alone. `fits` is false if something that was asked for is missing. */
export function rate({ machines, tags }: Described, w: Wanted): { points: number; fits: boolean } {
  const best = (of: string[]) => Math.max(0, ...of.map((t) => tags.get(t) ?? 0));
  const machine = w.machines.some((m) => machines.includes(m)), engine = best(w.engine);
  let style = 0;
  for (const g of w.genre) style += tags.has(g) ? 4 + 2 * tags.get(g)! : [...near(g)].some((n) => tags.has(n)) ? 1.5 : 0;
  if (best(w.era)) style += 2;
  for (const c of w.character) if (tags.has(c)) style += 1.5;
  return {
    points: style + (machine ? 4 : 0) + (engine ? 2 : 0),
    fits: (!w.machines.length || machine) && (!w.engine.length || !!engine) && (!(w.genre.length + w.era.length + w.character.length) || !!style),
  };
}

const flat = (s: string) => words(s).join(" ");
const hasWords = (text: string, w: Wanted) => { const t = flat(text), joined = t.replaceAll(" ", ""); return w.words.filter((x) => t.includes(x) || joined.includes(x)).length; };
/** A drum folder whose files are only numbered may still have drums in it. */
const rightRole = (role: string | undefined, w: Wanted) => !w.role.length || w.role.some((r) => (role ? isA(role, r) : r === "drums"));
const byScore = <A extends { score: number }>(a: A, b: A) => b.score - a.score;
/** The tags that say why it's here, or what it is if none do. */
const shown = (d: Described, w: Wanted) => {
  const asked = new Set([...w.era, ...w.genre, ...w.engine, ...w.character]);
  const all = inOrder(d.tags.keys()), why = all.filter((t) => asked.has(t));
  return why.length ? why : all.slice(0, 3);
};

const both = (a: Described, b: Described): Described => ({ machines: [...a.machines, ...b.machines], tags: addTags(addTags(new Map(), a.tags), b.tags) });

// ---------------------------------------------------------------- DOOM OS

export interface DoomFound {
  /** Kits of instruments, for load_kit. */
  kits: Array<{ kit: string; sounds: string[] }>;
  /** `sounds`: the ones to load on it that fit best, for load_instrument and load_kit. */
  instruments: Array<{ type: string; name: string; role: string; sounds: string[] }>;
  /** DOOM OS's own kits, which are loaded on the unit. */
  builtInKits: Array<{ kit: string; tags: string[]; pads?: Record<string, number[]> }>;
}

export function searchDoom(w: Wanted, limit: number): DoomFound {
  const builtInKits = DOOM_KITS.flatMap((k) => {
    const d = describeDoom(k), { points, fits } = rate(d, w);
    const roles = k.pads?.map(roleOf);
    // What's in the kits we have no list of: at least what every drum kit has.
    const ok = w.role.length === 0 || (roles ?? ["kick", "snare", "hat"]).some((r) => rightRole(r, w));
    if (!fits || !ok || hasWords(`doom os kit ${k.kit}`, w) < w.words.length) return [];
    const pads: Record<string, number[]> = {};
    if (w.role.some((r) => r !== "drums")) roles?.forEach((r, i) => { if (r && rightRole(r, w)) (pads[r] ??= []).push(i + 1); });
    return [{ score: points, kit: k.kit, tags: shown(d, w), ...(Object.keys(pads).length ? { pads } : {}) }];
  });
  // With no kind of sound asked for, the kits have the drums. What they don't have comes first here.
  const instruments = DOOM_INSTRUMENTS.flatMap((i) => {
    const own = describeDoom(i), whole = rate(own, w), called = `doom os ${i.type} ${i.name} ${instrumentOf(i.type).name} ${i.role}`;
    const it = whole.fits && rightRole(i.role, w) && hasWords(called, w) >= w.words.length;
    // The instrument may do for what was asked where only some of its sounds are it: a bell on the FM synth.
    const sounds = soundsOn(i).flatMap((s) => {
      const r = rate(both(own, describeSound(s)), w);
      return r.fits && rightRole(partOf(s), w) && hasWords(`${called} ${s.name} ${s.role} ${s.tags}`, w) >= w.words.length ? [{ score: r.points, name: s.name }] : [];
    }).sort(byScore);
    if (!it && !sounds.length) return [];
    const score = Math.max(it ? whole.points : 0, sounds[0]?.score ?? 0) + (!w.role.length && !DRUMS.includes(i.role) ? 10 : 0);
    return [{ score, type: i.type, name: instrumentOf(i.type).name, role: i.role, sounds: (sounds.length ? sounds : soundsOn(i)).slice(0, 4).map((s) => s.name) }];
  });
  const kits = KITS.flatMap((k) => {
    const { points, fits } = rate(describeSound(k), w);
    // A kit is for a beat, or for drums. One sound isn't a reason to load sixteen.
    return fits && (!w.role.length || w.role.includes("drums")) && hasWords(`doom os kit ${k.name} ${k.tags}`, w) >= w.words.length ? [{ score: points, kit: k.name, sounds: k.sounds }] : [];
  });
  const top = <A extends { score: number }>(list: A[]) => list.sort(byScore).slice(0, limit).map(({ score: _, ...x }) => x);
  return { kits: top(kits).slice(0, 3), instruments: top(instruments), builtInKits: top(builtInKits) };
}

// ---------------------------------------------------------------- the SD card

const AUDIO = /\.(wav|wave|aif|aiff|flac|mp3|ogg|m4a|aac|opus)$/i;
/** Seen this many that fit, more of the same won't be better. */
const PLENTY = 60;
/** What a beat needs. */
const BASICS = ["kick", "snare", "hat", "clap"];
/** Whether it's for drums as a whole. Then a full set is worth a point, which only shows once a folder is listed. */
const wantsSet = (w: Wanted) => !w.role.length || w.role.includes("drums");
/** What to name of a folder, when nothing particular was asked for. */
const SHOW = ["kick", "snare", "rim", "clap", "closed hat", "open hat", "hat", "tom", "crash", "ride", "cymbal", "cowbell", "conga", "shaker", "tambourine", "perc", "bass", "synth", "loop"];
const MOST_ROLES = 8, MOST_NAMES = 4;

export interface CardFolder {
  folder: string;
  tags: string[];
  /** File names by what they are. */
  sounds: Record<string, string | string[]>;
  /** Sounds in the folder that fit. */
  fitting: number;
}
export interface CardFound { folders: CardFolder[]; searched: number; left: number }

interface Folder { path: string; about: Described; points: number }

export const searchCard = Effect.fnUntraced(function* (client: Pick<Sp404Client, "listDir">, root: string, w: Wanted, o: { limit: number; budgetMs: number; everywhere?: boolean }): Effect.fn.Return<CardFound, DeviceError> {
  const top = root.replace(/\/+$/, ""), end = Date.now() + o.budgetMs;
  const about = (path: string, parent?: Described): Folder => {
    const own = describeName(path.slice(path.lastIndexOf("/") + 1));
    const d = parent ? { machines: own.machines.length ? own.machines : parent.machines, tags: addTags(new Map(parent.tags), own.tags) } : own;
    return { path, about: d, points: rate(d, w).points + 3 * hasWords(path, w) };
  };
  const todo = [about(top)];
  /** The best folder of each machine. Asked for a machine or a name, all of them. */
  const found = new Map<string, CardFolder & { score: number }>();
  const all = w.machines.length + w.words.length > 0;
  /** Whether a folder that fits by its own name was found. */
  let named = false, searched = 0;
  const enough = (next: number) => {
    if (o.everywhere || !found.size) return false;
    const scores = [...found.values()].sort(byScore).map((f) => f.score);
    // No other folder has any of it in its name.
    if (named && next === 0) return true;
    return found.size >= PLENTY || (found.size >= o.limit && next + (wantsSet(w) ? 1 : 0) <= scores[o.limit - 1]!);
  };
  while (todo.length && (Date.now() < end || !searched)) {
    // The first of the best: folders near the top come before ones deeper down.
    const at = todo.reduce((best, t, i) => (t.points > todo[best]!.points ? i : best), 0);
    if (enough(todo[at]!.points)) break;
    const [dir] = todo.splice(at, 1) as [Folder];
    const entries = yield* client.listDir(dir.path);
    searched++;
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const e of entries) if (e.isDir && !e.name.startsWith(".")) todo.push(about(`${dir.path}${dir.path.endsWith(":") ? "" : "/"}${e.name}`, dir.about));
    const hit = fitting(dir, entries.filter((e) => !e.isDir && AUDIO.test(e.name) && !e.name.startsWith(".")).map((e) => e.name), w);
    if (!hit) continue;
    named ||= dir.points > 0;
    const key = all ? dir.path : dir.about.machines[0] ?? dir.path;
    if (hit.score > (found.get(key)?.score ?? -1)) found.set(key, hit);
  }
  return { folders: [...found.values()].sort(byScore).slice(0, o.limit).map(({ score: _, ...f }) => f), searched, left: todo.length };
});

/** What fits of a folder's sounds. */
function fitting(dir: Folder, names: string[], w: Wanted): (CardFolder & { score: number }) | null {
  const whole = rate(dir.about, w), folder = dir.path.slice(dir.path.lastIndexOf("/") + 1);
  // Files that are only numbered are what their folder says: Toms/01.wav.
  const folderRole = roleOf(machinesIn(words(folder)).rest.join(" "));
  const byRole = new Map<string, string[]>();
  let score = -1, count = 0;
  for (const name of names) {
    const stem = name.replace(/\.[^.]+$/, ""), role = roleOf(stem) ?? folderRole;
    if (!rightRole(role, w) || hasWords(`${dir.path}/${stem}`, w) < w.words.length) continue;
    let r = whole;
    if (!r.fits) {
      const own = describeName(stem);
      r = rate({ machines: [...dir.about.machines, ...own.machines], tags: addTags(new Map(dir.about.tags), own.tags) }, w);
      if (!r.fits) continue;
    }
    count++;
    score = Math.max(score, r.points + 3 * w.words.length);
    const as = role ?? "other", list = byRole.get(as) ?? [];
    byRole.set(as, [...list, name]);
  }
  if (!count) return null;
  const has = [...byRole.keys()];
  if (wantsSet(w)) score += BASICS.filter((b) => has.some((r) => isA(r, b))).length / BASICS.length;
  const some = w.role.some((r) => r !== "drums") || w.words.length > 0;
  const order = [...SHOW.filter((r) => byRole.has(r)), ...has.filter((r) => !SHOW.includes(r) && r !== "other")].slice(0, MOST_ROLES);
  const sounds: CardFolder["sounds"] = {};
  for (const r of order.length ? order : ["other"]) {
    const list = byRole.get(r)!;
    sounds[r] = (some || r === "other") && list.length > 1 ? list.slice(0, MOST_NAMES) : list[0]!;
  }
  return { score, folder: dir.path, tags: shown(dir.about, w), sounds, fitting: count };
}

// ---------------------------------------------------------------- pads

export interface PadsFound { project: number; pads: Record<string, string>; more?: number }

const PROJECTS = Array.from({ length: 16 }, (_, i) => i + 1);

/** Pads by name, in every project that has any. */
export const searchPads = Effect.fnUntraced(function* (client: Sp404Client, w: Wanted, o: { limit: number; doom: boolean }): Effect.fn.Return<PadsFound[], UnitError> {
  const found: Array<PadsFound & { score: number }> = [];
  for (const project of PROJECTS) {
    const hits = (yield* readPadNames(client, project)).flatMap((name, i) => {
      if (!name) return [];
      // DOOM OS names a pad after the instrument on it, and people put a word before it: CHAT FM.
      const last = name.slice(name.lastIndexOf(" ") + 1).toLowerCase();
      const doom = o.doom ? DOOM_INSTRUMENTS.find((d) => d.name.toLowerCase() === last) : undefined;
      const { points, fits } = rate(doom ? both(describeDoom(doom), describeName(name)) : describeName(name), w);
      const role = doom?.role ?? roleOf(name);
      return fits && (role || !w.role.length) && rightRole(role, w) && hasWords(name, w) >= w.words.length ? [{ score: points, pad: padLabel(i), name }] : [];
    }).sort(byScore);
    if (!hits.length) continue;
    const some = hits.slice(0, o.limit);
    found.push({ score: hits[0]!.score, project, pads: Object.fromEntries(some.map((h) => [h.pad, h.name])), ...(hits.length > some.length ? { more: hits.length - some.length } : {}) });
  }
  return found.sort(byScore).slice(0, o.limit).map(({ score: _, ...p }) => p);
});
