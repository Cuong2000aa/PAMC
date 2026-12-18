/**
 * Read-only sync: Cursor Desktop Composer (state.vscdb) → PAMC Project Chat.
 * Separate from Cursor CLI `cursorChatId` (--resume).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';
import type { ProjectChatRepository, ProjectRepository } from '../db/repositories.js';
import { eventBus } from '../core/event-bus.js';
import { getProjectMemory } from './project-memory.js';
import type { ProjectMemory } from './project-memory.js';

export interface DesktopTurn {
  bubbleId: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
}

const SEEN_BRIDGE_KEY_CAP = 500;

export function getDefaultCursorGlobalDbPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'linux') {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    return path.join(xdgConfig, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  return path.join(os.homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

export function desktopComposerSyncEnabled(): boolean {
  const raw = String(process.env.PAMC_CURSOR_DESKTOP_SYNC || '1').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off');
}

export function desktopComposerBridgeKey(composerId: string, bubbleId: string): string {
  return `bubble:${composerId}:${bubbleId}`;
}

function normalizeRepoPath(p: string): string {
  return path.resolve(String(p || '')).replace(/\\/g, '/').toLowerCase();
}

export function normalizeTrackedGitRepos(raw: unknown): string[] {
  if (!raw) return [];
  if (typeof raw === 'string') return [raw];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item);
      continue;
    }
    if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const candidate =
        (typeof o.path === 'string' && o.path) ||
        (typeof o.root === 'string' && o.root) ||
        (typeof o.url === 'string' && o.url) ||
        (typeof o.fsPath === 'string' && o.fsPath) ||
        '';
      if (candidate) out.push(candidate);
    }
  }
  return out;
}

/** When trackedGitRepos is absent, explicit project bind is trusted. */
export function composerMatchesProject(composer: Record<string, unknown>, repoPath: string): boolean {
  const repos = normalizeTrackedGitRepos(composer.trackedGitRepos);
  if (repos.length === 0) return true;
  const want = normalizeRepoPath(repoPath);
  return repos.some((r) => {
    const n = normalizeRepoPath(r);
    return n === want || want.startsWith(`${n}/`) || n.startsWith(`${want}/`);
  });
}

export function openCursorGlobalDb(dbPath?: string): DatabaseSync | null {
  const p = dbPath || getDefaultCursorGlobalDbPath();
  if (!fs.existsSync(p)) return null;
  try {
    return new DatabaseSync(p, { readOnly: true });
  } catch {
    return null;
  }
}

export function loadComposerJson(db: DatabaseSync, composerId: string): Record<string, unknown> | null {
  try {
    const row = db
      .prepare('SELECT value FROM cursorDiskKV WHERE key = ?;')
      .get(`composerData:${composerId}`) as { value?: string } | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(String(row.value));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function extractBubbleText(bubble: Record<string, unknown>): string {
  if (typeof bubble.text === 'string' && bubble.text.trim()) return bubble.text;
  if (typeof bubble.rawText === 'string' && bubble.rawText.trim()) return bubble.rawText;
  const rich = bubble.richText;
  if (typeof rich === 'string' && rich.trim()) return rich;
  const images = bubble.images ?? bubble.imageAttachments ?? bubble.attachedImages;
  if (Array.isArray(images) && images.length > 0) return '[image]';
  const parts = bubble.content ?? bubble.parts;
  if (Array.isArray(parts)) {
    const texts: string[] = [];
    let hasImage = false;
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.type === 'image' || p.image || p.imageUrl) {
        hasImage = true;
        continue;
      }
      if (typeof p.text === 'string') texts.push(p.text);
    }
    if (texts.length) return texts.join('\n');
    if (hasImage) return '[image]';
  }
  return '';
}

export function bubbleRole(header: Record<string, unknown>, bubble: Record<string, unknown>): 'user' | 'assistant' | null {
  const t = header?.type ?? bubble?.type;
  if (t === 1 || t === 'user') return 'user';
  if (t === 2 || t === 'assistant' || t === 'ai') return 'assistant';
  if (typeof bubble.text === 'string' && bubble.text.trim()) {
    // Unknown numeric types: skip tool-like types explicitly handled in isInternalBubble
    if (typeof t === 'number' && t !== 1 && t !== 2) return null;
    return 'assistant';
  }
  return null;
}

export function isInternalBubble(header: Record<string, unknown>, bubble: Record<string, unknown>): boolean {
  const t = header?.type ?? bubble?.type;
  if (t === 3 || t === 4 || t === 5) return true;
  if (bubble.toolCalls || bubble.toolCall || bubble.capabilityType || bubble.thinking) return true;
  if (bubble.kind === 'tool' || bubble.isThought === true) return true;
  const text = extractBubbleText(bubble);
  if (!text.trim()) return true;
  return false;
}

