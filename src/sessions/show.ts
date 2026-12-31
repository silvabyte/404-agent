/** Session recordings as people read them. */
import { readFileSync } from "node:fs";
import type { Entry, Recording } from "./recorder";

/** The lines of a recording, in the order things happened. A line cut short by a crash is left out. */
export function readRecording(file: string): Entry[] {
  return readFileSync(file, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as Entry] : []; } catch { return []; } })
    // Each program writes its own lines in bunches.
    .sort((a, b) => a.at.localeCompare(b.at));
}

type Of<T extends Entry["type"]> = Extract<Entry, { type: T }>;
const only = <T extends Entry["type"]>(entries: Entry[], type: T) => entries.filter((e): e is Of<T> => e.type === type);

const clock = (at: string) => new Date(at).toTimeString().slice(0, 8);
const exact = (at: string) => `${clock(at)}.${at.slice(20, 23)}`;
const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** One line about a recording. */
export function summary(r: Recording, entries: Entry[]): string {
  const calls = only(entries, "call"), ms = entries.length ? Date.parse(entries.at(-1)!.at) - Date.parse(entries[0]!.at) : 0;
  const errors = only(entries, "answer").filter((e) => e.isError).length;
  return `${r.name}  ${`${Math.ceil(ms / 60_000)} min`.padStart(7)}  ${many(calls.length, "call")}, ${many(only(entries, "change").length, "change")}, ${many(errors, "error")}  (${[...new Set(calls.map((c) => c.from))].join(", ")})`;
}

/** A label, then the text, with its other lines under the first. */
const field = (label: string, text: string) => text.trim().split("\n").map((l, i) => `  ${(i ? "" : label).padEnd(8)} ${l}`).join("\n");

/** Inputs on one line, except text of several lines, like a grid: that's easier to read as it was written. */
function inputs(args: unknown): string {
  if (typeof args !== "object" || args === null) return JSON.stringify(args);
  const long = Object.entries(args).filter(([, v]) => typeof v === "string" && v.includes("\n"));
  const rest = Object.fromEntries(Object.entries(args).filter(([k]) => !long.some(([l]) => l === k)));
  return [...(Object.keys(rest).length || !long.length ? [JSON.stringify(rest)] : []), ...long.map(([k, v]) => `${k}:\n${(v as string).trim()}`)].join("\n");
}

/**
 * A recording, call by call: what was asked, what changed, what was written to the unit, and the answer. `wire` adds
 * everything else that was said between the two.
 */
export function story(entries: Entry[], { wire = false } = {}): string {
  const calls = new Map<string, Entry[]>(), out: string[] = [];
  for (const e of entries) if ("call" in e && e.call) calls.set(e.call, [...(calls.get(e.call) ?? []), e]);
  let hits: Array<{ at: string; pad: string }> = [], program = "";
  const played = () => {
    if (hits.length) out.push(`${clock(hits[0]!.at)}  played by hand: ${hits.slice(0, 32).map((h) => h.pad).join(" ")}${hits.length > 32 ? ` and ${hits.length - 32} more` : ""}`);
    hits = [];
  };
  for (const e of entries) {
    if (e.type === "event" && e.event.type === "pad") { hits.push({ at: e.at, pad: (e.event as { pad?: string }).pad ?? "?" }); continue; }
    // What the agent did is in its call.
    if (e.type === "event" && e.event.type === "agent") continue;
    if (e.type === "call") { played(); out.push(told(e, calls.get(e.call)!, wire)); continue; }
    if (e.type === "start") {
      const about = `404-agent ${e.version} (${e.via}, ${e.system}, ${e.simulated ? "simulated 404" : `firmware setting ${e.firmware}`}${e.test ? ", a test" : ""})`;
      // Each `404-agent call` is a program of its own.
      if (about !== program) { played(); out.push(`${clock(e.at)}  ${about}`); }
      program = about;
    }
    if (e.type === "log") { played(); out.push(`${clock(e.at)}  ${e.message}`); }
    if (e.type === "event") {
      played();
      const { type, seq: _seq, t: _t, ...rest } = e.event;
      out.push(`${clock(e.at)}  on the unit: ${type} ${JSON.stringify(rest)}`);
    }
    if (e.type === "change" && !e.call) { played(); out.push(`${clock(e.at)}  change: ${e.label}`); }
  }
  played();
  return out.join("\n");
}

function told(c: Of<"call">, about: Entry[], wire: boolean): string {
  const lines = [`${clock(c.at)}  ${c.tool}  (${c.from}, call ${c.call})`, field("asked", inputs(c.args))];
  let notes = 0;
  for (const e of about) {
    if (e.type === "ignored") lines.push(field("ignored", `${e.inputs.join(", ")}: ${c.tool} doesn't take that`));
    if (e.type === "change") lines.push(field("change", e.label));
    if (e.type !== "sent" && e.type !== "got") continue;
    const note = e.port === "midi" && /^(hit|let go of) /.test(e.what);
    if (note) notes++;
    // A tune is hundreds of notes. The first few say which pads.
    if (wire || (e.writes && (!note || notes <= 4))) lines.push(field(e.type === "sent" ? "to 404" : "from 404", `${wire ? `${exact(e.at)}  ` : ""}${e.what}${wire && e.bytes <= 16 ? `  [${e.hex}]` : ""}`));
  }
  if (!wire && notes > 4) lines.push(field("", `and ${notes - 4} more notes`));
  const a = only(about, "answer")[0];
  if (a?.leftOut) lines.push(field("", `(${a.leftOut} more messages, all of them only reading, weren't kept)`));
  lines.push(field(a?.isError ? "error" : "answer", a ? `${a.cancelled ? "cancelled" : a.text.join("\n")}\n(after ${(a.ms / 1000).toFixed(1)} s)` : "none: 404-agent stopped, or is still working on it"));
  return lines.join("\n");
}
