/**
 * Detect when Tech Lead / delivery agent refused push/MR despite soft "success" JSON.
 */

const BLOCK_RE =
  /\bDELIVERY\s*BLOCKED\b|\bREJECT\s+delivery\b|\bcannot approve PR\b|\bno PR\b.*\buntil\b|\bnot ready\b.*\b(push|PR|MR)\b/i;

export function detectDeliveryBlocked(output: string | null | undefined): string | null {
  const text = String(output || '');
  if (!text.trim()) return null;
  if (!BLOCK_RE.test(text)) return null;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hit = lines.find((l) => BLOCK_RE.test(l));
  const snippet = (hit || 'DELIVERY BLOCKED').slice(0, 240);
  return `Delivery bị chặn bởi agent (không có MR): ${snippet}`;
}

export function isDeliveryOrReviewPhase(taskTitle: string, requiredRole?: string | null): boolean {
  if (/phase 4|delivery|push|merge|pull request|\bMR\b|\bPR\b/i.test(taskTitle || '')) return true;
  if (requiredRole === 'TECH_LEAD') return true;
  return false;
}
