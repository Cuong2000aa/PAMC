/**
 * Mission Packet — per-mission workspace folder (`docs/missions/<slug>/`)
 * Stores imported BRDs, docs, screenshots, chat NOTES.md, and auto-appended DONE.md changelogs.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Mission, Task } from '../core/types.js';

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB per file

export interface IncomingAttachment {
  name: string;
  contentBase64: string;
  mimeType?: string;
}

export interface PacketFileEntry {
  name: string;
  relativePath: string;
  sizeBytes: number;
  updatedAt: number;
  kind: 'image' | 'markdown' | 'pdf' | 'other';
}

export function slugifyMissionTitle(title: string): string {
  const normalized = String(title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return normalized || 'mission';
}

export function sanitizeAttachmentFilename(filename: string): string {
  const base = path.basename(String(filename || '').trim());
  const cleaned = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `attachment-${Date.now()}.bin`;
  }
  return cleaned.slice(0, 120);
}

export function resolveMissionPacketDir(
  mission: Pick<Mission, 'id' | 'title' | 'context'>,
  projectRepoPath: string,
  overrideRepoPath?: string
): { baseRepoPath: string; relativeDir: string; absoluteDir: string } {
  const ctxTarget =
    typeof mission.context?.targetRepoPath === 'string' && mission.context.targetRepoPath.trim()
      ? mission.context.targetRepoPath.trim()
      : '';
  const baseRepoPath = path.resolve(overrideRepoPath?.trim() || ctxTarget || projectRepoPath);
  const existingRel =
    typeof mission.context?.packetDir === 'string' && mission.context.packetDir.trim()
      ? mission.context.packetDir.trim().replace(/^\/+|\/+$/g, '')
      : '';
  const relativeDir = existingRel || path.posix.join('docs', 'missions', slugifyMissionTitle(mission.title));
  const absoluteDir = path.resolve(baseRepoPath, relativeDir);
  if (!absoluteDir.startsWith(baseRepoPath + path.sep) && absoluteDir !== baseRepoPath) {
    throw new Error(`Invalid packetDir outside repository: ${relativeDir}`);
  }
  return { baseRepoPath, relativeDir, absoluteDir };
}

export function ensureLocalGitExclude(baseRepoPath: string, pattern = 'docs/missions/'): void {
  try {
    const gitDir = path.join(path.resolve(baseRepoPath), '.git');
    if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) return;
    const excludePath = path.join(gitDir, 'info', 'exclude');
    const infoDir = path.dirname(excludePath);
    if (!fs.existsSync(infoDir)) fs.mkdirSync(infoDir, { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(pattern) || lines.includes(pattern.replace(/\/$/, ''))) return;
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}# PAMC local mission packets (never commit)\n${pattern}\n`, 'utf8');
  } catch {
    // Non-fatal if repo has unusual git layout
  }
}

export function ensurePacketDir(absoluteDir: string): void {
  if (!fs.existsSync(absoluteDir)) {
    fs.mkdirSync(absoluteDir, { recursive: true });
  }
  // Walk up from .../docs/missions/<slug> to repo root to add local .git/info/exclude
  const docsMissionsIdx = absoluteDir.lastIndexOf(`${path.sep}docs${path.sep}missions`);
  if (docsMissionsIdx > 0) {
    ensureLocalGitExclude(absoluteDir.slice(0, docsMissionsIdx));
  }
}

function classifyFileKind(name: string): PacketFileEntry['kind'] {
  const ext = path.extname(name).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) return 'image';
  if (['.md', '.markdown', '.txt'].includes(ext)) return 'markdown';
  if (ext === '.pdf') return 'pdf';
  return 'other';
}

export function mimeTypeForFilename(name: string): string {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    default:
      return 'text/plain; charset=utf-8';
  }
}

export function saveMissionAttachments(params: {
  absoluteDir: string;
  files?: IncomingAttachment[];
  noteText?: string;
  figmaLinks?: string[];
}): { savedFiles: string[]; notesUpdated: boolean } {
  ensurePacketDir(params.absoluteDir);
  const savedFiles: string[] = [];

  for (const file of params.files || []) {
    if (!file || !file.contentBase64) continue;
    const safeName = sanitizeAttachmentFilename(file.name);
    const rawB64 = String(file.contentBase64).replace(/^data:[^;]+;base64,/, '').trim();
    const buf = Buffer.from(rawB64, 'base64');
    if (buf.length === 0) continue;
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`File "${safeName}" exceeds max attachment size (${MAX_ATTACHMENT_BYTES} bytes)`);
    }
    const dest = path.join(params.absoluteDir, safeName);
    fs.writeFileSync(dest, buf);
    savedFiles.push(safeName);
  }

  const note = (params.noteText || '').trim();
  const links = (params.figmaLinks || []).map((l) => l.trim()).filter(Boolean);
  let notesUpdated = false;
  if (note || links.length > 0 || savedFiles.length > 0) {
    const notesPath = path.join(params.absoluteDir, 'NOTES.md');
    if (!fs.existsSync(notesPath)) {
      fs.writeFileSync(notesPath, '# Mission Notes & Imported Context\n\n', 'utf8');
    }
    const stamp = new Date().toISOString();
    const lines: string[] = [`## ${stamp}`];
    if (savedFiles.length > 0) {
      lines.push(`- Imported files: ${savedFiles.map((f) => `\`${f}\``).join(', ')}`);
    }
    if (links.length > 0) {
      lines.push(`- Links:\n${links.map((l) => `  - ${l}`).join('\n')}`);
    }
    if (note) {
      lines.push('', note);
    }
    lines.push('', '---', '');
    fs.appendFileSync(notesPath, lines.join('\n'), 'utf8');
    notesUpdated = true;
  }

  return { savedFiles, notesUpdated };
}

export function listMissionPacketFiles(absoluteDir: string, relativeDir: string): PacketFileEntry[] {
  if (!fs.existsSync(absoluteDir)) return [];
  const entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
  const result: PacketFileEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const full = path.join(absoluteDir, entry.name);
    const st = fs.statSync(full);
    result.push({
      name: entry.name,
      relativePath: path.posix.join(relativeDir, entry.name),
      sizeBytes: st.size,
      updatedAt: Math.round(st.mtimeMs),
      kind: classifyFileKind(entry.name)
    });
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readMissionPacketFile(
  absoluteDir: string,
  filename: string
): { name: string; buffer: Buffer; mimeType: string } | null {
  const safeName = path.basename(String(filename || ''));
  if (!safeName || safeName.startsWith('.')) return null;
  const full = path.resolve(absoluteDir, safeName);
  if (!full.startsWith(path.resolve(absoluteDir) + path.sep)) return null;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return {
    name: safeName,
    buffer: fs.readFileSync(full),
    mimeType: mimeTypeForFilename(safeName)
  };
}

export function appendTaskDoneLog(params: {
  absoluteDir: string;
  missionTitle: string;
  task: Pick<Task, 'id' | 'title' | 'requiredRole'>;
  agentId: string;
  filesModified: string[];
  summary: string;
}): string {
  ensurePacketDir(params.absoluteDir);
  const donePath = path.join(params.absoluteDir, 'DONE.md');
  if (!fs.existsSync(donePath)) {
    fs.writeFileSync(
      donePath,
      `# ${params.missionTitle} — Nhật ký hoàn thành (DONE)\n\n`,
      'utf8'
    );
  }
  const stamp = new Date().toISOString();
  const filesBlock =
    params.filesModified.length > 0
      ? params.filesModified.map((f) => `  - \`${f}\``).join('\n')
      : '  - (none)';
  const entry = [
    `## [${stamp}] ${params.task.title}`,
    `- Task ID: \`${params.task.id}\``,
    `- Role: \`${params.task.requiredRole}\` | Agent: \`${params.agentId}\``,
    `- Summary: ${params.summary}`,
    `- Files modified:`,
    filesBlock,
    '',
    '---',
    ''
  ].join('\n');
  fs.appendFileSync(donePath, entry, 'utf8');
  return donePath;
}

export function formatPacketPromptBlock(
  mission: Pick<Mission, 'id' | 'title' | 'context'> | null | undefined,
  projectRepoPath: string
): string {
  if (!mission) return '';
  const { relativeDir, absoluteDir } = resolveMissionPacketDir(mission, projectRepoPath);
  const files = listMissionPacketFiles(absoluteDir, relativeDir);
  if (files.length === 0 && !mission.context?.packetDir) return '';

  const lines = [
    '',
    '---',
    '## Mission Packet (Nguồn sự thật — đọc từ đây)',
    `Folder: \`${relativeDir}/\` (abs: \`${absoluteDir}\`)`
  ];
  if (files.length > 0) {
    lines.push('Files:');
    for (const f of files.slice(0, 30)) {
      lines.push(`- \`${f.relativePath}\` (${f.sizeBytes} bytes, ${f.kind})`);
    }
  } else {
    lines.push('- (Chưa có file đính kèm)');
  }
  lines.push(
    'Ưu tiên đọc `PLAN.md` (nếu có), rồi BRD/docs/ảnh/NOTES.md trong folder này; không suy đoán ngoài tài liệu.',
    '---',
    ''
  );
  return lines.join('\n');
}

/** Canonical plan artifact for cross-agent / Cursor Duo context share. */
export const PLAN_HANDOFF_FILENAME = 'PLAN.md';
export const MAX_PLAN_HANDOFF_INJECT_CHARS = 48_000;

