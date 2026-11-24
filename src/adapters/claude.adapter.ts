/**
 * PAMC Claude Code Adapter
 * Inspects host for real Claude Code CLI binary.
 * If binary is missing, truthfully reports UNSUPPORTED / NOT_CONNECTED.
 * Never fabricates synthetic execution results or fakes file modifications (Mandate V3).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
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

const execFileAsync = promisify(execFile);

export class ClaudeCodeAdapter implements IIDEAdapter {
  readonly id = 'claude-adapter';
  readonly name = 'Claude Code CLI Adapter';
  readonly provider = 'claude_code';
  readonly runtime = 'cli';

  private activeSessions = new Map<string, AgentSession>();
  private sessionEvents = new Map<string, NormalizedEvent[]>();
  private executionResults = new Map<string, { success: boolean; output: string; filesChanged?: string[] }>();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;

  constructor(options?: { useMockTransport?: boolean }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
  }

  /**
   * Resolve real Claude CLI binary in PATH
   */
  public async resolveBinary(): Promise<string | null> {
    if (this.binaryPath) return this.binaryPath;

    try {
      const { stdout } = await execFileAsync('which', ['claude'], { timeout: 3000 });
      const found = stdout.trim();
      if (found && fs.existsSync(found)) {
        this.binaryPath = found;
        return found;
      }
    } catch {}

    const candidates = [
      '/usr/local/bin/claude',
      '/opt/homebrew/bin/claude',
      path.join(process.env.HOME || '', '.npm-global', 'bin', 'claude'),
      path.join(process.env.HOME || '', '.local', 'bin', 'claude')
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.binaryPath = cand;
        return cand;
      }
    }

    return null;
  }

  async discover(): Promise<boolean> {
    if (this.useMockTransport) return true;
    const binary = await this.resolveBinary();
    return binary !== null;
  }

  async connect(): Promise<ConnectionResult> {
    if (this.useMockTransport) {
      return {
        connected: true,
        version: 'Mock Claude CLI [MOCKED_ORCHESTRATION]',
        endpoint: 'mock://claude'
      };
    }

    const binary = await this.resolveBinary();
    if (!binary) {
      return {
        connected: false,
        error: 'Claude Code CLI binary is not installed in PATH (UNSUPPORTED on this host)'
      };
    }

    try {
      const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 5000 });
      return {
        connected: true,
        version: stdout.trim() || 'Claude Code',
        endpoint: binary
      };
    } catch (err: any) {
      return {
        connected: false,
        error: `Claude Code binary check failed: ${err.message}`
      };
    }
  }

  async initialize(): Promise<boolean> {
    return this.discover();
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    const conn = await this.connect();
    return {
      healthy: conn.connected,
      details: conn.connected
        ? `Binary: ${conn.endpoint} (${conn.version})`
        : conn.error || 'Claude Code CLI not installed (UNSUPPORTED)'
    };
  }

  async authenticate(): Promise<boolean> {
    return this.discover();
  }

  getCapabilities(): AdapterCapability[] {
    return [
      'DISCOVERY',
      'CLI_EXECUTION',
      'SESSION_CREATE',
      'TASK_DISPATCH',
      'STREAM_EVENTS',
      'TRANSCRIPT_SYNC',
      'WORKSPACE_ACCESS'
    ];
  }

  async createSession(agentId: string, workspacePath: string): Promise<AgentSession> {
    const binary = await this.resolveBinary();
    if (!binary && !this.useMockTransport) {
      const sessionId = `claude-sess-${randomUUID()}`;
      const session: AgentSession = {
        sessionId,
        adapterId: this.id,
        agentId,
        status: 'DISCONNECTED',
        startedAt: Date.now(),
        metadata: {
          workspacePath,
          error: 'Claude Code CLI not installed (UNSUPPORTED on this host)'
        }
      };
      this.activeSessions.set(sessionId, session);
      this.sessionEvents.set(sessionId, []);
      return session;
    }

    const sessionId = `claude-sess-${randomUUID()}`;
    const session: AgentSession = {
      sessionId,
      adapterId: this.id,
      agentId,
      status: 'READY',
      startedAt: Date.now(),
      metadata: { workspacePath, binary: binary || 'mock' }
    };
    this.activeSessions.set(sessionId, session);
    this.sessionEvents.set(sessionId, []);
    return session;
  }

  async loadSession(sessionId: string): Promise<AgentSession | null> {
    return this.activeSessions.get(sessionId) || null;
  }

  async sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle> {
    const session = this.activeSessions.get(sessionId);
    if (!session || session.status === 'FAILED' || session.status === 'DISCONNECTED') {
      throw new Error(`Claude session ${sessionId} is not active (Claude Code CLI is not available on this host)`);
    }

    const binary = await this.resolveBinary();
    if (!binary && !this.useMockTransport) {
      throw new Error('BLOCKED: Claude Code CLI binary is not installed in PATH. Cannot dispatch task.');
    }

    const executionId = `exec-${randomUUID()}`;
    const events = this.sessionEvents.get(sessionId) || [];

    if (this.useMockTransport) {
      events.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'TEXT',
        content: `[MOCKED_ORCHESTRATION] Simulated Claude Code task dispatch for ${task.taskId}`
      });

      this.executionResults.set(executionId, {
        success: true,
        output: `[MOCKED_ORCHESTRATION] Mock execution of ${task.prompt}`,
        filesChanged: []
      });

      return {
        executionId,
        sessionId,
        taskId: task.taskId,
        status: 'RUNNING'
      };
    }

    // Real CLI execution when binary is available
    events.push({
      eventId: randomUUID(),
      sessionId,
      timestamp: Date.now(),
      type: 'TEXT',
      content: `Dispatched task [${task.taskId}] to Claude CLI: ${binary}`
    });

    try {
      const { stdout, stderr } = await execFileAsync(binary!, [
        '--prompt', task.prompt,
        '--cwd', task.workspacePath
      ], { timeout: 60000, cwd: task.workspacePath });

      this.executionResults.set(executionId, {
        success: true,
        output: stdout || stderr,
        filesChanged: []
      });
    } catch (err: any) {
      this.executionResults.set(executionId, {
        success: false,
        output: `Claude CLI execution failed: ${err.message}`
      });
    }

    return {
      executionId,
      sessionId,
      taskId: task.taskId,
      status: 'RUNNING'
    };
  }

  async getSessionStatus(sessionId: string): Promise<AgentSession['status']> {
    return this.activeSessions.get(sessionId)?.status || 'DISCONNECTED';
  }

  async *streamEvents(sessionId: string): AsyncIterable<NormalizedEvent> {
    const events = this.sessionEvents.get(sessionId) || [];
    while (events.length > 0) {
      const evt = events.shift();
      if (evt) yield evt;
    }
  }

  async *receiveEvents(sessionId: string): AsyncIterable<NormalizedEvent> {
    yield* this.streamEvents(sessionId);
  }

  async getResult(executionId: string): Promise<{ success: boolean; output: string; filesChanged?: string[] }> {
    const result = this.executionResults.get(executionId);
    if (!result) {
      return { success: false, output: `No result for execution ${executionId}` };
    }
    return result;
  }

  async cancelTask(executionId: string): Promise<void> {
    const res = this.executionResults.get(executionId);
    if (res) {
      res.output += ' [CANCELLED]';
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
    this.sessionEvents.clear();
    this.executionResults.clear();
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }
}

