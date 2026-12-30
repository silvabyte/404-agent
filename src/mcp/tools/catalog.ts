/** Search every sound there is to play with: DOOM OS's, the card's, and what's on pads. */
import { Effect } from "effect";
import { z } from "zod";
import { FEELS } from "../../catalog/feels";
import { nameless, searchCard, searchDoom, searchPads } from "../../catalog/search";
import { readRequest } from "../../catalog/tags";
import { messageOf } from "../../errors";
import { READS } from "../schemas";
import { fail, ok, type Kit } from "../tool";

const SOURCES = ["doomos", "card", "pads"] as const;

export function catalogTools(kit: Kit) {
  const { session, tool } = kit;

  tool("find_sounds", {
    title: "Find sounds by style",
    description:
      "Pick sounds for a style, era, machine or kind of sound, like \"80s new wave beats\", \"FM synth\", \"dusty boom bap snare\" or \"808 cowbell\". Searches DOOM OS's instruments and kits, the SD card (it knows what drum machines are from when and what music they're known for), and pads in all projects. Best first. Put artists and songs in style words yourself. Known styles come with a tempo and what the parts usually do. Load your picks together with load_kit: from the card, pads whose file is folder/name; from DOOM OS, pads whose instrument is one of the sounds, or a kit by name. For exact file names, use find_files.",
    inputSchema: z.object({
      query: z.string().min(1).max(200),
      sources: z.array(z.enum(SOURCES)).min(1).optional().describe("Default all"),
      path: z.string().optional().describe("Folder on the card to search, default SD:IMPORT"),
      limit: z.number().int().min(1).max(12).optional().describe("Most results of each kind, default 6"),
      everywhere: z.boolean().optional().describe("Look in every folder of the card, not only the likely ones. Can take 40 s"),
    }),
    annotations: READS,
  }, function* ({ query, sources, path, limit = 6, everywhere }) {
    const w = readRequest(query);
    const { beat, machines, said: _, words: unknown, ...asked } = w;
    const understood = Object.fromEntries(Object.entries({ ...asked, machine: machines }).filter(([, v]) => v.length));
    if (!Object.keys(understood).length && !unknown.length && !beat) return fail("say what kind of sound, like \"80s new wave drums\" or \"FM bass\"");
    yield* session.ensure();
    const client = yield* session.requireClient();
    const from = new Set(sources ?? SOURCES), notes: string[] = [];
    /** One that can't be searched (no card in the unit) doesn't keep the others from answering. */
    const attempt = <A, E>(what: string, search: Effect.Effect<A, E>) => search.pipe(Effect.catch((e) => Effect.sync(() => { notes.push(`${what}: ${messageOf(e)}`); return undefined; })));

    const doom = from.has("doomos") && session.firmware !== "stock" ? searchDoom(w, limit) : undefined;
    const pads = from.has("pads") ? yield* attempt("Couldn't search the pads", searchPads(client, w, { limit, doom: session.firmware !== "stock" })) : undefined;
    // Under the 60 s that clients wait for an answer.
    const card = from.has("card") ? yield* attempt("Couldn't search the card", searchCard(client, path ?? "SD:IMPORT", w, { limit, budgetMs: 40_000, everywhere })) : undefined;
    if (doom?.builtInKits.length) notes.push("builtInKits are loaded on the unit (or copied with load_kit's copyFrom, from a project that has one).");
    if (doom && session.firmware === "unknown") notes.push("The doomos results are only there if the unit runs DOOM OS.");
    if (card?.left) notes.push(`${card.left} less likely folder(s) on the card weren't looked in.`);
    const found = [doom?.kits, doom?.instruments, doom?.builtInKits, card?.folders, pads].flatMap((x): unknown[] => x ?? []);
    const nowhere = nameless(unknown, JSON.stringify(found));
    if (!found.length) notes.push(`Nothing fits. Say it in other style words: an era, a genre, a machine or a kind of sound${card?.left ? ", or pass everywhere: true to look in every folder on the card" : ""}.`);
    const feels = Object.fromEntries([...w.genre, ...w.character, ...w.era].filter((t) => FEELS[t]).slice(0, 2).map((t) => [t, FEELS[t]]));
    return ok({
      understood,
      ...(nowhere.length ? { notKnown: nowhere } : {}),
      ...(Object.keys(feels).length ? { feel: feels } : {}),
      ...(doom ? { doomos: doom } : {}),
      ...(card ? { card: card.folders } : {}),
      ...(pads ? { pads } : {}),
      ...(notes.length ? { note: notes.join(" ") } : {}),
    });
  });
}
