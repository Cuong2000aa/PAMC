/**
 * Antigravity Project folder grouping & single-thread reuse for PAMC.
 *
 * agentapi new-conversation has no --project flag; UI folders (OMS/MacFlow/PAMC)
 * come from Antigravity LS metadata (raw_summary + project_id + workspace_uris).
 * Therefore:
 *  1. If a real Project-folder conversation already exists in conversation_summaries.db
 *     (or was bound by the user), PAMC resolves and reuses THAT single conversation
 *     via `agentapi send-message` so Anti stays in the Project folder and keeps
 *     thinking in one continuous thread.
 *  2. Otherwise PAMC creates at most ONE conversation per canonical workspacePath,
 *     persists it in data/antigravity-project-map.json immediately, and reuses it
 *     across all tasks, missions, and chat messages for that workspace.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function defaultMapFile(): string {
  return process.env.PAMC_ANTI_PROJECT_MAP_PATH || path.join(process.cwd(), 'data', 'antigravity-project-map.json');
}

export function toWorkspaceUri(workspacePath: string): string {
  const abs = path.resolve(workspacePath);
  return `file://${abs}`;
}

export function projectFolderName(workspacePath: string): string {
  return path.basename(path.resolve(workspacePath)) || 'PAMC';
}

export function getConversationSummariesDbPath(): string {
  return (
    process.env.PAMC_ANTI_SUMMARIES_DB_PATH ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db')
  );
}

export interface ProjectMapEntry {
  projectId: string;
  folderName: string;
  conversationId?: string;
  conversationTitle?: string;
  inProjectFolder?: boolean;
  updatedAt: number;
}

type ProjectMap = Record<string, ProjectMapEntry>;

function loadMap(mapFile = defaultMapFile()): ProjectMap {
  try {
    if (!fs.existsSync(mapFile)) return {};
    return JSON.parse(fs.readFileSync(mapFile, 'utf8')) as ProjectMap;
  } catch {
    return {};
  }
}

function saveMap(map: ProjectMap, mapFile = defaultMapFile()): void {
  const dir = path.dirname(mapFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(mapFile, JSON.stringify(map, null, 2), 'utf8');
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function hasRealProjectMetadataInRaw(
  rawSummary: unknown,
  workspaceUri: string,
  projectId: string
): boolean {
  if (!rawSummary || !projectId || projectId === 'outside-of-project') return false;
  try {
    const buf =
      rawSummary instanceof Uint8Array
        ? Buffer.from(rawSummary)
        : Buffer.isBuffer(rawSummary)
          ? rawSummary
          : Buffer.from(String(rawSummary));
    const text = buf.toString('utf8');
    return text.includes(workspaceUri) && text.includes(projectId);
  } catch {
    return false;
  }
}

interface SummaryRow {
  conversation_id: string;
  title: string;
  project_id: string;
  workspace_uris: string;
  status: string;
  killed?: number | boolean;
  last_modified_time?: string | number;
  raw_summary?: Uint8Array | Buffer | null;
}

function querySummariesForWorkspace(workspaceUri: string, dbPath = getConversationSummariesDbPath()): SummaryRow[] {
  if (!fs.existsSync(dbPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, project_id, workspace_uris, status, killed, last_modified_time, raw_summary
         FROM conversation_summaries
         WHERE workspace_uris LIKE ?
         ORDER BY last_modified_time DESC
         LIMIT 50`
      )
      .all(`%${workspaceUri}%`) as unknown as SummaryRow[];
    return rows.filter((r) => parseWorkspaceUris(r.workspace_uris).includes(workspaceUri));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Resolve a stable Antigravity project_id for a workspace path.
 * Prefers a real project_id from Anti's DB (especially rows whose raw_summary has project metadata).
 */
export function resolveAntigravityProjectId(
  workspacePath: string,
  opts?: { dbPath?: string; mapFile?: string }
): {
  projectId: string;
  workspaceUri: string;
  folderName: string;
  source: 'summaries' | 'map' | 'new';
} {
  const workspaceUri = toWorkspaceUri(workspacePath);
  const folderName = projectFolderName(workspacePath);
  const key = path.resolve(workspacePath);
  const mapFile = opts?.mapFile || defaultMapFile();

  const fromDb = findProjectIdByWorkspaceUri(workspaceUri, opts?.dbPath);
  if (fromDb) {
    const map = loadMap(mapFile);
    map[key] = { ...map[key], projectId: fromDb, folderName, updatedAt: Date.now() };
    saveMap(map, mapFile);
    return { projectId: fromDb, workspaceUri, folderName, source: 'summaries' };
  }

  const map = loadMap(mapFile);
  if (map[key]?.projectId) {
    return { projectId: map[key].projectId, workspaceUri, folderName, source: 'map' };
  }

  const projectId = randomUUID();
  map[key] = { projectId, folderName, updatedAt: Date.now() };
  saveMap(map, mapFile);
  return { projectId, workspaceUri, folderName, source: 'new' };
}

