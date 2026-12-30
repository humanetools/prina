/**
 * Multi-provider tool-calling layer (06-IMPL-ai-assistant) — one provider-agnostic
 * transcript/turn shape, mapped to Anthropic tool_use, OpenAI function calling and
 * Gemini functionDeclarations. Same BYOK settings as the plain caller (llm.ts).
 */
import { OPENAI_COMPAT_BASES, type AiSettings } from "./llm.js";

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the tool input (object) */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  name: string;
  /** JSON-encoded outcome shown to the model */
  result: string;
}

export type AgentMessage =
  | { kind: "text"; role: "user" | "assistant"; text: string }
  /**
   * `raw` = the provider's own assistant message, exactly as it answered (Anthropic content blocks,
   * OpenAI message, Gemini content). Replayed verbatim on the next request: providers attach fields
   * to these parts that must come back unchanged (Gemini 3 thoughtSignature, thinking blocks,
   * reasoning items) — normalising to ToolCall and rebuilding would drop them, and each new model
   * would need its own field. Absent (fake LLMs, tests) → rebuilt from text/calls.
   */
  | { kind: "tool_calls"; text: string | null; calls: ToolCall[]; raw?: unknown }
  | { kind: "tool_results"; results: ToolResult[] };

/**
 * Why the provider stopped — each provider's own word read into one vocabulary (63-IMPL).
 * "length" = the output budget ran out: the turn is cut short, or empty when a model that reasons
 * before answering spent the budget on the reasoning. The caller decides what to do about it.
 */
export type TurnStop = "end" | "tools" | "length" | "blocked" | "unknown";

export interface AgentTurn {
  text: string | null;
  toolCalls: ToolCall[];
  /** provider's assistant message as received — see AgentMessage.raw */
  raw?: unknown;
  stop?: TurnStop;
}

export interface ToolCallRequest {
  system: string;
  messages: AgentMessage[];
  tools: ToolDef[];
  maxTokens?: number;
  /**
   * How much the model should reason before it speaks (63-IMPL). "low" trades depth for speed where a
   * provider offers the choice (Gemini thinking level, OpenAI reasoning effort, Anthropic effort); providers and models
   * without one ignore it. Absent = the provider's default.
   */
  effort?: "low";
}
export type LlmToolCaller = (req: ToolCallRequest) => Promise<AgentTurn>;

async function readError(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  return `LLM call failed (${res.status}): ${body.slice(0, 300)}`;
}

/**
 * Models that turned the reasoning setting down (HTTP 400) — remembered so the next call does not ask.
 * Which models take the setting changes with every release; asking once and remembering needs no list.
 */
const noEffort = new Set<string>();
const effortKey = (settings: AiSettings) => `${settings.provider}:${settings.model}`;

/** POST with the reasoning setting when the model takes it; a 400 with it → once more without, and remembered */
export async function postWithEffort(
  settings: AiSettings,
  effort: "low" | undefined,
  send: (withEffort: boolean) => Promise<Response>,
): Promise<Response> {
  const want = effort !== undefined && !noEffort.has(effortKey(settings));
  const res = await send(want);
  if (want && res.status === 400) {
    noEffort.add(effortKey(settings));
    return send(false);
  }
  return res;
}

/* ---------------------------------- Anthropic ---------------------------------- */

function anthropicToolCaller(settings: AiSettings): LlmToolCaller {
  return async ({ system, messages, tools, maxTokens = 4096, effort }) => {
    const mapped = messages.map((m) => {
      if (m.kind === "text") return { role: m.role, content: m.text };
      if (m.kind === "tool_calls")
        return {
          role: "assistant",
          content: m.raw ?? [
            ...(m.text ? [{ type: "text", text: m.text }] : []),
            ...m.calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.input })),
          ],
        };
      return {
        role: "user",
        content: m.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: r.result,
        })),
      };
    });
    const res = await postWithEffort(settings, effort, (withEffort) =>
      fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": settings.apiKey,
          "anthropic-version": "2023-06-01",
          // identity-linked keys reject requests without the workspace id (same as the streaming caller)
          ...(settings.anthropicWorkspaceId ? { "anthropic-workspace-id": settings.anthropicWorkspaceId } : {}),
        },
        body: JSON.stringify({
          model: settings.model,
          max_tokens: maxTokens,
          system,
          messages: mapped,
          // no tools = a plain turn through the same transcript shape
          ...(tools.length
            ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }
            : {}),
          // (models that think take an effort level; one that does not answers 400 and is asked without it)
          ...(withEffort ? { output_config: { effort: "low" } } : {}),
        }),
      }),
    );
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      stop_reason?: string | null;
    };
    const text = data.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const toolCalls: ToolCall[] = data.content
      .filter((c) => c.type === "tool_use")
      .map((c) => ({
        id: c.id ?? `${c.name}`,
        name: c.name ?? "",
        input: (c.input as Record<string, unknown>) ?? {},
      }));
    const why = data.stop_reason;
    const stop: TurnStop = why === "max_tokens" ? "length" : why === "tool_use" ? "tools" : why === "refusal" ? "blocked" : why ? "end" : "unknown";
    return { text: text || null, toolCalls, raw: data.content, stop };
  };
}

