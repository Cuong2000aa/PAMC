/**
 * Live E2E against /Users/it/Documents/PAMC_LIVE_SANDBOX
 * Anti = brain (architecture directive); Cursor = implementation (fix greeter).
 * NO mocks, NO writing greeter.js from this script.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SQLiteDatabase } from '../dist/src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  MissionRepository,
  AuditRepository,
  MissionDirectiveRepository,
  AgentRepository
} from '../dist/src/db/repositories.js';
import { MissionEngine } from '../dist/src/missions/mission-engine.js';
import { BrainService } from '../dist/src/brain/brain-service.js';
import { CursorAdapter } from '../dist/src/adapters/cursor.adapter.js';
import { AntigravityAdapter } from '../dist/src/adapters/antigravity.adapter.js';
import {
  getProjectMemory,
  harvestProjectMemoryBaseline,
  applyCursorMemoryWarm,
  refreshMemoryFreshness
} from '../dist/src/memory/project-memory.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAMC_ROOT = path.resolve(__dirname, '..');
const SANDBOX = process.env.PAMC_LIVE_SANDBOX || '/Users/it/Documents/PAMC_LIVE_SANDBOX';
const EVIDENCE = path.join(
  PAMC_ROOT,
  'evidence',
  `live-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}`
);

function writeEvidence(name, data) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  const p = path.join(EVIDENCE, name);
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return p;
}

async function runSandboxTests() {
  const { stdout, stderr } = await execFileAsync('npm', ['test'], {
    cwd: SANDBOX,
    timeout: 30_000
  }).catch((err) => ({ stdout: err.stdout || '', stderr: err.stderr || err.message, failed: true }));
  return { stdout: String(stdout || ''), stderr: String(stderr || ''), failed: !!arguments[0] };
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    sandbox: SANDBOX,
    steps: []
  };

  if (!fs.existsSync(SANDBOX)) {
    throw new Error(`Sandbox missing: ${SANDBOX}`);
  }

  // Baseline: test must FAIL before Cursor edits
  let preTest;
  try {
    await execFileAsync('npm', ['test'], { cwd: SANDBOX, timeout: 30_000 });
    preTest = { passed: true };
  } catch (err) {
    preTest = { passed: false, output: String(err.stdout || err.stderr || err.message).slice(0, 2000) };
  }
  report.steps.push({ step: 'pre_test', ...preTest });
  writeEvidence('01-pre-test.json', preTest);
  if (preTest.passed) {
    throw new Error('Sandbox test unexpectedly passed before Cursor — seed may be wrong');
  }

  // PAMC DB (ephemeral file under evidence)
  const dbPath = path.join(EVIDENCE, 'live.db');
  const db = new SQLiteDatabase(dbPath);
  db.runMigrations();
  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const missionRepo = new MissionRepository(db);
  const auditRepo = new AuditRepository(db);
  const directiveRepo = new MissionDirectiveRepository(db);
  const brain = new BrainService(directiveRepo, missionRepo);
  const missionEngine = new MissionEngine(missionRepo, taskRepo, projectRepo, auditRepo, brain);

  const project = projectRepo.create({
    name: 'PAMC Live Sandbox',
    slug: `live-sandbox-${Date.now()}`,
    description: 'Isolated repo for live Anti/Cursor E2E',
    repoPath: SANDBOX,
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: true,
      requireTypecheckPass: false,
      requireUnitTestPass: true,
      requireSecretScanPass: true,
      requireDiffInspectionPass: true,
      requireHumanSignoffOnHighRisk: false
    }
  });

  // Warm memory baseline (Cursor-owned deep notes simulated only via harvest + explicit warm call through adapter later)
  let memory = await harvestProjectMemoryBaseline(SANDBOX);
  memory = applyCursorMemoryWarm(
    memory,
    {
      architectureNotes:
        'Minimal Node ESM app: src/greeter.js exports greet(name). test/greeter.test.js asserts name appears in return value. Fix is to interpolate name in greet().',
      summary: 'greeter sandbox',
      gotchas: ['Do not rewrite package.json'],
      doNotTouch: ['package.json'],
      updatedBy: 'cursor'
    },
    SANDBOX
  );
  projectRepo.updateProjectMemory(project.id, memory);

  const { mission, tasks } = await missionEngine.createMission({
    projectId: project.id,
    title: 'Fix greeter to include name in greeting',
    description:
      'API/backend Node module: update src/greeter.js so greet(name) returns a string containing the name. Keep tests green. No UI.',
    priority: 'HIGH',
    riskLevel: 'LOW',
    acceptanceCriteria: ['npm test passes', 'greet("PAMC") includes PAMC']
  });

  const directive = brain.ensureActiveDirective({
    mission,
    tasks,
    memory: refreshMemoryFreshness(getProjectMemory(project), SANDBOX)
  });
  // Anti brain order: after warm, plan then implement
  brain.recordAntiOrder({
    missionId: mission.id,
    order: 'IMPLEMENT',
    rationale: 'Memory WARMED — Cursor must fix src/greeter.js so tests pass',
    targetTaskId: tasks.find((t) => /Phase 2|Solo|Implementation/i.test(t.title))?.id || tasks[0]?.id,
    createdBy: 'antigravity'
  });

  report.steps.push({
    step: 'mission_planned',
    missionId: mission.id,
    taskCount: tasks.length,
    roles: tasks.map((t) => t.requiredRole),
    brainDirective: directive,
    antiOrder: 'IMPLEMENT'
  });
  writeEvidence('02-mission.json', { mission, tasks, directive });

  // --- Antigravity real architecture turn (brain) ---
  const anti = new AntigravityAdapter({ useMockTransport: false });
  const ls = anti.discoverLanguageServer();
  process.env.ANTIGRAVITY_LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || ls.address;
  if (ls.csrfToken) process.env.ANTIGRAVITY_CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || ls.csrfToken;
  process.env.PAMC_ANTI_TIMEOUT_MS = process.env.PAMC_ANTI_TIMEOUT_MS || '300000';
  process.env.PAMC_ANTI_POLL_MS = process.env.PAMC_ANTI_POLL_MS || '4000';
  report.steps.push({ step: 'anti_ls_discovery', address: ls.address, hasCsrf: Boolean(ls.csrfToken) });
  let antiResult = { skipped: false };
  if (!anti.getBinaryPath()) {
    antiResult = { skipped: true, reason: 'agentapi binary not found' };
  } else {
    try {
      const session = await anti.createSession('agent-antigravity', SANDBOX);
      const handle = await anti.sendTask(session.sessionId, {
        taskId: tasks[0]?.id || 'arch-1',
        title: 'Architecture brief for greeter fix',
        prompt:
          'You are PAMC Chief of Staff. Review Project Memory: greeter.js must return name in string. Issue IMPLEMENT order for Cursor. Do not edit files yourself. Reply with a short plan and confirmation.',
        workspacePath: SANDBOX,
        filesAllowed: ['src/greeter.js']
      });
      const result = await anti.getResult(handle.executionId);
      antiResult = {
        skipped: false,
        status: handle.status,
        success: result.success,
        output: (result.output || '').slice(0, 4000),
        filesChanged: result.filesChanged || []
      };
      await anti.dispose();
    } catch (err) {
      antiResult = { skipped: false, error: err.message, status: 'FAILED' };
    }
  }
  report.steps.push({ step: 'antigravity_architecture', ...antiResult });
  writeEvidence('03-antigravity.json', antiResult);

  // --- Cursor real implementation ---
  const cursor = new CursorAdapter({ useMockTransport: false });
  let cursorResult = { skipped: false };
  if (!cursor.getBinaryPath()) {
    cursorResult = { skipped: true, reason: 'Cursor CLI not found' };
  } else {
    const auth = await cursor.checkAuthStatus();
    if (!auth.authenticated) {
      cursorResult = { skipped: true, reason: auth.reason || 'not authenticated' };
    } else {
      try {
        const before = fs.readFileSync(path.join(SANDBOX, 'src/greeter.js'), 'utf8');
        writeEvidence('04-greeter-before.js', before);
        const session = await cursor.createSession('agent-cursor', SANDBOX);
        const handle = await cursor.sendTask(session.sessionId, {
          taskId: tasks.find((t) => t.requiredRole !== 'ARCHITECT')?.id || 'impl-1',
          title: 'Fix greet() to include name',
          prompt: `PAMC IMPLEMENT order. Edit ONLY ${SANDBOX}/src/greeter.js so that greet(name) returns a string that includes the name argument (e.g. \`Hello, \${name}\`). Do not change tests. Keep ESM export.`,
          workspacePath: SANDBOX,
          filesAllowed: ['src/greeter.js']
        });
        const result = await cursor.getResult(handle.executionId);
        const after = fs.readFileSync(path.join(SANDBOX, 'src/greeter.js'), 'utf8');
        writeEvidence('05-greeter-after.js', after);
        cursorResult = {
          skipped: false,
          status: handle.status,
          success: result.success,
          filesChanged: result.filesChanged || [],
          greeterChanged: before !== after,
          output: (result.output || '').slice(0, 4000)
        };
        await cursor.dispose();
      } catch (err) {
        cursorResult = { skipped: false, error: err.message, status: 'FAILED' };
      }
    }
  }
  report.steps.push({ step: 'cursor_implement', ...cursorResult });
  writeEvidence('06-cursor.json', cursorResult);

  // PAMC verify: run sandbox tests
  let postTest;
  try {
    const { stdout, stderr } = await execFileAsync('npm', ['test'], { cwd: SANDBOX, timeout: 30_000 });
    postTest = { passed: true, stdout: String(stdout).slice(0, 2000), stderr: String(stderr).slice(0, 500) };
  } catch (err) {
    postTest = {
      passed: false,
      output: String(err.stdout || err.stderr || err.message).slice(0, 2000)
    };
  }
  report.steps.push({ step: 'pamc_verify_tests', ...postTest });
  writeEvidence('07-post-test.json', postTest);

  // Anti review (diff)
  let reviewResult = { skipped: true, reason: 'anti unavailable' };
  if (anti.getBinaryPath() && !antiResult.skipped) {
    try {
      const diff = await execFileAsync('git', ['diff', '--', 'src/greeter.js'], { cwd: SANDBOX });
      writeEvidence('08-diff.patch', String(diff.stdout || ''));
      const session = await anti.createSession('agent-antigravity', SANDBOX);
      const handle = await anti.sendTask(session.sessionId, {
        taskId: 'review-1',
        title: 'Review greeter diff',
        prompt: `Tech Lead review. Diff:\n${String(diff.stdout || '').slice(0, 3000)}\nApprove if greet includes name. Reply APPROVE or REJECT with reason.`,
        workspacePath: SANDBOX
      });
      const result = await anti.getResult(handle.executionId);
      reviewResult = { skipped: false, status: handle.status, output: (result.output || '').slice(0, 4000) };
      await anti.dispose();
    } catch (err) {
      reviewResult = { skipped: false, error: err.message };
    }
  }
  report.steps.push({ step: 'antigravity_review', ...reviewResult });
  writeEvidence('09-review.json', reviewResult);

  report.finishedAt = new Date().toISOString();
  report.ok =
    !preTest.passed &&
    cursorResult.greeterChanged === true &&
    cursorResult.status === 'COMPLETED' &&
    postTest.passed === true;

  writeEvidence('00-summary.json', report);
  console.log(JSON.stringify({ evidence: EVIDENCE, ok: report.ok, steps: report.steps.map((s) => s.step) }, null, 2));
  db.close();
  process.exit(report.ok ? 0 : 2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
