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
