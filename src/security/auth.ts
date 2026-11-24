/**
 * PAMC Authentication & Role-Based Access Control (RBAC)
 * Supports admin, operator, and viewer roles with constant-time security
 */

import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { UserSession } from '../core/types.js';

export type Role = 'admin' | 'operator' | 'viewer';

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  passwordHash: string;
  createdAt: number;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

export function verifyPassword(password: string, hash: string): boolean {
  const [salt, key] = hash.split(':');
  if (!salt || !key) return false;
  const keyBuffer = Buffer.from(key, 'hex');
  const derivedKey = scryptSync(password, salt, 64);
  return timingSafeEqual(keyBuffer, derivedKey);
}

export function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class RBACManager {
  private static rolePermissions: Record<Role, string[]> = {
    admin: ['*'],
    operator: [
      'project:read',
      'task:read',
      'task:create',
      'task:update',
      'task:dispatch',
      'quality:execute',
      'workflow:read',
      'workflow:advance',
      'agent:read',
      'workspace:read',
      'git:read',
      'git:commit',
      'git:push'
    ],
    viewer: [
      'project:read',
      'task:read',
      'agent:read',
      'workflow:read',
      'quality:read',
      'workspace:read',
      'git:read',
      'audit:read'
    ]
  };

  static hasPermission(role: Role, requiredPermission: string): boolean {
    const permissions = this.rolePermissions[role] || [];
    if (permissions.includes('*')) return true;
    return permissions.includes(requiredPermission);
  }

  static assertPermission(role: Role, requiredPermission: string): void {
    if (!this.hasPermission(role, requiredPermission)) {
      throw new Error(`Forbidden: Role "${role}" lacks required permission "${requiredPermission}"`);
    }
  }
}
