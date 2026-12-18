/**
 * PAMC Project Scanner & Conventions Loader Unit Tests
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { scanProjectsDirectory, loadProjectConventions } from '../../src/planning/project-scanner.js';

describe('Unit Test: Project Scanner & Cursor Rules/Skills Loader', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-scan-test-'));

    // Project 1: Node/TS + Cursor rules & skills
    const projA = path.join(rootDir, 'alpha-api');
    fs.mkdirSync(path.join(projA, '.git'), { recursive: true });
    fs.writeFileSync(path.join(projA, '.git', 'HEAD'), 'ref: refs/heads/develop\n');
    fs.writeFileSync(path.join(projA, 'package.json'), '{"name":"alpha-api"}');
    fs.writeFileSync(path.join(projA, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(projA, '.cursorrules'), 'Always use strict TypeScript and repository pattern.');
    fs.mkdirSync(path.join(projA, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(projA, '.cursor', 'rules', 'api.mdc'), 'Validate all DTOs with Zod.');
    fs.mkdirSync(path.join(projA, '.cursor', 'skills', 'db-check'), { recursive: true });
    fs.writeFileSync(
      path.join(projA, '.cursor', 'skills', 'db-check', 'SKILL.md'),
      '---\nname: db-check\ndescription: Inspect PostgreSQL tables via DBeaver\n---\nInstructions...'
    );

    // Project 2: Nested workspace fixture (generic monorepo still supported by scanner)
    const projB = path.join(rootDir, 'beta-mobile');
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projB, 'pubspec.yaml'), 'name: beta_mobile\n');
    fs.writeFileSync(path.join(projB, 'beta.code-workspace'), '{"folders":[{"path":"."}]}');
    fs.mkdirSync(path.join(projB, 'PPApp'), { recursive: true });
    fs.writeFileSync(path.join(projB, 'PPApp', 'package.json'), '{"name":"pp-app"}');

    // Sibling mobile apps (canonical layout after split from Mobile_ACFC)
    for (const sibling of [
      { name: 'Mobile_ACFC', manifest: 'pubspec.yaml', body: 'name: acfc\n' },
      { name: 'dominos-app', manifest: 'pubspec.yaml', body: 'name: domino_mobile\n' },
      { name: 'PPApp', manifest: 'package.json', body: '{"name":"vfbspopeyesapp"}' }
    ]) {
      const dir = path.join(rootDir, sibling.name);
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(dir, sibling.manifest), sibling.body);
    }

    // Project 3: Umbrella multi-repo folder (like Delivery -> Common, Logistics)
    const delivery = path.join(rootDir, 'Delivery');
    fs.mkdirSync(path.join(delivery, 'Common', '.git'), { recursive: true });
    fs.writeFileSync(path.join(delivery, 'Common', '.git', 'HEAD'), 'ref: refs/heads/uat\n');
    fs.writeFileSync(path.join(delivery, 'Common', 'Common.csproj'), '<Project/>');
    fs.mkdirSync(path.join(delivery, 'Logistics', '.git'), { recursive: true });
    fs.writeFileSync(path.join(delivery, 'Logistics', '.git', 'HEAD'), 'ref: refs/heads/uat\n');
    fs.writeFileSync(path.join(delivery, 'Logistics', 'Logistics.csproj'), '<Project/>');
  });

  afterEach(() => {
    if (fs.existsSync(rootDir)) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('scans workspace folder and detects projects, umbrella groups, sub-apps, rules, and skills', () => {
    const projects = scanProjectsDirectory(rootDir);
    assert.equal(projects.length, 6);

    const alpha = projects.find((p) => p.name === 'alpha-api');
    assert.ok(alpha);
    assert.equal(alpha.defaultBranch, 'develop');
    assert.equal(alpha.hasGit, true);
    assert.ok(alpha.stacks.includes('Node.js'));
    assert.ok(alpha.stacks.includes('TypeScript'));
    assert.ok(alpha.ruleFiles.includes('.cursorrules'));
    assert.ok(alpha.ruleFiles.includes(path.join('.cursor', 'rules', 'api.mdc')));
    assert.equal(alpha.skillFiles.length, 1);

    const beta = projects.find((p) => p.name === 'beta-mobile');
    assert.ok(beta);
    assert.ok(beta.stacks.includes('Flutter/Dart'));
    assert.ok(beta.stacks.includes('Workspace'));
    assert.equal(beta.subProjects.length, 2);
    assert.deepEqual(beta.subProjects.map((s) => s.name), ['beta-mobile', 'PPApp']);

    // Sibling split: each app is its own top-level project (no nesting under Mobile_ACFC)
    const acfc = projects.find((p) => p.name === 'Mobile_ACFC');
    const domino = projects.find((p) => p.name === 'dominos-app');
    const popeyes = projects.find((p) => p.name === 'PPApp');
    assert.ok(acfc);
    assert.ok(domino);
    assert.ok(popeyes);
    assert.equal(acfc.subProjects.length, 0);
    assert.equal(domino.subProjects.length, 0);
    assert.equal(popeyes.subProjects.length, 0);
    assert.ok(acfc.stacks.includes('Flutter/Dart'));
    assert.ok(domino.stacks.includes('Flutter/Dart'));
    assert.ok(popeyes.stacks.includes('Node.js'));

    const delivery = projects.find((p) => p.name === 'Delivery');
    assert.ok(delivery);
    assert.equal(delivery.isMultiRepoGroup, true);
    assert.equal(delivery.subProjects.length, 2);
    assert.deepEqual(delivery.subProjects.map((s) => s.name), ['Common', 'Logistics']);
  });

  it('loads Cursor rules and skills into bounded agent prompt context', () => {
    const conventions = loadProjectConventions(path.join(rootDir, 'alpha-api'));
    assert.equal(conventions.ruleFiles.length, 2);
    assert.equal(conventions.skillFiles.length, 1);
    assert.ok(conventions.promptBlock.includes('Always use strict TypeScript'));
    assert.ok(conventions.promptBlock.includes('Validate all DTOs with Zod'));
    assert.ok(conventions.promptBlock.includes('db-check'));
    assert.ok(conventions.promptBlock.includes('Inspect PostgreSQL tables via DBeaver'));
  });

  it('prioritizes HARD/mandatory rules over soft docs when prompt budget is tight', () => {
    const proj = path.join(rootDir, 'hard-rules-app');
    fs.mkdirSync(path.join(proj, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"hard-rules-app"}');
    fs.writeFileSync(
      path.join(proj, '.cursor', 'rules', 'mandatory-development-workflow.mdc'),
      '---\nalwaysApply: true\n---\nMANDATORY: never code before plan approval. ' + 'HARD'.repeat(200)
    );
    fs.writeFileSync(
      path.join(proj, '.cursor', 'rules', 'style-guide-long.md'),
      'Soft style notes. ' + 'PADDING'.repeat(4000)
    );

    const conventions = loadProjectConventions(proj, 2500);
    assert.ok(conventions.promptBlock.includes('HARD Rule:'), 'hard rules must be labeled');
    assert.ok(
      conventions.promptBlock.includes('mandatory-development-workflow.mdc'),
      'mandatory workflow must survive tight budget'
    );
    assert.ok(
      conventions.promptBlock.includes('never code before plan approval'),
      'mandatory body must be present'
    );
  });

  it('loads isolated per-app context for ACFC, Dominos, and Popeyes without cross-contamination', () => {
    const acfcCtx = loadProjectConventions('/Users/it/Documents/Mobile_ACFC');
    assert.ok(acfcCtx.promptBlock.includes('1.0.80+462'));
    assert.ok(acfcCtx.promptBlock.includes('Payoo'));

    const dominoCtx = loadProjectConventions('/Users/it/Documents/dominos-app');
    assert.ok(dominoCtx.promptBlock.includes('PolicyConsentBox'));
    assert.ok(!dominoCtx.promptBlock.includes('Payoo'));

    const popeyesCtx = loadProjectConventions('/Users/it/Documents/PPApp');
    assert.ok(popeyesCtx.promptBlock.includes('/auth/deactivate'));
    assert.ok(!popeyesCtx.promptBlock.includes('PolicyConsentBox'));
  });
});
