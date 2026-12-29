# 404-agent website

The 404-agent landing page. Plain HTML, CSS and JS: no framework, no bundler. It deploys to Cloudflare as static assets.

```
src/            the site (index.html, style.css, app.js, 404.html, fonts, og.jpg, favicon.svg, apple-touch-icon.png)
scripts/        build.ts (src -> dist) and serve.ts (local server)
wrangler.jsonc  Cloudflare Workers config, static assets only
screenshots/    desktop (1440 px) and phone (390 px) captures, for review (-v2: the current copy and icon)
```

## Run it locally

```sh
cd website
bun install          # only wrangler, for preview and deploy
bun run dev          # build, then serve on http://localhost:8404
bun run preview      # build, then run it in wrangler's local Cloudflare runtime
```

## The promo film

The film isn't committed (about 10 MB, and still being revised). `bun run build` copies it in from
`~/code/404-agent-promo/404-agent-promo-v2.mp4` if that file exists, cuts a poster frame with
ffmpeg, and adds "the film" section to the page. Use another file with `PROMO_VIDEO=/path/to.mp4`, or
build without it with `NO_FILM=1`. Without the file, the section is left out.

## Deploy to Cloudflare

Free plan, no paid features. Nothing has been deployed yet.

```sh
cd website
bunx wrangler login          # once
bun run deploy               # build and deploy to 404-agent-site.<account>.workers.dev
bun run deploy:preview       # later changes: upload a version with a preview URL, without making it live
```

Then add the domain in the dashboard: Workers & Pages > 404-agent-site > Settings > Domains & Routes.
The site has no hardcoded domain. Once the domain is picked, consider making `og:image` in
`src/index.html` an absolute URL (some link previews ignore relative ones).

Unknown paths get `404.html` with a 404 status (`not_found_handling` in `wrangler.jsonc`).
Headers and caching are in `src/_headers`.

## Fonts

IBM Plex Mono and Anton, both SIL Open Font License, self-hosted from `@fontsource` (licenses in `src/fonts/`).
