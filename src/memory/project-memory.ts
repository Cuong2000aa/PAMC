/**
 * Project Memory — shared source-understanding store for the IT-department fleet.
 * Cursor warms / owns deep understanding; PAMC persists it; Antigravity (and others)
 * read from PAMC so agents stay continuous without cold-reading the whole repo.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Project } from '../core/types.js';
import { technicalPlanner } from '../planning/planner.js';
import {
  computeRulesFingerprint,
  extractHardDigestFromPrompt
} from '../missions/mission-brief.js';
import { loadProjectConventions } from '../planning/project-scanner.js';
import { formatGraphifyDigest } from './graphify-reader.js';

export type ProjectMemoryStatus = 'EMPTY' | 'BASELINE' | 'WARMED' | 'STALE';

export interface ProjectMemoryModule {
  path: string;
  role: string;
  notes?: string;
}

export interface ProjectMemoryKeyFile {
  path: string;
  why: string;
}

export interface ProjectMemoryGlossaryEntry {
  term: string;
  meaning: string;
}

/**
 * Durable project-level understanding. Mission Brief is a per-mission delta on top of this.
 */
export interface ProjectMemory {
  version: number;
  updatedAt: number;
  updatedBy: 'cursor' | 'pamc_harvest' | 'system' | string;
  repoPath: string;
  status: ProjectMemoryStatus;
  stack: string[];
  frameworks: string[];
  rulesFingerprint: string;
  rulesDigest: string;
  moduleMap: ProjectMemoryModule[];
  keyFiles: ProjectMemoryKeyFile[];
  architectureNotes: string;
  gotchas: string[];
  doNotTouch: string[];
  glossary: ProjectMemoryGlossaryEntry[];
  lastWarmAt?: number | null;
  warmAgentId?: string | null;
  summary?: string;
  /** Default Cursor CLI chat to --resume for missions on this project */
  cursorChatId?: string | null;
  cursorChatName?: string | null;
  /** Default Antigravity conversation id for missions on this project */
  antigravityConversationId?: string | null;
  /** Per-workspace Antigravity conversation ids (keyed by resolved repoPath / targetRepoPath) */
  antigravityConversationsByPath?: Record<string, string>;
  /** Bounded Graphify code map digest from graphify-out/GRAPH_REPORT.md when present */
  graphifyDigest?: string;
  /** Last time IDE Cursor/Codex extension chats were synced into architectureNotes */
  ideContextSyncedAt?: number | null;
  /** Bound Codex extension / CLI session id for realtime resume */
  codexSessionId?: string | null;
  /** Bound Cursor Desktop Composer thread (≠ CLI cursorChatId) */
  cursorDesktopComposerId?: string | null;
  cursorDesktopComposerName?: string | null;
  cursorDesktopSync?: {
    lastBubbleId?: string;
    seenBridgeKeys?: string[];
  };
}

export function emptyProjectMemory(repoPath: string): ProjectMemory {
  return {
    version: 0,
    updatedAt: Date.now(),
    updatedBy: 'system',
    repoPath,
    status: 'EMPTY',
    stack: [],
    frameworks: [],
    rulesFingerprint: '',
    rulesDigest: '',
    moduleMap: [],
    keyFiles: [],
    architectureNotes: '',
    gotchas: [],
    doNotTouch: [],
    glossary: [],
    lastWarmAt: null,
    warmAgentId: null,
    summary: ''
  };
}

export function isMemoryReadyForPlanning(memory: ProjectMemory | null | undefined): boolean {
  if (!memory) return false;
  if (memory.status === 'EMPTY') return false;
  return Boolean(memory.rulesDigest || memory.architectureNotes || memory.moduleMap.length > 0);
}

/**
 * Deterministic baseline harvest (structure + HARD rules). Deep notes still come from Cursor.
 */
