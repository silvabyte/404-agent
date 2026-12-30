/** Signing up and linking while a deploy resets the objects behind the server. Real routes, accounts and client; only the resets are made up. */
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect } from "effect";
import { LocalAccount } from "../src/link/account";
import { Account } from "../src/server/account";
import { Directory } from "../src/server/directory";
import { answer } from "../src/server/http";
import { retrying } from "../src/server/retry";
import { Accounts, Directories, Limits, Settings, type AccountCalls } from "../src/server/services";
import type { Sql, SqlValue } from "../src/server/store";
import { run } from "./run";

const tmp = mkdtempSync(join(tmpdir(), "404-agent-retry-"));
const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterAll(() => { for (const s of servers) void s.stop(true); });

const memory = (): Sql => { const db = new Database(":memory:"); return { all: <T>(q: string, ...p: SqlValue[]) => db.query(q).all(...p) as T[] }; };
const reset = (flags: object = { retryable: true }) => Object.assign(new Error("Durable Object reset because its code was updated."), flags);
/** A signature is good once (worker.ts leaves it out of the retries too). */
const SIGNED = new Set(["authSigned"]);

/**
 * A server where the first use of every call hits a reset: the request is lost before it runs, or it runs and the
 * reply is lost. As on Cloudflare, the stub that failed stays broken.
 */
function server(lose: "request" | "reply", spare: string[] = []) {
  const accounts = new Map<string, Account>(), directory = new Directory(memory()), hit = new Set<string>();
  const stubOf = <T extends object>(real: T) => () => {
    let broken = false;
    return new Proxy(real, { get: (t, k) => async (...args: unknown[]) => {
      const name = String(k), run = () => (t as any)[k](...args);
      if (broken) throw reset();
      if (hit.has(name) || SIGNED.has(name) || spare.includes(name)) return run();
      hit.add(name);
      broken = true;
      if (lose === "reply") await run();
      throw reset();
    } });
  };
  /** An account as its Durable Object offers it: every method answers with a value or a promise. */
  const open = (id: string) => {
    if (!accounts.has(id)) accounts.set(id, new Account(memory(), () => []));
    const a = accounts.get(id)!;
    return Object.assign(Object.create(a), { authSigned: (r: Parameters<Account["authSigned"]>[0]) => run(a.authSigned(r)) }) as AccountCalls;
  };
  const no = () => Effect.die("not in this test");
  const services = Context.make(Accounts, { get: (id) => retrying(stubOf(open(id)), { once: SIGNED, waitMs: 1 }), mcp: no, connect: no }).pipe(
    Context.add(Directories, retrying(stubOf(directory), { waitMs: 1 })),
    Context.add(Limits, { allow: () => Effect.succeed(true) }),
    Context.add(Settings, { version: "test" }),
  );
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (r) => (await Effect.runPromiseWith(services)(answer(r, "local")))! });
  servers.push(srv);
  return { url: `http://127.0.0.1:${srv.port}`, directory };
}

let n = 0;
for (const lose of ["request", "reply"] as const) {
  test(`a new computer signs up, adds an agent and joins another account when each ${lose} is lost once`, async () => {
    // A code is good once. If the reply with it is lost, the person is told it was used and gets another.
    const { url, directory } = server(lose, lose === "reply" ? ["takeCode"] : []);
    const pc = () => new LocalAccount(url, join(tmp, `pc-${++n}`, "account.json"), false);
    const a = pc(), b = pc();
    await run(a.ensure());
    await run(b.ensure());
    await run(a.agentKey("Claude Code"));
    await run(b.agentKey("OpenCode"));
    expect((await run(a.info())).keys.map((k) => k.name)).toContain("Claude Code");

    expect(await run(b.join(await run(a.code())))).toContain("Claude Code");
    const names = (await run(b.info())).keys.filter((k) => k.kind === "agent").map((k) => k.name).sort();
    expect(names).toEqual(["Claude Code", "OpenCode"]);
    expect(directory.report().totals.accounts).toBe(1);
  });
}

test("a server that's overloaded, really broken or down for good isn't asked over and over", async () => {
  const tries = async (flags: object) => {
    let asked = 0;
    const calls = retrying(() => ({ ask: async () => { asked++; throw reset(flags); } }), { waitMs: 1 });
    expect((await run(Effect.flip(calls.ask()))).message).toContain("reset");
    return asked;
  };
  expect(await tries({})).toBe(1);
  expect(await tries({ retryable: true, overloaded: true })).toBe(1);
  expect(await tries({ retryable: true })).toBe(3);
});
