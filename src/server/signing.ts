/**
 * Keys and request signing, shared by the server and the computers that link to it. Same idea as
 * CodeLoops: a computer's key is an Ed25519 private key that never leaves it. The server keeps
 * the public key, and each signed request is good once.
 *
 *   Authorization: 404Agent-Ed25519 Credential=<account>.<key id>, Timestamp=<unix s>, Nonce=<nonce>, Signature=<hex>
 *
 * The signature covers these lines joined with "\n": the scheme, credential, timestamp, nonce, METHOD, path,
 * query (no "?") and hex(SHA-256(body)).
 *
 * MCP clients can't sign, so an agent gets a bearer key of its own: `sp404_<account>_<secret>`. The server
 * keeps its SHA-256. Web Crypto only, so this runs in Bun and in Workers.
 */
import { Effect } from "effect";
import { messageOf, Problem } from "../errors";

export const SCHEME = "404Agent-Ed25519";
export const SIGNATURE_WINDOW_SECONDS = 300;

const enc = new TextEncoder();
export const toBase64Url = (b: Uint8Array): string => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromBase64Url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toHex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(s.match(/../g) ?? [], (p) => parseInt(p, 16));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export const sha256 = (data: string | Uint8Array<ArrayBuffer>): Effect.Effect<string> => Effect.map(Effect.promise(() => crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data)), toHex);

/** 24 characters of [0-9a-z]: about 124 bits. */
export function newId(): string {
  let out = "";
  while (out.length < 24) for (const b of random(32)) if (b < 252 && out.length < 24) out += "0123456789abcdefghijklmnopqrstuvwxyz"[b % 36];
  return out;
}

// ---------------------------------------------------------------- bearer keys (agents and browsers) and OAuth codes

const BEARER = /^sp404_([0-9a-z]{24})_[A-Za-z0-9_-]{43}$/;
export const newBearer = (account: string): string => `sp404_${account}_${toBase64Url(random(32))}`;
/** The account a bearer key belongs to, or null if it isn't one. */
export const bearerAccount = (token: string): string | null => BEARER.exec(token)?.[1] ?? null;

// ---------------------------------------------------------------- link codes

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 8 Crockford base32 characters (40 bits), shown as XXXX-XXXX. */
export function newCode(): string {
  const s = [...random(8)].map((b) => CODE_ALPHABET[b & 31]).join("");
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
/** Forgives case, spaces, dashes and look-alikes. Null if it can't be a code. */
export function readCode(text: string): string | null {
  const s = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return s.length === 8 && [...s].every((c) => CODE_ALPHABET.includes(c)) ? `${s.slice(0, 4)}-${s.slice(4)}` : null;
}

// ---------------------------------------------------------------- signing (computers)

/** DER prefix that wraps a raw Ed25519 private key as PKCS#8, the form Web Crypto imports. */
const PKCS8 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export const newKeyPair: Effect.Effect<{ privateKey: string; publicKey: string }> = Effect.promise(async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  return { privateKey: toBase64Url(pkcs8.slice(PKCS8.length)), publicKey: toBase64Url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)) };
});

export const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;

const canonical = (credential: string, timestamp: number, nonce: string, method: string, url: string, body: string): Effect.Effect<string> => Effect.map(sha256(body), (hash) => {
  const u = new URL(url);
  return [SCHEME, credential, timestamp, nonce, method.toUpperCase(), u.pathname, u.search.replace(/^\?/, ""), hash].join("\n");
});

export interface Signer { account: string; keyId: string; privateKey: string }

/** The Authorization header for one request. Fails if the private key is damaged. */
export const sign = Effect.fnUntraced(function* (key: Signer, method: string, url: string, body = "", timestamp = Math.floor(Date.now() / 1000)): Effect.fn.Return<string, Problem> {
  const credential = `${key.account}.${key.keyId}`;
  const nonce = toBase64Url(random(16));
  const message = yield* canonical(credential, timestamp, nonce, method, url, body);
  const signature = yield* Effect.tryPromise({
    try: async () => {
      const raw = new Uint8Array(PKCS8.length + 32);
      raw.set(PKCS8);
      raw.set(fromBase64Url(key.privateKey), PKCS8.length);
      const k = await crypto.subtle.importKey("pkcs8", raw, "Ed25519", false, ["sign"]);
      return toHex(await crypto.subtle.sign("Ed25519", k, enc.encode(message)));
    },
    catch: (e) => new Problem({ message: messageOf(e) }),
  });
  return `${SCHEME} Credential=${credential}, Timestamp=${timestamp}, Nonce=${nonce}, Signature=${signature}`;
});

export interface SignedRequest { account: string; keyId: string; timestamp: number; nonce: string; signature: string; message: string }

const HEADER = new RegExp(`^${SCHEME} Credential=([0-9a-z]{24})\\.([0-9a-z]{24}), ?Timestamp=(\\d{1,12}), ?Nonce=([A-Za-z0-9_-]{16,128}), ?Signature=([0-9a-f]{128})$`, "i");

/** Read a signed Authorization header, with the exact text its signature must cover. Null if it isn't one. */
export const readSigned = Effect.fnUntraced(function* (header: string, method: string, url: string, body: string): Effect.fn.Return<SignedRequest | null> {
  const m = HEADER.exec(header);
  if (!m) return null;
  const [, account, keyId, ts, nonce, signature] = m as unknown as string[];
  return { account: account!, keyId: keyId!, timestamp: Number(ts), nonce: nonce!, signature: signature!, message: yield* canonical(`${account}.${keyId}`, Number(ts), nonce!, method, url, body) };
});

export const verify = (publicKey: string, message: string, signature: string): Effect.Effect<boolean> => Effect.promise(async () => {
  const k = await crypto.subtle.importKey("raw", fromBase64Url(publicKey), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", k, fromHex(signature), enc.encode(message));
});
