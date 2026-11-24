/**
 * PAMC Agent Client Protocol (ACP) Transport Layer
 * Implements real JSON-RPC 2.0 streaming over stdio for agent subprocesses,
 * with process lifecycle management, timeouts, crash recovery, and cancellation.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type { NormalizedEvent } from './adapter.interface.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export type AcpProcessState =
  | 'OFFLINE'
  | 'INITIALIZING'
  | 'AUTHENTICATING'
  | 'READY'
  | 'BUSY'
  | 'WAITING_FOR_PERMISSION'
  | 'COMPLETED'
  | 'FAILED'
  | 'STOPPING';

export interface AcpTransportConfig {
  executable: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  useMockTransport?: boolean;
}

export class AcpTransport extends EventEmitter {
  private childProcess: ChildProcess | null = null;
  private state: AcpProcessState = 'OFFLINE';
  private pendingRequests = new Map<
    string | number,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private nextRequestId = 1;
  private stdoutBuffer = '';
  private isDisposed = false;

  constructor(private config: AcpTransportConfig) {
    super();
  }

  getState(): AcpProcessState {
    return this.state;
  }

  /**
   * Spawns the agent child process and initializes the ACP session
   */
  async start(): Promise<boolean> {
    if (this.state !== 'OFFLINE') {
      return true;
    }

    this.state = 'INITIALIZING';
    this.emit('stateChange', this.state);

    if (this.config.useMockTransport) {
      this.state = 'READY';
      this.emit('stateChange', this.state);
      return true;
    }

    return new Promise((resolve, reject) => {
      try {
        const safeCwd = (this.config.cwd && fs.existsSync(this.config.cwd)) ? this.config.cwd : os.tmpdir();
        this.childProcess = spawn(this.config.executable, this.config.args || [], {
          cwd: safeCwd,
          env: { ...process.env, ...this.config.env },
          stdio: ['pipe', 'pipe', 'pipe']
        });

        this.childProcess.on('error', (err) => {
          const wasInitializing = this.state === 'INITIALIZING';
          this.state = 'FAILED';
          this.emit('stateChange', this.state);
          this.emit('error', err);
          if (wasInitializing) {
            reject(err);
          }
        });

        this.childProcess.stdout?.on('data', (chunk: Buffer) => {
          this.handleStdoutData(chunk);
        });

        this.childProcess.stderr?.on('data', (chunk: Buffer) => {
          this.emit('stderr', chunk.toString('utf-8'));
        });

        this.childProcess.on('exit', (code, signal) => {
          this.handleProcessExit(code, signal);
        });

        this.state = 'READY';
        this.emit('stateChange', this.state);
        resolve(true);
      } catch (err) {
        this.state = 'FAILED';
        this.emit('stateChange', this.state);
        reject(err);
      }
    });
  }

  /**
   * Sends a JSON-RPC request to the ACP agent process
   */
  async sendRequest<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.state === 'OFFLINE' || this.state === 'FAILED' || this.isDisposed) {
      throw new Error(`Cannot send ACP request: transport is in state ${this.state}`);
    }

    if (this.config.useMockTransport) {
      return this.handleMockRequest<T>(method, params);
    }

    const id = this.nextRequestId++;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params
    };

    return new Promise((resolve, reject) => {
      const timeoutMs = this.config.requestTimeoutMs || 30_000;
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`ACP Request timeout after ${timeoutMs}ms for method ${method}`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      const payload = JSON.stringify(request) + '\n';
      try {
        this.childProcess?.stdin?.write(payload, 'utf-8');
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  /**
   * Sends an asynchronous JSON-RPC notification
   */
  sendNotification(method: string, params: Record<string, unknown> = {}): void {
    if (this.config.useMockTransport) {
      return;
    }

    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params
    };

    this.childProcess?.stdin?.write(JSON.stringify(notification) + '\n', 'utf-8');
  }

  private handleStdoutData(chunk: Buffer): void {
    this.stdoutBuffer += chunk.toString('utf-8');
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const message = JSON.parse(trimmed);
        this.handleIncomingMessage(message);
      } catch {
        // Line wasn't valid JSON, emit as raw text event
        this.emit('rawText', trimmed);
      }
    }
  }

  private handleIncomingMessage(message: any): void {
    // 1. Response to a pending request
    if (message.id !== undefined && this.pendingRequests.has(message.id)) {
      const pending = this.pendingRequests.get(message.id)!;
      this.pendingRequests.delete(message.id);
      clearTimeout(pending.timer);

      if (message.error) {
        pending.reject(new Error(message.error.message || 'ACP JSON-RPC Error'));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // 2. Notification or Event from Agent
    if (message.method) {
      const event: NormalizedEvent = {
        eventId: randomUUID(),
        sessionId: message.params?.sessionId || 'default',
        timestamp: Date.now(),
        type: this.mapMethodToEventType(message.method),
        content: message.params?.content || message.params?.text || JSON.stringify(message.params || {}),
        metadata: message.params
      };

      if (message.method === 'agent/permissionRequest') {
        this.state = 'WAITING_FOR_PERMISSION';
        this.emit('stateChange', this.state);
      }

      this.emit('event', event);
    }
  }

  private mapMethodToEventType(method: string): NormalizedEvent['type'] {
    switch (method) {
      case 'agent/progress':
      case 'agent/textDelta':
        return 'TEXT';
      case 'agent/toolCall':
        return 'TOOL_CALL';
      case 'agent/toolResult':
        return 'TOOL_RESULT';
      case 'agent/thinking':
        return 'THINKING';
      case 'agent/error':
        return 'ERROR';
      default:
        return 'STATUS_CHANGE';
    }
  }

  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    const wasRunning = this.state !== 'COMPLETED' && this.state !== 'STOPPING';
    this.state = code === 0 ? 'COMPLETED' : 'FAILED';
    this.emit('stateChange', this.state);

    // Reject all pending requests
    for (const [id, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`ACP child process exited with code ${code} (${signal}) while awaiting response`));
    }
    this.pendingRequests.clear();

    if (wasRunning && code !== 0) {
      this.emit('crash', { code, signal });
    }
  }

  /**
   * Deterministic mock request handler for unit and automated CI testing
   */
  private handleMockRequest<T>(method: string, params: Record<string, unknown>): T {
    switch (method) {
      case 'initialize':
        return { protocolVersion: 1, capabilities: { sessions: true, streamEvents: true } } as T;
      case 'session/new':
        return { sessionId: `mock-sess-${randomUUID()}`, status: 'ACTIVE' } as T;
      case 'session/prompt': {
        this.state = 'BUSY';
        this.emit('stateChange', this.state);

        // Emit simulated progress events
        setTimeout(() => {
          this.emit('event', {
            eventId: randomUUID(),
            sessionId: params.sessionId as string,
            timestamp: Date.now(),
            type: 'TEXT',
            content: `Agent processing prompt: ${params.prompt || ''}`
          });
          this.state = 'COMPLETED';
          this.emit('stateChange', this.state);
        }, 20);

        return { accepted: true, executionId: `exec-${randomUUID()}` } as T;
      }
      case 'session/cancel':
        this.state = 'COMPLETED';
        this.emit('stateChange', this.state);
        return { cancelled: true } as T;
      default:
        return { ok: true } as T;
    }
  }

  /**
   * Graceful stop and kill
   */
  async stop(): Promise<void> {
    this.isDisposed = true;
    this.state = 'STOPPING';
    this.emit('stateChange', this.state);

    if (this.childProcess) {
      this.childProcess.kill('SIGTERM');

      const forceKillTimer = setTimeout(() => {
        if (this.childProcess && !this.childProcess.killed) {
          this.childProcess.kill('SIGKILL');
        }
      }, 2000);

      await new Promise<void>((resolve) => {
        this.childProcess?.once('exit', () => {
          clearTimeout(forceKillTimer);
          resolve();
        });
      });
    }

    this.state = 'OFFLINE';
    this.emit('stateChange', this.state);
  }
}
