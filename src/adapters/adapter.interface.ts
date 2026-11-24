/**
 * PAMC Standard Multi-IDE Adapter Interface
 * Defines uniform lifecycle and capabilities across Cursor, Antigravity, and Claude Code
 */

import type { AgentProvider, AgentRuntime } from '../core/types.js';

export type AdapterCapability =
  | 'DISCOVERY'
  | 'SESSION_CREATE'
  | 'SESSION_CONTROL'
  | 'TASK_DISPATCH'
  | 'STREAM_EVENTS'
  | 'MCP_CLIENT'
  | 'MCP_SERVER'
  | 'ACP_PROTOCOL'
  | 'CLI_EXECUTION'
  | 'WORKSPACE_ACCESS'
  | 'TRANSCRIPT_SYNC';

export interface ConnectionResult {
  connected: boolean;
  version?: string;
  endpoint?: string;
  error?: string;
}

export interface AgentSession {
  sessionId: string;
  adapterId: string;
  agentId: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'DISCONNECTED';
  startedAt: number;
  metadata?: Record<string, unknown>;
}

export interface TaskPayload {
  taskId: string;
  title: string;
  prompt: string;
  workspacePath: string;
  filesAllowed?: string[];
  context?: Record<string, unknown>;
}

export interface ExecutionHandle {
  executionId: string;
  sessionId: string;
  taskId: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
}

export interface NormalizedEvent {
  eventId: string;
  sessionId: string;
  timestamp: number;
  type: 'TEXT' | 'TOOL_CALL' | 'TOOL_RESULT' | 'THINKING' | 'ERROR' | 'STATUS_CHANGE';
  content: string;
  metadata?: Record<string, unknown>;
}

export interface IIDEAdapter {
  readonly id: string;
  readonly name: string;
  readonly provider: AgentProvider;
  readonly runtime: AgentRuntime;

  /**
   * Probes local environment for the presence of the IDE/runtime
   */
  discover(): Promise<boolean>;

  /**
   * Establishes connection or launches the adapter daemon
   */
  connect(): Promise<ConnectionResult>;

  /**
   * Reports truthfully supported capabilities (does NOT fake unsupported features)
   */
  getCapabilities(): AdapterCapability[];

  /**
   * Starts a new execution session with the agent
   */
  createSession(agentId: string, workspacePath: string): Promise<AgentSession>;

  /**
   * Dispatches task payload to the active session
   */
  sendTask(sessionId: string, task: TaskPayload): Promise<ExecutionHandle>;

  /**
   * Fetches current execution status
   */
  getSessionStatus(sessionId: string): Promise<AgentSession['status']>;

  /**
   * Event stream for live log output and tool invocations
   */
  streamEvents(sessionId: string): AsyncIterable<NormalizedEvent>;

  /**
   * Cancels an active session
   */
  cancelSession(sessionId: string): Promise<void>;

  /**
   * Cleans up sessions and disconnects
   */
  disconnect(): Promise<void>;
}
