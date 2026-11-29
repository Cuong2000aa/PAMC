/**
 * PAMC IDE Session Watcher (Reverse Reader)
 * Reads local conversation sessions from Google Antigravity (~/.gemini/antigravity/brain)
 * and Cursor IDE (~/Library/Application Support/Cursor/User/globalStorage/state.vscdb)
 * so tasks initiated directly inside IDEs can be synced back into PAMC Mission Control.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';

export interface DiscoveredIdeSession {
  sessionId: string;
  provider: 'antigravity' | 'cursor';
  title: string;
  firstPrompt: string;
  messageCount: number;
  updatedAt: number;
  matchedProjectId: string | null;
  matchedProjectName: string | null;
  alreadyImported?: boolean;
}

function getDefaultCursorGlobalDbPath(): string {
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

export class IdeSessionWatcher {
  private antigravityBrainDir: string;
  private cursorGlobalDbPath: string;
  private cursorProjectsDir: string;

  constructor(options?: {
    antigravityBrainDir?: string;
    cursorGlobalDbPath?: string;
    cursorProjectsDir?: string;
  }) {
    this.antigravityBrainDir =
      options?.antigravityBrainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    this.cursorGlobalDbPath =
      options?.cursorGlobalDbPath || getDefaultCursorGlobalDbPath();
    this.cursorProjectsDir =
      options?.cursorProjectsDir || path.join(os.homedir(), '.cursor', 'projects');
  }

  private findCursorAgentTranscript(composerId: string): { firstPrompt?: string; messageCount: number } | null {
    if (!fs.existsSync(this.cursorProjectsDir)) return null;
    try {
      for (const projDir of fs.readdirSync(this.cursorProjectsDir)) {
        const jsonlPath = path.join(this.cursorProjectsDir, projDir, 'agent-transcripts', composerId, `${composerId}.jsonl`);
        if (fs.existsSync(jsonlPath)) {
          const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter(Boolean);
          let firstPrompt: string | undefined;
          for (const line of lines) {
            try {
              const obj = JSON.parse(line);
              if (obj.role === 'user' && obj.message?.content) {
                const raw = Array.isArray(obj.message.content)
                  ? obj.message.content.map((c: any) => c.text || '').join('\n')
                  : String(obj.message.content);
                firstPrompt = raw.trim();
                break;
              }
            } catch {}
          }
          return { firstPrompt, messageCount: lines.length };
        }
      }
    } catch {}
    return null;
  }

  private matchProject(text: string, projects: Project[]): Project | null {
    const lower = text.toLowerCase();
    for (const p of projects) {
      if (lower.includes(p.repoPath.toLowerCase()) || lower.includes(p.name.toLowerCase())) {
        return p;
      }
      for (const sp of p.subProjects || []) {
        if (lower.includes(sp.repoPath.toLowerCase()) || lower.includes(sp.name.toLowerCase())) {
          return p;
        }
      }
    }
    return projects[0] || null;
  }

  /**
   * Scan recent Antigravity IDE sessions from transcript.jsonl files
   */
  scanAntigravitySessions(projects: Project[] = [], limit: number = 15): DiscoveredIdeSession[] {
    if (!fs.existsSync(this.antigravityBrainDir)) return [];

    const candidates: Array<{ sessionId: string; transcriptPath: string; mtimeMs: number }> = [];
    try {
      for (const entry of fs.readdirSync(this.antigravityBrainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'tempmediaStorage') continue;
        const transcriptPath = path.join(
          this.antigravityBrainDir,
          entry.name,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        );
        if (fs.existsSync(transcriptPath)) {
          const stat = fs.statSync(transcriptPath);
          candidates.push({ sessionId: entry.name, transcriptPath, mtimeMs: stat.mtimeMs });
        }
      }
    } catch {
      return [];
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const results: DiscoveredIdeSession[] = [];

    for (const item of candidates.slice(0, limit)) {
      try {
        const raw = fs.readFileSync(item.transcriptPath, 'utf8');
        const lines = raw.split('\n').filter(Boolean);
        let firstPrompt = '';
        for (const line of lines) {
          try {
            const obj = JSON.parse(line);
            if (obj.type === 'USER_INPUT' && obj.content) {
              firstPrompt = String(obj.content).trim();
              break;
            }
          } catch {}
        }
        if (!firstPrompt) continue;
        const cleanTitle = firstPrompt.replace(/\s+/g, ' ').slice(0, 80);
        const matched = this.matchProject(firstPrompt, projects);
        results.push({
          sessionId: item.sessionId,
          provider: 'antigravity',
          title: cleanTitle,
          firstPrompt: firstPrompt.slice(0, 1200),
          messageCount: lines.length,
          updatedAt: Math.round(item.mtimeMs),
          matchedProjectId: matched?.id || null,
          matchedProjectName: matched?.name || null
        });
      } catch {}
    }

    return results;
  }

  /**
   * Scan recent Cursor IDE composer/chat sessions from globalStorage/state.vscdb (read-only)
   */
  scanCursorSessions(projects: Project[] = [], limit: number = 15): DiscoveredIdeSession[] {
    if (!fs.existsSync(this.cursorGlobalDbPath)) return [];

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.cursorGlobalDbPath, { readOnly: true });
      const rows = db
        .prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%';")
        .all() as Array<{ key: string; value: string }>;

      const parsed: Array<{
        composerId: string;
        name: string;
        updatedAt: number;
        msgCount: number;
        firstBubbleId?: string;
      }> = [];

      for (const r of rows) {
        try {
          const d = JSON.parse(String(r.value));
          const headers = d.fullConversationHeadersOnly || d.conversation || [];
          if (!d.name) continue;
          const composerId = String(r.key).replace('composerData:', '');
          parsed.push({
            composerId,
            name: String(d.name),
            updatedAt: Number(d.lastUpdatedAt || d.createdAt || 0),
            msgCount: Array.isArray(headers) ? headers.length : 0,
            firstBubbleId: Array.isArray(headers) ? headers[0]?.bubbleId : undefined
          });
        } catch {}
      }

      parsed.sort((a, b) => b.updatedAt - a.updatedAt);

      const results: DiscoveredIdeSession[] = [];
      for (const item of parsed.slice(0, limit)) {
        let firstPrompt = item.name;
        let msgCount = item.msgCount;

        if (item.firstBubbleId) {
          try {
            const bRow = db
              .prepare('SELECT value FROM cursorDiskKV WHERE key = ?;')
              .get(`bubbleId:${item.composerId}:${item.firstBubbleId}`) as { value?: string } | undefined;
            if (bRow?.value) {
              const b = JSON.parse(String(bRow.value));
              if (b.text) firstPrompt = String(b.text).trim();
            }
          } catch {}
        } else {
          const transcript = this.findCursorAgentTranscript(item.composerId);
          if (transcript) {
            if (transcript.firstPrompt) firstPrompt = transcript.firstPrompt;
            if (transcript.messageCount > 0) msgCount = transcript.messageCount;
          }
        }

        const matched = this.matchProject(`${item.name}\n${firstPrompt}`, projects);
        results.push({
          sessionId: item.composerId,
          provider: 'cursor',
          title: item.name.slice(0, 80),
          firstPrompt: firstPrompt.slice(0, 1200),
          messageCount: msgCount,
          updatedAt: item.updatedAt,
          matchedProjectId: matched?.id || null,
          matchedProjectName: matched?.name || null
        });
      }

      return results;
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
}

export const ideSessionWatcher = new IdeSessionWatcher();
