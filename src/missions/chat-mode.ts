/**
 * Project Chat control mode.
 * Cursor-like (default): talk only — no auto mission from agent JSON, less protocol spam.
 * Orchestrator: legacy PAMC bridge (pamc-action / autoRun).
 */

export type PamcChatMode = 'cursor' | 'orchestrator';

export function getProjectChatMode(): PamcChatMode {
  const raw = String(process.env.PAMC_CHAT_MODE || process.env.PAMC_CHAT_CURSOR_LIKE || 'cursor')
    .trim()
    .toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'orchestrator' || raw === 'legacy') {
    return 'orchestrator';
  }
  // PAMC_CHAT_CURSOR_LIKE=1 / cursor / true / default
  return 'cursor';
}

export function isCursorLikeChat(): boolean {
  return getProjectChatMode() === 'cursor';
}

/** Allow agent ```pamc-action``` to create missions (still never autoRun in cursor mode). */
export function allowAgentMissionFromChat(): boolean {
  if (!isCursorLikeChat()) return true;
  return String(process.env.PAMC_CHAT_ALLOW_AGENT_MISSION || '').trim() === '1';
}
