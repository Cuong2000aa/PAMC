/**
 * PAMC IT Department role packs (BA / Dev / QC / Tech Lead).
 * Skills live under data/role-packs/<id>/SKILL.md and are injected into agent prompts by phase.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FunctionalRole, Task } from '../core/types.js';

export type PamcRolePackId = 'ba' | 'dev' | 'qc' | 'techlead';

export interface RolePack {
  id: PamcRolePackId;
  name: string;
  role: string;
  description: string;
  body: string;
  filePath: string;
}

const PACK_ORDER: PamcRolePackId[] = ['ba', 'dev', 'qc', 'techlead'];

function resolveRolePacksRoot(): string {
  const candidates = [
    path.resolve(process.cwd(), 'data', 'role-packs'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'role-packs'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'data', 'role-packs')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  if (!raw.startsWith('---')) return { meta: {}, body: raw.trim() };
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: raw.trim() };
  const fm = raw.slice(3, end).trim();
  const body = raw.slice(end + 4).trim();
  const meta: Record<string, string> = {};
  for (const line of fm.split('\n')) {
    const m = line.match(/^(\w+):\s*(.+)$/);
    if (m) meta[m[1]] = m[2].trim();
  }
  return { meta, body };
}

let cache: Map<PamcRolePackId, RolePack> | null = null;

export function loadRolePacks(forceReload = false): Map<PamcRolePackId, RolePack> {
  if (cache && !forceReload) return cache;
  const root = resolveRolePacksRoot();
  const map = new Map<PamcRolePackId, RolePack>();
  for (const id of PACK_ORDER) {
    const filePath = path.join(root, id, 'SKILL.md');
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    map.set(id, {
      id,
      name: meta.name || `pamc-${id}`,
      role: meta.role || id.toUpperCase(),
      description: meta.description || '',
      body,
      filePath
    });
  }
  cache = map;
  return map;
}

/**
 * Map PAMC functional roles → department persona pack(s).
 */
export function resolveRolePackIdsForTask(task: Pick<Task, 'title' | 'requiredRole'>): PamcRolePackId[] {
  const title = task.title || '';
  if (/Solo Anti/i.test(title)) {
    return ['ba', 'dev', 'qc', 'techlead'];
  }
  if (/Phase 1b Database/i.test(title) || task.requiredRole === 'DATABASE_ENG') {
    return ['dev'];
  }
  if (/Phase 1 Architecture/i.test(title)) {
    return ['ba', 'techlead'];
  }
  if (/Phase 2 Implementation/i.test(title)) {
    return ['dev'];
  }
  if (/Phase 3 Verification/i.test(title) || task.requiredRole === 'QA_ENG') {
    return ['qc'];
  }
  if (/Phase 4 Delivery/i.test(title) || task.requiredRole === 'TECH_LEAD') {
    return ['techlead'];
  }

  const role = task.requiredRole;
  if (['PRODUCT_ANALYST', 'BUSINESS_ANALYST', 'ARCHITECT', 'PLANNER'].includes(role)) {
    return ['ba'];
  }
  if (['QA_ENG', 'SECURITY_REVIEWER'].includes(role)) {
    return ['qc'];
  }
  if (['TECH_LEAD', 'CODE_REVIEWER'].includes(role)) {
    return ['techlead'];
  }
  if (
    [
      'SOFTWARE_ENGINEER',
      'FRONTEND_DEV',
      'BACKEND_DEV',
      'MOBILE_DEV',
      'DATABASE_ENG',
      'DEVOPS_ENG',
      'DOCS_ENG'
    ].includes(role)
  ) {
    return ['dev'];
  }
  return ['dev'];
}

export function formatRolePacksForPrompt(packIds: PamcRolePackId[], maxChars = 7000): string {
  const packs = loadRolePacks();
  const sections: string[] = [
    '',
    '---',
    '## PAMC Department Role Pack(s)',
    'Act in the persona(s) below. Stay consistent with Project Memory + Mission Brief.',
    `Active packs: ${packIds.join(', ')}`
  ];
  let remaining = maxChars;
  for (const id of packIds) {
    const pack = packs.get(id);
    if (!pack) continue;
    const block = `### Role Pack: ${pack.role} (${pack.name})\n${pack.description}\n\n${pack.body}`;
    if (block.length + 20 > remaining) {
      sections.push(`### Role Pack: ${pack.role}\n${block.slice(0, Math.max(0, remaining - 40))}\n...[truncated]`);
      break;
    }
    sections.push(block);
    remaining -= block.length;
  }
  sections.push('---', '');
  return sections.join('\n\n');
}

export function formatRolePacksForFunctionalRole(role: FunctionalRole): string {
  return formatRolePacksForPrompt(resolveRolePackIdsForTask({ title: '', requiredRole: role }));
}

export function listRolePackSummaries(): Array<{ id: PamcRolePackId; name: string; role: string; description: string }> {
  return Array.from(loadRolePacks().values()).map((p) => ({
    id: p.id,
    name: p.name,
    role: p.role,
    description: p.description
  }));
}
