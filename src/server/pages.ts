/** The server's few web pages: home, Connect, and the usage stats. Plain HTML, no scripts, no outside files. */
import type { Report } from "./directory";

export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root{--bg:#0a0a0a;--bg2:#121212;--line:#262626;--fg:#f0eeea;--dim:#9a9894;--acc:#ff5a1f}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 ui-monospace,"IBM Plex Mono","SF Mono",Menlo,monospace}
main{max-width:560px;margin:0 auto;padding:12vh 20px 60px}
main.wide{max-width:1000px;padding-top:40px}
h1{font-size:24px;line-height:1.3;margin:0 0 12px}h2{font-size:15px;margin:40px 0 10px}
p{margin:0 0 14px}.dim{color:var(--dim)}a{color:inherit}
pre{background:var(--bg2);border:1px solid var(--line);padding:12px;overflow-x:auto;margin:0 0 14px}
button{font:inherit;font-weight:600;background:var(--acc);color:#0a0a0a;border:0;padding:12px 22px;cursor:pointer;margin:8px 0 20px}
input{font:inherit;width:100%;background:var(--bg2);color:var(--fg);border:1px solid var(--line);padding:10px}
label{display:block;margin:20px 0 6px}:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.answer{font-size:32px}details{border-top:1px solid var(--line);padding:12px 0}details:first-of-type{margin-top:40px}summary{cursor:pointer}details .scroll{margin-top:12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:20px 0}
.tile{background:var(--bg2);border:1px solid var(--line);padding:14px}.tile b{display:block;font-size:28px;line-height:1.2}.tile span{color:var(--dim);font-size:13px}
.bars{position:relative;display:flex;align-items:flex-end;gap:2px;height:150px;border-bottom:1px solid var(--dim)}
.bar{flex:1;height:100%;display:flex;align-items:flex-end;justify-content:center;outline-offset:-2px}
.bar i{display:block;width:100%;max-width:24px;background:var(--acc);border-radius:4px 4px 0 0}
.bar:hover,.bar:focus{background:var(--bg2)}
.tip{display:none;position:absolute;top:0;left:0;background:var(--bg);border:1px solid var(--line);padding:4px 8px;font-size:13px;pointer-events:none}
.bar:hover .tip,.bar:focus .tip{display:block}
.axis{display:flex;justify-content:space-between;color:var(--dim);font-size:13px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:right;padding:5px 12px 5px 0;border-bottom:1px solid var(--line);white-space:nowrap}
th:first-child,td:first-child{text-align:left}th{color:var(--dim);font-weight:400}td{font-variant-numeric:tabular-nums}`;

const page = (title: string, body: string, wide = false, after = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body><main${wide ? ' class="wide"' : ""}>${body}</main>${after}</body></html>`;

export const homePage = (origin: string) => page("404-agent MCP server", `
<h1>404-agent</h1>
<p>This is the MCP server that connects your AI to your SP-404MKII.</p>
<p>Give your AI app this address:</p><pre>${esc(origin)}/mcp</pre>
<p>In Claude Code:</p><pre>claude mcp add --transport http -s user sp404 ${esc(origin)}/mcp</pre>
<p>Then ask it for something. It tells you how to link the computer your 404 is plugged into.</p>
<p class="dim"><a href="https://404agent.dev">404agent.dev</a> · <a href="https://github.com/silvabyte/404-agent">GitHub</a></p>`);

export const problemPage = (text: string) => page("404-agent", `<h1>That didn't work</h1><p>${esc(text)}</p>`);

/** `hidden` carries the app's request through the form. */
export const connectPage = (o: { app: string; goesTo: string; hidden: Record<string, string>; known: boolean; problem?: string }) => page(`Connect ${o.app}`, `
<h1>Connect ${esc(o.app)} to your 404</h1>
<p>It can play, read and change your SP-404MKII. Every change can be undone.</p>
${o.problem ? `<p role="alert"><b>${esc(o.problem)}</b></p>` : ""}
<form method="post" action="/oauth/authorize">
${Object.entries(o.hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}
${o.known ? "" : `<label for="code">Already use 404-agent on your computer? Run <b>404-agent account code</b> there and type the code.</label>
<input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" maxlength="12">
<p class="dim">New here? Leave it empty. Your account is made for you.</p>`}
<button>Connect</button>
</form>
<p class="dim">You'll go back to ${esc(o.goesTo)}. Only connect an app you just added yourself.</p>`);

const n = (v: number) => v.toLocaleString("en-US");
const day = (t: number | null) => (t ? new Date(t).toISOString().slice(0, 10) : "-");
const table = (head: string[], rows: Array<Array<string | number>>) => rows.length
  ? `<div class="scroll"><table><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(typeof c === "number" ? n(c) : c)}</td>`).join("")}</tr>`).join("")}</table></div>`
  : `<p class="dim">Nothing yet.</p>`;

