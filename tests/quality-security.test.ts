import test from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import { SQLiteDatabase } from '../src/db/database.js';
import { QualityRepository, AuditRepository, ProjectRepository, TaskRepository } from '../src/db/repositories.js';
import { QualityVerificationEngine } from '../src/quality/verification-engine.js';
import { RBACManager } from '../src/security/auth.js';
import { SecretManager } from '../src/security/secret-manager.js';
import { DatabasePolicyGuard, DatabasePolicyViolationError } from '../src/security/db-policy.js';

test('QualityVerificationEngine executes concrete checks and stores evidence', async () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const qualityRepo = new QualityRepository(db);
  const auditRepo = new AuditRepository(db);
  const engine = new QualityVerificationEngine(qualityRepo, auditRepo);

  const project = projectRepo.create({
    name: 'Quality Project',
    slug: 'quality-proj',
    description: '',
    repoPath: process.cwd(),
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: true,
      requireTypecheckPass: false,
      requireUnitTestPass: true,
      requireSecretScanPass: true,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const task = taskRepo.create({
    projectId: project.id,
    title: 'Verification Target',
    description: '',
    status: 'IN_PROGRESS',
    priority: 'HIGH',
    riskLevel: 'LOW',
    requiredRole: 'QA_ENG',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: []
  });

  // 1. Run a real passing command: `node -e "process.exit(0)"`
  const passCheck = await engine.executeCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'commit-sha-1234567',
    checkType: 'UNIT_TEST',
    command: 'node -e "console.log(\'10 unit tests passed\'); process.exit(0);"',
    cwd: process.cwd()
  });

  assert.strictEqual(passCheck.status, 'PASS');
  assert.strictEqual(passCheck.exitCode, 0);
  assert.ok(passCheck.outputSummary.includes('10 unit tests passed'));
  assert.ok(passCheck.evidencePath);
  assert.ok(fs.existsSync(passCheck.evidencePath!));

  // 2. Run a failing command: `node -e "process.exit(2)"`
  const failCheck = await engine.executeCheck({
    taskId: task.id,
    projectId: project.id,
    commitSha: 'commit-sha-1234567',
    checkType: 'LINT',
    command: 'node -e "console.error(\'SyntaxError\'); process.exit(2);"',
    cwd: process.cwd()
  });

  assert.strictEqual(failCheck.status, 'FAIL');
  assert.strictEqual(failCheck.exitCode, 2);

  // Clean up evidence files
  if (passCheck.evidencePath && fs.existsSync(passCheck.evidencePath)) {
    fs.unlinkSync(passCheck.evidencePath);
  }
  if (failCheck.evidencePath && fs.existsSync(failCheck.evidencePath)) {
    fs.unlinkSync(failCheck.evidencePath);
  }

  db.close();
});

test('RBACManager enforces role boundaries', () => {
  // Admin has wildcard access
  assert.strictEqual(RBACManager.hasPermission('admin', 'system:delete'), true);
  assert.strictEqual(RBACManager.hasPermission('admin', 'task:create'), true);

  // Operator has operational access, but no system admin
  assert.strictEqual(RBACManager.hasPermission('operator', 'task:create'), true);
  assert.strictEqual(RBACManager.hasPermission('operator', 'quality:execute'), true);
  assert.strictEqual(RBACManager.hasPermission('operator', 'system:reconfigure'), false);

  // Viewer has read-only access
  assert.strictEqual(RBACManager.hasPermission('viewer', 'task:read'), true);
  assert.strictEqual(RBACManager.hasPermission('viewer', 'task:create'), false);
  assert.strictEqual(RBACManager.hasPermission('viewer', 'git:push'), false);

  assert.throws(() => {
    RBACManager.assertPermission('viewer', 'task:create');
  });
});

test('SecretManager automatically redacts sensitive credentials from prompts and logs', async () => {
  const secretMgr = new SecretManager();

  await secretMgr.setSecret('ANTHROPIC_KEY', 'sk-ant-api03-abcdef12345678901234567890');

  const textWithSecrets = `
    Connecting to provider with key sk-ant-api03-abcdef12345678901234567890.
    GitHub token: ghp_111122223333444455556666777788889999.
    Done.
  `;

  const redacted = secretMgr.redact(textWithSecrets);

  assert.ok(!redacted.includes('sk-ant-api03-abcdef12345678901234567890'));
  assert.ok(!redacted.includes('ghp_111122223333444455556666777788889999'));
  assert.ok(redacted.includes('[REDACTED_API_KEY]') || redacted.includes('[REDACTED_PAMC_SECRET]'));
  assert.ok(redacted.includes('[REDACTED_GITHUB_TOKEN]'));
});

test('DatabasePolicyGuard enforces production write restrictions and viewer read-only policy (Q14)', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const auditRepo = new AuditRepository(db);
  const policyGuard = new DatabasePolicyGuard(auditRepo);

  // 1. Viewer cannot execute INSERT or UPDATE
  assert.throws(() => {
    policyGuard.assertQueryAllowed('INSERT INTO tasks (title) VALUES ("Hacked")', 'viewer', 'development');
  }, DatabasePolicyViolationError);

  // 2. Viewer can execute SELECT
  assert.doesNotThrow(() => {
    policyGuard.assertQueryAllowed('SELECT * FROM tasks;', 'viewer', 'development');
  });

  // 3. Operator in production cannot mutate database by default without admin role
  assert.throws(() => {
    policyGuard.assertQueryAllowed('UPDATE projects SET name = "Changed";', 'operator', 'production');
  }, DatabasePolicyViolationError);

  // 4. Admin can execute mutations in production
  assert.doesNotThrow(() => {
    policyGuard.assertQueryAllowed('UPDATE projects SET name = "Changed";', 'admin', 'production');
  });

  db.close();
});
