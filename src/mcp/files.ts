/**
 * Which files on this computer an agent may use. An agent on this computer can use any. One that comes in through
 * a server gets less, so a leaked key can play with the 404 but can't take over the computer:
 *   - nothing hidden (~/.ssh, ~/.config, ~/.bashrc, and ~/Library on macOS or AppData on Windows)
 *   - saves go to new files, in the home folder or a mounted drive
 *   - ffmpeg filters that only process sound (loudnorm is left out: it can write a stats file)
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Effect } from "effect";
import { attempt, Problem, type WriteRefused } from "../errors";

type Allowed<A> = Effect.Effect<A, Problem | WriteRefused>;

export interface LocalFiles {
  /** The path to read, if it's allowed. */
  read(path: string): Allowed<string>;
  /** The path to save to, if it's allowed. */
  write(path: string): Allowed<string>;
  /** Fails for an ffmpeg filter chain that isn't allowed. */
  filters(chain: string): Allowed<void>;
}

export const anyFiles: LocalFiles = { read: Effect.succeed, write: Effect.succeed, filters: () => Effect.void };

const refuse = (message: string) => new Problem({ message });

const SOUND_FILTERS = new Set(("acompressor acontrast acrossover acrusher adeclick adeclip adecorrelate adelay aecho aemphasis aexciter afade afftdn aformat agate alimiter allpass aloop anlmdn apad aphaser apulsator aresample areverse asetnsamples asetpts asetrate asoftclip asubboost asubcut asupercut asuperpass asuperstop atempo atrim bandpass bandreject bass channelmap chorus compand crossfeed crystalizer dcshift deesser dynaudnorm earwax equalizer extrastereo flanger haas highpass highshelf lowpass lowshelf mcompand pan rubberband silenceremove speechnorm stereotools stereowiden superequalizer tiltshelf treble tremolo vibrato virtualbass volume").split(" "));

const windows = process.platform === "win32", mac = process.platform === "darwin";

/** Home, and the places other drives show up. On Windows those are letters, so they're looked at one by one (otherDrive). */
const roots = (home: string) => (windows ? [home] : mac ? [home, "/Volumes", "/tmp"] : [home, "/media", "/mnt", "/run/media", "/tmp"]);

/** The drive a Windows path is on, unless it's the one with Windows or the home folder on it. */
function otherDrive(path: string, home: string): string[] {
  const drive = /^[a-z]:/i.exec(path)?.[0].toUpperCase();
  return windows && drive && drive !== home.slice(0, 2).toUpperCase() && drive !== (process.env.SystemDrive ?? "C:").toUpperCase() ? [drive] : [];
}

/**
 * Hidden, or where the system keeps what ~/.config has on Linux: settings, passwords, and programs that start by themselves.
 * Dropbox, iCloud and the like are in ~/Library too, and those are the person's own files.
 */
function isPrivate(parts: string[], inHome: boolean): boolean {
  if (parts.some((s) => s.startsWith("."))) return true;
  const [first, second] = parts.map((s) => s.toLowerCase());
  if (mac) return inHome && first === "library" && second !== "cloudstorage" && second !== "mobile documents";
  // PowerShell runs what's in its own folder, which is in Documents.
  return windows && (inHome && first === "appdata" || parts.some((s) => /^(windows)?powershell$/i.test(s)));
}

export function remoteFiles(own: string, home = homedir(), places = roots(home)): LocalFiles {
  // The native one also gives the name as it's on the disk, for systems where LIBRARY and Library are one folder.
  const truePath = windows || mac ? realpathSync.native : realpathSync;
  /** Follow links in the part that exists, so a link can't point somewhere it shouldn't. */
  const real = (p: string): string => (existsSync(p) ? truePath(p) : dirname(p) === p ? p : join(real(dirname(p)), basename(p)));
  const fold = (p: string) => (windows || mac ? p.toLowerCase() : p);
  const inside = (p: string, dir: string) => fold(p) === fold(dir) || fold(p).startsWith(fold(dir) + sep);
  const check = (path: string): string => {
    const asked = resolve(home, path.replace(windows ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/, home));
    // Before looking: Windows signs in to a server it's asked about. A second colon is a hidden part of a file.
    if (windows && !/^[a-z]:[^:]*$/i.test(asked)) throw refuse(`${path} isn't a file on this computer's drives. Copy it to the home folder first.`);
    const p = real(asked);
    // 404-agent's own sounds, patterns and backups are under a hidden folder.
    for (const d of ["sounds", "patterns", "downloads", "projects"]) if (inside(p, real(join(own, d))) && !fold(p).includes(`${sep}.git`)) return p;
    const allowed = [...places, ...otherDrive(p, home)], trueHome = real(home);
    const root = allowed.map((r) => (r.length === 2 ? r : real(r))).find((r) => inside(p, r));
    if (!root) throw refuse(`${path} is outside the home folder. Copy it there first.`);
    // Both ways round: a visible link to a hidden file, and a hidden link to a visible one (dotfiles repos).
    const hidden = (x: string, base: string) => isPrivate(x.slice(base.length).split(sep).filter(Boolean).map((s) => (windows ? s.replace(/[. ]+$/, "") || s : s)), fold(base) === fold(home) || fold(base) === fold(trueHome));
    if (hidden(p, root) || hidden(asked, allowed.find((r) => inside(asked, r)) ?? "")) throw refuse(`${path} is hidden. Agents that connect through a server can't use hidden files.`);
    // Its key and settings: hidden by default, but SP404_AGENT_HOME can put them anywhere.
    if (inside(p, real(own))) throw refuse(`${path} is 404-agent's own. Agents that connect through a server can use its sounds, patterns, downloads and projects.`);
    return p;
  };
  return {
    read: (path) => attempt(() => check(path)),
    write: (path) => attempt(() => {
      const p = check(path);
      if (existsSync(p)) throw refuse(`${path} already exists. Pick a new name.`);
      return p;
    }),
    filters: (chain) => attempt(() => {
      if (/['"\\]/.test(chain)) throw refuse("leave quotes and backslashes out of filters");
      // ffmpeg reads "/option=FILE" as "take the value from this file".
      if (/(^|[=:,;\]\s])\//.test(chain)) throw refuse("filters can't read values from files");
      // Commas inside brackets, as in volume=enable=between(t,1,2), would be read as filter names and refused.
      for (const f of chain.split(/[,;]/)) {
        const name = f.trim().replace(/^(\[[^\]]*\]\s*)+/, "").split(/[=@\s[]/)[0]!;
        if (!SOUND_FILTERS.has(name)) throw refuse(`the ffmpeg filter "${name}" isn't available through a server`);
      }
    }),
  };
}
