export interface LiveLlmConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}

export interface LiveLlmTiming {
  ttftMs: number;
  totalMs: number;
}

export interface ComposeLiveLineInput {
  config: LiveLlmConfig;
  /** Persona system prompt (from session.start config.prompt). */
  systemPrompt?: string;
  /** Fact list (one line per danmaku/gift/SC item). */
  facts?: string[];
  /** Director instruction (e.g. /api/live/instruct); when set takes precedence over facts. */
  directive?: string;
  fetchImpl?: typeof fetch;
  onTiming?: (timing: LiveLlmTiming) => void;
}

const DEFAULT_TIMEOUT_MS = 1500;
const MAX_LINE_CHARS = 140;

export function isLiveLlmConfigured(config: { endpoint?: string; model?: string } | null | undefined): boolean {
  return Boolean(config && config.endpoint && config.model);
}

export function buildLiveSystemPrompt(basePrompt?: string): string {
  const guard =
    "你是直播间主播的数字人分身。请用自然口语化中文说出 1 到 2 句口播，只依据用户提供的事实，不要编造事实，不要念出方括号标签，不要使用表情符号或舞台说明。只输出要说的正文。";
  const base = (basePrompt || "").trim();
  return base ? `${base}\n\n${guard}` : guard;
}

function sanitizeLiveLine(raw: string): string {
  let line = raw
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[*_`#>]/g, "")
    .trim();
  // Strip wrapping quotes commonly produced by LLMs.
  line = line.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS);
  return line;
}

function extractContent(json: unknown): string {
  const data = json as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> } | null;
  const first = data?.choices?.[0];
  const content = first?.message?.content ?? first?.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
}

function chatCompletionsUrl(endpoint: string): string {
  const base = endpoint.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

async function readStreamingContent(
  res: Response,
  startedAt: number,
  onTiming?: (timing: LiveLlmTiming) => void
): Promise<string> {
  if (!res.body) {
    const json = (await res.json()) as unknown;
    onTiming?.({ ttftMs: Date.now() - startedAt, totalMs: Date.now() - startedAt });
    return extractContent(json);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let ttftMs = -1;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(":")) continue;
        const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
        if (!payload || payload === "[DONE]") continue;
        try {
          const parsed = JSON.parse(payload) as unknown;
          if (typeof parsed === "object" && parsed && "choices" in parsed) {
            const delta = (parsed as { choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown }; text?: unknown }> }).choices?.[0];
            const piece = delta?.delta?.content ?? delta?.message?.content ?? delta?.text;
            if (typeof piece === "string" && piece) {
              if (ttftMs < 0) ttftMs = Date.now() - startedAt;
              content += piece;
            }
          }
        } catch {
          // ignore malformed SSE fragments
        }
      }
    }
  } finally {
    reader.releaseLock?.();
  }
  const totalMs = Date.now() - startedAt;
  onTiming?.({ ttftMs: ttftMs >= 0 ? ttftMs : totalMs, totalMs });
  return content;
}

/**
 * Compose a live spoken line with the OpenAI-compatible LLM configured via LOCAVATAR_LLM_*.
 * Returns null on timeout/failure so callers can fall back to the deterministic template.
 */
export async function composeLiveLine(input: ComposeLiveLineInput): Promise<string | null> {
  const { config } = input;
  if (!isLiveLlmConfigured(config)) return null;
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const facts = (input.facts ?? []).filter((f) => f.trim().length > 0);
  const parts: string[] = [];
  if (facts.length > 0) parts.push(`【直播间实时事件（只可依据以下事实）】\n${facts.join("\n")}`);
  if (input.directive && input.directive.trim()) parts.push(`【导演指令】${input.directive.trim()}`);
  const userContent = parts.join("\n");
  if (!userContent.trim()) return null;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const startedAt = Date.now();
  try {
    const res = await fetchImpl(chatCompletionsUrl(config.endpoint), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model,
        stream: true,
        temperature: 0.7,
        max_tokens: 160,
        messages: [
          { role: "system", content: buildLiveSystemPrompt(input.systemPrompt) },
          { role: "user", content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      input.onTiming?.({ ttftMs: Date.now() - startedAt, totalMs: Date.now() - startedAt });
      return null;
    }
    const contentType = res.headers.get("content-type") || "";
    let content = "";
    if (contentType.includes("text/event-stream")) {
      content = await readStreamingContent(res, startedAt, input.onTiming);
    } else {
      const json = (await res.json()) as unknown;
      const totalMs = Date.now() - startedAt;
      input.onTiming?.({ ttftMs: totalMs, totalMs });
      content = extractContent(json);
    }
    const line = sanitizeLiveLine(content);
    return line || null;
  } catch {
    input.onTiming?.({ ttftMs: Date.now() - startedAt, totalMs: Date.now() - startedAt });
    return null;
  }
}
