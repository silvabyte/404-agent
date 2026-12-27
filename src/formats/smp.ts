/**
 * `.SMP` samples: "RFWV" header with an MD5 of the format fields, then 16-bit big-endian
 * PCM at offset 512. Read-only in 404-agent (we import audio through the card's IMPORT
 * folder instead of writing pads directly).
 */
import { createHash } from "node:crypto";

export interface SmpInfo { sampleRate: number; channels: number; bits: number; frames: number; hashOk: boolean; seconds: number }

export function parseSmpHeader(b: Uint8Array): SmpInfo {
  if (b.length < 512 || new TextDecoder("latin1").decode(b.slice(0, 4)) !== "RFWV") throw new Error("not an SMP file");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const size = v.getUint32(4, false);
  const sampleRate = v.getUint32(8, false);
  const channels = v.getUint32(12, false);
  const bits = v.getUint32(16, false);
  const digest = createHash("md5").update(b.slice(4, 20)).digest();
  const hashOk = Buffer.from(b.slice(0x20, 0x30)).equals(digest);
  const frames = Math.max(0, (size + 8 - 512) / (channels * (bits / 8)));
  return { sampleRate, channels, bits, frames, hashOk, seconds: frames / sampleRate };
}

export function buildSmpHeader(frames: number, channels: number, sampleRate = 48000): Uint8Array {
  const b = new Uint8Array(512);
  const v = new DataView(b.buffer);
  b.set(new TextEncoder().encode("RFWV"));
  v.setUint32(4, frames * channels * 2 + 504, false);
  v.setUint32(8, sampleRate, false);
  v.setUint32(12, channels, false);
  v.setUint32(16, 16, false);
  b.set(createHash("md5").update(b.slice(4, 20)).digest(), 0x20);
  return b;
}
