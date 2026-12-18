/**
 * PAMC OpenAI Codex CLI Adapter
 * Uses local `codex` binary (ChatGPT Plus/Pro sign-in or API key).
 * Non-interactive runs: `codex exec --sandbox workspace-write`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile, spawn } from 'node:child_process';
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
import { buildCleanCliEnv } from './cli-env.js';
import { startPulse, touchPulse, endPulse } from '../execution/execution-pulse.js';

const execFileAsync = promisify(execFile);

function codexTimeoutMs(): number {
  const n = Number(process.env.PAMC_CODEX_TIMEOUT_MS || 20 * 60_000);
  return Number.isFinite(n) && n > 0 ? n : 20 * 60_000;
}

/** PAMC already scopes files; nested seatbelt often fails under launchd/agent. */
function codexSandboxMode(chatReadOnly?: boolean): string {
  const env = String(process.env.PAMC_CODEX_SANDBOX || '').trim();
  if (env) return env;
  if (chatReadOnly) return 'read-only';
  // Default full access — workspace-write hits "Operation not permitted" on some hosts.
  return 'danger-full-access';
}

export class CodexCliAdapter implements IIDEAdapter {
  readonly id = 'codex-adapter';
  readonly name = 'OpenAI Codex CLI';
  readonly provider = 'codex';
  readonly runtime = 'cli';

  private activeSessions = new Map<string, AgentSession>();
  private sessionEvents = new Map<string, NormalizedEvent[]>();
  private executionResults = new Map<
    string,
    { success: boolean; output: string; filesChanged?: string[] }
  >();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;

  constructor(options?: { useMockTransport?: boolean }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
  }

  public async resolveBinary(): Promise<string | null> {
    if (this.binaryPath) return this.binaryPath;

    try {
      const { stdout } = await execFileAsync('which', ['codex'], { timeout: 3000 });
      const found = stdout.trim();
      if (found && fs.existsSync(found)) {
        this.binaryPath = found;
        return found;
      }
    } catch {
      /* fall through */
    }

    const home = process.env.HOME || '';
    const candidates = [
      path.join(home, '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.join(home, '.npm-global', 'bin', 'codex')
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.binaryPath = cand;
        return cand;
      }
    }
    return null;
  }

  /** ChatGPT Plus/Pro session or API key via `codex login`. */
  async loginStatus(): Promise<{ loggedIn: boolean; detail: string }> {
    const binary = await this.resolveBinary();
    if (!binary) {
      return { loggedIn: false, detail: 'Codex CLI not installed' };
    }
    try {
      const { stdout, stderr } = await execFileAsync(binary, ['login', 'status'], {
        timeout: 8000,
        env: process.env
      });
      const text = `${stdout || ''}\n${stderr || ''}`.trim();
      const loggedIn = !/not logged in/i.test(text) && !/logged out/i.test(text);
      return { loggedIn, detail: text || (loggedIn ? 'Logged in' : 'Not logged in') };
    } catch (err: any) {
      const msg = String(err?.stderr || err?.stdout || err?.message || '');
      if (/not logged in/i.test(msg)) {
        return { loggedIn: false, detail: 'Not logged in — run: codex login' };
      }
      // exit 1 often means not logged in
      return {
        loggedIn: false,
        detail: msg.trim() || 'Not logged in — run: codex login (ChatGPT Plus/Pro)'
      };
    }
  }

  async discover(): Promise<boolean> {
    if (this.useMockTransport) return true;
    return (await this.resolveBinary()) !== null;
  }

