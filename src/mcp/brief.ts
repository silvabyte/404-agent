/**
 * What the tools say, kept short. An answer stays in the agent's conversation and is sent again with every later step, so
 * each part of it is paid for many times. Say what changed or was asked for, once, and leave out what the agent already
 * has. test/budget.test.ts holds every tool to a size.
 */
import type { BankSettings, ProjectSettings } from "../formats/project";
import type { LiveEvent } from "../live/events";

/** No answer is longer than this, whatever is on the unit: about 5000 tokens. */
export const MOST = 16_000;

/** The start of `text`, and how to get the rest. */
export const clip = (text: string, most: number, rest: string) => (text.length <= most ? text : `${text.slice(0, most)}\n[cut: ${most} of ${text.length} characters. ${rest}]`);

const byKey = <A, B>(xs: A[], key: (x: A) => string, value: (x: A) => B) => Object.fromEntries(xs.map((x) => [key(x), value(x)]));

/** Settings by bank: {A: {tempo, volume}}, with protect only where it's on. */
export const briefBanks = (banks: BankSettings[]) => byKey(banks, (b) => b.bank, ({ tempo, volume, protect }) => ({ tempo, volume, ...(protect ? { protect } : {}) }));
export const briefSettings = ({ name, tempo, tempoSelect, banks }: ProjectSettings) => ({ name, tempo, tempoSelect, banks: briefBanks(banks) });

type Changed = Extract<LiveEvent, { type: "changed" }>;
/** A change by hand, with pads as {A1: "KICK"}. */
export function briefChange(e: Changed, { was = true } = {}) {
  if (e.what === "settings") {
    const { banks, ...settings } = e.settings as { banks?: BankSettings[] };
    return { project: e.project, settings: { ...settings, ...(banks ? { banks: briefBanks(banks) } : {}) } };
  }
  const before = e.pads.filter((p) => p.was);
  return {
    project: e.project, bank: e.bank,
    pads: byKey(e.pads, (p) => p.pad, (p) => (p.empty ? null : p.name)),
    ...(was && before.length ? { was: byKey(before, (p) => p.pad, (p) => p.was) } : {}),
  };
}

const seconds = (ms: number) => (ms / 1000).toFixed(2);
/** Moves of one knob closer together than this are one turn. */
const TURN_MS = 1000;

/**
 * Events as lines, timed in seconds from the first. Hits in a row share a line, each pad is named once, and a knob's
 * turn is one line however many messages it took. At most `limit` hits and lines, the newest.
 */
export function timeline(events: LiveEvent[], limit: number): { text: string; skipped: number } {
  type Entry = { e: LiveEvent; last?: LiveEvent; moves: number };
  const entries: Entry[] = [], turning = new Map<string, Entry>();
  for (const e of events) {
    const knob = e.type === "midi" && e.kind === "cc" ? `${e.channel}/${e.controller}` : null;
    const turn = knob === null ? undefined : turning.get(knob);
    if (turn && e.t - (turn.last ?? turn.e).t <= TURN_MS) { turn.last = e; turn.moves++; continue; }
    const entry: Entry = { e, moves: 1 };
    entries.push(entry);
    if (knob !== null) turning.set(knob, entry);
  }
  const shown = entries.slice(-limit);
  if (!shown.length) return { text: "", skipped: 0 };
  const t0 = shown[0]!.e.t, names = new Map<string, string>(), lines: string[] = [];
  let hits: string[] = [];
  const flush = () => { if (hits.length) lines.push(hits.join(", ")); hits = []; };
  for (const { e, last, moves } of shown) {
    const at = seconds(e.t - t0);
    if (e.type === "pad") {
      names.set(e.pad, e.name);
      hits.push(`${at} ${e.pad}${e.velocity === null ? "" : ` ${e.velocity}`}`);
      continue;
    }
    flush();
    if (last && e.type === "midi" && e.kind === "cc" && last.type === "midi" && last.kind === "cc") {
      lines.push(`${at} midi cc ${e.controller} on channel ${e.channel}: ${e.value} to ${last.value} (${moves} moves in ${seconds(last.t - e.t)} s)`);
      continue;
    }
    if (e.type === "changed") { lines.push(`${at} changed ${JSON.stringify(briefChange(e))}`); continue; }
    const { type, seq: _seq, t: _t, ...rest } = e;
    lines.push(`${at} ${type} ${JSON.stringify(rest)}`);
  }
  flush();
  const named = [...names].filter(([, name]) => name).map(([pad, name]) => `${pad} ${name}`);
  return {
    text: [
      `from ${new Date(t0).toISOString().slice(0, 19)}Z, times in seconds${names.size ? "; a hit is: time pad velocity" : ""}`,
      ...(named.length ? [`pads: ${named.join(", ")}`] : []),
      ...lines,
    ].join("\n"),
    skipped: entries.length - shown.length,
  };
}
