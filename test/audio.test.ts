import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeAudio, encodeWav, frames, hasFfmpeg, parseWav, pcmToSmp, smpToPcm } from "../src/audio/pcm";
import { heard } from "../src/analysis/hearing";
import { analyzeSample } from "../src/analysis/sample";
import { renderSynth } from "../src/audio/synth";
import { parseSmpHeader } from "../src/formats/smp";
import { blockFromPadconf, describeBlock, diffBlocks, newSampleBlock, planEdit } from "../src/formats/padblock";
import { buildPadconf, parsePadconf } from "../src/formats/padconf";
import { decodeSettings, diffSettings, encodeSettings, encodeSettingsReply, parseSettingsReply, planSettings } from "../src/formats/project";
import { run } from "./run";

const tmp = mkdtempSync(join(tmpdir(), "404-agent-audio-"));

describe("audio", () => {
  test("WAV and SMP round trips keep the samples exactly", () => {
    const pcm = { rate: 48000, channels: 2, samples: Int16Array.from({ length: 2000 }, (_, i) => (i * 37) % 65536 - 32768) };
    expect(parseWav(encodeWav(pcm))).toEqual(pcm);
    const smp = pcmToSmp(pcm);
    expect(parseSmpHeader(smp)).toMatchObject({ sampleRate: 48000, channels: 2, bits: 16, frames: 1000, hashOk: true });
    expect(smpToPcm(smp)).toEqual(pcm);
  });

  test("24-bit and float WAVs decode", () => {
    const b = encodeWav({ rate: 48000, channels: 1, samples: Int16Array.of(1000, -1000) });
    // Rewrite as 24-bit by hand.
    const h = new Uint8Array(44 + 6);
    h.set(b.slice(0, 44));
    const v = new DataView(h.buffer);
    v.setUint16(34, 24, true); v.setUint16(32, 3, true); v.setUint32(28, 48000 * 3, true); v.setUint32(40, 6, true); v.setUint32(4, 36 + 6, true);
    h.set([0x00, 0xe8, 0x03, 0x00, 0x18, 0xfc], 44);
    expect([...parseWav(h).samples]).toEqual([1000, -1000]);
  });

  test("decode converts other rates with ffmpeg", async () => {
    if (!hasFfmpeg()) return;
    const path = join(tmp, "44k.wav");
    writeFileSync(path, encodeWav({ rate: 44100, channels: 1, samples: new Int16Array(44100).map((_, i) => Math.round(Math.sin(i / 7) * 9000)) }));
    const p = await run(decodeAudio(path));
    expect(p.rate).toBe(48000);
    expect(Math.abs(frames(p) - 48000)).toBeLessThan(64);
  });

  test("surround files come out as stereo with their sound, not silent or refused", async () => {
    if (!hasFfmpeg()) return;
    const path = join(tmp, "surround.wav"), n = 4800;
    // 5.1 at the unit's rate, with the sound in the centre channel only.
    writeFileSync(path, encodeWav({ rate: 48000, channels: 6, samples: Int16Array.from({ length: n * 6 }, (_, i) => (i % 6 === 2 ? Math.round(Math.sin(i / 6 / 20) * 20000) : 0)) }));
    const p = await run(decodeAudio(path));
    expect(p).toMatchObject({ rate: 48000, channels: 2 });
    expect(frames(p)).toBe(n);
    expect(analyzeSample(p).peakDb).toBeGreaterThan(-20);
  });

  test("how loud it is doesn't depend on where it sits between the speakers", () => {
    const tone = (i: number) => Math.round(Math.sin(i / 20) * 16384);
    const stereo = (left: number, right: number) => ({ rate: 48000, channels: 2, samples: Int16Array.from({ length: 9600 }, (_, i) => tone(i >> 1) * (i % 2 ? right : left)) });
    const centre = analyzeSample(stereo(1, 1));
    // Hard left, and out of phase: a mono mix reads these 6 dB low and silent.
    for (const p of [stereo(1, 0), stereo(1, -1)]) {
      expect(analyzeSample(p)).toMatchObject({ peakDb: centre.peakDb, rmsDb: centre.rmsDb, silence: centre.silence });
      expect(heard(p)).toMatchObject({ silent: false, peakDb: heard(stereo(1, 1)).peakDb });
    }
  });

  test("the synth is deterministic and normalised", () => {
    const spec = { seconds: 0.2, layers: [{ wave: "noise" as const, decayMs: 30 }, { wave: "sine" as const, freq: 200, freqEnd: 50, decayMs: 80 }] };
    const a = renderSynth(spec), b = renderSynth(spec);
    expect(a.samples).toEqual(b.samples);
    expect(frames(a)).toBe(9600);
    expect(Math.max(...a.samples.map(Math.abs))).toBe(Math.round(Math.pow(10, -1 / 20) * 32767));
    expect(() => renderSynth({ seconds: 0, layers: [] })).toThrow();
  });
});

describe("pad blocks and project settings", () => {
  test("PADCONF.BIN round trip and parameter diffs", () => {
    const b = newSampleBlock(17, 512 + 48000 * 4, "LOOP", { bpm: 93 });
    const conf = buildPadconf({ name: "T", tempo: 90, padNames: [], pads: [b] });
    expect(parsePadconf(conf).padNames[17]).toBe("LOOP");
    const back = blockFromPadconf(conf, 17);
    expect(back.body).toEqual(b.body);
    const edited = planEdit(b, { level: 10, loopTop: 1000, groove: "16beat <", name: "LOOP 2" }, 2).next;
    const d = diffBlocks(b, edited, 2);
    expect(d.name).toBe("LOOP 2");
    expect(d.params).toEqual(expect.arrayContaining([{ id: 0x69, value: 10 }, { id: 0x71, value: 1000 }, { id: 0x8a, value: 5 }]));
    expect(describeBlock(edited, 2)).toMatchObject({ bpm: 93, loopTop: 1000, groove: "16beat <" });
  });

  test("settings words: bank tempo in bits 1-16, protect in bit 0, volume as 127 - v in half-words", () => {
    const s = decodeSettings(3, encodeSettings({ project: 3, name: "X", tempo: 120, tempoSelect: "bank", banks: "ABCDEFGHIJ".split("").map((bank, k) => ({ bank, tempo: 80 + k, volume: 127 - k, protect: k % 2 === 1 })) }), "X");
    expect(s.banks[3]).toEqual({ bank: "D", tempo: 83, volume: 124, protect: true });
    expect(s.tempoSelect).toBe("bank");
    expect(parseSettingsReply(encodeSettingsReply(s))).toEqual(s);
    const plan = planSettings(s, { banks: [{ bank: "D", volume: 50 }] });
    expect(plan.params).toEqual([{ id: 0x35 + 3, value: 77 }]);
    expect(diffSettings(s, plan.next)).toEqual({ banks: [{ bank: "D", volume: 50 }] });
    expect(() => planSettings(s, { tempo: 500 })).toThrow(RangeError);
  });
});
