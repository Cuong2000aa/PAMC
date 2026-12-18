/**
 * PAMC Adapter Registry
 * Manages registered multi-IDE adapters and runtime capability queries
 */

import type { IIDEAdapter, AdapterCapability } from './adapter.interface.js';
import { CursorAdapter } from './cursor.adapter.js';
import { AntigravityAdapter } from './antigravity.adapter.js';
import { ClaudeCodeAdapter } from './claude.adapter.js';
import { CodexCliAdapter } from './codex.adapter.js';

export type AdapterDiscoveryRow = {
  id: string;
  name: string;
  provider: string;
  discovered: boolean;
  connected: boolean;
  version?: string;
  endpoint?: string;
  details?: string;
  capabilities: AdapterCapability[];
};

/** Avoid re-probing `cursor agent status` (~2.5s) on every UI refresh. */
const DISCOVER_TTL_MS = Number(process.env.PAMC_DISCOVER_TTL_MS || 45_000);

export class AdapterRegistry {
  private adapters = new Map<string, IIDEAdapter>();
  private discoverCache: { at: number; rows: AdapterDiscoveryRow[] } | null = null;
  private discoverInFlight: Promise<AdapterDiscoveryRow[]> | null = null;

  register(adapter: IIDEAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  getById(id: string): IIDEAdapter | undefined {
    return this.adapters.get(id);
  }

  getByProvider(provider: string): IIDEAdapter | undefined {
    for (const adapter of this.adapters.values()) {
      if (adapter.provider === provider) return adapter;
    }
    return undefined;
  }

  list(): IIDEAdapter[] {
    return Array.from(this.adapters.values());
  }

  invalidateDiscoverCache(): void {
    this.discoverCache = null;
  }

  async discoverAll(options?: { fresh?: boolean }): Promise<AdapterDiscoveryRow[]> {
    const fresh = Boolean(options?.fresh);
    const now = Date.now();
    if (
      !fresh &&
      this.discoverCache &&
      now - this.discoverCache.at < DISCOVER_TTL_MS
    ) {
      return this.discoverCache.rows;
    }
    if (!fresh && this.discoverInFlight) {
      return this.discoverInFlight;
    }

    const run = this.probeAll();
    this.discoverInFlight = run;
    try {
      const rows = await run;
      this.discoverCache = { at: Date.now(), rows };
      return rows;
    } finally {
      if (this.discoverInFlight === run) this.discoverInFlight = null;
    }
  }

  private async probeAll(): Promise<AdapterDiscoveryRow[]> {
    const results: AdapterDiscoveryRow[] = [];
    for (const adapter of this.adapters.values()) {
      const discovered = await adapter.discover();
      let connected = false;
      let version: string | undefined;
      let endpoint: string | undefined;
      let details: string | undefined;

      try {
        const conn = await adapter.connect();
        connected = conn.connected;
        version = conn.version;
        endpoint = conn.endpoint;
        details = conn.error;
      } catch (err: any) {
        details = err.message;
      }

      results.push({
        id: adapter.id,
        name: adapter.name,
        provider: adapter.provider,
        discovered,
        connected,
        version,
        endpoint,
        details,
        capabilities: adapter.getCapabilities()
      });
    }
    return results;
  }
}

export function createDefaultAdapterRegistry(options?: { useMockTransport?: boolean }): AdapterRegistry {
  const isTest = process.env.NODE_ENV === 'test' || options?.useMockTransport;
  const registry = new AdapterRegistry();
  registry.register(new CursorAdapter({ useMockTransport: isTest }));
  registry.register(new AntigravityAdapter({ useMockTransport: isTest }));
  registry.register(new ClaudeCodeAdapter());
  registry.register(new CodexCliAdapter({ useMockTransport: Boolean(isTest) }));
  return registry;
}
