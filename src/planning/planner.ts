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
   * FRONTEND only with strong UI signals; Node/TS API / RBAC / server → BACKEND_DEV.
   */
  resolveImplementationRole(repoProfile: RepositoryProfile, mission: Mission): FunctionalRole {
    const primary = this.resolvePrimarySpecialization(repoProfile, mission);
    if (primary === 'FLUTTER') return 'MOBILE_DEV';

    const text = `${mission.title} ${mission.description}`.toLowerCase();
    const backendSignal =
      /\b(api|backend|server|express|nest\.?js|fastify|sqlite|postgres|oracle|rbac|auth service|graphql|rest endpoint|microservice)\b/.test(
        text
      );
    const frontendSignal =
      primary === 'REACT' ||
      primary === 'NEXTJS' ||
      repoProfile.languages.includes('REACT') ||
      repoProfile.languages.includes('NEXTJS') ||
      /\b(ui|frontend|react|next\.?js|figma|css|tailwind|component library)\b/.test(text);
    const mobileSignal = /\b(mobile|flutter|ios|android)\b/.test(text);

    // Backend keywords win over weak UI wording (fixes BACKEND misclassified as FRONTEND)
    if (backendSignal && !(primary === 'REACT' || primary === 'NEXTJS')) {
      return 'BACKEND_DEV';
    }
    if (primary === 'REACT' || primary === 'NEXTJS') return 'FRONTEND_DEV';
    if (frontendSignal && !backendSignal) return 'FRONTEND_DEV';
    if (mobileSignal) return 'MOBILE_DEV';
    return 'BACKEND_DEV';
  }

  resolveImplementationFiles(
    repoProfile: RepositoryProfile,
    implRole: FunctionalRole,
    mission?: Mission
  ): string[] {
    const text = mission
      ? `${mission.title} ${mission.description} ${mission.acceptanceCriteria.join(' ')}`.toLowerCase()
      : '';
    // Docs-only / smoke ping → đừng gán src/ (tránh npm test fail oan)
    if (
      text &&
      /\b(docs\/|\.md\b|markdown|smoke.?ping|documentation only|chỉ.*docs)\b/.test(text) &&
      !/\b(src\/|lib\/|implement code|refactor|bugfix|api|endpoint)\b/.test(text)
    ) {
      return ['docs/'];
    }
    if (implRole === 'MOBILE_DEV' || repoProfile.languages.includes('FLUTTER')) {
      return ['lib/', 'test/', 'integration_test/', 'pubspec.yaml', 'pubspec.lock', 'android/', 'ios/'];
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

  private extractExplicitTargetPaths(mission: Mission): string[] {
    const raw = `${mission.title}\n${mission.description || ''}`;
    const matches =
      raw.match(/\b(?:lib|src|test|tests|integration_test|docs|scripts|android|ios|app|components|pages)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+\b/g) || [];
    return Array.from(new Set(matches.map((m) => m.trim().replace(/^\.\//, ''))));
  }

  /**
   * Split mission description into strictly disjoint workstreams (no shared files) for safe parallel execution.
   */
  private extractParallelWorkstreams(mission: Mission): Array<{ label: string; summary: string; files: string[] }> {
    const desc = (mission.description || '').trim();
    if (!desc) return [];
    const blocks = desc
      .split(/\n(?=(?:#{1,3}\s*\d+[\.\):]|\d+[\.\)]\s+))/)
      .map((b) => b.trim())
      .filter((b) => b.length > 20);
    if (blocks.length < 2) return [];

    const streams: Array<{ label: string; summary: string; files: string[] }> = [];
    const seenFiles = new Set<string>();

    for (const block of blocks) {
      const files = Array.from(
        new Set(
          (
            block.match(
              /\b(?:lib|src|test|tests|integration_test|docs|scripts|android|ios|app|components|pages)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+\b/g
            ) || []
          ).map((f) => f.trim().replace(/^\.\//, ''))
        )
      );
      if (files.length === 0) continue;
      // Abort parallel split if any file overlaps between workstreams (safety first)
      if (files.some((f) => seenFiles.has(f))) return [];
      for (const f of files) seenFiles.add(f);

      const firstLine = block.split('\n')[0].replace(/^#+\s*/, '').trim().slice(0, 60);
      streams.push({
        label: firstLine || `Module ${streams.length + 1}`,
        summary: block.slice(0, 1200),
        files
      });
      if (streams.length >= 3) break;
    }

    return streams.length >= 2 ? streams : [];
  }

  private buildSmartPlanDetails(params: {
    mission: Mission;
    repoProfile: RepositoryProfile;
    implRole: FunctionalRole;
    implFiles: string[];
    dbSpec: TechnicalSpecialization | null;
    isSimple: boolean;
  }): string {
    const { mission, repoProfile, implRole, implFiles, dbSpec, isSimple } = params;
    const text = `${mission.title} ${mission.description || ''}`.toLowerCase();
    const explicitPaths = this.extractExplicitTargetPaths(mission);
    const guardrails: string[] = ['Giữ Strict Scope — không sửa file ngoài phạm vi mission'];

    if (/\b(auth|login|otp|token|password|rbac|security|permission)\b/.test(text)) {
      guardrails.push('Kiểm tra chặt auth/token/permission, không lộ secret hoặc bypass gate');
    }
    if (/\b(payment|payoo|checkout|order|cart|billing|wallet)\b/.test(text)) {
      guardrails.push('Rà soát edge-case giao dịch, null-safety và rollback trạng thái');
    }
    if (dbSpec || /\b(sql|schema|migration|database|sqlite|postgres)\b/.test(text)) {
      guardrails.push('Kiểm tra schema/migration tương thích ngược trước khi sửa query');
    }
    if (/\b(ui|screen|page|widget|flutter|react|css|layout)\b/.test(text)) {
      guardrails.push('Kiểm tra responsive UI, loading/empty/error states');
    }

    const verifyCmds: string[] = [];
    if (repoProfile.lintCommand) verifyCmds.push(repoProfile.lintCommand);
    if (repoProfile.testCommand) verifyCmds.push(repoProfile.testCommand);
    if (verifyCmds.length === 0) {
      verifyCmds.push(
        repoProfile.languages.includes('FLUTTER') ? 'flutter analyze && flutter test' : 'npm run lint && npm test'
      );
    }

    const acLines =
      mission.acceptanceCriteria.length > 0
        ? mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n')
        : '- Đạt lint/typecheck, test pass 100%, không phát sinh lỗi ngoài scope';

    return [
      `## Mục tiêu & Phạm vi (${isSimple ? 'Solo Fast-Track' : 'Multi-Agent DAG'})`,
      `- Stack: ${repoProfile.languages.join(', ') || 'unknown'} | Frameworks: ${repoProfile.frameworks.join(', ') || 'n/a'}`,
      `- Role triển khai: ${implRole}${dbSpec ? ` + DB (${dbSpec})` : ''}`,
      `- Target files phát hiện: ${explicitPaths.length > 0 ? explicitPaths.join(', ') : implFiles.join(', ')}`,
      '',
      `## Kế hoạch thực thi chi tiết (BA + Tech Lead + PM → Code → QC)`,
      `1. BA: Phân tích nghiệp vụ, luồng user, edge-case và chốt Acceptance Criteria.`,
      `2. Tech Lead: Kiểm tra source code thực tế, xác nhận đúng file/API liên quan (${explicitPaths.length > 0 ? explicitPaths.slice(0, 4).join(', ') : implFiles.slice(0, 3).join(', ')}).`,
      `3. PM: Phối hợp BA & Tech Lead chốt Scope nghiệp vụ + kỹ thuật (làm gì, ở đâu) để Preview trước khi code.`,
      `4. Dev${implRole === 'MOBILE_DEV' || implRole === 'FRONTEND_DEV' ? ' + Mobile/UI' : ''}: Triển khai đúng scope đã chốt.`,
      `5. QC & Tech Lead: QC chạy test kỹ thuật (${verifyCmds.join(' ; ')}) + Tech Lead review diff trước khi Push + MR.`,
      '',
      `## Ràng buộc an toàn (Guardrails)`,
      ...guardrails.map((g) => `- ${g}`),
      '',
      `## Tiêu chí nghiệm thu`,
      acLines,
      '',
      `## Yêu cầu gốc`,
      mission.description || mission.title
    ].join('\n');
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
    const implFiles = this.resolveImplementationFiles(repoProfile, implRole, mission);
    const dbSpec = this.detectDatabaseSpecialization(mission);
    const isFlutter = primarySpec === 'FLUTTER' || repoProfile.languages.includes('FLUTTER');
    const complexity = detectMissionComplexity(mission);
    const explicitPaths = this.extractExplicitTargetPaths(mission);
    const smartPlanText = this.buildSmartPlanDetails({
      mission,
      repoProfile,
      implRole,
      implFiles,
      dbSpec,
      isSimple: complexity === 'SIMPLE'
    });

    // SIMPLE: Antigravity executes end-to-end across a full 4-step pipeline (no Cursor handoff)
    if (complexity === 'SIMPLE') {
      return [
        {
          title: `[Phase 1 Architecture] [Solo Anti] Plan for ${mission.title}`,
          description:
            `${smartPlanText}\n\n` +
            formatRolePacksForPrompt(['ba', 'techlead', 'pm'], 2400),
          requiredRole: 'ARCHITECT',
          requiredSpecialization: primarySpec,
          priority: mission.priority,
          riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
          acceptanceCriteria: [
            'Identify affected files and HARD rules before editing',
            ...(mission.acceptanceCriteria.slice(0, 2))
          ],
          filesAffected: explicitPaths.length > 0 ? explicitPaths : (isFlutter ? ['docs/', 'lib/'] : ['docs/', 'src/']),
          scopePolicy: 'STRICT_ALLOWLIST',
          dependencyIndices: []
        },
        {
          title: `[Phase 2 Implementation] [Solo Anti] ${mission.title}`,
          description:
            `SIMPLE Solo Anti (Step 2/4: Implement) — Antigravity implements the planned change cleanly.\n` +
            `Persona: Dev (solo).\n` +
            `Requirements: ${mission.description}\n` +
            `Acceptance:\n${mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n') || '- Complete the small change cleanly'}\n` +
            formatRolePacksForPrompt(['dev'], 2400),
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
          dependencyIndices: [0]
        },
        {
          title: `[Phase 3 Verification] [Solo Anti] Verify & test for ${mission.title}`,
          description:
            `SIMPLE Solo Anti (Step 3/4: Verify/QA) — Antigravity runs lint, typecheck, and targeted tests` +
            `${repoProfile.testCommand ? ` (prefer: ${repoProfile.testCommand})` : ''}.\n` +
            formatRolePacksForPrompt(['qc'], 2200),
          requiredRole: 'TECH_LEAD',
          requiredSpecialization: primarySpec,
          priority: mission.priority,
          riskLevel: 'LOW',
          acceptanceCriteria: ['Pass lint, compilation/typecheck, and targeted tests'],
          filesAffected: isFlutter ? ['test/', 'lib/'] : ['tests/', 'test/', 'src/'],
          scopePolicy: 'STRICT_ALLOWLIST',
          dependencyIndices: [1]
        },
        {
          title: `[Phase 4 Delivery] [Solo Anti] Review & deliver ${mission.title}`,
          description:
            `SIMPLE Solo Anti (Step 4/4: Review & Delivery) — Antigravity reviews git diff against HARD rules and prepares delivery.\n` +
            formatRolePacksForPrompt(['techlead'], 2200),
          requiredRole: 'TECH_LEAD',
          requiredSpecialization: primarySpec,
          priority: mission.priority,
          riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
          acceptanceCriteria: ['Git diff verified against HARD rules', 'Ready for delivery'],
          filesAffected: [],
          scopePolicy: 'OPEN_WORKSPACE',
          dependencyIndices: [2]
        }
      ];
    }

    const tasks: PlannedTaskDefinition[] = [];

    // Phase 1: BA + Tech Lead framing
    tasks.push({
      title: `[Phase 1 Architecture] Design specification for ${mission.title}`,
      description:
        `${smartPlanText}\n\n` +
        `Stop after finalizing the BA + Tech Lead + PM Plan for preview — do not implement until Phase 2.\n` +
        formatRolePacksForPrompt(['ba', 'techlead', 'pm'], 2400),
      requiredRole: 'ARCHITECT',
      requiredSpecialization: primarySpec,
      priority: mission.priority,
      riskLevel: mission.riskLevel === 'CRITICAL' ? 'HIGH' : mission.riskLevel,
      acceptanceCriteria: [
        'Document module boundaries and API/UI contracts',
        'Identify exact files affected by proposed changes',
        'Call out HARD project rules that constrain this mission',
        'Verify plan does not invent APIs/schema outside known source'
      ],
      filesAffected: explicitPaths.length > 0 ? explicitPaths : (isFlutter ? ['docs/', 'lib/'] : ['docs/architecture/', 'docs/']),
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

    // Phase 2: Dev (parallel disjoint workstreams when safe, otherwise single Implementation task)
    const parallelStreams = this.extractParallelWorkstreams(mission);
    const implIndices: number[] = [];

    if (parallelStreams.length >= 2) {
      const letters = ['a', 'b', 'c'];
      parallelStreams.forEach((ws, idx) => {
        const subIdx = tasks.length;
        implIndices.push(subIdx);
        tasks.push({
          title: `[Phase 2${letters[idx] || idx + 1} Implementation] ${ws.label}`,
          description:
            `Persona: Dev (${implRole}) on stack ${primarySpec} — Parallel Independent Workstream.\n` +
            `STRICT SCOPE: Edit ONLY your assigned files (${ws.files.join(', ')}). Do NOT touch files of sibling Phase 2 tasks.\n` +
            `Follow ALL Project Memory + Source Repo Rules (.cursor/rules, CLAUDE.md, GEMINI.md).\n\n` +
            `Workstream Details:\n${ws.summary}\n` +
            formatRolePacksForPrompt(['dev'], 2200),
          requiredRole: implRole,
          requiredSpecialization: primarySpec,
          priority: mission.priority,
          riskLevel: mission.riskLevel,
          acceptanceCriteria: mission.acceptanceCriteria.length > 0
            ? mission.acceptanceCriteria
            : ['Implement assigned workstream cleanly', 'Pass lint and compilation checks'],
          filesAffected: ws.files,
          scopePolicy: 'STRICT_ALLOWLIST',
          dependencyIndices: implDependencies
        });
      });
    } else {
      const implIdx = tasks.length;
      implIndices.push(implIdx);
      tasks.push({
        title: `[Phase 2 Implementation] ${mission.title}`,
        description:
          `Persona: Dev (${implRole}) on stack ${primarySpec}.\n` +
          `Follow ALL Project Memory + Source Repo Rules (.cursor/rules, CLAUDE.md, GEMINI.md) + Phase 1 plan.\n` +
          `Acceptance criteria:\n${mission.acceptanceCriteria.map((c) => `- ${c}`).join('\n') || '- Implement core functionality'}\n` +
          formatRolePacksForPrompt(['dev'], 2500),
        requiredRole: implRole,
        requiredSpecialization: primarySpec,
        priority: mission.priority,
        riskLevel: mission.riskLevel,
        acceptanceCriteria: mission.acceptanceCriteria.length > 0
          ? mission.acceptanceCriteria
          : ['Implement core functionality', 'Pass lint and compilation checks'],
        filesAffected: explicitPaths.length > 0 ? explicitPaths : implFiles,
        scopePolicy: 'STRICT_ALLOWLIST',
        dependencyIndices: implDependencies
      });
    }

    // Phase 3: QA (depends on ALL Phase 2 implementation tasks)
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
      dependencyIndices: implIndices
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
