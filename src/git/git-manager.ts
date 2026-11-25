/**
 * PAMC Git & Code Delivery Subsystem
 * Implements repository operations, pre-push safety checks, diff hashing,
 * and automated GitHub/GitLab PR/MR creation via official CLIs and REST APIs (Decision Q9).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const execFileAsync = promisify(execFile);

export interface GitStatusResult {
  branch: string;
  isClean: boolean;
  modifiedFiles: string[];
  untrackedFiles: string[];
  ahead: number;
  behind: number;
}

export interface PrePushCheckResult {
  passed: boolean;
  reasons: string[];
}

export interface PullRequestResult {
  success: boolean;
  prUrl?: string;
  prNumber?: number;
  error?: string;
}

export interface CommitInfo {
  sha: string;
  author: string;
  date: string;
  message: string;
}

export class GitManager {
  private ghCliPath: string | null = null;
  private glabCliPath: string | null = null;

  /**
   * Resolve `gh` CLI path
   */
  public getGhCliPath(): string | null {
    if (this.ghCliPath) return this.ghCliPath;
    const candidates = [
      path.join(os.homedir(), '.local', 'bin', 'gh'),
      '/usr/local/bin/gh',
      '/opt/homebrew/bin/gh',
      '/usr/bin/gh'
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.ghCliPath = cand;
        return cand;
      }
    }
    return null;
  }

  /**
   * Resolve `glab` CLI path
   */
  public getGlabCliPath(): string | null {
    if (this.glabCliPath) return this.glabCliPath;
    const candidates = [
      path.join(os.homedir(), '.local', 'bin', 'glab'),
      '/usr/local/bin/glab',
      '/opt/homebrew/bin/glab',
      '/usr/bin/glab'
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.glabCliPath = cand;
        return cand;
      }
    }
    return null;
  }

  /**
   * Execute git command with working directory
   */
  async runGit(repoPath: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd: repoPath });
    return stdout.trim();
  }

  /**
   * Get branch name, status, and file changes
   */
  async getStatus(repoPath: string): Promise<GitStatusResult> {
    const branch = await this.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const statusOutput = await this.runGit(repoPath, ['status', '--porcelain']);

    const lines = statusOutput ? statusOutput.split('\n') : [];
    const modified: string[] = [];
    const untracked: string[] = [];

    for (const line of lines) {
      if (!line) continue;
      const code = line.substring(0, 2).trim();
      const file = line.substring(3).trim();
      if (code === '??') {
        untracked.push(file);
      } else {
        modified.push(file);
      }
    }

    return {
      branch,
      isClean: lines.length === 0,
      modifiedFiles: modified,
      untrackedFiles: untracked,
      ahead: 0,
      behind: 0
    };
  }

  /**
   * Guard: Asserts working tree is clean before starting disruptive operations
   */
  async assertCleanWorkspace(repoPath: string): Promise<void> {
    const status = await this.getStatus(repoPath);
    if (!status.isClean) {
      throw new Error(`Workspace is dirty: ${status.modifiedFiles.length} modified, ${status.untrackedFiles.length} untracked files. Commit or stash changes first.`);
    }
  }

  /**
   * Get working diff or staged diff
   */
  async getDiff(repoPath: string, stagedOnly: boolean = false): Promise<string> {
    const args = stagedOnly ? ['diff', '--cached'] : ['diff'];
    return this.runGit(repoPath, args);
  }

  /**
   * Compute deterministic SHA-256 hash of normalized diff content
   */
  computeDiffHash(diffText: string): string {
    const normalized = diffText
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => !l.startsWith('index ') && !l.startsWith('diff --git'))
      .join('\n');
    return createHash('sha256').update(normalized).digest('hex');
  }

  /**
   * Create a new working branch
   */
  async createBranch(repoPath: string, branchName: string, baseBranch: string = 'main'): Promise<void> {
    await this.runGit(repoPath, ['checkout', '-b', branchName, baseBranch]);
  }

  /**
   * Switch to an existing branch safely
   */
  async switchBranch(repoPath: string, branchName: string): Promise<void> {
    await this.runGit(repoPath, ['checkout', branchName]);
  }

  /**
   * Stage specific task files and commit, preventing contamination of unrelated user modifications (Section 11)
   */
  async createScopedCommit(params: {
    repoPath: string;
    filesToStage?: string[];
    message: string;
    author?: string;
  }): Promise<string> {
    const author = params.author || 'PAMC Bot <bot@pamc.local>';
    const files = params.filesToStage && params.filesToStage.length > 0 ? params.filesToStage : [];

    if (files.length > 0) {
      for (const f of files) {
        if (fs.existsSync(path.join(params.repoPath, f))) {
          await this.runGit(params.repoPath, ['add', f]);
        }
      }
    } else {
      await this.runGit(params.repoPath, ['add', '-A']);
    }

    await this.runGit(params.repoPath, ['commit', '-m', params.message, `--author=${author}`]);
    return this.runGit(params.repoPath, ['rev-parse', 'HEAD']);
  }

  /**
   * Stage files and commit
   */
  async createCommit(repoPath: string, message: string, author: string = 'PAMC Bot <bot@pamc.local>'): Promise<string> {
    return this.createScopedCommit({ repoPath, message, author });
  }

  /**
   * Retrieve recent commit history
   */
  async getCommitHistory(repoPath: string, limit: number = 10): Promise<CommitInfo[]> {
    const format = '%H|%an <%ae>|%ad|%s';
    const output = await this.runGit(repoPath, ['log', `-${limit}`, `--pretty=format:${format}`, '--date=iso']);
    const lines = output.split('\n').filter(Boolean);

    return lines.map((line) => {
      const [sha, author, date, message] = line.split('|');
      return { sha, author, date, message };
    });
  }

  /**
   * Mandatory Pre-Push Safety Check (Decision Q9)
   * Enforces: No protected branch pushes, no uncommitted conflict markers, no secrets in diff
   */
  async prePushSafetyCheck(repoPath: string, targetBranch: string): Promise<PrePushCheckResult> {
    const reasons: string[] = [];

    // 1. Guard against direct push to protected branches
    const protectedBranches = ['main', 'master', 'production', 'release'];
    if (protectedBranches.includes(targetBranch.toLowerCase())) {
      reasons.push(`Direct push to protected branch "${targetBranch}" is strictly forbidden. A PR/MR must be opened.`);
    }

    // 2. Scan working and staged diffs for unresolved conflict markers and secrets
    const unstagedDiff = await this.getDiff(repoPath, false);
    const stagedDiff = await this.getDiff(repoPath, true);
    const diff = `${unstagedDiff}\n${stagedDiff}`;
    const conflictMarkerRegex = /^\+(<{7}|={7}|>{7})(?: |$)/m;
    if (conflictMarkerRegex.test(diff)) {
      reasons.push('Unresolved git merge conflict markers found in diff.');
    }

    // 3. Scan diff for obvious secrets (API keys, private keys)
    const secretPatterns = [
      /BEGIN (RSA|OPENSSH|EC|DSA) PRIVATE KEY/,
      /\bsk-[a-zA-Z0-9]{32,}\b/,
      /\bghp_[a-zA-Z0-9]{36,}\b/,
      /\bAIza[0-9A-Za-z-_]{35}\b/
    ];

    for (const pattern of secretPatterns) {
      if (pattern.test(diff)) {
        reasons.push('Potential secret or credential detected in diff. Push aborted for security.');
        break;
      }
    }

    return {
      passed: reasons.length === 0,
      reasons
    };
  }

  /**
   * Push branch to remote repository
   */
  async push(repoPath: string, remote: string = 'origin', branchName?: string): Promise<string> {
    const branch = branchName || (await this.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']));
    const check = await this.prePushSafetyCheck(repoPath, branch);
    if (!check.passed) {
      throw new Error(`Pre-push safety check failed:\n- ${check.reasons.join('\n- ')}`);
    }

    return this.runGit(repoPath, ['push', '-u', remote, branch]);
  }

  /**
   * Pull latest changes from remote repository
   */
  async pull(repoPath: string, remote: string = 'origin', branchName?: string): Promise<string> {
    const branch = branchName || (await this.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']));
    return this.runGit(repoPath, ['pull', remote, branch]);
  }

  /**
   * Merge sourceBranch into targetBranch locally
   */
  async mergeBranch(repoPath: string, sourceBranch: string, targetBranch?: string): Promise<string> {
    const target = targetBranch || (await this.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']));
    const current = await this.runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (current !== target) {
      await this.runGit(repoPath, ['checkout', target]);
    }
    return this.runGit(repoPath, ['merge', '--no-ff', sourceBranch, '-m', `Merge branch '${sourceBranch}' into ${target}`]);
  }

  /**
   * Detect Git hosting provider from remote origin URL
   */
  async detectProvider(repoPath: string, remote: string = 'origin'): Promise<'github' | 'gitlab' | 'bitbucket'> {
    try {
      const url = await this.runGit(repoPath, ['remote', 'get-url', remote]);
      if (url.toLowerCase().includes('bitbucket')) return 'bitbucket';
      if (url.toLowerCase().includes('gitlab')) return 'gitlab';
    } catch {}
    return 'github';
  }

  /**
   * Extract owner/workspace and repository slug from Git remote origin URL
   */
  async getRemoteRepoInfo(repoPath: string, remote: string = 'origin'): Promise<{ owner: string; repo: string } | null> {
    try {
      const url = await this.runGit(repoPath, ['remote', 'get-url', remote]);
      const cleaned = url.trim().replace(/\.git$/, '');
      const match = cleaned.match(/[:/]([^/]+)\/([^/]+)$/);
      if (match) {
        return { owner: match[1], repo: match[2] };
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Automated Pull Request / Merge Request creation for GitHub / GitLab / Bitbucket
   * Invokes real official CLIs (gh / glab) or authenticated REST APIs.
   * Never returns hardcoded URLs.
   */
  async createPullRequest(params: {
    repoPath: string;
    title: string;
    body: string;
    head: string;
    base: string;
    provider?: 'github' | 'gitlab' | 'bitbucket';
    token?: string;
  }): Promise<PullRequestResult> {
    const provider = params.provider || (await this.detectProvider(params.repoPath));

    if (provider === 'bitbucket') {
      return this.createBitbucketPullRequest(params);
    } else if (provider === 'gitlab') {
      return this.createGitLabMergeRequest(params);
    } else {
      return this.createGitHubPullRequest(params);
    }
  }

  private async createGitHubPullRequest(params: {
    repoPath: string;
    title: string;
    body: string;
    head: string;
    base: string;
    token?: string;
  }): Promise<PullRequestResult> {
    const ghCli = this.getGhCliPath();

    // 1. Try official gh CLI if installed and authenticated
    if (ghCli) {
      try {
        const { stdout } = await execFileAsync(
          ghCli,
          [
            'pr', 'create',
            '--title', params.title,
            '--body', params.body,
            '--head', params.head,
            '--base', params.base
          ],
          { cwd: params.repoPath, timeout: 30_000 }
        );

        const prUrl = stdout.trim();
        const prNumberMatch = prUrl.match(/\/pull\/(\d+)/);
        const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : undefined;

        if (prUrl.startsWith('https://github.com/')) {
          return {
            success: true,
            prUrl,
            prNumber
          };
        }
      } catch (err: any) {
        // If gh fails due to missing remote or network, propagate error
        const errMsg = (err.stderr || err.message || '').trim();
        if (errMsg.includes('no open pull requests') || errMsg.includes('already exists')) {
          return { success: false, error: errMsg };
        }
      }
    }

    // 2. Try GitHub REST API if token is provided
    const token = params.token || process.env.GITHUB_TOKEN;
    const repoInfo = await this.getRemoteRepoInfo(params.repoPath);

    if (token && repoInfo) {
      try {
        const apiUrl = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/pulls`;
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `token ${token}`,
            'User-Agent': 'PAMC-Control-Plane'
          },
          body: JSON.stringify({
            title: params.title,
            body: params.body,
            head: params.head,
            base: params.base
          })
        });

        const data = (await res.json()) as any;
        if (res.status === 201 && data.html_url) {
          return {
            success: true,
            prUrl: data.html_url,
            prNumber: data.number
          };
        } else {
          return {
            success: false,
            error: data.message || `GitHub API returned HTTP ${res.status}`
          };
        }
      } catch (err: any) {
        return { success: false, error: `GitHub REST API request failed: ${err.message}` };
      }
    }

    // 3. Neither gh CLI nor token available or remote not configured
    if (!repoInfo) {
      return {
        success: false,
        error: 'Repository has no remote "origin" configured. Please run "git remote add origin <url>" and push your branch first.'
      };
    }

    return {
      success: false,
      error: 'GitHub credentials missing: Install/login via "gh auth login" or provide GITHUB_TOKEN environment variable.'
    };
  }

  private async createGitLabMergeRequest(params: {
    repoPath: string;
    title: string;
    body: string;
    head: string;
    base: string;
    token?: string;
  }): Promise<PullRequestResult> {
    const glabCli = this.getGlabCliPath();

    if (glabCli) {
      try {
        const { stdout } = await execFileAsync(
          glabCli,
          [
            'mr', 'create',
            '--title', params.title,
            '--description', params.body,
            '--source-branch', params.head,
            '--target-branch', params.base,
            '--yes'
          ],
          { cwd: params.repoPath, timeout: 30_000 }
        );

        const mrUrl = stdout.trim();
        const mrNumberMatch = mrUrl.match(/\/merge_requests\/(\d+)/);
        const prNumber = mrNumberMatch ? parseInt(mrNumberMatch[1], 10) : undefined;

        return {
          success: true,
          prUrl: mrUrl,
          prNumber
        };
      } catch (err: any) {
        return { success: false, error: (err.stderr || err.message).trim() };
      }
    }

    const token = params.token || process.env.GITLAB_TOKEN;
    if (!token) {
      return {
        success: false,
        error: 'GitLab delivery blocked: Neither glab CLI nor GITLAB_TOKEN is configured. Run "glab auth login" or set GITLAB_TOKEN environment variable.'
      };
    }

    // Resolve remote origin URL to determine host and project path
    let originUrl = '';
    try {
      const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: params.repoPath });
      originUrl = stdout.trim();
    } catch {
      return {
        success: false,
        error: 'GitLab delivery failed: Git repository has no configured remote "origin"'
      };
    }

    let host = 'gitlab.com';
    let projectPath = '';

    const httpsMatch = originUrl.match(/https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/);
    const sshMatch = originUrl.match(/git@([^:]+):(.+?)(?:\.git)?$/);

    if (httpsMatch) {
      host = httpsMatch[1];
      projectPath = httpsMatch[2];
    } else if (sshMatch) {
      host = sshMatch[1];
      projectPath = sshMatch[2];
    } else {
      return {
        success: false,
        error: `Cannot parse GitLab project path from origin URL: "${originUrl}"`
      };
    }

    const apiUrl = `https://${host}/api/v4/projects/${encodeURIComponent(projectPath)}/merge_requests`;
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'PRIVATE-TOKEN': token
        },
        body: JSON.stringify({
          source_branch: params.head,
          target_branch: params.base,
          title: params.title,
          description: params.body
        })
      });

      const data = (await res.json().catch(() => ({}))) as any;
      if (res.status === 201) {
        return {
          success: true,
          prUrl: data.web_url,
          prNumber: data.iid
        };
      }

      if (res.status === 409) {
        const msg = Array.isArray(data.message) ? data.message.join('; ') : (data.message || 'MR already exists');
        return {
          success: false,
          error: `Merge Request conflict (409): ${msg}`
        };
      }

      return {
        success: false,
        error: `GitLab API responded with ${res.status}: ${JSON.stringify(data.message || data.error || res.statusText)}`
      };
    } catch (err: any) {
      return {
        success: false,
        error: `GitLab REST API request failed: ${err.message}`
      };
    }
  }

  private getBitbucketAuthHeader(token?: string): string | null {
    const bearer = token || process.env.BITBUCKET_TOKEN;
    if (bearer) return `Bearer ${bearer}`;
    const user = process.env.BITBUCKET_USERNAME;
    const pass = process.env.BITBUCKET_APP_PASSWORD;
    if (user && pass) {
      return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
    return null;
  }

  /**
   * Create Bitbucket Cloud Pull Request via REST API v2.0
   */
  private async createBitbucketPullRequest(params: {
    repoPath: string;
    title: string;
    body: string;
    head: string;
    base: string;
    token?: string;
  }): Promise<PullRequestResult> {
    const auth = this.getBitbucketAuthHeader(params.token);
    if (!auth) {
      return {
        success: false,
        error:
          'Bitbucket PR blocked: BITBUCKET_TOKEN (or BITBUCKET_USERNAME + BITBUCKET_APP_PASSWORD) is not configured in PAMC. You can push via SSH/Git or create PR via Cursor Bitbucket MCP.'
      };
    }

    const repoInfo = await this.getRemoteRepoInfo(params.repoPath);
    if (!repoInfo) {
      return {
        success: false,
        error: 'Bitbucket delivery failed: Cannot parse workspace/repo from remote "origin".'
      };
    }

    const apiUrl = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(repoInfo.owner)}/${encodeURIComponent(repoInfo.repo)}/pullrequests`;
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: auth
        },
        body: JSON.stringify({
          title: params.title,
          description: params.body,
          source: { branch: { name: params.head } },
          destination: { branch: { name: params.base } },
          close_source_branch: false
        })
      });

      const data = (await res.json().catch(() => ({}))) as any;
      if (res.status === 201) {
        return {
          success: true,
          prUrl: data.links?.html?.href,
          prNumber: data.id
        };
      }

      return {
        success: false,
        error: `Bitbucket API responded with ${res.status}: ${JSON.stringify(data.error || data)}`
      };
    } catch (err: any) {
      return {
        success: false,
        error: `Bitbucket REST API request failed: ${err.message}`
      };
    }
  }

  /**
   * Merge an open Pull Request on Bitbucket or GitHub
   */
  async mergePullRequest(params: {
    repoPath: string;
    prNumber: number;
    provider?: 'github' | 'gitlab' | 'bitbucket';
    mergeStrategy?: 'merge_commit' | 'squash' | 'fast_forward';
    token?: string;
  }): Promise<{ success: boolean; state?: string; error?: string }> {
    const provider = params.provider || (await this.detectProvider(params.repoPath));

    if (provider === 'github') {
      const ghCli = this.getGhCliPath();
      if (!ghCli) return { success: false, error: 'GitHub CLI (gh) not installed.' };
      try {
        await execFileAsync(ghCli, ['pr', 'merge', String(params.prNumber), '--merge'], {
          cwd: params.repoPath,
          timeout: 30_000
        });
        return { success: true, state: 'MERGED' };
      } catch (err: any) {
        return { success: false, error: (err.stderr || err.message).trim() };
      }
    }

    if (provider === 'bitbucket') {
      const auth = this.getBitbucketAuthHeader(params.token);
      if (!auth) {
        return {
          success: false,
          error: 'Bitbucket merge blocked: BITBUCKET_TOKEN (or BITBUCKET_USERNAME + BITBUCKET_APP_PASSWORD) is not configured.'
        };
      }
      const repoInfo = await this.getRemoteRepoInfo(params.repoPath);
      if (!repoInfo) {
        return { success: false, error: 'Cannot parse Bitbucket workspace/repo from remote origin.' };
      }
      const apiUrl = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(repoInfo.owner)}/${encodeURIComponent(repoInfo.repo)}/pullrequests/${params.prNumber}/merge`;
      try {
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({
            type: 'pullrequest',
            merge_strategy: params.mergeStrategy || 'merge_commit'
          })
        });
        const data = (await res.json().catch(() => ({}))) as any;
        if (res.ok) {
          return { success: true, state: data.state || 'MERGED' };
        }
        return { success: false, error: `Bitbucket merge failed (${res.status}): ${JSON.stringify(data.error || data)}` };
      } catch (err: any) {
        return { success: false, error: `Bitbucket merge request failed: ${err.message}` };
      }
    }

    return { success: false, error: `Remote PR/MR merge not implemented for provider "${provider}".` };
  }
}
