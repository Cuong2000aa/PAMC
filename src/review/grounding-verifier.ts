/**
 * Deterministic Grounding Verifier (Anti-Hallucination Gate)
 * Verifies that file paths cited in an agent's Plan or output actually exist on disk
 * (unless explicitly marked as a new file to create) before coding begins.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface GroundingReport {
  passed: boolean;
  verifiedFiles: string[];
  plannedNewFiles: string[];
  hallucinatedFiles: string[];
}

const FILE_PATH_REGEX =
  /(?<![:/\w])(?:lib|src|test|tests|integration_test|docs|scripts|android|ios|app|components|pages|data)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]{1,8}\b/g;

const NEW_FILE_HINT_REGEX =
  /\b(create|new file|add file|tạo mới|tạo file|thêm file|sẽ tạo|file mới)\b/i;

export function verifyPlanGrounding(params: {
  repoPath: string;
  planText: string;
}): GroundingReport {
  const { repoPath, planText } = params;
  const verifiedFiles: string[] = [];
  const plannedNewFiles: string[] = [];
  const hallucinatedFiles: string[] = [];

  if (!planText || !repoPath || !fs.existsSync(repoPath)) {
    return { passed: true, verifiedFiles, plannedNewFiles, hallucinatedFiles };
  }

  const lines = planText.split('\n');
  const seen = new Set<string>();

  for (const line of lines) {
    const matches = line.match(FILE_PATH_REGEX) || [];
    const isNewHint = NEW_FILE_HINT_REGEX.test(line);

    for (const raw of matches) {
      const rel = raw.trim().replace(/^\.\//, '');
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);

      const abs = path.join(repoPath, rel);
      if (fs.existsSync(abs)) {
        verifiedFiles.push(rel);
      } else if (isNewHint) {
        plannedNewFiles.push(rel);
      } else {
        hallucinatedFiles.push(rel);
      }
    }
  }

  return {
    passed: hallucinatedFiles.length === 0,
    verifiedFiles,
    plannedNewFiles,
    hallucinatedFiles
  };
}
