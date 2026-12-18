/**
 * PAMC Project Scanner & Conventions Loader
 * Discovers local repositories inside a workspace directory (e.g. ~/Documents)
 * and loads project-level Cursor/Agent rules and skills (.cursorrules, .cursor/rules,
 * .cursor/skills, AGENTS.md, .agent/rules, .agent/skills) so PAMC agents follow them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectSubModule } from '../core/types.js';

export interface ScannedProject {
  name: string;
  slug: string;
  repoPath: string;
  defaultBranch: string;
  remoteUrl?: string;
  stacks: string[];
  hasGit: boolean;
  isMultiRepoGroup?: boolean;
  subProjects: ProjectSubModule[];
  ruleFiles: string[];
  skillFiles: string[];
}

export interface ProjectConventions {
  ruleFiles: string[];
  skillFiles: string[];
  promptBlock: string;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.dart_tool',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'bin',
  'obj'
]);

const PROJECT_MANIFESTS: Array<{ file: string; stack: string }> = [
  { file: 'package.json', stack: 'Node.js' },
  { file: 'tsconfig.json', stack: 'TypeScript' },
  { file: 'pubspec.yaml', stack: 'Flutter/Dart' },
  { file: 'pyproject.toml', stack: 'Python' },
  { file: 'requirements.txt', stack: 'Python' },
  { file: 'go.mod', stack: 'Go' },
  { file: 'Cargo.toml', stack: 'Rust' },
  { file: 'pom.xml', stack: 'Java/Maven' },
  { file: 'build.gradle', stack: 'Java/Gradle' }
];

/**
 * Resolve git branch quickly from .git/HEAD without spawning a subprocess
 */
function readGitBranchFast(repoPath: string): string {
  try {
    const headPath = path.join(repoPath, '.git', 'HEAD');
    if (!fs.existsSync(headPath)) return 'main';
    const content = fs.readFileSync(headPath, 'utf8').trim();
    const match = content.match(/^ref:\s+refs\/heads\/(.+)$/);
    return match ? match[1] : 'main';
  } catch {
    return 'main';
  }
}

function readGitRemoteFast(repoPath: string): string | undefined {
  try {
    const cfgPath = path.join(repoPath, '.git', 'config');
    if (!fs.existsSync(cfgPath)) return undefined;
    const content = fs.readFileSync(cfgPath, 'utf8');
    const originSection = content.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/);
    if (!originSection) return undefined;
    const urlMatch = originSection[1].match(/^\s*url\s*=\s*(.+)$/m);
    return urlMatch ? urlMatch[1].trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discover Cursor & Agent rules/skills files inside a project directory
 */
export function discoverConventionFiles(repoPath: string): { ruleFiles: string[]; skillFiles: string[] } {
  const ruleFiles: string[] = [];
  const skillFiles: string[] = [];

  // Single-file root conventions
  for (const rootFile of ['.cursorrules', 'AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']) {
    const full = path.join(repoPath, rootFile);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      ruleFiles.push(rootFile);
    }
  }

  // Directory-based rules (.cursor/rules, .agent/rules)
  for (const rulesDir of ['.cursor/rules', '.agent/rules']) {
    const fullDir = path.join(repoPath, rulesDir);
    if (fs.existsSync(fullDir) && fs.statSync(fullDir).isDirectory()) {
      try {
        for (const entry of fs.readdirSync(fullDir)) {
          if (entry.endsWith('.md') || entry.endsWith('.mdc')) {
            ruleFiles.push(path.join(rulesDir, entry));
          }
        }
      } catch {}
    }
  }

  // Directory-based skills (.cursor/skills/*/SKILL.md, .agent/skills/*/SKILL.md)
  for (const skillsDir of ['.cursor/skills', '.agent/skills']) {
    const fullDir = path.join(repoPath, skillsDir);
    if (fs.existsSync(fullDir) && fs.statSync(fullDir).isDirectory()) {
      try {
        for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const skillMd = path.join(fullDir, entry.name, 'SKILL.md');
            if (fs.existsSync(skillMd)) {
              skillFiles.push(path.join(skillsDir, entry.name, 'SKILL.md'));
            }
          }
        }
      } catch {}
    }
  }

  return { ruleFiles, skillFiles };
}

