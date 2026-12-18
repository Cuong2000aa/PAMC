import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildArtifactKeyPrefix,
  createPresignedGetUrl,
  getTaskEvidenceDir,
  pruneLocalEvidence,
  type S3ArtifactConfig
} from '../../src/storage/artifact-store.js';

describe('ArtifactStore (Cloudflare R2 / S3 + Local TTL)', () => {
  it('generates deterministic AWS SigV4 presigned GET URLs for private R2 buckets', () => {
    const cfg: S3ArtifactConfig = {
      endpoint: 'https://example-account.r2.cloudflarestorage.com',
      bucket: 'pamc-artifacts',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      region: 'auto'
    };
    const fixedDate = new Date('2026-11-30T02:00:00.000Z');
    const url = createPresignedGetUrl(cfg, 'evidence/2026-11-30/qc-ios.png', 3600, fixedDate);
    assert.ok(url.startsWith('https://example-account.r2.cloudflarestorage.com/pamc-artifacts/evidence/2026-11-30/qc-ios.png?'));
    assert.ok(url.includes('X-Amz-Algorithm=AWS4-HMAC-SHA256'));
    assert.ok(url.includes('X-Amz-Expires=3600'));
    assert.ok(url.includes('X-Amz-Signature='));
  });

  it('prunes local evidence files older than ttlDays and keeps recent files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pamc-evidence-test-'));
    try {
      const oldFile = path.join(tmpDir, 'old-qc.png');
      const newFile = path.join(tmpDir, 'new-qc.png');
      fs.writeFileSync(oldFile, Buffer.from('old-data'));
      fs.writeFileSync(newFile, Buffer.from('new-data'));

      const now = Date.now();
      const fiveDaysAgo = new Date(now - 5 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldFile, fiveDaysAgo, fiveDaysAgo);

      const res = pruneLocalEvidence(tmpDir, 3, now);
      assert.equal(res.deletedFiles, 1);
      assert.equal(res.freedBytes, 8);
      assert.equal(fs.existsSync(oldFile), false);
      assert.equal(fs.existsSync(newFile), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds isolated per-project, per-mission, and per-task R2 keys and local dirs', () => {
    const keyPrefix = buildArtifactKeyPrefix({
      projectId: 'proj_acfc_123456',
      projectName: 'Mobile ACFC',
      missionId: 'mis_99',
      taskId: 'task_qc_01'
    });
    assert.equal(keyPrefix, 'projects/mobile-acfc-proj_acfc_12/missions/mis_99/tasks/task_qc_01');

    const localDir = getTaskEvidenceDir('/tmp/evidence', {
      projectId: 'proj_acfc_123456',
      taskId: 'task_qc_01'
    });
    assert.ok(localDir.endsWith(path.join('evidence', 'proj_acfc_123456', 'task_qc_01')));
  });
});
