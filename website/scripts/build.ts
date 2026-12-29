// Build the static site into dist/. No bundler: the site is plain HTML, CSS and JS.
//
// The promo film is committed in media/ (promo.mp4 and its poster, promo.jpg), so CI builds
// include it. To swap in a new cut: `bun run film /path/to/new.mp4`, then commit media/.
//   PROMO_VIDEO=/path/to.mp4  build with another file (a poster is cut with ffmpeg)
//   NO_FILM=1                 build without the film section
//   REQUIRE_FILM=1            fail if there's no film (CI sets this)
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cutPoster } from "./poster";

const root = resolve(import.meta.dir, "..");
const src = join(root, "src");
const dist = join(root, "dist");
const committed = { video: join(root, "media/promo.mp4"), poster: join(root, "media/promo.jpg") };

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(src, dist, { recursive: true });

// A content hash in the URL: /media/ is cached for a day, and a new cut should show up at once.
function mediaUrl(name: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(dist, "media", name))).digest("hex");
  return `/media/${name}?v=${hash.slice(0, 10)}`;
}

function addFilm(): string | null {
  if (process.env.NO_FILM === "1") return null;
  const video = process.env.PROMO_VIDEO ?? committed.video;
  if (!existsSync(video)) return null;
  mkdirSync(join(dist, "media"), { recursive: true });
  cpSync(video, join(dist, "media/promo.mp4"));
  let hasPoster = false;
  if (video === committed.video && existsSync(committed.poster)) {
    cpSync(committed.poster, join(dist, "media/promo.jpg"));
    hasPoster = true;
  } else {
    hasPoster = cutPoster(video, join(dist, "media/promo.jpg")) === null;
  }
  console.log(`film: ${video}${hasPoster ? "" : " (no poster: ffmpeg failed)"}`);
  return `<section class="sec film" id="film">
    <div class="side">
      <h2>the film.</h2>
      <p>the whole idea in thirty-four seconds.</p>
    </div>
    <div>
      <video controls playsinline preload="none"${hasPoster ? ` poster="${mediaUrl("promo.jpg")}"` : ""} src="${mediaUrl("promo.mp4")}"></video>
    </div>
  </section>`;
}

const film = addFilm();
if (film === null) {
  if (process.env.REQUIRE_FILM === "1") {
    console.error(`film: missing (${process.env.PROMO_VIDEO ?? committed.video}), and REQUIRE_FILM=1`);
    process.exit(1);
  }
  console.log("film: none");
}
const html = readFileSync(join(src, "index.html"), "utf8").replace("<!--FILM-->", film ?? "");
writeFileSync(join(dist, "index.html"), html);
console.log(`built ${dist}`);
