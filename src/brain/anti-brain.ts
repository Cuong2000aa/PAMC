/**
 * PAMC Anti Brain — Antigravity is the sole thinking Chief of Staff.
 * PAMC stores directives; Grok Build (provider id: cursor) / others execute. Policy fallback keeps the pipeline
 * moving when Anti has not yet written an order.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Mission, Task, TaskRiskLevel } from '../core/types.js';
import type { ProjectMemory } from '../memory/project-memory.js';

export const BRAIN_PROVIDER = 'antigravity' as const;

export type BrainOrderKind =
  | 'WARM_MEMORY'
  | 'PLAN'
  | 'IMPLEMENT'
  | 'VERIFY'
  | 'REWORK'
  | 'REVIEW_DELIVER'
  | 'ESCALATE_HUMAN'
  | 'COMPLETE';

export type BrainOrderExecutor = 'antigravity' | 'cursor' | 'human' | 'pamc';

export type BrainDirectiveStatus = 'PENDING' | 'ACTIVE' | 'DONE' | 'CANCELLED' | 'SUPERSEDED';

export type BrainDirectiveSource = 'ANTI_BRAIN' | 'POLICY_FALLBACK';

export interface MissionDirective {
  id: string;
  missionId: string;
  seq: number;
  order: BrainOrderKind;
  executor: BrainOrderExecutor;
  rationale: string;
  targetTaskId?: string | null;
  status: BrainDirectiveStatus;
  source: BrainDirectiveSource;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  payload?: Record<string, unknown>;
}

export interface BrainStatus {
  missionId: string;
  brainProvider: typeof BRAIN_PROVIDER;
  active: MissionDirective | null;
  recent: MissionDirective[];
  memoryStatus: ProjectMemory['status'] | 'UNKNOWN';
  memoryWarmed: boolean;
  nextSuggested: MissionDirective | null;
}

const ORDER_EXECUTOR: Record<BrainOrderKind, BrainOrderExecutor> = {
  WARM_MEMORY: 'cursor',
  PLAN: 'antigravity',
  IMPLEMENT: 'cursor',
  VERIFY: 'cursor',
  REWORK: 'cursor',
  REVIEW_DELIVER: 'cursor',
  ESCALATE_HUMAN: 'human',
  COMPLETE: 'pamc'
};

const VALID_ORDERS = new Set<string>(Object.keys(ORDER_EXECUTOR));

export function executorForOrder(order: BrainOrderKind): BrainOrderExecutor {
  return ORDER_EXECUTOR[order];
}

export function parseBrainOrderKind(raw: unknown): BrainOrderKind | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toUpperCase();
  return VALID_ORDERS.has(v) ? (v as BrainOrderKind) : null;
}

function resolveBrainSkillPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'data', 'role-packs', 'brain', 'SKILL.md'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'role-packs', 'brain', 'SKILL.md'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'data', 'role-packs', 'brain', 'SKILL.md')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function loadBrainSkillBody(): string {
  const filePath = resolveBrainSkillPath();
  if (!filePath) return '# PAMC Brain\nYou are Antigravity Chief of Staff.';
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.startsWith('---')) return raw.trim();
  const end = raw.indexOf('\n---', 3);
  return (end < 0 ? raw : raw.slice(end + 4)).trim();
}

export function isMemoryWarmedForBrain(memory: ProjectMemory | null | undefined): boolean {
  return Boolean(memory && memory.status === 'WARMED' && memory.architectureNotes?.trim());
}

export function ensureMissionBrainContext(mission: Mission): Mission {
  const ctx = { ...(mission.context || {}) };
  ctx.brainProvider = BRAIN_PROVIDER;
  ctx.brainRole = 'CHIEF_OF_STAFF';
  if (!ctx.brainAttachedAt) ctx.brainAttachedAt = Date.now();
  mission.context = ctx;
  return mission;
}

export function getMissionBrainProvider(mission: Mission): string {
  const raw = mission.context?.brainProvider;
  return typeof raw === 'string' && raw ? raw : BRAIN_PROVIDER;
}

function phaseOfTask(task: Pick<Task, 'title'>): string {
  const t = task.title || '';
  if (/Solo Anti/i.test(t)) return 'SOLO';
  if (/Phase 1b/i.test(t)) return 'IMPL';
  if (/Phase 1 Architecture/i.test(t)) return 'PLAN';
  if (/Phase 2 Implementation/i.test(t)) return 'IMPL';
  if (/Phase 3 Verification/i.test(t)) return 'VERIFY';
  if (/Phase 4 Delivery/i.test(t)) return 'DELIVER';
  return 'IMPL';
}

function orderMatchesTask(order: BrainOrderKind, task: Pick<Task, 'title'>): boolean {
  const phase = phaseOfTask(task);
  switch (order) {
    case 'WARM_MEMORY':
      return phase === 'PLAN' || phase === 'SOLO' || phase === 'IMPL';
    case 'PLAN':
      return phase === 'PLAN' || phase === 'SOLO';
    case 'IMPLEMENT':
    case 'REWORK':
      return phase === 'IMPL' || phase === 'SOLO';
    case 'VERIFY':
      return phase === 'VERIFY' || phase === 'SOLO';
    case 'REVIEW_DELIVER':
      return phase === 'DELIVER' || phase === 'SOLO';
    case 'ESCALATE_HUMAN':
    case 'COMPLETE':
      return true;
    default:
      return true;
  }
}

/**
 * Policy fallback that mirrors Anti Chief-of-Staff rules when Anti has not ordered yet.
 */
