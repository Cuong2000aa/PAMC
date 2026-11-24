import test from 'node:test';
import assert from 'node:assert';
import { SQLiteDatabase } from '../src/db/database.js';
import {
  ProjectRepository,
  TaskRepository,
  AgentRepository,
  WorkspaceLockRepository,
  QualityRepository
} from '../src/db/repositories.js';

test('SQLiteDatabase migrations and ProjectRepository CRUD', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const project = projectRepo.create({
    name: 'PAMC Core',
    slug: 'pamc-core',
    description: 'Mission Control Engine',
    repoPath: '/tmp/pamc-core',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: true,
      requireTypecheckPass: true,
      requireUnitTestPass: true,
      requireSecretScanPass: true,
      requireDiffInspectionPass: true,
      requireHumanSignoffOnHighRisk: true
    }
  });

  assert.ok(project.id);
  assert.strictEqual(project.slug, 'pamc-core');

  const fetched = projectRepo.findById(project.id);
  assert.ok(fetched);
  assert.strictEqual(fetched?.name, 'PAMC Core');
  assert.strictEqual(fetched?.qualityPolicy.requireLintPass, true);

  db.close();
});

test('TaskRepository atomic lease claiming and mutual exclusion', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const agentRepo = new AgentRepository(db);

  // Register agents
  const agent1 = agentRepo.register({
    id: 'agent-001',
    name: 'Antigravity Architect',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    role: 'BACKEND_DEV',
    specializations: ['TYPESCRIPT', 'NODEJS'],
    capabilities: ['fs', 'terminal', 'git'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const agent2 = agentRepo.register({
    id: 'agent-002',
    name: 'Cursor Assistant',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'BACKEND_DEV',
    specializations: ['TYPESCRIPT'],
    capabilities: ['mcp_tools'],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const project = projectRepo.create({
    name: 'Test Project',
    slug: 'test-project',
    description: '',
    repoPath: '/tmp/test',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const task = taskRepo.create({
    projectId: project.id,
    title: 'Implement Auth Adapter',
    description: 'Add Cursor adapter',
    status: 'READY',
    priority: 'HIGH',
    riskLevel: 'MEDIUM',
    requiredRole: 'BACKEND_DEV',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: ['Pass tests'],
    filesAffected: ['src/adapters/cursor.ts']
  });

  // Agent 1 claims task atomically
  const claim1 = taskRepo.claimTaskAtomic(task.id, agent1.id, 5000);
  assert.strictEqual(claim1.success, true);
  assert.ok(claim1.leaseToken);
  assert.strictEqual(claim1.task?.status, 'ASSIGNED');
  assert.strictEqual(claim1.task?.assignedAgentId, 'agent-001');

  // Agent 2 attempts to claim same task concurrently -> MUST BE REJECTED
  const claim2 = taskRepo.claimTaskAtomic(task.id, agent2.id, 5000);
  assert.strictEqual(claim2.success, false, 'Agent 2 must not be able to claim exclusive task');

  // Agent 1 renews lease
  const renewed = taskRepo.renewLease(task.id, claim1.leaseToken!, 10000);
  assert.strictEqual(renewed, true);

  // Agent 2 attempts renewal with fake token -> Rejected
  const fakeRenew = taskRepo.renewLease(task.id, 'invalid-token', 10000);
  assert.strictEqual(fakeRenew, false);

  db.close();
});

test('WorkspaceLockRepository mutual exclusion on shared files', () => {
  const db = new SQLiteDatabase(':memory:');
  db.runMigrations();

  const projectRepo = new ProjectRepository(db);
  const taskRepo = new TaskRepository(db);
  const agentRepo = new AgentRepository(db);
  const lockRepo = new WorkspaceLockRepository(db);

  const project = projectRepo.create({
    name: 'Lock Test Project',
    slug: 'lock-test',
    description: '',
    repoPath: '/tmp/lock-test',
    defaultBranch: 'main',
    qualityPolicy: {
      requireLintPass: false,
      requireTypecheckPass: false,
      requireUnitTestPass: false,
      requireSecretScanPass: false,
      requireDiffInspectionPass: false,
      requireHumanSignoffOnHighRisk: false
    }
  });

  const agent1 = agentRepo.register({
    id: 'agent-101',
    name: 'Agent 1',
    provider: 'antigravity',
    runtime: 'acp',
    ideAssociation: 'antigravity',
    role: 'BACKEND_DEV',
    specializations: ['TYPESCRIPT'],
    capabilities: [],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const agent2 = agentRepo.register({
    id: 'agent-102',
    name: 'Agent 2',
    provider: 'cursor',
    runtime: 'mcp',
    ideAssociation: 'cursor',
    role: 'FRONTEND_DEV',
    specializations: ['REACT'],
    capabilities: [],
    status: 'IDLE',
    permissionPolicy: 'standard',
    lastHeartbeat: Date.now()
  });

  const task1 = taskRepo.create({
    projectId: project.id,
    title: 'Task 1',
    description: '',
    status: 'IN_PROGRESS',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'BACKEND_DEV',
    requiredSpecialization: 'TYPESCRIPT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: ['src/controlplane/dispatcher.ts']
  });

  const task2 = taskRepo.create({
    projectId: project.id,
    title: 'Task 2',
    description: '',
    status: 'IN_PROGRESS',
    priority: 'MEDIUM',
    riskLevel: 'LOW',
    requiredRole: 'FRONTEND_DEV',
    requiredSpecialization: 'REACT',
    dependencies: [],
    acceptanceCriteria: [],
    filesAffected: ['src/controlplane/dispatcher.ts']
  });

  const targetFile = 'src/controlplane/dispatcher.ts';

  // Agent 1 acquires exclusive file lock
  const lock1 = lockRepo.acquireLock(targetFile, agent1.id, task1.id, project.id, 10000);
  assert.strictEqual(lock1.success, true);
  assert.strictEqual(lock1.holderAgentId, agent1.id);

  // Agent 2 attempts to modify same file concurrently -> BLOCKED
  const lock2 = lockRepo.acquireLock(targetFile, agent2.id, task2.id, project.id, 10000);
  assert.strictEqual(lock2.success, false);
  assert.strictEqual(lock2.holderAgentId, agent1.id);

  // Agent 1 releases lock
  const released = lockRepo.releaseLock(targetFile, agent1.id);
  assert.strictEqual(released, true);

  // Now Agent 2 can acquire lock
  const lock3 = lockRepo.acquireLock(targetFile, agent2.id, task2.id, project.id, 10000);
  assert.strictEqual(lock3.success, true);
  assert.strictEqual(lock3.holderAgentId, agent2.id);

  db.close();
});
