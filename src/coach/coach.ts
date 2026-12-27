/**
 * The real-time coach: collects pad hits (MIDI or serial), keeps a rolling window, and
 * turns the analysis into short, rate-limited tips. Rule-based so it works offline and
 * instantly; an optional LLM layer (llm.ts) adds musical judgement on top.
 */
import type { PadHit } from "../device/client";
import type { FirmwareMode } from "../device/safety";
import { padLabel } from "../formats/pads";
import { dynamics, estimateBpm, repetition, timing, type Dynamics, type TimingStats } from "./analysis";

export interface Tip { id: string; t: number; text: string; level: "info" | "nudge" | "praise" }

export interface CoachOptions {
  bpm?: number;
  padNames?: string[];
  firmware?: FirmwareMode;
  windowMs?: number;
  cooldownMs?: number;
}

export interface Snapshot {
  hits: number;
  windowHits: PadHit[];
  bpm: { value: number; source: "clock" | "user" | "estimate" } | null;
  timing: TimingStats | null;
  dynamics: Dynamics | null;
  repetition: { length: number; repeats: number } | null;
  sources: string[];
}

/** The pad whose timing differs most from the rest of the kit (>= 12 ms), compared against the other pads' hits. */
export function padOutlier(t: TimingStats): { pad: number; diff: number } | null {
  let best: { pad: number; diff: number } | null = null;
  for (const p of t.perPad) {
    const others = t.perPad.filter((o) => o.pad !== p.pad);
    const n = others.reduce((a, o) => a + o.n, 0);
    if (p.n < 4 || n < 4) continue;
    const diff = p.meanOffsetMs - others.reduce((a, o) => a + o.meanOffsetMs * o.n, 0) / n;
    if (Math.abs(diff) >= 12 && (!best || Math.abs(diff) > Math.abs(best.diff))) best = { pad: p.pad, diff };
  }
  return best;
}

export class Coach {
  private hits: PadHit[] = [];
  private clockTicks: number[] = [];
  private clockStart: number | undefined;
  private lastTip = new Map<string, number>();
  private toldOnce = new Set<string>();
  readonly opts: Required<Omit<CoachOptions, "bpm">> & { bpm?: number };

  constructor(opts: CoachOptions = {}) {
    this.opts = { padNames: [], firmware: "unknown", windowMs: 16000, cooldownMs: 20000, ...opts };
  }

  /** Add a hit. MIDI and serial can both report the same hit; drop the serial echo. */
  hit(h: PadHit): void {
    if (h.source === "serial" && this.hits.some((x) => x.pad === h.pad && x.source !== "serial" && Math.abs(x.t - h.t) < 600)) return;
    if (h.source !== "serial") {
      const echo = this.hits.findIndex((x) => x.source === "serial" && x.pad === h.pad && Math.abs(x.t - h.t) < 600);
      if (echo >= 0) this.hits.splice(echo, 1);
    }
    this.hits.push(h);
    if (this.hits.length > 5000) this.hits.splice(0, 1000);
  }

  /** MIDI clock (24 ppq) from the unit, when it sends it. */
  clock(t: number): void {
    this.clockTicks.push(t);
    if (this.clockTicks.length > 97) this.clockTicks.shift();
  }

  start(t: number): void { this.clockStart = t; this.clockTicks = []; }

  get all(): PadHit[] { return this.hits; }

  /** Session start, for bar alignment of transcriptions. */
  get firstHitAt(): number | undefined { return this.clockStart ?? this.hits[0]?.t; }

  name(pad: number): string {
    const n = this.opts.padNames[pad]?.trim();
    return n ? `${padLabel(pad)} (${n})` : padLabel(pad);
  }

  bpm(window: PadHit[]): Snapshot["bpm"] {
    if (this.clockTicks.length >= 25) {
      const span = this.clockTicks[this.clockTicks.length - 1]! - this.clockTicks[0]!;
      const bpm = 60000 / ((span / (this.clockTicks.length - 1)) * 24);
      if (bpm > 30 && bpm < 300) return { value: Math.round(bpm * 10) / 10, source: "clock" };
    }
    if (this.opts.bpm) return { value: this.opts.bpm, source: "user" };
    const est = estimateBpm(window.map((h) => h.t));
    return est && est.confidence > 0.5 ? { value: est.bpm, source: "estimate" } : null;
  }

