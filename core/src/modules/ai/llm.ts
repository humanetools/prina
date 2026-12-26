/**
 * BYOK LLM caller (T7.3, §2.9) — direct HTTP to each provider's API (no SDKs, minimal
 * moving parts). Key stored in instance_settings['ai'] (self-hosted BYOK pattern).
 * Air-gapped/unconfigured: only this feature disabled — everything else works (§2.9).
 * Providers: Anthropic (Messages), OpenAI (Chat Completions), Google Gemini (generateContent).
 */

/** An image attached to the user turn (15-IMPL G2 multimodal) — base64 body + mime */
export interface LlmImage {
  mime: string;
  base64: string;
}

export interface LlmRequest {
  system: string;
  user: string;
  maxTokens?: number;
  /** Vision input — only providers flagged in PROVIDER_VISION accept it (callers ignore otherwise) */
  images?: LlmImage[];
  /** Aborts the provider request — the caller gave up (time limit or the client went away) */
  signal?: AbortSignal;
  /**
   * Throw LlmTruncatedError when the provider stopped at the output limit instead of returning the
   * cut-off text — for callers that need the whole answer (a JSON translation), not for chat
   */
  failOnTruncation?: boolean;
}

/** The answer ran into the output-token limit — the text is incomplete */
export class LlmTruncatedError extends Error {
  constructor(readonly partial: string) {
    super("The AI answer was cut off at the output limit");
    this.name = "LlmTruncatedError";
  }
}
export type LlmCaller = (req: LlmRequest) => Promise<string>;

/**
 * LM providers (11-IMPL routing). mistral/xai/llama/vercel/custom speak the OpenAI chat-completions
 * API — one compat caller with a per-provider base URL serves all four.
 */
export type AiProvider = "anthropic" | "openai" | "gemini" | "mistral" | "xai" | "llama" | "vercel" | "custom";

export interface AiSettings {
  provider: AiProvider;
  apiKey: string;
  model: string;
  /** Anthropic only — identity-linked API keys require an anthropic-workspace-id header */
  anthropicWorkspaceId?: string;
  /** custom only — OpenAI-compatible base URL (…/v1); mistral/xai/llama have fixed bases */
  baseUrl?: string;
}

/** Providers whose chat API accepts image parts (15-IMPL G2) — the router filters on this */
export const PROVIDER_VISION: Record<AiProvider, boolean> = {
  anthropic: true,
  openai: true,
  gemini: true,
  mistral: false,
  xai: false,
  llama: false,
  // (a gateway to many models: whether one takes images depends on the model, so it is not counted on)
  vercel: false,
  custom: false,
};

/** Fixed OpenAI-compatible bases (custom brings its own) */
export const OPENAI_COMPAT_BASES: Partial<Record<AiProvider, string>> = {
  mistral: "https://api.mistral.ai/v1",
  xai: "https://api.x.ai/v1",
  llama: "https://api.llama.com/compat/v1",
  vercel: "https://ai-gateway.vercel.sh/v1",
};

/** Per-provider default model — mirrored by the admin model picker (AiPage) */
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  anthropic: "claude-sonnet-5",
  openai: "gpt-5.1",
  gemini: "gemini-2.5-flash",
  mistral: "mistral-large-latest",
  xai: "grok-4",
  llama: "Llama-4-Maverick-17B-128E-Instruct-FP8",
  // (a gateway has no model of its own: one is chosen from its list, as provider/model)
  vercel: "",
  custom: "",
};
async function readError(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  return `LLM call failed (${res.status}): ${body.slice(0, 200)}`;
}

function anthropicCaller(settings: AiSettings): LlmCaller {
  return async ({ system, user, maxTokens = 4096, images, signal, failOnTruncation }) => {
    const content = images?.length
      ? [
          ...images.map((img) => ({
            type: "image",
            source: { type: "base64", media_type: img.mime, data: img.base64 },
          })),
          { type: "text", text: user },
        ]
      : user;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        "x-api-key": settings.apiKey,
        "anthropic-version": "2023-06-01",
        ...(settings.anthropicWorkspaceId ? { "anthropic-workspace-id": settings.anthropicWorkspaceId } : {}),
      },
      body: JSON.stringify({
        model: settings.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content }],
      }),
    });
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      content: Array<{ type: string; text?: string }>;
      stop_reason?: string;
    };
    const text = data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    if (failOnTruncation && data.stop_reason === "max_tokens") throw new LlmTruncatedError(text);
    return text;
  };
}

/**
 * Qwen hybrid models (DashScope and other OpenAI-compatible hosts) think before answering by
 * default, and the thinking spends the same output budget — a long translation came back empty.
 */
const QWEN_RE = /qwen/i;

function openaiCaller(settings: AiSettings, base = "https://api.openai.com/v1"): LlmCaller {
  return async ({ system, user, maxTokens = 4096, images, signal, failOnTruncation }) => {
    const content = images?.length
      ? [
          { type: "text", text: user },
          ...images.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mime};base64,${img.base64}` },
          })),
        ]
      : user;
    const res = await fetch(`${base.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model,
        // GPT-5-era OpenAI models reject max_tokens; other OpenAI-compatible servers (DashScope, vLLM,
        // Mistral, Ollama…) do not all honour max_completion_tokens — they get the classic field
        ...(settings.provider === "openai" || settings.provider === "xai" || settings.provider === "llama" || settings.provider === "vercel"
          ? { max_completion_tokens: maxTokens }
          : { max_tokens: maxTokens }),
        ...(settings.provider === "custom" && QWEN_RE.test(settings.model) ? { enable_thinking: false } : {}),
        messages: [
          { role: "system", content: system },
          { role: "user", content },
        ],
      }),
    });
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      choices: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
    };
    const text = data.choices[0]?.message?.content ?? "";
    if (failOnTruncation && data.choices[0]?.finish_reason === "length") throw new LlmTruncatedError(text);
    return text;
  };
}

function geminiCaller(settings: AiSettings): LlmCaller {
  return async ({ system, user, maxTokens = 4096, images, signal, failOnTruncation }) => {
    const parts = [
      ...(images ?? []).map((img) => ({ inlineData: { mimeType: img.mime, data: img.base64 } })),
      { text: user },
    ];
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`,
      {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": settings.apiKey,
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts }],
          generationConfig: { maxOutputTokens: maxTokens },
        }),
      },
    );
    if (!res.ok) throw new Error(await readError(res));
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
    };
    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("");
    if (failOnTruncation && data.candidates?.[0]?.finishReason === "MAX_TOKENS") throw new LlmTruncatedError(text);
    return text;
  };
}

export function createLlmCaller(settings: AiSettings): LlmCaller {
  switch (settings.provider) {
    case "openai":
      return openaiCaller(settings);
    case "gemini":
      return geminiCaller(settings);
    case "mistral":
    case "xai":
    case "llama":
    case "vercel":
      return openaiCaller(settings, OPENAI_COMPAT_BASES[settings.provider]!);
    case "custom":
      return openaiCaller(settings, settings.baseUrl ?? "https://localhost/v1");
    default:
      return anthropicCaller(settings);
  }
}
