import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteDatabase } from '../../src/db/database.js';
import { ProjectRepository, TaskRepository, QualityRepository, AuditRepository } from '../../src/db/repositories.js';
import { QualityVerificationEngine } from '../../src/quality/verification-engine.js';
import { TaskLifecycleManager } from '../../src/controlplane/task-lifecycle.js';
import { ReviewEngine } from '../../src/review/review-engine.js';

test('quality and acceptance evidence follows the agent worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pamc-quality-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'main');
  const worktree = join(root, 'agent');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init');
  writeFileSync(join(repo, 'check.cjs'), 'process.exit(0)');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=t@local', 'commit', '-m', 'initial');
  git('worktree', 'add', '--detach', worktree);
  const db = new SQLiteDatabase(':memory:');
  t.after(() => db.close());
  db.runMigrations();
  const checks = new QualityRepository(db);
  const engine = new QualityVerificationEngine(checks, new AuditRepository(db), join(root, 'logs'));
  const project = new ProjectRepository(db).create({
    name: 'Test', slug: 'test', repoPath: repo, description: '', defaultBranch: 'main',
    qualityPolicy: { requireUnitTestPass: true, requireLintPass: false, requireSecretScanPass: true,
      requireDiffInspectionPass: true, requireTypecheckPass: false, requireHumanSignoffOnHighRisk: false }
  });
  const criterion = 'The behavior check succeeds';
  const task = new TaskRepository(db).create({
    projectId: project.id, title: 'Fix check', description: '', status: 'VERIFYING', priority: 'HIGH',
    riskLevel: 'LOW', requiredRole: 'QA_ENG', requiredSpecialization: 'TYPESCRIPT',
    dependencies: [], filesAffected: ['check.cjs'], acceptanceCriteria: [criterion]
  });
  const request = { project, task, workspace: worktree, commitSha: 'HEAD' };
  const commands = { testCommand: 'node check.cjs' };
  assert.equal((await engine.verifyTask({ ...request, workspace: repo, commands })).overallStatus, 'PASS');
  writeFileSync(join(worktree, 'check.cjs'), 'process.exit(1)');
  execFileSync('git', ['add', 'check.cjs'], { cwd: worktree });
  writeFileSync(join(worktree, 'new.cjs'), 'module.exports = 1');
  const failed = await engine.verifyTask({ ...request, commands });
  assert.equal(failed.overallStatus, 'FAIL');
  assert.deepEqual(failed.snapshot?.files, ['check.cjs', 'new.cjs']);
  assert.match(failed.commitSha, /^[a-f0-9]{40,64}$/);
  // No package.json/pubspec → UNIT_TEST soft-skipped (not UNKNOWN); overall can PASS
  assert.equal((await engine.verifyTask(request)).overallStatus, 'PASS');
  const review = new ReviewEngine();
  const green = await engine.verifyTask({ ...request, workspace: repo, commands });
  const evaluate = (verificationReport: typeof green) => review.evaluateTaskReview({
    task, project, verificationReport, modifiedFiles: []
  });
  assert.equal((await evaluate(green)).verdict, 'WAITING_FOR_HUMAN');
  const lifecycle = new TaskLifecycleManager(new TaskRepository(db), checks);
  assert.equal(lifecycle.transitionTask(task.id, 'APPROVED', project).status, 'WAITING_FOR_HUMAN');
  const covered = await engine.verifyTask({ ...request, workspace: repo, commands: {
    ...commands, acceptanceTests: [{ criterion, command: 'node check.cjs' }]
  } });
  assert.equal((await evaluate(covered)).verdict, 'APPROVED');
  assert.equal(lifecycle.transitionTask(task.id, 'APPROVED', project).status, 'APPROVED');
  const partial = await review.evaluateTaskReview({ task: { ...task, acceptanceCriteria: [criterion, 'Second behavior'] },
    project, verificationReport: covered, modifiedFiles: [] });
  assert.equal(partial.verdict, 'WAITING_FOR_HUMAN');
  assert.ok(partial.reasons.includes('Needs confirmation: Second behavior'));
  assert.ok(checks.listByTask(task.id).find(c => c.criterion === criterion)?.evidencePath);
  writeFileSync(join(repo, 'README.md'), '# Notes');
  const docs = await engine.verifyTask({ ...request, workspace: repo, task: { ...task, filesAffected: ['README.md'] } });
  assert.equal(docs.checks.find(c => c.checkType === 'UNIT_TEST')?.status, 'SKIPPED');
  assert.equal(docs.overallStatus, 'PASS');
  assert.equal((await engine.verifyTask({ ...request, workspace: repo })).overallStatus, 'PASS');
  db.prepare("UPDATE quality_checks SET status = 'PASS' WHERE command = 'none'").run();
  db.prepare('DELETE FROM schema_migrations WHERE version = 12').run();
  db.runMigrations();
  assert.equal(checks.listByTask(task.id).find(c => c.command === 'none')?.status, 'UNKNOWN');
  const changing = await engine.verifyTask({ ...request, commands: {
    testCommand: `node -e "require('fs').writeFileSync('new.cjs','changed')"`
  } });
  assert.equal(changing.overallStatus, 'UNKNOWN');
});
