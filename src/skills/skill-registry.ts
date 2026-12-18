/**
 * PAMC Phase SI-1: Skill Registry
 * Builds a deterministic, provider-agnostic registry of available skills from data/role-packs/
 * with version, contentHash, roles, specializations, task types, capabilities, and risk constraints.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FunctionalRole, TaskRiskLevel, TechnicalSpecialization } from '../core/types.js';
import type { TaskKind } from '../routing/types.js';

export interface SkillRegistryEntry {
  skillId: string;
  name: string;
  version: string;
  contentHash: string;
  description: string;
  supportedRoles: FunctionalRole[];
  technicalSpecializations: TechnicalSpecialization[];
  supportedTaskTypes: TaskKind[];
  requiredCapabilities: string[];
  riskConstraints: TaskRiskLevel[];
  dependencies: string[];
  filePath: string;
}

const DEFAULT_SKILL_DEFAULTS: Record<
  string,
  Omit<SkillRegistryEntry, 'skillId' | 'name' | 'version' | 'contentHash' | 'description' | 'filePath'>
> = {
  pm: {
    supportedRoles: ['PLANNER', 'ARCHITECT', 'PRODUCT_ANALYST'],
    technicalSpecializations: ['SYSTEMS', 'TYPESCRIPT', 'FLUTTER'],
    supportedTaskTypes: ['PLAN_ARCH'],
    requiredCapabilities: [],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH'],
    dependencies: []
  },
  ba: {
    supportedRoles: ['PRODUCT_ANALYST', 'BUSINESS_ANALYST', 'PLANNER', 'ARCHITECT'],
    technicalSpecializations: ['SYSTEMS', 'TYPESCRIPT', 'FLUTTER'],
    supportedTaskTypes: ['PLAN_ARCH'],
    requiredCapabilities: [],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH'],
    dependencies: []
  },
  techlead: {
    supportedRoles: ['TECH_LEAD', 'CODE_REVIEWER', 'ARCHITECT'],
    technicalSpecializations: ['SYSTEMS', 'TYPESCRIPT', 'NODEJS', 'FLUTTER', 'REACT', 'NEXTJS', 'DOTNET'],
    supportedTaskTypes: ['PLAN_ARCH', 'CODE_REVIEW', 'DELIVERY'],
    requiredCapabilities: ['GIT_READ'],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'EXTREME'],
    dependencies: []
  },
  dev: {
    supportedRoles: ['SOFTWARE_ENGINEER', 'MOBILE_DEV', 'FRONTEND_DEV', 'BACKEND_DEV'],
    technicalSpecializations: ['TYPESCRIPT', 'NODEJS', 'FLUTTER', 'REACT', 'NEXTJS', 'DOTNET', 'PYTHON', 'GO'],
    supportedTaskTypes: ['CODE_EDIT'],
    requiredCapabilities: ['FILE_WRITE'],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH'],
    dependencies: []
  },
  'mobile-ui': {
    supportedRoles: ['MOBILE_DEV', 'FRONTEND_DEV', 'SOFTWARE_ENGINEER'],
    technicalSpecializations: ['FLUTTER', 'REACT', 'NEXTJS'],
    supportedTaskTypes: ['CODE_EDIT'],
    requiredCapabilities: ['FILE_WRITE'],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH'],
    dependencies: ['dev']
  },
  qc: {
    supportedRoles: ['QA_ENG', 'CODE_REVIEWER'],
    technicalSpecializations: ['FLUTTER', 'REACT', 'NEXTJS', 'TYPESCRIPT', 'NODEJS', 'DOTNET'],
    supportedTaskTypes: ['TEST_VERIFY', 'CODE_REVIEW'],
    requiredCapabilities: ['COMMAND_EXEC'],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
    dependencies: []
  },
  db: {
    supportedRoles: ['DATABASE_ENG', 'BACKEND_DEV'],
    technicalSpecializations: ['SQL', 'POSTGRESQL', 'ORACLE', 'MONGODB', 'REDIS'],
    supportedTaskTypes: ['DB_INSPECT', 'CODE_EDIT'],
    requiredCapabilities: [],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
    dependencies: []
  },
  docs: {
    supportedRoles: ['DOCS_ENG', 'PRODUCT_ANALYST'],
    technicalSpecializations: ['SYSTEMS', 'TYPESCRIPT'],
    supportedTaskTypes: ['CODE_EDIT', 'DELIVERY'],
    requiredCapabilities: ['FILE_WRITE'],
    riskConstraints: ['LOW', 'MEDIUM'],
    dependencies: []
  },
  brain: {
    supportedRoles: ['ARCHITECT', 'PLANNER', 'TECH_LEAD'],
    technicalSpecializations: ['SYSTEMS', 'TYPESCRIPT', 'FLUTTER'],
    supportedTaskTypes: ['PLAN_ARCH'],
    requiredCapabilities: [],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'EXTREME'],
    dependencies: []
  },
  'html-design-reader': {
    supportedRoles: [
      'ARCHITECT',
      'SOFTWARE_ENGINEER',
      'MOBILE_DEV',
      'PRODUCT_ANALYST',
      'BUSINESS_ANALYST',
      'PLANNER'
    ],
    technicalSpecializations: ['FLUTTER', 'REACT', 'NEXTJS', 'TYPESCRIPT', 'SYSTEMS'],
    supportedTaskTypes: ['PLAN_ARCH', 'CODE_EDIT'],
    requiredCapabilities: ['COMMAND_EXEC'],
    riskConstraints: ['LOW', 'MEDIUM', 'HIGH'],
    dependencies: ['mobile-ui', 'ba']
  }
};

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
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (m) meta[m[1]] = m[2].trim();
  }
  return { meta, body };
}

function parseCsvList<T extends string>(raw: string | undefined, fallback: T[]): T[] {
  if (!raw) return fallback;
  const items = raw
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return items.length > 0 ? items : fallback;
}

export function computeSkillContentHash(skillId: string, body: string): string {
  return crypto.createHash('sha256').update(`${skillId}:${body}`).digest('hex').slice(0, 16);
}

let registryCache: Map<string, SkillRegistryEntry> | null = null;

export function buildSkillRegistry(forceReload = false): Map<string, SkillRegistryEntry> {
  if (registryCache && !forceReload) return registryCache;
  const root = resolveRolePacksRoot();
  const map = new Map<string, SkillRegistryEntry>();
  if (!fs.existsSync(root)) {
    registryCache = map;
    return map;
  }

  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const skillId of dirs) {
    const filePath = path.join(root, skillId, 'SKILL.md');
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const defaults = DEFAULT_SKILL_DEFAULTS[skillId] || {
      supportedRoles: ['SOFTWARE_ENGINEER'] as FunctionalRole[],
      technicalSpecializations: ['SYSTEMS'] as TechnicalSpecialization[],
      supportedTaskTypes: ['CODE_EDIT'] as TaskKind[],
      requiredCapabilities: [] as string[],
      riskConstraints: ['LOW', 'MEDIUM', 'HIGH'] as TaskRiskLevel[],
      dependencies: [] as string[]
    };

    map.set(skillId, {
      skillId,
      name: meta.name || `pamc-${skillId}`,
      version: meta.version || '1.0.0',
      contentHash: computeSkillContentHash(skillId, body),
      description: meta.description || '',
      supportedRoles: parseCsvList<FunctionalRole>(meta.supported_roles, defaults.supportedRoles),
      technicalSpecializations: parseCsvList<TechnicalSpecialization>(
        meta.specializations,
        defaults.technicalSpecializations
      ),
      supportedTaskTypes: parseCsvList<TaskKind>(meta.task_types, defaults.supportedTaskTypes),
      requiredCapabilities: parseCsvList<string>(meta.required_capabilities, defaults.requiredCapabilities),
      riskConstraints: parseCsvList<TaskRiskLevel>(meta.risk_constraints, defaults.riskConstraints),
      dependencies: parseCsvList<string>(meta.dependencies, defaults.dependencies),
      filePath
    });
  }

  registryCache = map;
  return map;
}

export function listSkillRegistry(forceReload = false): SkillRegistryEntry[] {
  return Array.from(buildSkillRegistry(forceReload).values());
}

export function getSkillRegistryEntry(skillId: string): SkillRegistryEntry | undefined {
  return buildSkillRegistry().get(skillId);
}