export function proposeNextDirective(input: {
  mission: Mission;
  tasks: Task[];
  memory: ProjectMemory | null | undefined;
  lastFailedTaskId?: string | null;
  requireHumanOnHighRisk?: boolean;
  seq: number;
}): MissionDirective {
  const { mission, tasks, memory, lastFailedTaskId, requireHumanOnHighRisk = true, seq } = input;
  const now = Date.now();
  const mk = (order: BrainOrderKind, rationale: string, targetTaskId?: string | null): MissionDirective => ({
    id: randomUUID(),
    missionId: mission.id,
    seq,
    order,
    executor: executorForOrder(order),
    rationale,
    targetTaskId: targetTaskId ?? null,
    status: 'ACTIVE',
    source: 'POLICY_FALLBACK',
    createdBy: 'pamc_policy',
    createdAt: now,
    updatedAt: now,
    payload: {}
  });

  const terminal = new Set(['DONE', 'DELIVERED', 'VERIFIED', 'APPROVED']);
  const failed = new Set(['FAILED', 'REJECTED']);
  const allDone = tasks.length > 0 && tasks.every((t) => terminal.has(t.status));
  if (allDone || mission.status === 'COMPLETED') {
    return mk('COMPLETE', 'All tasks terminal — close mission');
  }

  if (!isMemoryWarmedForBrain(memory)) {
    const readyList = tasks.filter((t) => t.status === 'READY');
    // Warm is for pre-plan. If Plan/Code already DONE and only QA/Delivery remain,
    // do NOT block the DAG forever on WARM_MEMORY (was spinning Sync/Chạy lại).
    const warmCompatible = readyList.find(
      (t) => orderMatchesTask('WARM_MEMORY', t) || orderMatchesTask('PLAN', t) || orderMatchesTask('IMPLEMENT', t)
    );
    const lateOnly =
      readyList.length > 0 &&
      readyList.every(
        (t) => orderMatchesTask('VERIFY', t) || orderMatchesTask('REVIEW_DELIVER', t)
      );
    if (!lateOnly) {
      const ready = warmCompatible || readyList[0] || tasks[0];
      return mk(
        'WARM_MEMORY',
        `Project Memory is ${memory?.status || 'EMPTY'} — Grok Build must warm before Anti plans deeply`,
        ready?.id
      );
    }
  }

  if (lastFailedTaskId) {
    return mk('REWORK', `QC/execution failed on task ${lastFailedTaskId} — Grok Build rework; do not jump to delivery`, lastFailedTaskId);
  }

  const ready = tasks.filter((t) => t.status === 'READY');
  const running = tasks.filter((t) => t.status === 'RUNNING');
  const focus = ready[0] || running[0];

  if (!focus) {
    const blockedHuman = tasks.find((t) => t.status === 'WAITING_FOR_HUMAN');
    if (blockedHuman) {
      return mk('ESCALATE_HUMAN', 'Mission waiting on human sign-off', blockedHuman.id);
    }
    return mk('COMPLETE', 'No READY/RUNNING tasks — treat as complete or idle');
  }

  const phase = phaseOfTask(focus);
  if (phase === 'PLAN' || (phase === 'SOLO' && !tasks.some((t) => terminal.has(t.status)))) {
    return mk('PLAN', 'Memory WARMED — Anti plans scope/AC/allowlist', focus.id);
  }
  if (phase === 'IMPL') {
    return mk('IMPLEMENT', 'Anti ordered implementation bay (Grok Build / Cursor Dev)', focus.id);
  }
  if (phase === 'VERIFY') {
    return mk('VERIFY', 'Anti ordered QC bay (Grok Build)', focus.id);
  }
  if (phase === 'DELIVER') {
    const risk = (focus.riskLevel || mission.riskLevel) as TaskRiskLevel;
    if (requireHumanOnHighRisk && (risk === 'HIGH' || risk === 'CRITICAL')) {
      return mk('ESCALATE_HUMAN', `Delivery risk ${risk} — human sign-off before push`, focus.id);
    }
    return mk('REVIEW_DELIVER', 'Grok Build Tech Lead reviews + commit/PR (Push + MR)', focus.id);
  }
  if (phase === 'SOLO') {
    return mk('REVIEW_DELIVER', 'Solo path — Grok Build review and deliver', focus.id);
  }
  return mk('IMPLEMENT', 'Default: Grok Build implements next READY task', focus.id);
}

