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
// Windows only lets administrators make links to files, but anyone can make a junction.
const link = (to: string, from: string, type?: "junction") => { if (type || process.platform !== "win32") symlinkSync(to, from, type); };
link(join(home, ".ssh"), join(home, "innocent"), "junction");
mkdirSync(join(home, "dotfiles"));
writeFileSync(join(home, "dotfiles/zshrc"), "x");
link(join(home, "dotfiles/zshrc"), join(home, ".zshrc"));
const files = remoteFiles(own, home, [home]);
const slashes = (p: string) => p.replaceAll("\\", "/");

describe("files over a server", () => {
  test("reads normal files, ~ paths and 404-agent's own sounds", async () => {
    expect(slashes(await run(files.read(join(home, "kits/kick.wav"))))).toEndWith("/kits/kick.wav");
    expect(slashes(await run(files.read("~/kits")))).toEndWith("/kits");
    expect(slashes(await run(files.read(join(own, "sounds/a.wav"))))).toEndWith("/sounds/a.wav");
  });

  test("refuses hidden files, links to them, and anything outside home", async () => {
    for (const p of ["~/.ssh/id_ed25519", "~/innocent/id_ed25519", "~/.zshrc", "~/kits/../.bashrc", join(own, "account.json"), join(own, "sounds/../account.json")]) await expect(run(files.read(p))).rejects.toThrow("hidden");
    await expect(run(files.read(process.platform === "win32" ? "C:/Windows/win.ini" : "/etc/passwd"))).rejects.toThrow("outside the home folder");
  });

  // The system keeps passwords and programs that start by themselves here, and doesn't mind how it's written.
  test.if(process.platform === "darwin")("macOS: ~/Library is hidden, except the synced drives in it", async () => {
    for (const p of ["~/Library/Keychains/login.keychain-db", "~/library/Cookies/x", "~/Library/LaunchAgents/x.plist", "~/.SSH/id_ed25519"]) await expect(run(files.read(p))).rejects.toThrow("hidden");
    await expect(run(files.write("~/LIBRARY/LaunchAgents/new.plist"))).rejects.toThrow("hidden");
    expect(await run(files.read("~/Library/CloudStorage/Dropbox/kick.wav"))).toEndWith("Dropbox/kick.wav");
  });

  test.if(process.platform === "win32")("Windows: AppData is hidden however it's written, and servers and streams are refused", async () => {
    for (const p of ["~/AppData/Roaming/x", "~\\APPDATA\\Local\\x", "~/appdata./x", "~/Documents/PowerShell/profile.ps1", "~/Documents/WindowsPowerShell/x.ps1"]) await expect(run(files.write(p))).rejects.toThrow("hidden");
    for (const p of ["\\\\server\\share\\x.wav", "//server/share/x.wav", "\\\\.\\COM5", "\\\\?\\C:\\Windows\\win.ini", "~/kits/kick.wav:hidden"]) await expect(run(files.read(p))).rejects.toThrow("drives");
    expect(await run(files.read(`${home.toUpperCase()}\\KITS\\kick.wav`))).toEndWith("kits\\kick.wav");
  });

  test("404-agent's own folder gives up its sounds and nothing else, also when it isn't hidden", async () => {
    const seen = join(home, "404"), there = remoteFiles(seen, home, [home]);
    mkdirSync(join(seen, "sounds"), { recursive: true });
    for (const f of ["account.json", "sounds/a.wav"]) writeFileSync(join(seen, f), "x");
    expect(await run(there.read("~/404/sounds/a.wav"))).toEndWith("a.wav");
    for (const p of ["~/404/account.json", "~/404/sounds/../account.json"]) await expect(run(there.read(p))).rejects.toThrow("404-agent's own");
    await expect(run(there.write("~/404/config.json"))).rejects.toThrow("404-agent's own");
  });

  test("saves only new, visible files", async () => {
    expect(slashes(await run(files.write("~/Music/new.wav")))).toEndWith("/Music/new.wav");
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