function resolveAppContextFile(repoPath: string): string | null {
  const base = path.basename(path.resolve(repoPath));
  const map: Record<string, string> = {
    Mobile_ACFC: 'acfc-mobile-app.md',
    'dominos-app': 'dominos-app.md',
    PPApp: 'popeyes-app.md'
  };
  const fileName = map[base];
  if (!fileName) return null;

  try {
    let cur = path.dirname(fileURLToPath(import.meta.url));
    while (cur !== path.dirname(cur)) {
      if (fs.existsSync(path.join(cur, 'package.json'))) {
        const candidate = path.join(cur, 'data', 'app-contexts', fileName);
        return fs.existsSync(candidate) ? candidate : null;
      }
      cur = path.dirname(cur);
    }
  } catch {}
  return null;
}

/** Filename / keyword patterns that mark a hard (must-keep) engineering rule */
const HARD_RULE_NAME_RE =
  /mandatory|workflow|security|alice|acfc-workspace|local-e2e|no-cursor|crash-safe|graphify|always.?apply|STRICT|BẮT BUỘC/i;

export interface RankedRuleFile {
  relPath: string;
  content: string;
  score: number;
  hard: boolean;
}

/**
 * Score a rule file so mandatory / alwaysApply rules outrank soft docs when budget is tight.
 */
export function scoreRuleContent(relPath: string, content: string): number {
  let score = 0;
  const head = content.slice(0, 2500);
  if (HARD_RULE_NAME_RE.test(relPath)) score += 100;
  if (/alwaysApply:\s*true/i.test(head)) score += 80;
  if (/MANDATORY|BẮT BUỘC|STRICT RESTRICTIONS|CRITICAL/i.test(head)) score += 45;
  if (relPath === 'AGENTS.md' || relPath === 'CLAUDE.md' || relPath === '.cursorrules') score += 35;
  if (/\.mdc$/i.test(relPath)) score += 10;
  // Prefer shorter hard policies over huge narrative dumps when scores tie later
  if (content.length < 4000) score += 5;
  return score;
}

export function rankRuleFiles(repoPath: string, ruleFiles: string[]): RankedRuleFile[] {
  const ranked: RankedRuleFile[] = [];
  for (const relPath of ruleFiles) {
    try {
      const content = fs.readFileSync(path.join(repoPath, relPath), 'utf8').trim();
      if (!content) continue;
      const score = scoreRuleContent(relPath, content);
      ranked.push({
        relPath,
        content,
        score,
        hard: score >= 80 || HARD_RULE_NAME_RE.test(relPath) || /alwaysApply:\s*true/i.test(content.slice(0, 2500))
      });
    } catch {}
  }
  ranked.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return ranked;
}

function pushSnippet(sections: string[], title: string, body: string, remaining: number): number {
  if (remaining <= 120 || !body) return remaining;
  const header = `${title}\n`;
  const budget = remaining - header.length - 20;
  if (budget <= 40) return remaining;
  const snippet = body.length > budget ? `${body.slice(0, budget)}\n...[truncated]` : body;
  sections.push(`${header}${snippet}`);
  return remaining - header.length - snippet.length;
}

/**
 * Load project rules and skill summaries into a bounded prompt block for AI agents.
 * Hard / mandatory rules consume budget first; soft rules fill the remainder.
 */