export async function harvestProjectMemoryBaseline(repoPath: string): Promise<ProjectMemory> {
  const profile = await technicalPlanner.analyzeRepository(repoPath);
  const conventions = loadProjectConventions(repoPath);
  const rulesFingerprint = computeRulesFingerprint(repoPath);
  const rulesDigest =
    extractHardDigestFromPrompt(conventions.promptBlock) || conventions.promptBlock || '';

  const moduleMap: ProjectMemoryModule[] = profile.topLevelDirectories.slice(0, 40).map((dir) => ({
    path: `${dir}/`,
    role: guessDirRole(dir),
    notes: ''
  }));

  const keyFiles: ProjectMemoryKeyFile[] = [];
  for (const rel of ['README.md', 'pubspec.yaml', 'package.json', 'docs/ARCHITECTURE.md', 'AGENTS.md']) {
    if (fs.existsSync(path.join(repoPath, rel))) {
      keyFiles.push({ path: rel, why: 'Manifest / entry documentation' });
    }
  }

  const stack = [...profile.languages];
  const frameworks = [...profile.frameworks];
  const summary = [
    `Baseline harvest for ${path.basename(repoPath)}.`,
    `Stack: ${stack.join(', ') || 'unknown'}.`,
    `Top modules: ${moduleMap
      .slice(0, 12)
      .map((m) => m.path)
      .join(', ')}.`
  ].join(' ');

  return {
    version: 1,
    updatedAt: Date.now(),
    updatedBy: 'pamc_harvest',
    repoPath,
    status: 'BASELINE',
    stack,
    frameworks,
    rulesFingerprint,
    rulesDigest,
    moduleMap,
    keyFiles,
    architectureNotes: '',
    gotchas: [],
    doNotTouch: [],
    glossary: [],
    lastWarmAt: Date.now(),
    warmAgentId: 'pamc_harvest',
    summary,
    graphifyDigest: formatGraphifyDigest(repoPath) || undefined
  };
}

function guessDirRole(dir: string): string {
  const d = dir.toLowerCase();
  if (['lib', 'src', 'app'].includes(d)) return 'source';
  if (['test', 'tests', 'integration_test'].includes(d)) return 'tests';
  if (['docs', 'doc'].includes(d)) return 'docs';
  if (['ios', 'android', 'macos', 'web', 'windows', 'linux'].includes(d)) return 'platform';
  if (['scripts', 'tools', 'bin'].includes(d)) return 'tooling';
  if (['assets', 'images', 'fonts'].includes(d)) return 'assets';
  return 'module';
}

export type ProjectMemoryPatch = Partial<
  Pick<
    ProjectMemory,
    | 'architectureNotes'
    | 'gotchas'
    | 'doNotTouch'
    | 'glossary'
    | 'moduleMap'
    | 'keyFiles'
    | 'summary'
    | 'stack'
    | 'frameworks'
    | 'rulesDigest'
  >
> & {
  updatedBy?: string;
  warmAgentId?: string;
  merge?: boolean;
};

/**
 * Cursor (or API) writes deep understanding into an existing memory record.
 */
