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
   * Resolve CLI binary across macOS, Linux, and Windows
   */
  private resolveCliBinary(name: string): string | null {
    const isWin = process.platform === 'win32';
    const exeName = isWin ? `${name}.exe` : name;
    const candidates = isWin
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', name, exeName),
          path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', name, exeName)
        ]
      : [
          path.join(os.homedir(), '.local', 'bin', exeName),
          `/opt/homebrew/bin/${exeName}`,
          `/usr/local/bin/${exeName}`,
          `/usr/bin/${exeName}`
        ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return cand;
    }
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const full = path.join(dir, exeName);
      if (fs.existsSync(full)) return full;
    }
    return null;
  }

  /**
   * Resolve `gh` CLI path
   */
  public getGhCliPath(): string | null {
    if (this.ghCliPath) return this.ghCliPath;
    this.ghCliPath = this.resolveCliBinary('gh');
    return this.ghCliPath;
  }

  /**
   * Resolve `glab` CLI path
   */
  public getGlabCliPath(): string | null {
    if (this.glabCliPath) return this.glabCliPath;
    this.glabCliPath = this.resolveCliBinary('glab');
    return this.glabCliPath;
  }

  /**
   * Execute git command with working directory
   */
  async runGit(repoPath: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoPath,
      // Huge dirty Mobile_ACFC diffs used to blow default 1MB and destabilize PAMC
      maxBuffer: 512 * 1024,
      timeout: 30_000
    });
    return stdout.trim();
  }

  /**
   * Restore tracked files to HEAD (scoped revert — never resets whole repo).
   */
  async restoreFiles(repoPath: string, files: string[]): Promise<void> {
    const clean = files.map((f) => f.trim()).filter(Boolean);
    if (clean.length === 0) return;
    const chunkSize = 40;
    for (let i = 0; i < clean.length; i += chunkSize) {
      const chunk = clean.slice(i, i + chunkSize);
      // git restore (Git 2.23+) with checkout fallback
      try {
        await this.runGit(repoPath, ['restore', '--source=HEAD', '--workdir', '--staged', '--', ...chunk]);
      } catch {
        await this.runGit(repoPath, ['checkout', 'HEAD', '--', ...chunk]);
      }
    }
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
    // Cap patch size — full working-tree diff on monorepos can be tens of MB
    const args = stagedOnly ? ['diff', '--cached'] : ['diff'];
    try {
      const out = await this.runGit(repoPath, args);
      return out.length > 512_000 ? out.slice(0, 512_000) : out;
    } catch {
      return '';
    }
  }

  async verificationHead(cwd: string): Promise<string | undefined> {
    try {
      return await this.runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    } catch (error: any) {
      if (error.code !== 128 || !/not a git repository|Needed a single revision/i.test(error.stderr || '')) throw error;
      return undefined;
    }
  }

  /** Use a private index for intent-to-add entries, keeping the working index untouched. */
  async verificationSnapshot(cwd: string, base?: string, excludeLogs: string[] = []) {
    const head = await this.verificationHead(cwd);
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pamc-index-'));
    try {
      const tempIndex = path.join(dir, 'index');
      const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tempIndex };
      if (head) {
        const index = await this.runGit(cwd, ['rev-parse', '--git-path', 'index']);
        await fs.promises.copyFile(path.resolve(cwd, index), tempIndex);
      } else {
        // Unversioned workspaces and repositories before their first commit use an empty tree.
        env.GIT_DIR = path.join(dir, 'git');
        env.GIT_WORK_TREE = cwd;
        await execFileAsync('git', ['init', '--quiet', '--bare', env.GIT_DIR], { cwd });
      }
      const options = { cwd, env, maxBuffer: 16 * 1024 * 1024, timeout: 60_000 };
      const revision = head ?? (await execFileAsync('git', ['hash-object', '-w', '-t', 'tree', '--', os.devNull], options)).stdout.trim();
      const baseline = base ?? revision;
      if (!/^[0-9a-f]{40,64}$/.test(baseline)) throw new Error('Invalid verification baseline');
      const paths = ['.', ...excludeLogs.map(f => path.relative(cwd, f))
        .filter(f => f && !f.startsWith('..' + path.sep) && !path.isAbsolute(f))
        .map(f => ':(exclude,literal)' + f.split(path.sep).join('/'))];
      await execFileAsync('git', ['add', '--intent-to-add', '--', '.'], options);
      const args = ['diff', '--no-ext-diff', '--no-textconv', '--ita-invisible-in-index'];
      const { stdout: diff } = await execFileAsync('git', [...args, '--binary', baseline, '--', ...paths], options);
      const { stdout: names } = await execFileAsync('git', [...args, '--name-only', '-z', baseline, '--', ...paths], options);
      return { head: revision, diff, files: names.split('\0').filter(Boolean), hash: createHash('sha256').update(diff).digest('hex') };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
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
  private async buildCommitArgs(repoPath: string, message: string, author: string): Promise<string[]> {
    let name = '';
    let email = '';
    try { name = (await this.runGit(repoPath, ['config', 'user.name'])).trim(); } catch {}
    try { email = (await this.runGit(repoPath, ['config', 'user.email'])).trim(); } catch {}
    const parsed = author.match(/^(.+?)\s*<([^>]+)>$/);
    const finalName = name || (parsed ? parsed[1].trim() : 'PAMC Bot');
    const finalEmail = email || (parsed ? parsed[2].trim() : 'bot@pamc.local');
    return ['-c', `user.name=${finalName}`, '-c', `user.email=${finalEmail}`, 'commit', '-m', message, `--author=${author}`];
  }

  async createScopedCommit(params: {
    repoPath: string;
    filesToStage?: string[];
    message: string;
    author?: string;
  }): Promise<string> {
    const author = params.author || 'PAMC Bot <bot@pamc.local>';
    const files = (params.filesToStage || []).map((f) => f.trim()).filter(Boolean);

    // HARD RULE: never `git add -A` for task-scoped commits or empty allowlists
    if (files.length === 0) {
      throw new Error(
        'createScopedCommit refused: filesToStage is empty. Pass explicit task file paths; git add -A is forbidden for scoped commits.'
      );
    }

    let staged = 0;
    for (const f of files) {
      const abs = path.join(params.repoPath, f);
      if (fs.existsSync(abs)) {
        await this.runGit(params.repoPath, ['add', '--', f]);
        staged += 1;
      }
    }
    if (staged === 0) {
      throw new Error(
        `createScopedCommit refused: none of the ${files.length} filesToStage exist on disk under ${params.repoPath}`
      );
    }

    const commitArgs = await this.buildCommitArgs(params.repoPath, params.message, author);
    await this.runGit(params.repoPath, commitArgs);
    return this.runGit(params.repoPath, ['rev-parse', 'HEAD']);
  }

  /**
   * Explicit full-workspace commit (tests / intentional deliver-all).
   * NOT for task-scoped mission delivery — use createScopedCommit with file list.
   */
  async createCommit(repoPath: string, message: string, author: string = 'PAMC Bot <bot@pamc.local>'): Promise<string> {
    const authorLine = author || 'PAMC Bot <bot@pamc.local>';
    // Stage paths from porcelain listing — never `git add -A`
    const porcelain = await this.runGit(repoPath, ['status', '--porcelain']);
    const paths: string[] = [];
    for (const line of porcelain.split('\n')) {
      if (!line.trim()) continue;
      // Official format: two-char XY + space + path (renames: "old -> new")
      const rest = line.length >= 3 ? line.slice(2).trimStart() : line.trim();
      const target = rest.includes(' -> ') ? rest.split(' -> ').pop()!.trim() : rest.trim();
      const cleaned = target.replace(/^"/, '').replace(/"$/, '');
      if (cleaned) paths.push(cleaned);
    }
    if (paths.length === 0) {
      throw new Error('createCommit refused: working tree has no changes to commit');
    }
    for (const f of paths) {
      await this.runGit(repoPath, ['add', '--', f]);
    }
    const commitArgs = await this.buildCommitArgs(repoPath, message, authorLine);
    await this.runGit(repoPath, commitArgs);
    return this.runGit(repoPath, ['rev-parse', 'HEAD']);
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

    // 2. Scan working, staged diffs, and untracked files for unresolved conflict markers and secrets
    const unstagedDiff = await this.getDiff(repoPath, false);
    const stagedDiff = await this.getDiff(repoPath, true);
    let untrackedText = '';
    try {
      const status = await this.getStatus(repoPath);
      for (const rel of status.untrackedFiles.slice(0, 50)) {
        const abs = path.join(repoPath, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size <= 256_000) {
          untrackedText += '\n' + fs.readFileSync(abs, 'utf8');
        }
      }
    } catch {}
    const diff = `${unstagedDiff}\n${stagedDiff}\n${untrackedText}`;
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
   * Unpushed commits that touch any of the given paths (mission already committed locally).
   */
  async listUnpushedCommitsTouchingFiles(
    repoPath: string,
    branch: string,
    files: string[],
    remote: string = 'origin'
  ): Promise<Array<{ sha: string; message: string }>> {
    if (!files.length) return [];
    const remoteRef = `${remote}/${branch}`;
    let commitRange = 'HEAD';
    try {
      await this.runGit(repoPath, ['rev-parse', '--verify', remoteRef]);
      commitRange = `${remoteRef}..HEAD`;
    } catch {
      /* no remote tracking — inspect HEAD only (caller usually checks message/scope) */
      commitRange = 'HEAD';
    }

    const out = await this.runGit(repoPath, [
      'log',
      commitRange === 'HEAD' ? '-1' : commitRange,
      '--format=%H|%s',
      '--',
      ...files
    ]).catch(() => '');

    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [sha, ...rest] = line.split('|');
        return { sha, message: rest.join('|').trim() };
      });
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

  /**
   * Create an isolated git worktree for parallel sub-task execution without polluting the main working tree.
   */
  async createTaskWorktree(
    repoPath: string,
    taskId: string
  ): Promise<{ worktreePath: string; branchName: string }> {
    const shortId = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 10) || String(Date.now());
    const worktreesRoot = path.join(repoPath, '.worktrees');
    const worktreePath = path.join(worktreesRoot, `pamc-${shortId}`);
    const branchName = `pamc-wt-${shortId}`;

    fs.mkdirSync(worktreesRoot, { recursive: true });

    // Ensure .worktrees/ is ignored locally via .git/info/exclude
    const excludePath = path.join(repoPath, '.git', 'info', 'exclude');
    if (fs.existsSync(excludePath)) {
      const existing = fs.readFileSync(excludePath, 'utf8');
      if (!existing.split('\n').some((l) => l.trim() === '.worktrees/' || l.trim() === '.worktrees')) {
        fs.appendFileSync(excludePath, `${existing.endsWith('\n') ? '' : '\n'}.worktrees/\n`);
      }
    }

    if (fs.existsSync(worktreePath)) {
      await this.cleanupTaskWorktree(repoPath, worktreePath, branchName);
    }

    await this.runGit(repoPath, ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD']);

    // Symlink (or Windows junction) Flutter .dart_tool cache when available so analyze/test runs fast
    const srcDartTool = path.join(repoPath, '.dart_tool');
    const dstDartTool = path.join(worktreePath, '.dart_tool');
    if (fs.existsSync(srcDartTool) && !fs.existsSync(dstDartTool)) {
      try {
        fs.symlinkSync(srcDartTool, dstDartTool, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        // Optional cache symlink
      }
    }

    return { worktreePath, branchName };
  }

  /**
   * Sync only scoped modified/untracked files from an isolated worktree back into the primary repo, then remove the worktree.
   */
  async syncWorktreeAndCleanup(params: {
    repoPath: string;
    worktreePath: string;
    branchName?: string;
    allowedFiles?: string[];
  }): Promise<{ syncedFiles: string[] }> {
    const syncedFiles: string[] = [];
    try {
      const wtStatus = await this.getStatus(params.worktreePath);
      const changed = Array.from(new Set([...wtStatus.modifiedFiles, ...wtStatus.untrackedFiles])).filter(
        (f) => f && !f.startsWith('.dart_tool') && !f.startsWith('.worktrees')
      );

      const allow = (params.allowedFiles || []).map((f) => f.trim().replace(/^\.\//, '')).filter(Boolean);
      const matchesAllow = (filePath: string) => {
        if (allow.length === 0) return true;
        return allow.some((a) => (a.endsWith('/') ? filePath.startsWith(a) : filePath === a));
      };

      for (const rel of changed) {
        if (!matchesAllow(rel)) continue;
        const srcFile = path.join(params.worktreePath, rel);
        const dstFile = path.join(params.repoPath, rel);
        if (fs.existsSync(srcFile) && fs.statSync(srcFile).isFile()) {
          fs.mkdirSync(path.dirname(dstFile), { recursive: true });
          fs.copyFileSync(srcFile, dstFile);
          syncedFiles.push(rel);
        }
      }
    } finally {
      await this.cleanupTaskWorktree(params.repoPath, params.worktreePath, params.branchName);
    }
    return { syncedFiles };
  }

  async cleanupTaskWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    try {
      await this.runGit(repoPath, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
      }
    }
    if (branchName) {
      try {
        await this.runGit(repoPath, ['branch', '-D', branchName]);
      } catch {
        // Branch may already be removed
      }
    }
  }
}
