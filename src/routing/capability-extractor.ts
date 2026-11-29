/**
 * PAGBR Phase 1: Deterministic Task Capability Extractor
 * Extracts structural capabilities, task kind, risk tier, and hierarchical bucket keys.
 */

import type { Task } from '../core/types.js';
import type { TaskCapabilityProfile, TaskKind } from './types.js';

export function inferTaskKind(task: Pick<Task, 'title' | 'description' | 'requiredRole'>): TaskKind {
  const title = (task.title || '').toLowerCase();
  const role = String(task.requiredRole || '').toUpperCase();

  if (title.includes('phase 1b') || role === 'DATABASE_ENG' || /\bdbeaver\b|\bschema\b|\bmigration\b/.test(title)) {
    return 'DB_INSPECT';
  }
  if (title.includes('phase 1') || role === 'ARCHITECT' || role === 'PLANNER' || role === 'BUSINESS_ANALYST') {
    return 'PLAN_ARCH';
  }
  if (title.includes('phase 3') || role === 'QA_ENG' || /\bverify\b|\btest\b|\bqa\b/.test(title)) {
    return 'TEST_VERIFY';
  }
  if (title.includes('phase 4') || role === 'TECH_LEAD' || /\bdelivery\b|\bpull request\b|\bpush\b/.test(title)) {
    return 'DELIVERY';
  }
  if (role === 'CODE_REVIEWER' || role === 'SECURITY_REVIEWER' || /\breview\b/.test(title)) {
    return 'CODE_REVIEW';
  }
  return 'CODE_EDIT';
}

export function extractTaskCapabilityProfile(task: Task): TaskCapabilityProfile {
  const taskKind = inferTaskKind(task);
  const spec = String(task.requiredSpecialization || 'GENERAL').toUpperCase();
  const risk = String(task.riskLevel || 'MEDIUM').toUpperCase();
  const files = Array.isArray(task.filesAffected) ? task.filesAffected : [];
  const text = `${task.title || ''} ${task.description || ''}`.toLowerCase();

  const requiredCapabilities: string[] = [];
  if (taskKind === 'DB_INSPECT') {
    requiredCapabilities.push('DATABASE_INSPECTION');
  }

  const sensitiveFilePattern = /(auth|security|\.env|secret|credential|schema\.sql|migrations?)/i;
  const touchesSensitive = files.some((f) => sensitiveFilePattern.test(f)) || sensitiveFilePattern.test(text);
  const requiresHighPrivilege =
    risk === 'HIGH' || risk === 'CRITICAL' || risk === 'EXTREME' || touchesSensitive;

  const complexity: 'SIMPLE' | 'STANDARD' =
    risk === 'LOW' || /\[solo anti\]/i.test(task.title || '') ? 'SIMPLE' : 'STANDARD';

  return {
    taskId: task.id,
    taskKind,
    specialization: spec,
    riskLevel: risk,
    complexity,
    preferredRolePrior: String(task.requiredRole || 'SOFTWARE_ENGINEER'),
    requiredCapabilities,
    requiresHighPrivilege,
    filesAffected: files,
    bucketKeyL3: `${spec}:${taskKind}:${risk}`,
    bucketKeyL2: `${spec}:${taskKind}`
  };
}
