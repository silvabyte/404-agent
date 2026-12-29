// Swap in a new cut of the promo film: copies it to media/promo.mp4 and cuts media/promo.jpg
// (the poster, 2 s before the end; POSTER_AT=12 for another frame). Commit media/ afterwards; the next deploy picks it up.
//   bun run film ~/code/404-agent-promo/404-agent-promo-v3.mp4
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { cutPoster } from "./poster";

const from = process.argv[2];
if (!from || !existsSync(from)) {
  console.error("usage: bun run film /path/to/promo.mp4");
  process.exit(1);
}
const media = resolve(import.meta.dir, "../media");
mkdirSync(media, { recursive: true });
copyFileSync(from, join(media, "promo.mp4"));
const at = process.env.POSTER_AT;
const failed = cutPoster(join(media, "promo.mp4"), join(media, "promo.jpg"), at);
if (failed !== null) {
  console.error(`ffmpeg couldn't cut the poster: ${failed}`);
  process.exit(1);
}
console.log(`media/promo.mp4 <- ${from}\nmedia/promo.jpg  (poster at ${at ? `${at} s` : "2 s before the end"})\nnow commit website/media/`);
