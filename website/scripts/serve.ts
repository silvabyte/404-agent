// Serve dist/ locally, with the same 404 page Cloudflare will use. `bun run dev` rebuilds first.
import { existsSync } from "node:fs";
import { join, normalize, resolve } from "node:path";

const dist = resolve(import.meta.dir, "../dist");
const port = Number(process.env.PORT ?? 8404);

Bun.serve({
  port,
  fetch(req) {
    let path = decodeURIComponent(new URL(req.url).pathname);
    if (path.endsWith("/")) path += "index.html";
    const file = normalize(join(dist, path));
    if (!file.startsWith(dist)) return new Response("no", { status: 400 });
    if (existsSync(file)) return new Response(Bun.file(file));
    if (existsSync(file + ".html")) return new Response(Bun.file(file + ".html"));
    return new Response(Bun.file(join(dist, "404.html")), { status: 404, headers: { "content-type": "text/html" } });
  },
});
console.log(`http://localhost:${port}`);
