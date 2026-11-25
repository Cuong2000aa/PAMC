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

    // Project 2: Flutter app
    const projB = path.join(rootDir, 'beta-mobile');
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projB, 'pubspec.yaml'), 'name: beta_mobile\n');
  });

  afterEach(() => {
    if (fs.existsSync(rootDir)) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('scans workspace folder and detects projects, branches, stacks, rules, and skills', () => {
    const projects = scanProjectsDirectory(rootDir);
    assert.equal(projects.length, 2);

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
});
