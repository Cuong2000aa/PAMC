/**
 * PAMC Bitbucket Git & Jira Importer Unit Tests
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { GitManager } from '../../src/git/git-manager.js';
import { JiraImporter } from '../../src/planning/jira-importer.js';

describe('Unit Test: Bitbucket Git & Jira Importer', () => {
  let tempDir: string;
  let git: GitManager;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-bb-test-'));
    git = new GitManager();
    await git.runGit(tempDir, ['init', '-b', 'main']);
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('detects Bitbucket provider and parses dotted repo names like acfc.logistics.git', async () => {
    await git.runGit(tempDir, ['remote', 'add', 'origin', 'https://cuongnguyenchi1@bitbucket.org/acfc-it/acfc.logistics.git']);
    const provider = await git.detectProvider(tempDir);
    assert.equal(provider, 'bitbucket');

    const info = await git.getRemoteRepoInfo(tempDir);
    assert.deepEqual(info, { owner: 'acfc-it', repo: 'acfc.logistics' });
  });

  it('truthfully reports blocked when Bitbucket token is missing on PR creation or merge', async () => {
    await git.runGit(tempDir, ['remote', 'add', 'origin', 'git@bitbucket.org:acfc-it/acfc-mobile-app.git']);
    const prevToken = process.env.BITBUCKET_TOKEN;
    const prevUser = process.env.BITBUCKET_USERNAME;
    delete process.env.BITBUCKET_TOKEN;
    delete process.env.BITBUCKET_USERNAME;

    const prRes = await git.createPullRequest({
      repoPath: tempDir,
      title: 'Test Bitbucket PR',
      body: 'Body',
      head: 'feature/test',
      base: 'main'
    });
    assert.equal(prRes.success, false);
    assert.match(prRes.error || '', /Bitbucket PR blocked/i);

    const mergeRes = await git.mergePullRequest({
      repoPath: tempDir,
      prNumber: 155
    });
    assert.equal(mergeRes.success, false);
    assert.match(mergeRes.error || '', /Bitbucket merge blocked/i);

    if (prevToken) process.env.BITBUCKET_TOKEN = prevToken;
    if (prevUser) process.env.BITBUCKET_USERNAME = prevUser;
  });

  it('parses structured Jira JSON returned by Cursor MCP into a PAMC Mission payload', () => {
    const raw = `Here is the Jira ticket:\n\`\`\`json\n{"key":"NTSALES-6930","summary":"Upgrade Npgsql 8.0.3","description":"Fix CVE-2024-32655","acceptanceCriteria":["AC1: Build 0 errors","AC2: Tests pass"],"priority":"High","status":"In Progress"}\n\`\`\``;
    const issue = JiraImporter.parseCursorJiraResponse('NTSALES-6930', raw);

    assert.equal(issue.key, 'NTSALES-6930');
    assert.equal(issue.summary, 'Upgrade Npgsql 8.0.3');
    assert.equal(issue.priority, 'HIGH');
    assert.equal(issue.acceptanceCriteria.length, 2);
    assert.equal(issue.source, 'cursor-mcp');
  });
});
