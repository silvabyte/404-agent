/** What an agent that comes in through a server may touch on the computer. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteFiles } from "../src/mcp/files";
import { run } from "./run";

const home = mkdtempSync(join(tmpdir(), "404-agent-files-"));
const own = join(home, ".404-agent");
for (const d of ["kits", ".ssh", ".404-agent/sounds", ".404-agent/history", "Music"]) mkdirSync(join(home, d), { recursive: true });
for (const f of ["kits/kick.wav", ".ssh/id_ed25519", ".404-agent/sounds/a.wav", ".404-agent/account.json", ".bashrc"]) writeFileSync(join(home, f), "x");
symlinkSync(join(home, ".ssh"), join(home, "innocent"));
mkdirSync(join(home, "dotfiles"));
writeFileSync(join(home, "dotfiles/zshrc"), "x");
symlinkSync(join(home, "dotfiles/zshrc"), join(home, ".zshrc"));
const files = remoteFiles(own, home, [home]);

describe("files over a server", () => {
  test("reads normal files, ~ paths and 404-agent's own sounds", async () => {
    expect(await run(files.read(join(home, "kits/kick.wav")))).toEndWith("/kits/kick.wav");
    expect(await run(files.read("~/kits"))).toEndWith("/kits");
    expect(await run(files.read(join(own, "sounds/a.wav")))).toEndWith("/sounds/a.wav");
  });

  test("refuses hidden files, links to them, and anything outside home", async () => {
    for (const p of ["~/.ssh/id_ed25519", "~/innocent/id_ed25519", "~/.zshrc", "~/kits/../.bashrc", join(own, "account.json"), join(own, "sounds/../account.json")]) await expect(run(files.read(p))).rejects.toThrow("hidden");
    await expect(run(files.read("/etc/passwd"))).rejects.toThrow("outside the home folder");
  });

  test("saves only new, visible files", async () => {
    expect(await run(files.write("~/Music/new.wav"))).toEndWith("/Music/new.wav");
    await expect(run(files.write("~/kits/kick.wav"))).rejects.toThrow("already exists");
    await expect(run(files.write("~/.config/autostart/x.desktop"))).rejects.toThrow("hidden");
    await expect(run(files.write("~/innocent/authorized_keys"))).rejects.toThrow("hidden");
  });

  test("filters can shape sound but not open files", async () => {
    await run(files.filters("compand=points=-80/-80|0/0"));
    await run(files.filters("atrim=0:1.5,afade=t=out:st=1.2:d=0.3, highpass=f=200;[a]volume=2"));
    for (const f of ["amovie=/etc/passwd", "volume=1,ametadata=print:file=/tmp/x", "[a]amovie=x", "ladspa=file=x", "a\\movie=x", "'amovie'=x", "amovie@v=x", "volume=/volume=/etc/passwd", "volume=eval=once:/volume=x", "loudnorm=stats_file=.bashrc"]) await expect(run(files.filters(f))).rejects.toThrow();
  });
});
