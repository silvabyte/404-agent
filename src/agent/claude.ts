/**
 * Thin wrapper over the Anthropic SDK for structured outputs. Credentials resolve the SDK's
 * usual way (ANTHROPIC_API_KEY, or an `ant auth login` profile). Server-side refusal
 * fallbacks are enabled.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";

export const MODEL = process.env.SP404_AGENT_MODEL || "claude-opus-5-5";

let client: Anthropic | undefined;
function getClient(): Anthropic {
  return (client ??= new Anthropic());
}

/** Swap the SDK client (tests). */
export function setClient(c: Anthropic | undefined): void {
  client = c;
}

export async function askStructured<S extends z.ZodType>(opts: {
  system: string;
  user: string;
  schema: S;
  effort?: "low" | "medium" | "high";
  maxTokens?: number;
}): Promise<z.infer<S>> {
  const msg = await getClient().beta.messages.parse({
    model: MODEL,
    max_tokens: opts.maxTokens ?? 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: opts.effort ?? "medium", format: betaZodOutputFormat(opts.schema) },
    system: opts.system,
    messages: [{ role: "user", content: opts.user }],
  });
  if (msg.stop_reason === "refusal") throw new Error("Claude declined this request");
  if (msg.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off (max_tokens)");
  if (msg.parsed_output == null) throw new Error("Claude returned no structured output");
  return msg.parsed_output as z.infer<S>;
}

export function describeApiError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "Claude API auth failed: run `ant auth login` or set ANTHROPIC_API_KEY";
  if (e instanceof Anthropic.RateLimitError) return "Claude API rate limited; try again shortly";
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}
