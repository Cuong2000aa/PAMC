/**
 * PAMC Central Event Bus
 * Strongly typed in-process event hub connecting Control Plane, Workflows, and WebSockets
 */

import { EventEmitter } from 'node:events';

export type EventType =
  | 'task.created'
  | 'task.status_changed'
  | 'task.assigned'
  | 'task.leased'
  | 'task.reclaimed'
  | 'task.updated'
  | 'agent.registered'
  | 'agent.status_changed'
  | 'agent.heartbeat'
  | 'lock.acquired'
  | 'lock.released'
  | 'lock.conflict'
  | 'quality.checked'
  | 'workflow.started'
  | 'workflow.step_changed'
  | 'workflow.completed'
  | 'security.alert'
  | 'human.approval_required'
  | 'mission.created'
  | 'mission.updated'
  | 'mission.deleted'
  | 'mission.chat'
  | 'project.chat'
  | 'project.memory_shared'
  | 'agent.quota_exhausted'
  | 'agent.stream_chunk'
  | 'execution.pulse'
  | 'cursor.connected'
  | 'task.zombie_detected';

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  timestamp: number;
  payload: T;
}

export class EventBus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  publish<T>(type: EventType, payload: T): void {
    const envelope: EventEnvelope<T> = {
      id: Math.random().toString(36).substring(2, 11),
      type,
      timestamp: Date.now(),
      payload
    };
    this.emitter.emit(type, envelope);
    this.emitter.emit('*', envelope);
  }

  subscribe<T>(type: EventType | '*', handler: (envelope: EventEnvelope<T>) => void): () => void {
    this.emitter.on(type, handler as any);
    return () => {
      this.emitter.off(type, handler as any);
    };
  }
}

export const eventBus = new EventBus();
