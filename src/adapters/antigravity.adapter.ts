/**
 * PAMC Antigravity Adapter
 * Native integration via Agent Client Protocol (ACP) and Antigravity AgentAPI process.
 * Real lifecycle: new-conversation → send-message → poll get-conversation-metadata → terminal status.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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
import { WorkspaceSnapshotTracker } from '../workspace/workspace-manager.js';
import {
  attachConversationToProject,
  formatProjectConversationTitle,
  projectFolderName,
  resolveWorkspaceConversation,
  saveWorkspaceConversation
} from './antigravity-projects.js';
import { startPulse, touchPulse, endPulse } from '../execution/execution-pulse.js';
import { formatChatLineForWs, type StreamChatKind } from './agent-stream-format.js';

const execFileAsync = promisify(execFile);

/** Faster infra failover (was 15m — ops often hung looking "LIVE"). Override via PAMC_ANTI_TIMEOUT_MS. */
const DEFAULT_ANTI_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 2500;

export type AntigravityCliRunner = (
  binary: string,
  args: string[],
  options?: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string }
) => Promise<{ stdout: string; stderr: string }>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseConversationId(stdout: string): string {
  const text = stdout.trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    return (
      parsed?.response?.newConversation?.conversationId ||
      parsed?.newConversation?.conversationId ||
      parsed?.conversationId ||
      parsed?.id ||
      ''
    );
  } catch {
    const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    return m ? m[0] : '';
  }
}

export function getLastUserInputStepIndex(
  conversationId: string,
  brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain')
): number {
  const compactPath = path.join(brainRoot, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(compactPath)) return -1;
  try {
    const lines = fs.readFileSync(compactPath, 'utf8').split('\n').filter(Boolean);
    let maxStep = -1;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (typeof obj.step_index === 'number' && obj.step_index > maxStep) {
          maxStep = obj.step_index;
        }
      } catch {}
    }
    return maxStep;
  } catch {
    return -1;
  }
}

/**
 * Extract the latest completed assistant reply from Antigravity's on-disk transcript.jsonl
 * strictly with `step_index > minStepIndex` (falling back to transcript_full.jsonl if content was truncated).
 */
export function extractLatestAssistantReply(
  conversationId: string,
  brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
  minStepIndex = -1
): string {
  const logsDir = path.join(brainRoot, conversationId, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (!fs.existsSync(compactPath)) return '';
  try {
    const lines = fs.readFileSync(compactPath, 'utf8').split('\n').filter(Boolean);
    const parsed: any[] = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : parsed.length;
        if (minStepIndex < 0 || stepIdx > minStepIndex) {
          parsed.push(obj);
        }
      } catch {}
    }
    for (let i = parsed.length - 1; i >= 0; i--) {
      const entry = parsed[i];
      if (entry?.type === 'PLANNER_RESPONSE' && entry?.status === 'DONE' && typeof entry?.content === 'string' && entry.content.trim()) {
        const truncated = Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
        if (truncated) {
          const fullPath = path.join(logsDir, 'transcript_full.jsonl');
          if (fs.existsSync(fullPath)) {
            const fullLines = fs.readFileSync(fullPath, 'utf8').split('\n').filter(Boolean);
            for (let j = fullLines.length - 1; j >= 0; j--) {
              try {
                const fullObj = JSON.parse(fullLines[j]);
                if (fullObj.step_index === entry.step_index && typeof fullObj.content === 'string' && fullObj.content.trim()) {
                  return fullObj.content.trim();
                }
              } catch {}
            }
          }
        }
        return entry.content.trim();
      }
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Read Antigravity on-disk conversation DB for step completion.
 * Observed: terminal steps use status=3; empty/missing DB → UNKNOWN.
 */
export function inspectConversationDatabase(
  conversationId: string,
  minStepIdx = -1
): {
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  detail: string;
  stepCount: number;
} {
  const dbPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'conversations',
    `${conversationId}.db`
  );
  if (!fs.existsSync(dbPath)) {
    return { state: 'UNKNOWN', detail: `conversation db missing: ${dbPath}`, stepCount: 0 };
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx').all() as Array<{
      idx: number;
      step_type: number;
      status: number;
    }>;
    db.close();
    if (!rows.length) {
      return { state: 'RUNNING', detail: 'conversation db has zero steps', stepCount: 0 };
    }
    const relevant = minStepIdx >= 0 ? rows.filter((r) => Number(r.idx) > minStepIdx) : rows;
    if (minStepIdx >= 0 && relevant.length === 0) {
      return {
        state: 'RUNNING',
        detail: `conversation db steps=${rows.length} waiting for steps after idx=${minStepIdx}`,
        stepCount: rows.length
      };
    }
    const statuses = relevant.map((r) => Number(r.status));
    const hasError = statuses.some((s) => s === 4 || s === 5);
    if (hasError) {
      return { state: 'FAILED', detail: `step error statuses=${statuses.join(',')}`, stepCount: rows.length };
    }
    const hasActive = statuses.some((s) => s === 0 || s === 1 || s === 2);
    const lastStatus = Number(rows[rows.length - 1]?.status);
    // status 3 = DONE, status 7 = CANCELLED/SKIPPED (may appear in older or skipped steps)
    const isTerminal = !hasActive && (lastStatus === 3 || lastStatus === 7);
    // Require at least a user+assistant pair (idx 0 + 1) on fresh conversations before declaring complete
    if (isTerminal && (minStepIdx >= 0 || rows.length >= 2)) {
      return {
        state: 'COMPLETED',
        detail: `conversation db steps=${rows.length} turn terminal (${statuses.slice(-6).join(',')})`,
        stepCount: rows.length
      };
    }
    return {
      state: 'RUNNING',
      detail: `conversation db steps=${rows.length} statuses=${statuses.slice(-8).join(',')}`,
      stepCount: rows.length
    };
  } catch (err: any) {
    return { state: 'UNKNOWN', detail: `conversation db read error: ${err.message}`, stepCount: 0 };
  }
}

