/**
 * PAMC Agent Registry & Capability Matcher
 * Coordinates agent lifecycle, heartbeat tracking, and role-specialization matching
 */

import type { AgentRepository } from '../db/repositories.js';
import type { Agent, FunctionalRole, TechnicalSpecialization, AgentStatus } from '../core/types.js';
import { eventBus } from '../core/event-bus.js';

export class AgentRegistry {
  constructor(private agentRepo: AgentRepository) {}

  registerAgent(params: {
    id: string;
    name: string;
    provider: Agent['provider'];
    runtime: Agent['runtime'];
    ideAssociation: Agent['ideAssociation'];
    role: FunctionalRole;
    specializations: TechnicalSpecialization[];
    capabilities: string[];
    permissionPolicy?: string;
  }): Agent {
    const agent = this.agentRepo.register({
      ...params,
      status: 'IDLE',
      permissionPolicy: params.permissionPolicy || 'standard',
      lastHeartbeat: Date.now(),
      currentTaskId: null
    });

    eventBus.publish('agent.registered', { agent });
    return agent;
  }

  getAgent(id: string): Agent | undefined {
    return this.agentRepo.findById(id);
  }

  listAgents(): Agent[] {
    return this.agentRepo.list();
  }

  recordHeartbeat(agentId: string, currentTaskId?: string | null): boolean {
    const updated = this.agentRepo.recordHeartbeat(agentId, currentTaskId);
    if (updated) {
      eventBus.publish('agent.heartbeat', { agentId, currentTaskId, timestamp: Date.now() });
    }
    return updated;
  }

  updateAgentStatus(agentId: string, status: AgentStatus, currentTaskId?: string | null): boolean {
    const updated = this.agentRepo.updateStatus(agentId, status, currentTaskId);
    if (updated) {
      eventBus.publish('agent.status_changed', { agentId, status, currentTaskId });
    }
    return updated;
  }

  /**
   * Find candidate agents matching the required functional role and technical specialization
   */
  findEligibleAgents(role: FunctionalRole, specialization: TechnicalSpecialization): Agent[] {
    const all = this.agentRepo.list();
    return all.filter((agent) => {
      if (agent.status === 'OFFLINE' || agent.status === 'ERROR') return false;
      const roleMatch = agent.role === role;
      const specMatch = agent.specializations.includes(specialization);
      return roleMatch && specMatch;
    });
  }

  /**
   * Prune stale agents that missed heartbeats
   */
  pruneStaleAgents(staleThresholdMs: number = 60_000): number {
    const count = this.agentRepo.markStaleAgentsOffline(staleThresholdMs);
    if (count > 0) {
      eventBus.publish('agent.status_changed', { event: 'stale_pruned', count });
    }
    return count;
  }
}
