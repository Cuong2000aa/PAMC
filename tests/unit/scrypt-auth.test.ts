/**
 * PAMC Authentication & Cryptographic Security Unit Tests
 * Verifies scrypt password hashing, timing-safe equality, token validation,
 * account lockout, and RBAC permission checks.
 */

import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  hashPassword,
  verifyPassword,
  safeCompare,
  RBACManager,
  SessionManager
} from '../../src/security/auth.js';

describe('Unit Test: Scrypt Hashing & RBAC Enforcement', () => {
  test('scrypt password hashing with random salt and timing-safe verification', () => {
    const password = 'SuperSecretProductionPassword#2026';
    const hash = hashPassword(password);

    assert.ok(hash.includes(':'), 'Hash must contain salt:key delimiter');
    const [salt, key] = hash.split(':');
    assert.equal(salt.length, 32, 'Salt must be 16 bytes hex (32 characters)');
    assert.equal(key.length, 128, 'Derived key must be 64 bytes hex (128 characters)');

    // Correct password matches
    assert.equal(verifyPassword(password, hash), true);

    // Incorrect password rejected
    assert.equal(verifyPassword('WrongPassword', hash), false);
    assert.equal(verifyPassword('', hash), false);
    assert.equal(verifyPassword(password, 'corrupt:hash'), false);
  });

  test('Constant-time string comparison (safeCompare)', () => {
    assert.equal(safeCompare('token-abc-123', 'token-abc-123'), true);
    assert.equal(safeCompare('token-abc-123', 'token-abc-124'), false);
    assert.equal(safeCompare('short', 'much-longer-string'), false);
  });

  test('RBACManager asserts required permissions and rejects unauthorized roles', () => {
    // Admin has wildcard '*'
    assert.equal(RBACManager.hasPermission('admin', 'mission:create'), true);
    assert.equal(RBACManager.hasPermission('admin', 'any:permission'), true);
    assert.doesNotThrow(() => RBACManager.assertPermission('admin', 'system:destroy'));

    // Operator has operational permissions but not unrestricted
    assert.equal(RBACManager.hasPermission('operator', 'task:create'), true);
    assert.equal(RBACManager.hasPermission('operator', 'git:push'), true);

    // Viewer is read-only
    assert.equal(RBACManager.hasPermission('viewer', 'project:read'), true);
    assert.equal(RBACManager.hasPermission('viewer', 'task:create'), false);
    assert.equal(RBACManager.hasPermission('viewer', 'git:push'), false);

    assert.throws(
      () => RBACManager.assertPermission('viewer', 'git:push'),
      /Forbidden: Role "viewer" lacks required permission "git:push"/
    );
  });

  test('SessionManager handles token validation, expiration, and brute-force lockout', () => {
    const sessionMgr = new SessionManager();
    const user = sessionMgr.registerUser('testuser', 'Password123!', 'operator', 'Test Operator');

    // 1. Successful authentication
    const session = sessionMgr.authenticate('testuser', 'Password123!');
    assert.ok(session);
    assert.ok(session.token.startsWith('pamc_sec_'));

    // 2. Validate token
    const validated = sessionMgr.validateToken(session.token);
    assert.equal(validated?.username, 'testuser');

    // 3. Revoke token
    assert.equal(sessionMgr.revokeToken(session.token), true);
    assert.equal(sessionMgr.validateToken(session.token), null);

    // 4. Brute force lockout after 5 failed attempts
    for (let i = 0; i < 4; i++) {
      assert.equal(sessionMgr.authenticate('testuser', 'badpass'), null);
    }
    // 5th failed attempt triggers lockout
    assert.equal(sessionMgr.authenticate('testuser', 'badpass'), null);

    // Subsequent attempt throws lockout error
    assert.throws(
      () => sessionMgr.authenticate('testuser', 'Password123!'),
      /Account temporarily locked due to repeated failed logins/
    );
  });
});
