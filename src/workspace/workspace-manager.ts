/**
 * PAMC Workspace & Concurrency Manager
 * Implements shared workspace file locking (Q7) and isolated Git worktrees (Q8)
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorkspaceLockRepository } from '../db/repositories.js';
import type { WorkspaceLock } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';

const execFileAsync = promisify(execFile);

export class ConcurrentModificationError extends Error {
  constructor(public filePath: string, public holderAgentId: string, public requestingAgentId: string) {
    super(
      `Concurrent modification collision on file "${filePath}": currently locked by agent ${holderAgentId}, requested by ${requestingAgentId}`
    );
    this.name = 'ConcurrentModificationError';
  }
}

export class WorkspaceManager {
  constructor(private lockRepo: WorkspaceLockRepository) {}

  /**
   * Acquire exclusive lock on a file for an active agent turn (Decision Q7)
   */
  acquireLock(
    filePath: string,
    agentId: string,
    taskId: string,
    projectId: string,
    ttlMs: number = 120_000
  ): WorkspaceLock {
    const normalizedPath = path.normalize(filePath);
    const result = this.lockRepo.acquireLock(normalizedPath, agentId, taskId, projectId, ttlMs);

    if (!result.success) {
      eventBus.publish('lock.conflict', {
        filePath: normalizedPath,
        holderAgentId: result.holderAgentId,
        requestingAgentId: agentId,
        taskId
      });
      throw new ConcurrentModificationError(normalizedPath, result.holderAgentId || 'UNKNOWN', agentId);
    }

    eventBus.publish('lock.acquired', {
      filePath: normalizedPath,
      agentId,
      taskId,
      expiresAt: result.expiresAt
    });

    return {
      filePath: normalizedPath,
      agentId,
      taskId,
      projectId,
      acquiredAt: Date.now(),
      expiresAt: result.expiresAt!
    };
  }

  /**
   * Release lock when agent turn completes
   */
  releaseLock(filePath: string, agentId: string): boolean {
    const normalizedPath = path.normalize(filePath);
    const released = this.lockRepo.releaseLock(normalizedPath, agentId);
    if (released) {
      eventBus.publish('lock.released', { filePath: normalizedPath, agentId });
    }
    return released;
  }

  /**
   * Check if a set of files can be modified by the agent without collision
   */
  assertFilesCanBeModified(files: string[], agentId: string): void {
    const activeLocks = this.lockRepo.listActive();
    const lockMap = new Map<string, string>();
    for (const lock of activeLocks) {
      lockMap.set(lock.filePath, lock.agentId);
    }

    for (const file of files) {
      const norm = path.normalize(file);
      const holder = lockMap.get(norm);
      if (holder && holder !== agentId) {
        throw new ConcurrentModificationError(norm, holder, agentId);
      }
    }
  }

  /**
   * Release all active locks held by a task
   */
  releaseAllForTask(taskId: string): number {
    return this.lockRepo.releaseAllForTask(taskId);
  }

  /**
   * Validates that modified files comply with the task's assigned file scope (Section 8)
   */
  validateFileScope(params: {
    filesAffected: string[];
    scopePolicy?: 'STRICT_ALLOWLIST' | 'OPEN_WORKSPACE';
    modifiedFiles: string[];
  }): { valid: boolean; outOfScopeFiles: string[] } {
    const { filesAffected, scopePolicy, modifiedFiles } = params;

    if (scopePolicy === 'OPEN_WORKSPACE' || !filesAffected || filesAffected.length === 0) {
      return { valid: true, outOfScopeFiles: [] };
    }

    const normalizedAllowed = filesAffected.map((f) => path.normalize(f));
    const outOfScopeFiles: string[] = [];

    for (const mod of modifiedFiles) {
      const normMod = path.normalize(mod);
      const isAllowed = normalizedAllowed.some((allowed) => {
        if (normMod === allowed) return true;
        if (allowed.endsWith('/') || allowed.endsWith(path.sep)) {
          return normMod.startsWith(allowed);
        }
        return normMod.startsWith(allowed + path.sep);
      });

      if (!isAllowed) {
        outOfScopeFiles.push(mod);
      }
    }

    return {
      valid: outOfScopeFiles.length === 0,
      outOfScopeFiles
    };
  }

  /**
   * Optional Git Worktree provisioning for isolated experimental tasks (Decision Q8)
   */
  async provisionWorktree(repoPath: string, branchName: string, targetPath: string): Promise<string> {
    if (!fs.existsSync(repoPath)) {
      throw new Error(`Repository path ${repoPath} does not exist`);
    }

    const parentDir = path.dirname(targetPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    // git worktree add -B <branchName> <targetPath>
    await execFileAsync('git', ['worktree', 'add', '-B', branchName, targetPath], { cwd: repoPath });

    return targetPath;
  }

  /**
   * Clean up and remove Git worktree
   */
  async removeWorktree(repoPath: string, targetPath: string): Promise<void> {
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', targetPath], { cwd: repoPath });
    } catch {
      // Fallback manual cleanup if worktree metadata is orphaned
      if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
      await execFileAsync('git', ['worktree', 'prune'], { cwd: repoPath }).catch(() => {});
    }
  }
}
