/**
 * Quota & Rate-Limit Detector for IDE Agents (Antigravity, Cursor, Codex, Claude)
 * Distinguishes short rate-limits vs hard plan/quota exhaustion for cooldown length.
 */

export type QuotaSeverity = 'none' | 'rate_limit' | 'quota_exhausted';

export interface QuotaCheckResult {
  isQuotaError: boolean;
  severity: QuotaSeverity;
  /** Suggested cooldown ms for PAGBR hard-gate */
  cooldownMs: number;
  provider: string;
  summary: string;
  detail: string;
}

/** Soft 429 / temporary throttle — short cooldown, retry soon OK */
const RATE_LIMIT_PATTERNS: RegExp[] = [
  /\b429\b/,
  /too many requests/i,
  /rate.?limit(?:ed)?/i,
  /temporar(?:y|ily).*(?:limit|throttl)/i,
  /slow down/i,
  /try again (?:in|later|after)/i
];

/** Hard plan / credit / daily-monthly cap — long cooldown, switch provider */
const QUOTA_EXHAUSTED_PATTERNS: RegExp[] = [
  /\bquota\b/i,
  /resource.?exhausted/i,
  /exceeded.*(?:limit|quota|usage|allowance)/i,
  /out of (?:quota|credits|usage|capacity|tokens)/i,
  /usage limit/i,
  /credit balance/i,
  /insufficient.?(?:quota|credits)/i,
  /model.*exhausted/i,
  /limit reached/i,
  /you've hit (?:your )?(?:limit|quota|cap)/i,
  /you have (?:reached|hit|exceeded)/i,
  /plan (?:limit|quota|cap)/i,
  /monthly (?:limit|quota|cap|allowance)/i,
  /daily (?:limit|quota|cap)/i,
  /billing|payment required|upgrade your plan/i,
  /no (?:remaining )?credits/i,
  /token(?:s)? (?:exhausted|depleted|used up)/i,
  /hết (?:hạn mức|quota|token|credit)/i,
  /không còn (?:token|quota|credit)/i
];

function providerLabel(provider: string): string {
  const p = String(provider || '').toLowerCase();
  if (p === 'antigravity') return 'Antigravity';
  if (p === 'cursor') return 'Grok Build';
  if (p === 'codex') return 'Codex';
  if (p === 'claude_code' || p === 'claude') return 'Claude Code';
  return provider || 'Agent';
}

/** Cursor "Other Models" / API pool exhausted — Composer/Auto (Cursor Models) may still work. */
const OTHER_MODELS_POOL_PATTERNS: RegExp[] = [
  /other models/i,
  /api model usage/i,
  /on-demand spend/i,
  /spend limit/i,
  /\$\d+.*(?:api|model) usage/i,
  /actionrequirederror/i,
  /you've hit your usage limit/i,
  /switch to a different model/i
];

function defaultCooldownMs(severity: QuotaSeverity): number {
  if (severity === 'quota_exhausted') {
    const n = Number(process.env.PAMC_QUOTA_EXHAUSTED_COOLDOWN_MS || 6 * 60 * 60_000);
    return Number.isFinite(n) && n > 0 ? n : 6 * 60 * 60_000;
  }
  if (severity === 'rate_limit') {
    const n = Number(process.env.PAMC_RATE_LIMIT_COOLDOWN_MS || 15 * 60_000);
    return Number.isFinite(n) && n > 0 ? n : 15 * 60_000;
  }
  return 0;
}

export function detectQuotaExhaustion(provider: string, rawMessage: string): QuotaCheckResult {
  const detail = String(rawMessage || '').trim();
  const label = providerLabel(provider);

  if (!detail) {
    return {
      isQuotaError: false,
      severity: 'none',
      cooldownMs: 0,
      provider,
      summary: '',
      detail: ''
    };
  }

  const isHard = QUOTA_EXHAUSTED_PATTERNS.some((re) => re.test(detail));
  const isSoft = !isHard && RATE_LIMIT_PATTERNS.some((re) => re.test(detail));
  // Ambiguous "quota" often appears with rate-limit wording — hard wins if both
  let severity: QuotaSeverity = isHard ? 'quota_exhausted' : isSoft ? 'rate_limit' : 'none';
  // Cursor Other Models / API pool empty ≠ entire Cursor account dead.
  // Use short cooldown so Composer/Auto (Cursor Models) can retry after model switch.
  const otherModelsPool =
    String(provider).toLowerCase() === 'cursor' &&
    OTHER_MODELS_POOL_PATTERNS.some((re) => re.test(detail));
  if (otherModelsPool && severity === 'quota_exhausted') {
    severity = 'rate_limit';
  }
  const isQuotaError = severity !== 'none';
  let cooldownMs = defaultCooldownMs(severity);
  if (otherModelsPool) {
    const n = Number(process.env.PAMC_OTHER_MODELS_COOLDOWN_MS || 3 * 60_000);
    cooldownMs = Number.isFinite(n) && n > 0 ? n : 3 * 60_000;
  }

  let summary = '';
  if (otherModelsPool && isQuotaError) {
    summary =
      `${label} hết hạn mức Other Models / API. ` +
      `Giữ Cursor Models (Auto/Composer). Cooldown ngắn ~${Math.round(cooldownMs / 60_000)} phút — không ban 6h.`;
  } else if (severity === 'quota_exhausted') {
    summary =
      `${label} hết hạn mức / hết token (quota). ` +
      `PAMC đã tự loại agent này khỏi routing ~${Math.round(cooldownMs / 3600_000)}h và failover sang bot còn hạn.`;
  } else if (severity === 'rate_limit') {
    summary =
      `${label} bị rate-limit tạm thời. ` +
      `PAMC cooldown ~${Math.round(cooldownMs / 60_000)} phút rồi thử lại / chuyển agent.`;
  }

  return {
    isQuotaError,
    severity,
    cooldownMs,
    provider,
    summary,
    detail: detail.slice(0, 600)
  };
}