/**
 * Interpret agentapi get-conversation-metadata JSON into a coarse lifecycle state.
 */
export function interpretConversationMetadata(raw: string): {
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'UNKNOWN';
  detail: string;
} {
  const text = (raw || '').trim();
  if (!text) return { state: 'UNKNOWN', detail: 'empty metadata' };
  if (/ANTIGRAVITY_LS_ADDRESS is not set/i.test(text)) {
    return { state: 'FAILED', detail: text };
  }
  try {
    const parsed = JSON.parse(text);
    const blob = JSON.stringify(parsed).toLowerCase();
    const status =
      parsed?.status ||
      parsed?.state ||
      parsed?.conversation?.status ||
      parsed?.response?.status ||
      parsed?.metadata?.status ||
      '';
    const statusStr = String(status).toLowerCase();

    if (
      /failed|error|cancelled|canceled|aborted/.test(statusStr) ||
      parsed?.error ||
      parsed?.failed === true
    ) {
      return { state: 'FAILED', detail: text.slice(0, 2000) };
    }
    if (
      /completed|complete|done|finished|idle|succeeded|success/.test(statusStr) ||
      parsed?.completed === true ||
      parsed?.done === true
    ) {
      return { state: 'COMPLETED', detail: text.slice(0, 2000) };
    }
    if (/running|in_progress|busy|active|pending|thinking|streaming/.test(statusStr)) {
      return { state: 'RUNNING', detail: text.slice(0, 2000) };
    }
    // Heuristic: presence of assistant turn + no active flag → completed
    if (blob.includes('assistant') && !blob.includes('"running"') && !blob.includes('in_progress')) {
      return { state: 'COMPLETED', detail: text.slice(0, 2000) };
    }
    return { state: 'RUNNING', detail: text.slice(0, 2000) };
  } catch {
    const lower = text.toLowerCase();
    if (/failed|error/.test(lower)) return { state: 'FAILED', detail: text.slice(0, 2000) };
    if (/completed|done|finished/.test(lower)) return { state: 'COMPLETED', detail: text.slice(0, 2000) };
    return { state: 'UNKNOWN', detail: text.slice(0, 2000) };
  }
}

export class AntigravityAdapter implements IIDEAdapter {
  readonly id = 'antigravity-adapter';
  readonly name = 'Google Antigravity Native ACP Adapter';
  readonly provider = 'antigravity';
  readonly runtime = 'acp';

