/**
 * Turn Cursor/Antigravity raw stream chunks into chat-like lines for Live Agent Stream.
 */

export type StreamChatKind = 'system' | 'assistant' | 'thinking' | 'tool' | 'user' | 'error' | 'raw';

export interface StreamChatLine {
  kind: StreamChatKind;
  text: string;
  toolName?: string;
}

function pickText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) {
    return node.map(pickText).filter(Boolean).join('\n');
  }
  if (typeof node === 'object') {
    const o = node as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (typeof o.content === 'string') return o.content;
    if (Array.isArray(o.content)) return pickText(o.content);
    if (typeof o.message === 'string') return o.message;
    if (o.message && typeof o.message === 'object') return pickText(o.message);
    if (typeof o.result === 'string') return o.result;
    if (typeof o.thinking === 'string') return o.thinking;
    if (typeof o.delta === 'string') return o.delta;
  }
  return '';
}

function formatOneJson(obj: Record<string, unknown>): StreamChatLine | null {
  const type = String(obj.type || obj.event || obj.role || '').toLowerCase();
  const toolName =
    (typeof obj.toolName === 'string' && obj.toolName) ||
    (typeof obj.name === 'string' && obj.name) ||
    (typeof (obj.tool as any)?.name === 'string' && (obj.tool as any).name) ||
    undefined;

  if (type.includes('error') || obj.error) {
    const t = pickText(obj.error) || pickText(obj.message) || pickText(obj) || JSON.stringify(obj).slice(0, 400);
    return { kind: 'error', text: t };
  }

  if (type.includes('think') || type === 'reasoning') {
    const t = pickText(obj) || pickText(obj.thinking);
    if (!t) return null;
    return { kind: 'thinking', text: t };
  }

  if (
    type.includes('tool') ||
    type === 'function_call' ||
    type === 'tool_call' ||
    type === 'tool_result' ||
    toolName
  ) {
    const t =
      pickText(obj.arguments) ||
      pickText(obj.input) ||
      pickText(obj.result) ||
      pickText(obj.content) ||
      pickText(obj.message) ||
      pickText(obj);
    const label = toolName || 'tool';
    return {
      kind: 'tool',
      toolName: label,
      text: t ? `${label}: ${t}` : label
    };
  }

  if (type === 'user' || type === 'human') {
    const t = pickText(obj);
    return t ? { kind: 'user', text: t } : null;
  }

  if (
    type === 'assistant' ||
    type === 'agent' ||
    type === 'message' ||
    type === 'text' ||
    type === 'response' ||
    type === 'content_block_delta' ||
    type === 'agent_message'
  ) {
    const t = pickText(obj);
    return t ? { kind: 'assistant', text: t } : null;
  }

  // Generic object with readable text
  const t = pickText(obj);
  if (t && t.length > 2) {
    return { kind: 'assistant', text: t };
  }
  return null;
}

/**
 * Parse a raw stdout/stderr chunk (may contain partial lines). Returns chat lines + remainder buffer.
 */
export function parseAgentStreamChunk(
  chunk: string,
  lineBuffer = ''
): { lines: StreamChatLine[]; buffer: string } {
  const combined = lineBuffer + (chunk || '');
  const parts = combined.split(/\r?\n/);
  const buffer = parts.pop() ?? '';
  const lines: StreamChatLine[] = [];

  for (const raw of parts) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('▶') || line.startsWith('[MOCKED')) {
      lines.push({ kind: 'system', text: line });
      continue;
    }
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj && typeof obj === 'object') {
        const formatted = formatOneJson(obj);
        if (formatted) lines.push(formatted);
        else lines.push({ kind: 'raw', text: line.slice(0, 500) });
        continue;
      }
    } catch {
      // not JSON — plain text
    }
    // Skip noisy heartbeat-ish lines
    if (/^heartbeat\b/i.test(line)) continue;
    lines.push({ kind: 'assistant', text: line.slice(0, 2000) });
  }

  return { lines, buffer };
}

export function formatChatLineForWs(line: StreamChatLine): string {
  switch (line.kind) {
    case 'thinking':
      return `💭 ${line.text}`;
    case 'tool':
      return `🔧 ${line.text}`;
    case 'user':
      return `👤 ${line.text}`;
    case 'system':
      return `▶ ${line.text.replace(/^▶\s*/, '')}`;
    case 'error':
      return `⚠ ${line.text}`;
    case 'raw':
      return line.text;
    default:
      return line.text;
  }
}
