/**
 * Cursor CLI model sanitizer.
 * Prefer Cursor Models pool (Auto / Composer). Strip Antigravity ids and
 * "Other Models" / API-billed ids (gpt-*, claude-*, o-series) so Pro quota
 * does not burn the API spend limit.
 */

const ANTI_OR_FOREIGN =
  /^(flash|default|claude-|gemini-|sonnet|opus|haiku|antigravity)/i;

/** Models that typically bill against Other Models / API usage on Cursor Pro */
const OTHER_OR_API_MODELS =
  /^(gpt-|o[0-9]|o-mini|o1|o3|o4|chatgpt-|claude-|gemini-|anthropic|openai)/i;

/** Safe Cursor Models pool ids — only these may be passed as --model */
const CURSOR_MODELS_POOL = /^(composer|auto)/i;

export function sanitizeModelForCursorProvider(
  raw: string | null | undefined
): string | undefined {
  const model = String(raw || '').trim();
  if (!model || model === 'default' || model === 'auto' || /^tier:/i.test(model)) {
    return undefined; // omit --model → Cursor Auto (Cursor Models pool)
  }
  if (ANTI_OR_FOREIGN.test(model) || OTHER_OR_API_MODELS.test(model)) {
    return undefined;
  }
  // Unknown / non-Composer ids → Auto (avoid accidental API routing)
  if (!CURSOR_MODELS_POOL.test(model)) {
    return undefined;
  }
  return model;
}

/** Shorten Cursor CLI model-rejection walls for chat UI. */
export function truncateCursorModelError(text: string, maxList = 8): string {
  const s = String(text || '');
  const m = s.match(/Cannot use this model:\s*(.+?)\.\s*Available models:\s*([\s\S]+)/i);
  if (!m) return s;
  const bad = m[1];
  const listed = m[2]
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
  const head = listed.slice(0, maxList).join(', ');
  const more = listed.length > maxList ? ` … (+${listed.length - maxList} more)` : '';
  return `Cannot use this model: ${bad}. Đã fallback về Auto nếu config lệch provider. Available (sample): ${head}${more}`;
}
