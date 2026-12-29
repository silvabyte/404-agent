// Cut a poster frame from the film with ffmpeg. By default it's the end card, 2 s before the end,
// so it works for a cut of any length. `at` (seconds from the start) picks another frame.
import { existsSync, rmSync } from "node:fs";

/** Returns null if the poster was written, or what went wrong. */
export function cutPoster(video: string, poster: string, at?: string): string | null {
  rmSync(poster, { force: true });
  const seek = at ? ["-ss", at] : ["-sseof", "-2"];
  const cut = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", ...seek, "-i", video, "-frames:v", "1", "-vf", "scale=1280:-1", "-q:v", "4", poster]);
  if (cut.exitCode !== 0) return cut.stderr.toString().trim();
  // ffmpeg exits 0 without writing a frame when the seek is past the end.
  return existsSync(poster) ? null : `no frame at ${at ?? "-2"} s`;
}
