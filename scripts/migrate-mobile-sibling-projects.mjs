#!/usr/bin/env node
/**
 * One-shot: Mobile_ACFC monorepo → sibling projects under ~/Documents.
 * - Clear stale nested sub_projects on Mobile_ACFC
 * - Ensure dominos-app + PPApp exist as top-level PAMC projects
 *
 * Usage: node scripts/migrate-mobile-sibling-projects.mjs
 * Safe to re-run (idempotent).
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.join(__dirname, '..', 'data', 'pamc.db');

if (!fs.existsSync(dbPath)) {
  console.error('DB not found:', dbPath);
  process.exit(1);
}

const QUALITY = {
  requireLintPass: true,
  requireTypecheckPass: true,
  requireUnitTestPass: true,
  requireSecretScanPass: true,
  requireDiffInspectionPass: true,
  requireHumanSignoffOnHighRisk: true
};

const SIBLINGS = [
  {
    name: 'Mobile_ACFC',
    slug: 'mobile-acfc',
    repoPath: '/Users/it/Documents/Mobile_ACFC',
    defaultBranch: 'feature/reward',
    description: 'ACFC Flutter app (sibling repo; was monorepo root)'
  },
  {
    name: 'dominos-app',
    slug: 'dominos-app',
    repoPath: '/Users/it/Documents/dominos-app',
    defaultBranch: 'develop',
    description: 'Domino\'s Flutter app (sibling of Mobile_ACFC)'
  },
  {
    name: 'PPApp',
    slug: 'ppapp',
    repoPath: '/Users/it/Documents/PPApp',
    defaultBranch: 'main',
    description: 'Popeyes RN app (sibling of Mobile_ACFC)'
  }
];

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000;');

function listByRepo() {
  const rows = db.prepare('SELECT id, name, slug, repo_path, sub_projects FROM projects').all();
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug),
    repoPath: String(r.repo_path).replace(/\/+$/, ''),
    subProjects: JSON.parse(String(r.sub_projects || '[]'))
  }));
}

const now = Date.now();
const existing = listByRepo();
const byPath = new Map(existing.map((p) => [p.repoPath, p]));

// 1) Clear nested stale paths on any project that still points at old nested apps
for (const p of existing) {
  const stale = (p.subProjects || []).filter(
    (sp) =>
      typeof sp?.repoPath === 'string' &&
      (sp.repoPath.includes('/Mobile_ACFC/dominos-app') ||
        sp.repoPath.includes('/Mobile_ACFC/PPApp') ||
        sp.relativePath === 'dominos-app' ||
        sp.relativePath === 'PPApp')
  );
  if (stale.length === 0 && (p.subProjects || []).length === 0) continue;

  if (p.repoPath === '/Users/it/Documents/Mobile_ACFC' || stale.length > 0) {
    const cleaned =
      p.repoPath === '/Users/it/Documents/Mobile_ACFC'
        ? []
        : (p.subProjects || []).filter(
            (sp) =>
              !(
                String(sp.repoPath || '').includes('/Mobile_ACFC/dominos-app') ||
                String(sp.repoPath || '').includes('/Mobile_ACFC/PPApp') ||
                sp.relativePath === 'dominos-app' ||
                sp.relativePath === 'PPApp'
              )
          );
    db.prepare('UPDATE projects SET sub_projects = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(cleaned),
      now,
      p.id
    );
    console.log(`cleared sub_projects on ${p.name} (${p.id}) → ${cleaned.length} left`);
  }
}

// 2) Upsert sibling projects by repo_path
for (const s of SIBLINGS) {
  if (!fs.existsSync(s.repoPath)) {
    console.warn(`skip missing folder: ${s.repoPath}`);
    continue;
  }
  const hit = byPath.get(s.repoPath);
  if (hit) {
    if (s.repoPath === '/Users/it/Documents/Mobile_ACFC') {
      // already cleared above; keep name/path
      console.log(`ok exists: ${s.name}`);
    } else {
      console.log(`ok exists: ${s.name}`);
    }
    continue;
  }
  // slug collision?
  const slugHit = existing.find((p) => p.slug === s.slug);
  const slug = slugHit ? `${s.slug}-${Date.now().toString(36).slice(-4)}` : s.slug;
  const id = randomUUID();
  db.prepare(`
    INSERT INTO projects (id, name, slug, description, repo_path, default_branch, quality_policy, sub_projects, project_memory, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '{}', ?, ?)
  `).run(
    id,
    s.name,
    slug,
    s.description,
    s.repoPath,
    s.defaultBranch,
    JSON.stringify(QUALITY),
    now,
    now
  );
  console.log(`imported ${s.name} → ${s.repoPath} (${id})`);
}

console.log('--- projects ---');
for (const row of db.prepare('SELECT name, repo_path, sub_projects FROM projects ORDER BY name').all()) {
  const subs = JSON.parse(String(row.sub_projects || '[]'));
  console.log(
    `${row.name}\t${row.repo_path}\tsubs=${subs.length}` +
      (subs.length ? ` [${subs.map((x) => x.relativePath || x.name).join(', ')}]` : '')
  );
}

db.close();
console.log('done');
