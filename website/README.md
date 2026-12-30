# 404-agent website

The 404-agent landing page. Plain HTML, CSS and JS: no framework, no bundler. It deploys to Cloudflare as static assets.

```
src/            the site (index.html, style.css, app.js, 404.html, fonts, og.jpg, favicon.svg, apple-touch-icon.png, robots.txt, sitemap.xml, install.sh for Linux and macOS, install.ps1 for Windows)
scripts/        build.ts (src -> dist), serve.ts (local server), film.ts (swap in a new cut of the film), poster.ts (cut its poster)
wrangler.jsonc  Cloudflare Workers config, static assets only
media/          the promo film and its poster (committed, see below)
screenshots/    desktop (1440 px) and phone (390 px) captures, for review (-v4: the current copy)
```

## Run it locally

```sh
cd website
bun install          # only wrangler, for preview and deploy
bun run dev          # build, then serve on http://localhost:8404
bun run preview      # build, then run it in wrangler's local Cloudflare runtime
```

## The promo film

The film is committed: `media/promo.mp4` (about 9 MB) and its poster `media/promo.jpg`. `bun run build`
copies both into `dist/media/` and adds "the film" section to the page, so CI deploys include it.

To swap in a new cut, run `bun run film ~/code/404-agent-promo/404-agent-promo-v3.mp4`. It copies the file and
cuts a new poster from the end card, 2 s before the end (`POSTER_AT=12` for another frame). If the length changed,
update "thirty-four seconds" in `scripts/build.ts`. Commit `website/media/`, and the next deploy ships it.
Each new cut adds its size to the git history, so commit finished cuts, not drafts.

For a one-off build with another file, set `PROMO_VIDEO=/path/to.mp4` (needs ffmpeg for the poster). `NO_FILM=1`
builds without the film. `REQUIRE_FILM=1`, which `bun run check` and CI set, fails the build if the film is missing.

## Deploy

The site is at https://404agent.dev: a Cloudflare Worker with static assets only, on the free plan.
`wrangler.jsonc` sets the account and attaches 404agent.dev as a custom domain on deploy. Cloudflare creates
the DNS record and the certificate.

**CI** (`.github/workflows/site.yml`): every push to main that changes `website/` builds the site, checks it
(film, poster, canonical URL, 25 MiB per-file limit: `.github/scripts/check-site-dist.sh`), and runs
`wrangler deploy`. Branches and pull requests get the build and a dry run (`.github/workflows/ci.yml`). To
redeploy without a change, use Actions > Site > Run workflow.

One-time setup:

1. The `404agent.dev` zone is active on the Cloudflare account set in `wrangler.jsonc`, with no CNAME record
   on the apex (a custom domain can't replace one).
2. Create a Cloudflare API token (My Profile > API Tokens > Create Token > "Edit Cloudflare Workers"
   template). Account Resources: only this account. Zone Resources: only 404agent.dev.
3. Add it to GitHub as the repository secret `CLOUDFLARE_API_TOKEN`
   (Settings > Secrets and variables > Actions).

By hand:

```sh
cd website
bun run check                # build with the film, then wrangler deploy --dry-run
bunx wrangler login          # once
bun run deploy               # build and deploy (also attaches the domain)
bun run deploy:preview       # upload a version with a preview URL, without making it live
```

Unknown paths get `404.html` with a 404 status (`not_found_handling` in `wrangler.jsonc`).
Headers and caching are in `src/_headers`. `src/robots.txt` and `src/sitemap.xml` point at 404agent.dev.

## Fonts

IBM Plex Mono and Anton, both SIL Open Font License, self-hosted from `@fontsource` (licenses in `src/fonts/`).
