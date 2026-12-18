/**
 * Cursor Desktop Composer → Project Chat sync (read-only state.vscdb)
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  composerMatchesProject,
  desktopComposerBridgeKey,
  exportComposerTurns,
  extractBubbleText,
  isInternalBubble,
  normalizeTrackedGitRepos,
  openCursorGlobalDb,
  syncDesktopComposerForProject
} from '../../src/memory/cursor-desktop-composer-sync.js';
import { SQLiteDatabase } from '../../src/db/database.js';
import { ProjectChatRepository, ProjectRepository } from '../../src/db/repositories.js';
import { getProjectMemory } from '../../src/memory/project-memory.js';
import type { Project } from '../../src/core/types.js';

const COMPOSER_ID = '15bc071a-0c3f-46e1-8f55-24c07a6934cd';

function seedFixtureDb(dbPath: string): void {
  const fixtureDir = path.join(process.cwd(), 'tests/fixtures/cursor-desktop-composer');
  const composer = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'composer-acfc.json'), 'utf8'));
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);');
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
    `composerData:${COMPOSER_ID}`,
    JSON.stringify(composer)
  );
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
    `bubbleId:${COMPOSER_ID}:b-user-1`,
    JSON.stringify({ type: 1, text: 'Hello from ACFC desktop' })
  );
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
    `bubbleId:${COMPOSER_ID}:b-tool-1`,
    JSON.stringify({ type: 3, toolCalls: [{ name: 'grep' }], text: 'tool output' })
  );
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
    `bubbleId:${COMPOSER_ID}:b-asst-1`,
    JSON.stringify({ type: 2, text: 'Assistant reply in desktop' })
  );
  db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
    `bubbleId:${COMPOSER_ID}:b-img-1`,
    JSON.stringify({ type: 1, images: [{ url: 'file:///x.png' }] })
  );
  db.close();
}

describe('Unit: cursor-desktop-composer-sync', () => {
  let cursorDbPath: string;
  let pamcDb: SQLiteDatabase;
  let projectRepo: ProjectRepository;
  let projectChatRepo: ProjectChatRepository;
  let project: Project;

  beforeEach(() => {
    cursorDbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-cur-db-')), 'state.vscdb');
    seedFixtureDb(cursorDbPath);
    pamcDb = new SQLiteDatabase(':memory:');
    pamcDb.runMigrations();
    projectRepo = new ProjectRepository(pamcDb);
    projectChatRepo = new ProjectChatRepository(pamcDb);
    project = projectRepo.create({
      name: 'Mobile_ACFC',
      slug: 'mobile-acfc',
      description: '',
      repoPath: '/Users/it/Documents/Mobile_ACFC',
      defaultBranch: 'develop',
      qualityPolicy: {} as any
    });
    const baseMem = getProjectMemory(projectRepo.findById(project.id)!);
    projectRepo.updateProjectMemory(project.id, {
      ...baseMem,
      cursorDesktopComposerId: COMPOSER_ID,
      cursorDesktopComposerName: 'ACFC App',
      cursorChatId: 'c57c76fe-6337-4f84-bdb1-3ec6e7777b12'
    });
    project = projectRepo.findById(project.id)!;
  });

  afterEach(() => {
    try {
      fs.rmSync(path.dirname(cursorDbPath), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    pamcDb.close();
  });

  it('normalizeTrackedGitRepos accepts strings and objects', () => {
    assert.deepEqual(normalizeTrackedGitRepos(['/a/b']), ['/a/b']);
    assert.deepEqual(normalizeTrackedGitRepos([{ path: '/x' }]), ['/x']);
  });

  it('composerMatchesProject respects trackedGitRepos', () => {
    assert.equal(
      composerMatchesProject({ trackedGitRepos: ['/Users/it/Documents/Mobile_ACFC'] }, '/Users/it/Documents/Mobile_ACFC'),
      true
    );
    assert.equal(
      composerMatchesProject({ trackedGitRepos: ['/Users/it/Documents/PPApp'] }, '/Users/it/Documents/Mobile_ACFC'),
      false
    );
    assert.equal(composerMatchesProject({}, '/Users/it/Documents/Mobile_ACFC'), true);
  });

  it('exportComposerTurns skips tool bubbles and mirrors user/assistant', () => {
    const db = openCursorGlobalDb(cursorDbPath)!;
    try {
      const turns = exportComposerTurns(db, COMPOSER_ID);
      assert.equal(turns.length, 3);
      assert.equal(turns[0].role, 'user');
      assert.equal(turns[0].text, 'Hello from ACFC desktop');
      assert.equal(turns[1].role, 'assistant');
      assert.equal(turns[2].text, '[image]');
    } finally {
      db.close();
    }
  });

  it('isInternalBubble filters tool type', () => {
    assert.equal(isInternalBubble({ type: 3 }, { type: 3, toolCalls: [{}] }), true);
    assert.equal(isInternalBubble({ type: 1 }, { type: 1, text: 'ok' }), false);
  });

  it('extractBubbleText maps image attachments', () => {
    assert.equal(extractBubbleText({ images: [{}] }), '[image]');
  });

  it('sync primes without inserting then mirrors new turns with dedupe', () => {
    const seen = new Set<string>();
    const prime = syncDesktopComposerForProject({
      project,
      composerId: COMPOSER_ID,
      projectChatRepo,
      projectRepo,
      seenKeys: seen,
      desktopPrimed: false,
      cursorDbPath
    });
    assert.equal(prime.added, 0);
    assert.equal(prime.desktopPrimed, true);
    assert.equal(projectChatRepo.listByProject(project.id, 50).length, 0);

    const again = syncDesktopComposerForProject({
      project,
      composerId: COMPOSER_ID,
      projectChatRepo,
      projectRepo,
      seenKeys: seen,
      desktopPrimed: true,
      cursorDbPath
    });
    assert.equal(again.added, 0);

    // Mutate fixture via writable handle — openCursorGlobalDb is read-only (Cursor state.vscdb)
    const db = new DatabaseSync(cursorDbPath);
    const composer = JSON.parse(
      (
        db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?;').get(`composerData:${COMPOSER_ID}`) as {
          value: string;
        }
      ).value
    );
    composer.fullConversationHeadersOnly.push({
      bubbleId: 'b-user-new',
      type: 1,
      createdAt: 1700000030000
    });
    db.prepare('UPDATE cursorDiskKV SET value = ? WHERE key = ?;').run(
      JSON.stringify(composer),
      `composerData:${COMPOSER_ID}`
    );
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?);').run(
      `bubbleId:${COMPOSER_ID}:b-user-new`,
      JSON.stringify({ type: 1, text: 'Brand new turn' })
    );
    db.close();

    const mirrored = syncDesktopComposerForProject({
      project,
      composerId: COMPOSER_ID,
      projectChatRepo,
      projectRepo,
      seenKeys: seen,
      desktopPrimed: true,
      cursorDbPath
    });
    assert.equal(mirrored.added, 1);
    const msgs = projectChatRepo.listByProject(project.id, 50);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, 'Brand new turn');
    assert.equal((msgs[0].metadata as any).bridgeKey, desktopComposerBridgeKey(COMPOSER_ID, 'b-user-new'));
    assert.equal(msgs[0].createdAt, 1700000030000);

    const mem = projectRepo.findById(project.id)!.projectMemory!;
    assert.equal(mem.cursorChatId, 'c57c76fe-6337-4f84-bdb1-3ec6e7777b12');
  });
});