export function buildAntiBrainOrder(input: {
  missionId: string;
  order: BrainOrderKind;
  rationale: string;
  seq: number;
  targetTaskId?: string | null;
  createdBy?: string;
  payload?: Record<string, unknown>;
}): MissionDirective {
  const now = Date.now();
  return {
    id: randomUUID(),
    missionId: input.missionId,
    seq: input.seq,
    order: input.order,
    executor: executorForOrder(input.order),
    rationale: input.rationale.trim() || `Anti ordered ${input.order}`,
    targetTaskId: input.targetTaskId ?? null,
    status: 'ACTIVE',
    source: 'ANTI_BRAIN',
    createdBy: input.createdBy || 'antigravity',
    createdAt: now,
    updatedAt: now,
    payload: input.payload || {}
  };
}

export function preferredProviderForDirective(d: MissionDirective): 'antigravity' | 'cursor' | null {
  if (d.executor === 'antigravity') return 'antigravity';
  if (d.executor === 'cursor') return 'cursor';
  return null;
}

/**
 * Gate: may this READY task run under the active brain directive?
 */
export function isTaskAllowedByDirective(task: Pick<Task, 'id' | 'title'>, directive: MissionDirective | null): boolean {
  if (!directive) return true;
  if (directive.order === 'ESCALATE_HUMAN' || directive.order === 'COMPLETE') return false;
  if (directive.order === 'WARM_MEMORY') {
    // Warm can run on first READY / plan task; runner also injects warm prompt.
    return orderMatchesTask(directive.order, task);
  }
  if (directive.targetTaskId && directive.targetTaskId !== task.id) {
    // Allow if target already finished and this is next — runner should refresh directive.
    return false;
  }
  return orderMatchesTask(directive.order, task);
}

export function formatAntiBrainPrompt(input: {
  mission: Mission;
  memory: ProjectMemory | null | undefined;
  active: MissionDirective | null;
  recent: MissionDirective[];
  tasks: Array<Pick<Task, 'id' | 'title' | 'status' | 'requiredRole'>>;
}): string {
  const skill = loadBrainSkillBody();
  const memStatus = input.memory?.status || 'EMPTY';
  const lines = [
    '---',
    '## PAMC Anti Brain (Chief of Staff)',
    `brainProvider: ${BRAIN_PROVIDER}`,
    `mission: ${input.mission.id} — ${input.mission.title}`,
    `risk: ${input.mission.riskLevel} | priority: ${input.mission.priority}`,
    `projectMemory: ${memStatus} v${input.memory?.version ?? 0}`,
    '',
    skill,
    '',
    '### Current tasks',
    ...input.tasks.map((t) => `- [${t.status}] ${t.id} | ${t.requiredRole} | ${t.title}`),
    '',
    '### Active directive',
    input.active
      ? `${input.active.order} → ${input.active.executor} (${input.active.source}): ${input.active.rationale}`
      : '(none — issue an order via pamc_brain_order)',
    '',
    '### Recent directives',
    ...(input.recent.slice(0, 8).map(
      (d) => `- #${d.seq} ${d.order} [${d.status}] ${d.source}: ${d.rationale.slice(0, 120)}`
    ) || ['(none)']),
    '',
    'Issue the next order with pamc_brain_order. Prefer WARM_MEMORY until memory is WARMED.',
    '---',
    ''
  ];
  return lines.join('\n');
}

export function summarizeBrainForUi(status: BrainStatus): string {
  const a = status.active;
  if (!a) return `Brain: Antigravity · memory ${status.memoryStatus}`;
  return `Brain: Antigravity · ${a.order} → ${a.executor} · mem ${status.memoryStatus}`;
}
