/**
 * Cursor CLI (--output-format stream-json) often returns a final JSON envelope:
 *   {"type":"result","result":"<markdown reply>", "usage":{...}, ...}
 * PAMC must unwrap `.result` for chat display + ```pamc-action``` auto-create.
 */

export function unwrapAgentVisibleText(raw: string | null | undefined): string {
  const s = String(raw || '').trim();
  if (!s) return '';

  // NDJSON / multi-line stream: prefer last result envelope
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    const extracted = extractResultField(line);
    if (extracted != null) return extracted;
  }

  // Whole blob is one JSON object
  if (s.startsWith('{') && s.includes('"result"')) {
    const extracted = extractResultField(s);
    if (extracted != null) return extracted;
  }

  return s;
}

export function parsePamcActionBlock(raw: string | null | undefined): Record<string, unknown> | null {
  const text = unwrapAgentVisibleText(raw);
  const match = text.match(/```pamc-action\s*([\s\S]*?)```/i);
  if (!match?.[1]) return null;
  try {
    const act = JSON.parse(match[1].trim());
    if (act && typeof act === 'object' && !Array.isArray(act)) {
      return act as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Optional ```pamc-memory``` JSON — durable source understanding to merge into Project Memory.
 * Shape: { summary?, architectureNotes?, gotchas?, doNotTouch?, keyFiles?, glossary?, moduleMap? }
 */
export function parsePamcMemoryBlock(raw: string | null | undefined): Record<string, unknown> | null {
  const text = unwrapAgentVisibleText(raw);
  const match = text.match(/```pamc-memory\s*([\s\S]*?)```/i);
  if (!match?.[1]) return null;
  try {
    const mem = JSON.parse(match[1].trim());
    if (mem && typeof mem === 'object' && !Array.isArray(mem)) {
      return mem as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/** Strip pamc-action / pamc-memory fences from chat display text. */
export function stripPamcProtocolBlocks(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/```pamc-action\s*[\s\S]*?```/gi, '')
    .replace(/```pamc-memory\s*[\s\S]*?```/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractResultField(jsonText: string): string | null {
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object') return null;
    const result = (parsed as { result?: unknown; type?: unknown }).result;
    const type = (parsed as { type?: unknown }).type;
    if (typeof result !== 'string') return null;
    // Cursor success envelope, or any object with string result + type result
    if (type === 'result' || type === 'assistant' || typeof type === 'string' || 'usage' in (parsed as object)) {
      return result;
    }
    return result;
  } catch {
    return null;
  }
}