  snapshot(now = Date.now()): Snapshot {
    const windowHits = this.hits.filter((h) => h.t >= now - this.opts.windowMs);
    const bpm = this.bpm(windowHits);
    return {
      hits: this.hits.length,
      windowHits,
      bpm,
      timing: bpm ? timing(windowHits, bpm.value, bpm.source === "clock" ? this.clockStart : undefined) : null,
      dynamics: dynamics(windowHits),
      repetition: repetition(this.hits.slice(-160).map((h) => h.pad)),
      sources: [...new Set(windowHits.map((h) => h.source))],
    };
  }

  /** Tips that are due now. Each kind of tip has a cooldown so the coach doesn't nag. */
  tips(now = Date.now()): Tip[] {
    const s = this.snapshot(now);
    const out: Tip[] = [];
    const say = (id: string, level: Tip["level"], text: string, once = false) => {
      if (once ? this.toldOnce.has(id) : now - (this.lastTip.get(id) ?? -Infinity) < this.opts.cooldownMs) return;
      this.lastTip.set(id, now);
      if (once) this.toldOnce.add(id);
      out.push({ id, t: now, text, level });
    };
    const doom = this.opts.firmware === "doomos";

    if (s.sources.length === 1 && s.sources[0] === "serial" && s.windowHits.length >= 4) {
      say("serial-only", "info", "I'm seeing pads over USB serial only, so no velocity and coarser timing. Turn on UTILITY > SYSTEM > MIDI > PAD Note Out for velocity-accurate coaching.", true);
    }
    const t = s.timing;
    if (t && s.windowHits.length >= 12) {
      const src = s.bpm!.source === "estimate" ? ` (tempo ≈${s.bpm!.value} BPM, estimated)` : "";
      if (t.jitterMs > 28) {
        say("loose", "nudge", `Timing is loose: hits spread about ±${Math.round(t.jitterMs)} ms around the 16th grid${src}. Slow down 10 BPM and lock in with the ${doom ? "metronome (SHIFT + pad 9 in DOOM OS)" : "metronome"} before speeding back up.`);
      } else if (t.meanOffsetMs < -12) {
        say("rushing", "nudge", `You're rushing: landing ~${Math.round(-t.meanOffsetMs)} ms ahead of the grid on average${src}. Lean back and let the beat come to you.`);
      } else if (t.meanOffsetMs > 15) {
        say("dragging", "nudge", `You're sitting ~${Math.round(t.meanOffsetMs)} ms behind the grid${src}. If that's the lazy feel you want, great; if not, anticipate the downbeats.`);
      } else if (t.jitterMs < 10 && s.windowHits.length >= 24) {
        say("tight", "praise", `Tight: ±${Math.round(t.jitterMs)} ms over the last ${s.windowHits.length} hits. That's in the pocket.`);
      }
      const outlier = padOutlier(t);
      if (outlier) {
        const dir = outlier.diff > 0 ? "late" : "early";
        say(`pad-${outlier.pad}`, "nudge", `${this.name(outlier.pad)} lands ${Math.round(Math.abs(outlier.diff))} ms ${dir} compared with your other pads${dir === "early" ? " (rushing it)" : ""}. Play just that pad against the others for a minute and listen for the flam.`);
      }
      if (t.swingPercent !== null && t.swingPercent >= 56) {
        say("swing", "info", `You're swinging the off-beat 16ths at about ${t.swingPercent}% (50 = straight, 66 = triplet). ${t.swingPercent > 70 ? "That's heavy; check it's on purpose." : "Nice, that's a pocket."}`);
      }
    }
    const d = s.dynamics;
    if (d) {
      if (d.allSame && d.n >= 12) {
        say("fixed-velocity", "nudge", `Every hit is velocity ${s.windowHits.find((h) => h.velocity !== null)?.velocity}, so fixed velocity is probably on. ${doom ? "SHIFT + pad 1 toggles FIXED VELOCITY in DOOM OS." : "Turn it off to play dynamics."}`);
      } else {
        const flat = d.perPad.find((p) => p.n >= 8 && p.spread < 4);
        if (flat) say(`flat-${flat.pad}`, "nudge", `${this.name(flat.pad)} is the same level on every hit. Try accenting the downbeats and ghosting the in-betweens.`);
      }
    }
    const rep = s.repetition;
    if (rep && rep.repeats >= 6) {
      const used = new Set(this.hits.slice(-160).map((h) => h.pad));
      const fresh = this.opts.padNames.map((n, i) => ({ n, i })).find(({ n, i }) => n.trim() && !used.has(i));
      say("loop-rut", "nudge", `Same ${rep.length}-hit phrase ${rep.repeats} times in a row. Break it up: ${fresh ? `drop ${this.name(fresh.i)} in as a fill on the last bar` : "change the last bar into a fill"}${doom ? ", or record it and try the pattern tools (humanise, shift)" : ""}.`);
    }
    return out;
  }
}