export function loadProjectConventions(repoPath: string, maxChars: number = 12000): ProjectConventions {
  const { ruleFiles, skillFiles } = discoverConventionFiles(repoPath);
  const appContextPath = resolveAppContextFile(repoPath);
  if (ruleFiles.length === 0 && skillFiles.length === 0 && !appContextPath) {
    return { ruleFiles, skillFiles, promptBlock: '' };
  }

  const sections: string[] = [];
  let remaining = maxChars;
  const hardCap = Math.floor(maxChars * 0.75);
  let hardUsed = 0;

  // App context is treated as hard guidance for known product workspaces
  if (appContextPath) {
    try {
      const ctxContent = fs.readFileSync(appContextPath, 'utf8').trim();
      if (ctxContent) {
        const before = remaining;
        const hardLeft = Math.max(0, hardCap - hardUsed);
        remaining = pushSnippet(
          sections,
          `### App Context (${path.basename(appContextPath)}) [HARD]`,
          ctxContent,
          Math.min(remaining, hardLeft || remaining)
        );
        hardUsed += before - remaining;
      }
    } catch {}
  }

  const ranked = rankRuleFiles(repoPath, ruleFiles);
  const hardRules = ranked.filter((r) => r.hard);
  const softRules = ranked.filter((r) => !r.hard);

  for (const rule of hardRules) {
    if (remaining <= 150) break;
    const hardLeft = Math.max(0, hardCap - hardUsed);
    if (hardLeft <= 150) break;
    const before = remaining;
    remaining = pushSnippet(
      sections,
      `### HARD Rule: ${rule.relPath}`,
      rule.content,
      Math.min(remaining, hardLeft)
    );
    hardUsed += before - remaining;
  }

  for (const rule of softRules) {
    if (remaining <= 200) break;
    remaining = pushSnippet(sections, `### Rule: ${rule.relPath}`, rule.content, remaining);
  }

  if (skillFiles.length > 0 && remaining > 200) {
    const skillSummaries: string[] = [];
    for (const relPath of skillFiles) {
      try {
        const content = fs.readFileSync(path.join(repoPath, relPath), 'utf8');
        const nameMatch = content.match(/^name:\s*(.+)$/m);
        const descMatch = content.match(/^description:\s*(.+)$/m);
        const label = nameMatch ? nameMatch[1].trim() : path.basename(path.dirname(relPath));
        const desc = descMatch ? descMatch[1].trim() : 'Project skill available';
        skillSummaries.push(`- **${label}** (${relPath}): ${desc}`);
      } catch {}
    }
    if (skillSummaries.length > 0) {
      remaining = pushSnippet(sections, '### Available Project Skills', skillSummaries.join('\n'), remaining);
    }
  }

  const omittedHard = hardRules.length > 0 && !sections.some((s) => s.includes('HARD Rule:'));
  const footerNote = omittedHard
    ? '\n\n_Note: Hard rules were discovered but could not fit in the prompt budget — open project `.cursor/rules` before coding._'
    : '';

  const promptBlock =
    sections.length > 0
      ? `\n\n---\n## Project Rules & Skills (Must Follow — HARD rules take priority)\n${sections.join('\n\n')}${footerNote}\n---\n`
      : '';

  return { ruleFiles, skillFiles, promptBlock };
}

const SKIP_SUB_SCAN_DIRS = new Set([
  ...SKIP_DIRS,
  'android',
  'ios',
  'lib',
  'src',
  'test',
  'tests',
  'docs',
  'assets',
  'scripts',
  'env',
  'modules',
  'certificate',
  'graphify-out',
  'evidence',
  'backups',
  'data',
  'public',
  'resources'
]);

function detectSubProjects(parentDir: string): ProjectSubModule[] {
  const subs: ProjectSubModule[] = [];
  let children: fs.Dirent[];
  try {
    children = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return subs;
  }

  for (const entry of children) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || SKIP_SUB_SCAN_DIRS.has(entry.name)) continue;
    const subPath = path.join(parentDir, entry.name);
    const detected = detectSingleProject(subPath);
    if (detected) {
      subs.push({
        name: detected.name,
        relativePath: entry.name,
        repoPath: detected.repoPath,
        defaultBranch: detected.defaultBranch,
        remoteUrl: detected.remoteUrl,
        stacks: detected.stacks,
        ruleFiles: detected.ruleFiles,
        skillFiles: detected.skillFiles
      });
    }
  }
  return subs.sort((a, b) => a.name.localeCompare(b.name));
}

function detectCodeWorkspaceInfo(dirPath: string): string[] {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.code-workspace'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function detectSingleProject(dirPath: string): ScannedProject | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }

  const names = new Set(entries.map((e) => e.name));
  const hasGit = names.has('.git');
  const stacks: string[] = [];

  for (const m of PROJECT_MANIFESTS) {
    if (names.has(m.file) && !stacks.includes(m.stack)) {
      stacks.push(m.stack);
    }
  }

  // Check .NET files (.csproj / .sln)
  if (entries.some((e) => e.isFile() && (e.name.endsWith('.csproj') || e.name.endsWith('.sln')))) {
    stacks.push('.NET');
  }

  if (!hasGit && stacks.length === 0) {
    return null;
  }

  const baseName = path.basename(dirPath);
  const slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'project';
  const { ruleFiles, skillFiles } = discoverConventionFiles(dirPath);

  return {
    name: baseName,
    slug,
    repoPath: path.resolve(dirPath),
    defaultBranch: hasGit ? readGitBranchFast(dirPath) : 'main',
    remoteUrl: hasGit ? readGitRemoteFast(dirPath) : undefined,
    stacks: stacks.length > 0 ? stacks : ['Git Repository'],
    hasGit,
    subProjects: [],
    ruleFiles,
    skillFiles
  };
}