export function applyCursorMemoryWarm(
  current: ProjectMemory,
  patch: ProjectMemoryPatch,
  repoPath: string
): ProjectMemory {
  const merge = patch.merge !== false;
  const next: ProjectMemory = {
    ...current,
    repoPath: current.repoPath || repoPath,
    version: Math.max(1, current.version) + 1,
    updatedAt: Date.now(),
    updatedBy: (patch.updatedBy as ProjectMemory['updatedBy']) || 'cursor',
    status: 'WARMED',
    lastWarmAt: Date.now(),
    warmAgentId: patch.warmAgentId || 'agent-cursor'
  };

  if (patch.architectureNotes !== undefined) {
    next.architectureNotes = merge && current.architectureNotes
      ? `${current.architectureNotes.trim()}\n\n---\n${patch.architectureNotes.trim()}`
      : patch.architectureNotes;
  }
  if (patch.summary !== undefined) next.summary = patch.summary;
  if (patch.rulesDigest !== undefined) next.rulesDigest = patch.rulesDigest;
  if (patch.stack !== undefined) next.stack = patch.stack;
  if (patch.frameworks !== undefined) next.frameworks = patch.frameworks;

  if (patch.gotchas !== undefined) {
    next.gotchas = merge
      ? Array.from(new Set([...(current.gotchas || []), ...patch.gotchas]))
      : [...patch.gotchas];
  }
  if (patch.doNotTouch !== undefined) {
    next.doNotTouch = merge
      ? Array.from(new Set([...(current.doNotTouch || []), ...patch.doNotTouch]))
      : [...patch.doNotTouch];
  }
  if (patch.glossary !== undefined) {
    next.glossary = merge
      ? mergeGlossary(current.glossary || [], patch.glossary)
      : [...patch.glossary];
  }
  if (patch.moduleMap !== undefined) {
    next.moduleMap = merge ? mergeModules(current.moduleMap || [], patch.moduleMap) : [...patch.moduleMap];
  }
  if (patch.keyFiles !== undefined) {
    next.keyFiles = merge ? mergeKeyFiles(current.keyFiles || [], patch.keyFiles) : [...patch.keyFiles];
  }

  // Refresh rules fingerprint if possible
  try {
    next.rulesFingerprint = computeRulesFingerprint(repoPath);
  } catch {
    /* keep existing */
  }

  return next;
}

function mergeGlossary(
  a: ProjectMemoryGlossaryEntry[],
  b: ProjectMemoryGlossaryEntry[]
): ProjectMemoryGlossaryEntry[] {
  const map = new Map<string, ProjectMemoryGlossaryEntry>();
  for (const e of [...a, ...b]) {
    map.set(e.term.toLowerCase(), e);
  }
  return Array.from(map.values());
}

function mergeModules(a: ProjectMemoryModule[], b: ProjectMemoryModule[]): ProjectMemoryModule[] {
  const map = new Map<string, ProjectMemoryModule>();
  for (const e of [...a, ...b]) {
    map.set(e.path, { ...map.get(e.path), ...e });
  }
  return Array.from(map.values());
}

function mergeKeyFiles(a: ProjectMemoryKeyFile[], b: ProjectMemoryKeyFile[]): ProjectMemoryKeyFile[] {
  const map = new Map<string, ProjectMemoryKeyFile>();
  for (const e of [...a, ...b]) {
    map.set(e.path, e);
  }
  return Array.from(map.values());
}

/**
 * Mark STALE when on-disk rules fingerprint diverges from stored memory.
 */
export function refreshMemoryFreshness(memory: ProjectMemory, repoPath: string): ProjectMemory {
  if (memory.status === 'EMPTY') return memory;
  try {
    const fp = computeRulesFingerprint(repoPath);
    if (memory.rulesFingerprint && memory.rulesFingerprint !== fp) {
      return { ...memory, status: 'STALE', rulesFingerprint: memory.rulesFingerprint };
    }
    return memory;
  } catch {
    return memory;
  }
}

/**
 * Prompt block every agent (esp. Antigravity) must read from PAMC before planning/coding.
 */
