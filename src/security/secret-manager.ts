/**
 * PAMC Hybrid Secret Management & Redaction
 * Supports macOS Keychain integration, environment variables, and automatic log/prompt redaction (Decision Q15)
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as os from 'node:os';

const execFileAsync = promisify(execFile);

export class SecretManager {
  private inMemorySecrets = new Map<string, string>();
  private knownSecretValues = new Set<string>();

  constructor() {}

  /**
   * Set secret in macOS Keychain or in-memory fallback
   */
  async setSecret(key: string, value: string): Promise<void> {
    this.inMemorySecrets.set(key, value);
    this.knownSecretValues.add(value);

    // If on macOS, attempt storing in Keychain
    if (os.platform() === 'darwin') {
      try {
        await execFileAsync('/usr/bin/security', [
          'add-generic-password',
          '-a', 'pamc-service',
          '-s', `pamc-${key}`,
          '-w', value,
          '-U'
        ]);
      } catch {
        // Fallback to in-memory on permission prompt rejection
      }
    }
  }

  /**
   * Retrieve secret from Keychain, process.env, or memory
   */
  async getSecret(key: string): Promise<string | undefined> {
    // 1. Check in-memory store
    if (this.inMemorySecrets.has(key)) {
      return this.inMemorySecrets.get(key);
    }

    // 2. Check process.env
    const envVal = process.env[key] || process.env[`PAMC_${key}`];
    if (envVal) {
      this.knownSecretValues.add(envVal);
      return envVal;
    }

    // 3. Check macOS Keychain
    if (os.platform() === 'darwin') {
      try {
        const { stdout } = await execFileAsync('/usr/bin/security', [
          'find-generic-password',
          '-a', 'pamc-service',
          '-s', `pamc-${key}`,
          '-w'
        ]);
        const secret = stdout.trim();
        this.knownSecretValues.add(secret);
        return secret;
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * Redact known secrets and common token patterns from logs, diffs, and prompts
   */
  redact(text: string): string {
    if (!text) return text;
    let sanitized = text;

    // 1. Redact registered secret values
    for (const secret of this.knownSecretValues) {
      if (secret && secret.length >= 8) {
        sanitized = sanitized.split(secret).join('[REDACTED_PAMC_SECRET]');
      }
    }

    // 2. Redact common pattern signatures (OpenAI, GitHub, AWS, Private Keys)
    sanitized = sanitized.replace(/sk-[a-zA-Z0-9]{32,}/g, '[REDACTED_API_KEY]');
    sanitized = sanitized.replace(/ghp_[a-zA-Z0-9]{36,}/g, '[REDACTED_GITHUB_TOKEN]');
    sanitized = sanitized.replace(/AIza[0-9A-Za-z-_]{30,}/g, '[REDACTED_GOOGLE_KEY]');
    sanitized = sanitized.replace(/-----BEGIN [A-Z]+ PRIVATE KEY-----[^-]+-----END [A-Z]+ PRIVATE KEY-----/gs, '[REDACTED_PRIVATE_KEY]');

    return sanitized;
  }
}

export const secretManager = new SecretManager();
