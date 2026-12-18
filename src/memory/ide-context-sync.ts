/**
 * Sync Cursor IDE + Codex extension chat context into PAMC Project Memory.
 * Sources: ~/.codex/sessions (openai.chatgpt extension) and ~/.cursor/projects/.../agent-transcripts
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { Project } from '../core/types.js';
import {
  type ProjectMemory,
  emptyProjectMemory,
  getProjectMemory
} from './project-memory.js';
import { loadIdeTranscriptDigest } from '../adapters/cursor-chat-bind.js';

export interface IdeSyncSource {
  provider: 'codex-extension' | 'cursor-agent';
  title: string;
  path: string;
  updatedAt: number;
  snippetCount: number;
}

export interface IdeSyncResult {
  digest: string;
  sources: IdeSyncSource[];
  dirtyFiles: string[];
  memory: ProjectMemory;
}

function repoNorm(p: string): string {
  return path.resolve(p).replace(/\\/g, '/');
}

function extractCodexMessageText(payload: any): { role: string; text: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.type !== 'message') return null;
  const role = String(payload.role || '');
  if (role !== 'user' && role !== 'assistant') return null;
  const parts = Array.isArray(payload.content) ? payload.content : [];
  const texts: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') texts.push(part.text);
  }
  const text = texts.join('\n').replace(/\s+/g, ' ').trim();
  if (!text || text.length < 12) return null;
  // Skip huge system/developer dumps
  if (role === 'assistant' && text.length > 4000) {
    return { role, text: text.slice(0, 4000) };
  }
  return { role, text };
}

export function listCodexRolloutsForRepoExport(
  repoPath: string,
  limit = 4
): Array<{ file: string; mtime: number }> {
  return listCodexRolloutsForRepo(repoPath, limit);
}

function listCodexRolloutsForRepo(repoPath: string, limit = 4): Array<{ file: string; mtime: number }> {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  if (!fs.existsSync(root)) return [];
  const want = repoNorm(repoPath);
  const out: Array<{ file: string; mtime: number }> = [];
  const walk = (dir: string) => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const head = fs.readFileSync(full, { encoding: 'utf8' }).slice(0, 2500);
          if (!head.includes(want) && !head.includes(path.basename(want))) continue;
          // Prefer sessions whose session_meta cwd matches
          if (!head.includes(`"cwd": "${want}"`) && !head.includes(`"cwd":"${want}"`)) {
            // still allow if Mobile_ACFC path appears in early meta
            if (!head.includes(want)) continue;
          }
          const st = fs.statSync(full);
          out.push({ file: full, mtime: st.mtimeMs });
        } catch {
          /* skip */
        }
      }
    }
  };
  walk(root);
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, limit);
}

export function extractCodexTurnsFromFile(
  file: string
): Array<{ id: string; role: 'user' | 'assistant'; text: string }> {
  const msgs: Array<{ id: string; role: 'user' | 'assistant'; text: string }> = [];
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      try {
        const obj = JSON.parse(line);
        if (obj.type !== 'response_item') continue;
        const msg = extractCodexMessageText(obj.payload);
        if (!msg) continue;
        const id = String(obj.payload?.id || `${obj.ordinal || msgs.length}:${msg.role}:${msg.text.slice(0, 40)}`);
        msgs.push({
          id,
          role: msg.role === 'user' ? 'user' : 'assistant',
          text: msg.text
        });
      } catch {
        /* skip */
      }
    }
  } catch {
    /* ignore */
  }
  return msgs;
}

function digestCodexRollout(file: string, maxSnippets = 16): { title: string; lines: string[]; count: number } {
  const linesOut: string[] = [];
  let title = path.basename(file);
  try {
    const head = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 3);
    for (const line of head) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'session_meta' && obj.payload?.cwd) {
          title = `Codex @ ${path.basename(String(obj.payload.cwd))}`;
        }
      } catch {
        /* skip */
      }
    }
    const msgs = extractCodexTurnsFromFile(file);
    const recent = msgs.slice(-maxSnippets);
    for (const m of recent) {
      const tag = m.role === 'user' ? 'USER' : 'CODEX';
      linesOut.push(`[${tag}] ${m.text.slice(0, 450)}`);
    }
    return { title, lines: linesOut, count: msgs.length };
  } catch {
    return { title, lines: [], count: 0 };
  }
}

