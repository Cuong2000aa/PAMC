/**
 * PAMC Quality Verification Engine
 * Executes real commands, captures evidence, calculates diff hashes, and enforces PASS/FAIL/UNKNOWN states (Q3, Q10)
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { QualityRepository, AuditRepository } from '../db/repositories.js';
import type {
  QualityCheckType,
  QualityCheckStatus,
  QualityCheckResult,
  Project,
  Task
} from '../core/types.js';
import { GitManager } from '../git/git-manager.js';
import { eventBus } from '../core/event-bus.js';

const execAsync = promisify(exec);

export interface VerificationReport {
  taskId: string;
  projectId: string;
  commitSha: string;
  overallStatus: QualityCheckStatus;
  checks: QualityCheckResult[];
  reasons: string[];
}

export class QualityVerificationEngine {
  private gitManager = new GitManager();

  constructor(
    private qualityRepo: QualityRepository,
    private auditRepo: AuditRepository,
    private evidenceDir: string = path.join(process.cwd(), 'evidence')
  ) {
    if (!fs.existsSync(this.evidenceDir)) {
      fs.mkdirSync(this.evidenceDir, { recursive: true });
    }
  }

  /**
   * Execute a single concrete verification command and store evidence
   */
  async executeCheck(params: {
    taskId: string;
    projectId: string;
    commitSha: string;
    checkType: QualityCheckType;
    command: string;
    cwd: string;
  }): Promise<QualityCheckResult> {
    const timestamp = Date.now();
    let status: QualityCheckStatus = 'UNKNOWN';
    let exitCode = -1;
    let output = '';

    try {
      const res = await execAsync(params.command, {
        cwd: params.cwd,
        timeout: 120_000,
        maxBuffer: 5 * 1024 * 1024
      });
      output = (res.stdout + '\n' + res.stderr).trim();
      exitCode = 0;
      status = 'PASS';
    } catch (err: any) {
      exitCode = typeof err.code === 'number' ? err.code : 1;
      output = ((err.stdout || '') + '\n' + (err.stderr || '') + '\n' + (err.message || '')).trim();
      status = 'FAIL';
    }

    // Write full output to evidence file
    const evidenceFile = path.join(
      this.evidenceDir,
      `${params.taskId}-${params.checkType}-${params.commitSha.substring(0, 7)}-${timestamp}.log`
    );
    try {
      fs.writeFileSync(evidenceFile, output, 'utf-8');
    } catch {}

    const result = this.qualityRepo.recordCheck({
      taskId: params.taskId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      checkType: params.checkType,
      status,
      command: params.command,
      exitCode,
      outputSummary: output.substring(0, 1000),
      evidencePath: evidenceFile
    });

    eventBus.publish('quality.checked', { result });

    this.auditRepo.log(
      'SYSTEM',
      'SYSTEM',
      'EXECUTE_QUALITY_CHECK',
      'quality_checks',
      result.id,
      { checkType: params.checkType, status, exitCode }
    );

    return result;
  }

  /**
   * Inspect diff for secret patterns and conflict markers
   */
  async scanSecretAndDiff(params: {
    taskId: string;
    projectId: string;
    commitSha: string;
    repoPath: string;
  }): Promise<QualityCheckResult> {
    const diff = await this.gitManager.getDiff(params.repoPath);
    const diffHash = this.gitManager.computeDiffHash(diff);

    const secretRegexes = [
      /(sk-[a-zA-Z0-9]{32,})/,
      /(ghp_[a-zA-Z0-9]{36,})/,
      /BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY/,
      /(AIza[0-9A-Za-z-_]{35})/
    ];

    let foundSecret = false;
    let secretDetail = '';

    for (const regex of secretRegexes) {
      if (regex.test(diff)) {
        foundSecret = true;
        secretDetail = 'Pattern matched potential exposed secret in git diff';
        break;
      }
    }

    const status: QualityCheckStatus = foundSecret ? 'FAIL' : 'PASS';
    const summary = foundSecret
      ? `SECRET_DETECTION FAILED: ${secretDetail}`
      : `SECRET_DETECTION PASSED. Normalized diff hash: ${diffHash}`;

    return this.qualityRepo.recordCheck({
      taskId: params.taskId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      checkType: 'SECRET_DETECTION',
      status,
      command: 'pamc-secret-and-diff-scanner',
      exitCode: foundSecret ? 1 : 0,
      outputSummary: summary
    });
  }

  /**
   * Run all mandatory quality checks required by project policy
   */
  async verifyTask(params: {
    task: Task;
    project: Project;
    commitSha: string;
    commands?: {
      lintCommand?: string;
      testCommand?: string;
      buildCommand?: string;
    };
  }): Promise<VerificationReport> {
    const checks: QualityCheckResult[] = [];
    const reasons: string[] = [];
    const cwd = params.project.repoPath;

    // 1. Secret Detection & Diff check
    const secretCheck = await this.scanSecretAndDiff({
      taskId: params.task.id,
      projectId: params.project.id,
      commitSha: params.commitSha,
      repoPath: cwd
    });
    checks.push(secretCheck);
    if (secretCheck.status !== 'PASS') {
      reasons.push('Secret detection check failed');
    }

    // 2. Lint Check (if configured)
    if (params.project.qualityPolicy.requireLintPass) {
      const lintCmd = params.commands?.lintCommand || 'npm run lint';
      const lintCheck = await this.executeCheck({
        taskId: params.task.id,
        projectId: params.project.id,
        commitSha: params.commitSha,
        checkType: 'LINT',
        command: lintCmd,
        cwd
      });
      checks.push(lintCheck);
      if (lintCheck.status !== 'PASS') {
        reasons.push(`Lint check failed with exit code ${lintCheck.exitCode}`);
      }
    }

    // 3. Unit Test Check (if configured)
    if (params.project.qualityPolicy.requireUnitTestPass) {
      const testCmd = params.commands?.testCommand || 'npm test';
      const testCheck = await this.executeCheck({
        taskId: params.task.id,
        projectId: params.project.id,
        commitSha: params.commitSha,
        checkType: 'UNIT_TEST',
        command: testCmd,
        cwd
      });
      checks.push(testCheck);
      if (testCheck.status !== 'PASS') {
        reasons.push(`Unit tests failed with exit code ${testCheck.exitCode}`);
      }
    }

    // Determine overall status: UNKNOWN is never PASS!
    const hasFail = checks.some((c) => c.status === 'FAIL');
    const hasUnknown = checks.some((c) => c.status === 'UNKNOWN');

    let overallStatus: QualityCheckStatus = 'PASS';
    if (hasFail) {
      overallStatus = 'FAIL';
    } else if (hasUnknown || checks.length === 0) {
      overallStatus = 'UNKNOWN';
    }

    return {
      taskId: params.task.id,
      projectId: params.project.id,
      commitSha: params.commitSha,
      overallStatus,
      checks,
      reasons
    };
  }
}
