/**
 * Plan-phase SPEC_INVENTORY gate — force API / BE fields / screen nav evidence before Code.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Mission } from '../core/types.js';
import { resolveMissionPacketDir } from './mission-packet.js';

export const SPEC_INVENTORY_FILENAME = 'SPEC_INVENTORY.md';

const SPEC_PROMPT_BLOCK = `
## BẮT BUỘC — SPEC_INVENTORY (trước khi kết thúc Plan)
Tạo/cập nhật file trong mission packet:
\`${SPEC_INVENTORY_FILENAME}\`

Phải có đủ 3 mục (không được bịa; thiếu → ghi UNKNOWN / NEEDS_BE / NEEDS_HUMAN):
1. **APIs** — method + path (vd. GET rest/V1/...) + file service trong repo
2. **BE fields** — tên field/json/custom_attributes thật từ model/payload
3. **Nav** — màn A → màn B (widget/route/GetX) kèm file

Nếu thiếu BRD/OpenAPI: liệt kê câu hỏi NEEDS_HUMAN, không suy diễn để "cho đủ".
`.trim();

export function formatSpecInventoryPromptBlock(): string {
  return SPEC_PROMPT_BLOCK;
}

export function specInventoryPath(mission: Mission, repoPath: string): string {
  const { absoluteDir } = resolveMissionPacketDir(mission, repoPath);
  return path.join(absoluteDir, SPEC_INVENTORY_FILENAME);
}

export function readSpecInventory(mission: Mission, repoPath: string): string | null {
  const p = specInventoryPath(mission, repoPath);
  try {
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export interface SpecInventoryAssessment {
  exists: boolean;
  passed: boolean;
  hasApis: boolean;
  hasFields: boolean;
  hasNav: boolean;
  needsHuman: boolean;
  reasons: string[];
}

export function assessSpecInventory(content: string | null | undefined): SpecInventoryAssessment {
  const text = String(content || '');
  const exists = text.trim().length > 40;
  const hasApis = /##\s*API|\bAPIs?\b|GET\s+|POST\s+|PUT\s+|DELETE\s+|\/V1\/|graphql/i.test(text);
  const hasFields = /##\s*(BE\s*)?Field|custom_attributes|attribute_code|\.fromJson|json\[/i.test(text);
  const hasNav = /##\s*Nav|Navigate|Get\.to|Screen\s*→|→\s*\w+Screen|route/i.test(text);
  const needsHuman = /NEEDS_HUMAN|NEEDS_BE|UNKNOWN/i.test(text);
  const reasons: string[] = [];
  if (!exists) reasons.push(`Thiếu ${SPEC_INVENTORY_FILENAME} trong mission packet`);
  if (exists && !hasApis) reasons.push('SPEC_INVENTORY thiếu mục APIs (method/path + file)');
  if (exists && !hasFields) reasons.push('SPEC_INVENTORY thiếu mục BE fields');
  if (exists && !hasNav) reasons.push('SPEC_INVENTORY thiếu mục Nav màn hình');
  const passed = exists && hasApis && hasFields && hasNav && !needsHuman;
  if (needsHuman) reasons.push('SPEC_INVENTORY còn UNKNOWN / NEEDS_BE / NEEDS_HUMAN — cần người duyệt');
  return { exists, passed, hasApis, hasFields, hasNav, needsHuman, reasons };
}

/** Soft bootstrap from plan text when agent forgot the file but mentioned APIs in output */
export function writeSpecInventoryStub(
  mission: Mission,
  repoPath: string,
  planText: string
): { path: string; created: boolean } {
  const { absoluteDir } = resolveMissionPacketDir(mission, repoPath);
  fs.mkdirSync(absoluteDir, { recursive: true });
  const dest = path.join(absoluteDir, SPEC_INVENTORY_FILENAME);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 40) {
    return { path: dest, created: false };
  }
  const apiHits = Array.from(
    new Set(
      (planText.match(/(?:GET|POST|PUT|DELETE|PATCH)\s+[^\s`]+|\/V1\/[^\s`)+]+/gi) || []).map((s) =>
        s.trim()
      )
    )
  ).slice(0, 20);
  const body = `# SPEC_INVENTORY — ${mission.title}

> Auto-stub từ Plan output. Bổ sung cho đủ trước Code.

## APIs
${apiHits.length ? apiHits.map((a) => `- ${a} — file: UNKNOWN`).join('\n') : '- UNKNOWN — NEEDS_HUMAN: chưa liệt kê API từ source'}

## BE fields
- UNKNOWN — NEEDS_HUMAN: điền field/json/custom_attributes từ model

## Nav
- UNKNOWN — NEEDS_HUMAN: màn A → màn B + file

## Open questions
- NEEDS_BE / NEEDS_HUMAN
`;
  fs.writeFileSync(dest, body, 'utf8');
  return { path: dest, created: true };
}
