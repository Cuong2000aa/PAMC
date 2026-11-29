/**
 * Detects tasks stuck in RUNNING with no live agent pulse / dead PID.
 */

import type { TaskRepository, AgentRepository, WorkspaceLockRepository } from '../db/repositories.js';
import { getPulse, endPulse, getSilentThresholdMs, isPidAlive } from './execution-pulse.js';
import { eventBus } from '../core/event-bus.js';

const ZOMBIE_NO_PULSE_MS = Number(process.env.PAMC_ZOMBIE_NO_PULSE_MS || 90_000);
const ZOMBIE_SILENT_MS = Number(process.env.PAMC_ZOMBIE_SILENT_MS || 12 * 60 * 1000);

export class ZombieWatchdog {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private taskRepo: TaskRepository,
    private agentRepo: AgentRepository,
    private lockRepo: WorkspaceLockRepository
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
    // Allow process to exit in tests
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
      const pulse = getPulse(task.id);
      let reason: string | null = null;

      if (!pulse) {
        // Prefer startedAt — updatedAt can be refreshed by failed re-dispatch and hide zombies
        const anchor = task.startedAt || task.updatedAt || now;
        const age = now - anchor;
        if (age >= ZOMBIE_NO_PULSE_MS) {
          reason = `Zombie: status=RUNNING nhưng không có live pulse (im ${Math.round(age / 1000)}s). Agent process có lẽ đã chết khi PAMC restart/crash.`;
        }
      } else if (pulse.liveness === 'DEAD' || (pulse.pid && !isPidAlive(pulse.pid))) {
        reason = `Zombie: agent process chết (pid=${pulse.pid ?? 'n/a'}, provider=${pulse.provider}).`;
        endPulse(task.id, 'DEAD', reason);
      } else if (
        pulse.liveness === 'SILENT' &&
        now - pulse.lastActivityAt >= Math.max(ZOMBIE_SILENT_MS, getSilentThresholdMs() * 4)
      ) {
        // Very long silence with "alive" pid still — mark zombie if pid gone; else warn only via event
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
      endPulse(task.id, 'DEAD', reason);
      eventBus.publish('task.zombie_detected' as any, {
        taskId: task.id,
        missionId: task.missionId,
        reason
      });
      marked += 1;
    }

    return { marked };
  }
}
