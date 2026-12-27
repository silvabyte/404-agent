/** A small streaming MIDI 1.0 byte parser with running status. Sysex is skipped. */
export type MidiEvent =
  | { type: "noteon"; channel: number; note: number; velocity: number }
  | { type: "noteoff"; channel: number; note: number; velocity: number }
  | { type: "cc"; channel: number; controller: number; value: number }
  | { type: "pc"; channel: number; program: number }
  | { type: "clock" } | { type: "start" } | { type: "continue" } | { type: "stop" }
  | { type: "other"; status: number; data: number[] };

const DATA_LEN: Record<number, number> = { 0x80: 2, 0x90: 2, 0xa0: 2, 0xb0: 2, 0xc0: 1, 0xd0: 1, 0xe0: 2 };

export class MidiParser {
  private status = 0;
  private data: number[] = [];
  private inSysex = false;

  push(bytes: Uint8Array): MidiEvent[] {
    const out: MidiEvent[] = [];
    for (const b of bytes) {
      if (b >= 0xf8) {
        // Real-time bytes may appear anywhere, even inside other messages.
        if (b === 0xf8) out.push({ type: "clock" });
        else if (b === 0xfa) out.push({ type: "start" });
        else if (b === 0xfb) out.push({ type: "continue" });
        else if (b === 0xfc) out.push({ type: "stop" });
        continue;
      }
      if (b === 0xf0) { this.inSysex = true; continue; }
      if (b === 0xf7) { this.inSysex = false; continue; }
      if (this.inSysex) continue;
      if (b & 0x80) {
        this.status = b >= 0xf0 ? 0 : b; // system common cancels running status
        this.data = [];
        continue;
      }
      if (!this.status) continue;
      this.data.push(b);
      const need = DATA_LEN[this.status & 0xf0] ?? 0;
      if (this.data.length < need) continue;
      out.push(this.emit());
      this.data = [];
    }
    return out;
  }

  private emit(): MidiEvent {
    const ch = (this.status & 0x0f) + 1;
    const [a = 0, b = 0] = this.data;
    switch (this.status & 0xf0) {
      case 0x90: return b === 0 ? { type: "noteoff", channel: ch, note: a, velocity: 64 } : { type: "noteon", channel: ch, note: a, velocity: b };
      case 0x80: return { type: "noteoff", channel: ch, note: a, velocity: b };
      case 0xb0: return { type: "cc", channel: ch, controller: a, value: b };
      case 0xc0: return { type: "pc", channel: ch, program: a };
      default: return { type: "other", status: this.status, data: [...this.data] };
    }
  }
}

export const noteOn = (channel: number, note: number, velocity: number) => Uint8Array.from([0x90 | (channel - 1), note & 0x7f, velocity & 0x7f]);
export const noteOff = (channel: number, note: number) => Uint8Array.from([0x80 | (channel - 1), note & 0x7f, 64]);