export function writePlanHandoffPack(params: {
  absoluteDir: string;
  missionTitle: string;
  task: Pick<Task, 'id' | 'title' | 'requiredRole'>;
  agentId: string;
  planText: string;
  filesAllowlist?: string[];
}): { absolutePath: string; relativeName: string; bytes: number } {
  ensurePacketDir(params.absoluteDir);
  const planBody = String(params.planText || '').trim();
  if (!planBody) {
    throw new Error('writePlanHandoffPack: empty planText');
  }
  const allow = (params.filesAllowlist || []).filter(Boolean).slice(0, 40);
  const body = [
    `# Plan Handoff — ${params.missionTitle}`,
    '',
    '> Generated by PAMC for shared context across agents/accounts (Cursor Duo Plan→Code).',
    `> Source task: \`${params.task.title}\` (\`${params.task.id}\`) · agent \`${params.agentId}\` · role \`${params.task.requiredRole}\``,
    `> Written: ${new Date().toISOString()}`,
    '',
    '## Instructions for Code / QA agents',
    '- Treat this document as the **canonical plan**. Do not re-plan from scratch.',
    '- Implement the decisions below; escalate only if repo reality contradicts the plan.',
    '- Prefer files listed in allowlist when present.',
    '',
    ...(allow.length
      ? ['## Files allowlist', ...allow.map((f) => `- \`${f}\``), '']
      : []),
    '## Plan',
    '',
    planBody,
    ''
  ].join('\n');
  const absolutePath = path.join(params.absoluteDir, PLAN_HANDOFF_FILENAME);
  fs.writeFileSync(absolutePath, body, 'utf8');
  return {
    absolutePath,
    relativeName: PLAN_HANDOFF_FILENAME,
    bytes: Buffer.byteLength(body, 'utf8')
  };
}

