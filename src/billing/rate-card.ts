import * as fs from 'node:fs';
import * as path from 'node:path';
import { estimateUsageFromPromptChars, extractUsageFromAgentOutput } from './parse-usage.js';
import type {
  ApiRateRow,
  ParsedTokenUsage,
  RateCard,
  SubscriptionPlan,
  TaskCostQuote,
  TokenUsageBreakdown
} from './usage-types.js';

const DEFAULT_CARD: RateCard = {
  version: 'builtin-default',
  notes: 'Builtin fallback rate card',
  api: {
    cursor: {
      default: {
        inputPerMTok: 3,
        outputPerMTok: 15,
        cacheReadPerMTok: 0.3,
        cacheWritePerMTok: 3.75,
        reasoningPerMTok: 15
      }
    },
    antigravity: {
      default: {
        inputPerMTok: 1.25,
        outputPerMTok: 10,
        cacheReadPerMTok: 0.125,
        cacheWritePerMTok: 1.25,
        reasoningPerMTok: 10
      }
    }
  },
  subscription: {
    cursor: { monthlyUsd: 200, includedTokensPerMonth: 40_000_000 },
    antigravity: { monthlyUsd: 0, includedTokensPerMonth: 0 }
  },
  fallbackHeuristic: { usdPerMTok: 3, charsPerToken: 3.5, baseTokens: 450 }
};

let cached: { card: RateCard; loadedAt: number; path: string } | null = null;

function deepMergeRate(a: ApiRateRow, b?: Partial<ApiRateRow> | null): ApiRateRow {
  return {
    inputPerMTok: b?.inputPerMTok ?? a.inputPerMTok,
    outputPerMTok: b?.outputPerMTok ?? a.outputPerMTok,
    cacheReadPerMTok: b?.cacheReadPerMTok ?? a.cacheReadPerMTok,
    cacheWritePerMTok: b?.cacheWritePerMTok ?? a.cacheWritePerMTok,
    reasoningPerMTok: b?.reasoningPerMTok ?? a.reasoningPerMTok
  };
}

export function resolveRateCardPath(): string {
  if (process.env.PAMC_RATE_CARD_PATH) return path.resolve(process.env.PAMC_RATE_CARD_PATH);
  return path.resolve(process.cwd(), 'data', 'pricing', 'rate-card.json');
}

export function loadRateCard(forceReload = false): RateCard {
  const cardPath = resolveRateCardPath();
  if (!forceReload && cached && cached.path === cardPath && Date.now() - cached.loadedAt < 30_000) {
    return cached.card;
  }

  let card: RateCard = DEFAULT_CARD;
  try {
    if (fs.existsSync(cardPath)) {
      const raw = JSON.parse(fs.readFileSync(cardPath, 'utf8')) as RateCard;
      if (raw && raw.api && raw.subscription) {
        card = {
          ...DEFAULT_CARD,
          ...raw,
          api: { ...DEFAULT_CARD.api, ...(raw.api || {}) },
          subscription: { ...DEFAULT_CARD.subscription, ...(raw.subscription || {}) },
          fallbackHeuristic: { ...DEFAULT_CARD.fallbackHeuristic, ...(raw.fallbackHeuristic || {}) }
        };
      }
    }
  } catch {
    card = DEFAULT_CARD;
  }

  // Env overrides for CEO subscription assumptions
  const applySub = (provider: string, monthlyEnv: string, tokensEnv: string) => {
    const monthly = process.env[monthlyEnv];
    const tokens = process.env[tokensEnv];
    const cur = card.subscription[provider] || { monthlyUsd: 0, includedTokensPerMonth: 0 };
    card.subscription[provider] = {
      monthlyUsd: monthly != null && monthly !== '' ? Number(monthly) : cur.monthlyUsd,
      includedTokensPerMonth:
        tokens != null && tokens !== '' ? Number(tokens) : cur.includedTokensPerMonth
    };
  };
  applySub('cursor', 'PAMC_CURSOR_SUB_MONTHLY_USD', 'PAMC_CURSOR_SUB_INCLUDED_TOKENS');
  applySub('antigravity', 'PAMC_ANTI_SUB_MONTHLY_USD', 'PAMC_ANTI_SUB_INCLUDED_TOKENS');
  applySub('claude_code', 'PAMC_CLAUDE_SUB_MONTHLY_USD', 'PAMC_CLAUDE_SUB_INCLUDED_TOKENS');

  cached = { card, loadedAt: Date.now(), path: cardPath };
  return card;
}

export function resolveApiRate(provider: string, modelId?: string | null, card?: RateCard): ApiRateRow {
  const c = card || loadRateCard();
  const block = c.api[provider] || c.api.cursor || DEFAULT_CARD.api.cursor;
  const base = block.default;
  if (modelId && block.models) {
    const key = String(modelId).trim();
    if (block.models[key]) return deepMergeRate(base, block.models[key]);
    // fuzzy: model id contains key
    for (const [k, row] of Object.entries(block.models)) {
      if (key.includes(k) || k.includes(key)) return deepMergeRate(base, row);
    }
  }
  return base;
}

