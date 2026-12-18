/**
 * Thin HTTP client for MCP tools that must hit the running PAMC control plane
 * (approve / resume mission) instead of writing SQLite directly.
 */
import path from 'node:path';

export function resolvePamcApiBase(): string {
  const explicit = String(process.env.PAMC_URL || process.env.PAMC_API_URL || '').trim();
  if (explicit) return explicit.replace(/\/$/, '');
  const host = String(process.env.PAMC_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = String(process.env.PAMC_PORT || '3000').trim() || '3000';
  return `http://${host}:${port}`;
}

export type PamcApiFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string }
) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<any>;
}>;

async function defaultFetch(input: string, init?: RequestInit): Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json: () => Promise<any>;
}> {
  const res = await fetch(input, init);
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
    json: () => res.json()
  };
}

let cachedToken: { token: string; expiresAt: number } | null = null;

export async function resolvePamcAuthToken(fetcher: PamcApiFetch = defaultFetch): Promise<string> {
  const envToken = String(
    process.env.PAMC_TOKEN || process.env.PAMC_API_TOKEN || process.env.PAMC_ADMIN_TOKEN || ''
  ).trim();
  if (envToken) return envToken;
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }
  const base = resolvePamcApiBase();
  const username = String(process.env.PAMC_USERNAME || process.env.PAMC_USER || 'admin').trim() || 'admin';
  const password = String(process.env.PAMC_PASSWORD || process.env.PAMC_ADMIN_PASSWORD || 'admin');
  const res = await fetcher(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const bodyText = await res.text();
  let data: any = {};
  try {
    data = bodyText ? JSON.parse(bodyText) : {};
  } catch {
    data = {};
  }
  if (!res.ok || !data?.token) {
    throw new Error(
      `PAMC login failed (${res.status}) at ${base}/api/auth/login — set PAMC_TOKEN or PAMC_USERNAME/PAMC_PASSWORD. ${data?.error || bodyText.slice(0, 160)}`
    );
  }
  cachedToken = { token: String(data.token), expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
  return cachedToken.token;
}

/** Reset cached login (tests). */
export function clearPamcAuthTokenCache(): void {
  cachedToken = null;
}

export async function pamcApproveTaskViaApi(
  taskId: string,
  options?: { summary?: string; fetcher?: PamcApiFetch }
): Promise<{ task: unknown; missionResumed: boolean; raw: unknown }> {
  const fetcher = options?.fetcher || defaultFetch;
  const base = resolvePamcApiBase();
  const token = await resolvePamcAuthToken(fetcher);
  const res = await fetcher(`${base}/api/tasks/${encodeURIComponent(taskId)}/approve`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ summary: options?.summary || 'Approved via Cursor MCP (pamc_task_approve)' })
  });
  const bodyText = await res.text();
  let data: any = {};
  try {
    data = bodyText ? JSON.parse(bodyText) : {};
  } catch {
    data = { raw: bodyText };
  }
  if (!res.ok) {
    throw new Error(
      `Approve failed (${res.status}) for task ${taskId}: ${data?.error || data?.message || bodyText.slice(0, 240)}`
    );
  }
  return {
    task: data.task ?? data,
    missionResumed: Boolean(data.missionResumed),
    raw: data
  };
}

export async function pamcCreateMissionViaApi(options: {
  projectId?: string;
  repoPath?: string;
  title: string;
  description: string;
  priority?: string;
  riskLevel?: string;
  autoRun?: boolean;
  acceptanceCriteria?: string[];
  fetcher?: PamcApiFetch;
}): Promise<{
  mission: any;
  tasks: any[];
  runStarted: boolean;
  controlPlaneUrl: string;
  raw: unknown;
}> {
  const fetcher = options.fetcher || defaultFetch;
  const base = resolvePamcApiBase();
  const token = await resolvePamcAuthToken(fetcher);
  let projectId = String(options.projectId || '').trim();
  let targetRepoPath: string | undefined;
  if (options.repoPath !== undefined) {
    const repoPath = options.repoPath.trim();
    if (!repoPath) throw new Error('repoPath must not be blank');
    const projectsRes = await fetcher(`${base}/api/projects`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    });
    const projectsText = await projectsRes.text();
    let projects: any;
    try {
      projects = JSON.parse(projectsText);
    } catch {
      throw new Error(`List projects failed (${projectsRes.status}): invalid JSON`);
    }
    if (!projectsRes.ok || !Array.isArray(projects)) {
      throw new Error(`List projects failed (${projectsRes.status}): ${projectsText.slice(0, 200)}`);
    }
    const want = path.resolve(repoPath);
    const matchesRoot = (root?: string) => root?.trim() && path.resolve(root.trim()) === want;
    const matches = projects.filter(
      (project: any) =>
        (!projectId || project.id === projectId) &&
        (matchesRoot(project.repoPath) ||
          project.subProjects?.some((sub: any) => matchesRoot(sub.repoPath)))
    );
    if (!matches.length) {
      const owner = projectId ? `projectId=${projectId}` : 'PAMC project';
      throw new Error(`No ${owner} matches repoPath=${want}`);
    }
    if (matches.length > 1) throw new Error(`Ambiguous PAMC projects for repoPath=${want}`);
    projectId = matches[0].id;
    targetRepoPath = want;
  }
  if (!projectId) {
    throw new Error('projectId or repoPath is required');
  }
  const createRes = await fetcher(`${base}/api/missions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      projectId,
      title: options.title,
      description: options.description,
      priority: options.priority || 'HIGH',
      riskLevel: options.riskLevel || 'MEDIUM',
      acceptanceCriteria: options.acceptanceCriteria || [],
      autoPlan: true,
      context: {
        source: 'ide-mcp',
        linkedIdeChat: true,
        ...(targetRepoPath ? { targetRepoPath } : {})
      }
    })
  });
  const createText = await createRes.text();
  let created: any = {};
  try {
    created = createText ? JSON.parse(createText) : {};
  } catch {
    created = { raw: createText };
  }
  if (!createRes.ok) {
    throw new Error(
      `Create mission failed (${createRes.status}): ${created?.error || created?.message || createText.slice(0, 240)}`
    );
  }
  const mission = created.mission || created;
  const tasks = created.tasks || [];
  const missionId = String(mission.id || '');
  let runStarted = false;
  if (options.autoRun !== false && missionId) {
    const runRes = await fetcher(`${base}/api/missions/${encodeURIComponent(missionId)}/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ async: true, autoDeliver: false })
    });
    const runText = await runRes.text();
    if (!runRes.ok && runRes.status !== 202) {
      return {
        mission,
        tasks,
        runStarted: false,
        controlPlaneUrl: `${base}/#missions`,
        raw: { created, runError: runText.slice(0, 300) }
      };
    }
    runStarted = true;
  }
  return {
    mission,
    tasks,
    runStarted,
    controlPlaneUrl: `${base}/#missions`,
    raw: created
  };
}
