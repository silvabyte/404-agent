/** Play a pattern on the unit over MIDI (pad notes on the bank channels), in real time. */
import { info, notes, PPQ, type Pattern } from "../formats/pattern";
import { padToNote, type MidiMapOptions } from "./map";
import { noteOff, noteOn } from "./parse";
import type { MidiPort } from "./io";

export async function audition(port: MidiPort, p: Pattern, bpm: number, loops = 2, map?: MidiMapOptions): Promise<void> {
  const msPerTick = 60000 / bpm / PPQ;
  const { endTick } = info(p);
  type Ev = { at: number; bytes: Uint8Array };
  const evs: Ev[] = [];
  for (let l = 0; l < loops; l++) {
    for (const n of notes(p)) {
      const [ch, note] = padToNote(n.pad, map);
      const at = (l * endTick + n.tick) * msPerTick;
      evs.push({ at, bytes: noteOn(ch, note, n.velocity) });
      evs.push({ at: at + Math.max(10, Math.min(n.gate * msPerTick, 400)), bytes: noteOff(ch, note) });
    }
  }
  evs.sort((a, b) => a.at - b.at);
  const t0 = performance.now();
  for (const e of evs) {
    const wait = e.at - (performance.now() - t0);
    if (wait > 1) await Bun.sleep(wait);
    port.send(e.bytes);
  }
}