export function resolveSubscription(provider: string, card?: RateCard): SubscriptionPlan {
  const c = card || loadRateCard();
  return c.subscription[provider] || { monthlyUsd: 0, includedTokensPerMonth: 0 };
}

export function computeApiCostUsd(usage: TokenUsageBreakdown, rate: ApiRateRow): number {
  const m = 1_000_000;
  const cost =
    (usage.inputTokens / m) * rate.inputPerMTok +
    (usage.outputTokens / m) * rate.outputPerMTok +
    (usage.cacheReadTokens / m) * rate.cacheReadPerMTok +
    (usage.cacheWriteTokens / m) * rate.cacheWritePerMTok +
    (usage.reasoningTokens / m) * rate.reasoningPerMTok;
  return Number(cost.toFixed(6));
}

export function computeSubscriptionCostUsd(totalTokens: number, plan: SubscriptionPlan): number {
  if (!plan.monthlyUsd || plan.monthlyUsd <= 0) return 0;
  if (!plan.includedTokensPerMonth || plan.includedTokensPerMonth <= 0) return 0;
  const rate = plan.monthlyUsd / plan.includedTokensPerMonth;
  return Number((totalTokens * rate).toFixed(6));
}

export function quoteUsageCost(input: {
  usage: ParsedTokenUsage;
  provider: string;
  modelId?: string | null;
}): TaskCostQuote {
  const card = loadRateCard();
  const modelId = input.modelId || input.usage.modelId || null;
  const rate = resolveApiRate(input.provider, modelId, card);
  const plan = resolveSubscription(input.provider, card);
  const usage: TokenUsageBreakdown & { totalTokens: number } = {
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    cacheReadTokens: input.usage.cacheReadTokens,
    cacheWriteTokens: input.usage.cacheWriteTokens,
    reasoningTokens: input.usage.reasoningTokens,
    totalTokens: input.usage.totalTokens
  };
  const costApiUsd = computeApiCostUsd(usage, rate);
  const costSubscriptionUsd = computeSubscriptionCostUsd(usage.totalTokens, plan);
  return {
    pricingVersion: card.version,
    usageSource: input.usage.source,
    usage,
    costApiUsd,
    costSubscriptionUsd,
    costUsd: costApiUsd,
    modelId,
    provider: input.provider,
    ratedAt: Date.now()
  };
}

/**
 * Prefer measured usage from agent output; fall back to prompt-length heuristic.
 */
export function quoteTaskExecutionCost(input: {
  provider: string;
  modelId?: string | null;
  agentOutput?: string | null;
  promptChars?: number;
}): TaskCostQuote {
  const card = loadRateCard();
  const measured = extractUsageFromAgentOutput(input.agentOutput, {
    provider: input.provider,
    modelId: input.modelId,
    source: 'MEASURED'
  });
  if (measured && measured.totalTokens > 0) {
    return quoteUsageCost({
      usage: measured,
      provider: input.provider,
      modelId: input.modelId || measured.modelId
    });
  }

  const estimated = estimateUsageFromPromptChars(input.promptChars || 0, {
    provider: input.provider,
    modelId: input.modelId,
    charsPerToken: card.fallbackHeuristic.charsPerToken,
    baseTokens: card.fallbackHeuristic.baseTokens
  });
  // Heuristic cost: flat usdPerMTok on estimated total (legacy behavior, marked ESTIMATED)
  const costApiUsd = Number(
    ((estimated.totalTokens / 1_000_000) * card.fallbackHeuristic.usdPerMTok).toFixed(6)
  );
  const plan = resolveSubscription(input.provider, card);
  const costSubscriptionUsd = computeSubscriptionCostUsd(estimated.totalTokens, plan);
  return {
    pricingVersion: card.version,
    usageSource: 'ESTIMATED',
    usage: {
      inputTokens: estimated.inputTokens,
      outputTokens: estimated.outputTokens,
      cacheReadTokens: estimated.cacheReadTokens,
      cacheWriteTokens: estimated.cacheWriteTokens,
      reasoningTokens: estimated.reasoningTokens,
      totalTokens: estimated.totalTokens
    },
    costApiUsd,
    costSubscriptionUsd,
    costUsd: costApiUsd,
    modelId: input.modelId || null,
    provider: input.provider,
    ratedAt: Date.now()
  };
}

export function serializeUsageTelemetry(quote: TaskCostQuote): string {
  return JSON.stringify(quote);
}

export function parseUsageTelemetry(raw: string | null | undefined): TaskCostQuote | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as TaskCostQuote;
    if (!obj || typeof obj !== 'object' || !obj.usage) return null;
    return obj;
  } catch {
    return null;
  }
}
