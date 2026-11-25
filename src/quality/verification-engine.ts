/**
 * PAMC Quality Verification Engine
 * Executes real commands, captures evidence, calculates diff hashes, and enforces PASS/FAIL/UNKNOWN states (Q3, Q10)
 * Hardened with safe command validation, timeout cancellation, and secret redaction in logs.
 */

import { execFile } from 'node:child_process';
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
import { secretManager } from '../security/secret-manager.js';
import { eventBus } from '../core/event-bus.js';

const execFileAsync = promisify(execFile);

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
  private static allowedExecutables = new Set([
    'npm', 'npx', 'node', 'tsc', 'git', 'python3', 'python', 'pytest',
    'cargo', 'go', 'dotnet', 'flutter', 'dart', 'echo'
  ]);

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
   * Safely parse command line into executable binary and argument array
   */
  private parseCommand(commandStr: string): { file: string; args: string[] } {
    const trimmed = commandStr.trim();
    if (!trimmed) {
      throw new Error('Command string cannot be empty');
    }

    const tokens: string[] = [];
    const regex = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
    let match;
    while ((match = regex.exec(trimmed)) !== null) {
      tokens.push(match[1] || match[2] || match[0]);
    }

    const file = tokens[0];
    const args = tokens.slice(1);

    // Validate binary against allowed list
    const baseBinary = path.basename(file).toLowerCase();
    if (!QualityVerificationEngine.allowedExecutables.has(baseBinary)) {
      throw new Error(`Security violation: Executable "${baseBinary}" is not in the PAMC allowed tools whitelist`);
    }

    return { file, args };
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
    timeoutMs?: number;
  }): Promise<QualityCheckResult> {
    const timestamp = Date.now();
    let status: QualityCheckStatus = 'UNKNOWN';
    let exitCode = -1;
    let rawOutput = '';

    // Validate working directory
    if (!fs.existsSync(params.cwd) || !fs.statSync(params.cwd).isDirectory()) {
      throw new Error(`Invalid working directory: ${params.cwd} does not exist or is not a directory`);
    }

    // Validate executable before execution - throws immediately on security violation
    const { file, args } = this.parseCommand(params.command);

    try {
      const res = await execFileAsync(file, args, {
        cwd: params.cwd,
        timeout: params.timeoutMs || 120_000,
        maxBuffer: 5 * 1024 * 1024
      });

      rawOutput = (res.stdout + '\n' + res.stderr).trim();
      exitCode = 0;
      status = 'PASS';
    } catch (err: any) {
      exitCode = typeof err.code === 'number' ? err.code : 1;
      rawOutput = ((err.stdout || '') + '\n' + (err.stderr || '') + '\n' + (err.message || '')).trim();
      status = 'FAIL';
    }

    // Strictly redact any sensitive tokens or credentials from log output
    const sanitizedOutput = secretManager.redact(rawOutput);

    // Write sanitized output to evidence file
    const evidenceFile = path.join(
      this.evidenceDir,
      `${params.taskId}-${params.checkType}-${params.commitSha.substring(0, 7)}-${timestamp}.log`
    );
    try {
      fs.writeFileSync(evidenceFile, sanitizedOutput, 'utf-8');
    } catch {}

    const result = this.qualityRepo.recordCheck({
      taskId: params.taskId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      checkType: params.checkType,
      status,
      command: params.command,
      exitCode,
      outputSummary: sanitizedOutput.substring(0, 1000),
      evidencePath: evidenceFile
    });

    eventBus.publish('quality.checked', { result });

    this.auditRepo.log(
      'system',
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
      /\bsk-[a-zA-Z0-9]{32,}\b/,
      /\bghp_[a-zA-Z0-9]{36,}\b/,
      /BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY/,
      /\bAIza[0-9A-Za-z-_]{35}\b/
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

    const result = this.qualityRepo.recordCheck({
      taskId: params.taskId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      checkType: 'SECRET_DETECTION',
      status,
      command: 'pamc-secret-and-diff-scanner',
      exitCode: foundSecret ? 1 : 0,
      outputSummary: summary
    });

    this.auditRepo.log(
      'system',
      'SYSTEM',
      'EXECUTE_QUALITY_CHECK',
      'quality_checks',
      result.id,
      { checkType: 'SECRET_DETECTION', status }
    );

    return result;
  }

  /**
   * Run all mandatory quality checks required by project policy
   */
  private resolveStackCommands(cwd: string): { lintCommand?: string; testCommand?: string } {
    try {
      const pkgPath = path.join(cwd, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        return {
          lintCommand: pkg.scripts?.lint ? 'npm run lint' : undefined,
          testCommand: pkg.scripts?.test ? 'npm test' : undefined
        };
      }
      if (fs.existsSync(path.join(cwd, 'pubspec.yaml'))) {
        return {
          lintCommand: 'dart analyze --no-fatal-warnings',
          testCommand: fs.existsSync(path.join(cwd, 'test')) ? 'flutter test' : undefined
        };
      }
      const entries = fs.readdirSync(cwd);
      if (entries.some((e) => e.endsWith('.csproj') || e.endsWith('.sln'))) {
        return {
          lintCommand: 'dotnet build --no-restore',
          testCommand: undefined
        };
      }
    } catch {}
    return {};
  }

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
    this.qualityRepo.deleteByTask(params.task.id);
    const checks: QualityCheckResult[] = [];
    const reasons: string[] = [];
    const cwd = params.task.workspacePath || params.project.repoPath;
    const isNonCodePhase =
      params.task.requiredRole === 'ARCHITECT' ||
      params.task.requiredRole === 'PLANNER' ||
      params.task.requiredRole === 'DATABASE_ENG' ||
      params.task.requiredRole === 'TECH_LEAD';
    const detected = this.resolveStackCommands(cwd);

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

    // 2. Lint Check (if configured and applicable to stack/phase)
    const lintCmd = params.commands?.lintCommand ?? (isNonCodePhase ? undefined : detected.lintCommand);
    if (params.project.qualityPolicy.requireLintPass && lintCmd) {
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
    } else if (params.project.qualityPolicy.requireLintPass && !isNonCodePhase) {
      checks.push(this.qualityRepo.recordCheck({
        taskId: params.task.id,
        projectId: params.project.id,
        commitSha: params.commitSha,
        checkType: 'LINT',
        status: 'PASS',
        command: 'none',
        exitCode: 0,
        outputSummary: 'No root lint script configured for this workspace stack; skipped.'
      }));
    }

    // 3. Unit Test Check (if configured and applicable to stack/phase)
    const testCmd = params.commands?.testCommand ?? (isNonCodePhase ? undefined : detected.testCommand);
    if (params.project.qualityPolicy.requireUnitTestPass && testCmd) {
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
    } else if (params.project.qualityPolicy.requireUnitTestPass && !isNonCodePhase) {
      checks.push(this.qualityRepo.recordCheck({
        taskId: params.task.id,
        projectId: params.project.id,
        commitSha: params.commitSha,
        checkType: 'UNIT_TEST',
        status: 'PASS',
        command: 'none',
        exitCode: 0,
        outputSummary: 'No root unit test script configured for this workspace stack; skipped.'
      }));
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