/* ----------------------------------- OpenAI ------------------------------------ */

function openaiToolCaller(settings: AiSettings, base = "https://api.openai.com/v1"): LlmToolCaller {
  return async ({ system, messages, tools, maxTokens = 4096, effort }) => {
    const mapped: unknown[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.kind === "text") mapped.push({ role: m.role, content: m.text });
      else if (m.kind === "tool_calls")
        mapped.push(
          m.raw ?? {
            role: "assistant",
            content: m.text ?? null,
            tool_calls: m.calls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.input) },
            })),
          },
        );
      else
        for (const r of m.results)
          mapped.push({ role: "tool", tool_call_id: r.id, content: r.result });
    }
    const res = await postWithEffort(settings, effort, (withEffort) =>
      fetch(`${base.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${settings.apiKey}`,
        },
        body: JSON.stringify({
          model: settings.model,
          max_completion_tokens: maxTokens,
          messages: mapped,
          ...(withEffort ? { reasoning_effort: "low" } : {}),
          ...(tools.length
            ? { tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) }
            : {}),
        }),
      }),
    );
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      choices: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    const msg = data.choices[0]?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((c) => {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(c.function.arguments) as Record<string, unknown>;
      } catch {
        /* left empty — the tool handler reports invalid input back to the model */
      }
      return { id: c.id, name: c.function.name, input };
    });
    const why = data.choices[0]?.finish_reason;
    const stop: TurnStop = why === "length" ? "length" : why === "tool_calls" ? "tools" : why === "content_filter" ? "blocked" : why ? "end" : "unknown";
    return { text: msg?.content || null, toolCalls, raw: msg, stop };
  };
}

/* ----------------------------------- Gemini ------------------------------------ */

/**
 * Gemini accepts an OpenAPI subset, not full JSON Schema — unknown keys are hard 400s.
 * Keep only the fields its function declarations understand.
 */
const GEMINI_SCHEMA_KEYS = new Set([
  "type", "format", "description", "enum", "items", "properties", "required", "nullable",
]);
function geminiSanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSanitizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, geminiSanitizeSchema(pv)]),
      );
    } else if (GEMINI_SCHEMA_KEYS.has(k)) {
      out[k] = geminiSanitizeSchema(v);
    }
  }
  return out;
}

function geminiToolCaller(settings: AiSettings): LlmToolCaller {
  return async ({ system, messages, tools, maxTokens = 4096, effort }) => {
    const contents = messages.map((m) => {
      if (m.kind === "text")
        return { role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text }] };
      if (m.kind === "tool_calls")
        return (
          m.raw ?? {
            role: "model",
            parts: [
              ...(m.text ? [{ text: m.text }] : []),
              ...m.calls.map((c) => ({ functionCall: { name: c.name, args: c.input } })),
            ],
          }
        );
      return {
        role: "user",
        parts: m.results.map((r) => ({
          functionResponse: { name: r.name, response: { output: r.result } },
        })),
      };
    });
    const res = await postWithEffort(settings, effort, (withEffort) =>
      fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": settings.apiKey },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: system }] },
          contents,
          ...(tools.length
            ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: geminiSanitizeSchema(t.inputSchema) })) }] }
            : {}),
          generationConfig: { maxOutputTokens: maxTokens, ...(withEffort ? { thinkingConfig: { thinkingLevel: "low" } } : {}) },
        }),
      }),
    );
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { role?: string; parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name: string; args?: unknown } }> };
        finishReason?: string;
      }>;
      promptFeedback?: { blockReason?: string };
    };
    const content = data.candidates?.[0]?.content;
    const parts = content?.parts ?? [];
    // a part marked as the model's reasoning is not part of what it says
    const text = parts.filter((p) => p.text && p.thought !== true).map((p) => p.text).join("");
    // Gemini has no call ids — synthesize stable ones for the transcript
    const toolCalls: ToolCall[] = parts
      .filter((p) => p.functionCall)
      .map((p, i) => ({
        id: `${p.functionCall!.name}-${i}`,
        name: p.functionCall!.name,
        input: (p.functionCall!.args as Record<string, unknown>) ?? {},
      }));
    const why = data.candidates?.[0]?.finishReason;
    const stop: TurnStop = data.promptFeedback?.blockReason
      ? "blocked"
      : why === "MAX_TOKENS" ? "length" : why === "STOP" ? (toolCalls.length ? "tools" : "end") : why ? "blocked" : "unknown";
    // the content object (role + parts, thoughtSignature and all) is what goes back next turn
    return { text: text || null, toolCalls, ...(content ? { raw: { role: "model", parts } } : {}), stop };
  };
}

export function createLlmToolCaller(settings: AiSettings): LlmToolCaller {
  switch (settings.provider) {
    case "openai":
      return openaiToolCaller(settings);
    case "mistral":
    case "xai":
    case "llama":
    case "vercel":
      return openaiToolCaller(settings, OPENAI_COMPAT_BASES[settings.provider]!);
    case "custom":
      return openaiToolCaller(settings, settings.baseUrl ?? "https://localhost/v1");
    case "gemini":
      return geminiToolCaller(settings);
    default:
      return anthropicToolCaller(settings);
  }
}