export function formatProjectMemoryForPrompt(memory: ProjectMemory): string {
  if (!memory || memory.status === 'EMPTY') {
    return [
      '',
      '---',
      '## Project Memory (MISSING)',
      'No Cursor-warmed project memory in PAMC. Do NOT invent architecture.',
      'Ask PAMC/Cursor to warm project memory before deep work.',
      '---',
      ''
    ].join('\n');
  }

  const lines: string[] = [
    '',
    '---',
    '## Project Memory (shared source understanding — from Cursor via PAMC)',
    `Status: ${memory.status} | v${memory.version} | updatedBy: ${memory.updatedBy}`,
    `Repo: ${memory.repoPath}`,
    `Stack: ${[...memory.stack, ...memory.frameworks].join(', ') || 'unknown'}`,
    `Rules fingerprint: ${memory.rulesFingerprint || 'n/a'}`
  ];

  if (memory.summary) lines.push('', '### Summary', memory.summary);
  if (memory.architectureNotes) {
    lines.push('', '### Architecture / source understanding (Cursor)', memory.architectureNotes.slice(0, 6000));
  }
  if (memory.moduleMap.length > 0) {
    lines.push(
      '',
      '### Module map',
      memory.moduleMap
        .slice(0, 40)
        .map((m) => `- ${m.path} [${m.role}]${m.notes ? ` — ${m.notes}` : ''}`)
        .join('\n')
    );
  }
  if (memory.keyFiles.length > 0) {
    lines.push(
      '',
      '### Key files',
      memory.keyFiles
        .slice(0, 30)
        .map((f) => `- ${f.path}: ${f.why}`)
        .join('\n')
    );
  }
  if (memory.gotchas.length > 0) {
    lines.push('', '### Gotchas', memory.gotchas.slice(0, 30).map((g) => `- ${g}`).join('\n'));
  }
  if (memory.doNotTouch.length > 0) {
    lines.push('', '### Do not touch', memory.doNotTouch.slice(0, 30).map((g) => `- ${g}`).join('\n'));
  }
  if (memory.glossary.length > 0) {
    lines.push(
      '',
      '### Glossary',
      memory.glossary
        .slice(0, 40)
        .map((g) => `- **${g.term}**: ${g.meaning}`)
        .join('\n')
    );
  }
  if (memory.rulesDigest) {
    lines.push('', '### Cached HARD rules digest', memory.rulesDigest.slice(0, 8000));
  }
  if (memory.graphifyDigest) {
    lines.push('', '### Graphify Code Map', memory.graphifyDigest.slice(0, 2600));
  }
  if (memory.status === 'STALE') {
    lines.push(
      '',
      '### WARNING',
      'Project Memory is STALE (rules changed on disk). Prefer Cursor re-warm before high-risk work.'
    );
  }
  if (memory.status === 'BASELINE') {
    lines.push(
      '',
      '### NOTE',
      'Memory is BASELINE only (structure/rules). Cursor has not written deep architecture notes yet.'
    );
  }
  lines.push('---', '');
  return lines.join('\n');
}

export function memoryContentHash(memory: ProjectMemory): string {
  const payload = JSON.stringify({
    v: memory.version,
    arch: memory.architectureNotes,
    mods: memory.moduleMap,
    gotchas: memory.gotchas,
    fp: memory.rulesFingerprint
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function getProjectMemory(project: Project): ProjectMemory {
  const raw = project.projectMemory;
  if (!raw || typeof raw !== 'object') {
    return emptyProjectMemory(project.repoPath);
  }
  return { ...emptyProjectMemory(project.repoPath), ...(raw as ProjectMemory) };
}

const MAX_NOTE = 2500;
const MAX_LIST_ITEM = 240;
const MAX_GOTCHAS_PER_SHARE = 8;
const MAX_KEYS_PER_SHARE = 10;

function asStringList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x || '').trim())
    .filter((s) => s.length >= 8 && s.length <= MAX_LIST_ITEM)
    .slice(0, max);
}

function asKeyFiles(v: unknown): ProjectMemoryKeyFile[] {
  if (!Array.isArray(v)) return [];
  const out: ProjectMemoryKeyFile[] = [];
  for (const item of v.slice(0, MAX_KEYS_PER_SHARE)) {
    if (!item || typeof item !== 'object') continue;
    const pathStr = String((item as { path?: unknown }).path || '').trim();
    const why = String((item as { why?: unknown }).why || 'Noted by agent').trim().slice(0, MAX_LIST_ITEM);
    if (!pathStr || pathStr.length > 200) continue;
    if (!/^[\w./@+-]+$/.test(pathStr) && !pathStr.includes('/')) continue;
    out.push({ path: pathStr, why: why || 'Noted by agent' });
  }
  return out;
}

