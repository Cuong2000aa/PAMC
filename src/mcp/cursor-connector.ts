/**
 * PAMC Cursor Database Auto-Connector
 * Safely discovers and updates Cursor's MCP configuration (~/.cursor/mcp.json or workspace .cursor/mcp.json)
 * so that Cursor connects directly to PAMC's database and control plane.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

export interface CursorConnectOptions {
  scope?: 'global' | 'workspace';
  workspacePath?: string;
  dbPath?: string;
  role?: string;
  nodePath?: string;
  serverScriptPath?: string;
}

export interface CursorConnectResult {
  success: boolean;
  configPath: string;
  backupPath?: string;
  alreadyConfigured: boolean;
  mcpServerName: string;
  error?: string;
}

export class CursorConnector {
  static readonly SERVER_NAME = 'pamc-database';

  /**
   * Resolve target Cursor mcp.json path
   */
  static resolveConfigPath(options?: CursorConnectOptions): string {
    if (options?.scope === 'workspace' && options?.workspacePath) {
      return path.join(options.workspacePath, '.cursor', 'mcp.json');
    }
    return path.join(os.homedir(), '.cursor', 'mcp.json');
  }

  /**
   * Connect Cursor to PAMC Database via MCP configuration
   */
  static connect(options?: CursorConnectOptions): CursorConnectResult {
    const configPath = this.resolveConfigPath(options);
    const configDir = path.dirname(configPath);
    const mcpServerName = this.SERVER_NAME;

    try {
      if (!fs.existsSync(configDir)) {
        fs.mkdirSync(configDir, { recursive: true });
      }

      let config: Record<string, any> = { mcpServers: {} };
      let backupPath: string | undefined;

      if (fs.existsSync(configPath)) {
        try {
          const raw = fs.readFileSync(configPath, 'utf8');
          config = JSON.parse(raw);
          if (!config.mcpServers || typeof config.mcpServers !== 'object') {
            config.mcpServers = {};
          }
        } catch {
          config = { mcpServers: {} };
        }

        // Backup existing configuration
        backupPath = `${configPath}.bak-${Date.now()}`;
        fs.copyFileSync(configPath, backupPath);
      }

      const nodeExecutable = options?.nodePath || process.execPath;
      const scriptPath =
        options?.serverScriptPath ||
        path.resolve(process.cwd(), 'dist', 'src', 'mcp', 'cursor-db-mcp.js');
      const dbPath =
        options?.dbPath ||
        process.env.PAMC_DB_PATH ||
        path.resolve(process.cwd(), 'data', 'pamc.db');
      const role = options?.role || 'operator';

      const alreadyConfigured = Boolean(
        config.mcpServers[mcpServerName] &&
        config.mcpServers[mcpServerName].args?.includes(scriptPath)
      );

      config.mcpServers[mcpServerName] = {
        command: nodeExecutable,
        args: [scriptPath],
        env: {
          PAMC_DB_PATH: dbPath,
          PAMC_ROLE: role
        }
      };

      fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');

      return {
        success: true,
        configPath,
        backupPath,
        alreadyConfigured,
        mcpServerName
      };
    } catch (err: any) {
      return {
        success: false,
        configPath,
        alreadyConfigured: false,
        mcpServerName,
        error: err.message
      };
    }
  }

  /**
   * Disconnect Cursor from PAMC Database
   */
  static disconnect(options?: CursorConnectOptions): { success: boolean; configPath: string; removed: boolean } {
    const configPath = this.resolveConfigPath(options);
    if (!fs.existsSync(configPath)) {
      return { success: true, configPath, removed: false };
    }

    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(raw);
      if (config.mcpServers && config.mcpServers[this.SERVER_NAME]) {
        delete config.mcpServers[this.SERVER_NAME];
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
        return { success: true, configPath, removed: true };
      }
      return { success: true, configPath, removed: false };
    } catch {
      return { success: false, configPath, removed: false };
    }
  }

  /**
   * Check connection status
   */
  static getStatus(options?: CursorConnectOptions): { connected: boolean; configPath: string; details?: any } {
    const configPath = this.resolveConfigPath(options);
    if (!fs.existsSync(configPath)) {
      return { connected: false, configPath };
    }

    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(raw);
      const serverConfig = config.mcpServers?.[this.SERVER_NAME];
      if (serverConfig) {
        return {
          connected: true,
          configPath,
          details: serverConfig
        };
      }
      return { connected: false, configPath };
    } catch {
      return { connected: false, configPath };
    }
  }
}

// CLI Execution entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const result = CursorConnector.connect();
  if (result.success) {
    console.log(`✓ Cursor connected to PAMC Database successfully!`);
    console.log(`  Config Path: ${result.configPath}`);
    console.log(`  Server Name: ${result.mcpServerName}`);
    if (result.backupPath) {
      console.log(`  Backup:      ${result.backupPath}`);
    }
  } else {
    console.error(`✗ Failed to connect Cursor: ${result.error}`);
    process.exit(1);
  }
}
