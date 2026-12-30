/** Any file on the unit, to and from the computer. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { attempt } from "../../errors";
import { clip } from "../brief";
import { CHANGES, READS } from "../schemas";
import { fail, ok, type Kit } from "../tool";

export function fileTools(kit: Kit) {
  const { session, computer, tool } = kit;
  const { changed } = kit.audio;

  tool("write_file", {
    title: "Write any file on the unit",
    description:
      "Write any file on the unit (ROLAND/SP-404MKII/...) or SD card (SD:...) from a local file, text or base64. Firmware files are refused. Undoable.",
    inputSchema: z.object({
      path: z.string().min(1).describe("e.g. ROLAND/SP-404MKII/PROJECT_01/PICTURE/screen_saver_1.bmp or SD:IMPORT/loop.wav"),
      fromFile: z.string().optional().describe("Local file to copy"),
      text: z.string().optional(),
      base64: z.string().optional(),
    }),
    annotations: CHANGES,
  }, function* ({ path, fromFile, text, base64 }) {
    const source = fromFile ? yield* computer.files.read(fromFile) : undefined;
    const data = source !== undefined ? yield* attempt(() => new Uint8Array(readFileSync(source))) : text !== undefined ? new TextEncoder().encode(text) : base64 !== undefined ? new Uint8Array(Buffer.from(base64, "base64")) : null;
    if (!data) return fail("give fromFile, text or base64");
    const r = yield* session.writeFile(path, data);
    return ok({ wrote: r.path, bytes: r.bytes, ...changed(r.change), ...(r.warnings.length ? { warnings: r.warnings } : {}) });
  });

  tool("delete_file", {
    title: "Delete a file on the unit",
    description: "Delete a file on the unit or SD card. Firmware files are refused. Undoable.",
    inputSchema: z.object({ path: z.string().min(1) }),
    annotations: CHANGES,
  }, function* ({ path }) {
    const r = yield* session.deleteFile(path);
    return ok({ deleted: r.path, ...changed(r.change) });
  });

  tool("read_file", {
    title: "Download a file from the unit",
    description: "Copy a file from the unit to the computer. The start of a text file is also shown.",
    inputSchema: z.object({ path: z.string().min(1), saveAs: z.string().optional().describe("Local path (default the sounds/downloads folder)"), show: z.number().int().min(0).max(15000).optional().describe("Show at most this many characters of a text file, default 2000") }),
    annotations: READS,
  }, function* ({ path, saveAs, show }) {
    yield* session.ensure();
    const data = yield* (yield* session.requireClient()).readFile(path, 1 << 30);
    const out = saveAs ? yield* computer.files.write(saveAs) : join(computer.soundsDir(), "..", "downloads", basename(path.replace(/^SD:/, "")));
    yield* attempt(() => {
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, data);
    });
    const textual = data.length < 16384 && !data.some((b) => b === 0);
    return ok({ path: out, bytes: data.length }, ...(textual ? [clip(new TextDecoder().decode(data), show ?? 2000, "The whole file is on the computer, or ask for more with show")] : []));
  });

  tool("import_audio", {
    title: "Send audio to the unit's IMPORT folder",
    description: "Copy a local audio file to SD:IMPORT for loading by hand on the unit. To put it on a pad directly, use load_sample. Undoable.",
    inputSchema: z.object({ path: z.string().describe("Local file path"), name: z.string().max(64).optional().describe("File name on the card") }),
    annotations: CHANGES,
  }, function* ({ path, name }) {
    const r = yield* session.importAudio(yield* computer.files.read(path), name ?? basename(path));
    return ok({ wrote: r.wrote, ...changed(r.change) });
  });
}
