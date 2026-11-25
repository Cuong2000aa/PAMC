/**
 * PAMC IDE Session Watcher (Reverse Reader) Unit Tests
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { IdeSessionWatcher } from '../../src/planning/ide-session-watcher.js';
import type { Project } from '../../src/core/types.js';

describe('Unit Test: IDE Session Watcher (Antigravity & Cursor Reverse Reader)', () => {
  let tempDir: string;
  let brainDir: string;
  let cursorDbPath: string;
  let projects: Project[];

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-ide-watch-'));
    brainDir = path.join(tempDir, 'brain');
    cursorDbPath = path.join(tempDir, 'state.vscdb');

    // Mock Antigravity transcript.jsonl
    const agLogsDir = path.join(brainDir, 'ag-session-1', '.system_generated', 'logs');
    fs.mkdirSync(agLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Sửa API orders trong Delivery Logistics' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Đang kiểm tra...' })
      ].join('\n')
    );

    // Mock Cursor globalStorage state.vscdb
    const db = new DatabaseSync(cursorDbPath);
    db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
      'composerData:cur-comp-1',
      JSON.stringify({
        name: 'Fix Mobile_ACFC PPApp login',
        createdAt: 1700000000000,
        lastUpdatedAt: 1700000010000,
        fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 1 }]
      })
    );
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
      'bubbleId:cur-comp-1:b1',
      JSON.stringify({ type: 1, text: 'Kiểm tra màn hình login trong Mobile_ACFC PPApp' })
    );
    db.close();

    projects = [
      {
        id: 'proj-delivery',
        name: 'Delivery',
        slug: 'delivery',
        description: '',
        repoPath: '/Users/it/Documents/Delivery',
        defaultBranch: 'uat',
        qualityPolicy: {} as any,
        createdAt: 0,
        updatedAt: 0
      },
      {
        id: 'proj-mobile',
        name: 'Mobile_ACFC',
        slug: 'mobile-acfc',
        description: '',
        repoPath: '/Users/it/Documents/Mobile_ACFC',
        defaultBranch: 'feature/reward',
        qualityPolicy: {} as any,
        createdAt: 0,
        updatedAt: 0
      }
    ];
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('reads Antigravity transcript.jsonl sessions and matches PAMC project', () => {
    const watcher = new IdeSessionWatcher({ antigravityBrainDir: brainDir, cursorGlobalDbPath: cursorDbPath });
    const sessions = watcher.scanAntigravitySessions(projects, 10);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].provider, 'antigravity');
    assert.equal(sessions[0].sessionId, 'ag-session-1');
    assert.equal(sessions[0].matchedProjectId, 'proj-delivery');
    assert.equal(sessions[0].messageCount, 2);
  });

  it('reads Cursor globalStorage SQLite composer sessions and matches PAMC project', () => {
    const watcher = new IdeSessionWatcher({ antigravityBrainDir: brainDir, cursorGlobalDbPath: cursorDbPath });
    const sessions = watcher.scanCursorSessions(projects, 10);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].provider, 'cursor');
    assert.equal(sessions[0].sessionId, 'cur-comp-1');
    assert.equal(sessions[0].matchedProjectId, 'proj-mobile');
    assert.ok(sessions[0].firstPrompt.includes('Mobile_ACFC'));
  });
});
