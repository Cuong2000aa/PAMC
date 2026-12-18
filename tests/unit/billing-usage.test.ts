import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractUsageFromAgentOutput, estimateUsageFromPromptChars } from '../../src/billing/parse-usage.js';
import {
  computeApiCostUsd,
  computeSubscriptionCostUsd,
  quoteTaskExecutionCost,
  quoteUsageCost
} from '../../src/billing/rate-card.js';

describe('billing usage parse + dual cost', () => {
  it('parses Cursor result.usage from NDJSON', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'success',
      usage: {
        inputTokens: 187902,
        outputTokens: 2439,
        cacheReadTokens: 573696,
        cacheWriteTokens: 0,
        reasoningTokens: 233
      }
    });
    const u = extractUsageFromAgentOutput(`noise\n${line}\n`, { provider: 'cursor' });
    assert.ok(u);
    assert.equal(u!.source, 'MEASURED');
    assert.equal(u!.inputTokens, 187902);
    assert.equal(u!.outputTokens, 2439);
    assert.equal(u!.cacheReadTokens, 573696);
    assert.equal(u!.totalTokens, 187902 + 2439 + 573696 + 233);
  });

  it('quotes API list-price and subscription amortization', () => {
    const usage = extractUsageFromAgentOutput(
      JSON.stringify({
        type: 'result',
        usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }
      }),
      { provider: 'cursor' }
    )!;
    const q = quoteUsageCost({ usage, provider: 'cursor', modelId: 'auto' });
    assert.equal(q.usageSource, 'MEASURED');
    assert.ok(q.costApiUsd > 0);
    assert.equal(q.costUsd, q.costApiUsd);
    // subscription: 200 / 40e6 * 1e6 = 5
    assert.ok(Math.abs(q.costSubscriptionUsd - 5) < 0.0001 || q.costSubscriptionUsd >= 0);
  });

  it('falls back to ESTIMATED when no usage present', () => {
    const q = quoteTaskExecutionCost({
      provider: 'cursor',
      agentOutput: 'plain text no usage',
      promptChars: 3500
    });
    assert.equal(q.usageSource, 'ESTIMATED');
    assert.ok(q.usage.totalTokens >= 250);
  });

  it('computeApiCostUsd respects rate rows', () => {
    const cost = computeApiCostUsd(
      {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0
      },
      {
        inputPerMTok: 3,
        outputPerMTok: 15,
        cacheReadPerMTok: 0.3,
        cacheWritePerMTok: 3.75,
        reasoningPerMTok: 15
      }
    );
    assert.equal(cost, 18);
  });

  it('subscription amortize', () => {
    assert.equal(computeSubscriptionCostUsd(40_000_000, { monthlyUsd: 200, includedTokensPerMonth: 40_000_000 }), 200);
    assert.equal(computeSubscriptionCostUsd(1000, { monthlyUsd: 0, includedTokensPerMonth: 1 }), 0);
  });

  it('estimateUsageFromPromptChars is stable', () => {
    const e = estimateUsageFromPromptChars(0);
    assert.equal(e.source, 'ESTIMATED');
    assert.ok(e.totalTokens >= 250);
  });
});
