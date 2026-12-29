/**
 * This computer's side of an account: its key, and the calls it makes to the server. The key is made here, and the private
 * half never leaves. One per server, in ~/.404-agent/account.json.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { KeyInfo } from "../server/account";
import { newKeyPair, sign, type Signer } from "../server/signing";
import type { LinkState } from "../server/store";

export class ServerProblem extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface AccountInfo { id: string; me: string; keys: KeyInfo[]; computers: LinkState[] }

export class LocalAccount {
  constructor(readonly server: string, private file: string) {}

  private all(): Record<string, Signer> {
    return existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  /** This computer's key on this server, if it has one. */
  get key(): Signer | null { return this.all()[this.server] ?? null; }

  private save(key: Signer | null) {
    const all = this.all();
    if (key) all[this.server] = key;
    else delete all[this.server];
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  forget(): void { this.save(null); }

  async request<T>(method: string, path: string, body?: unknown, signed = true): Promise<T> {
    const url = this.server + path, text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { "content-type": "application/json" };
    const key = signed ? this.key : null;
    if (key) headers.authorization = await sign(key, method, url, text);
    let r: Response;
    try {
      r = await fetch(url, { method, headers, body: text || undefined, signal: AbortSignal.timeout(20_000) });
    } catch (e) {
      throw new ServerProblem(`can't reach ${this.server} (${(e as Error).message}). To work without a server: 404-agent setup claude --local`, 0);
    }
    const data = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new ServerProblem(data.error ?? `${this.server} answered ${r.status}`, r.status);
    return data;
  }

  /** The account this computer is on, made now if there isn't one. */
  async ensure(): Promise<{ created: boolean }> {
    if (this.key) {
      try {
        await this.request("GET", "/v1/account");
        return { created: false };
      } catch (e) {
        // Removed from the account, or the account was deleted: start again.
        if (!(e instanceof ServerProblem) || e.status !== 401) throw e;
        // A wrong clock looks the same as a removed key. Don't throw a good key away for that.
        const now = Date.parse((await fetch(this.server + "/health")).headers.get("date") ?? "");
        if (Math.abs(now - Date.now()) > 200_000) throw new Error("this computer's clock is wrong. Set it, then try again.");
        this.forget();
      }
    }
    const pair = await newKeyPair();
    const r = await this.request<{ account: string; key: KeyInfo }>("POST", "/v1/accounts", { publicKey: pair.publicKey, name: hostname() }, false);
    this.save({ account: r.account, keyId: r.key.id, privateKey: pair.privateKey });
    return { created: true };
  }

  /** Use a code from an agent or another computer. Returns the agents that can now reach this 404. */
  async join(code: string): Promise<string[]> {
    if (this.key) {
      await this.ensure();
      return (await this.request<{ joined: string[] }>("POST", "/v1/link", { code })).joined;
    }
    const pair = await newKeyPair();
    const r = await this.request<{ account: string; key: KeyInfo }>("POST", "/v1/link", { code, publicKey: pair.publicKey, name: hostname() }, false);
    this.save({ account: r.account, keyId: r.key.id, privateKey: pair.privateKey });
    return (await this.info()).keys.filter((k) => k.kind === "agent").map((k) => k.name);
  }

  info(): Promise<AccountInfo> { return this.request("GET", "/v1/account"); }
  async agentKey(name: string): Promise<string> { return (await this.request<{ token: string }>("POST", "/v1/keys", { name })).token; }
  async code(): Promise<string> { return (await this.request<{ code: string }>("POST", "/v1/codes")).code; }
  async remove(name: string): Promise<KeyInfo[]> { return (await this.request<{ removed: KeyInfo[] }>("DELETE", `/v1/keys/${encodeURIComponent(name)}`)).removed; }
  async destroy(): Promise<void> { await this.request("DELETE", "/v1/account"); this.forget(); }
}
