/**
 * Mission Brief — shared handoff memory for the IT-department bot fleet.
 * Downstream agents consume the brief instead of reloading full rules/source.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  Mission,
  MissionBrief,
  MissionComplexity,
  MissionExecutionMode,
  Project,
  Task
} from '../core/types.js';
import {
  discoverConventionFiles,
  loadProjectConventions,
  type ProjectConventions
} from '../planning/project-scanner.js';
import { defaultExecutionModeFromEnv } from '../adapters/cursor-keys.js';

const SIMPLE_PATTERN =
  /\b(typo|rename|copy|docs?\s*only|documentation|changelog|bump\s*version|readme|comment|whitespace|format\s*only|sửa\s*chính\s*tả|đổi\s*tên)\b/i;

const DB_PATTERN =
  /\b(database|dbeaver|sql|schema|migration|postgres|oracle|mongo|redis|mysql|sqlite|cơ sở dữ liệu)\b/i;

export function readMissionBrief(mission: Mission): MissionBrief | null {
  const raw = mission.context?.brief;
  if (!raw || typeof raw !== 'object') return null;
  return raw as MissionBrief;
}

export function writeMissionBrief(mission: Mission, brief: MissionBrief): Mission {
  mission.context = {
    ...(mission.context || {}),
    brief,
    executionMode: brief.executionMode,
    complexity: brief.complexity
  };
  return mission;
}

/**
 * Fingerprint rule files by relative path + mtime so we only reload when rules change.
 */