  private activeSessions = new Map<string, AgentSession>();
  private sessionEvents = new Map<string, NormalizedEvent[]>();
  private sessionTransports = new Map<string, AcpTransport>();
  private executionResults = new Map<
    string,
    { success: boolean; output: string; filesChanged?: string[]; status?: ExecutionHandle['status'] }
  >();
  private binaryPath: string | null = null;
  public useMockTransport: boolean = false;
  private cliRunner: AntigravityCliRunner;
  private snapshotTracker = new WorkspaceSnapshotTracker();
  private cancelledExecutions = new Set<string>();
  private activeTaskBySession = new Map<string, string>();
  /** Serialize same-workspace dispatches so concurrent tasks share 1 thread instead of racing */
  private workspaceLocks = new Map<string, Promise<void>>();
  /** Dedup chat lines extracted from Antigravity metadata polls */
  private streamedMetaBits = new Set<string>();

  constructor(options?: { useMockTransport?: boolean; cliRunner?: AntigravityCliRunner }) {
    if (options?.useMockTransport !== undefined) {
      this.useMockTransport = options.useMockTransport;
    }
    this.cliRunner =
      options?.cliRunner ||
      (async (binary, args, opts) => {
        try {
          const { stdout, stderr } = await execFileAsync(binary, args, {
            timeout: opts?.timeout ?? 120_000,
            env: opts?.env,
            cwd: opts?.cwd,
            maxBuffer: 16 * 1024 * 1024
          });
          return { stdout: String(stdout || ''), stderr: String(stderr || '') };
        } catch (err: any) {
          // Node mặc định nhét cả argv (prompt khổng lồ) vào message → UI đỏ spam vô nghĩa
          const cmd = args[0] || 'agentapi';
          const code = err.code || err.status || 'ERR';
          const stderr = String(err.stderr || '').trim().slice(0, 800);
          const stdout = String(err.stdout || '').trim().slice(0, 400);
          throw new Error(
            `agentapi ${cmd} failed (${code})${stderr ? `: ${stderr}` : ''}${
              stdout ? ` | stdout=${stdout}` : ''
            }`
          );
        }
      });
  }

  /** Expose for tests — inject mock CLI. */
  setCliRunner(runner: AntigravityCliRunner): void {
    this.cliRunner = runner;
  }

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

