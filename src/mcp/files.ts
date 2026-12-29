/**
 * Which files on this computer an agent may use. An agent on this computer can use any. One that comes in through
 * a server gets less, so a leaked key can play with the 404 but can't take over the computer:
 *   - nothing hidden (~/.ssh, ~/.config, ~/.bashrc)
 *   - saves go to new files, in the home folder or a mounted drive
 *   - ffmpeg filters that only process sound (loudnorm is left out: it can write a stats file)
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface LocalFiles {
  /** The path to read, or throws. */
  read(path: string): string;
  /** The path to save to, or throws. */
  write(path: string): string;
  /** Throws for an ffmpeg filter chain that isn't allowed. */
  filters(chain: string): void;
}

export const anyFiles: LocalFiles = { read: (p) => p, write: (p) => p, filters: () => {} };

const SOUND_FILTERS = new Set(("acompressor acontrast acrossover acrusher adeclick adeclip adecorrelate adelay aecho aemphasis aexciter afade afftdn aformat agate alimiter allpass aloop anlmdn apad aphaser apulsator aresample areverse asetnsamples asetpts asetrate asoftclip asubboost asubcut asupercut asuperpass asuperstop atempo atrim bandpass bandreject bass channelmap chorus compand crossfeed crystalizer dcshift deesser dynaudnorm earwax equalizer extrastereo flanger haas highpass highshelf lowpass lowshelf mcompand pan rubberband silenceremove speechnorm stereotools stereowiden superequalizer tiltshelf treble tremolo vibrato virtualbass volume").split(" "));

export function remoteFiles(own: string, home = homedir(), roots = [home, "/media", "/mnt", "/run/media", "/tmp"]): LocalFiles {
  /** Follow links in the part that exists, so a link can't point somewhere it shouldn't. */
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : dirname(p) === p ? p : join(real(dirname(p)), basename(p)));
  const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);
  const check = (path: string): string => {
    const asked = resolve(home, path.replace(/^~(?=\/|$)/, home)), p = real(asked);
    // 404-agent's own sounds, patterns and backups are under a hidden folder.
    for (const d of ["sounds", "patterns", "downloads", "projects"]) if (inside(p, real(join(own, d))) && !p.includes(`${sep}.git`)) return p;
    const root = roots.map(real).find((r) => inside(p, r));
    if (!root) throw new Error(`${path} is outside the home folder. Copy it there first.`);
    // Both ways round: a visible link to a hidden file, and a hidden link to a visible one (dotfiles repos).
    const hidden = (x: string, base: string) => x.slice(base.length).split(sep).some((s) => s.startsWith("."));
    if (hidden(p, root) || hidden(asked, roots.find((r) => inside(asked, r)) ?? "")) throw new Error(`${path} is hidden. Agents that connect through a server can't use hidden files.`);
    return p;
  };
  return {
    read: check,
    write: (path) => {
      const p = check(path);
      if (existsSync(p)) throw new Error(`${path} already exists. Pick a new name.`);
      return p;
    },
    filters: (chain) => {
      if (/['"\\]/.test(chain)) throw new Error("leave quotes and backslashes out of filters");
      // ffmpeg reads "/option=FILE" as "take the value from this file".
      if (/(^|[=:,;\]\s])\//.test(chain)) throw new Error("filters can't read values from files");
      // Commas inside brackets, as in volume=enable=between(t,1,2), would be read as filter names and refused.
      for (const f of chain.split(/[,;]/)) {
        const name = f.trim().replace(/^(\[[^\]]*\]\s*)+/, "").split(/[=@\s[]/)[0]!;
        if (!SOUND_FILTERS.has(name)) throw new Error(`the ffmpeg filter "${name}" isn't available through a server`);
      }
    },
  };
}