  async connect(): Promise<ConnectionResult> {
    if (this.useMockTransport) {
      return {
        connected: true,
        version: 'Mock Codex CLI [MOCKED_ORCHESTRATION]',
        endpoint: 'mock://codex'
      };
    }

    const binary = await this.resolveBinary();
    if (!binary) {
      return {
        connected: false,
        error:
          'UNSUPPORTED: Codex CLI not installed. Install: curl -fsSL https://chatgpt.com/codex/install.sh | sh'
      };
    }

    let version = 'Codex CLI';
    try {
      const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 5000 });
      version = stdout.trim() || version;
    } catch (err: any) {
      return {
        connected: false,
        error: `Codex binary check failed: ${err.message}`
      };
    }

    const auth = await this.loginStatus();
    if (!auth.loggedIn) {
      return {
        connected: false,
        version,
        endpoint: binary,
        error: `DISCOVERED (BLOCKED: AUTH REQUIRED) — ${auth.detail}. Sign in with ChatGPT Plus: open terminal → codex login`
      };
    }

    return {
      connected: true,
      version,
      endpoint: binary
    };
  }

  async initialize(): Promise<boolean> {
    const conn = await this.connect();
    return conn.connected;
  }

  async healthCheck(): Promise<{ healthy: boolean; details?: string }> {
    const conn = await this.connect();
    return {
      healthy: conn.connected,
      details: conn.connected
        ? `Binary: ${conn.endpoint} (${conn.version}) — ChatGPT auth OK`
        : conn.error || 'Codex CLI unavailable'
    };
  }

  async authenticate(): Promise<boolean> {
    const auth = await this.loginStatus();
    return auth.loggedIn;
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
    const auth = binary ? await this.loginStatus() : { loggedIn: false, detail: 'no binary' };
    if ((!binary || !auth.loggedIn) && !this.useMockTransport) {
      const sessionId = `codex-sess-${randomUUID()}`;
      const session: AgentSession = {
        sessionId,
        adapterId: this.id,
        agentId,
        status: 'DISCONNECTED',
        startedAt: Date.now(),
        metadata: {
          workspacePath,
          error: !binary
            ? 'Codex CLI not installed'
            : 'Codex not logged in — run: codex login'
        }
      };
      this.activeSessions.set(sessionId, session);
      this.sessionEvents.set(sessionId, []);
      return session;
    }

    const sessionId = `codex-sess-${randomUUID()}`;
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
      throw new Error(`Codex session ${sessionId} is not active`);
    }

    const binary = await this.resolveBinary();
    if (!binary && !this.useMockTransport) {
      throw new Error('BLOCKED: Codex CLI binary is not installed.');
    }

    const executionId = `exec-${randomUUID()}`;
    const events = this.sessionEvents.get(sessionId) || [];

    if (this.useMockTransport) {
      events.push({
        eventId: randomUUID(),
        sessionId,
        timestamp: Date.now(),
        type: 'TEXT',
        content: `[MOCKED_ORCHESTRATION] Codex task ${task.taskId}`
      });
      this.executionResults.set(executionId, {
        success: true,
        output: `[MOCKED_ORCHESTRATION] ${task.prompt}`,
        filesChanged: []
      });
      return { executionId, sessionId, taskId: task.taskId, status: 'RUNNING' };
    }

    events.push({
      eventId: randomUUID(),
      sessionId,
      timestamp: Date.now(),
      type: 'TEXT',
      content: `Dispatched task [${task.taskId}] to Codex CLI: ${binary}`
    });

    const cwd = task.workspacePath || process.cwd();
    const prompt = String(task.prompt || task.title || '').trim() || 'Continue the assigned task.';
    const timeout = codexTimeoutMs();

    startPulse({
      taskId: task.taskId,
      executionId,
      provider: 'codex',
      detail: 'Codex CLI starting…'
    });

    // Prefer stdin for long prompts; sandbox from PAMC_CODEX_SANDBOX / danger-full-access
    const sandbox = codexSandboxMode(Boolean(task.context?.chatReadOnly));
    const resumeId =
      typeof task.context?.codexSessionId === 'string' && task.context.codexSessionId.trim()
        ? task.context.codexSessionId.trim()
        : '';
    // Resume same Codex extension/CLI session when bound — keeps IDE ↔ PAMC one thread
    const spawnArgs = resumeId
      ? ['exec', 'resume', resumeId, '--sandbox', sandbox, '--skip-git-repo-check', '-']
      : ['exec', '--sandbox', sandbox, '--trust', '--ephemeral', '--skip-git-repo-check', '-'];
    const result = await new Promise<{ success: boolean; output: string }>((resolve) => {
      const child = spawn(binary!, spawnArgs, {
          cwd,
          env: buildCleanCliEnv(),
          stdio: ['pipe', 'pipe', 'pipe']
        }
      );

      touchPulse(task.taskId, {
        pid: child.pid ?? null,
        chunk: `Codex started (pid=${child.pid ?? '?'})`
      });

      let stdout = '';
      let stderr = '';
      const heartbeat = setInterval(() => {
        touchPulse(task.taskId, { pid: child.pid ?? null });
      }, 10_000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      const finish = (payload: { success: boolean; output: string }) => {
        clearInterval(heartbeat);
        endPulse(task.taskId, payload.success ? 'DONE' : 'DEAD', payload.output.slice(0, 240));
        resolve(payload);
      };

      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        finish({
          success: false,
          output: `Codex exec timed out after ${Math.round(timeout / 1000)}s.\n${stderr.slice(-4000)}\n${stdout.slice(-4000)}`
        });
      }, timeout);

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stdout += text;
        touchPulse(task.taskId, { pid: child.pid ?? null, chunk: text.slice(0, 400) });
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderr += text;
        touchPulse(task.taskId, { pid: child.pid ?? null, chunk: text.slice(0, 400) });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        finish({ success: false, output: `Codex spawn failed: ${err.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const out = (stdout || '').trim() || (stderr || '').trim();
        if (code === 0) {
          finish({ success: true, output: out || 'Codex completed with empty stdout.' });
        } else {
          finish({
            success: false,
            output: `Codex exec exit ${code}: ${out || 'no output'}`
          });
        }
      });

      try {
        child.stdin?.write(prompt);
        child.stdin?.end();
      } catch (err: any) {
        clearTimeout(timer);
        finish({ success: false, output: `Codex stdin failed: ${err.message}` });
      }
    });

    this.executionResults.set(executionId, {
      success: result.success,
      output: result.output,
      filesChanged: []
    });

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

  async getResult(
    executionId: string
  ): Promise<{ success: boolean; output: string; filesChanged?: string[] }> {
    return (
      this.executionResults.get(executionId) || {
        success: false,
        output: `No result for execution ${executionId}`
      }
    );
  }

  async cancelTask(executionId: string): Promise<void> {
    const res = this.executionResults.get(executionId);
    if (res) res.output += ' [CANCELLED]';
  }

  async cancelSession(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (session) session.status = 'COMPLETED';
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
