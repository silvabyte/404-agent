/** Connect Claude Code by running its own `claude mcp add`, so nobody has to copy a line with a private key in it. */
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";

/** Where Claude Code is, if a program can find it. */
export const claudeCode = (): string | null => Bun.which("claude");

const said = (r: { stdout: string | null; stderr: string | null }) => `${r.stderr ?? ""}\n${r.stdout ?? ""}`;

function start(program: string, args: string[]) {
  const options: SpawnSyncOptionsWithStringEncoding = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
  if (!/\.(cmd|bat)$/i.test(program)) return spawnSync(program, args, options);
  // From npm on Windows, it's a script that cmd runs. cmd takes off the outer quotes, and the rest keep a path with a space whole.
  const line = [program, ...args].map((x) => `"${x}"`).join(" ");
  return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

/**
 * Add an MCP server for this user, in place of an older one with the same name. `args` is what comes after `claude mcp add`.
 * Returns null, or what went wrong. What Claude Code prints isn't shown: older versions repeat the key.
 */
export function addToClaude(claude: string, name: string, args: string[]): string | null {
  const run = (...a: string[]) => start(claude, ["mcp", ...a]);
  let r = run("add", ...args);
  // Only taken out when it's in the way, so nothing is lost if adding fails for another reason.
  if (r.status !== 0 && /already exists/i.test(said(r)) && run("remove", "-s", "user", name).status === 0) r = run("add", ...args);
  if (r.status === 0) return null;
  return (r.error?.message ?? said(r).trim().split("\n")[0]!).replace(/Bearer [^\s"']+/g, "Bearer ...") || `it ended with code ${r.status}`;
}
