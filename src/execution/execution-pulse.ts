/**
 * In-memory live pulse for agent executions.
 * Lets the UI distinguish "status=RUNNING in DB" vs "process actually alive + streaming".
 */

import { eventBus } from '../core/event-bus.js';

export type PulseLiveness = 'LIVE' | 'SILENT' | 'DEAD' | 'DONE' | 'UNKNOWN';

export interface ExecutionPulse {
  taskId: string;
  executionId: string;
  provider: string;
  pid: number | null;
  alive: boolean;
  liveness: PulseLiveness;
  startedAt: number;
  lastActivityAt: number;
  lastChunkPreview: string;
  detail?: string;
}

const pulses = new Map<string, ExecutionPulse>();

const SILENT_AFTER_MS = Number(process.env.PAMC_PULSE_SILENT_MS || 90_000);
const DEFAULT_PREVIEW_LEN = 180;

function preview(chunk: string): string {
  const oneLine = String(chunk || '').replace(/\s+/g, ' ').trim();
  return oneLine.slice(0, DEFAULT_PREVIEW_LEN);
}

function pidAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function computeLiveness(p: ExecutionPulse, now = Date.now()): PulseLiveness {
  if (!p.alive) return p.liveness === 'DONE' ? 'DONE' : 'DEAD';
  if (p.pid && !pidAlive(p.pid)) return 'DEAD';
  if (now - p.lastActivityAt >= SILENT_AFTER_MS) return 'SILENT';
  return 'LIVE';
}

function publish(p: ExecutionPulse): void {
  eventBus.publish('execution.pulse' as any, { ...p });
}

export function startPulse(input: {
  taskId: string;
  executionId: string;
  provider: string;
  pid?: number | null;
  detail?: string;
}): ExecutionPulse {
  const now = Date.now();
  const pulse: ExecutionPulse = {
    taskId: input.taskId,
    executionId: input.executionId,
    provider: input.provider,
    pid: input.pid ?? null,
    alive: true,
    liveness: 'LIVE',
    startedAt: now,
    lastActivityAt: now,
    lastChunkPreview: input.detail || 'started',
    detail: input.detail
  };
  pulses.set(input.taskId, pulse);
  publish(pulse);
  return pulse;
}

export function touchPulse(
  taskId: string,
  opts?: { chunk?: string; pid?: number | null; detail?: string }
): ExecutionPulse | null {
  const p = pulses.get(taskId);
  if (!p || !p.alive) return p || null;
  p.lastActivityAt = Date.now();
  if (opts?.chunk) p.lastChunkPreview = preview(opts.chunk);
  if (opts?.pid !== undefined) p.pid = opts.pid;
  if (opts?.detail) p.detail = opts.detail;
  p.liveness = computeLiveness(p);
  if (p.liveness === 'DEAD') {
    p.alive = false;
  }
  publish(p);
  return p;
}

export function endPulse(
  taskId: string,
  outcome: 'DONE' | 'DEAD',
  detail?: string
): ExecutionPulse | null {
  const p = pulses.get(taskId);
  if (!p) return null;
  p.alive = false;
  p.liveness = outcome;
  p.lastActivityAt = Date.now();
  if (detail) {
    p.detail = detail;
    p.lastChunkPreview = preview(detail);
  }
  publish(p);
  return p;
}

export function getPulse(taskId: string): ExecutionPulse | null {
  const p = pulses.get(taskId);
  if (!p) return null;
  p.liveness = computeLiveness(p);
  if (p.liveness === 'DEAD' && p.alive) {
    p.alive = false;
  }
  return { ...p };
}

export function listPulses(taskIds?: string[]): ExecutionPulse[] {
  const ids = taskIds ? new Set(taskIds) : null;
  const out: ExecutionPulse[] = [];
  for (const [taskId, p] of pulses) {
    if (ids && !ids.has(taskId)) continue;
    const snap = getPulse(taskId);
    if (snap) out.push(snap);
  }
  return out;
}

export function clearPulse(taskId: string): void {
  pulses.delete(taskId);
}

/** True when OS still sees the PID. */
export function isPidAlive(pid: number | null | undefined): boolean {
  return pidAlive(pid ?? null);
}

export function getSilentThresholdMs(): number {
  return SILENT_AFTER_MS;
}
