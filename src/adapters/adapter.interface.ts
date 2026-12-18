/**
 * PAMC Standard Multi-IDE Adapter Interface
 * Defines uniform lifecycle, authentication, ACP/stdio transport, and capabilities
 * across Cursor, Antigravity, and Claude Code (Section 6.3)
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
  status:
    | 'OFFLINE'
    | 'INITIALIZING'
    | 'AUTHENTICATING'
    | 'READY'
    | 'BUSY'
    | 'WAITING_FOR_PERMISSION'
    | 'ACTIVE'
    | 'PAUSED'
    | 'COMPLETED'
    | 'FAILED'
    | 'STOPPING'
    | 'DISCONNECTED';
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
   * Probes local environment for executable binaries and config directories
   */
  discover(): Promise<boolean>;

  /**
   * Establishes connection or launches the adapter daemon
   */
  connect(): Promise<ConnectionResult>;

  /**
   * Reports truthfully supported capabilities
   */
  getCapabilities(): AdapterCapability[];

  /**
   * Initializes adapter and verifies runtime environment
   */
  initialize(): Promise<boolean>;

  /**
   * Checks runtime health and responsiveness
   */
  healthCheck(): Promise<{ healthy: boolean; details?: string }>;

  /**
   * Validates local or provider credentials
   */
  authenticate(): Promise<boolean>;

  /**
   * Starts a new execution session with the agent
   */
  createSession(agentId: string, workspacePath: string): Promise<AgentSession>;

  /**
   * Loads an existing session by ID
   */
  loadSession(sessionId: string): Promise<AgentSession | null>;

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
   * Companion alias for streamEvents
   */
  receiveEvents(sessionId: string): AsyncIterable<NormalizedEvent>;

  /**
   * Retrieve final task output and changed files
   */
  getResult(executionId: string): Promise<{
    success: boolean;
    output: string;
    filesChanged?: string[];
    /** Raw usage object from provider when available (Cursor JSON result.usage, etc.) */
    usage?: Record<string, unknown> | null;
  }>;

  /**
   * Cancels a running task execution
   */
  cancelTask(executionId: string): Promise<void>;

  /**
   * Cancels an active session
   */
  cancelSession(sessionId: string): Promise<void>;

  /**
   * Cleans up sessions and disconnects
   */
  disconnect(): Promise<void>;

  /**
   * Disposes all process resources and listeners
   */
  dispose(): Promise<void>;
}
