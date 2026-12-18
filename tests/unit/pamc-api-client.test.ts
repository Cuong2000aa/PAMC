import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  clearPamcAuthTokenCache,
  pamcApproveTaskViaApi,
  pamcCreateMissionViaApi,
  resolvePamcApiBase
} from '../../src/mcp/pamc-api-client.js';

describe('pamc-api-client', () => {
  beforeEach(() => {
    clearPamcAuthTokenCache();
    delete process.env.PAMC_TOKEN;
    delete process.env.PAMC_API_TOKEN;
    delete process.env.PAMC_ADMIN_TOKEN;
  });

  it('resolves API base from PAMC_URL', () => {
    process.env.PAMC_URL = 'http://127.0.0.1:3000/';
    assert.equal(resolvePamcApiBase(), 'http://127.0.0.1:3000');
    delete process.env.PAMC_URL;
  });

  it('approves via login then POST /api/tasks/:id/approve', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const result = await pamcApproveTaskViaApi('task-waiting-1', {
      summary: 'OK from test',
      fetcher: async (url, init) => {
        calls.push({ url, method: init?.method });
        if (url.endsWith('/api/auth/login')) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ token: 'tok-test' }),
            json: async () => ({ token: 'tok-test' })
          };
        }
        if (url.includes('/api/tasks/task-waiting-1/approve')) {
          assert.match(String(init?.headers?.Authorization || ''), /Bearer tok-test/);
          const body = JSON.parse(String(init?.body || '{}'));
          assert.equal(body.summary, 'OK from test');
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                task: { id: 'task-waiting-1', status: 'DONE' },
                missionResumed: true
              }),
            json: async () => ({
              task: { id: 'task-waiting-1', status: 'DONE' },
              missionResumed: true
            })
          };
        }
        throw new Error(`unexpected url ${url}`);
      }
    });

    assert.equal(calls.length, 2);
    assert.equal(result.missionResumed, true);
    assert.equal((result.task as any).status, 'DONE');
  });
});

describe('mission project selection', () => {
  const projects = [
    { id: 'app', repoPath: '/repos/app', subProjects: [
      { repoPath: '/repos/module' }, { repoPath: '/repos/shared' }
    ] },
    { id: 'app-pro', repoPath: '/repos/app-pro', subProjects: [{ repoPath: '/repos/shared' }] }
  ];

  function dispatch(options: { projectId?: string; repoPath?: string }, calls: string[]) {
    return pamcCreateMissionViaApi({
      ...options, title: 'Test', description: 'Test', autoRun: false,
      fetcher: async (url, init) => {
        const route = new URL(url).pathname;
        if (route === '/api/auth/login') {
          const login = { token: 'test-token' };
          return { ok: true, status: 200, text: async () => JSON.stringify(login), json: async () => login };
        }
        calls.push(`${init?.method} ${route}`);
        let data: unknown;
        if (route === '/api/projects') data = projects;
        else if (route === '/api/missions') data = JSON.parse(init!.body!);
        else throw new Error(`Unexpected request ${route}`);
        return { ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data };
      }
    });
  }

  for (const [options, owner] of [
    [{ projectId: 'app' }, 'app'],
    [{ repoPath: '/repos/app-pro///' }, 'app-pro'],
    [{ repoPath: '/repos/app/../module' }, 'app'],
    [{ repoPath: '  /repos/module  ' }, 'app'],
    [{ repoPath: path.relative(process.cwd(), '/repos/module') }, 'app'],
    [{ projectId: 'app', repoPath: '/repos/module' }, 'app'],
    [{ projectId: 'app-pro', repoPath: '/repos/shared' }, 'app-pro']
  ] as const) {
    it(`creates under ${owner} for ${JSON.stringify(options)}`, async () => {
      const calls: string[] = [];
      const { mission } = await dispatch(options, calls);
      const target = 'repoPath' in options ? options.repoPath : undefined;
      assert.equal(mission.projectId, owner);
      assert.equal(mission.context.targetRepoPath, target ? path.resolve(target.trim()) : undefined);
      assert.deepEqual(calls, target ? ['GET /api/projects', 'POST /api/missions'] : ['POST /api/missions']);
    });
  }

  for (const [options, reason] of [
    [{ repoPath: '/repos' }, /repoPath=\/repos$/],
    [{ repoPath: '/repos/app-p' }, /repoPath=\/repos\/app-p$/],
    [{ repoPath: '/repos/app/child' }, /repoPath=\/repos\/app\/child$/],
    [{ repoPath: '/repos/shared' }, /Ambiguous.*repoPath=/],
    [{ projectId: 'app', repoPath: '/repos/app-pro' }, /projectId=app.*repoPath=/],
    [{ projectId: 'app', repoPath: '/repos/unregistered' }, /projectId=app.*repoPath=\/repos\/unregistered$/],
    [{ projectId: 'unknown', repoPath: '/repos/app' }, /projectId=unknown.*repoPath=/]
  ] as const) {
    it(`rejects ${JSON.stringify(options)} before creation`, async () => {
      const calls: string[] = [];
      await assert.rejects(dispatch(options, calls), reason);
      assert.deepEqual(calls, ['GET /api/projects']);
    });
  }

  it('rejects a blank repoPath even with a valid projectId', async () => {
    const calls: string[] = [];
    await assert.rejects(dispatch({ projectId: 'app', repoPath: '   ' }, calls), /repoPath must not be blank/);
    assert.deepEqual(calls, []);
  });
});
