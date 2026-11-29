/**
 * Quota & Rate-Limit Detector for IDE Agents (Antigravity, Cursor, Claude)
 */

export interface QuotaCheckResult {
  isQuotaError: boolean;
  provider: string;
  summary: string;
  detail: string;
}

const QUOTA_PATTERNS: RegExp[] = [
  /quota/i,
  /rate.?limit/i,
  /too many requests/i,
  /\b429\b/,
  /resource.?exhausted/i,
  /exceeded.*(?:limit|quota|usage)/i,
  /out of (?:quota|credits|usage|capacity)/i,
  /usage limit/i,
  /credit balance/i,
  /insufficient.?quota/i,
  /model.*exhausted/i,
  /limit reached/i
];

export function detectQuotaExhaustion(provider: string, rawMessage: string): QuotaCheckResult {
  const detail = String(rawMessage || '').trim();
  const isQuotaError = Boolean(detail && QUOTA_PATTERNS.some((re) => re.test(detail)));
  const label =
    provider === 'antigravity'
      ? 'Antigravity'
      : provider === 'cursor'
        ? 'Cursor'
        : provider || 'Agent';

  return {
    isQuotaError,
    provider,
    summary: isQuotaError
      ? `${label} đã hết hạn mức (quota / rate-limit). Vui lòng đổi model, nạp quota hoặc chuyển sang agent khác rồi chạy tiếp.`
      : '',
    detail: detail.slice(0, 600)
  };
}