  private isPidAlive(pid?: number): boolean {
    if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Discover live Language Server HTTP port + CSRF from Antigravity daemon hub_*.json.
   * Always prefers a live hub_*.json process over an inherited ANTIGRAVITY_LS_ADDRESS
   * (which becomes stale whenever Antigravity restarts on a new port).
   */
  public discoverLanguageServer(): { address: string; csrfToken: string | null; hubFile?: string } {
    if (process.env.PAMC_FORCE_ANTIGRAVITY_LS_ADDRESS === '1' && process.env.ANTIGRAVITY_LS_ADDRESS) {
      return {
        address: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || null
      };
    }
    const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    try {
      if (fs.existsSync(daemonDir)) {
        const hubs = fs
          .readdirSync(daemonDir)
          .filter((f) => /^hub_\d+\.json$/.test(f))
          .map((f) => path.join(daemonDir, f))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        let firstPortMatch: { address: string; csrfToken: string | null; hubFile: string } | null = null;
        for (const hubFile of hubs) {
          try {
            const hub = JSON.parse(fs.readFileSync(hubFile, 'utf8')) as {
              httpPort?: number;
              httpsPort?: number;
              csrfToken?: string;
              pid?: number;
            };
            if (!hub.httpPort) continue;
            const candidate = {
              address: `127.0.0.1:${hub.httpPort}`,
              csrfToken: hub.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || null,
              hubFile
            };
            if (this.isPidAlive(hub.pid)) {
              return candidate;
            }
            if (!firstPortMatch) firstPortMatch = candidate;
          } catch {}
        }
        if (firstPortMatch && !process.env.ANTIGRAVITY_LS_ADDRESS) {
          return firstPortMatch;
        }
      }
    } catch {}
    if (process.env.ANTIGRAVITY_LS_ADDRESS) {
      return {
        address: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || null
      };
    }
    return { address: 'localhost:5387', csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || null };
  }

  private agentEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const ls = this.discoverLanguageServer();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ...extra
    };
    // Never inherit a parent Antigravity agent's identity (causes cross-project PermissionDenied on send-message)
    delete env.ANTIGRAVITY_PROJECT_ID;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    delete env.ANTIGRAVITY_TRAJECTORY_ID;
    delete env.ANTIGRAVITY_SOURCE_METADATA;
    delete env.ANTIGRAVITY_AGENT;
    if (ls.csrfToken) {
      env.ANTIGRAVITY_CSRF_TOKEN = ls.csrfToken;
    }
    return env;
  }

  private timeoutMs(): number {
    const raw = process.env.PAMC_ANTI_TIMEOUT_MS;
    const n = raw ? Number(raw) : DEFAULT_ANTI_TIMEOUT_MS;
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_ANTI_TIMEOUT_MS;
  }

  private pollIntervalMs(): number {
    const raw = process.env.PAMC_ANTI_POLL_MS;
    const n = raw ? Number(raw) : DEFAULT_POLL_INTERVAL_MS;
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_POLL_INTERVAL_MS;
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
        const { stdout, stderr } = await this.cliRunner(binary, ['--help'], {
          timeout: 5000,
          env: this.agentEnv()
        });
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
    const safeCwd = workspacePath && fs.existsSync(workspacePath) ? workspacePath : os.tmpdir();

    const session: AgentSession = {
      sessionId,
      adapterId: this.id,
      agentId,
      status: 'ACTIVE',
      startedAt: Date.now(),
      metadata: { workspacePath: safeCwd, protocol: 'ACP/1.0', binary: binary || 'mock' }
    };

    // Real task execution uses agentapi CLI (new-conversation / send-message / metadata).
    // ACP stdio transport is only for mock/dev; never block session create on a live LS spawn.
    const transport = new AcpTransport({
      executable: binary || 'agentapi',
      cwd: safeCwd,
      useMockTransport: true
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

  private mapEventKind(type: NormalizedEvent['type']): StreamChatKind {
    if (type === 'ERROR') return 'error';
    if (type === 'STATUS_CHANGE') return 'system';
    if (type === 'TOOL_CALL' || type === 'TOOL_RESULT') return 'tool';
    if (type === 'THINKING') return 'thinking';
    return 'assistant';
  }

  private pushEvent(sessionId: string, type: NormalizedEvent['type'], content: string): void {
    const events = this.sessionEvents.get(sessionId) || [];
    events.push({
      eventId: randomUUID(),
      sessionId,
      timestamp: Date.now(),
      type,
      content
    });
    this.sessionEvents.set(sessionId, events);
    const taskId = this.activeTaskBySession.get(sessionId);
    const kind = this.mapEventKind(type);
    const text = formatChatLineForWs({ kind, text: content });
    if (taskId) touchPulse(taskId, { chunk: text });
    eventBus.publish('agent.stream_chunk' as any, {
      sessionId,
      taskId,
      provider: 'antigravity',
      kind,
      chunk: text
    });
  }

  /** Pull assistant / thinking / tool snippets from metadata JSON into Live Agent Stream. */
  private streamMetadataChatBits(sessionId: string, raw: string): void {
    if (!raw || raw.length < 8) return;
    let obj: any;
    try {
      obj = JSON.parse(raw);
    } catch {
      return;
    }
    const bits: Array<{ type: NormalizedEvent['type']; text: string }> = [];
    const walk = (node: unknown, depth = 0) => {
      if (node == null || depth > 6) return;
      if (typeof node === 'string') {
        if (node.length > 40 && !/^https?:\/\//.test(node) && !node.includes('{')) {
          bits.push({ type: 'TEXT', text: node.slice(0, 1500) });
        }
        return;
      }
      if (Array.isArray(node)) {
        node.slice(-8).forEach((n) => walk(n, depth + 1));
        return;
      }
      if (typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      const role = String(o.role || o.type || o.kind || '').toLowerCase();
      const text =
        (typeof o.text === 'string' && o.text) ||
        (typeof o.content === 'string' && o.content) ||
        (typeof o.message === 'string' && o.message) ||
        '';
      if (text && text.length > 8) {
        let type: NormalizedEvent['type'] = 'TEXT';
        if (role.includes('think') || role === 'reasoning') type = 'THINKING';
        else if (role.includes('tool') || role.includes('function')) type = 'TOOL_CALL';
        else if (role.includes('error')) type = 'ERROR';
        bits.push({ type, text: text.slice(0, 1500) });
      }
      if (o.messages) walk(o.messages, depth + 1);
      if (o.steps) walk(o.steps, depth + 1);
      if (o.history) walk(o.history, depth + 1);
      if (o.lastMessage) walk(o.lastMessage, depth + 1);
      if (o.assistantMessage) walk(o.assistantMessage, depth + 1);
    };
    walk(obj);
    for (const bit of bits.slice(-6)) {
      const key = `${sessionId}:${bit.type}:${bit.text.slice(0, 120)}`;
      if (this.streamedMetaBits.has(key)) continue;
      this.streamedMetaBits.add(key);
      if (this.streamedMetaBits.size > 500) {
        const drop = [...this.streamedMetaBits].slice(0, 200);
        drop.forEach((k) => this.streamedMetaBits.delete(k));
      }
      this.pushEvent(sessionId, bit.type, bit.text);
    }
  }

  private async snapshotDelta(workspacePath: string, run: () => Promise<void>): Promise<string[]> {
    const pre = await this.snapshotTracker.takeSnapshot(workspacePath);
    await run();
    const post = await this.snapshotTracker.takeSnapshot(workspacePath);
    const delta = this.snapshotTracker.computeDelta(pre, post);
    return [...delta.created, ...delta.modified];
  }

  private async pollConversationUntilTerminal(
    binary: string,
    conversationId: string,
    sessionId: string,
    executionId: string,
    minStepCount = 0,
    minUserStepIndex = -1
  ): Promise<{ state: 'COMPLETED' | 'FAILED'; detail: string }> {
    const deadline = Date.now() + this.timeoutMs();
    let lastDetail = '';
    let unknownStreak = 0;
    let lastStreamKey = '';
    const taskId = this.activeTaskBySession.get(sessionId);
    const transcriptPath = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    );

    while (Date.now() < deadline) {
      if (this.cancelledExecutions.has(executionId)) {
        return { state: 'FAILED', detail: 'CANCELLED by PAMC' };
      }
      try {
        // Prefer on-disk conversation DB — metadata RPC often lacks a terminal status field
        const dbState = inspectConversationDatabase(conversationId, minUserStepIndex);
        const hasNewSteps = minStepCount <= 0 || dbState.stepCount > minStepCount;
        const effectiveDbState =
          dbState.state === 'COMPLETED' && !hasNewSteps ? 'RUNNING' : dbState.state;
        const dbKey = `db:${effectiveDbState}:${dbState.stepCount}:${dbState.detail}`;
        // Heartbeat pulse every poll (proves Anti still alive) — only stream when status changes
        if (taskId) touchPulse(taskId, { chunk: `Anti ${effectiveDbState} · ${dbState.stepCount} bước` });
        if (dbKey !== lastStreamKey) {
          lastStreamKey = dbKey;
          this.pushEvent(
            sessionId,
            'STATUS_CHANGE',
            `Antigravity đang chạy — ${effectiveDbState} (${dbState.detail})`
          );
        }
        if (effectiveDbState === 'COMPLETED') {
          const hasTranscript = fs.existsSync(transcriptPath);
          const reply = extractLatestAssistantReply(conversationId, undefined, minUserStepIndex);
          if (reply) {
            return { state: 'COMPLETED', detail: reply };
          }
          if (!hasTranscript) {
            return { state: 'COMPLETED', detail: dbState.detail };
          }
          // Transcript exists but final PLANNER_RESPONSE for this turn hasn't landed yet (tool-call gap) — keep polling
        }
        if (effectiveDbState === 'FAILED') {
          return { state: 'FAILED', detail: dbState.detail };
        }

        const { stdout, stderr } = await this.cliRunner(
          binary,
          ['get-conversation-metadata', conversationId],
          { timeout: 30_000, env: this.agentEnv() }
        );
        const raw = stdout || stderr;
        lastDetail = raw;
        const interpreted = interpretConversationMetadata(raw);
        const metaKey = `meta:${interpreted.state}:${interpreted.detail.slice(0, 120)}`;
        if (metaKey !== lastStreamKey && interpreted.state !== 'UNKNOWN') {
          lastStreamKey = metaKey;
          this.pushEvent(
            sessionId,
            interpreted.state === 'FAILED' ? 'ERROR' : 'STATUS_CHANGE',
            `Antigravity metadata → ${interpreted.state}${interpreted.detail ? `: ${interpreted.detail.slice(0, 500)}` : ''}`
          );
        }
        // Surface readable assistant text from metadata JSON when present
        this.streamMetadataChatBits(sessionId, raw);
        if (interpreted.state === 'COMPLETED') {
          const hasTranscript = fs.existsSync(transcriptPath);
          const reply = extractLatestAssistantReply(conversationId, undefined, minUserStepIndex);
          if (reply) {
            return { state: 'COMPLETED', detail: reply };
          }
          if (!hasTranscript && (hasNewSteps || dbState.state === 'UNKNOWN')) {
            return { state: 'COMPLETED', detail: interpreted.detail };
          }
        }
        if (interpreted.state === 'FAILED') {
          return { state: 'FAILED', detail: interpreted.detail };
        }
        if (interpreted.state === 'UNKNOWN' && dbState.state === 'UNKNOWN') {
          unknownStreak += 1;
          if (unknownStreak >= 5 && raw.trim().length > 20 && !/error/i.test(raw)) {
            const reply = extractLatestAssistantReply(conversationId);
            return { state: 'COMPLETED', detail: reply || raw.slice(0, 2000) };
          }
        } else {
          unknownStreak = 0;
        }
      } catch (err: any) {
        lastDetail = err.message || String(err);
        this.pushEvent(sessionId, 'TEXT', `Metadata poll error: ${lastDetail}`);
      }
      await sleep(this.pollIntervalMs());
    }
    return {
      state: 'FAILED',
      detail: `Antigravity timeout after ${this.timeoutMs()}ms. Last metadata: ${lastDetail.slice(0, 1500)}`
    };
  }

  private async withWorkspaceLock<T>(workspacePath: string, fn: () => Promise<T>): Promise<T> {
    const key = path.resolve(workspacePath || os.tmpdir());
    const prev = this.workspaceLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.workspaceLocks.set(key, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.workspaceLocks.get(key) === next) {
        this.workspaceLocks.delete(key);
      }
    }
  }

  async sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle> {
    const session = this.activeSessions.get(sessionId);
    const transport = this.sessionTransports.get(sessionId);

    if (!session || !transport || session.status === 'FAILED' || session.status === 'DISCONNECTED') {
      throw new Error(`Antigravity session ${sessionId} is not active`);
    }

    const executionId = `exec-${randomUUID()}`;
    this.cancelledExecutions.delete(executionId);
    session.status = 'BUSY';
    this.activeTaskBySession.set(sessionId, task.taskId);
    startPulse({
      taskId: task.taskId,
      executionId,
      provider: 'antigravity',
      detail: `Antigravity dispatch: ${task.title}`
    });

    this.pushEvent(sessionId, 'TEXT', `Dispatched task [${task.taskId}] via ACP: ${task.title}`);

    const binary = this.getBinaryPath();
    if (binary && !this.useMockTransport) {
      let antiConversationId = '';
      try {
        let filesChanged: string[] = [];
        let terminal: { state: 'COMPLETED' | 'FAILED'; detail: string } = {
          state: 'FAILED',
          detail: 'not started'
        };

        filesChanged = await this.withWorkspaceLock(task.workspacePath, async () =>
          this.snapshotDelta(task.workspacePath, async () => {
            const folder = projectFolderName(task.workspacePath);
            const projectThreadTitle = `[${folder}] PAMC Brain`;
            const explicitId =
              typeof task.context?.antigravityConversationId === 'string'
                ? String(task.context.antigravityConversationId).trim()
                : '';
            const resolved = resolveWorkspaceConversation(task.workspacePath, explicitId);

            let convId = resolved.conversationId || '';
            let preStepCount = 0;
            let preUserStepIndex = -1;
            if (convId) {
              antiConversationId = convId;
              preStepCount = inspectConversationDatabase(convId).stepCount;
              preUserStepIndex = getLastUserInputStepIndex(convId);
              this.pushEvent(
                sessionId,
                'STATUS_CHANGE',
                `Reusing Antigravity conversation: ${convId} (${resolved.source}${resolved.inProjectFolder ? ', in Project folder' : ''})`
              );
              try {
                await this.cliRunner(
                  binary,
                  [
                    'send-message',
                    convId,
                    `PAMC task ${task.taskId}: ${task.title}\n\n${task.prompt.slice(0, 100_000)}`
                  ],
                  { timeout: 120_000, env: this.agentEnv(), cwd: task.workspacePath }
                );
              } catch (err: any) {
                const msg = String(err?.message || err || '');
                const missingConv = /not found|unknown conversation|does not exist|no such|invalid.*conversation/i.test(
                  msg
                );
                if (!missingConv) {
                  throw err;
                }
                this.pushEvent(
                  sessionId,
                  'TEXT',
                  `Reused conversation ${convId} missing (${msg}); creating new project thread`
                );
                convId = '';
                antiConversationId = '';
              }
            }

            if (!convId) {
              // 1) new-conversation with SHORT seed — full prompt via send-message (tránh argv/UI đỏ)
              const title = formatProjectConversationTitle(task.workspacePath, projectThreadTitle);
              const seedPrompt = [
                `PAMC project thread (${folder}): ${task.title}`,
                `Workspace: ${task.workspacePath}`,
                'Full brief follows in the next message. Start analyzing; wait for full brief.'
              ].join('\n');
              const newConvArgs = ['new-conversation', '--title', title];
              const requestedModel =
                typeof task.context?.model === 'string' &&
                task.context.model.trim() &&
                task.context.model.trim() !== 'default'
                  ? task.context.model.trim()
                  : '';
              if (requestedModel) {
                newConvArgs.push('--model', requestedModel);
              }
              newConvArgs.push(seedPrompt);
              const created = await this.cliRunner(
                binary,
                newConvArgs,
                { timeout: 120_000, env: this.agentEnv(), cwd: task.workspacePath }
              );
              convId = parseConversationId(created.stdout || created.stderr);
              if (!convId) {
                throw new Error(
                  `Antigravity new-conversation did not return conversationId. stdout=${(created.stdout || '').slice(0, 500)}`
                );
              }
              antiConversationId = convId;
              // Persist immediately so concurrent/retried tasks never spawn duplicate conversations
              saveWorkspaceConversation(task.workspacePath, convId, {
                title,
                inProjectFolder: false
              });
              this.pushEvent(
                sessionId,
                'STATUS_CHANGE',
                `Created Antigravity project conversation: ${convId} (awaiting completion)`
              );

              // 2) Full task prompt as follow-up (same conversation)
              try {
                await this.cliRunner(
                  binary,
                  ['send-message', convId, task.prompt.slice(0, 100_000)],
                  { timeout: 120_000, env: this.agentEnv(), cwd: task.workspacePath }
                );
                this.pushEvent(sessionId, 'TEXT', `Sent full brief send-message to ${convId}`);
              } catch (err: any) {
                // Follow-up may fail if agent already finished; continue to poll
                this.pushEvent(sessionId, 'TEXT', `send-message note: ${err.message}`);
              }
            }

            // Tag conversation_summaries after send-message (LS may overwrite on message write)
            let attach = attachConversationToProject(convId, task.workspacePath);
            if (!attach.ok) {
              await sleep(1200);
              attach = attachConversationToProject(convId, task.workspacePath);
            }
            this.pushEvent(sessionId, 'TEXT', `Project folder: ${attach.detail}`);

            // Store in-progress (not success); stamp conversation id for mission/project reuse
            this.executionResults.set(executionId, {
              success: false,
              output: `RUNNING conversation ${convId}\nPAMC_ANTI_CONVERSATION_ID=${convId}`,
              filesChanged: [],
              status: 'RUNNING'
            });

            // 3) poll until terminal (wait for new steps beyond preStepCount on reused threads)
            terminal = await this.pollConversationUntilTerminal(
              binary,
              convId,
              sessionId,
              executionId,
              preStepCount,
              preUserStepIndex
            );
            if (!attach.inProjectFolder) {
              attachConversationToProject(convId, task.workspacePath);
            }
            if (terminal.state === 'FAILED' && /CANCELLED/.test(terminal.detail)) {
              session.status = 'FAILED';
              this.executionResults.set(executionId, {
                success: false,
                output: `${terminal.detail}\nPAMC_ANTI_CONVERSATION_ID=${convId}`,
                filesChanged: [],
                status: 'CANCELLED'
              });
              return;
            }
            if (terminal.state === 'FAILED') {
              throw new Error(terminal.detail);
            }
          })
        );

        const cancelled = this.executionResults.get(executionId)?.status === 'CANCELLED';
        if (cancelled) {
          return { executionId, sessionId, taskId: task.taskId, status: 'CANCELLED' };
        }

        session.status = 'ACTIVE';
        const stamp = antiConversationId ? `\nPAMC_ANTI_CONVERSATION_ID=${antiConversationId}` : '';
        endPulse(task.taskId, 'DONE', terminal.detail || 'completed');
        this.activeTaskBySession.delete(sessionId);
        this.executionResults.set(executionId, {
          success: true,
          output: `${terminal.detail || `Antigravity task ${task.taskId} COMPLETED`}${stamp}`,
          filesChanged,
          status: 'COMPLETED'
        });
        return { executionId, sessionId, taskId: task.taskId, status: 'COMPLETED' };
      } catch (err: any) {
        session.status = 'FAILED';
        endPulse(task.taskId, 'DEAD', err.message);
        this.activeTaskBySession.delete(sessionId);
        this.pushEvent(sessionId, 'ERROR', `Antigravity agentapi failed: ${err.message}`);
        const stamp = antiConversationId ? `\nPAMC_ANTI_CONVERSATION_ID=${antiConversationId}` : '';
        this.executionResults.set(executionId, {
          success: false,
          output: `Antigravity dispatch error: ${err.message}${stamp}`,
          status: 'FAILED'
        });
        return { executionId, sessionId, taskId: task.taskId, status: 'FAILED' };
      }
    }

    if (this.useMockTransport) {
      this.pushEvent(
        sessionId,
        'STATUS_CHANGE',
        `[MOCKED_ORCHESTRATION] Completed mock ACP task dispatch for [${task.taskId}]`
      );
      this.executionResults.set(executionId, {
        success: true,
        output: `[MOCKED_ORCHESTRATION] ACP mock execution of ${task.prompt}`,
        filesChanged: task.filesAllowed || [],
        status: 'COMPLETED'
      });
      session.status = 'ACTIVE';
      return { executionId, sessionId, taskId: task.taskId, status: 'COMPLETED' };
    }

    try {
      const filesChanged = await this.snapshotDelta(task.workspacePath, async () => {
        await transport.sendRequest('session/prompt', {
          sessionId,
          taskId: task.taskId,
          prompt: task.prompt,
          workspacePath: task.workspacePath
        });
      });
      this.executionResults.set(executionId, {
        success: true,
        output: `Task ${task.taskId} completed via ACP`,
        filesChanged,
        status: 'COMPLETED'
      });
      session.status = 'ACTIVE';
      return { executionId, sessionId, taskId: task.taskId, status: 'COMPLETED' };
    } catch (err: any) {
      session.status = 'FAILED';
      this.executionResults.set(executionId, {
        success: false,
        output: `ACP task dispatch failed: ${err.message}`,
        status: 'FAILED'
      });
      return { executionId, sessionId, taskId: task.taskId, status: 'FAILED' };
    }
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
    this.cancelledExecutions.add(executionId);
    const result = this.executionResults.get(executionId);
    if (result) {
      result.success = false;
      result.output = `${result.output} [CANCELLED]`;
      result.status = 'CANCELLED';
    }
    for (const [, transport] of this.sessionTransports.entries()) {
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
    this.cancelledExecutions.clear();
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }
}