export function exportComposerTurns(db: DatabaseSync, composerId: string): DesktopTurn[] {
  const composer = loadComposerJson(db, composerId);
  if (!composer) return [];
  const headers = (composer.fullConversationHeadersOnly ?? composer.conversation ?? []) as Array<
    Record<string, unknown>
  >;
  if (!Array.isArray(headers)) return [];

  const turns: DesktopTurn[] = [];
  for (const h of headers) {
    const bubbleId = String(h?.bubbleId || '').trim();
    if (!bubbleId) continue;
    let bubbleRaw: Record<string, unknown> | null = null;
    try {
      const bRow = db
        .prepare('SELECT value FROM cursorDiskKV WHERE key = ?;')
        .get(`bubbleId:${composerId}:${bubbleId}`) as { value?: string } | undefined;
      if (!bRow?.value) continue;
      const parsed = JSON.parse(String(bRow.value));
      if (parsed && typeof parsed === 'object') bubbleRaw = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!bubbleRaw || isInternalBubble(h, bubbleRaw)) continue;
    const role = bubbleRole(h, bubbleRaw);
    if (!role) continue;
    const text = extractBubbleText(bubbleRaw);
    if (!text.trim()) continue;
    const timestamp = Number(h.createdAt ?? bubbleRaw.createdAt ?? bubbleRaw.timestamp ?? 0) || Date.now();
    turns.push({ bubbleId, role, text, timestamp });
  }
  return turns;
}

function mergeSeenBridgeKeys(mem: ProjectMemory, keys: Iterable<string>): string[] {
  const existing = new Set(mem.cursorDesktopSync?.seenBridgeKeys || []);
  for (const k of keys) existing.add(k);
  const all = [...existing];
  return all.length > SEEN_BRIDGE_KEY_CAP ? all.slice(-SEEN_BRIDGE_KEY_CAP) : all;
}

export function syncDesktopComposerForProject(opts: {
  project: Project;
  composerId: string;
  projectChatRepo: ProjectChatRepository;
  projectRepo: ProjectRepository;
  seenKeys: Set<string>;
  desktopPrimed: boolean;
  cursorDbPath?: string;
}): { added: number; desktopPrimed: boolean } {
  if (!desktopComposerSyncEnabled()) {
    return { added: 0, desktopPrimed: opts.desktopPrimed };
  }

  const composerId = String(opts.composerId || '').trim();
  if (!composerId) return { added: 0, desktopPrimed: opts.desktopPrimed };

  const db = openCursorGlobalDb(opts.cursorDbPath);
  if (!db) return { added: 0, desktopPrimed: opts.desktopPrimed };

  let added = 0;
  let desktopPrimed = opts.desktopPrimed;
  try {
    const composer = loadComposerJson(db, composerId);
    if (!composer) return { added: 0, desktopPrimed };
    if (!composerMatchesProject(composer, opts.project.repoPath)) {
      return { added: 0, desktopPrimed };
    }

    const mem = getProjectMemory(opts.project);
    for (const k of mem.cursorDesktopSync?.seenBridgeKeys || []) {
      opts.seenKeys.add(k);
    }

    const turns = exportComposerTurns(db, composerId);
    if (!desktopPrimed) {
      for (const t of turns) {
        opts.seenKeys.add(desktopComposerBridgeKey(composerId, t.bubbleId));
      }
      desktopPrimed = true;
      const nextMem: ProjectMemory = {
        ...mem,
        updatedAt: Date.now(),
        cursorDesktopSync: {
          ...mem.cursorDesktopSync,
          seenBridgeKeys: mergeSeenBridgeKeys(mem, opts.seenKeys)
        }
      };
      try {
        opts.projectRepo.updateProjectMemory(opts.project.id, nextMem);
      } catch {
        /* ignore */
      }
      return { added: 0, desktopPrimed: true };
    }

    const fresh = turns.slice(-80);
    let lastBubbleId = mem.cursorDesktopSync?.lastBubbleId;
    const newKeys: string[] = [];

    for (const t of fresh) {
      const bridgeKey = desktopComposerBridgeKey(composerId, t.bubbleId);
      if (opts.seenKeys.has(bridgeKey)) continue;
      opts.seenKeys.add(bridgeKey);
      newKeys.push(bridgeKey);
      lastBubbleId = t.bubbleId;

      const agentMessage = opts.projectChatRepo.addMessage({
        projectId: opts.project.id,
        sender: t.role === 'user' ? 'USER' : 'AGENT',
        agentId: t.role === 'user' ? null : 'agent-cursor',
        content: t.text.slice(0, 12000),
        createdAt: t.timestamp,
        metadata: {
          bridgeKey,
          mirroredFrom: 'cursor-desktop-composer',
          mirroredFromIde: true,
          ideRealtime: true,
          composerId,
          bubbleId: t.bubbleId,
          ideTimestamp: t.timestamp
        }
      });
      eventBus.publish('project.chat' as any, {
        projectId: opts.project.id,
        agentMessage,
        mirroredFromIde: true
      });
      added += 1;
    }

    if (newKeys.length > 0) {
      const nextMem: ProjectMemory = {
        ...mem,
        updatedAt: Date.now(),
        cursorDesktopSync: {
          lastBubbleId,
          seenBridgeKeys: mergeSeenBridgeKeys(mem, newKeys)
        }
      };
      try {
        opts.projectRepo.updateProjectMemory(opts.project.id, nextMem);
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  return { added, desktopPrimed };
}

/** PAMC → same Cursor desktop composer thread is not supported (read-only storage). */
export const reverseDesktopComposerSupported = false as const;