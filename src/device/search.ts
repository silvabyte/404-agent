/**
 * Finding files on the unit. Its file API can only list one folder at a time, one entry per question, so going through
 * a card with hundreds of folders takes a while. The likeliest folders are looked in first, and it stops when time is up.
 */
import { Effect } from "effect";
import type { DeviceError } from "../errors";
import type { Sp404Client } from "./client";

export interface Found {
  found: Array<{ path: string; folder: boolean }>;
  /** Folders looked in, and those that are left if time ran out or there was enough. */
  searched: number;
  left: number;
}

/** Lower case, with anything that isn't a letter or a digit as a space: "kick (909)" is kick 909. */
const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");

/** Files and folders under `root` with every word of `query` in their path. A folder that has them all is one result, not one per file in it. */
export const findFiles = Effect.fnUntraced(function* (client: Pick<Sp404Client, "listDir">, root: string, query: string, o: { limit: number; budgetMs: number }): Effect.fn.Return<Found, DeviceError> {
  const words = flat(query).split(" ").filter(Boolean);
  const top = root.replace(/\/+$/, "");
  const score = (path: string) => { const p = flat(path.slice(top.length)); return words.filter((w) => p.includes(w)).length; };
  const end = Date.now() + o.budgetMs;
  const todo = [{ path: top, score: 0 }];
  const found: Found["found"] = [];
  let searched = 0;
  while (todo.length && found.length < o.limit && (Date.now() < end || !searched)) {
    // The first of the best: folders near the top come before ones deeper down.
    const next = todo.reduce((best, t, i) => (t.score > todo[best]!.score ? i : best), 0);
    const [dir] = todo.splice(next, 1);
    const entries = yield* client.listDir(dir!.path);
    searched++;
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      const path = `${dir!.path}${dir!.path.endsWith(":") ? "" : "/"}${e.name}`, s = score(path);
      if (s === words.length) found.push({ path, folder: e.isDir });
      else if (e.isDir) todo.push({ path, score: s });
    }
  }
  const left = todo.length;
  return { found: found.slice(0, o.limit), searched, left: found.length > o.limit ? Math.max(1, left) : left };
});
