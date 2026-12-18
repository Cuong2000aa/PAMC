/**
 * Operational gates / flags for autonomous mission control (CEO-visible).
 */

import type { Mission, Task } from '../core/types.js';
import { unwrapAgentVisibleText } from '../adapters/agent-output.js';

export function isPlanLikeTask(task: Pick<Task, 'title' | 'requiredRole'>): boolean {
  return (
    /phase 1\b|architecture|\bplan\b/i.test(task.title || '') ||
    task.requiredRole === 'ARCHITECT' ||
    task.requiredRole === 'PLANNER'
  );
}

export function isMissionRequirementsStale(mission: Mission | null | undefined): boolean {
  return Boolean(mission?.context?.requirementsStale);
}

/** Non-plan work must not run while chat updated requirements after last Plan. */
export function staleRequirementsBlockReason(
  mission: Mission | null | undefined,
  task: Pick<Task, 'title' | 'requiredRole'>
): string | null {
  if (!isMissionRequirementsStale(mission)) return null;
  if (isPlanLikeTask(task)) return null;
  const path =
    (typeof mission?.context?.requirementsPath === 'string' && mission.context.requirementsPath) ||
    'docs/missions/<slug>/REQUIREMENTS.md';
  return (
    `REQUIREMENTS_STALE: Chat đã đổi yêu cầu sau Plan. ` +
    `Chạy lại Phase 1 / Plan (đọc ${path}) rồi mới Code/QA. ` +
    `Hoặc bấm Duyệt sau khi đã replan để xóa cờ stale.`
  );
}

export function clearRequirementsStale(mission: Mission): Mission {
  const ctx = { ...(mission.context || {}) };
  delete ctx.requirementsStale;
  ctx.requirementsClearedAt = Date.now();
  mission.context = ctx;
  return mission;
}

export function markScopeBreach(
  mission: Mission,
  taskId: string,
  files: string[]
): Mission {
  mission.context = {
    ...(mission.context || {}),
    scopeBreachAt: Date.now(),
    scopeBreachTaskId: taskId,
    scopeBreachFiles: files.slice(0, 24),
    scopeBreachCount:
      Number(mission.context?.scopeBreachCount || 0) + 1
  };
  return mission;
}

export function markTimeoutFailover(
  mission: Mission,
  info: {
    taskId: string;
    fromProvider: string;
    toProvider: string;
    sameProvider: boolean;
  }
): Mission {
  mission.context = {
    ...(mission.context || {}),
    lastTimeoutFailoverAt: Date.now(),
    lastTimeoutFailover: {
      taskId: info.taskId,
      fromProvider: info.fromProvider,
      toProvider: info.toProvider,
      sameProvider: info.sameProvider
    },
    ...(info.sameProvider
      ? { selfReviewRisk: true, selfReviewRiskAt: Date.now() }
      : {})
  };
  return mission;
}

/** Clean agent output / resolution for UI & DB (strip Cursor stream-json envelope). */
export function sanitizeAgentSummary(raw: string | null | undefined, max = 1600): string {
  const visible = unwrapAgentVisibleText(raw || '').trim() || String(raw || '').trim();
  const cleaned = visible
    .replace(/\n?PAMC_ANTI_CONVERSATION_ID=[^\s\r\n]+/gi, '')
    .replace(/\n?PAMC_CURSOR_CHAT_ID=[^\s\r\n]+/gi, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function missionOpsFlags(mission: Mission | null | undefined): {
  requirementsStale: boolean;
  scopeBreach: boolean;
  selfReviewRisk: boolean;
  timeoutFailover: boolean;
} {
  const ctx = mission?.context || {};
  return {
    requirementsStale: Boolean(ctx.requirementsStale),
    scopeBreach: Boolean(ctx.scopeBreachAt),
    selfReviewRisk: Boolean(ctx.selfReviewRisk),
    timeoutFailover: Boolean(ctx.lastTimeoutFailoverAt)
  };
}
