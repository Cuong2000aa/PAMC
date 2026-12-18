/**
 * PAMC Independent Review Engine (Section 10)
 * Evaluates risk-based review policies, checks requirements coverage,
 * validates scope compliance, and enforces human signoff gates for high-risk changes.
 */

import type { Task, Project, TaskRiskLevel } from '../core/types.js';
import type { VerificationReport } from '../quality/verification-engine.js';
import { WorkspaceManager } from '../workspace/workspace-manager.js';

export interface ReviewAssessment {
  taskId: string;
  verdict: 'APPROVED' | 'WAITING_FOR_HUMAN' | 'REJECTED';
  approved: boolean;
  requiresHumanSignoff: boolean;
  effectiveRiskLevel: TaskRiskLevel;
  riskScore: number; // 0 - 100
  reasons: string[];
  recommendations: string[];
  evaluatedAt: number;
}

export class ReviewEngine {
  constructor(private workspaceManager?: WorkspaceManager) {}

  /**
   * Determine effective risk level scaling with modified paths
   */
  assessEffectiveRisk(task: Task, modifiedFiles: string[]): TaskRiskLevel {
    const sensitivePatterns = [
      /security\//,
      /auth\./,
      /db\/schema/,
      /database\./,
      /credentials/,
      /secret/,
      /\.env/
    ];

    const touchesSensitivePaths = modifiedFiles.some((f) =>
      sensitivePatterns.some((pattern) => pattern.test(f))
    );

    if (touchesSensitivePaths) {
      if (task.riskLevel === 'LOW') return 'MEDIUM';
      if (task.riskLevel === 'MEDIUM') return 'HIGH';
      return 'CRITICAL';
    }

    return task.riskLevel;
  }

  /**
   * Independently evaluate task changes against requirements and policies (Section 10.3, 10.4)
   */
  async evaluateTaskReview(params: {
    task: Task;
    project: Project;
    verificationReport: VerificationReport;
    modifiedFiles: string[];
    diffContent?: string;
  }): Promise<ReviewAssessment> {
    const { task, project, verificationReport, modifiedFiles, diffContent } = params;
    const reasons: string[] = [];
    const recommendations: string[] = [];
    let riskScore = 10;

    const effectiveRisk = this.assessEffectiveRisk(task, modifiedFiles);

    // 1. Quality Gate Gatekeeper: Any FAIL or UNKNOWN strictly blocks review (Section 10.2)
    if (verificationReport.overallStatus === 'FAIL') {
      reasons.push(`Automated quality verification failed: ${verificationReport.reasons.join('; ')}`);
      return {
        taskId: task.id,
        verdict: 'REJECTED',
        approved: false,
        requiresHumanSignoff: false,
        effectiveRiskLevel: effectiveRisk,
        riskScore: 100,
        reasons,
        recommendations: ['Fix all failing quality checks (lint, unit tests, secret scanning) before requesting review'],
        evaluatedAt: Date.now()
      };
    }

    if (verificationReport.overallStatus !== 'PASS') {
      reasons.push('Quality check returned UNKNOWN status. Under PAMC policy Q3, UNKNOWN is never treated as PASS.');
      return {
        taskId: task.id,
        verdict: 'REJECTED',
        approved: false,
        requiresHumanSignoff: false,
        effectiveRiskLevel: effectiveRisk,
        riskScore: 90,
        reasons,
        recommendations: ['Rerun verification with executable tests to obtain a deterministic PASS'],
        evaluatedAt: Date.now()
      };
    }

    // 2. File Scope Gatekeeper: Enforce task boundary (Section 8)
    if (this.workspaceManager && task.filesAffected && task.filesAffected.length > 0) {
      const scopeCheck = this.workspaceManager.validateFileScope({
        filesAffected: task.filesAffected,
        scopePolicy: task.scopePolicy,
        modifiedFiles
      });

      if (!scopeCheck.valid) {
        reasons.push(`Modified files exceed task scope allowlist: ${scopeCheck.outOfScopeFiles.join(', ')}`);
        return {
          taskId: task.id,
          verdict: 'REJECTED',
          approved: false,
          requiresHumanSignoff: false,
          effectiveRiskLevel: effectiveRisk,
          riskScore: 85,
          reasons,
          recommendations: ['Revert changes to files outside the task scope or expand filesAffected with project approval'],
          evaluatedAt: Date.now()
        };
      }
    }

    // 3. Diff Size and Risk Scaling
    const diffLines = verificationReport.snapshot?.diffLines ?? (diffContent ?? '').split('\n').length;
    if (diffLines > 500) {
      riskScore += 30;
      recommendations.push('Large diff (>500 lines). Recommend breaking task into smaller incremental slices.');
    } else if (diffLines > 200) {
      riskScore += 15;
    }

    if (effectiveRisk === 'CRITICAL' || effectiveRisk === 'HIGH') {
      riskScore += 35;
    } else if (effectiveRisk === 'MEDIUM') {
      riskScore += 15;
    }

    // 4. Acceptance Criteria Verification
    const missing = task.acceptanceCriteria.filter(criterion => {
      const check = verificationReport.checks.find(c => c.taskId === task.id &&
        c.commitSha === verificationReport.commitSha && c.checkType === 'ACCEPTANCE_TEST' &&
        c.criterion === criterion && c.status === 'PASS' && c.evidencePath);
      reasons.push(check ? `Verified "${criterion}" with check ${check.id}.` : `Needs confirmation: ${criterion}`);
      return !check;
    });

    const requiresHumanSignoff = missing.length > 0 ||
      (effectiveRisk === 'HIGH' || effectiveRisk === 'CRITICAL') ||
      Boolean(project.qualityPolicy.requireHumanSignoffOnHighRisk && (task.riskLevel === 'HIGH' || task.riskLevel === 'EXTREME'));

    const verdict = requiresHumanSignoff ? 'WAITING_FOR_HUMAN' : 'APPROVED';
    const approved = !requiresHumanSignoff;

    if (requiresHumanSignoff && !missing.length) {
      reasons.push(`Human signoff required for ${effectiveRisk}-risk operation under project governance policy`);
    } else if (!requiresHumanSignoff) {
      reasons.push('Automated risk review completed successfully with applicable checks passed');
    }

    return {
      taskId: task.id,
      verdict,
      approved,
      requiresHumanSignoff,
      effectiveRiskLevel: effectiveRisk,
      riskScore: Math.min(100, riskScore),
      reasons,
      recommendations,
      evaluatedAt: Date.now()
    };
  }
}

export const reviewEngine = new ReviewEngine();