function asGlossary(v: unknown): ProjectMemoryGlossaryEntry[] {
  if (!Array.isArray(v)) return [];
  const out: ProjectMemoryGlossaryEntry[] = [];
  for (const item of v.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const term = String((item as { term?: unknown }).term || '').trim().slice(0, 80);
    const meaning = String((item as { meaning?: unknown }).meaning || '').trim().slice(0, MAX_LIST_ITEM);
    if (term.length < 2 || meaning.length < 4) continue;
    out.push({ term, meaning });
  }
  return out;
}

function asModules(v: unknown): ProjectMemoryModule[] {
  if (!Array.isArray(v)) return [];
  const out: ProjectMemoryModule[] = [];
  for (const item of v.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const p = String((item as { path?: unknown }).path || '').trim().slice(0, 120);
    const role = String((item as { role?: unknown }).role || 'module').trim().slice(0, 40);
    const notes = String((item as { notes?: unknown }).notes || '').trim().slice(0, MAX_LIST_ITEM);
    if (!p) continue;
    out.push({ path: p.endsWith('/') ? p : `${p}/`, role: role || 'module', notes: notes || undefined });
  }
  return out;
}

/**
 * Build a ProjectMemoryPatch from an explicit ```pamc-memory``` JSON object.
 * Returns null when nothing durable is present.
 */
export function memoryPatchFromPamcBlock(
  block: Record<string, unknown> | null | undefined,
  updatedBy: string
): ProjectMemoryPatch | null {
  if (!block || typeof block !== 'object') return null;
  const patch: ProjectMemoryPatch = { merge: true, updatedBy, warmAgentId: updatedBy };

  const summary = String(block.summary || '').trim();
  if (summary.length >= 20) patch.summary = summary.slice(0, MAX_NOTE);

  const arch = String(block.architectureNotes || block.architecture || '').trim();
  if (arch.length >= 40) patch.architectureNotes = arch.slice(0, MAX_NOTE);

  const gotchas = asStringList(block.gotchas, MAX_GOTCHAS_PER_SHARE);
  if (gotchas.length) patch.gotchas = gotchas;

  const doNotTouch = asStringList(block.doNotTouch ?? block.do_not_touch, MAX_GOTCHAS_PER_SHARE);
  if (doNotTouch.length) patch.doNotTouch = doNotTouch;

  const keyFiles = asKeyFiles(block.keyFiles ?? block.key_files);
  if (keyFiles.length) patch.keyFiles = keyFiles;

  const glossary = asGlossary(block.glossary);
  if (glossary.length) patch.glossary = glossary;

  const moduleMap = asModules(block.moduleMap ?? block.modules);
  if (moduleMap.length) patch.moduleMap = moduleMap;

  const has =
    patch.summary ||
    patch.architectureNotes ||
    (patch.gotchas && patch.gotchas.length) ||
    (patch.doNotTouch && patch.doNotTouch.length) ||
    (patch.keyFiles && patch.keyFiles.length) ||
    (patch.glossary && patch.glossary.length) ||
    (patch.moduleMap && patch.moduleMap.length);
  return has ? patch : null;
}

/**
 * Conservative heuristic: only bullet lines under Gotcha / Do not touch / Key file headings.
 * Avoids polluting memory from casual chat.
 */
