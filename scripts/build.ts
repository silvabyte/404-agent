// Build 404-agent as a program of its own, so nobody needs Bun to run it:
//   bun scripts/build.ts                    for this computer, into build/
//   bun scripts/build.ts darwin-x64 ...     for others: linux-x64, linux-arm64, darwin-x64, darwin-arm64, windows-x64
//   bun scripts/build.ts --usb              only the USB helper (native/), which running from the source needs on macOS and Windows
//
// Each ends up as build/404-agent-OS-CPU.tar.gz (.zip for Windows) with its SHA-256 next to it. release.yml adds those to
// the GitHub release, and website/src/install.sh and install.ps1 get them there. macOS programs are built on macOS, which
// has what the helper needs and signs them. Windows ones are built anywhere with MinGW's gcc.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, ".."), out = join(root, "build"), native = join(root, "native");
type Os = "linux" | "darwin" | "windows";
/** `baseline` also runs on computers from before 2013. */
const BUN: Record<string, string> = { "linux-x64": "bun-linux-x64-baseline", "linux-arm64": "bun-linux-arm64", "darwin-x64": "bun-darwin-x64-baseline", "darwin-arm64": "bun-darwin-arm64", "windows-x64": "bun-windows-x64-baseline" };

function run(...cmd: string[]) {
  const r = Bun.spawnSync(cmd, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode !== 0) throw new Error(`${cmd[0]} failed`);
}

/** The USB helper, for both kinds of Mac at once. */
function usb(os: Os, to: string) {
  mkdirSync(to, { recursive: true });
  if (os === "darwin") {
    const file = join(to, "404-agent-usb");
    run("clang", "-O2", "-Wall", "-fobjc-arc", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=12.0", join(native, "mac.m"), "-o", file,
      ...["AVFoundation", "AudioToolbox", "CoreAudio", "CoreMIDI", "Foundation", "IOKit"].flatMap((f) => ["-framework", f]),
      "-Wl,-sectcreate,__TEXT,__info_plist," + join(native, "Info.plist"));
    run("codesign", "--force", "--sign", "-", "--identifier", "dev.404agent.usb", file);
  }
  if (os === "windows") {
    const gcc = ["x86_64-w64-mingw32-gcc", "gcc"].find((c) => Bun.which(c));
    if (!gcc) throw new Error("building for Windows needs MinGW's gcc");
    run(gcc, "-std=gnu17", "-O2", "-Wall", "-s", "-static", "-mwindows", join(native, "windows.c"), "-o", join(to, "404-agent-usb.exe"), "-lsetupapi", "-lwinmm");
  }
}

async function build(target: string) {
  const compile = BUN[target], os = target.split("-")[0] as Os, exe = os === "windows" ? ".exe" : "";
  if (!compile) throw new Error(`can't build for ${target}. There's ${Object.keys(BUN).join(", ")}`);
  const name = `404-agent-${target}`, dir = join(out, name), program = join(dir, `404-agent${exe}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // A .env or bunfig.toml in the folder it's run from is somebody else's.
  const built = await Bun.build({
    entrypoints: [join(root, "src/cli.ts")], minify: { whitespace: true, syntax: true }, sourcemap: "inline",
    compile: { target: compile, outfile: program, autoloadDotenv: false, autoloadBunfig: false } as never,
  });
  if (!built.success) throw new Error(built.logs.join("\n"));
  if (os === "darwin") run("codesign", "--force", "--sign", "-", "--identifier", "dev.404agent", "--entitlements", join(native, "entitlements.plist"), program);
  usb(os, dir);
  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  const pack = `${name}.${os === "windows" ? "zip" : "tar.gz"}`;
  rmSync(join(out, pack), { force: true });
  if (os !== "windows") run("tar", "-czf", join("build", pack), "-C", join("build", name), ".");
  else if (process.platform === "win32") run("powershell", "-NoProfile", "-Command", `Compress-Archive -Path '${join(dir, "*")}' -DestinationPath '${join(out, pack)}'`);
  else run("sh", "-c", `cd 'build/${name}' && zip -q -r '../${pack}' .`);
  const sum = new Bun.CryptoHasher("sha256").update(readFileSync(join(out, pack))).digest("hex");
  writeFileSync(join(out, `${pack}.sha256`), `${sum}  ${pack}\n`);
  console.log(`build/${pack}`);
}

const here = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const args = process.argv.slice(2);
if (process.platform === "win32" && !process.env.BUN_INSTALL_CACHE_DIR) {
  // Bun before 1.4.2 can't move the runtime it downloads to another drive (oven-sh/bun#43446), and its cache is on the one
  // with the home folder. Bun reads this setting when it starts.
  const again = Bun.spawnSync([process.execPath, import.meta.path, ...args], { env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(out, "bun") }, stdout: "inherit", stderr: "inherit" });
  process.exit(again.exitCode ?? 1);
}
if (args.includes("--usb")) usb(here.split("-")[0] as Os, join(native, "build"));
else for (const t of args.length ? args : [here]) await build(t);
