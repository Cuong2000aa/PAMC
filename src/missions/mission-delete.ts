/**
 * Delete mission (unpushed only) + scoped git revert of files attributed to that mission.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Mission, Task } from '../core/types.js';
import type { GitManager } from '../git/git-manager.js';
import { resolveMissionPacketDir } from './mission-packet.js';

export function isMissionPushedToRemote(mission: Mission): boolean {
  const url = String(mission.deliveryUrl || '').trim();
  if (!url) return false;
  if (url === 'local://no-push') return false;
  // MR/PR URL or git://origin/...#sha from external push detect
  return true;
}

/** Parse file paths listed under DONE.md entries: `  - \`path\`` */
export function parseDoneMdFiles(doneMdContent: string): string[] {
  const out: string[] = [];
  const re = /^\s*-\s+`([^`]+)`\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(doneMdContent)) !== null) {
    const p = m[1].trim().replace(/^\.\//, '');
    if (p && p !== '(none)' && !p.includes('..')) out.push(p);
  }
  return Array.from(new Set(out));
}

export function collectMissionRevertFiles(params: {
  mission: Mission;
  tasks: Task[];
  projectRepoPath: string;
  overrideRepoPath?: string;
}): { repoPath: string; files: string[]; packetDir: string | null } {
  const { absoluteDir, relativeDir, baseRepoPath } = resolveMissionPacketDir(
    params.mission,
    params.projectRepoPath,
    params.overrideRepoPath
  );
  const files = new Set<string>();

  const donePath = path.join(absoluteDir, 'DONE.md');
  if (fs.existsSync(donePath)) {
    try {
      for (const f of parseDoneMdFiles(fs.readFileSync(donePath, 'utf8'))) {
        files.add(f);
      }
    } catch {
      /* ignore */
    }
  }

  // Only concrete file paths from filesAffected — NEVER directory prefixes like lib/
  // (expanding lib/ against dirty tree would wipe unrelated WIP).
  for (const t of params.tasks) {
    for (const f of t.filesAffected || []) {
      const clean = String(f || '').trim().replace(/^\.\//, '');
      if (!clean || clean.endsWith('/')) continue;
      files.add(clean);
    }
  }

  // Never revert the packet folder via git checkout of individual packet files as "product code"
  // (packet is local-excluded); still allow deleting the folder separately.
  for (const f of Array.from(files)) {
    if (f.startsWith('docs/missions/') || f.startsWith(relativeDir + '/')) {
      files.delete(f);
    }
  }

  return {
    repoPath: baseRepoPath,
    files: Array.from(files),
    packetDir: fs.existsSync(absoluteDir) ? absoluteDir : null
  };
}

export async function revertMissionFiles(params: {
  git: GitManager;
  repoPath: string;
  files: string[];
}): Promise<{ restored: string[]; removedUntracked: string[]; skipped: string[] }> {
  const restored: string[] = [];
  const removedUntracked: string[] = [];
  const skipped: string[] = [];
  if (!params.files.length) {
    return { restored, removedUntracked, skipped };
  }

  let status: { modifiedFiles: string[]; untrackedFiles: string[] };
  try {
    status = await params.git.getStatus(params.repoPath);
  } catch {
    return { restored, removedUntracked, skipped: [...params.files] };
  }
  const dirty = new Set([...status.modifiedFiles, ...status.untrackedFiles]);
  const untracked = new Set(status.untrackedFiles);

  const toRestore: string[] = [];
  for (const f of params.files) {
    if (!dirty.has(f)) {
      skipped.push(f);
      continue;
    }
    if (untracked.has(f)) {
      const abs = path.join(params.repoPath, f);
      try {
        if (fs.existsSync(abs)) {
          const st = fs.statSync(abs);
          if (st.isDirectory()) fs.rmSync(abs, { recursive: true, force: true });
          else fs.unlinkSync(abs);
          removedUntracked.push(f);
        } else {
          skipped.push(f);
        }
      } catch {
        skipped.push(f);
      }
    } else {
      toRestore.push(f);
    }
  }

  if (toRestore.length > 0) {
    try {
      await params.git.restoreFiles(params.repoPath, toRestore);
      restored.push(...toRestore);
    } catch {
      // Fallback one-by-one
      for (const f of toRestore) {
        try {
          await params.git.restoreFiles(params.repoPath, [f]);
          restored.push(f);
        } catch {
          skipped.push(f);
        }
      }
    }
  }

  return { restored, removedUntracked, skipped };
}
