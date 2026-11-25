/**
 * PAMC Technical Planner & Tech Lead Engine (Section 6.4)
 * Analyzes repository structure, stacks, and architecture to produce deterministic,
 * dependency-validated task decomposition DAGs for engineering missions.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  Mission,
  FunctionalRole,
  TechnicalSpecialization,
  TaskPriority,
  TaskRiskLevel
} from '../core/types.js';

export interface RepositoryProfile {
  repoPath: string;
  hasGit: boolean;
  languages: TechnicalSpecialization[];
  frameworks: string[];
  manifests: string[];
  testCommand?: string;
  lintCommand?: string;
  buildCommand?: string;
  topLevelDirectories: string[];
}

export interface PlannedTaskDefinition {
  title: string;
  description: string;
  requiredRole: FunctionalRole;
  requiredSpecialization: TechnicalSpecialization;
  priority: TaskPriority;
  riskLevel: TaskRiskLevel;
  acceptanceCriteria: string[];
  filesAffected: string[];
  scopePolicy: 'STRICT_ALLOWLIST' | 'OPEN_WORKSPACE';
  dependencyIndices: number[]; // indices in the planned task array
}

export class TechnicalPlanner {
  /**
   * Inspect and profile repository structure, stack, and manifests
   */
  async analyzeRepository(repoPath: string): Promise<RepositoryProfile> {
    const profile: RepositoryProfile = {
      repoPath,
      hasGit: fs.existsSync(path.join(repoPath, '.git')),
      languages: [],
      frameworks: [],
      manifests: [],
      topLevelDirectories: []
    };

    if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
      return profile;
    }

    try {
      const entries = fs.readdirSync(repoPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          profile.topLevelDirectories.push(entry.name);
        }
      }

      // 1. Node / TypeScript detection
      const packageJsonPath = path.join(repoPath, 'package.json');
      if (fs.existsSync(packageJsonPath)) {
        profile.manifests.push('package.json');
        try {
          const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
          profile.languages.push('NODEJS');

          if (pkg.devDependencies?.typescript || pkg.dependencies?.typescript || fs.existsSync(path.join(repoPath, 'tsconfig.json'))) {
            profile.languages.push('TYPESCRIPT');
          }
          if (pkg.dependencies?.react || pkg.devDependencies?.react) {
            profile.languages.push('REACT');
            profile.frameworks.push('React');
          }
          if (pkg.dependencies?.next) {
            profile.languages.push('NEXTJS');
            profile.frameworks.push('Next.js');
          }
          if (pkg.scripts?.test) {
            profile.testCommand = 'npm test';
          }
          if (pkg.scripts?.lint) {
            profile.lintCommand = 'npm run lint';
          }
          if (pkg.scripts?.build) {
            profile.buildCommand = 'npm run build';
          }
        } catch {}
      }

      // 2. Python detection
      if (fs.existsSync(path.join(repoPath, 'requirements.txt')) || fs.existsSync(path.join(repoPath, 'pyproject.toml'))) {
        profile.languages.push('PYTHON');
        profile.manifests.push('pyproject.toml');
      }

      // 3. Go detection
      if (fs.existsSync(path.join(repoPath, 'go.mod'))) {
        profile.languages.push('GO');
        profile.manifests.push('go.mod');
      }

      // 4. Rust detection
      if (fs.existsSync(path.join(repoPath, 'Cargo.toml'))) {
        profile.languages.push('SYSTEMS');
        profile.manifests.push('Cargo.toml');
      }
    } catch (err) {
      console.error(`[Planner] Error profiling repository at ${repoPath}:`, err);
    }

    if (profile.languages.length === 0) {
      profile.languages.push('SYSTEMS');
    }

    return profile;
  }

  /**
   * Detect whether a mission requires database inspection or schema/query work
   */
  private detectDatabaseSpecialization(mission: Mission): TechnicalSpecialization | null {
    const text = `${mission.title} ${mission.description} ${mission.acceptanceCriteria.join(' ')}`.toLowerCase();
    if (text.includes('postgres')) return 'POSTGRESQL';
    if (text.includes('oracle')) return 'ORACLE';
    if (text.includes('mongo')) return 'MONGODB';
    if (text.includes('redis')) return 'REDIS';
    if (/\b(database|dbeaver|sql|schema|migration|mysql|sqlite|table|query)\b/.test(text) || text.includes('cơ sở dữ liệu')) {
      return 'SQL';
    }
    return null;
  }

  /**
   * Deterministically decompose an engineering mission into an ordered DAG of tasks
   */
  decomposeMission(params: {
    mission: Mission;
    repoProfile: RepositoryProfile;
  }): PlannedTaskDefinition[] {
    const { mission, repoProfile } = params;
    const primarySpec = repoProfile.languages.includes('TYPESCRIPT')
      ? 'TYPESCRIPT'
      : repoProfile.languages[0] || 'SYSTEMS';
    const dbSpec = this.detectDatabaseSpecialization(mission);

    const tasks: PlannedTaskDefinition[] = [];

    // Phase 1: Architecture & Technical Specification
    tasks.push({
      title: `[Phase 1 Architecture] Design specification for ${mission.title}`,
      description: `Analyze requirements, identify architectural impacts, and draft technical plan for: ${mission.description}`,
      requiredRole: 'ARCHITECT',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
      acceptanceCriteria: [
        'Document module boundaries and API contracts',
        'Identify all files affected by proposed changes',
        'Verify zero regressions against project quality policies'
      ],
      filesAffected: ['docs/architecture/'],
      scopePolicy: 'STRICT_ALLOWLIST',
      dependencyIndices: []
    });

    let implDependencies = [0];
    if (dbSpec) {
      tasks.push({
        title: `[Phase 1b Database] Inspect schema & DB state via Cursor/DBeaver for ${mission.title}`,
        description: `Use Cursor's DBeaver / database connection to inspect live tables, columns, indexes, and constraints relevant to: ${mission.description}`,
        requiredRole: 'DATABASE_ENG',
        requiredSpecialization: dbSpec,
        priority: mission.priority,
        riskLevel: 'LOW',
        acceptanceCriteria: [
          'Inspect target database schema and relationships via DBeaver/DB tools',
          'Provide exact column/constraint findings for implementation phase'
        ],
        filesAffected: ['migrations/', 'prisma/', 'src/db/'],
        scopePolicy: 'OPEN_WORKSPACE',
        dependencyIndices: [0]
      });
      implDependencies = [1];
    }

    // Phase 2: Implementation Task(s)
    const implIdx = tasks.length;
    tasks.push({
      title: `[Phase 2 Implementation] ${mission.title}`,
      description: `Implement verified changes satisfying acceptance criteria:\n${mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n')}`,
      requiredRole: 'BACKEND_DEV',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel,
      acceptanceCriteria: mission.acceptanceCriteria.length > 0
        ? mission.acceptanceCriteria
        : ['Implement core functionality', 'Pass lint and compilation checks'],
      filesAffected: ['src/', 'lib/'],
      scopePolicy: 'STRICT_ALLOWLIST',
      dependencyIndices: implDependencies
    });

    // Phase 3: Independent QA & Test Verification
    const qaIdx = tasks.length;
    tasks.push({
      title: `[Phase 3 Verification] Independent test suite and quality gates for ${mission.title}`,
      description: 'Implement automated test cases, execute deterministic unit/integration suites, and verify secret scan passes.',
      requiredRole: 'QA_ENG',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: 'LOW',
      acceptanceCriteria: [
        'All automated unit/integration tests pass (100% green)',
        'Zero merge conflicts or secret tokens in git diff',
        'Test evidence artifacts generated in evidence directory'
      ],
      filesAffected: ['tests/', 'test/'],
      scopePolicy: 'STRICT_ALLOWLIST',
      dependencyIndices: [implIdx]
    });

    // Phase 4: Delivery, Review & Git Signoff
    tasks.push({
      title: `[Phase 4 Delivery] Code review, commit, and Pull Request creation for ${mission.title}`,
      description: 'Review complete git diff, verify quality gate certificates, and prepare verified delivery PR.',
      requiredRole: 'TECH_LEAD',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel === 'CRITICAL' || mission.riskLevel === 'HIGH' ? 'HIGH' : 'MEDIUM',
      acceptanceCriteria: [
        'Deterministic diff hash verified',
        'Human signoff completed for high-risk changes',
        'Clean git push and verified GitHub/GitLab Pull Request created'
      ],
      filesAffected: [],
      scopePolicy: 'OPEN_WORKSPACE',
      dependencyIndices: [qaIdx]
    });

    return tasks;
  }
}

export const technicalPlanner = new TechnicalPlanner();
