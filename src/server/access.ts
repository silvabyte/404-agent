/** Is this the owner? Cloudflare Access signs people in and sends a signed token along with each request. */
import { Effect } from "effect";
import { createRemoteJWKSet, jwtVerify } from "jose";

export interface AccessSettings {
  /** https://<team>.cloudflareaccess.com */
  team: string;
  /** The Access application's audience tag. */
  audience: string;
  /** The one person allowed in. */
  email: string;
}

export type Gate = (request: Request) => Effect.Effect<boolean>;

/** Anything missing means nobody gets in. */
export function ownerOnly(s: Partial<AccessSettings>): Gate {
  const { team, audience, email } = s;
  if (!team || !audience || !email) return () => Effect.succeed(false);
  const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", team));
  return (request) => Effect.tryPromise(() => jwtVerify(request.headers.get("cf-access-jwt-assertion") ?? "", keys, {
    issuer: new URL(team).origin, audience, algorithms: ["RS256"], requiredClaims: ["exp", "email"],
  })).pipe(
    Effect.map(({ payload }) => String(payload.email).toLowerCase() === email.toLowerCase()),
    Effect.orElseSucceed(() => false),
  );
}
