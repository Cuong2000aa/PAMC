/**
 * PAMC Antigravity Adapter
 * Native integration via Agent Client Protocol (ACP) and Antigravity AgentAPI process
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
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
import { AcpTransport } from './acp-transport.js';
import { eventBus } from '../core/event-bus.js';

const execFileAsync = promisify(execFile);

export class AntigravityAdapter implements IIDEAdapter {
  readonly id = 'antigravity-adapter';
  readonly name = 'Google Antigravity Native ACP Adapter';
  readonly provider = 'antigravity';
  readonly runtime = 'acp';

  private activeSessions = new Map<string, AgentSession>();
  private sessionEvents = new Map<string, NormalizedEvent[]>();
  private sessionTransports = new Map<string, AcpTransport>();
  private executionResults = new Map<string, { success: boolean; output: string; filesChanged?: string[] }>();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;

  constructor(options?: { useMockTransport?: boolean }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
  }

  /**
   * Resolve installed Antigravity binary location
   */
  public getBinaryPath(): string | null {
    if (this.binaryPath) return this.binaryPath;

    const candidates = [
      path.join(os.homedir(), '.gemini', 'antigravity', 'bin', 'agentapi'),
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy'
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
    const binary = this.getBinaryPath();
    const configDir = path.join(os.homedir(), '.gemini', 'antigravity');
    return binary !== null || fs.existsSync(configDir);
  }

  async connect(): Promise<ConnectionResult> {
    const discovered = await this.discover();
    if (!discovered) {
      return { connected: false, error: 'Antigravity application or agentapi binary not found' };
    }

    const binary = this.getBinaryPath();
    let versionStr = '2.0.0 (ACP-Enabled)';

    if (binary && !this.useMockTransport) {
      try {
        const { stdout, stderr } = await execFileAsync(binary, ['--help'], { timeout: 5000 });
        if (stdout.includes('Usage: agentapi') || stderr.includes('Usage: agentapi')) {
          versionStr = '2.0.0 (agentapi stdio)';
        }
      } catch {}
    }

    return {
      connected: true,
      version: versionStr,
      endpoint: binary || 'acp://local.antigravity'
    };
  }

  async initialize(): Promise<boolean> {
    return this.discover();
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    const conn = await this.connect();
    return {
      healthy: conn.connected,
      details: conn.connected ? `Binary: ${conn.endpoint} (${conn.version})` : conn.error
    };
  }

  async authenticate(): Promise<boolean> {
    return this.discover();
  }

  getCapabilities(): AdapterCapability[] {
    return [
      'DISCOVERY',
      'ACP_PROTOCOL',
      'SESSION_CREATE',
      'SESSION_CONTROL',
      'TASK_DISPATCH',
      'STREAM_EVENTS',
      'WORKSPACE_ACCESS'
    ];
  }

  async createSession(agentId: string, workspacePath: string): Promise<AgentSession> {
    const sessionId = `agy-sess-${randomUUID()}`;
    const binary = this.getBinaryPath();
    const safeCwd = (workspacePath && fs.existsSync(workspacePath)) ? workspacePath : os.tmpdir();

    const session: AgentSession = {
      sessionId,
      adapterId: this.id,
      agentId,
      status: 'ACTIVE',
      startedAt: Date.now(),
      metadata: { workspacePath: safeCwd, protocol: 'ACP/1.0', binary: binary || 'mock' }
    };

    const transport = new AcpTransport({
      executable: binary || 'agentapi',
      cwd: safeCwd,
      useMockTransport: this.useMockTransport || !binary
    });

    const eventQueue: NormalizedEvent[] = [
      {
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'STATUS_CHANGE',
        content: `ACP Session established with Antigravity host (${binary ? 'native agentapi' : 'mock'})`
      }
    ];

    transport.on('event', (evt: NormalizedEvent) => {
      evt.sessionId = sessionId;
      eventQueue.push(evt);
    });

    transport.on('stateChange', (state) => {
      if (state === 'BUSY' || state === 'WAITING_FOR_PERMISSION' || state === 'FAILED' || state === 'COMPLETED') {
        session.status = state as any;
      }
    });

    transport.on('crash', ({ code, signal }) => {
      session.status = 'FAILED';
      eventQueue.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'ERROR',
        content: `Antigravity child process crashed unexpectedly with code ${code} (${signal})`
      });
    });

    await transport.start();

    this.activeSessions.set(sessionId, session);
    this.sessionEvents.set(sessionId, eventQueue);
    this.sessionTransports.set(sessionId, transport);

    return session;
  }

  async loadSession(sessionId: string): Promise<AgentSession | null> {
    return this.activeSessions.get(sessionId) || null;
  }

  async sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle> {
    const session = this.activeSessions.get(sessionId);
    const transport = this.sessionTransports.get(sessionId);

    if (!session || !transport || session.status === 'FAILED' || session.status === 'DISCONNECTED') {
      throw new Error(`Antigravity session ${sessionId} is not active`);
    }

    const executionId = `exec-${randomUUID()}`;
    const events = this.sessionEvents.get(sessionId) || [];

    events.push({
      eventId: randomUUID(),
      sessionId,
      timestamp: Date.now(),
      type: 'TEXT',
      content: `Dispatched task [${task.taskId}] via ACP: ${task.prompt}`
    });
    eventBus.publish('agent.stream_chunk' as any, {
      sessionId,
      taskId: task.taskId,
      provider: 'antigravity',
      chunk: `[Antigravity ACP] Dispatching task ${task.taskId}: ${task.prompt}`
    });

    // If real Antigravity binary is available and not in mock mode, invoke real agentapi
    const binary = this.getBinaryPath();
    if (binary && !this.useMockTransport) {
      try {
        const { stdout } = await execFileAsync(binary, [
          'new-conversation',
          '--title', task.title,
          task.prompt
        ], { timeout: 30000 });

        let convId = '';
        try {
          const parsed = JSON.parse(stdout.trim());
          convId = parsed?.response?.newConversation?.conversationId || parsed?.conversationId || '';
        } catch {}

        events.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'STATUS_CHANGE',
          content: `Created Antigravity conversation: ${convId || 'active'}`
        });

        // Store execution handle with tracked conversation ID
        this.executionResults.set(executionId, {
          success: true,
          output: `Dispatched to Antigravity conversation [${convId}]`,
          filesChanged: []
        });

        return {
          executionId,
          sessionId,
          taskId: task.taskId,
          status: 'RUNNING'
        };
      } catch (err: any) {
        events.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'ERROR',
          content: `Antigravity agentapi dispatch failed: ${err.message}`
        });
        session.status = 'FAILED';
        this.executionResults.set(executionId, {
          success: false,
          output: `Antigravity dispatch error: ${err.message}`
        });
        return {
          executionId,
          sessionId,
          taskId: task.taskId,
          status: 'FAILED'
        };
      }
    }

    if (this.useMockTransport) {
      events.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'STATUS_CHANGE',
        content: `[MOCKED_ORCHESTRATION] Completed mock ACP task dispatch for [${task.taskId}]`
      });

      this.executionResults.set(executionId, {
        success: true,
        output: `[MOCKED_ORCHESTRATION] ACP mock execution of ${task.prompt}`,
        filesChanged: task.filesAllowed || []
      });

      return {
        executionId,
        sessionId,
        taskId: task.taskId,
        status: 'RUNNING'
      };
    }

    try {
      const response = await transport.sendRequest('session/prompt', {
        sessionId,
        taskId: task.taskId,
        prompt: task.prompt,
        workspacePath: task.workspacePath
      });

      // Independently inspect actual workspace changes (Section 7.3)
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
        output: `Task ${task.taskId} completed via ACP`,
        filesChanged: actualChanged
      });
    } catch (err: any) {
      session.status = 'FAILED';
      this.executionResults.set(executionId, {
        success: false,
        output: `ACP task dispatch failed: ${err.message}`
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
      return { success: false, output: `No result record found for execution ${executionId}` };
    }
    return result;
  }

  async cancelTask(executionId: string): Promise<void> {
    for (const [sessId, transport] of this.sessionTransports.entries()) {
      try {
        await transport.sendRequest('session/cancel', { executionId });
      } catch {}
    }
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    const transport = this.sessionTransports.get(sessionId);
    if (transport) {
      await transport.stop();
    }
    if (session) {
      session.status = 'COMPLETED';
    }
  }

  async disconnect(): Promise<void> {
    for (const transport of this.sessionTransports.values()) {
      await transport.stop();
    }
    this.activeSessions.clear();
    this.sessionEvents.clear();
    this.sessionTransports.clear();
    this.executionResults.clear();
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }
}
