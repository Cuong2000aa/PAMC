/**
 * Resolve Cursor CLI API key for duo accounts (1 IDE, 2 keys).
 *
 * Env:
 * - CURSOR_API_KEY_A / CURSOR_API_KEY_1 → Cursor 1 (Plan / Architect)
 * - CURSOR_API_KEY_B / CURSOR_API_KEY_2 → Cursor 2 (Code)
 * - CURSOR_API_KEY → legacy single key (fallback for agent-cursor)
 */

export type CursorKeySlot = 'A' | 'B' | 'LEGACY';

export const CURSOR_AGENT_1 = 'agent-cursor-1';
export const CURSOR_AGENT_2 = 'agent-cursor-2';
export const CURSOR_AGENT_LEGACY = 'agent-cursor';

export function isCursorDuoConfigured(): boolean {
  return Boolean(readKey('A') && readKey('B'));
}

export function readKey(slot: CursorKeySlot): string | null {
  if (slot === 'A') {
    return (
      trimEnv('CURSOR_API_KEY_A') ||
      trimEnv('CURSOR_API_KEY_1') ||
      null
    );
  }
  if (slot === 'B') {
    return (
      trimEnv('CURSOR_API_KEY_B') ||
      trimEnv('CURSOR_API_KEY_2') ||
      null
    );
  }
  return trimEnv('CURSOR_API_KEY') || trimEnv('CURSOR_AUTH_TOKEN') || null;
}

export function slotForAgentId(agentId: string | null | undefined): CursorKeySlot {
  const id = String(agentId || '');
  if (id === CURSOR_AGENT_1 || /cursor-1|cursor-a$/i.test(id)) return 'A';
  if (id === CURSOR_AGENT_2 || /cursor-2|cursor-b$/i.test(id)) return 'B';
  return 'LEGACY';
}

/**
 * Resolve API key for a Cursor agent. Duo agents require their slot key;
 * legacy falls back A→B→CURSOR_API_KEY so one-key setups still work.
 */
export function resolveCursorApiKey(agentId?: string | null): {
  apiKey: string | null;
  slot: CursorKeySlot;
  label: string;
} {
  const slot = slotForAgentId(agentId);
  if (slot === 'A') {
    const k = readKey('A');
    return { apiKey: k, slot, label: 'Grok Build 1' };
  }
  if (slot === 'B') {
    const k = readKey('B');
    return { apiKey: k, slot, label: 'Grok Build 2' };
  }
  const legacy =
    readKey('LEGACY') || readKey('B') || readKey('A') || null;
  return { apiKey: legacy, slot: 'LEGACY', label: 'Grok Build' };
}

export function defaultExecutionModeFromEnv(): 'CURSOR_DUO' | 'STANDARD' | null {
  const raw = String(process.env.PAMC_DEFAULT_EXECUTION_MODE || '').trim().toUpperCase();
  if (raw === 'CURSOR_DUO') return 'CURSOR_DUO';
  if (raw === 'STANDARD') return 'STANDARD';
  // Auto: both duo keys present → CURSOR_DUO
  if (isCursorDuoConfigured()) return 'CURSOR_DUO';
  return null;
}

function trimEnv(name: string): string | null {
  const v = process.env[name];
  if (v == null) return null;
  const t = String(v).trim();
  return t || null;
}
