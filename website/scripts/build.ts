// Build the static site into dist/. No bundler: the site is plain HTML, CSS and JS.
//
// The promo film is optional and not committed (it's ~10 MB and still being revised).
// If PROMO_VIDEO (or the default path below) exists, it's copied in, a poster frame is cut
// with ffmpeg, and the film section is added to the page. Otherwise the section is left out.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const src = join(root, "src");
const dist = join(root, "dist");
const promo = process.env.PROMO_VIDEO ?? join(homedir(), "code/404-agent-promo/404-agent-promo-v2.mp4");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(src, dist, { recursive: true });

let html = readFileSync(join(src, "index.html"), "utf8");
let film = "";
if (process.env.NO_FILM !== "1" && existsSync(promo)) {
  mkdirSync(join(dist, "media"), { recursive: true });
  cpSync(promo, join(dist, "media/promo.mp4"));
  const poster = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-ss", "38", "-i", promo, "-frames:v", "1", "-vf", "scale=1280:-1", "-q:v", "4", join(dist, "media/promo.jpg")]);
  const hasPoster = poster.exitCode === 0;
  film = `<section class="sec film" id="film">
    <div class="side">
      <h2>the film.</h2>
      <p>the whole idea in forty seconds.</p>
    </div>
    <div>
      <video controls playsinline preload="none"${hasPoster ? ' poster="/media/promo.jpg"' : ""} src="/media/promo.mp4"></video>
    </div>
  </section>`;
  console.log(`film: ${promo}${hasPoster ? "" : " (no poster: ffmpeg failed)"}`);
} else {
  console.log("film: none (set PROMO_VIDEO to include one)");
}
html = html.replace("<!--FILM-->", film);
writeFileSync(join(dist, "index.html"), html);
console.log(`built ${dist}`);
