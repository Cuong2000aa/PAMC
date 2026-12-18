/**
 * Bridge Project Chat → open Missions (not COMPLETED/CANCELLED).
 * Injects recent chat turns + project-chat attachments into mission prompts,
 * and persists requirement deltas into the mission packet.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Mission, Project } from '../core/types.js';
import type { ProjectChatMessage } from '../db/repositories.js';
import { unwrapAgentVisibleText } from '../adapters/agent-output.js';
import { ensurePacketDir, resolveMissionPacketDir } from './mission-packet.js';

export const REQUIREMENTS_FILENAME = 'REQUIREMENTS.md';
export const PROJECT_CHAT_PACKET_REL = 'docs/missions/project-chat';

const TERMINAL = new Set(['COMPLETED', 'CANCELLED']);

export function isMissionOpenForChatBridge(status: string | null | undefined): boolean {
  return !TERMINAL.has(String(status || '').toUpperCase());
}

export function chatSpeaker(turn: { sender: string; agentId?: string | null }): string {
  if (turn.sender === 'USER') return 'USER';
  if (turn.sender === 'SYSTEM') return 'PAMC';
  const names: Record<string, string> = { 'agent-codex': 'Codex', 'agent-cursor': 'Grok Build',
    'agent-cursor-1': 'Grok Build 1', 'agent-cursor-2': 'Grok Build 2', 'agent-antigravity': 'Antigravity' };
  return names[turn.agentId || ''] ?? (turn.agentId || 'Agent');
}

export function chatWorkspace(project: Project, mission?: Mission, selected?: string): string {
  const bound = mission?.context?.targetRepoPath;
  const target = typeof bound === 'string' && bound.trim() ? path.resolve(bound) : undefined;
  const requested = selected?.trim() ? path.resolve(selected) : undefined;
  const workspace = requested ?? target ?? path.resolve(project.repoPath);
  const allowed = [project.repoPath, ...(project.subProjects ?? []).map(p => p.repoPath)].map(p => path.resolve(p));
  if ((target && workspace !== target) || (!target && !allowed.includes(workspace)) ||
      !fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    throw new Error('Workspace không thuộc project hoặc khác workspace đã gắn với mission.');
  }
  return workspace;
}

export function formatProjectChatBridgeBlock(params: {
  messages: ProjectChatMessage[];
  projectRepoPath: string;
  missionId?: string;
  maxTurns?: number;
  maxChars?: number;
}): string {
  const maxTurns = params.maxTurns ?? 16;
  const maxChars = params.maxChars ?? 14_000;
  const msgs = (params.messages || []).filter(m => (!m.metadata?.targetMissionId ||
    m.metadata.targetMissionId === params.missionId) && (!m.metadata?.workspace ||
    m.metadata.workspace === path.resolve(params.projectRepoPath))).slice(-maxTurns);
  const attachmentFiles = listProjectChatAttachmentFiles(params.projectRepoPath).slice(0, 20);

  if (msgs.length === 0 && attachmentFiles.length === 0) return '';

  const lines: string[] = [
    '',
    '---',
    '## PROJECT CHAT BRIDGE (ngữ cảnh chat chính — bắt buộc đọc)',
    'Đây là ngữ cảnh trao đổi. Dùng yêu cầu đã áp dụng trong REQUIREMENTS.md và tiêu chí của task để xác định phạm vi sửa.',
    `Folder đính kèm chat chính: \`${PROJECT_CHAT_PACKET_REL}/\` (đọc ảnh PNG/JPG nếu user nhắc "trong ảnh" / tracking sheet).`
  ];

  if (attachmentFiles.length > 0) {
    lines.push('Files gần đây trong project-chat:');
    for (const f of attachmentFiles) {
      lines.push(`- \`${PROJECT_CHAT_PACKET_REL}/${f}\``);
    }
  }

  if (msgs.length > 0) {
    lines.push('', '### Recent Project Chat turns');
    let budget = maxChars;
    const turnLines: string[] = [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      const speaker = chatSpeaker(m);
      let body = unwrapAgentVisibleText(m.content || '');
      // Drop huge pamc-action / pamc-memory JSON dumps — keep title hint only
      body = body.replace(/```pamc-action\s*[\s\S]*?```/gi, '[pamc-action omitted]');
      body = body.replace(/```pamc-memory\s*[\s\S]*?```/gi, '[pamc-memory omitted]');
      const maxTurn = i >= msgs.length - 4 ? 1800 : 700;
      if (body.length > maxTurn) body = `${body.slice(0, maxTurn)}…`;
      const files =
        Array.isArray(m.filesChanged) && m.filesChanged.length
          ? ` [files: ${m.filesChanged.slice(0, 6).join(', ')}]`
          : '';
      const line = `[${speaker}]${files}: ${body}`;
      if (budget - line.length < 0 && turnLines.length > 0) break;
      budget -= line.length;
      turnLines.unshift(line);
    }
    lines.push(...turnLines);
  }

  lines.push('---', '');
  return lines.join('\n');
}

export function appendMissionRequirementDelta(params: {
  mission: Pick<Mission, 'id' | 'title' | 'context'>;
  projectRepoPath: string;
  text: string;
  source: 'mission-chat' | 'project-chat';
  files?: string[];
  overrideRepoPath?: string;
}): { relativePath: string; absolutePath: string; relativeDir: string } {
  const { absoluteDir, relativeDir } = resolveMissionPacketDir(
    params.mission,
    params.projectRepoPath,
    params.overrideRepoPath
  );
  ensurePacketDir(absoluteDir);
  const absolutePath = path.join(absoluteDir, REQUIREMENTS_FILENAME);
  if (!fs.existsSync(absolutePath)) {
    fs.writeFileSync(
      absolutePath,
      `# ${params.mission.title} — Requirement updates\n\n` +
        `> Auto-synced from Project/Mission chat while mission is open (not COMPLETED).\n\n`,
      'utf8'
    );
  }
  const stamp = new Date().toISOString();
  const files =
    params.files && params.files.length
      ? `\n- Files: ${params.files.map((f) => `\`${f}\``).join(', ')}`
      : '';
  const entry = [
    `## [${stamp}] via ${params.source}`,
    params.text.trim(),
    files,
    '',
    '---',
    ''
  ].join('\n');
  fs.appendFileSync(absolutePath, entry, 'utf8');
  return {
    relativePath: `${relativeDir}/${REQUIREMENTS_FILENAME}`,
    absolutePath,
    relativeDir
  };
}

export function mergeRequirementIntoDescription(
  description: string,
  delta: string,
  maxDescChars = 12_000
): string {
  const base = String(description || '').trim();
  const add = String(delta || '').trim();
  if (!add) return base;
  if (base.includes(add)) return base;
  const block = `\n\n---\n[Chat update ${new Date().toISOString().slice(0, 19)}]\n${add}`;
  const next = (base + block).trim();
  if (next.length <= maxDescChars) return next;
  return next.slice(next.length - maxDescChars);
}

export function listProjectChatAttachmentFiles(projectRepoPath: string): string[] {
  const dir = path.join(path.resolve(projectRepoPath), ...PROJECT_CHAT_PACKET_REL.split('/'));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => !n.startsWith('.') && /\.(png|jpe?g|webp|gif|pdf|md|txt|json)$/i.test(n))
    .map((n) => {
      const st = fs.statSync(path.join(dir, n));
      return { n, t: st.mtimeMs };
    })
    .sort((a, b) => b.t - a.t)
    .map((x) => x.n);
}
