/**
 * PAMC Adapter Registry
 * Manages registered multi-IDE adapters and runtime capability queries
 */

import type { IIDEAdapter, AdapterCapability } from './adapter.interface.js';
import { CursorAdapter } from './cursor.adapter.js';
import { AntigravityAdapter } from './antigravity.adapter.js';
import { ClaudeCodeAdapter } from './claude.adapter.js';

export class AdapterRegistry {
  private adapters = new Map<string, IIDEAdapter>();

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

  async discoverAll(): Promise<Array<{
    id: string;
    name: string;
    provider: string;
    discovered: boolean;
    connected: boolean;
    version?: string;
    endpoint?: string;
    details?: string;
    capabilities: AdapterCapability[];
  }>> {
    const results = [];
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
  return registry;
}