function gitDirtyFiles(repoPath: string, limit = 40): string[] {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoPath,
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Harvest IDE Cursor agent transcripts + Codex extension sessions for a repo.
 */
export function harvestIdeContextForRepo(repoPath: string, maxChars = 9000): {
  digest: string;
  sources: IdeSyncSource[];
  dirtyFiles: string[];
} {
  const abs = path.resolve(repoPath);
  const sources: IdeSyncSource[] = [];
  const sections: string[] = [];

  const dirtyFiles = gitDirtyFiles(abs);
  if (dirtyFiles.length) {
    sections.push(
      `### Local git (uncommitted)\n` + dirtyFiles.map((f) => `- ${f}`).join('\n')
    );
  }

  // Codex extension (primary for this user)
  for (const roll of listCodexRolloutsForRepo(abs, 3)) {
    const d = digestCodexRollout(roll.file);
    if (!d.lines.length) continue;
    sources.push({
      provider: 'codex-extension',
      title: d.title,
      path: roll.file,
      updatedAt: Math.round(roll.mtime),
      snippetCount: d.count
    });
    sections.push(
      `### Codex extension · ${d.title}\n` +
        `Updated: ${new Date(roll.mtime).toISOString()}\n` +
        d.lines.join('\n')
    );
  }

  // Cursor Agent transcripts (IDE Agent / Composer bridge)
  const cursorDigest = loadIdeTranscriptDigest(abs, Math.floor(maxChars * 0.35));
  if (cursorDigest) {
    sources.push({
      provider: 'cursor-agent',
      title: 'Cursor agent-transcripts',
      path: abs,
      updatedAt: Date.now(),
      snippetCount: (cursorDigest.match(/\[USER\]|\[AGENT\]/g) || []).length
    });
    sections.push(cursorDigest);
  }

  let digest = sections.join('\n\n').trim();
  if (!digest) {
    digest = '### IDE sync\nKhông tìm thấy Codex extension / Cursor agent transcript gần đây cho repo này.';
  }
  digest = digest.slice(0, maxChars);

  return { digest, sources, dirtyFiles };
}

/**
 * Write IDE digest into Project Memory (durable) so PAMC chat/missions see IDE work.
 */
export function syncIdeContextIntoMemory(
  project: Project,
  updateMemory: (projectId: string, memory: ProjectMemory) => void
): IdeSyncResult {
  const current = getProjectMemory(project) || emptyProjectMemory(project.repoPath);
  const harvested = harvestIdeContextForRepo(project.repoPath);
  const stamp = new Date().toISOString();
  const block =
    `\n\n---\n## IDE sync (${stamp})\n` +
    `Sources: ${harvested.sources.map((s) => s.provider).join(', ') || 'none'}\n` +
    harvested.digest;

  // Keep prior notes; replace previous IDE sync section if present
  const baseNotes = String(current.architectureNotes || '').replace(
    /\n*---\n## IDE sync \([\s\S]*$/m,
    ''
  );
  const next: ProjectMemory = {
    ...current,
    version: (current.version || 0) + 1,
    updatedAt: Date.now(),
    updatedBy: 'ide-sync',
    status: current.status === 'EMPTY' ? 'WARMED' : current.status,
    ideContextSyncedAt: Date.now(),
    architectureNotes: (baseNotes + block).slice(0, 24000),
    summary:
      `IDE sync ${stamp}: ${harvested.sources.length} source(s), ` +
      `${harvested.dirtyFiles.length} dirty file(s). ` +
      String(current.summary || '').slice(0, 400),
    gotchas: Array.from(
      new Set([
        ...(current.gotchas || []),
        ...(harvested.dirtyFiles.length
          ? [`Local uncommitted changes present (${harvested.dirtyFiles.length} paths) — not only origin/UAT.`]
          : [])
      ])
    ).slice(0, 80)
  };

  updateMemory(project.id, next);
  return {
    digest: harvested.digest,
    sources: harvested.sources,
    dirtyFiles: harvested.dirtyFiles,
    memory: next
  };
}

/** Prompt fragment for chat/mission when Memory already has IDE sync. */
export function formatIdeContextForPrompt(memory: ProjectMemory | null | undefined, maxChars = 4500): string {
  const notes = String(memory?.architectureNotes || '');
  const m = notes.match(/## IDE sync \([\s\S]+$/);
  if (!m) return '';
  return (`\n---\n` + m[0]).slice(0, maxChars);
}
