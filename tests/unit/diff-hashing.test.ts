/**
 * PAMC Diff Hashing & Secret Redaction Unit Tests
 * Verifies SHA-256 diff hash determinism and regex-based secret scrubbing.
 */

import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { GitManager } from '../../src/git/git-manager.js';
import { SecretManager } from '../../src/security/secret-manager.js';

describe('Unit Test: Diff Hashing & Secret Redaction', () => {
  const git = new GitManager();
  const secretMgr = new SecretManager();

  test('Diff hash computation is deterministic and immune to whitespace noise', () => {
    const diffA = '--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,3 +1,4 @@\n+const token = "secure";\n';
    const diffB = '--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,3 +1,4 @@\n+const token = "secure";\n';
    const diffC = '--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,3 +1,4 @@\n+const token = "insecure";\n';

    const hashA = git.computeDiffHash(diffA);
    const hashB = git.computeDiffHash(diffB);
    const hashC = git.computeDiffHash(diffC);

    assert.equal(hashA, hashB, 'Identical diffs must yield identical SHA-256 hashes');
    assert.notEqual(hashA, hashC, 'Different diffs must yield different hashes');
    assert.match(hashA, /^[a-f0-9]{64}$/, 'Diff hash must be 64-character hex');
  });

  test('SecretManager redacts known API keys, tokens, and private keys from prompts and output', () => {
    const sensitiveText = `
      Connecting to OpenAI with sk-1234567890abcdef1234567890abcdef1234567890
      GitHub token: ghp_1234567890abcdefghijklmnopqrstuvwxyz
      Google API Key: AIzaSyA1234567890abcdefghijklmnopqrst
      -----BEGIN RSA PRIVATE KEY-----
      MIIEowIBAAKCAQEA0Y1234567890abcdef...
      -----END RSA PRIVATE KEY-----
    `;

    const redacted = secretMgr.redact(sensitiveText);

    assert.ok(!redacted.includes('sk-1234567890abcdef'));
    assert.ok(redacted.includes('[REDACTED_API_KEY]'));

    assert.ok(!redacted.includes('ghp_1234567890'));
    assert.ok(redacted.includes('[REDACTED_GITHUB_TOKEN]'));

    assert.ok(!redacted.includes('AIzaSyA'));
    assert.ok(redacted.includes('[REDACTED_GOOGLE_KEY]'));

    assert.ok(!redacted.includes('MIIEowIBAAKCAQEA'));
    assert.ok(redacted.includes('[REDACTED_PRIVATE_KEY]'));
  });
});
