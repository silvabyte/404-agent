/**
 * The MCP server: exposes a LiveSession to whatever agent connects (Claude Code, or any MCP
 * client). Tools are primitives (see, measure, play, read, change, undo); the agent decides
 * what to do with them. Every change to the unit is versioned; only firmware is off limits.
 *
 * The MCP SDK speaks the protocol. The tools themselves are Effects (tool.ts, tools/).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Effect, Layer } from "effect";
import { z } from "zod";
import { Session } from "../live/session";
import { recordCalls } from "../sessions/mcp";
import { PadAudio } from "./audio";
import { anyFiles, type LocalFiles } from "./files";
import { guide, GUIDES, INSTRUCTIONS } from "./guide";
import { FOCUS, promptDescription, PROMPTS, promptText } from "./prompts";
import { Computer, registrar, type Kit } from "./tool";
import { catalogTools } from "./tools/catalog";
import { fileTools } from "./tools/files";
import { instrumentTools } from "./tools/instruments";
import { listenTools } from "./tools/listen";
import { padTools } from "./tools/pads";
import { patternTools } from "./tools/patterns";
import { playTools } from "./tools/play";
import { readTools } from "./tools/read";
import { settingsTools } from "./tools/settings";
import { soundTools } from "./tools/sounds";
import { undoTools } from "./tools/undo";

export interface ComputerOptions {
  storeDir: () => string;
  /** Default: a sounds folder beside storeDir. */
  soundsDir?: () => string;
  /** Which files on this computer the agent may use. Default: any. A hosted agent gets a narrower set (files.ts). */
  files?: LocalFiles;
}

/** This computer, as the tools see it. */
export const computerLayer = (o: ComputerOptions) => Layer.succeed(Computer, {
  storeDir: o.storeDir,
  soundsDir: () => {
    const d = o.soundsDir?.() ?? join(o.storeDir(), "..", "sounds");
    mkdirSync(d, { recursive: true });
    return d;
  },
  files: o.files ?? anyFiles,
});

export const createServer = (version: string): Effect.Effect<McpServer, never, Session | Computer> => Effect.gen(function* () {
  const session = yield* Session;
  const computer = yield* Computer;
  const server = new McpServer({ name: "sp404", title: "SP-404MKII live", version }, { instructions: INSTRUCTIONS });

  const { recorder } = session.opts;
  const calls = recorder && recordCalls(server, recorder);

  const kit: Kit = {
    session, computer,
    audio: new PadAudio(session),
    project: (given) => given ? Effect.succeed(given) : session.currentProject(),
    tool: registrar(server, session, calls),
  };
  // The order agents see them in.
  for (const add of [listenTools, readTools, catalogTools, playTools, patternTools, instrumentTools, soundTools, padTools, settingsTools, fileTools, undoTools]) add(kit);

  for (const { uri, name, ...about } of GUIDES)
    server.registerResource(name, uri, about, async () => ({ contents: [{ uri, mimeType: about.mimeType, text: guide(session.firmware, uri)! }] }));

  for (const p of PROMPTS)
    server.registerPrompt(p.name, {
      title: p.title,
      description: promptDescription(p),
      argsSchema: z.object({ focus: z.string().optional().describe(FOCUS) }),
    }, ({ focus }) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: promptText(p, focus) } }] }));

  return server;
});