const dayTable = (days: Report["daily"]) => table(["Day", "New accounts", "Active accounts", "Connections", "Calls", "Errors"], [...days].reverse().filter((d) => d.newAccounts || d.connects || d.calls).map((d) => [d.day, d.newAccounts, d.activeAccounts, d.connects, d.calls, d.errors]));
type Day = Report["daily"][number];
const tile = (v: number, label: string) => `<div class="tile"><b>${n(v)}</b><span>${label}</span></div>`;
const count = (v: number, one: string) => `${n(v)} ${one}${v === 1 ? "" : "s"}`;
function bars(days: Day[], value: (d: Day) => number): string {
  const max = Math.max(1, ...days.map(value));
  return `<div class="bars">${days.map((d) => `<div class="bar" tabindex="0">${value(d) ? `<i style="height:${Math.max(1.5, (value(d) / max) * 100).toFixed(1)}%"></i>` : ""}<span class="tip">${d.day}: ${count(d.activeAccounts, "account")}, ${count(d.calls, "call")}</span></div>`).join("")}</div>
<div class="axis"><span>${days[0]!.day}</span><span>${days.at(-1)!.day}</span></div>`;
}

function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${count(min, "minute")} ago`;
  return min < 48 * 60 ? `${count(Math.floor(min / 60), "hour")} ago` : `${count(Math.floor(min / 1440), "day")} ago`;
}

/** Swap in fresh numbers and leave open sections open. When the sign-in has run out, reload to sign in again. */
const LIVE = `setInterval(async()=>{if(document.hidden)return;let r;try{r=await fetch(location.href,{redirect:"manual"})}catch{return}
if(r.type==="opaqueredirect"||r.status===403)return location.reload();if(!r.ok)return;
const next=new DOMParser().parseFromString(await r.text(),"text/html").querySelector("main"),now=document.querySelector("main");
now.querySelectorAll("details").forEach((d,i)=>{const e=next.querySelectorAll("details")[i];if(e)e.open=d.open});now.replaceWith(next)},30000)`;

/** The owner's page: is anybody using it? The answer comes first, the rest is folded away. */
export function dashboardPage(r: Report, nonce: string): string {
  const t = r.totals, week = r.daily.slice(-7), sum = (f: (d: Day) => number) => week.reduce((s, d) => s + f(d), 0);
  const change = t.active7 - t.activeWeekBefore;
  const more = change ? `${n(Math.abs(change))} ${change > 0 ? "more" : "fewer"} than the week before.` : "Same as the week before.";
  return page("404-agent: is anyone using it?", `
<h1 class="answer">${t.active7 ? `Yes. ${count(t.active7, "account")} used 404-agent this week.` : "No. Nobody used 404-agent this week."}</h1>
<p>${more} ${t.lastCallAt ? `Last used ${ago(Date.parse(r.generatedAt) - t.lastCallAt)}.` : "Never used yet."}</p>
<div class="tiles">${tile(sum((d) => d.newAccounts), "new accounts this week")}${tile(sum((d) => d.calls), "tool calls this week")}${tile(sum((d) => d.errors), "of those calls failed")}${tile(t.linked, "accounts with a 404 linked, all time")}</div>
<h2>Accounts using it per day (highest: ${n(Math.max(...r.daily.map((d) => d.activeAccounts)))})</h2>
${bars(r.daily, (d) => d.activeAccounts)}
<details><summary>AI apps, 30 days</summary>${table(["App", "Accounts", "Connections", "Calls"], r.clients.map((c) => [c.client, c.accounts, c.connects, c.calls]))}</details>
<details><summary>Tools, 30 days</summary>${table(["Tool", "Accounts", "Calls", "Errors", "Average ms"], r.tools.map((x) => [x.tool, x.accounts, x.calls, x.errors, x.avgMs]))}</details>
<details><summary>Day by day</summary>${dayTable(r.daily)}</details>
<p class="dim">Updated ${r.generatedAt.slice(11, 16)} UTC. Refreshes every 30 seconds. This week is the last 7 days. Tests and automated runs aren't counted.</p>`, true, `<script nonce="${esc(nonce)}">${LIVE}</script>`);
}

export function statsPage(r: Report): string {
  const t = r.totals;
  return page("404-agent usage", `
<h1>404-agent usage</h1>
<p class="dim">Last ${r.daily.length} days, in UTC. Tests and automated runs aren't counted. <a href="?days=7">7</a> · <a href="?days=30">30</a> · <a href="?days=90">90</a></p>
<div class="tiles">${tile(t.active7, "accounts active this week")}${tile(t.active30, "active in 30 days")}${tile(t.accounts, "accounts made")}${tile(t.linked, "linked a computer")}${tile(t.used, "used a tool")}${tile(t.calls, "tool calls, all time")}</div>
<h2>Tool calls per day (highest: ${n(Math.max(...r.daily.map((d) => d.calls)))})</h2>
${bars(r.daily, (d) => d.calls)}
<h2>AI apps</h2>${table(["App", "Accounts", "Connections", "Calls"], r.clients.map((c) => [c.client, c.accounts, c.connects, c.calls]))}
<h2>Tools</h2>${table(["Tool", "Accounts", "Calls", "Errors", "Average ms"], r.tools.map((x) => [x.tool, x.accounts, x.calls, x.errors, x.avgMs]))}
<h2>Accounts, latest first</h2>${table(["Account", "Made", "Linked", "Last used", "Version", "Calls"], r.accounts.map((a) => [a.id.slice(0, 8), day(a.createdAt), day(a.linkedAt), day(a.lastCallAt), a.version ?? "-", a.calls]))}
<h2>Days</h2>${dayTable(r.daily)}`, true);
}