/**
 * Inject full PLAN.md into downstream agent prompts (Code/QA).
 * Skip for the Plan/Architect phase itself.
 */
export function formatPlanHandoffPromptBlock(
  mission: Pick<Mission, 'id' | 'title' | 'context'> | null | undefined,
  projectRepoPath: string,
  options?: { maxChars?: number; skip?: boolean }
): string {
  if (!mission || options?.skip) return '';
  const { relativeDir, absoluteDir } = resolveMissionPacketDir(mission, projectRepoPath);
  const full = path.join(absoluteDir, PLAN_HANDOFF_FILENAME);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return '';
  let text = fs.readFileSync(full, 'utf8');
  if (!text.trim()) return '';
  const max = options?.maxChars ?? MAX_PLAN_HANDOFF_INJECT_CHARS;
  if (text.length > max) {
    text =
      text.slice(0, max) +
      `\n\n…[PLAN.md truncated for prompt budget; full file at \`${relativeDir}/${PLAN_HANDOFF_FILENAME}\`]`;
  }
  return [
    '',
    '---',
    '## CANONICAL PLAN HANDOFF (shared context — Cursor Duo / cross-agent)',
    `Source: \`${relativeDir}/${PLAN_HANDOFF_FILENAME}\` — follow this plan; do not invent a competing architecture.`,
    text,
    '---',
    ''
  ].join('\n');
}
