/**
 * The tool-calling layer reports why a turn stopped, makes plain turns, and asks a model to reason
 * lightly where the provider offers the choice — falling back, once and remembered, when a model refuses it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLlmToolCaller } from "../src/modules/ai/llm-tools.js";

type Body = Record<string, any>;
const calls: Array<{ url: string; body: Body }> = [];
function provider(responses: Array<{ status?: number; json: unknown }>) {
  calls.length = 0;
  let n = 0;
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) as Body });
    const r = responses[Math.min(n++, responses.length - 1)]!;
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
}
const req = { system: "S", messages: [{ kind: "text" as const, role: "user" as const, text: "Q" }], tools: [] };
const tool = [{ name: "read", description: "open", inputSchema: { type: "object", properties: { code: { type: "string" } } } }];
afterEach(() => vi.unstubAllGlobals());

describe("why a turn stopped", () => {
  it("Gemini: MAX_TOKENS → length, STOP with a call → tools, reasoning parts are not text", async () => {
    const gemini = createLlmToolCaller({ provider: "gemini", apiKey: "k", model: "stop-a" });
    provider([{ json: { candidates: [{ finishReason: "MAX_TOKENS" }] } }]);
    expect(await gemini(req)).toMatchObject({ text: null, toolCalls: [], stop: "length" });
    provider([{ json: { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "weighing…", thought: true }, { functionCall: { name: "read", args: { code: "ab12cd34" } } }] } }] } }]);
    const turn = await gemini({ ...req, tools: tool });
    expect(turn).toMatchObject({ text: null, stop: "tools" });
    expect(turn.toolCalls[0]).toMatchObject({ name: "read", input: { code: "ab12cd34" } });
    provider([{ json: { promptFeedback: { blockReason: "SAFETY" } } }]);
    expect((await gemini(req)).stop).toBe("blocked");
  });

  it("OpenAI-style and Anthropic say it in their own words", async () => {
    provider([{ json: { choices: [{ finish_reason: "length", message: { content: null } }] } }]);
    expect((await createLlmToolCaller({ provider: "openai", apiKey: "k", model: "stop-b" })(req)).stop).toBe("length");
    provider([{ json: { stop_reason: "max_tokens", content: [] } }]);
    expect((await createLlmToolCaller({ provider: "anthropic", apiKey: "k", model: "stop-c" })(req)).stop).toBe("length");
    provider([{ json: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }]);
    expect(await createLlmToolCaller({ provider: "anthropic", apiKey: "k", model: "stop-c" })(req)).toMatchObject({ text: "done", stop: "end" });
  });
});

describe("a plain turn", () => {
  it("sends no tool list at all when there are no tools", async () => {
    provider([{ json: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] } }]);
    await createLlmToolCaller({ provider: "gemini", apiKey: "k", model: "plain-a" })(req);
    expect(calls[0]!.body.tools).toBeUndefined();
    provider([{ json: { choices: [{ finish_reason: "stop", message: { content: "ok" } }] } }]);
    await createLlmToolCaller({ provider: "custom", apiKey: "k", model: "plain-b", baseUrl: "https://llm.example/v1/" })(req);
    expect(calls[0]!.url).toBe("https://llm.example/v1/chat/completions");
    expect(calls[0]!.body.tools).toBeUndefined();
  });
});

describe("a gateway with a fixed address", () => {
  it("Vercel AI Gateway is asked at its own address, with the key alone", async () => {
    provider([{ json: { choices: [{ finish_reason: "stop", message: { content: "ok" } }] } }]);
    const turn = await createLlmToolCaller({ provider: "vercel", apiKey: "k", model: "anthropic/some-model" })({ ...req, tools: tool });
    expect(turn.text).toBe("ok");
    expect(calls[0]!.url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
    expect(calls[0]!.body.model).toBe("anthropic/some-model");
    expect(calls[0]!.body.tools).toHaveLength(1);
  });
});

describe("reason lightly", () => {
  it("asks for it in the provider's own field, and not at all unless asked", async () => {
    const ok = { json: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] } };
    provider([ok]);
    const gemini = createLlmToolCaller({ provider: "gemini", apiKey: "k", model: "effort-a" });
    await gemini(req);
    expect(calls[0]!.body.generationConfig.thinkingConfig).toBeUndefined();
    await gemini({ ...req, effort: "low" });
    expect(calls[1]!.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    provider([{ json: { choices: [{ finish_reason: "stop", message: { content: "ok" } }] } }]);
    await createLlmToolCaller({ provider: "openai", apiKey: "k", model: "effort-b" })({ ...req, effort: "low" });
    expect(calls[0]!.body.reasoning_effort).toBe("low");
    provider([{ json: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } }]);
    const anthropic = createLlmToolCaller({ provider: "anthropic", apiKey: "k", model: "effort-c" });
    await anthropic(req);
    expect(calls[0]!.body.output_config).toBeUndefined();
    await anthropic({ ...req, effort: "low" });
    expect(calls[1]!.body.output_config).toEqual({ effort: "low" });
  });

  it("a model that refuses the setting is asked again without it, and not asked with it again", async () => {
    const ok = { json: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] } };
    provider([{ status: 400, json: { error: { message: "Thinking level is not supported for this model" } } }, ok]);
    const gemini = createLlmToolCaller({ provider: "gemini", apiKey: "k", model: "effort-refuses" });
    expect((await gemini({ ...req, effort: "low" })).text).toBe("ok");
    expect(calls.map((c) => c.body.generationConfig.thinkingConfig)).toEqual([{ thinkingLevel: "low" }, undefined]);
    await gemini({ ...req, effort: "low" });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body.generationConfig.thinkingConfig).toBeUndefined();
  });

  it("a 400 that has nothing to do with the setting still surfaces", async () => {
    provider([{ status: 400, json: { error: { message: "bad request" } } }]);
    await expect(createLlmToolCaller({ provider: "gemini", apiKey: "k", model: "effort-bad" })({ ...req, effort: "low" })).rejects.toThrow(/400/);
  });
});
