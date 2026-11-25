/**
 * PAMC Project Scanner & Conventions Loader
 * Discovers local repositories inside a workspace directory (e.g. ~/Documents)
 * and loads project-level Cursor/Agent rules and skills (.cursorrules, .cursor/rules,
 * .cursor/skills, AGENTS.md, .agent/rules, .agent/skills) so PAMC agents follow them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ScannedProject {
  name: string;
  slug: string;
  repoPath: string;
  defaultBranch: string;
  stacks: string[];
  hasGit: boolean;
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

/**
 * Load project rules and skill summaries into a bounded prompt block for AI agents
 */
export function loadProjectConventions(repoPath: string, maxChars: number = 6000): ProjectConventions {
  const { ruleFiles, skillFiles } = discoverConventionFiles(repoPath);
  if (ruleFiles.length === 0 && skillFiles.length === 0) {
    return { ruleFiles, skillFiles, promptBlock: '' };
  }

  const sections: string[] = [];
  let remaining = maxChars;

  for (const relPath of ruleFiles) {
    if (remaining <= 200) break;
    try {
      const content = fs.readFileSync(path.join(repoPath, relPath), 'utf8').trim();
      if (!content) continue;
      const snippet = content.length > remaining ? `${content.slice(0, remaining - 20)}\n...[truncated]` : content;
      sections.push(`### Rule: ${relPath}\n${snippet}`);
      remaining -= snippet.length;
    } catch {}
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
      sections.push(`### Available Project Skills\n${skillSummaries.join('\n')}`);
    }
  }

  const promptBlock =
    sections.length > 0
      ? `\n\n---\n## Project Rules & Skills (Must Follow)\n${sections.join('\n\n')}\n---\n`
      : '';

  return { ruleFiles, skillFiles, promptBlock };
}

function detectProjectAt(dirPath: string): ScannedProject | null {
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
    stacks: stacks.length > 0 ? stacks : ['Git Repository'],
    hasGit,
    ruleFiles,
    skillFiles
  };
}

/**
 * Scan a root folder (e.g. ~/Documents) up to maxDepth for software projects
 */
export function scanProjectsDirectory(rootPath: string, maxDepth: number = 2): ScannedProject[] {
  const resolvedRoot = path.resolve(rootPath);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Directory not found: ${resolvedRoot}`);
  }

  const results: ScannedProject[] = [];

  function walk(currentDir: string, depth: number): void {
    if (depth > maxDepth) return;

    // Skip scanning inside root itself if root is e.g. ~/Documents, check children first unless depth > 0
    if (depth > 0) {
      const detected = detectProjectAt(currentDir);
      if (detected) {
        results.push(detected);
        return; // Don't recurse inside an already detected project
      }
    }

    if (depth === maxDepth) return;

    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of children) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(currentDir, entry.name), depth + 1);
    }
  }

  walk(resolvedRoot, 0);
  return results.sort((a, b) => a.name.localeCompare(b.name));
}
