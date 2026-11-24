/**
 * PAMC Database Policy Guard
 * Enforces policy-based database permissions and read-only defaults for production (Decision Q14)
 */

import type { AuditRepository } from '../db/repositories.js';
import type { Role } from './auth.js';

export class DatabasePolicyViolationError extends Error {
  constructor(message: string) {
    super(`Database policy violation: ${message}`);
    this.name = 'DatabasePolicyViolationError';
  }
}

export class DatabasePolicyGuard {
  constructor(private auditRepo: AuditRepository) {}

  /**
   * Asserts whether an SQL operation is permitted for an actor role and environment
   */
  assertQueryAllowed(
    sql: string,
    role: Role,
    environment: 'development' | 'production' = 'development',
    actorId: string = 'system'
  ): void {
    const trimmed = sql.trim().toUpperCase();

    // 1. Production write protection: Production write access requires explicit admin role
    const isMutation =
      trimmed.startsWith('INSERT') ||
      trimmed.startsWith('UPDATE') ||
      trimmed.startsWith('DELETE') ||
      trimmed.startsWith('DROP') ||
      trimmed.startsWith('ALTER') ||
      trimmed.startsWith('TRUNCATE');

    if (environment === 'production' && isMutation && role !== 'admin') {
      this.auditRepo.log(actorId, 'USER', 'DB_ACCESS_BLOCKED', 'database', 'production', {
        reason: 'Production mutation attempted by non-admin',
        queryPrefix: trimmed.substring(0, 50)
      });
      throw new DatabasePolicyViolationError(
        'Production database write access is disabled by default and requires explicit admin authorization.'
      );
    }

    // 2. Viewer role is strictly read-only across all environments
    if (role === 'viewer' && isMutation) {
      this.auditRepo.log(actorId, 'USER', 'DB_ACCESS_BLOCKED', 'database', environment, {
        reason: 'Mutation attempted by viewer role',
        queryPrefix: trimmed.substring(0, 50)
      });
      throw new DatabasePolicyViolationError('Role "viewer" is restricted to read-only database queries.');
    }

    // 3. Destructive DDL protection (DROP TABLE, TRUNCATE) requires admin
    if ((trimmed.startsWith('DROP') || trimmed.startsWith('TRUNCATE')) && role !== 'admin') {
      throw new DatabasePolicyViolationError('Destructive DDL operations are restricted to admin role.');
    }

    // Audit allowed sensitive mutations
    if (isMutation) {
      this.auditRepo.log(actorId, 'USER', 'DB_MUTATION', 'database', environment, {
        queryPrefix: trimmed.substring(0, 50)
      });
    }
  }
}
