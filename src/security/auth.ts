/**
 * PAMC Authentication & Role-Based Access Control (RBAC)
 * Production implementation with scrypt password hashing, session tokens,
 * RBAC permission assertions, and session lifecycle management.
 */

import { scryptSync, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import type { UserSession } from '../core/types.js';

export type { UserSession };
export type Role = 'admin' | 'operator' | 'viewer';

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  passwordHash: string;
  createdAt: number;
}

/**
 * Hash password using scrypt with cryptographically random salt
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

/**
 * Constant-time password verification against stored scrypt hash
 */
export function verifyPassword(password: string, hash: string): boolean {
  try {
    const [salt, key] = hash.split(':');
    if (!salt || !key) return false;
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = scryptSync(password, salt, 64);
    return timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

/**
 * Constant-time string comparison preventing timing side-channel attacks
 */
export function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Role-Based Access Control Manager
 */
export class RBACManager {
  private static rolePermissions: Record<Role, string[]> = {
    admin: ['*'],
    operator: [
      'mission:read',
      'mission:create',
      'mission:plan',
      'mission:run',
      'mission:deliver',
      'project:read',
      'task:read',
      'task:create',
      'task:update',
      'task:dispatch',
      'task:approve',
      'quality:read',
      'quality:execute',
      'workflow:read',
      'workflow:start',
      'workflow:advance',
      'workflow:approve',
      'agent:read',
      'agent:register',
      'agent:heartbeat',
      'workspace:read',
      'workspace:lock',
      'database:read',
      'database:query',
      'integration:manage',
      'git:read',
      'git:commit',
      'git:push',
      'git:pr',
      'audit:read'
    ],
    viewer: [
      'mission:read',
      'project:read',
      'task:read',
      'agent:read',
      'workflow:read',
      'quality:read',
      'workspace:read',
      'database:read',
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
      const err = new Error(`Forbidden: Role "${role}" lacks required permission "${requiredPermission}"`);
      (err as any).statusCode = 403;
      throw err;
    }
  }
}

/**
 * Session & Token Lifecycle Manager
 */
/**
 * Session & Token Lifecycle Manager
 * Eliminates insecure hardcoded static tokens and implements cryptographic provisioning.
 */
export interface UserStore {
  findByUsername(username: string): User | null;
  create(user: { id?: string; username: string; displayName: string; role: Role; passwordHash: string }): User;
  updatePassword?(username: string, newPasswordHash: string): boolean;
}

export class SessionManager {
  private sessions = new Map<string, UserSession>();
  private users = new Map<string, User>();
  private failedAttempts = new Map<string, { count: number; lockedUntil: number }>();
  private userStore?: UserStore;

  constructor(userStore?: UserStore) {
    this.userStore = userStore;
  }

  setUserStore(store: UserStore): void {
    this.userStore = store;
  }

  /**
   * Provision or bootstrap initial administrator credentials securely.
   * If no password or token is supplied, cryptographically secure values are generated.
   */
  bootstrapAdmin(options?: {
    username?: string;
    password?: string;
    token?: string;
    forceReset?: boolean;
  }): { username: string; token: string; password?: string; isNew: boolean } {
    const username = options?.username || 'admin';
    const existing = this.getUser(username);

    if (existing && !options?.forceReset) {
      // User already exists; generate a session token if none active
      const token = options?.token || `pamc_sec_${randomUUID().replace(/-/g, '')}_${randomBytes(16).toString('hex')}`;
      const session: UserSession = {
        userId: existing.id,
        username: existing.username,
        role: existing.role,
        workspaceId: 'workspace-default',
        token,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000
      };
      this.sessions.set(token, session);
      return { username: existing.username, token, isNew: false };
    }

    const password = options?.password || process.env.PAMC_ADMIN_PASSWORD || randomBytes(16).toString('hex');
    const token = options?.token || process.env.PAMC_ADMIN_TOKEN || `pamc_sec_${randomUUID().replace(/-/g, '')}_${randomBytes(16).toString('hex')}`;

    const user: User = {
      id: `user-${username}`,
      username,
      displayName: 'System Administrator',
      role: 'admin',
      passwordHash: hashPassword(password),
      createdAt: Date.now()
    };

    if (this.userStore) {
      try {
        this.userStore.create({
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
          passwordHash: user.passwordHash
        });
      } catch {
        if (options?.forceReset && this.userStore.updatePassword) {
          this.userStore.updatePassword(user.username, user.passwordHash);
        }
      }
    }
    this.users.set(username, user);

    const session: UserSession = {
      userId: user.id,
      username: user.username,
      role: user.role,
      workspaceId: 'workspace-default',
      token,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000
    };
    this.sessions.set(token, session);

    return { username, token, password, isNew: true };
  }

  /**
   * Create an explicit session for a known user (e.g. after login or during testing)
   */
  createSessionForUser(username: string, durationMs: number = 24 * 60 * 60 * 1000): UserSession {
    const user = this.getUser(username);
    if (!user) {
      throw new Error(`Cannot create session: User "${username}" not found`);
    }

    const token = `pamc_sec_${randomUUID().replace(/-/g, '')}_${randomBytes(16).toString('hex')}`;
    const session: UserSession = {
      userId: user.id,
      username: user.username,
      role: user.role,
      workspaceId: 'workspace-default',
      token,
      expiresAt: Date.now() + durationMs
    };
    this.sessions.set(token, session);
    return session;
  }

  /**
   * Authenticate user credentials and create an active session
   */
  authenticate(username: string, password: string, durationMs: number = 24 * 60 * 60 * 1000): UserSession | null {
    // Check brute-force lockout
    const attempt = this.failedAttempts.get(username);
    if (attempt && attempt.lockedUntil > Date.now()) {
      throw new Error(`Account temporarily locked due to repeated failed logins. Please retry in ${Math.ceil((attempt.lockedUntil - Date.now()) / 1000)}s.`);
    }

    const user = this.getUser(username);
    if (!user) return null;

    if (!verifyPassword(password, user.passwordHash)) {
      const count = (attempt?.count || 0) + 1;
      const lockedUntil = count >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
      this.failedAttempts.set(username, { count, lockedUntil });
      return null;
    }

    // Success -> reset failed attempts
    this.failedAttempts.delete(username);

    const token = `pamc_sec_${randomUUID().replace(/-/g, '')}_${randomBytes(16).toString('hex')}`;
    const now = Date.now();
    const session: UserSession = {
      userId: user.id,
      username: user.username,
      role: user.role,
      workspaceId: 'workspace-default',
      token,
      expiresAt: now + durationMs
    };

    this.sessions.set(token, session);
    return session;
  }

  /**
   * Validate a session token
   */
  validateToken(token: string): UserSession | null {
    if (!token || typeof token !== 'string') return null;
    const session = this.sessions.get(token);
    if (!session) return null;

    if (Date.now() > session.expiresAt) {
      this.sessions.delete(token);
      return null;
    }

    return session;
  }

  /**
   * Revoke an active session token
   */
  revokeToken(token: string): boolean {
    return this.sessions.delete(token);
  }

  /**
   * Register a new user
   */
  registerUser(username: string, password: string, role: Role, displayName: string): User {
    if (this.getUser(username)) {
      throw new Error(`Username ${username} already exists`);
    }

    const user: User = {
      id: `user-${randomUUID()}`,
      username,
      displayName,
      role,
      passwordHash: hashPassword(password),
      createdAt: Date.now()
    };

    if (this.userStore) {
      this.userStore.create({
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        passwordHash: user.passwordHash
      });
    }
    this.users.set(username, user);
    return user;
  }

  getUser(username: string): User | undefined {
    if (this.userStore) {
      const dbUser = this.userStore.findByUsername(username);
      if (dbUser) return dbUser as User;
    }
    return this.users.get(username);
  }

  cleanExpiredSessions(): number {
    const now = Date.now();
    let cleaned = 0;
    for (const [token, sess] of this.sessions.entries()) {
      if (now > sess.expiresAt) {
        this.sessions.delete(token);
        cleaned++;
      }
    }
    return cleaned;
  }

  /**
   * Reset all sessions and cached users for test isolation
   */
  clearAllForTesting(): void {
    this.sessions.clear();
    this.users.clear();
    this.failedAttempts.clear();
  }
}

export const sessionManager = new SessionManager();