/**
 * Scan a root folder (e.g. ~/Documents) and group umbrella multi-repo folders
 * (e.g. Delivery) and nested workspace sub-apps when present.
 * Mobile apps are sibling repos: Mobile_ACFC, dominos-app, PPApp under Documents.
 */
export function scanProjectsDirectory(rootPath: string, _maxDepth: number = 2): ScannedProject[] {
  const resolvedRoot = path.resolve(rootPath);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Directory not found: ${resolvedRoot}`);
  }

  const results: ScannedProject[] = [];
  let topEntries: fs.Dirent[];
  try {
    topEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;

    const fullPath = path.join(resolvedRoot, entry.name);
    const rootProject = detectSingleProject(fullPath);
    const subProjects = detectSubProjects(fullPath);
    const workspaceFiles = detectCodeWorkspaceInfo(fullPath);

    if (rootProject) {
      // Nested monorepo / workspace project (subfolders that are themselves apps)
      if (subProjects.length > 0) {
        const rootAppName = rootProject.remoteUrl
          ? rootProject.remoteUrl.replace(/\.git$/, '').split('/').pop() || rootProject.name
          : rootProject.name;
        const rootEntry: ProjectSubModule = {
          name: rootAppName,
          relativePath: '.',
          repoPath: rootProject.repoPath,
          defaultBranch: rootProject.defaultBranch,
          remoteUrl: rootProject.remoteUrl,
          stacks: [...rootProject.stacks],
          ruleFiles: [...rootProject.ruleFiles],
          skillFiles: [...rootProject.skillFiles]
        };
        rootProject.subProjects = [rootEntry, ...subProjects];
        for (const sub of subProjects) {
          for (const s of sub.stacks) {
            if (!rootProject.stacks.includes(s)) rootProject.stacks.push(s);
          }
          for (const r of sub.ruleFiles || []) {
            const rel = path.join(sub.relativePath, r);
            if (!rootProject.ruleFiles.includes(rel)) rootProject.ruleFiles.push(rel);
          }
          for (const sk of sub.skillFiles || []) {
            const rel = path.join(sub.relativePath, sk);
            if (!rootProject.skillFiles.includes(rel)) rootProject.skillFiles.push(rel);
          }
        }
      }
      if (workspaceFiles.length > 0 && !rootProject.stacks.includes('Workspace')) {
        rootProject.stacks.push('Workspace');
      }
      results.push(rootProject);
    } else if (subProjects.length > 0) {
      // Umbrella multi-repo folder (e.g. Delivery -> Common, Frontend, Gateway, Logistics...)
      const { ruleFiles, skillFiles } = discoverConventionFiles(fullPath);
      const allStacks: string[] = ['Multi-Repo'];
      for (const sub of subProjects) {
        for (const s of sub.stacks) {
          if (!allStacks.includes(s)) allStacks.push(s);
        }
        for (const r of sub.ruleFiles || []) {
          const rel = path.join(sub.relativePath, r);
          if (!ruleFiles.includes(rel)) ruleFiles.push(rel);
        }
        for (const sk of sub.skillFiles || []) {
          const rel = path.join(sub.relativePath, sk);
          if (!skillFiles.includes(rel)) skillFiles.push(rel);
        }
      }
      const slug = entry.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'project';
      results.push({
        name: entry.name,
        slug,
        repoPath: path.resolve(fullPath),
        defaultBranch: subProjects[0]?.defaultBranch || 'main',
        stacks: allStacks,
        hasGit: subProjects.some((s) => fs.existsSync(path.join(s.repoPath, '.git'))),
        isMultiRepoGroup: true,
        subProjects,
        ruleFiles,
        skillFiles
      });
    }
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}
