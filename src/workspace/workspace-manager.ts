/**
 * PAMC Workspace & Concurrency Manager
 * Implements shared workspace file locking (Q7) and isolated Git worktrees (Q8)
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkspaceLockRepository } from '../db/repositories.js';
import type { WorkspaceLock } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';

const execFileAsync = promisify(execFile);

export interface FileSnapshot {
  path: string; // relative to workspacePath
  hash: string; // sha256 of contents
  size: number;
  mtime: number;
}

export interface WorkspaceSnapshot {
  workspacePath: string;
  timestamp: number;
  files: Map<string, FileSnapshot>;
}

export interface WorkspaceDelta {
  created: string[];
  modified: string[];
  deleted: string[];
  unmodified: string[];
  isIdentical: boolean;
}

export class WorkspaceSnapshotTracker {
  private defaultExcludes = new Set([
    '.git',
    'node_modules',
    'dist',
    '.gemini',
    'data',
    '.DS_Store',
    // Flutter / mobile / large trees — hashing these OOMs PAMC on repos like Mobile_ACFC
    'build',
    '.dart_tool',
    '.flutter-plugins-dependencies',
    '.idea',
    '.vscode',
    'Pods',
    '.gradle',
    '.worktrees',
    'coverage',
    'ios/Pods',
    'android/.gradle',
    'android/app/build',
    'PPApp',
    'dominos-app',
    '.pub-cache'
  ]);

  /**
   * Take an atomic cryptographic SHA-256 snapshot of workspace files
   */
  async takeSnapshot(
    workspacePath: string,
    options?: { exclude?: string[] }
  ): Promise<WorkspaceSnapshot> {
    const files = new Map<string, FileSnapshot>();
    const excludes = new Set([...this.defaultExcludes, ...(options?.exclude || [])]);

    if (!fs.existsSync(workspacePath)) {
      return { workspacePath, timestamp: Date.now(), files };
    }

    const walkDir = (currentDir: string) => {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (excludes.has(entry.name)) continue;

        const fullPath = path.join(currentDir, entry.name);
        const relPath = path.relative(workspacePath, fullPath).split(path.sep).join('/');

        if (entry.isDirectory()) {
          walkDir(fullPath);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          try {
            const stat = fs.statSync(fullPath);
            // Skip huge binaries (assets, archives) — avoid OOM on mobile monorepos
            if (stat.size > 2 * 1024 * 1024) {
              files.set(relPath, {
                path: relPath,
                hash: `size:${stat.size}:mtime:${stat.mtimeMs}`,
                size: stat.size,
                mtime: stat.mtimeMs
              });
              continue;
            }
            const content = fs.readFileSync(fullPath);
            const hash = createHash('sha256').update(content).digest('hex');
            files.set(relPath, {
              path: relPath,
              hash,
              size: stat.size,
              mtime: stat.mtimeMs
            });
          } catch {
            // Ignore files that cannot be read (e.g. broken symlink)
          }
        }
      }
    };

    walkDir(workspacePath);

    return {
      workspacePath,
      timestamp: Date.now(),
      files
    };
  }

  /**
   * Compute exact file changes between pre-execution and post-execution snapshots
   */
  computeDelta(preSnapshot: WorkspaceSnapshot, postSnapshot: WorkspaceSnapshot): WorkspaceDelta {
    const created: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const unmodified: string[] = [];

    // Check files in postSnapshot
    for (const [relPath, postFile] of postSnapshot.files.entries()) {
      const preFile = preSnapshot.files.get(relPath);
      if (!preFile) {
        created.push(relPath);
      } else if (preFile.hash !== postFile.hash) {
        modified.push(relPath);
      } else {
        unmodified.push(relPath);
      }
    }

    // Check files deleted from preSnapshot
    for (const [relPath] of preSnapshot.files.entries()) {
      if (!postSnapshot.files.has(relPath)) {
        deleted.push(relPath);
      }
    }

    created.sort();
    modified.sort();
    deleted.sort();
    unmodified.sort();

    return {
      created,
      modified,
      deleted,
      unmodified,
      isIdentical: created.length === 0 && modified.length === 0 && deleted.length === 0
    };
  }
}

export class ConcurrentModificationError extends Error {
  constructor(public filePath: string, public holderAgentId: string, public requestingAgentId: string) {
    super(
      `Concurrent modification collision on file "${filePath}": currently locked by agent ${holderAgentId}, requested by ${requestingAgentId}`
    );
    this.name = 'ConcurrentModificationError';
  }
}

export class WorkspaceManager {
  public snapshotTracker = new WorkspaceSnapshotTracker();

  constructor(private lockRepo: WorkspaceLockRepository) {}

  async takeSnapshot(workspacePath: string, options?: { exclude?: string[] }): Promise<WorkspaceSnapshot> {
    return this.snapshotTracker.takeSnapshot(workspacePath, options);
  }

  computeDelta(preSnapshot: WorkspaceSnapshot, postSnapshot: WorkspaceSnapshot): WorkspaceDelta {
    return this.snapshotTracker.computeDelta(preSnapshot, postSnapshot);
  }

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
   * Prune and release all expired workspace locks (Crash recovery & hygiene)
   */
  pruneExpiredLocks(): number {
    return this.lockRepo.pruneExpired();
  }

  /** Expired + orphan locks (agent IDLE / task not active) after crash */
  purgeStaleLocks(): number {
    return this.lockRepo.purgeStaleLocks();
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
