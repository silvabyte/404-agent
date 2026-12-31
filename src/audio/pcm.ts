/**
 * Audio on the host: decode local files to 48 kHz 16-bit PCM (the only thing the unit takes),
 * convert to and from the unit's `.SMP` format, and write WAVs. WAV is parsed natively;
 * everything else (and resampling) goes through ffmpeg.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { attempt, messageOf, Problem, type WriteRefused } from "../errors";
import { buildSmpHeader, parseSmpHeader } from "../formats/smp";

export const RATE = 48000;

/** Interleaved signed 16-bit PCM. */
export interface Pcm { rate: number; channels: number; samples: Int16Array }

export const frames = (p: Pcm) => p.samples.length / p.channels;

export function parseWav(b: Uint8Array): Pcm {
  const ascii = (o: number, n: number) => new TextDecoder("latin1").decode(b.slice(o, o + n));
  if (b.length < 12 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") throw new Error("not a WAV file");
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  let o = 12;
  while (o + 8 <= b.length) {
    const id = ascii(o, 4);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt ") {
      let format = v.getUint16(body, true);
      if (format === 0xfffe && size >= 26) format = v.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE sub-format
      fmt = { format, channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV data before fmt chunk");
      const end = Math.min(b.length, body + size);
      const bytes = fmt.bits / 8;
      const n = Math.floor((end - body) / bytes);
      const out = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const at = body + i * bytes;
        let x: number;
        if (fmt.format === 3 && fmt.bits === 32) x = v.getFloat32(at, true) * 32767;
        else if (fmt.format === 3 && fmt.bits === 64) x = v.getFloat64(at, true) * 32767;
        else if (fmt.format !== 1) throw new Error(`unsupported WAV format ${fmt.format}`);
        else if (fmt.bits === 16) x = v.getInt16(at, true);
        else if (fmt.bits === 8) x = (b[at]! - 128) << 8;
        else if (fmt.bits === 24) x = ((b[at + 2]! << 24) | (b[at + 1]! << 16) | (b[at]! << 8)) >> 16;
        else if (fmt.bits === 32) x = v.getInt32(at, true) / 65536;
        else throw new Error(`unsupported WAV bit depth ${fmt.bits}`);
        out[i] = Math.max(-32768, Math.min(32767, Math.round(x)));
      }
      return { rate: fmt.rate, channels: fmt.channels, samples: out.slice(0, out.length - (out.length % fmt.channels)) };
    }
    o = body + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}

export function encodeWav(p: Pcm): Uint8Array {
  const data = p.samples.length * 2;
  const b = new Uint8Array(44 + data);
  const v = new DataView(b.buffer);
  const put = (o: number, s: string) => b.set(new TextEncoder().encode(s), o);
  put(0, "RIFF"); v.setUint32(4, 36 + data, true); put(8, "WAVE");
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, p.channels, true);
  v.setUint32(24, p.rate, true); v.setUint32(28, p.rate * p.channels * 2, true); v.setUint16(32, p.channels * 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, data, true);
  for (let i = 0; i < p.samples.length; i++) v.setInt16(44 + i * 2, p.samples[i]!, true);
  return b;
}

export function hasFfmpeg(): boolean {
  return spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
}

/** Real audio and video files only: no playlists, which can point at other files or addresses. */
const FORMATS = "wav,w64,aiff,flac,mp3,ogg,mov,mp4,m4a,aac,matroska,webm,caf,au,ape,wv,asf,tta,ac3,avi,mpegts";
const FFMPEG_MS = 60_000;

const getFfmpeg = () => ({ darwin: "brew install ffmpeg", win32: "winget install Gyan.FFmpeg, then open a new terminal" } as Record<string, string>)[process.platform] ?? "Arch: sudo pacman -S ffmpeg";

/** Run ffmpeg on a local file, returning WAV bytes. Stopped after a minute, or 20 minutes of sound. */
export const ffmpegToWav = Effect.fnUntraced(function* (input: string, args: string[] = [], timeoutMs = FFMPEG_MS): Effect.fn.Return<Uint8Array, Problem> {
  const start = Effect.try({
    try: () => Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe", "-format_whitelist", FORMATS, "-i", `file:${input}`, ...args, "-t", "1200", "-c:a", "pcm_s16le", "-f", "wav", "-"],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
    catch: (e) => new Problem({ message: `ffmpeg is needed for this (${getFfmpeg()}): ${messageOf(e)}` }),
  });
  const [out, err, code] = yield* Effect.acquireUseRelease(
    start,
    (p) => Effect.tryPromise({
      try: () => Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]),
      catch: (e) => new Problem({ message: `ffmpeg failed on ${input}: ${messageOf(e)}` }),
    }),
    (p) => Effect.sync(() => p.kill("SIGKILL")),
  ).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.fail(new Problem({ message: `ffmpeg took too long on ${input}` })) }));
  if (code !== 0) return yield* new Problem({ message: `ffmpeg failed on ${input}: ${err.trim().slice(0, 400)}` });
  return new Uint8Array(out);
});

/**
 * A local file through ffmpeg, as 48 kHz mono or stereo. Surround is mixed down: its first two channels alone would leave
 * out the centre, where a film's voices are.
 */
export const ffmpegToPcm = (path: string, filters?: string): Effect.Effect<Pcm, Problem | WriteRefused> =>
  Effect.flatMap(ffmpegToWav(path, ["-af", `${filters ? `${filters},` : ""}aformat=channel_layouts=mono|stereo`, "-ar", String(RATE)]), (wav) => attempt(() => parseWav(wav)));

/** Decode any local audio file to 48 kHz 16-bit mono/stereo PCM. */
export const decodeAudio = Effect.fnUntraced(function* (path: string): Effect.fn.Return<Pcm, Problem | WriteRefused> {
  const bytes = yield* attempt(() => readFileSync(path));
  const direct = yield* Effect.orElseSucceed(attempt(() => parseWav(bytes)), () => null);
  return direct?.rate === RATE && direct.channels <= 2 ? direct : yield* ffmpegToPcm(path);
});

/** PCM -> `.SMP` bytes (RFWV header + big-endian PCM). */
export function pcmToSmp(p: Pcm): Uint8Array {
  if (p.rate !== RATE) throw new Error(`SMP needs ${RATE} Hz, got ${p.rate}`);
  if (p.channels !== 1 && p.channels !== 2) throw new Error("SMP is mono or stereo");
  const n = frames(p);
  const out = new Uint8Array(512 + p.samples.length * 2);
  out.set(buildSmpHeader(n, p.channels));
  const v = new DataView(out.buffer);
  for (let i = 0; i < p.samples.length; i++) v.setInt16(512 + i * 2, p.samples[i]!, false);
  return out;
}

export function smpToPcm(b: Uint8Array): Pcm {
  const info = parseSmpHeader(b);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = Math.floor((b.length - 512) / 2);
  const s = new Int16Array(n - (n % info.channels));
  for (let i = 0; i < s.length; i++) s[i] = v.getInt16(512 + i * 2, false);
  return { rate: info.sampleRate, channels: info.channels, samples: s };
}

export function peakDb(p: Pcm): number {
  let peak = 0;
  for (const x of p.samples) peak = Math.max(peak, Math.abs(x));
  return peak ? Math.round(20 * Math.log10(peak / 32768) * 10) / 10 : -Infinity;
}
