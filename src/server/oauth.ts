/**
 * OAuth, for apps that connect with just the URL (Claude, ChatGPT, Claude Code without a key). There's no
 * sign-in: pressing Connect makes an account, or uses the one this browser already has. Each app gets its own key.
 *
 * Registration is open, as MCP expects, and nothing is stored for it: the client id carries the app's name and
 * redirect addresses. The person sees both before pressing Connect.
 */
import { Effect } from "effect";
import { fromBase64Url, sha256, toBase64Url } from "./signing";

export interface Client { name: string; redirectUris: string[] }

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NEVER = new Set(["javascript:", "data:", "file:", "blob:", "vbscript:", "about:", "view-source:", "ws:", "wss:", "ftp:"]);

/** https, http on this computer, or an app's own scheme (cursor://...). */
export function okRedirect(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (uri.length > 1000 || u.hash || u.username || NEVER.has(u.protocol)) return false;
  return u.protocol === "http:" ? LOOPBACK.has(u.hostname) : true;
}

/** Same address; on this computer, any port (apps pick a free one each time). */
export function sameRedirect(registered: string, asked: string): boolean {
  if (registered === asked) return true;
  if (!okRedirect(asked)) return false;
  const a = new URL(registered), b = new URL(asked);
  return a.protocol === "http:" && b.protocol === "http:" && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** Null if the request isn't a usable registration. */
export function register(body: unknown): { clientId: string; client: Client } | null {
  const b = body as { client_name?: unknown; redirect_uris?: unknown } | null;
  const uris = b?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string" && okRedirect(u))) return null;
  const name = (typeof b!.client_name === "string" ? b!.client_name : "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 60) || "An AI app";
  const client = { name, redirectUris: uris as string[] };
  return { client, clientId: `app.${toBase64Url(new TextEncoder().encode(JSON.stringify([name, ...uris])))}` };
}

export function readClient(clientId: string | null): Client | null {
  if (!clientId?.startsWith("app.") || clientId.length > 16000) return null;
  try {
    const [name, ...redirectUris] = JSON.parse(new TextDecoder().decode(fromBase64Url(clientId.slice(4)))) as string[];
    return typeof name === "string" && name.length <= 60 && redirectUris.length && redirectUris.every((u) => typeof u === "string" && okRedirect(u)) ? { name, redirectUris } : null;
  } catch {
    return null;
  }
}

export interface AuthorizeRequest { client: Client; clientId: string; redirectUri: string; challenge: string; state: string | null }

/** A string is a problem to show the person: with a bad app or address there's nowhere safe to send them. */
export function readAuthorize(q: URLSearchParams): AuthorizeRequest | string {
  const clientId = q.get("client_id"), client = readClient(clientId);
  if (!client) return "This link isn't from an app we know. Start again from your AI app.";
  const redirectUri = q.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
  if (!client.redirectUris.some((u) => sameRedirect(u, redirectUri))) return "This link would send you somewhere your app didn't register. Start again from your AI app.";
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return "Your AI app asked in a way this server doesn't support. Update the app and try again.";
  return { client, clientId: clientId!, redirectUri, challenge, state: q.get("state") };
}

export function redirectWith(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

export const pkceMatches = (verifier: string, challenge: string): Effect.Effect<boolean> =>
  /^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
    ? Effect.map(sha256(verifier), (hex) => toBase64Url(Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16))) === challenge)
    : Effect.succeed(false);

export const resourceMetadata = (origin: string) => ({
  resource: `${origin}/mcp`,
  resource_name: "404-agent",
  authorization_servers: [origin],
  bearer_methods_supported: ["header"],
  resource_documentation: "https://github.com/silvabyte/404-agent#readme",
});

export const serverMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  revocation_endpoint: `${origin}/oauth/revoke`,
  response_types_supported: ["code"],
  response_modes_supported: ["query"],
  grant_types_supported: ["authorization_code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  revocation_endpoint_auth_methods_supported: ["none"],
  authorization_response_iss_parameter_supported: true,
});
