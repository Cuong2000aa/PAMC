/**
 * Bind PAMC missions to durable Cursor CLI chat sessions (--resume).
 * Optional fallback: inject a short digest from IDE agent-transcripts when CLI chat ≠ UI Agents.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';

const CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCursorChatId(raw: unknown): raw is string {
  return typeof raw === 'string' && CHAT_ID_RE.test(raw.trim());
}

/** Create an empty Cursor CLI chat; returns chat id or null. */
export function createCursorChatId(binary: string): string | null {
  try {
    const out = execFileSync(binary, ['agent', 'create-chat'], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024
    });
    const line = String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => CHAT_ID_RE.test(l));
    return line || null;
  } catch {
    return null;
  }
}

/**
 * Map a workspace path to Cursor's on-disk project slug under ~/.cursor/projects.
 * e.g. /Users/it/Documents/Mobile_ACFC → Users-it-Documents-Mobile-ACFC
 */
export function cursorProjectsSlug(workspacePath: string): string {
  const abs = path.resolve(workspacePath);
  return abs
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/:/g, '')
    .replace(/\//g, '-');
}

function transcriptDirsForWorkspace(workspacePath: string): string[] {
  const root = path.join(os.homedir(), '.cursor', 'projects');
  const slug = cursorProjectsSlug(workspacePath);
  const candidates = [
    path.join(root, slug, 'agent-transcripts'),
    path.join(root, `${slug}-Mobile-ACFC-code-workspace`, 'agent-transcripts'),
    path.join(root, 'Users-it-Documents-Mobile-ACFC', 'agent-transcripts'),
    path.join(root, 'Users-it-Documents-Mobile-ACFC-Mobile-ACFC-code-workspace', 'agent-transcripts')
  ];
  // Also try any dir whose name starts with slug
  try {
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        if (name.includes('Mobile-ACFC') || name === slug || name.startsWith(slug)) {
          candidates.push(path.join(root, name, 'agent-transcripts'));
        }
      }
    }
  } catch {
    /* ignore */
  }
  return [...new Set(candidates)].filter((d) => fs.existsSync(d));
}

function newestJsonl(dir: string): string | null {
  try {
    const files: Array<{ p: string; m: number; size: number }> = [];
    const walk = (d: string) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) {
          // Prefer parent transcripts over subagents noise
          if (ent.name === 'subagents' || ent.name === 'compaction') continue;
          walk(full);
        } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          const st = fs.statSync(full);
          if (st.size < 500) continue;
          files.push({ p: full, m: st.mtimeMs, size: st.size });
        }
      }
    };
    walk(dir);
    // Prefer recently updated + substantial content
    files.sort((a, b) => b.m - a.m || b.size - a.size);
    return files[0]?.p || null;
  } catch {
    return null;
  }
}

function extractTranscriptText(obj: Record<string, unknown>): string {
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.message === 'string') return obj.message;
  const msg = obj.message;
  if (msg && typeof msg === 'object') {
    const content = (msg as any).content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((c) => {
          if (typeof c === 'string') return c;
          if (c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string') return c.text;
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
  }
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object' && typeof (c as any).text === 'string') return (c as any).text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Build a short digest from the newest IDE agent transcript for this workspace.
 * Used when CLI chat has no prior history / IDE Agents store differs.
 */
export function loadIdeTranscriptDigest(workspacePath: string, maxChars = 3500): string {
  for (const dir of transcriptDirsForWorkspace(workspacePath)) {
    const file = newestJsonl(dir);
    if (!file) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean).slice(-80);
      const snippets: string[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const role = String(obj.role || obj.type || obj.speaker || '').toLowerCase();
          if (role.includes('tool') || role === 'turn_ended') continue;
          let text = extractTranscriptText(obj);
          text = text.replace(/\s+/g, ' ').trim();
          if (!text || text.length < 20) continue;
          const tag = role.includes('user') || role.includes('human') ? 'USER' : 'AGENT';
          snippets.push(`[${tag}] ${text.slice(0, 400)}`);
        } catch {
          /* skip bad line */
        }
      }
      if (!snippets.length) continue;
      const body = snippets.slice(-12).join('\n');
      return (
        `### IDE chat digest (fallback — may differ from CLI --resume)\n` +
        `Source: ${path.basename(path.dirname(file))}\n${body}`
      ).slice(0, maxChars);
    } catch {
      continue;
    }
  }
  return '';
}
