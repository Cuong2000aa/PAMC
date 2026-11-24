/**
 * PAMC Cursor IDE Adapter
 * Integrates with official Cursor CLI binary:
 * /Applications/Cursor.app/Contents/Resources/app/bin/cursor
 * Validates real authentication status via 'cursor agent status' (Mandate V3).
 * Truthfully blocks dispatch when unauthenticated and executes real agent commands when authenticated.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import type {
  IIDEAdapter,
  AdapterCapability,
  ConnectionResult,
  AgentSession,
  TaskPayload,
  ExecutionHandle,
  NormalizedEvent
} from './adapter.interface.js';
import { eventBus } from '../core/event-bus.js';

const execFileAsync = promisify(execFile);

export class CursorAdapter implements IIDEAdapter {
  readonly id = 'cursor-adapter';
  readonly name = 'Cursor IDE Native Adapter';
  readonly provider = 'cursor';
  readonly runtime = 'mcp';

  private activeSessions = new Map<string, AgentSession>();
  private sessionQueues = new Map<string, NormalizedEvent[]>();
  private executionResults = new Map<string, { success: boolean; output: string; filesChanged?: string[]; blockedReason?: string }>();
  private runningProcesses = new Map<string, ChildProcess>();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;

  constructor(options?: { useMockTransport?: boolean }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
  }

  /**
   * Resolve installed Cursor CLI binary location on macOS
   */
  public getBinaryPath(): string | null {
    if (this.binaryPath) return this.binaryPath;

    const candidates = [
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      path.join(os.homedir(), 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app', 'bin', 'cursor'),
      '/usr/local/bin/cursor',
      '/opt/homebrew/bin/cursor'
    ];

    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.binaryPath = cand;
        return cand;
      }
    }
    return null;
  }

  /**
   * Real check of Cursor agent authentication status
   */
  public async checkAuthStatus(): Promise<{ authenticated: boolean; reason?: string; details?: string }> {
    if (this.useMockTransport) {
      return { authenticated: true, details: 'Mock transport authentication bypass' };
    }

    if (process.env.CURSOR_API_KEY || process.env.CURSOR_AUTH_TOKEN) {
      return { authenticated: true, details: 'API key configured via environment' };
    }

    const binary = this.getBinaryPath();
    if (!binary) {
      return { authenticated: false, reason: 'Cursor CLI binary not found on host' };
    }

    try {
      const { stdout, stderr } = await execFileAsync(binary, ['agent', 'status'], { timeout: 8000 });
      const output = (stdout + ' ' + stderr).trim();
      if (output.includes('Not logged in') || output.includes('unauthenticated')) {
        return {
          authenticated: false,
          reason: 'Cursor agent is not authenticated. Run "cursor agent login" or supply CURSOR_API_KEY in environment/secrets.'
        };
      }
      return { authenticated: true, details: output };
    } catch (err: any) {
      const msg = err.message || '';
      if (msg.includes('Not logged in')) {
        return {
          authenticated: false,
          reason: 'Cursor agent is not authenticated. Run "cursor agent login" or supply CURSOR_API_KEY in environment/secrets.'
        };
      }
      return { authenticated: false, reason: `Failed to verify Cursor agent auth status: ${err.message}` };
    }
  }

  async discover(): Promise<boolean> {
    if (this.useMockTransport) return true;
    const binary = this.getBinaryPath();
    const appBundle = '/Applications/Cursor.app';
    const configDir = path.join(os.homedir(), '.cursor');
    return binary !== null || fs.existsSync(appBundle) || fs.existsSync(configDir);
  }

  async connect(): Promise<ConnectionResult> {
    if (this.useMockTransport) {
      return {
        connected: true,
        version: 'Mock Cursor Transport [MOCKED_ORCHESTRATION]',
        endpoint: 'mock://cursor'
      };
    }

    const discovered = await this.discover();
    if (!discovered) {
      return { connected: false, error: 'Cursor installation or CLI binary not found on macOS' };
    }

    const binary = this.getBinaryPath();
    let versionStr = 'Cursor 3.x (Agent CLI)';

    if (binary) {
      try {
        const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 5000 });
        const lines = stdout.trim().split('\n');
        if (lines[0]) {
          versionStr = `${lines[0]} (Cursor CLI)`;
        }
      } catch {}
    }

    const auth = await this.checkAuthStatus();
    if (!auth.authenticated) {
      versionStr += ' [UNAUTHENTICATED]';
    }

    return {
      connected: true,
      version: versionStr,
      endpoint: binary || 'cursor://agent-cli',
      error: auth.authenticated ? undefined : auth.reason
    };
  }

  async initialize(): Promise<boolean> {
    return this.discover();
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    const conn = await this.connect();
    if (!conn.connected) {
      return { healthy: false, details: conn.error };
    }
    const auth = await this.checkAuthStatus();
    if (!auth.authenticated) {
      return {
        healthy: false,
        details: `Cursor CLI available at ${conn.endpoint}, but BLOCKED: ${auth.reason}`
      };
    }
    return {
      healthy: true,
      details: `Binary: ${conn.endpoint} (${conn.version})`
    };
  }

  async authenticate(): Promise<boolean> {
    const auth = await this.checkAuthStatus();
    return auth.authenticated;
  }

  getCapabilities(): AdapterCapability[] {
    return [
      'DISCOVERY',
      'MCP_SERVER',
      'WORKSPACE_ACCESS',
      'TRANSCRIPT_SYNC',
      'TASK_DISPATCH',
      'STREAM_EVENTS',
      'SESSION_CREATE'
    ];
  }

  async createSession(agentId: string, workspacePath: string): Promise<AgentSession> {
    const sessionId = `cursor-sess-${randomUUID()}`;
    const binary = this.getBinaryPath();
    const safeCwd = (workspacePath && fs.existsSync(workspacePath)) ? workspacePath : os.tmpdir();

    const auth = await this.checkAuthStatus();
    const sessionStatus: AgentSession['status'] = (!auth.authenticated && !this.useMockTransport)
      ? 'WAITING_FOR_PERMISSION'
      : 'ACTIVE';

    const session: AgentSession = {
      sessionId,
      adapterId: this.id,
      agentId,
      status: sessionStatus,
      startedAt: Date.now(),
      metadata: {
        workspacePath: safeCwd,
        ide: 'Cursor',
        binary: binary || 'mock',
        authenticated: auth.authenticated,
        authReason: auth.reason
      }
    };

    const eventQueue: NormalizedEvent[] = [
      {
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'STATUS_CHANGE',
        content: auth.authenticated
          ? `Cursor Session established via ${binary || 'mock transport'}`
          : `Cursor Session established in BLOCKED state: ${auth.reason}`
      }
    ];

    this.activeSessions.set(sessionId, session);
    this.sessionQueues.set(sessionId, eventQueue);

    return session;
  }

  async loadSession(sessionId: string): Promise<AgentSession | null> {
    return this.activeSessions.get(sessionId) || null;
  }

  async sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle> {
    const session = this.activeSessions.get(sessionId);

    if (!session || session.status === 'FAILED' || session.status === 'DISCONNECTED') {
      throw new Error(`Cursor session ${sessionId} is not active`);
    }

    const executionId = `exec-${randomUUID()}`;
    const queue = this.sessionQueues.get(sessionId) || [];

    // Check real authentication status
    const auth = await this.checkAuthStatus();
    if (!auth.authenticated && !this.useMockTransport) {
      const blockedMsg = `BLOCKED: ${auth.reason}`;
      session.status = 'FAILED';
      queue.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'ERROR',
        content: blockedMsg
      });

      this.executionResults.set(executionId, {
        success: false,
        output: blockedMsg,
        blockedReason: auth.reason
      });

      throw new Error(blockedMsg);
    }

    queue.push({
      eventId: randomUUID(),
      sessionId,
      timestamp: Date.now(),
      type: 'TEXT',
      content: `Dispatched task [${task.taskId}] to Cursor: ${task.title}`
    });

    if (this.useMockTransport) {
      const chunkMsg = `[MOCKED_ORCHESTRATION] Executing task [${task.taskId}] on Cursor IDE: ${task.title}`;
      queue.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'TEXT',
        content: chunkMsg
      });
      eventBus.publish('agent.stream_chunk' as any, {
        sessionId,
        taskId: task.taskId,
        provider: 'cursor',
        chunk: chunkMsg
      });

      queue.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'STATUS_CHANGE',
        content: `[MOCKED_ORCHESTRATION] Completed mock Cursor task execution for [${task.taskId}]`
      });

      this.executionResults.set(executionId, {
        success: true,
        output: `[MOCKED_ORCHESTRATION] Cursor executed ${task.taskId}`,
        filesChanged: []
      });

      return {
        executionId,
        sessionId,
        taskId: task.taskId,
        status: 'RUNNING'
      };
    }

    // Real Cursor CLI execution via `cursor agent` with live streaming
    const binary = this.getBinaryPath();
    if (!binary) {
      throw new Error('Cursor CLI binary not available for real execution');
    }

    const args = ['agent', '--print', '--output-format', 'json', '--workspace', task.workspacePath];
    if (process.env.CURSOR_API_KEY) {
      args.push('--api-key', process.env.CURSOR_API_KEY);
    }
    args.push(task.prompt);

    let stdoutData = '';
    let stderrData = '';

    try {
      const child = spawn(binary, args, { cwd: task.workspacePath });
      this.runningProcesses.set(executionId, child);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        stdoutData += text;
        queue.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'TEXT',
          content: text
        });
        eventBus.publish('agent.stream_chunk' as any, {
          sessionId,
          taskId: task.taskId,
          provider: 'cursor',
          chunk: text
        });
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderrData += text;
        queue.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'TEXT',
          content: text
        });
        eventBus.publish('agent.stream_chunk' as any, {
          sessionId,
          taskId: task.taskId,
          provider: 'cursor',
          chunk: text
        });
      });

      await new Promise<void>((resolve, reject) => {
        child.on('close', (code) => {
          this.runningProcesses.delete(executionId);
          if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Cursor agent process exited with code ${code}: ${stderrData || stdoutData}`));
          }
        });
        child.on('error', (err) => {
          this.runningProcesses.delete(executionId);
          reject(err);
        });
      });

      // Independently inspect actual workspace changes via git porcelain
      let actualChanged: string[] = [];
      try {
        const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], { cwd: task.workspacePath });
        const onDisk = statusOut
          .split('\n')
          .filter(Boolean)
          .map((line) => line.substring(3).trim());
        actualChanged = task.filesAllowed && task.filesAllowed.length > 0
          ? onDisk.filter((f) => task.filesAllowed!.some((allowed) => f === allowed || f.startsWith(allowed)))
          : onDisk;
      } catch {}

      this.executionResults.set(executionId, {
        success: true,
        output: stdoutData || stderrData || `Cursor agent task ${task.taskId} finished`,
        filesChanged: actualChanged
      });
    } catch (err: any) {
      session.status = 'FAILED';
      this.executionResults.set(executionId, {
        success: false,
        output: `Cursor agent execution failed: ${err.message}`
      });
    }

    return {
      executionId,
      sessionId,
      taskId: task.taskId,
      status: session.status === 'FAILED' ? 'FAILED' : 'RUNNING'
    };
  }

  async getSessionStatus(sessionId: string): Promise<AgentSession['status']> {
    return this.activeSessions.get(sessionId)?.status || 'DISCONNECTED';
  }

  async *streamEvents(sessionId: string): AsyncIterable<NormalizedEvent> {
    const queue = this.sessionQueues.get(sessionId) || [];
    while (queue.length > 0) {
      const evt = queue.shift();
      if (evt) yield evt;
    }
  }

  async *receiveEvents(sessionId: string): AsyncIterable<NormalizedEvent> {
    yield* this.streamEvents(sessionId);
  }

  async getResult(executionId: string): Promise<{ success: boolean; output: string; filesChanged?: string[]; blockedReason?: string }> {
    const result = this.executionResults.get(executionId);
    if (!result) {
      return { success: false, output: `No result record found for execution ${executionId}` };
    }
    return result;
  }

  async cancelTask(executionId: string): Promise<void> {
    const runningProc = this.runningProcesses.get(executionId);
    if (runningProc) {
      try {
        runningProc.kill('SIGTERM');
      } catch {}
      this.runningProcesses.delete(executionId);
    }
    const result = this.executionResults.get(executionId);
    if (result) {
      result.output += ' [CANCELLED]';
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (session) {
      session.status = 'COMPLETED';
    }
  }

  async disconnect(): Promise<void> {
    this.activeSessions.clear();
    this.sessionQueues.clear();
    this.executionResults.clear();
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }
}

