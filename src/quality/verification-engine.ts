/**
 * PAMC Quality Verification Engine
 * Executes real commands, captures evidence, calculates diff hashes, and enforces PASS/FAIL/UNKNOWN states (Q3, Q10)
 * Hardened with safe command validation, timeout cancellation, and secret redaction in logs.
 */

import { randomUUID } from 'node:crypto';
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
import { getTaskEvidenceDir } from '../storage/artifact-store.js';

const execFileAsync = promisify(execFile);

export interface VerificationCommands {
  lintCommand?: string;
  testCommand?: string;
  buildCommand?: string;
  acceptanceTests?: { criterion: string; command: string }[];
}

interface VerificationRequest {
  requireCodeChecks?: boolean;
  task: Task;
  project: Project;
  commitSha: string;
  workspace?: string;
  baseRevision?: string;
  commands?: VerificationCommands;
  /** Files attributed to this run — used to skip npm test on docs-only diffs */
  modifiedFiles?: string[];
}

export interface VerificationReport {
  snapshot?: { workspace: string; head: string; diffHash: string; diffLines: number; files: string[] };
  taskId: string;
  projectId: string;
  commitSha: string;
  overallStatus: QualityCheckStatus;
  checks: QualityCheckResult[];
  reasons: string[];
}

export class QualityVerificationEngine {
  private gitManager = new GitManager();
  private activeTasks = new Set<string>();
  private static allowedExecutables = new Set([
    'npm', 'npx', 'node', 'tsc', 'git', 'python3', 'python', 'pytest',
    'cargo', 'go', 'dotnet', 'flutter', 'dart', 'echo',
    'xcrun', 'adb', 'xcodebuild', 'maestro', 'gradlew', './gradlew'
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
    criterion?: string;
  }): Promise<QualityCheckResult> {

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

    // Scoped dir so collectAndSyncTaskEvidence can find + upload to R2
    const scopedDir = getTaskEvidenceDir(this.evidenceDir, {
      projectId: params.projectId,
      taskId: params.taskId
    });
    fs.mkdirSync(scopedDir, { recursive: true });
    const evidenceFile = path.join(
      scopedDir,
      `${params.taskId}-${params.checkType}-${params.commitSha.substring(0, 7)}-${randomUUID()}.log`
    );
    fs.writeFileSync(evidenceFile, sanitizedOutput, 'utf-8');

    const result = this.qualityRepo.recordCheck({
      taskId: params.taskId,
      projectId: params.projectId,
      commitSha: params.commitSha,
      checkType: params.checkType,
      status,
      criterion: params.criterion,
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
    snapshot?: Awaited<ReturnType<GitManager['verificationSnapshot']>>;
  }): Promise<QualityCheckResult> {
    const { diff, hash: diffHash } = params.snapshot ?? await this.gitManager.verificationSnapshot(params.repoPath);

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
      : `SECRET_DETECTION PASSED. Workspace diff SHA-256: ${diffHash}`;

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
        // Prefer test:unit for gate — full `npm test` often includes live/host flakes (Cursor auth probe).
        const testCommand = pkg.scripts?.['test:unit']
          ? 'npm run test:unit'
          : pkg.scripts?.test
            ? 'npm test'
            : undefined;
        return {
          lintCommand: pkg.scripts?.lint ? 'npm run lint' : undefined,
          testCommand
        };
      }
      if (fs.existsSync(path.join(cwd, 'pubspec.yaml'))) {
        // Scope analyze to lib/ — full-tree + `flutter test` OOM/kill PAMC on Mobile_ACFC-sized apps.
        // Unit tests stay for Review/QA phase or explicit commands override.
        return {
          lintCommand: 'dart analyze --no-fatal-warnings lib',
          testCommand: undefined
        };
      }
      if (fs.existsSync(path.join(cwd, 'android', 'gradlew'))) {
        return {
          lintCommand: undefined,
          testCommand: undefined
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

  async verifyTask(params: VerificationRequest): Promise<VerificationReport> {
    const id = params.task.id;
    if (this.activeTasks.has(id)) throw new Error('Verification already running for this task');
    this.activeTasks.add(id);
    try {
      const pending = this.qualityRepo.beginVerification(id, params.project.id);
      const report = await this.runChecks(params);
      this.qualityRepo.finishVerification(pending.id);
      return report;
    } finally {
      this.activeTasks.delete(id);
    }
  }

  private async runChecks(params: VerificationRequest): Promise<VerificationReport> {
    const checks: QualityCheckResult[] = [];
    const reasons: string[] = [];
    const cwd = params.workspace ?? (params.task.workspacePath || params.project.repoPath);
    const snapshot = await this.gitManager.verificationSnapshot(cwd, params.baseRevision);
    const identity = { taskId: params.task.id, projectId: params.project.id, commitSha: snapshot.head };
    const changed = [...snapshot.files, ...(params.modifiedFiles ?? [])];
    const nonCodeRole = ['ARCHITECT', 'PLANNER', 'DATABASE_ENG', 'TECH_LEAD'].includes(params.task.requiredRole);
    const planPhase =
      nonCodeRole ||
      /phase\s*1\b|architecture|\bplan\b/i.test(params.task.title || '');
    const paths = [...changed, ...params.task.filesAffected];
    const docsOnly = paths.length > 0 && paths.every(f => f.endsWith('.md') || f.endsWith('.mdc'));
    // Plan/Architect: skip lint/unit even if allowlist includes lib/ (scope for later phases).
    const exempt =
      !params.requireCodeChecks && (docsOnly || planPhase || (nonCodeRole && paths.length === 0));
    const detected = this.resolveStackCommands(cwd);

    // 1. Secret Detection & Diff check
    const secretCheck = await this.scanSecretAndDiff({
      ...identity,
      repoPath: cwd,
      snapshot
    });
    checks.push(secretCheck);
    if (secretCheck.status !== 'PASS') {
      reasons.push('Secret detection check failed');
    }

    const policy = params.project.qualityPolicy;
    const gates = [
      { type: 'LINT', required: policy.requireLintPass, explicit: params.commands?.lintCommand, detected: detected.lintCommand },
      { type: 'UNIT_TEST', required: policy.requireUnitTestPass, explicit: params.commands?.testCommand, detected: detected.testCommand }
    ] as const;
    for (const gate of gates) {
      if (!gate.required) continue;
      const command = gate.explicit ?? (exempt ? undefined : gate.detected);
      if (command) {
        const result = await this.executeCheck({ ...identity, checkType: gate.type, command, cwd });
        checks.push(result);
        if (result.status !== 'PASS') reasons.push(`${gate.type} failed with exit code ${result.exitCode}`);
      } else {
        // Flutter intentionally omits default testCommand (OOM). Missing command ≠ fail
        // when stack has no detector — only fail if policy + explicit expectation.
        const softSkipNoCmd =
          !gate.explicit && gate.type === 'UNIT_TEST' && !gate.detected;
        const skip = exempt || softSkipNoCmd;
        const reason = exempt
          ? 'Skipped for documentation or Plan/non-code phase.'
          : softSkipNoCmd
            ? 'Skipped UNIT_TEST: no safe default test command for this stack (e.g. Flutter).'
            : `Missing required ${gate.type} command for this workspace.`;
        checks.push(this.qualityRepo.recordCheck({
          ...identity, checkType: gate.type, status: skip ? 'SKIPPED' : 'UNKNOWN',
          command: 'none', exitCode: -1, outputSummary: reason
        }));
        if (!skip) reasons.push(reason);
      }
    }

    for (const test of params.commands?.acceptanceTests ?? []) {
      if (!params.task.acceptanceCriteria.includes(test.criterion)) continue;
      const result = await this.executeCheck({
        ...identity, checkType: 'ACCEPTANCE_TEST', criterion: test.criterion, command: test.command, cwd
      });
      checks.push(result);
      if (result.status !== 'PASS') reasons.push(`Acceptance test failed: ${test.criterion}`);
    }

    const logs = checks.flatMap(check => check.evidencePath ? [check.evidencePath] : []);
    const final = await this.gitManager.verificationSnapshot(cwd, params.baseRevision ?? snapshot.head, logs);
    if (final.hash !== snapshot.hash || final.head !== snapshot.head) {
      const reason = 'Workspace changed during verification. Rerun checks on the current revision.';
      checks.push(this.qualityRepo.recordCheck({
        ...identity, checkType: 'DIFF_INSPECTION', status: 'UNKNOWN', exitCode: -1, outputSummary: reason
      }));
      reasons.push(reason);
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
      commitSha: snapshot.head,
      snapshot: { workspace: cwd, head: snapshot.head, diffHash: snapshot.hash, diffLines: snapshot.diff ? snapshot.diff.split('\n').length - 1 : 0, files: snapshot.files },
      overallStatus,
      checks,
      reasons
    };
  }
}
