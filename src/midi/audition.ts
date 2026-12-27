/** Play a pattern on the unit over MIDI (pad notes on the bank channels), in real time. */
import { info, notes, PPQ, type Pattern } from "../formats/pattern";
import { padToNote, type MidiMapOptions } from "./map";
import { noteOff, noteOn } from "./parse";
import type { MidiPort } from "./io";

/** Resolves when the pattern has played `loops` times, or soon after `signal` aborts (sounding notes are released). */
export async function audition(port: MidiPort, p: Pattern, bpm: number, loops = 2, map?: MidiMapOptions, signal?: AbortSignal): Promise<void> {
  const msPerTick = 60000 / bpm / PPQ;
  const { endTick } = info(p);
  type Ev = { at: number; bytes: Uint8Array; on?: string };
  const evs: Ev[] = [];
  for (let l = 0; l < loops; l++) {
    for (const n of notes(p)) {
      const [ch, note] = padToNote(n.pad, map);
      const at = (l * endTick + n.tick) * msPerTick;
      evs.push({ at, bytes: noteOn(ch, note, n.velocity), on: `${ch}:${note}` });
      evs.push({ at: at + Math.max(10, Math.min(n.gate * msPerTick, 400)), bytes: noteOff(ch, note) });
    }
  }
  evs.sort((a, b) => a.at - b.at);
  const sounding = new Map<string, Uint8Array>();
  const t0 = performance.now();
  for (const e of evs) {
    while (!signal?.aborted) {
      const wait = e.at - (performance.now() - t0);
      if (wait <= 1) break;
      await Bun.sleep(Math.min(wait, 50));
    }
    if (signal?.aborted) break;
    port.send(e.bytes);
    if (e.on) sounding.set(e.on, e.bytes);
    else sounding.delete(`${(e.bytes[0]! & 0x0f) + 1}:${e.bytes[1]}`);
  }
  for (const k of sounding.keys()) {
    const [ch, note] = k.split(":").map(Number) as [number, number];
    port.send(noteOff(ch, note));
  }
}
