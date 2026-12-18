/**
 * Realtime IDE ↔ PAMC Project Chat bridge.
 * - IDE → PAMC: poll Codex extension rollouts + Cursor agent transcripts, mirror into project_chat
 * - PAMC → IDE Codex: use same session via `codex exec resume` (wired in adapter/server)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import type { ProjectRepository, ProjectChatRepository } from '../db/repositories.js';
import type { Project } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';
import { getProjectMemory } from './project-memory.js';
import { listCodexRolloutsForRepoExport, extractCodexTurnsFromFile } from './ide-context-sync.js';
import { loadIdeTranscriptDigest } from '../adapters/cursor-chat-bind.js';
import { syncDesktopComposerForProject } from './cursor-desktop-composer-sync.js';

type BridgeCursor = {
  codexFile?: string;
  primed: boolean;
  desktopPrimed: boolean;
  desktopComposerId?: string;
  seenKeys: Set<string>;
};

function bridgeEnabled(): boolean {
  const raw = String(process.env.PAMC_IDE_CHAT_BRIDGE || '1').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off');
}

function pollMs(): number {
  const n = Number(process.env.PAMC_IDE_CHAT_BRIDGE_MS || 3000);
  return Number.isFinite(n) && n >= 1000 ? n : 3000;
}

function fingerprint(parts: string[]): string {
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 24);
}

export class IdeChatBridge {
  private timer: NodeJS.Timeout | null = null;
  private cursors = new Map<string, BridgeCursor>();

  constructor(
    private projectRepo: ProjectRepository,
    private projectChatRepo: ProjectChatRepository
  ) {}

  start(): void {
    if (!bridgeEnabled() || this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        console.warn('[PAMC] ide-chat-bridge tick failed:', (err as Error)?.message || err);
      }
    }, pollMs());
    if (typeof this.timer.unref === 'function') this.timer.unref();
    console.log(`[PAMC] IDE↔PAMC chat bridge ON (poll ${pollMs()}ms)`);
    // Prime once
    try {
      this.tick();
    } catch {
      /* ignore */
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private getCursor(projectId: string): BridgeCursor {
    let c = this.cursors.get(projectId);
    if (!c) {
      c = { primed: false, desktopPrimed: false, seenKeys: new Set() };
      this.cursors.set(projectId, c);
    }
    // Bound memory
    if (c.seenKeys.size > 2000) {
      const keep = [...c.seenKeys].slice(-800);
      c.seenKeys = new Set(keep);
    }
    return c;
  }

  /** Seed seen keys from recent PAMC chat so we don't re-mirror history as spam */
  private seedFromExistingChat(projectId: string, cur: BridgeCursor): void {
    if (cur.seenKeys.size > 0) return;
    try {
      const msgs = this.projectChatRepo.listByProject(projectId, 80);
      for (const m of msgs) {
        const key = String((m.metadata as any)?.bridgeKey || '');
        if (key) cur.seenKeys.add(key);
        // Also fingerprint content to avoid dupes without bridgeKey
        cur.seenKeys.add(
          fingerprint([m.sender, m.agentId || '', String(m.content || '').slice(0, 200)])
        );
      }
    } catch {
      /* ignore */
    }
  }

  tick(): { mirrored: number } {
    if (!bridgeEnabled()) return { mirrored: 0 };
    let mirrored = 0;
    const projects = this.projectRepo.list();
    for (const project of projects) {
      mirrored += this.mirrorProject(project);
    }
    return { mirrored };
  }

  private mirrorProject(project: Project): number {
    const cur = this.getCursor(project.id);
    this.seedFromExistingChat(project.id, cur);
    let added = 0;

    // Prefer bound Codex session file; else newest rollout for repo
    const mem = getProjectMemory(project);
    const boundId = String(mem.codexSessionId || '').trim();
    const rollouts = listCodexRolloutsForRepoExport(project.repoPath, 2);
    let codexFile = rollouts[0]?.file;
    if (boundId) {
      const hit = rollouts.find((r) => r.file.includes(boundId));
      if (hit) codexFile = hit.file;
      else {
        // search by session id in path/name
        const all = listCodexRolloutsForRepoExport(project.repoPath, 20);
        const byId = all.find((r) => r.file.includes(boundId));
        if (byId) codexFile = byId.file;
      }
    }

    if (codexFile && fs.existsSync(codexFile)) {
      const turns = extractCodexTurnsFromFile(codexFile);
      // First sight: mark existing history seen (no flood). Only stream NEW turns after.
      if (!cur.primed) {
        for (const t of turns) {
          cur.seenKeys.add(t.id || fingerprint(['codex', t.role, t.text.slice(0, 240)]));
        }
        cur.primed = true;
        cur.codexFile = codexFile;
        // Bind session id quietly
        if (!boundId) {
          const sid = extractSessionIdFromRollout(codexFile);
          if (sid) {
            try {
              this.projectRepo.updateProjectMemory(project.id, {
                ...mem,
                codexSessionId: sid,
                updatedAt: Date.now()
              } as any);
            } catch {
              /* ignore */
            }
          }
        }
      } else {
        const fresh = turns.slice(-40);
        for (const t of fresh) {
          const bridgeKey = t.id || fingerprint(['codex', t.role, t.text.slice(0, 240)]);
          if (cur.seenKeys.has(bridgeKey)) continue;
          const contentFp = fingerprint([t.role === 'user' ? 'USER' : 'AGENT', 'agent-codex', t.text.slice(0, 200)]);
          if (cur.seenKeys.has(contentFp)) {
            cur.seenKeys.add(bridgeKey);
            continue;
          }
          cur.seenKeys.add(bridgeKey);
          cur.seenKeys.add(contentFp);

          // Avoid duplicating PAMC-originated Codex replies already in project chat
          if (t.role === 'assistant') {
            const recent = this.projectChatRepo.listByProject(project.id, 8);
            const head = t.text.slice(0, 100);
            const dup = recent.some(
              (m) =>
                m.sender === 'AGENT' &&
                m.agentId === 'agent-codex' &&
                Date.now() - m.createdAt < 180_000 &&
                !(m.metadata as any)?.mirroredFromIde &&
                (m.content.slice(0, 100) === head ||
                  (head.length > 40 && m.content.includes(head.slice(0, 40))))
            );
            if (dup) continue;
          }

          const agentMessage = this.projectChatRepo.addMessage({
            projectId: project.id,
            sender: t.role === 'user' ? 'USER' : 'AGENT',
            agentId: t.role === 'user' ? null : 'agent-codex',
            content: t.text.slice(0, 12000),
            metadata: {
              bridgeKey,
              mirroredFrom: 'codex-extension',
              mirroredFromIde: true,
              codexSessionId: boundId || path.basename(codexFile),
              ideRealtime: true
            }
          });
          eventBus.publish('project.chat' as any, {
            projectId: project.id,
            agentMessage,
            mirroredFromIde: true
          });
          added += 1;

          // Persist bound session id when missing
          if (!boundId && rollouts[0]) {
            try {
              const sid = extractSessionIdFromRollout(codexFile);
              if (sid) {
                const next = { ...mem, codexSessionId: sid, updatedAt: Date.now() };
                this.projectRepo.updateProjectMemory(project.id, next as any);
              }
            } catch {
              /* ignore */
            }
          }
        }
      }
      cur.codexFile = codexFile;
    }

    void loadIdeTranscriptDigest;

    const memDesktopId = String(mem.cursorDesktopComposerId || '').trim();
    if (memDesktopId) {
      if (cur.desktopComposerId !== memDesktopId) {
        cur.desktopComposerId = memDesktopId;
        cur.desktopPrimed = false;
      }
      const desk = syncDesktopComposerForProject({
        project,
        composerId: memDesktopId,
        projectChatRepo: this.projectChatRepo,
        projectRepo: this.projectRepo,
        seenKeys: cur.seenKeys,
        desktopPrimed: cur.desktopPrimed
      });
      cur.desktopPrimed = desk.desktopPrimed;
      added += desk.added;
    }

    return added;
  }
}

function extractSessionIdFromRollout(file: string): string | null {
  try {
    const head = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 5);
    for (const line of head) {
      const o = JSON.parse(line);
      const id = o?.payload?.session_id || o?.payload?.id;
      if (typeof id === 'string' && id.length > 8) return id;
    }
  } catch {
    /* ignore */
  }
  // filename rollout-...-UUID.jsonl
  const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m?.[1] || null;
}

export function resolveLatestCodexSessionId(repoPath: string): string | null {
  const rolls = listCodexRolloutsForRepoExport(repoPath, 1);
  if (!rolls[0]) return null;
  return extractSessionIdFromRollout(rolls[0].file);
}
