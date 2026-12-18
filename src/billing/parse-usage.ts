import type { ParsedTokenUsage, TokenUsageBreakdown, UsageSource } from './usage-types.js';

function num(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v);
    if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) {
      const n = Number(v);
      if (n >= 0) return Math.round(n);
    }
  }
  return 0;
}

function fromUsageObject(u: Record<string, unknown>): TokenUsageBreakdown | null {
  const inputTokens = num(
    u.inputTokens,
    u.input_tokens,
    u.promptTokens,
    u.prompt_tokens,
    u.promptTokenCount
  );
  const outputTokens = num(
    u.outputTokens,
    u.output_tokens,
    u.completionTokens,
    u.completion_tokens,
    u.candidatesTokenCount
  );
  const cacheReadTokens = num(
    u.cacheReadTokens,
    u.cache_read_tokens,
    u.cacheRead,
    u.cached_tokens,
    u.cacheTokens
  );
  const cacheWriteTokens = num(
    u.cacheWriteTokens,
    u.cache_write_tokens,
    u.cacheWrite,
    u.cacheCreationTokens
  );
  const reasoningTokens = num(
    u.reasoningTokens,
    u.reasoning_tokens,
    u.thinkingTokens,
    u.thinking_tokens
  );

  const totalHint = num(u.totalTokens, u.total_tokens, u.totalTokenCount);
  if (
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens === 0 &&
    totalHint === 0
  ) {
    return null;
  }

  // Some payloads only expose totalTokens
  if (
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens === 0 &&
    totalHint > 0
  ) {
    return {
      inputTokens: totalHint,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0
    };
  }

  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

function totalOf(b: TokenUsageBreakdown): number {
  return (
    b.inputTokens +
    b.outputTokens +
    b.cacheReadTokens +
    b.cacheWriteTokens +
    b.reasoningTokens
  );
}

/**
 * Extract token usage from Cursor/Anti agent stdout/result blobs.
 * Prefers the last `type: result` object that carries a `usage` field.
 */
export function extractUsageFromAgentOutput(
  output: string | null | undefined,
  opts?: { provider?: string | null; modelId?: string | null; source?: UsageSource }
): ParsedTokenUsage | null {
  const text = String(output || '');
  if (!text.trim()) return null;

  type BestHit = {
    breakdown: TokenUsageBreakdown;
    raw: Record<string, unknown>;
    modelId?: string;
  };
  let best: BestHit | null = null;

  const tryObj = (obj: Record<string, unknown>) => {
    const usageNode =
      (obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null) ||
      (obj.tokenUsage && typeof obj.tokenUsage === 'object'
        ? (obj.tokenUsage as Record<string, unknown>)
        : null) ||
      (obj.token_usage && typeof obj.token_usage === 'object'
        ? (obj.token_usage as Record<string, unknown>)
        : null);

    if (!usageNode) return;
    const breakdown = fromUsageObject(usageNode);
    if (!breakdown) return;
    const modelId =
      (typeof obj.model === 'string' && obj.model) ||
      (typeof obj.modelId === 'string' && obj.modelId) ||
      (typeof usageNode.model === 'string' && usageNode.model) ||
      undefined;
    // Prefer later / richer usage records
    const hit: BestHit = { breakdown, raw: usageNode, modelId: modelId || undefined };
    if (!best || totalOf(breakdown) >= totalOf(best.breakdown)) {
      best = hit;
    }
  };

  // Line-delimited JSON (Cursor --output-format json)
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === 'object') tryObj(obj);
    } catch {
      /* skip */
    }
  }

  // Embedded JSON object containing "usage"
  if (!best) {
    const usageIdx = text.lastIndexOf('"usage"');
    if (usageIdx >= 0) {
      // Walk left to nearest '{' and attempt progressive parse
      let start = usageIdx;
      while (start > 0 && text[start] !== '{') start--;
      for (let end = usageIdx; end < text.length; end++) {
        if (text[end] !== '}') continue;
        const slice = text.slice(start, end + 1);
        try {
          const obj = JSON.parse(slice) as Record<string, unknown>;
          if (obj && typeof obj === 'object') tryObj(obj);
        } catch {
          /* keep growing */
        }
      }
    }
  }

  // Whole-blob JSON
  if (!best) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (obj && typeof obj === 'object') tryObj(obj);
    } catch {
      /* ignore */
    }
  }

  const hit = best as BestHit | null;
  if (!hit) return null;

  return {
    ...hit.breakdown,
    totalTokens: totalOf(hit.breakdown),
    source: opts?.source || 'MEASURED',
    modelId: opts?.modelId || hit.modelId || null,
    provider: opts?.provider || null,
    raw: hit.raw
  };
}

export function estimateUsageFromPromptChars(
  promptChars: number,
  opts?: { provider?: string | null; modelId?: string | null; charsPerToken?: number; baseTokens?: number }
): ParsedTokenUsage {
  const charsPerToken = opts?.charsPerToken && opts.charsPerToken > 0 ? opts.charsPerToken : 3.5;
  const base = opts?.baseTokens && opts.baseTokens > 0 ? opts.baseTokens : 450;
  const inputTokens = Math.max(250, Math.round(promptChars / charsPerToken) + base);
  return {
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: inputTokens,
    source: 'ESTIMATED',
    modelId: opts?.modelId || null,
    provider: opts?.provider || null
  };
}
