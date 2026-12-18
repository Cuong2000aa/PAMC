/**
 * Derived mission progress for IDE/MCP — actionable status without guessing interruption causes.
 */

import type { Mission, Task } from '../core/types.js';
import { collectMissionRevertFiles } from './mission-delete.js';
import type { GitManager } from '../git/git-manager.js';

export type InterruptionKind =
  | 'ADAPTER_INFRA'
  | 'OPERATOR_OR_CANCEL'
  | 'AGENT_FAILURE'
  | 'UNKNOWN';

export interface MissionInterruption {
  kind: InterruptionKind;
  evidence: string;
  taskId?: string;
}

export interface MissionReviewEvidence {
  independentReviewClaimable: boolean;
  authorAgentId: string | null;
  reviewerAgentId: string | null;
  reasons: string[];
}

export interface MissionProgressReport {
  effectiveStatus: Mission['status'];
  storedStatus: Mission['status'];
  statusDrift: boolean;
  blockingTaskId: string | null;
  blockingTaskTitle: string | null;
  pendingDownstreamTitles: string[];
  suggestedActions: string[];
  interruption: MissionInterruption | null;
  review: MissionReviewEvidence;
  actionableSummary: string;
}

const TERMINAL_OK = new Set(['DONE', 'DELIVERED', 'VERIFIED', 'APPROVED']);

function isReviewOrQaTask(task: Task): boolean {
  return /phase 3|phase 4|verification|code review|\bqa\b|\breview\b/i.test(task.title || '');
}

function isImplementationTask(task: Task): boolean {
  return /phase 2|implementation/i.test(task.title || '');
}

function computeEffectiveStatus(
  mission: Mission,
  tasks: Task[]
): Mission['status'] {
  if (tasks.length === 0) return mission.status;

  const hasFailure = tasks.some((t) => t.status === 'FAILED' || t.status === 'REJECTED');
  const hasBlocked = tasks.some((t) => t.status === 'BLOCKED');
  const hasWaiting = tasks.some((t) => t.status === 'WAITING_FOR_HUMAN');
  const allDone = tasks.every((t) => t.status === 'DONE' || t.status === 'DELIVERED');

  if (allDone) return 'COMPLETED';
  if (hasFailure || hasBlocked) return 'FAILED';
  if (hasWaiting) return 'WAITING_APPROVAL';
  const anyActive = tasks.some((t) =>
    ['READY', 'RUNNING', 'ASSIGNED', 'DISPATCHING', 'IN_PROGRESS', 'VERIFYING', 'REVIEWING'].includes(
      t.status
    )
  );
  if (anyActive) return 'RUNNING';
  return mission.status;
}

function taskFailureText(task: Task): string {
  const parts = [
    String(task.resolutionSummary || ''),
    ...(task.executionLogs || []).map((l) => l.message || '')
  ];
  return parts.join('\n');
}

/** Classify interruption from task evidence only — no guessing beyond patterns. */
export function classifyTaskInterruption(task: Task): MissionInterruption {
  const blob = taskFailureText(task);
  const lower = blob.toLowerCase();

  if (
    /zombie|agent process|pid=|spawn\s+.*failed|econnreset|econnrefused|enoent|adapter.*crash|process exited|deadline exceeded|timed?\s*out|etimedout|infra_error/i.test(
      blob
    )
  ) {
    return {
      kind: 'ADAPTER_INFRA',
      evidence: (task.resolutionSummary || blob).slice(0, 240),
      taskId: task.id
    };
  }

  if (
    task.status === 'CANCELLED' ||
    (/cancelled|canceled|aborted/i.test(lower) && !/zombie/i.test(lower))
  ) {
    return {
      kind: 'OPERATOR_OR_CANCEL',
      evidence: (task.resolutionSummary || 'Task cancelled').slice(0, 240),
      taskId: task.id
    };
  }

  if (task.status === 'FAILED' || task.status === 'REJECTED') {
    return {
      kind: 'AGENT_FAILURE',
      evidence: (task.resolutionSummary || 'Task failed').slice(0, 240),
      taskId: task.id
    };
  }

  return { kind: 'UNKNOWN', evidence: '', taskId: task.id };
}

function findImplementationAuthor(tasks: Task[]): string | null {
  const impl = tasks.find(isImplementationTask);
  return impl?.assignedAgentId || null;
}

