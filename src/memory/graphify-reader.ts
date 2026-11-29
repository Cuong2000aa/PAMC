/**
 * Graphify Reader — extracts a bounded codebase architecture map from
 * `<repoPath>/graphify-out/GRAPH_REPORT.md` (never loads multi-MB graph.json into prompts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GraphifySummary {
  reportPath: string;
  reportDate: string | null;
  summaryLines: string[];
  hubs: string[];
  godNodes: string[];
  communityBlocks: Array<{ title: string; body: string }>;
}

function splitSections(raw: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current = '_header';
  sections.set(current, []);
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      current = line.slice(3).trim();
      if (!sections.has(current)) sections.set(current, []);
    } else {
      sections.get(current)!.push(line);
    }
  }
  return sections;
}

function findSection(sections: Map<string, string[]>, prefix: string): string[] {
  for (const [k, v] of sections.entries()) {
    if (k.toLowerCase().startsWith(prefix.toLowerCase())) return v;
  }
  return [];
}

export function loadGraphifySummary(repoPath: string): GraphifySummary | null {
  const reportPath = path.join(path.resolve(repoPath), 'graphify-out', 'GRAPH_REPORT.md');
  if (!fs.existsSync(reportPath)) return null;
  try {
    const raw = fs.readFileSync(reportPath, 'utf8');
    const firstLine = raw.split(/\r?\n/, 1)[0] || '';
    const dateMatch = firstLine.match(/\((\d{4}-\d{2}-\d{2})\)/);
    const reportDate = dateMatch ? dateMatch[1] : null;

    const sections = splitSections(raw);
    const corpus = findSection(sections, 'Corpus Check').filter((l) => l.trim().startsWith('- '));
    const summary = findSection(sections, 'Summary').filter((l) => l.trim().startsWith('- '));
    const hubs = findSection(sections, 'Community Hubs')
      .filter((l) => l.trim().startsWith('- '))
      .map((l) => l.trim().slice(2).trim())
      .filter(Boolean);
    const godNodes = findSection(sections, 'God Nodes')
      .filter((l) => l.trim().startsWith('- ') || /^\d+\./.test(l.trim()))
      .map((l) => l.trim());

    const commLines = findSection(sections, 'Communities');
    const communityBlocks: Array<{ title: string; body: string }> = [];
    let curTitle = '';
    let curBody: string[] = [];
    for (const line of commLines) {
      if (line.startsWith('### ')) {
        if (curTitle) {
          communityBlocks.push({ title: curTitle, body: curBody.join('\n').trim() });
        }
        curTitle = line.slice(4).trim();
        curBody = [];
      } else if (curTitle && line.trim()) {
        curBody.push(line.trim());
      }
    }
    if (curTitle) {
      communityBlocks.push({ title: curTitle, body: curBody.join('\n').trim() });
    }

    return {
      reportPath,
      reportDate,
      summaryLines: [...corpus, ...summary].map((l) => l.trim()),
      hubs,
      godNodes,
      communityBlocks
    };
  } catch {
    return null;
  }
}

export function formatGraphifyDigest(repoPath: string, maxChars = 2400): string | null {
  const g = loadGraphifySummary(repoPath);
  if (!g) return null;

  const lines: string[] = [
    `Graphify Code Map${g.reportDate ? ` (built ${g.reportDate})` : ''}:`
  ];
  if (g.summaryLines.length) {
    lines.push(...g.summaryLines.slice(0, 5));
  }
  if (g.godNodes.length) {
    lines.push('God Nodes:', ...g.godNodes.slice(0, 8));
  }
  if (g.hubs.length) {
    lines.push(`Top Community Hubs (${g.hubs.length} total): ${g.hubs.slice(0, 25).join(', ')}`);
  }
  lines.push('Note: Graphify is a structural map; Cursor must verify live files before editing.');
  return lines.join('\n').slice(0, maxChars);
}

function tokenizeQuery(query: string): string[] {
  return Array.from(
    new Set(
      String(query || '')
        .toLowerCase()
        .split(/[^a-z0-9_.-]+/i)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3)
    )
  ).slice(0, 25);
}

export function formatGraphifyMissionSlice(
  repoPath: string,
  missionQuery: string,
  maxChars = 2200
): string {
  const g = loadGraphifySummary(repoPath);
  if (!g) return '';
  const tokens = tokenizeQuery(missionQuery);
  if (!tokens.length) return '';

  const matchedHubs = g.hubs.filter((h) => {
    const low = h.toLowerCase();
    return tokens.some((t) => low.includes(t));
  });
  const matchedComms = g.communityBlocks
    .map((c) => {
      const hay = `${c.title}\n${c.body}`.toLowerCase();
      const hits = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
      return { c, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 5)
    .map((x) => `- **${x.c.title}**: ${x.c.body.replace(/\s+/g, ' ').slice(0, 260)}`);

  if (!matchedHubs.length && !matchedComms.length) return '';

  const lines: string[] = [
    '',
    '---',
    `## Graphify Mission Map${g.reportDate ? ` (snapshot ${g.reportDate})` : ''}`
  ];
  if (matchedHubs.length) {
    lines.push(`Matching Hubs: ${matchedHubs.slice(0, 20).join(', ')}`);
  }
  if (matchedComms.length) {
    lines.push('Matching Communities:', ...matchedComms);
  }
  lines.push('---', '');
  return lines.join('\n').slice(0, maxChars);
}
