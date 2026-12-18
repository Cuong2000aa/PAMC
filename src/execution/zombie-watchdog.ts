/**
 * Detects tasks stuck in RUNNING with no live agent pulse / dead PID.
 * Failover-safe: ignores DEAD pulses during grace window and clears stale pulses
 * when provider no longer matches the assigned agent.
 */

import type { TaskRepository, AgentRepository, WorkspaceLockRepository } from '../db/repositories.js';
import {
  getPulse,
  endPulse,
  clearPulse,
  getSilentThresholdMs,
  isPidAlive
} from './execution-pulse.js';
import { eventBus } from '../core/event-bus.js';

// Default 3m — Plan prep + Cursor→Codex failover often exceeds 90s without a
// live agent PID yet; mission-runner now pulses during prep, but keep headroom.
const ZOMBIE_NO_PULSE_MS = Number(process.env.PAMC_ZOMBIE_NO_PULSE_MS || 180_000);
const ZOMBIE_SILENT_MS = Number(process.env.PAMC_ZOMBIE_SILENT_MS || 12 * 60_000);
/** After failover / re-assign, do not treat DEAD leftover pulse as kill signal */
const FAILOVER_GRACE_MS = Number(process.env.PAMC_FAILOVER_GRACE_MS || 60_000);

export class ZombieWatchdog {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private taskRepo: TaskRepository,
    private agentRepo: AgentRepository,
    private lockRepo: WorkspaceLockRepository,
    private onTaskTerminalFailed?: (missionId: string | null | undefined) => void
  ) {}

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {
        /* never crash server */
      }
    }, intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick(): { marked: number } {
    const now = Date.now();
    const running = this.taskRepo.list({ status: 'RUNNING' });
    let marked = 0;

    for (const task of running) {
      let pulse = getPulse(task.id);
      let reason: string | null = null;

      // Stale DEAD pulse from previous agent after failover → drop it
      if (pulse && pulse.liveness === 'DEAD') {
        const sinceDead = now - (pulse.lastActivityAt || 0);
        if (sinceDead < FAILOVER_GRACE_MS) {
          clearPulse(task.id);
          pulse = null;
        }
      }

      // Provider mismatch (e.g. pulse still antigravity but task assigned to cursor)
      if (pulse && task.assignedAgentId) {
        const agent = this.agentRepo.findById(task.assignedAgentId);
        if (
          agent?.provider &&
          pulse.provider &&
          agent.provider !== pulse.provider &&
          pulse.liveness !== 'LIVE'
        ) {
          clearPulse(task.id);
          pulse = null;
        }
      }

      if (!pulse) {
        // Prefer updatedAt so Cursor→Codex failover does not inherit stale startedAt
        // from the failed attempt (that made age look like 150s+ with no pulse).
        const anchor = Math.max(task.updatedAt || 0, task.startedAt || 0) || now;
        const age = now - anchor;
        const sinceUpdate = now - (task.updatedAt || anchor);
        if (age >= ZOMBIE_NO_PULSE_MS && sinceUpdate >= FAILOVER_GRACE_MS) {
          reason = `Zombie: status=RUNNING nhưng không có live pulse (im ${Math.round(age / 1000)}s). Agent process có lẽ đã chết khi PAMC restart/crash.`;
        }
      } else if (pulse.liveness === 'DEAD' || (pulse.pid && !isPidAlive(pulse.pid))) {
        // Only kill when DEAD is stale (not mid-failover)
        const since = now - (pulse.lastActivityAt || pulse.startedAt || now);
        if (since >= Math.min(ZOMBIE_NO_PULSE_MS, FAILOVER_GRACE_MS)) {
          reason = `Zombie: agent process chết (pid=${pulse.pid ?? 'n/a'}, provider=${pulse.provider}).`;
          endPulse(task.id, 'DEAD', reason);
        } else {
          clearPulse(task.id);
        }
      } else if (
        pulse.liveness === 'SILENT' &&
        now - pulse.lastActivityAt >= Math.max(ZOMBIE_SILENT_MS, getSilentThresholdMs() * 4)
      ) {
        if (pulse.pid && !isPidAlive(pulse.pid)) {
          reason = `Zombie: im lặng ${Math.round((now - pulse.lastActivityAt) / 1000)}s và PID không còn.`;
          endPulse(task.id, 'DEAD', reason);
        } else {
          eventBus.publish('execution.pulse' as any, {
            ...pulse,
            liveness: 'SILENT',
            detail: `Im lặng ${Math.round((now - pulse.lastActivityAt) / 1000)}s — vẫn có PID, đang chờ output`
          });
        }
      }

      if (!reason) continue;

      this.taskRepo.appendLog(task.id, {
        timestamp: now,
        source: 'SYSTEM',
        level: 'ERROR',
        message: reason
      });
      this.taskRepo.updateStatus(task.id, 'FAILED', reason.slice(0, 2000));
      this.lockRepo.releaseAllForTask(task.id);
      if (task.assignedAgentId) {
        this.agentRepo.updateStatus(task.assignedAgentId, 'IDLE', null);
      }
      clearPulse(task.id);
      eventBus.publish('task.zombie_detected' as any, {
        taskId: task.id,
        missionId: task.missionId,
        reason
      });
      try {
        this.onTaskTerminalFailed?.(task.missionId);
      } catch {
        /* ignore sync callback errors */
      }
      marked += 1;
    }

    return { marked };
  }
}
