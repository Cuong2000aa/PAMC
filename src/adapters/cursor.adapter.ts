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
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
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
import { startPulse, touchPulse, endPulse } from '../execution/execution-pulse.js';
import {
  parseAgentStreamChunk,
  formatChatLineForWs
} from './agent-stream-format.js';
import { createCursorChatId, isCursorChatId } from './cursor-chat-bind.js';
import { extractUsageFromAgentOutput } from '../billing/parse-usage.js';
import { unwrapAgentVisibleText } from './agent-output.js';
import { resolveCursorApiKey } from './cursor-keys.js';
import { sanitizeModelForCursorProvider } from './cursor-model.js';
import { buildCleanCliEnv } from './cli-env.js';

const execFileAsync = promisify(execFile);

/** @deprecated use buildCleanCliEnv — kept for tests/imports */
export function buildCursorCliEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildCleanCliEnv(base);
}

function usageFromOutput(output: string): Record<string, unknown> | null {
  const parsed = extractUsageFromAgentOutput(output, { provider: 'cursor', source: 'MEASURED' });
  return parsed?.raw || null;
}

/** Cheap git dirty list — avoid `-uall` (Mobile_ACFC worktrees → multi‑MB / SIGKILL). */
function listGitPorcelainPaths(workspacePath: string): string[] {
  try {
    const out = execFileSync(
      'git',
      [
        '-c',
        'status.branch=false',
        'status',
        '--porcelain',
        '--untracked-files=no',
        '--ignore-submodules=all'
      ],
      {
        cwd: workspacePath,
        encoding: 'utf8',
        timeout: 8_000,
        maxBuffer: 512 * 1024
      }
    );
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^[MADRCU?!]{1,2}\s+/, '').replace(/^.* -> /, ''))
      // Legacy nested PPApp/ under Mobile_ACFC; keep filter harmless for sibling layout
      .filter((p) => p && !p.startsWith('.worktrees/') && !p.startsWith('PPApp/'))
      .slice(0, 400);
  } catch {
    return [];
  }
}

/**
 * Files touched during this run only (post − pre).
 * Tránh fail STRICT_ALLOWLIST vì repo đã bẩn sẵn (.worktrees, PPApp, …).
 */
function listChangedFilesViaGit(workspacePath: string, baseline: Set<string> = new Set()): string[] {
  const now = listGitPorcelainPaths(workspacePath);
  if (baseline.size === 0) return now.slice(0, 500);
  return now.filter((p) => !baseline.has(p)).slice(0, 500);
}

export class CursorAdapter implements IIDEAdapter {
  readonly id = 'cursor-adapter';
  readonly name = 'Cursor IDE Native Adapter';
  readonly provider = 'cursor';
  readonly runtime = 'mcp';

  private activeSessions = new Map<string, AgentSession>();
  private sessionQueues = new Map<string, NormalizedEvent[]>();
  private executionResults = new Map<
    string,
    {
      success: boolean;
      output: string;
      filesChanged?: string[];
      blockedReason?: string;
      status?: ExecutionHandle['status'];
      usage?: Record<string, unknown> | null;
    }
  >();
  private runningProcesses = new Map<string, ChildProcess>();
  private cancelledExecutions = new Set<string>();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;

  constructor(options?: { useMockTransport?: boolean }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
  }

  /**
   * Resolve installed Cursor CLI binary (macOS app bundle + common Linux/PATH locations)
   */
  public getBinaryPath(): string | null {
    if (this.binaryPath) return this.binaryPath;

    const candidates = [
      '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
      path.join(os.homedir(), 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app', 'bin', 'cursor'),
      '/usr/local/bin/cursor',
      '/opt/homebrew/bin/cursor',
      path.join(os.homedir(), '.local', 'bin', 'cursor')
    ];

    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.binaryPath = cand;
        return cand;
      }
    }

    // PATH lookup (Linux / custom installs)
    try {
      const which = process.platform === 'win32' ? 'where' : 'which';
      const stdout = execFileSync(which, ['cursor'], {
        encoding: 'utf8',
        timeout: 3000
      });
      const first = String(stdout || '')
        .split('\n')
        .map((s: string) => s.trim())
        .find(Boolean);
      if (first && fs.existsSync(first)) {
        this.binaryPath = first;
        return first;
      }
    } catch {}