export function computeRulesFingerprint(repoPath: string): string {
  const { ruleFiles, skillFiles } = discoverConventionFiles(repoPath);
  const parts: string[] = [];
  for (const rel of [...ruleFiles, ...skillFiles].sort()) {
    try {
      const st = fs.statSync(path.join(repoPath, rel));
      parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  return crypto.createHash('sha256').update(parts.join('|') || 'empty').digest('hex').slice(0, 24);
}

export function detectMissionComplexity(mission: Mission): MissionComplexity {
  const mode = (mission.context?.executionMode as MissionExecutionMode | undefined) || 'STANDARD';
  if (mode === 'SOLO_ANTIGRAVITY') return 'SIMPLE';
  // CURSOR_DUO always uses full Plan→Code DAG (two Cursor accounts)
  if (mode === 'CURSOR_DUO') return 'STANDARD';
  if (mission.riskLevel === 'LOW') return 'SIMPLE';

  const text = `${mission.title} ${mission.description}`;
  if (DB_PATTERN.test(text)) return 'STANDARD';
  if (SIMPLE_PATTERN.test(text)) return 'SIMPLE';
  return 'STANDARD';
}

export function buildInitialBrief(params: {
  mission: Mission;
  project: Project;
  repoPath: string;
  stack: string[];
  conventions?: ProjectConventions;
  projectMemoryDigest?: string;
  projectMemoryVersion?: number;
  projectMemoryHash?: string;
}): MissionBrief {
  const { mission, project, repoPath, stack } = params;
  let executionMode: MissionExecutionMode =
    (mission.context?.executionMode as MissionExecutionMode) || 'STANDARD';
  if (!mission.context?.executionMode) {
    const fromEnv = defaultExecutionModeFromEnv();
    if (fromEnv === 'CURSOR_DUO') executionMode = 'CURSOR_DUO';
    else if (fromEnv === 'STANDARD') executionMode = 'STANDARD';
  }
  const missionForComplexity: Mission = {
    ...mission,
    context: { ...(mission.context || {}), executionMode }
  };
  const complexity = detectMissionComplexity(missionForComplexity);
  if (!mission.context?.executionMode && executionMode !== 'CURSOR_DUO') {
    executionMode = complexity === 'SIMPLE' ? 'SOLO_ANTIGRAVITY' : 'STANDARD';
  }

  const fingerprint = computeRulesFingerprint(repoPath);
  const conventions = params.conventions || loadProjectConventions(repoPath);
  // Prefer Project Memory rules digest (Cursor-warmed) over fresh soft dump
  const digest =
    params.projectMemoryDigest ||
    extractHardDigest(conventions.promptBlock) ||
    conventions.promptBlock ||
    '';

  return {
    version: 1,
    updatedAt: Date.now(),
    updatedByAgentId: null,
    repoPath: repoPath || project.repoPath,
    stack,
    filesAllowlist: [],
    rulesFingerprint: fingerprint,
    rulesDigest: digest,
    architectureNotes: '',
    decisions: [],
    openQuestions: [],
    touchedFiles: [],
    acStatus: (mission.acceptanceCriteria || []).map((criterion) => ({
      criterion,
      status: 'PENDING' as const
    })),
    lastHandoffSummary: `Mission "${mission.title}" initialized (${complexity}). Stack: ${stack.join(', ') || 'unknown'}.`,
    complexity,
    executionMode,
    projectMemoryVersion: params.projectMemoryVersion,
    projectMemoryHash: params.projectMemoryHash,
    projectMemoryDigest: params.projectMemoryDigest
  };
}

export function extractHardDigestFromPrompt(promptBlock: string): string {
  if (!promptBlock) return '';
  const hardSections = promptBlock
    .split(/\n(?=### )/)
    .filter((s) => /HARD Rule:|App Context:|\[HARD\]/i.test(s));
  if (hardSections.length === 0) return '';
  return hardSections.join('\n\n');
}

/** @deprecated use extractHardDigestFromPrompt */
function extractHardDigest(promptBlock: string): string {
  return extractHardDigestFromPrompt(promptBlock);
}

/**
 * Refresh rules digest only when fingerprint changed.
 * Returns { brief, conventionsPrompt, reloaded }.
 */
export function resolveConventionsForTask(params: {
  brief: MissionBrief;
  repoPath: string;
}): { brief: MissionBrief; conventionsPrompt: string; reloaded: boolean } {
  const currentFp = computeRulesFingerprint(params.repoPath);
  if (params.brief.rulesFingerprint === currentFp && params.brief.rulesDigest) {
    return {
      brief: params.brief,
      conventionsPrompt: '', // already in brief — do not re-embed soft rules
      reloaded: false
    };
  }

  const conventions = loadProjectConventions(params.repoPath);
  const digest = extractHardDigest(conventions.promptBlock) || conventions.promptBlock || '';
  const brief: MissionBrief = {
    ...params.brief,
    rulesFingerprint: currentFp,
    rulesDigest: digest,
    updatedAt: Date.now()
  };
  return {
    brief,
    conventionsPrompt: '', // digest updated inside brief; formatBriefForPrompt carries it
    reloaded: true
  };
}

export function formatBriefForPrompt(brief: MissionBrief): string {
  const lines: string[] = [
    '',
    '---',
    '## Mission Brief (shared handoff — do NOT re-scan full repo/rules; use this pack)',
    `Complexity: ${brief.complexity} | Mode: ${brief.executionMode}`,
    `Repo: ${brief.repoPath}`,
    `Stack: ${brief.stack.join(', ') || 'unknown'}`,
    `Rules fingerprint: ${brief.rulesFingerprint}`
  ];

  if (brief.projectMemoryDigest) {
    lines.push(
      '',
      `### Project Memory snapshot (v${brief.projectMemoryVersion ?? '?'} hash=${brief.projectMemoryHash ?? 'n/a'})`,
      'Antigravity MUST plan from this Cursor-warmed understanding — do not cold-read the whole repo.',
      brief.projectMemoryDigest
    );
  }

  if (brief.lastHandoffSummary) {
    lines.push('', '### Last handoff', brief.lastHandoffSummary);
  }
  if (brief.architectureNotes) {
    lines.push('', '### Architecture notes (from prior phase)', brief.architectureNotes);
  }
  if (brief.filesAllowlist.length > 0) {
    lines.push('', '### Files allowlist', brief.filesAllowlist.map((f) => `- ${f}`).join('\n'));
  }
  if (brief.touchedFiles.length > 0) {
    lines.push('', '### Already touched', brief.touchedFiles.slice(-40).map((f) => `- ${f}`).join('\n'));
  }
  if (brief.decisions.length > 0) {
    lines.push('', '### Decisions', brief.decisions.slice(-20).map((d) => `- ${d}`).join('\n'));
  }
  if (brief.openQuestions.length > 0) {
    lines.push('', '### Open questions', brief.openQuestions.slice(-15).map((q) => `- ${q}`).join('\n'));
  }
  if (brief.acStatus.length > 0) {
    lines.push(
      '',
      '### Acceptance criteria',
      brief.acStatus.map((a) => `- [${a.status}] ${a.criterion}`).join('\n')
    );
  }
  if (brief.rulesDigest) {
    lines.push('', '### Cached HARD rules digest', brief.rulesDigest);
  }
  lines.push('---', '');
  return lines.join('\n');
}

export interface HandoffUpdateInput {
  agentId: string;
  task: Task;
  filesModified: string[];
  resolutionSummary?: string | null;
  agentOutput?: string | null;
  qualityPassed?: boolean;
}

export function appendHandoff(brief: MissionBrief, input: HandoffUpdateInput): MissionBrief {
  const touched = Array.from(new Set([...brief.touchedFiles, ...input.filesModified]));
  const isArchPhase = /Phase 1 Architecture/i.test(input.task.title) || input.task.requiredRole === 'ARCHITECT';
  const isSolo = brief.complexity === 'SIMPLE';

  let architectureNotes = brief.architectureNotes;
  let filesAllowlist = [...brief.filesAllowlist];
  const decisions = [...brief.decisions];

  const summaryBits = [
    input.resolutionSummary,
    input.agentOutput ? String(input.agentOutput).slice(0, 1200) : ''
  ]
    .filter(Boolean)
    .join('\n')
    .trim();

  if ((isArchPhase || isSolo) && summaryBits) {
    architectureNotes = summaryBits.slice(0, 4000);
    decisions.push(`Architecture/plan captured from ${input.task.title}`);
  }

  if (input.filesModified.length > 0) {
    filesAllowlist = Array.from(new Set([...filesAllowlist, ...input.filesModified]));
  } else if (input.task.filesAffected?.length && filesAllowlist.length === 0) {
    filesAllowlist = [...input.task.filesAffected];
  }

  const acStatus = brief.acStatus.map((a) => {
    if (input.qualityPassed && (isSolo || /Phase 3|Verification/i.test(input.task.title))) {
      return { ...a, status: 'MET' as const };
    }
    return a;
  });

  const lastHandoffSummary =
    `[${input.task.title}] by ${input.agentId}: ` +
    `${input.resolutionSummary || 'completed'}. ` +
    `Files: ${input.filesModified.slice(0, 12).join(', ') || 'none detected'}.`;

  return {
    ...brief,
    version: brief.version + 1,
    updatedAt: Date.now(),
    updatedByAgentId: input.agentId,
    architectureNotes,
    filesAllowlist,
    touchedFiles: touched,
    decisions: decisions.slice(-40),
    acStatus,
    lastHandoffSummary
  };
}
