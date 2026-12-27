import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { setClient } from "../src/agent/claude";
import { contextText, euclid, euclidPattern, generateWithClaude, toPattern } from "../src/agent/generate";
import { notes } from "../src/formats/pattern";

describe("offline generation", () => {
  test("euclid", () => {
    expect(euclid(4, 16).map(Number).join("")).toBe("1000100010001000");
    expect(euclid(3, 8).map(Number).join("")).toBe("10010010");
    expect(euclid(0, 16).some(Boolean)).toBe(false);
    expect(euclid(4, 16, 2).map(Number).join("")).toBe("1000100010001000".slice(2) + "10");
    expect(notes(euclidPattern("A1:4,A3:8", 2)).length).toBe(24);
  });
});

describe("Claude generation (stubbed API)", () => {
  const padNames = new Array(160).fill("");
  padNames[0] = "KICK"; padNames[1] = "SNARE"; padNames[2] = "HAT";
  const ctx = { name: "DEMO", tempo: 88, padNames, existing: [] };

  test("context lists named pads only", () => {
    const t = contextText(ctx);
    expect(t).toContain("A1: KICK");
    expect(t).not.toContain("A4:");
  });

  test("toPattern drops unknown pads and out-of-range steps", () => {
    const { pattern, dropped } = toPattern({ bars: 1, explanation: "", notes: [
      { step: 0, pad: "A1", velocity: 120, lengthSteps: 1 },
      { step: 4, pad: "A2", velocity: 110, lengthSteps: 2 },
      { step: 3, pad: "J16", velocity: 90, lengthSteps: 1 },
      { step: 99, pad: "A1", velocity: 90, lengthSteps: 1 },
      { step: 1, pad: "Z9", velocity: 90, lengthSteps: 1 },
    ] }, new Set([0, 1, 2]));
    expect(dropped).toBe(3);
    expect(notes(pattern).map((n) => [n.tick, n.pad, n.gate])).toEqual([[0, 0, 120], [480, 1, 240]]);
  });

  test("request uses structured output, fallbacks and the default model; reply becomes a pattern", async () => {
    let body: any;
    let headers: Headers | undefined;
    const reply = { bars: 1, explanation: "Four on the floor.", notes: [0, 4, 8, 12].map((step) => ({ step, pad: "A1", velocity: 120, lengthSteps: 1 })) };
    const fakeFetch = async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      headers = new Headers(init.headers);
      return new Response(JSON.stringify({
        id: "msg_1", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: JSON.stringify(reply) }],
        stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    setClient(new Anthropic({ apiKey: "test", fetch: fakeFetch as any, maxRetries: 0 }));
    try {
      const g = await generateWithClaude("four on the floor", ctx);
      expect(g.explanation).toBe("Four on the floor.");
      expect(notes(g.pattern).map((n) => n.tick)).toEqual([0, 480, 960, 1440]);
      expect(body.model).toBe("claude-opus-5-5");
      expect(body.fallbacks).toBe("default");
      expect(body.output_config.format.type).toBe("json_schema");
      expect(headers!.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
      expect(body.messages[0].content).toContain("A1: KICK");
    } finally {
      setClient(undefined);
    }
  });
});
