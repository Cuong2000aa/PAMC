export type UsageSource = 'MEASURED' | 'ESTIMATED';

export interface TokenUsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface ParsedTokenUsage extends TokenUsageBreakdown {
  /** Sum used for dashboards / subscription amortization */
  totalTokens: number;
  source: UsageSource;
  modelId?: string | null;
  provider?: string | null;
  raw?: Record<string, unknown>;
}

export interface ApiRateRow {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
  reasoningPerMTok: number;
}

export interface SubscriptionPlan {
  monthlyUsd: number;
  includedTokensPerMonth: number;
}

export interface RateCard {
  version: string;
  notes?: string;
  api: Record<
    string,
    {
      default: ApiRateRow;
      models?: Record<string, ApiRateRow>;
    }
  >;
  subscription: Record<string, SubscriptionPlan>;
  fallbackHeuristic: {
    usdPerMTok: number;
    charsPerToken: number;
    baseTokens: number;
  };
}

export interface TaskCostQuote {
  pricingVersion: string;
  usageSource: UsageSource;
  usage: TokenUsageBreakdown & { totalTokens: number };
  /** List-price equivalent (API) */
  costApiUsd: number;
  /** Amortized subscription cost for these tokens */
  costSubscriptionUsd: number;
  /** Backward-compatible primary = API list price */
  costUsd: number;
  modelId?: string | null;
  provider: string;
  ratedAt: number;
}

export interface TaskUsageTelemetry extends TaskCostQuote {
  /** Persisted JSON blob */
}
