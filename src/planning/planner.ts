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
import { detectMissionComplexity } from '../missions/mission-brief.js';
import { formatRolePacksForPrompt } from '../roles/role-packs.js';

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

      // 5. Flutter / Dart detection
      const pubspecPath = path.join(repoPath, 'pubspec.yaml');
      if (fs.existsSync(pubspecPath)) {
        profile.manifests.push('pubspec.yaml');
        profile.languages.push('FLUTTER');
        profile.frameworks.push('Flutter');
        try {
          const pubspec = fs.readFileSync(pubspecPath, 'utf-8');
          if (/^\s*flutter\s*:/m.test(pubspec) || pubspec.includes('sdk: flutter')) {
            if (!profile.frameworks.includes('Flutter')) profile.frameworks.push('Flutter');
          }
          profile.testCommand = profile.testCommand || 'flutter test';
          profile.lintCommand = profile.lintCommand || 'dart analyze';
          profile.buildCommand = profile.buildCommand || 'flutter build ios --no-codesign';
        } catch {}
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
   * Pick primary specialization from repo profile + mission text (Flutter before generic SYSTEMS).
   */
  resolvePrimarySpecialization(repoProfile: RepositoryProfile, mission: Mission): TechnicalSpecialization {
    const text = `${mission.title} ${mission.description}`.toLowerCase();
    if (repoProfile.languages.includes('FLUTTER') || /\b(flutter|dart|ios simulator|android)\b/.test(text)) {
      return 'FLUTTER';
    }
    if (repoProfile.languages.includes('REACT') || repoProfile.languages.includes('NEXTJS')) {
      return repoProfile.languages.includes('NEXTJS') ? 'NEXTJS' : 'REACT';
    }
    if (repoProfile.languages.includes('TYPESCRIPT')) return 'TYPESCRIPT';
    if (repoProfile.languages.includes('NODEJS')) return 'NODEJS';
    if (repoProfile.languages.includes('DOTNET') || text.includes('.net')) return 'DOTNET';
    return repoProfile.languages[0] || 'SYSTEMS';
  }

  /**
   * Map stack → implementation role for IT-department staffing.
   */
  resolveImplementationRole(repoProfile: RepositoryProfile, mission: Mission): FunctionalRole {
    const primary = this.resolvePrimarySpecialization(repoProfile, mission);
    if (primary === 'FLUTTER') return 'MOBILE_DEV';
    if (primary === 'REACT' || primary === 'NEXTJS') return 'FRONTEND_DEV';
    const text = `${mission.title} ${mission.description}`.toLowerCase();
    if (/\b(ui|frontend|react|next\.?js|figma)\b/.test(text)) return 'FRONTEND_DEV';
    if (/\b(mobile|flutter|ios|android)\b/.test(text)) return 'MOBILE_DEV';
    return 'BACKEND_DEV';
  }

  resolveImplementationFiles(repoProfile: RepositoryProfile, implRole: FunctionalRole): string[] {
    if (implRole === 'MOBILE_DEV' || repoProfile.languages.includes('FLUTTER')) {
      return ['lib/', 'test/', 'integration_test/'];
    }
    if (implRole === 'FRONTEND_DEV') {
      return ['src/', 'app/', 'components/', 'pages/'];
    }
    if (repoProfile.topLevelDirectories.includes('src')) return ['src/', 'lib/'];
    if (repoProfile.topLevelDirectories.includes('lib')) return ['lib/'];
    return ['src/', 'lib/'];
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
    const primarySpec = this.resolvePrimarySpecialization(repoProfile, mission);
    const implRole = this.resolveImplementationRole(repoProfile, mission);
    const implFiles = this.resolveImplementationFiles(repoProfile, implRole);
    const dbSpec = this.detectDatabaseSpecialization(mission);
    const isFlutter = primarySpec === 'FLUTTER' || repoProfile.languages.includes('FLUTTER');
    const complexity = detectMissionComplexity(mission);

    // SIMPLE: Antigravity Architecture bay executes end-to-end (no Cursor handoff)
    if (complexity === 'SIMPLE') {
      return [
        {
          title: `[Solo Anti] ${mission.title}`,
          description:
            `SIMPLE mission — Antigravity completes this end-to-end (plan + implement + verify).\n` +
            `Persona: BA + Dev + QC + Tech Lead (solo).\n` +
            `Stack: ${repoProfile.languages.join(', ') || 'unknown'}.\n` +
            `Use Project Memory + Mission Brief; keep scope small.\n` +
            `Requirements: ${mission.description}\n` +
            `Acceptance:\n${mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n') || '- Complete the small change cleanly'}\n` +
            formatRolePacksForPrompt(['ba', 'dev', 'qc', 'techlead'], 3500),
          requiredRole: 'ARCHITECT',
          requiredSpecialization: primarySpec,
          priority: mission.priority,
          riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
          acceptanceCriteria:
            mission.acceptanceCriteria.length > 0
              ? mission.acceptanceCriteria
              : ['Complete the small change', 'No unrelated file churn'],
          filesAffected: implFiles.length > 0 ? implFiles : isFlutter ? ['lib/'] : ['src/', 'docs/'],
          scopePolicy: 'STRICT_ALLOWLIST',
          dependencyIndices: []
        }
      ];
    }

    const tasks: PlannedTaskDefinition[] = [];

    // Phase 1: BA + Tech Lead framing → Antigravity
    tasks.push({
      title: `[Phase 1 Architecture] Design specification for ${mission.title}`,
      description:
        `Persona: BA (+ Tech Lead framing). Read Project Memory first.\n` +
        `Analyze requirements against HARD rules, identify architectural impacts, ` +
        `and draft an implementation plan for: ${mission.description}\n` +
        `Stack: ${repoProfile.languages.join(', ') || 'unknown'} | Frameworks: ${repoProfile.frameworks.join(', ') || 'n/a'}.\n` +
        `Write architecture notes into the Mission Brief for Cursor (Dev) handoff. ` +
        `Stop after the plan — do not implement until Phase 2.\n` +
        formatRolePacksForPrompt(['ba', 'techlead'], 2800),
      requiredRole: 'ARCHITECT',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
      acceptanceCriteria: [
        'Document module boundaries and API/UI contracts',
        'Identify all files affected by proposed changes',
        'Call out HARD project rules that constrain this mission',
        'Verify plan does not invent APIs/schema outside known source'
      ],
      filesAffected: isFlutter ? ['docs/', 'lib/'] : ['docs/architecture/', 'docs/'],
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

    // Phase 2: Dev → Cursor
    const implIdx = tasks.length;
    tasks.push({
      title: `[Phase 2 Implementation] ${mission.title}`,
      description:
        `Persona: Dev (${implRole}) on stack ${primarySpec}.\n` +
        `Follow Project Memory + Phase 1 plan. Reuse existing architecture — do not invent APIs.\n` +
        `Acceptance criteria:\n${mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n') || '- Implement core functionality'}\n` +
        formatRolePacksForPrompt(['dev'], 2500),
      requiredRole: implRole,
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel,
      acceptanceCriteria: mission.acceptanceCriteria.length > 0
        ? mission.acceptanceCriteria
        : ['Implement core functionality', 'Pass lint and compilation checks'],
      filesAffected: implFiles,
      scopePolicy: 'STRICT_ALLOWLIST',
      dependencyIndices: implDependencies
    });

    // Phase 3: QA → Cursor engineering bay (no dedicated QA bot in 2-seat fleet)
    const qaIdx = tasks.length;
    const qaFiles = isFlutter ? ['test/', 'integration_test/', 'lib/'] : ['tests/', 'test/', 'src/'];
    tasks.push({
      title: `[Phase 3 Verification] Independent test suite and quality gates for ${mission.title}`,
      description:
        `Persona: QC.\n` +
        `Add/adjust automated tests and run deterministic quality gates` +
        `${repoProfile.testCommand ? ` (prefer: ${repoProfile.testCommand})` : ''}. ` +
        `UNKNOWN must never be treated as PASS.\n` +
        formatRolePacksForPrompt(['qc'], 2500),
      requiredRole: 'QA_ENG',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: 'LOW',
      acceptanceCriteria: [
        'All automated unit/integration tests pass (100% green)',
        'Zero merge conflicts or secret tokens in git diff',
        'Test evidence artifacts generated in evidence directory'
      ],
      filesAffected: qaFiles,
      scopePolicy: 'STRICT_ALLOWLIST',
      dependencyIndices: [implIdx]
    });

    // Phase 4: Tech Lead → Antigravity
    tasks.push({
      title: `[Phase 4 Delivery] Code review, commit, and Pull Request creation for ${mission.title}`,
      description:
        `Persona: Tech Lead.\n` +
        `Review complete git diff against Project Memory, HARD rules and Phase 1 plan; verify QC evidence; ` +
        `prepare verified delivery PR. High-risk changes require human sign-off.\n` +
        formatRolePacksForPrompt(['techlead'], 2500),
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