function assessReviewEvidence(mission: Mission, tasks: Task[]): MissionReviewEvidence {
  const reasons: string[] = [];
  const authorAgentId = findImplementationAuthor(tasks);
  const reviewTasks = tasks.filter(isReviewOrQaTask);
  const completedReview = reviewTasks.find((t) => TERMINAL_OK.has(t.status));
  const reviewerAgentId = completedReview?.assignedAgentId || null;

  const selfRisk = Boolean(mission.context?.selfReviewRisk);
  if (selfRisk) reasons.push('selfReviewRisk flag on mission');
  if (!authorAgentId) reasons.push('implementation author unknown');
  if (!completedReview) reasons.push('no completed QA/review task');
  if (completedReview && !reviewerAgentId) reasons.push('review task has no assignedAgentId');

  if (authorAgentId && reviewerAgentId && authorAgentId === reviewerAgentId) {
    reasons.push('reviewer equals implementation author');
  }

  const independentReviewClaimable =
    Boolean(completedReview) &&
    Boolean(reviewerAgentId) &&
    Boolean(authorAgentId) &&
    reviewerAgentId !== authorAgentId &&
    !selfRisk;

  if (independentReviewClaimable) {
    reasons.push('distinct author and reviewer with completed review task');
  }

  return { independentReviewClaimable, authorAgentId, reviewerAgentId, reasons };
}

export function deriveMissionProgress(mission: Mission, tasks: Task[]): MissionProgressReport {
  const effectiveStatus = computeEffectiveStatus(mission, tasks);
  const statusDrift = effectiveStatus !== mission.status;

  const blocking =
    tasks.find((t) => t.status === 'FAILED' || t.status === 'REJECTED') ||
    tasks.find((t) => t.status === 'WAITING_FOR_HUMAN') ||
    tasks.find((t) => t.status === 'BLOCKED') ||
    null;

  const pendingDownstreamTitles = tasks
    .filter(
      (t) =>
        !TERMINAL_OK.has(t.status) &&
        t.status !== 'FAILED' &&
        t.status !== 'REJECTED' &&
        t.status !== 'CANCELLED' &&
        (blocking ? t.id !== blocking.id : true)
    )
    .filter((t) => /phase 3|phase 4|verification|qa|review|delivery/i.test(t.title || ''))
    .map((t) => t.title);

  const suggestedActions: string[] = [];
  if (statusDrift) suggestedActions.push('POST /api/missions/:id/sync to align stored mission status');
  if (blocking?.status === 'FAILED' || blocking?.status === 'REJECTED') {
    suggestedActions.push('Inspect task logs and partial diff before POST .../rerun');
  }
  if (pendingDownstreamTitles.length > 0 && blocking) {
    suggestedActions.push('Downstream QA/review blocked until blocking task is resolved');
  }

  const interruption =
    blocking && (blocking.status === 'FAILED' || blocking.status === 'REJECTED')
      ? classifyTaskInterruption(blocking)
      : null;

  const review = assessReviewEvidence(mission, tasks);

  let actionableSummary = `Mission stored=${mission.status}, effective=${effectiveStatus}.`;
  if (blocking) {
    actionableSummary += ` Blocking: "${blocking.title}" (${blocking.status}).`;
  }
  if (interruption && interruption.kind !== 'UNKNOWN') {
    actionableSummary += ` Interruption: ${interruption.kind}.`;
  }
  if (!review.independentReviewClaimable) {
    actionableSummary += ' Independent review not verified.';
  }

  return {
    effectiveStatus,
    storedStatus: mission.status,
    statusDrift,
    blockingTaskId: blocking?.id || null,
    blockingTaskTitle: blocking?.title || null,
    pendingDownstreamTitles,
    suggestedActions,
    interruption,
    review,
    actionableSummary
  };
}

export async function buildPartialDiffPreview(params: {
  git: GitManager;
  mission: Mission;
  projectRepoPath: string;
  tasks: Task[];
  maxDiffChars?: number;
}): Promise<{
  files: string[];
  diffExcerpt: string;
  truncated: boolean;
}> {
  const maxDiffChars = params.maxDiffChars ?? 32_000;
  const override =
    typeof params.mission.context?.targetRepoPath === 'string'
      ? params.mission.context.targetRepoPath
      : undefined;
  const { repoPath, files } = collectMissionRevertFiles({
    mission: params.mission,
    tasks: params.tasks,
    projectRepoPath: params.projectRepoPath,
    overrideRepoPath: override
  });

  if (files.length === 0) {
    const full = await params.git.getDiff(repoPath, false);
    const excerpt = full.slice(0, maxDiffChars);
    return {
      files: [],
      diffExcerpt: excerpt,
      truncated: full.length > excerpt.length
    };
  }

  try {
    const pathArgs = files.slice(0, 48);
    const diff = await params.git.runGit(repoPath, ['diff', '--', ...pathArgs]);
    const excerpt = diff.slice(0, maxDiffChars);
    return { files: pathArgs, diffExcerpt: excerpt, truncated: diff.length > excerpt.length };
  } catch {
    const full = await params.git.getDiff(repoPath, false);
    const excerpt = full.slice(0, maxDiffChars);
    return { files, diffExcerpt: excerpt, truncated: full.length > excerpt.length };
  }
}