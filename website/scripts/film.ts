// Swap in a new cut of the promo film: copies it to media/promo.mp4 and cuts media/promo.jpg
// (the poster, 38 s in). Commit media/ afterwards; the next deploy picks it up.
//   bun run film ~/code/404-agent-promo/404-agent-promo-v3.mp4
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const from = process.argv[2];
if (!from || !existsSync(from)) {
  console.error("usage: bun run film /path/to/promo.mp4");
  process.exit(1);
}
const media = resolve(import.meta.dir, "../media");
mkdirSync(media, { recursive: true });
copyFileSync(from, join(media, "promo.mp4"));
const at = process.env.POSTER_AT ?? "38";
const cut = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-ss", at, "-i", join(media, "promo.mp4"), "-frames:v", "1", "-vf", "scale=1280:-1", "-q:v", "4", join(media, "promo.jpg")]);
if (cut.exitCode !== 0) {
  console.error(`ffmpeg couldn't cut the poster: ${cut.stderr.toString().trim()}`);
  process.exit(1);
}
console.log(`media/promo.mp4 <- ${from}\nmedia/promo.jpg  (poster at ${at} s)\nnow commit website/media/`);
