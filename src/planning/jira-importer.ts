/**
 * PAMC Jira Ticket Importer
 * Reads Jira tasks/issues either via direct Jira REST API (when JIRA_BASE_URL/JIRA_API_TOKEN are set)
 * or via the authenticated Cursor CLI adapter (leveraging Cursor's connected Jira MCP).
 */

import type { IIDEAdapter } from '../adapters/adapter.interface.js';
import type { TaskPriority, TaskRiskLevel } from '../core/types.js';

export interface JiraIssue {
  key: string;
  summary: string;
  description: string;
  acceptanceCriteria: string[];
  priority: TaskPriority;
  riskLevel: TaskRiskLevel;
  status: string;
  source: 'jira-rest' | 'cursor-mcp';
}

function mapJiraPriority(raw?: string): TaskPriority {
  const p = String(raw || '').toLowerCase();
  if (p.includes('highest') || p.includes('blocker') || p.includes('critical')) return 'CRITICAL';
  if (p.includes('high')) return 'HIGH';
  if (p.includes('low')) return 'LOW';
  return 'MEDIUM';
}

function extractAcceptanceCriteria(text: string): string[] {
  const lines = text.split('\n');
  const criteria: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(AC\d+|[-*]\s+AC\d+|[-*]\s+\[.\])/i.test(trimmed)) {
      criteria.push(trimmed.replace(/^[-*]\s*/, ''));
    }
  }
  return criteria;
}

function flattenAdfText(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.text === 'string') return node.text;
  if (Array.isArray(node.content)) {
    return node.content.map(flattenAdfText).join(node.type === 'paragraph' ? '\n' : ' ');
  }
  return '';
}

export class JiraImporter {
  static hasDirectConfig(): boolean {
    return Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN);
  }

  /**
   * Fetch issue directly from Jira Cloud REST API v3
   */
  async fetchIssueDirect(issueKey: string): Promise<JiraIssue> {
    const baseUrl = (process.env.JIRA_BASE_URL || '').replace(/\/$/, '');
    const email = process.env.JIRA_EMAIL || '';
    const token = process.env.JIRA_API_TOKEN || '';

    if (!baseUrl || !email || !token) {
      throw new Error('JIRA_BASE_URL, JIRA_EMAIL, and JIRA_API_TOKEN are not configured.');
    }

    const auth = Buffer.from(`${email}:${token}`).toString('base64');
    const url = `${baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey.trim())}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json'
      }
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Jira API ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as any;
    const fields = data.fields || {};
    const summary = String(fields.summary || issueKey);
    const description =
      typeof fields.description === 'string'
        ? fields.description
        : flattenAdfText(fields.description).trim();
    const priority = mapJiraPriority(fields.priority?.name);

    return {
      key: String(data.key || issueKey),
      summary,
      description: description || summary,
      acceptanceCriteria: extractAcceptanceCriteria(description),
      priority,
      riskLevel: priority === 'CRITICAL' ? 'HIGH' : 'MEDIUM',
      status: String(fields.status?.name || 'To Do'),
      source: 'jira-rest'
    };
  }

  /**
   * Fetch issue via Cursor adapter (uses Cursor's connected Jira MCP on host)
   */
  async fetchIssueViaCursor(issueKey: string, workspacePath: string, cursorAdapter: IIDEAdapter): Promise<JiraIssue> {
    const session = await cursorAdapter.createSession('agent-cursor-jira', workspacePath);
    const prompt = [
      `Read Jira issue "${issueKey.trim()}" using your connected Jira/Atlassian MCP tool.`,
      `Return ONLY a valid JSON object (no markdown fences) with keys:`,
      `{"key":"${issueKey.trim()}","summary":"...","description":"...","acceptanceCriteria":["..."],"priority":"HIGH|MEDIUM|LOW|CRITICAL","status":"..."}`
    ].join('\n');

    const handle = await cursorAdapter.sendTask(session.sessionId, {
      taskId: `jira-import-${issueKey}`,
      title: `Read Jira ${issueKey}`,
      prompt,
      workspacePath
    });

    let rawOutput = '';
    for await (const ev of cursorAdapter.streamEvents(handle.executionId)) {
      if (ev.content) rawOutput += ev.content;
    }
    const result = await cursorAdapter.getResult(handle.executionId);
    const text = (rawOutput || result.output || '').trim();

    return JiraImporter.parseCursorJiraResponse(issueKey, text);
  }

  static parseCursorJiraResponse(issueKey: string, rawText: string): JiraIssue {
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        const summary = String(parsed.summary || issueKey);
        const description = String(parsed.description || summary);
        const ac = Array.isArray(parsed.acceptanceCriteria)
          ? parsed.acceptanceCriteria.map(String)
          : extractAcceptanceCriteria(description);
        const priority = mapJiraPriority(parsed.priority);
        return {
          key: String(parsed.key || issueKey),
          summary,
          description,
          acceptanceCriteria: ac,
          priority,
          riskLevel: priority === 'CRITICAL' ? 'HIGH' : 'MEDIUM',
          status: String(parsed.status || 'To Do'),
          source: 'cursor-mcp'
        };
      } catch {}
    }

    // Fallback: preserve raw text if Cursor returned plain text instead of strict JSON
    return {
      key: issueKey.trim(),
      summary: `${issueKey.trim()} (Imported via Cursor Jira)`,
      description: rawText || `Jira ticket ${issueKey.trim()}`,
      acceptanceCriteria: extractAcceptanceCriteria(rawText),
      priority: 'MEDIUM',
      riskLevel: 'MEDIUM',
      status: 'To Do',
      source: 'cursor-mcp'
    };
  }
}

export const jiraImporter = new JiraImporter();
