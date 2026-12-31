/**
 * What a person does, on a computer that can be messed with: the installer, linking, the background link starting again when
 * it breaks, an update over a running one, and taking it out. With the programs in build/ and a server of its own, so
 * nothing leaves the computer. CI runs it on each system: bun test/installed.ts
 *
 * It installs 404-agent for the user it runs as. Don't run it where 404-agent is in use.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { until } from "./wait";

if (!process.env.CI) throw new Error("this installs 404-agent for real. Set CI=1 if that's fine here.");
process.env.SP404_AGENT_TEST = "1";
const windows = process.platform === "win32", root = resolve(import.meta.dir, ".."), site = join(root, "website/src");
const bin = windows ? join(process.env.LOCALAPPDATA!, "Programs/404-agent/404-agent.exe") : join(homedir(), ".local/bin/404-agent");
const logs = windows ? join(homedir(), ".404-agent/link.log") : join(homedir(), "Library/Logs/404-agent.log");

const step = (what: string) => console.log(`\n=== ${what}`);
function check(ok: unknown, what: string) {
  if (!ok) throw new Error(`not so: ${what}\n${existsSync(logs) ? readFileSync(logs, "utf8") : "(no log)"}`);
  console.log(`ok: ${what}`);
}
/** Run a program and wait. Output to a file of its own: a background program that kept it open would hold up a pipe. */
async function run(cmd: string[], env: Record<string, string> = {}) {
  const out = join(mkdtempSync(join(tmpdir(), "404-out-")), "out");
  const p = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdin: "ignore", stdout: Bun.file(out), stderr: Bun.file(`${out}.err`) });
  const code = await p.exited, text = [out, `${out}.err`].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "")).join("");
  console.log(`$ ${cmd.join(" ").slice(0, 200)}\n${text.trimEnd()}`);
  return { code, text };
}

const downloads = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(Bun.file(join(root, "build", new URL(r.url).pathname.slice(1)))) });
const env = {
  SP404_AGENT_DOWNLOAD: `http://127.0.0.1:${downloads.port}`,
  // As on a Mac out of the box. GitHub's already have ~/.local/bin on the PATH, and bash.
  ...(windows ? {} : { SHELL: "/bin/zsh", PATH: process.env.PATH!.split(":").filter((d) => resolve(d) !== resolve(bin, "..")).join(":") }),
};
/** On Windows in Windows' own PowerShell, or in PowerShell 7 (pwsh), which people install next to it. */
const install = (shell = "powershell") => run(windows
  ? [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `$ErrorActionPreference='Stop'; & ([scriptblock]::Create((Get-Content -Raw '${join(site, "install.ps1")}')))`]
  : ["sh", join(site, "install.sh")], env);

step("install");
const first = await install();
check(first.text.includes("Installed 404-agent"), "the installer says so");
check((await run([bin, "--version"])).code === 0, "it runs");
const fresh = windows
  ? await run(["powershell", "-NoProfile", "-Command", "$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'); (Get-Command 404-agent).Source"])
  : await run(["env", "-i", `HOME=${homedir()}`, "PATH=/usr/bin:/bin", "/bin/zsh", "-lc", "command -v 404-agent"]);
check(fresh.code === 0 && fresh.text.includes("404-agent"), "a new terminal finds it by name");
if (!windows) {
  // Somebody with bash, whose settings are in the file bash reads last.
  const home = mkdtempSync(join(tmpdir(), "404-home-")), theirs = { HOME: home, SHELL: "/bin/bash" };
  writeFileSync(join(home, ".profile"), "export MINE=kept\n");
  await run(["sh", join(site, "install.sh")], { ...env, ...theirs });
  const bash = await run(["env", "-i", `HOME=${home}`, "PATH=/usr/bin:/bin", "/bin/bash", "-lc", "command -v 404-agent; echo $MINE"]);
  check(bash.text.includes(join(home, ".local/bin/404-agent")) && bash.text.includes("kept"), "with bash too, and it still reads the person's own settings");
}
const doctor = await run([bin, "doctor"]);
check(doctor.code === 0 && doctor.text.includes("serial: none found") && doctor.text.includes("midi:"), "doctor looks for the 404, with no bun or source around");
check(JSON.parse((await run([bin, "setup", "json", "--local"])).text).mcpServers.sp404.command.includes("404-agent"), "setup gives agents the program");
check((await run([bin, "call", "read_pad", '{"pad":"A1"}', "--fake"])).text.includes("KICK DUSTY"), "tools work");

step("link");
const server = Bun.spawn([bin, "serve", "--port", "4414", "--data", mkdtempSync(join(tmpdir(), "404-server-"))], { stdout: "ignore", stderr: "inherit" });
await until(async () => (await fetch("http://127.0.0.1:4414/health").catch(() => null))?.ok ?? false, () => "the server");
await run([bin, "config", "set", "server", "http://127.0.0.1:4414"]);
check((await run([bin, "link"])).text.includes("stays linked in the background"), "it links in the background");
const state = async () => (await run([bin, "account"])).text;
const linked = (on: boolean) => until(async () => (await state()).includes(on ? "linked, no 404" : "offline"), () => (on ? "it to be linked" : "it to be offline"));
await linked(true);

step("the background link starts again when it's killed");
const pids = async () => (windows
  ? await run(["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter \"Name='404-agent.exe'\" | Where-Object CommandLine -like '*--foreground*').ProcessId"])
  : await run(["pgrep", "-f", "link --foreground"])).text.trim().split(/\s+/).filter(Boolean).map(Number);
const before = await pids();
check(before.length === 1, "one link runs");
process.kill(before[0]!, "SIGKILL");
await until(async () => { const now = await pids(); return now.length === 1 && now[0] !== before[0]; }, () => "a new one");
await linked(true);

if (windows) {
  step("log in again");
  await run(["taskkill", "/F", "/IM", "404-agent-usb.exe"]);
  await until(async () => (await pids()).length === 0, () => "the link to end with what keeps it running");
  await linked(false);
  // The startup command as Windows has it, run by Windows: not from here, and with nothing of this program's settings.
  const login = await run(["powershell", "-NoProfile", "-Command", "$run = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').'404-agent'; $run; exit (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $run }).ReturnValue"]);
  check(login.code === 0, "Windows can run the startup command");
  await linked(true);
}

step("update while it runs");
const old = await pids();
const again = await install(Bun.which("pwsh") ? "pwsh" : "powershell");
check(again.text.includes("Installed 404-agent") && again.text.includes("Started the background link again"), "the installer starts the link again");
const now = await pids();
check(now.length === 1 && now[0] !== old[0], "one link runs, and it's a new one");
await linked(true);

step("unlink");
check((await run([bin, "unlink"])).text.includes("Unlinked"), "it stops");
check((await pids()).length === 0, "nothing keeps running");
await linked(false);
check((await run([bin, "restart"])).text.includes("isn't linked"), "nothing is left to start");

server.kill();
downloads.stop(true);
console.log("\nall good");
process.exit(0);