function findProjectIdByWorkspaceUri(workspaceUri: string, dbPath = getConversationSummariesDbPath()): string | null {
  const rows = querySummariesForWorkspace(workspaceUri, dbPath).filter((r) => {
    const pid = String(r.project_id || '').trim();
    return Boolean(pid && pid !== 'outside-of-project');
  });
  if (!rows.length) return null;
  const realRow = rows.find((r) => hasRealProjectMetadataInRaw(r.raw_summary, workspaceUri, String(r.project_id || '').trim()));
  const chosen = realRow || rows[0];
  return String(chosen.project_id || '').trim() || null;
}

/**
 * Check whether an existing conversation is alive and genuinely inside an Antigravity UI Project folder.
 */
export function inspectConversationProjectStatus(
  conversationId: string,
  workspacePath: string,
  dbPath = getConversationSummariesDbPath()
): { exists: boolean; killed: boolean; inProjectFolder: boolean; projectId: string | null; title: string | null } {
  if (!conversationId || !fs.existsSync(dbPath)) {
    return { exists: false, killed: false, inProjectFolder: false, projectId: null, title: null };
  }
  const workspaceUri = toWorkspaceUri(workspacePath);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT conversation_id, title, project_id, workspace_uris, killed, raw_summary
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`
      )
      .get(conversationId) as unknown as SummaryRow | undefined;
    if (!row) {
      return { exists: false, killed: false, inProjectFolder: false, projectId: null, title: null };
    }
    const pid = String(row.project_id || '').trim() || null;
    const uris = parseWorkspaceUris(row.workspace_uris);
    const inFolder =
      Boolean(pid && pid !== 'outside-of-project') &&
      uris.includes(workspaceUri) &&
      hasRealProjectMetadataInRaw(row.raw_summary, workspaceUri, pid!);
    return {
      exists: true,
      killed: Boolean(row.killed),
      inProjectFolder: inFolder,
      projectId: pid,
      title: row.title || null
    };
  } catch {
    return { exists: false, killed: false, inProjectFolder: false, projectId: null, title: null };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

/**
 * Find an existing conversation that genuinely lives inside the Antigravity Project folder for `workspacePath`.
 * Prefers dedicated `[<folder>]` / `PAMC` threads first, then idle threads over running ones.
 */
export function findExistingProjectFolderConversation(
  workspacePath: string,
  dbPath = getConversationSummariesDbPath()
): { conversationId: string; title: string; projectId: string; inProjectFolder: true } | null {
  const workspaceUri = toWorkspaceUri(workspacePath);
  const folder = projectFolderName(workspacePath);
  const rows = querySummariesForWorkspace(workspaceUri, dbPath).filter((r) => {
    if (r.killed) return false;
    const pid = String(r.project_id || '').trim();
    return hasRealProjectMetadataInRaw(r.raw_summary, workspaceUri, pid);
  });
  if (!rows.length) return null;

  const score = (r: SummaryRow): number => {
    const title = String(r.title || '');
    const isPamc = title.startsWith(`[${folder}]`) || /\bpamc\b/i.test(title);
    const isIdle = String(r.status || '') !== 'CASCADE_RUN_STATUS_RUNNING';
    return (isPamc ? 4 : 0) + (isIdle ? 2 : 0);
  };
  const sorted = [...rows].sort((a, b) => score(b) - score(a));
  const best = sorted[0];
  return {
    conversationId: best.conversation_id,
    title: best.title || folder,
    projectId: String(best.project_id).trim(),
    inProjectFolder: true
  };
}

/**
 * Persist the single canonical Antigravity conversationId for a workspacePath.
 */
export function saveWorkspaceConversation(
  workspacePath: string,
  conversationId: string,
  opts?: { title?: string; inProjectFolder?: boolean; dbPath?: string; mapFile?: string }
): void {
  const key = path.resolve(workspacePath);
  const mapFile = opts?.mapFile || defaultMapFile();
  const resolved = resolveAntigravityProjectId(workspacePath, { dbPath: opts?.dbPath, mapFile });
  const map = loadMap(mapFile);
  map[key] = {
    ...map[key],
    projectId: resolved.projectId,
    folderName: resolved.folderName,
    conversationId: conversationId.trim(),
    conversationTitle: opts?.title ?? map[key]?.conversationTitle,
    inProjectFolder: opts?.inProjectFolder ?? map[key]?.inProjectFolder,
    updatedAt: Date.now()
  };
  saveMap(map, mapFile);
}

/**
 * Resolve the single Antigravity conversationId to reuse for `workspacePath`.
 * Priority:
 *  1. `preferredId` if it already lives inside the Antigravity Project folder (or no Project-folder convo exists yet)
 *  2. A real Project-folder conversation discovered in conversation_summaries.db (auto-upgrades unfoldered threads)
 *  3. `preferredId` (explicit bind from mission/projectMemory) if still alive (or DB unavailable, e.g. unit tests)
 *  4. Cached `conversationId` in antigravity-project-map.json for `workspacePath` (if not killed)
 */
export function resolveWorkspaceConversation(
  workspacePath: string,
  preferredId?: string | null,
  opts?: { dbPath?: string; mapFile?: string }
): {
  conversationId: string | null;
  source: 'preferred_folder' | 'discovered_folder' | 'preferred' | 'map' | 'none';
  inProjectFolder: boolean;
} {
  const dbPath = opts?.dbPath || getConversationSummariesDbPath();
  const mapFile = opts?.mapFile || defaultMapFile();
  const key = path.resolve(workspacePath);
  const pref = typeof preferredId === 'string' ? preferredId.trim() : '';

  if (pref) {
    const status = inspectConversationProjectStatus(pref, workspacePath, dbPath);
    if (status.inProjectFolder && !status.killed) {
      saveWorkspaceConversation(workspacePath, pref, {
        title: status.title || undefined,
        inProjectFolder: true,
        dbPath,
        mapFile
      });
      return { conversationId: pref, source: 'preferred_folder', inProjectFolder: true };
    }
  }

  const folderConv = findExistingProjectFolderConversation(workspacePath, dbPath);
  if (folderConv) {
    saveWorkspaceConversation(workspacePath, folderConv.conversationId, {
      title: folderConv.title,
      inProjectFolder: true,
      dbPath,
      mapFile
    });
    return {
      conversationId: folderConv.conversationId,
      source: 'discovered_folder',
      inProjectFolder: true
    };
  }

  if (pref) {
    const status = inspectConversationProjectStatus(pref, workspacePath, dbPath);
    if (!status.killed) {
      saveWorkspaceConversation(workspacePath, pref, {
        title: status.title || undefined,
        inProjectFolder: false,
        dbPath,
        mapFile
      });
      return { conversationId: pref, source: 'preferred', inProjectFolder: false };
    }
  }

  const map = loadMap(mapFile);
  const mappedId = map[key]?.conversationId?.trim();
  if (mappedId) {
    const status = inspectConversationProjectStatus(mappedId, workspacePath, dbPath);
    if (!status.killed && (status.exists || !fs.existsSync(dbPath))) {
      return {
        conversationId: mappedId,
        source: 'map',
        inProjectFolder: status.inProjectFolder
      };
    }
  }

  return { conversationId: null, source: 'none', inProjectFolder: false };
}

/**
 * Attach a conversation into an Antigravity Project folder in conversation_summaries.db.
 */
export function attachConversationToProject(
  conversationId: string,
  workspacePath: string,
  opts?: { dbPath?: string; mapFile?: string }
): { ok: boolean; projectId: string; workspaceUri: string; folderName: string; detail: string; inProjectFolder: boolean } {
  const dbPath = opts?.dbPath || getConversationSummariesDbPath();
  const resolved = resolveAntigravityProjectId(workspacePath, { dbPath, mapFile: opts?.mapFile });
  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      projectId: resolved.projectId,
      workspaceUri: resolved.workspaceUri,
      folderName: resolved.folderName,
      detail: `summaries db missing: ${dbPath}`,
      inProjectFolder: false
    };
  }
  const status = inspectConversationProjectStatus(conversationId, workspacePath, dbPath);
  if (status.inProjectFolder) {
    return {
      ok: true,
      projectId: status.projectId || resolved.projectId,
      workspaceUri: resolved.workspaceUri,
      folderName: resolved.folderName,
      detail: `conversation ${conversationId} active in Project folder ${resolved.folderName}`,
      inProjectFolder: true
    };
  }
  try {
    const db = new DatabaseSync(dbPath);
    const wsJson = JSON.stringify([resolved.workspaceUri]);
    const result = db
      .prepare(
        `UPDATE conversation_summaries
         SET project_id = ?, workspace_uris = ?
         WHERE conversation_id = ?`
      )
      .run(resolved.projectId, wsJson, conversationId);
    db.close();
    const ok = Number(result.changes) > 0;
    return {
      ok,
      projectId: resolved.projectId,
      workspaceUri: resolved.workspaceUri,
      folderName: resolved.folderName,
      detail: ok
        ? `tagged summaries row for ${resolved.folderName} (${resolved.projectId}); note: agentapi new-conversation lacks --project so Anti sidebar requires a folder-created chat to group in Projects`
        : `no row updated for conversation ${conversationId} (may appear after Anti indexes)`,
      inProjectFolder: false
    };
  } catch (err: any) {
    return {
      ok: false,
      projectId: resolved.projectId,
      workspaceUri: resolved.workspaceUri,
      folderName: resolved.folderName,
      detail: `attach failed: ${err.message}`,
      inProjectFolder: false
    };
  }
}

/** Title shown in Anti sidebar — prefix with folder name like OMS chats. */
export function formatProjectConversationTitle(workspacePath: string, title: string): string {
  const folder = projectFolderName(workspacePath);
  const clean = (title || 'PAMC task').trim();
  if (clean.startsWith(`[${folder}]`)) return clean;
  return `[${folder}] ${clean}`.slice(0, 120);
}