    return null;
  }

  /** Soft-cache for `cursor agent status` (~2.5s CLI). */
  private authStatusCache: {
    at: number;
    value: { authenticated: boolean; reason?: string; details?: string };
  } | null = null;

  private static readonly AUTH_STATUS_TTL_MS = Number(process.env.PAMC_CURSOR_AUTH_TTL_MS || 60_000);

  /**
   * Real check of Cursor agent authentication status
   */
  public async checkAuthStatus(options?: {
    fresh?: boolean;
  }): Promise<{ authenticated: boolean; reason?: string; details?: string }> {
    if (this.useMockTransport) {
      return { authenticated: true, details: 'Mock transport authentication bypass' };
    }

    if (
      resolveCursorApiKey('agent-cursor').apiKey ||
      resolveCursorApiKey('agent-cursor-1').apiKey ||
      resolveCursorApiKey('agent-cursor-2').apiKey
    ) {
      return { authenticated: true, details: 'Cursor API key(s) configured via environment (single or duo)' };
    }

    const now = Date.now();
    if (
      !options?.fresh &&
      this.authStatusCache &&
      now - this.authStatusCache.at < CursorAdapter.AUTH_STATUS_TTL_MS
    ) {
      return this.authStatusCache.value;
    }

    const binary = this.getBinaryPath();
    if (!binary) {
      return { authenticated: false, reason: 'Cursor CLI binary not found on host' };
    }

    try {
      const { stdout, stderr } = await execFileAsync(binary, ['agent', 'status'], {
        timeout: 8000,
        env: buildCleanCliEnv()
      });
      const output = (stdout + ' ' + stderr).trim();
      if (output.includes('Not logged in') || output.includes('unauthenticated')) {
        const value = {
          authenticated: false,
          reason: 'Cursor agent is not authenticated. Run "cursor agent login" or supply CURSOR_API_KEY in environment/secrets.'
        };
        this.authStatusCache = { at: Date.now(), value };
        return value;
      }
      const value = { authenticated: true, details: output };
      this.authStatusCache = { at: Date.now(), value };
      return value;
    } catch (err: any) {
      const msg = err.message || '';
      if (msg.includes('Not logged in')) {
        const value = {
          authenticated: false,
          reason: 'Cursor agent is not authenticated. Run "cursor agent login" or supply CURSOR_API_KEY in environment/secrets.'
        };
        this.authStatusCache = { at: Date.now(), value };
        return value;
      }
      const value = {
        authenticated: false,
        reason: `Failed to verify Cursor agent auth status: ${err.message}`
      };
      // Cache brief negatives too — avoids hammering CLI during parallel npm test / health probes
      this.authStatusCache = { at: Date.now(), value };
      return value;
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
        const { stdout } = await execFileAsync(binary, ['--version'], {
          timeout: 5000,
          env: buildCleanCliEnv()
        });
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
      startPulse({
        taskId: task.taskId,
        executionId,
        provider: 'cursor',
        detail: 'mock transport'
      });
      eventBus.publish('agent.stream_chunk' as any, {
        sessionId,
        taskId: task.taskId,
        provider: 'cursor',
        chunk: chunkMsg
      });
      touchPulse(task.taskId, { chunk: chunkMsg });
      endPulse(task.taskId, 'DONE', 'mock completed');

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
        filesChanged: [],
        status: 'COMPLETED'
      });

      return {
        executionId,
        sessionId,
        taskId: task.taskId,
        status: 'COMPLETED'
      };
    }

    // Real Cursor CLI execution via `cursor agent` with live streaming
    const binary = this.getBinaryPath();
    if (!binary) {
      throw new Error('Cursor CLI binary not available for real execution');
    }

    // Reuse durable CLI chat (history) when mission/project bound a chat id
    let chatId =
      typeof task.context?.cursorChatId === 'string' && isCursorChatId(task.context.cursorChatId)
        ? String(task.context.cursorChatId).trim()
        : '';
    let createdChat = false;
    if (!chatId) {
      const fresh = createCursorChatId(binary);
      if (fresh) {
        chatId = fresh;
        createdChat = true;
      }
    }

    const args = [
      'agent',
      '--print',
      '--output-format',
      'json',
      '--workspace',
      task.workspacePath,
      // Non-interactive trust for PAMC-managed workspaces (sandbox / mission repos)
      '--trust'
    ];
    if (task.context?.chatReadOnly) args.push('--mode', 'ask');
    // Sanitize → Cursor Models only. Default composer-2.5 (Auto bills as API on Pro).
    const rawModel =
      typeof task.context?.model === 'string' ? task.context.model.trim() : '';
    let requestedModel =
      sanitizeModelForCursorProvider(rawModel) ||
      sanitizeModelForCursorProvider(process.env.PAMC_CURSOR_MODEL || 'composer-2.5') ||
      'composer-2.5';
    const requestedEffort =
      typeof task.context?.reasoningEffort === 'string' &&
      task.context.reasoningEffort.trim() &&
      task.context.reasoningEffort.trim() !== 'default'
        ? task.context.reasoningEffort.trim()
        : '';
    if (requestedModel && requestedEffort && !requestedModel.includes('[') && !/-(low|medium|high|xhigh)(-fast)?$/i.test(requestedModel)) {
      requestedModel = `${requestedModel}[effort=${requestedEffort}]`;
    }
    if (requestedModel) {
      args.push('--model', requestedModel);
    }
    if (chatId) {
      args.push('--resume', chatId);
    }
    // Default: login/subscription session (Cursor Models). --api-key forces API /
    // Other Models billing and hits Spend Limit even when Composer pool remains.
    const useApiKey = String(process.env.PAMC_CURSOR_USE_API_KEY || '').trim() === '1';
    if (useApiKey) {
      const agentId =
        (typeof task.context?.cursorAgentId === 'string' && task.context.cursorAgentId) ||
        (typeof task.context?.agentId === 'string' && task.context.agentId) ||
        null;
      const keyInfo = resolveCursorApiKey(agentId);
      if (keyInfo.apiKey) {
        args.push('--api-key', keyInfo.apiKey);
      }
    }
    args.push(task.prompt);

    let stdoutData = '';
    let stderrData = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    this.cancelledExecutions.delete(executionId);

    // Baseline dirty set — chỉ report file mới đụng trong lần chạy này
    const gitBaseline = new Set(listGitPorcelainPaths(task.workspacePath));

    // Pulse BEFORE spawn so UI shows realtime proof immediately (no OOM snapshot first)
    startPulse({
      taskId: task.taskId,
      executionId,
      provider: 'cursor',
      pid: null,
      detail: 'Cursor sắp spawn…'
    });
    eventBus.publish('agent.stream_chunk' as any, {
      sessionId,
      taskId: task.taskId,
      provider: 'cursor',
      kind: 'system',
      chunk: chatId
        ? `▶ Cursor ${createdChat ? 'create-chat' : 'resume'} ${chatId}${
            task.context?.cursorChatName ? ` (“${task.context.cursorChatName}”)` : ''
          }`
        : '▶ Cursor đang khởi động agent (chat mới, chưa bind id)…'
    });

    const publishChat = (raw: string, from: 'stdout' | 'stderr') => {
      const parsed = parseAgentStreamChunk(raw, from === 'stdout' ? stdoutBuf : stderrBuf);
      if (from === 'stdout') stdoutBuf = parsed.buffer;
      else stderrBuf = parsed.buffer;
      for (const line of parsed.lines) {
        const text = formatChatLineForWs(line);
        touchPulse(task.taskId, {
          chunk: text,
          pid: this.runningProcesses.get(executionId)?.pid ?? null
        });
        eventBus.publish('agent.stream_chunk' as any, {
          sessionId,
          taskId: task.taskId,
          provider: 'cursor',
          kind: line.kind,
          toolName: line.toolName,
          chunk: text
        });
      }
    };

    try {
      // detached PGID: agent SIGKILL/OOM không kéo theo PAMC server
      const child = spawn(binary, args, {
        cwd: task.workspacePath,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildCleanCliEnv()
      });
      this.runningProcesses.set(executionId, child);
      touchPulse(task.taskId, {
        pid: child.pid ?? null,
        chunk: `Cursor agent started (pid=${child.pid ?? '?'})`
      });
      eventBus.publish('agent.stream_chunk' as any, {
        sessionId,
        taskId: task.taskId,
        provider: 'cursor',
        kind: 'system',
        chunk: `Cursor agent started (pid=${child.pid ?? '?'}) — đang chờ suy nghĩ / tool…`
      });

      // Heartbeat: only refresh lastActivityAt — do NOT overwrite chat preview
      const heartbeat = setInterval(() => {
        touchPulse(task.taskId, { pid: child.pid ?? null });
      }, 10_000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      const capAppend = (buf: string, add: string, max = 1_500_000) =>
        buf.length >= max ? buf : buf + add.slice(0, Math.max(0, max - buf.length));

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        stdoutData = capAppend(stdoutData, text);
        queue.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'TEXT',
          content: text
        });
        publishChat(text, 'stdout');
      });

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderrData = capAppend(stderrData, text);
        queue.push({
          eventId: randomUUID(),
          sessionId,
          timestamp: Date.now(),
          type: 'TEXT',
          content: text
        });
        publishChat(text, 'stderr');
      });

      const timeoutMs = Number(process.env.PAMC_CURSOR_TIMEOUT_MS || 20 * 60 * 1000);
      let exitCode: number | null;
      try {
        exitCode = await new Promise<number | null>((resolve, reject) => {
          const timer = setTimeout(() => {
            try {
              child.kill('SIGTERM');
            } catch {
              /* ignore */
            }
            setTimeout(() => {
              try {
                if (!child.killed) child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }, 5_000);
            this.runningProcesses.delete(executionId);
            reject(new Error(`Cursor agent timed out after ${timeoutMs}ms`));
          }, timeoutMs);

          child.on('close', (code) => {
            clearTimeout(timer);
            this.runningProcesses.delete(executionId);
            resolve(code);
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            this.runningProcesses.delete(executionId);
            reject(err);
          });
        });
      } finally {
        clearInterval(heartbeat);
      }

      // Flush trailing partial JSON line
      if (stdoutBuf.trim()) publishChat('\n', 'stdout');
      if (stderrBuf.trim()) publishChat('\n', 'stderr');

      const filesChanged = listChangedFilesViaGit(task.workspacePath, gitBaseline);
      const chatStamp = chatId ? `\nPAMC_CURSOR_CHAT_ID=${chatId}` : '';
      const rawOut = stdoutData || stderrData || '';
      // Keep full stream for usage parsing; expose unwrapped `.result` text to chat/missions
      const usage = usageFromOutput(rawOut);
      const visible = unwrapAgentVisibleText(rawOut) || rawOut;

      if (this.cancelledExecutions.has(executionId)) {
        endPulse(task.taskId, 'DEAD', 'cancelled');
        const cancelOut = `${visible || rawOut} [CANCELLED]${chatStamp}`;
        this.executionResults.set(executionId, {
          success: false,
          output: cancelOut,
          filesChanged,
          status: 'CANCELLED',
          usage: usage || usageFromOutput(cancelOut)
        });
        session.status = 'FAILED';
        return { executionId, sessionId, taskId: task.taskId, status: 'CANCELLED' };
      }

      if (exitCode === 0) {
        endPulse(task.taskId, 'DONE', 'cursor exit 0');
        const okOut =
          (visible || rawOut || `Cursor agent task ${task.taskId} finished`) + chatStamp;
        this.executionResults.set(executionId, {
          success: true,
          output: okOut,
          filesChanged,
          status: 'COMPLETED',
          usage
        });
        session.status = 'ACTIVE';
        return { executionId, sessionId, taskId: task.taskId, status: 'COMPLETED' };
      }

      endPulse(task.taskId, 'DEAD', `cursor exit ${exitCode}`);
      session.status = 'FAILED';
      const failOut = `Cursor agent process exited with code ${exitCode}: ${visible || stderrData || stdoutData}${chatStamp}`;
      this.executionResults.set(executionId, {
        success: false,
        output: failOut,
        filesChanged,
        status: 'FAILED',
        usage: usage || usageFromOutput(failOut)
      });
      return { executionId, sessionId, taskId: task.taskId, status: 'FAILED' };
    } catch (err: any) {
      endPulse(task.taskId, 'DEAD', err.message);
      session.status = 'FAILED';
      const chatStamp =
        typeof task.context?.cursorChatId === 'string' && isCursorChatId(task.context.cursorChatId)
          ? `\nPAMC_CURSOR_CHAT_ID=${String(task.context.cursorChatId).trim()}`
          : '';
      this.executionResults.set(executionId, {
        success: false,
        output: `Cursor agent execution failed: ${err.message}${chatStamp}`,
        filesChanged: listChangedFilesViaGit(task.workspacePath, gitBaseline),
        status: 'FAILED'
      });
      return { executionId, sessionId, taskId: task.taskId, status: 'FAILED' };
    }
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

  async getResult(executionId: string): Promise<{
    success: boolean;
    output: string;
    filesChanged?: string[];
    blockedReason?: string;
    usage?: Record<string, unknown> | null;
  }> {
    const result = this.executionResults.get(executionId);
    if (!result) {
      return { success: false, output: `No result record found for execution ${executionId}` };
    }
    return result;
  }

  async cancelTask(executionId: string): Promise<void> {
    this.cancelledExecutions.add(executionId);
    const runningProc = this.runningProcesses.get(executionId);
    if (runningProc) {
      try {
        runningProc.kill('SIGTERM');
      } catch {}
      this.runningProcesses.delete(executionId);
    }
    const result = this.executionResults.get(executionId);
    if (result) {
      result.success = false;
      result.output += ' [CANCELLED]';
      result.status = 'CANCELLED';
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

