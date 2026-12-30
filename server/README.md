# The 404-agent server

It connects AI agents to the computer an SP-404MKII is plugged into. The hosted one is https://mcp.404agent.dev.

```
agent  --MCP-->  server  <--WebSocket (the computer dials out)--  404-agent link  --USB-->  SP-404MKII
```

The code is in [`../src/server`](../src/server). The same code runs in two places:

- **Cloudflare:** `worker.ts`, with a Durable Object per account and one for link codes and usage.
- **Any computer with Bun:** `host.ts`, with SQLite files. Start it with `404-agent serve`.

## Run your own on a computer

```sh
404-agent serve                                        # http://127.0.0.1:4404
404-agent serve --host 0.0.0.0 --port 8080             # reachable from other machines
404-agent serve --url https://404.example.com          # behind HTTPS (Caddy, a Cloudflare tunnel)
```

Accounts are kept in `~/.404-agent/server` (`--data DIR` to change it).

Then, on the computer with the 404:

```sh
404-agent config set server http://127.0.0.1:4404      # your server's address
404-agent setup claude
```

## Run your own on Cloudflare

```sh
bun install && (cd server && bun install && bunx wrangler deploy)
cd server && bunx wrangler secret put STATS_KEY        # a password you choose, for /stats
```

To use your own domain: `bunx wrangler deploy --domain 404.example.com --var PUBLIC_URL:https://404.example.com`.

## See the usage

Open `/stats` on the server, e.g. https://mcp.404agent.dev/stats. Leave the user name empty and use the stats key as the password.
It shows accounts, active accounts, AI apps, tools and errors, per day.

In a terminal:

```sh
404-agent stats               # --days 90 for more, --json for all of it
curl -u :$STATS_KEY https://mcp.404agent.dev/stats.json
```

`404-agent stats` reads the key from `~/.404-agent/stats-key`, `STATS_KEY` or `--key`. With `404-agent serve`, the key is made
for you in the data folder.

- **Active** means an agent on the account used a tool.
- **Connections** counts agents starting up. Older counts stay when an agent is removed.
- Deleting an account removes its counts.
- **Tests aren't counted.** Set `SP404_AGENT_TEST=1` for anything automated, and `404-agent` marks all it sends. Other clients send the
  header `x-404-agent-test: 1` with every request. They work as usual, on any account, and leave no trace in the usage. An account
  made that way counts from the first time an app connects to it without the mark.

If something got counted that shouldn't have been, take it out by the app's name or the account's id:

```sh
404-agent stats export > usage-backup.json             # every row, first
404-agent stats forget app NAME > removed.json         # prints the rows it deletes
404-agent stats forget account ID                      # the account and its keys keep working
```

## The dashboard

A page for the owner that says at a glance whether anyone is using 404-agent. It refreshes itself every 30 seconds. On the hosted
server it is https://stats.404agent.dev, behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).
The server also checks Access's signature and the email itself ([`../src/server/access.ts`](../src/server/access.ts)), and shows
nothing until all of this is set:

1. In Cloudflare, open Zero Trust and pick a team name. Add the One-time PIN login method.
2. In Access, add a self-hosted application for `stats.404agent.dev`, with one Allow policy: Emails, your own.
3. In GitHub, set the repository variables `ACCESS_TEAM` (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` (the application's
   audience tag), and the secret `OWNER_EMAIL`.
4. Actions > Server > Run workflow.

`server/private.sh` asks for the usage as a stranger would. It runs after every deploy.

## How accounts and keys work

- An account is a random id. It's made when a computer runs `404-agent setup` or when someone presses Connect in an app.
- **Computers** have an Ed25519 key, made on the computer. The server keeps the public half. Every request is signed with a timestamp
  and a nonce, so a copied request is useless.
- **Agents** can't sign, so each has its own bearer key. The server keeps its SHA-256. Keys don't expire. Remove them.
- **Apps with just the address** use OAuth (dynamic registration, PKCE). There's nothing to sign in to: pressing Connect is all of it.
- **Codes** (`XXXX-XXXX`) join two sides. They work once, for 15 minutes. If both sides already have an account, the two become one.
  A code an agent hands you links the first computer only.
- **An account can have several computers.** Tool calls go to the one the 404 was plugged into last, and an agent is told when
  that's another one than before.
- An agent's key can use the 404. Only a computer's key can manage the account.
- Agents that come in through a server can't use hidden files, files outside the home folder and mounted drives, or ffmpeg filters that open files. They
  can't overwrite files on the computer. ([`../src/mcp/files.ts`](../src/mcp/files.ts))

## Work on it

```sh
bun test test/server.test.ts                           # from the repo root
cd server && echo STATS_KEY=dev > .dev.vars && bunx wrangler dev --port 8787
STATS_KEY=dev bun server/smoke.ts http://localhost:8787   # use it like a person would, then clean up
```

## Deploy (mcp.404agent.dev)

[`server.yml`](../.github/workflows/server.yml) deploys after every release, then runs the smoke test against the live server. To deploy by hand:
Actions > Server > Run workflow. It needs two repository secrets: `CLOUDFLARE_API_TOKEN` (see
[website/README.md](../website/README.md)) and `STATS_KEY`.