export function memoryPatchFromHeuristicText(
  raw: string | null | undefined,
  updatedBy: string
): ProjectMemoryPatch | null {
  const text = String(raw || '');
  if (text.length < 80) return null;

  const gotchas: string[] = [];
  const doNotTouch: string[] = [];
  const keyFiles: ProjectMemoryKeyFile[] = [];

  const lines = text.split(/\r?\n/);
  let mode: 'none' | 'gotcha' | 'dnt' | 'key' = 'none';
  for (const line of lines) {
    const t = line.trim();
    if (/^#{1,3}\s*(gotcha|cảnh báo|lưu ý quan trọng)/i.test(t) || /^\*\*?gotcha/i.test(t)) {
      mode = 'gotcha';
      continue;
    }
    if (/^#{1,3}\s*(do not touch|không đụng|cấm sửa)/i.test(t)) {
      mode = 'dnt';
      continue;
    }
    if (/^#{1,3}\s*(key files?|file quan trọng)/i.test(t)) {
      mode = 'key';
      continue;
    }
    if (/^#{1,3}\s+/.test(t)) {
      mode = 'none';
      continue;
    }
    const bullet = t.match(/^[-*•]\s+(.+)$/);
    if (!bullet || mode === 'none') continue;
    const body = bullet[1].trim().slice(0, MAX_LIST_ITEM);
    if (body.length < 8) continue;
    if (mode === 'gotcha' && gotchas.length < MAX_GOTCHAS_PER_SHARE) gotchas.push(body);
    if (mode === 'dnt' && doNotTouch.length < MAX_GOTCHAS_PER_SHARE) doNotTouch.push(body);
    if (mode === 'key' && keyFiles.length < MAX_KEYS_PER_SHARE) {
      const pathMatch = body.match(/`([^`]+)`/) || body.match(/([\w./-]+\.[a-zA-Z0-9]{1,8})/);
      if (pathMatch?.[1]) {
        keyFiles.push({
          path: pathMatch[1].slice(0, 200),
          why: body.replace(/`[^`]+`/, '').trim().slice(0, MAX_LIST_ITEM) || 'Noted by agent'
        });
      }
    }
  }

  if (!gotchas.length && !doNotTouch.length && !keyFiles.length) return null;
  const patch: ProjectMemoryPatch = { merge: true, updatedBy, warmAgentId: updatedBy };
  if (gotchas.length) patch.gotchas = gotchas;
  if (doNotTouch.length) patch.doNotTouch = doNotTouch;
  if (keyFiles.length) patch.keyFiles = keyFiles;
  return patch;
}

export interface ShareAgentMemoryResult {
  shared: boolean;
  source: 'pamc-memory' | 'heuristic' | 'none';
  memory: ProjectMemory;
  versionBefore: number;
  versionAfter: number;
}

/**
 * Merge agent insights into Project Memory (Cursor preferred; any agent can share).
 * Prefers explicit ```pamc-memory```; falls back to conservative heuristics.
 */
export function shareAgentInsightsIntoMemory(params: {
  current: ProjectMemory;
  repoPath: string;
  agentText: string;
  agentId: string;
  /** Pre-parsed pamc-memory JSON if already extracted */
  pamcBlock?: Record<string, unknown> | null;
}): ShareAgentMemoryResult {
  const updatedBy = params.agentId || 'agent';
  const fromBlock = memoryPatchFromPamcBlock(params.pamcBlock ?? null, updatedBy);
  const patch =
    fromBlock ||
    memoryPatchFromHeuristicText(params.agentText, updatedBy);

  if (!patch) {
    return {
      shared: false,
      source: 'none',
      memory: params.current,
      versionBefore: params.current.version,
      versionAfter: params.current.version
    };
  }

  const next = applyCursorMemoryWarm(params.current, patch, params.repoPath);
  return {
    shared: true,
    source: fromBlock ? 'pamc-memory' : 'heuristic',
    memory: next,
    versionBefore: params.current.version,
    versionAfter: next.version
  };
}

/** Prompt fragment: teach every agent to emit durable source notes into PAMC. */
export function formatMemoryShareProtocolForPrompt(): string {
  return [
    '## Project Memory share protocol (PAMC)',
    'Khi bạn học được hiểu biết BỀN về source (architecture, gotcha, file cấm đụng, glossary) — không chỉ trả lời chat — hãy thêm ĐÚNG 1 block JSON ở cuối:',
    '```pamc-memory',
    '{"architectureNotes":"<ngắn, bền>","gotchas":["..."],"doNotTouch":["..."],"keyFiles":[{"path":"lib/...","why":"..."}],"glossary":[{"term":"...","meaning":"..."}]}',
    '```',
    'Chỉ ghi facts bền vững của repo. Không dump toàn bộ plan/mission. Cursor = não (ưu tiên warm); Codex = tay (share sau khi code); Anti optional.'
  ].join('\n');
}
