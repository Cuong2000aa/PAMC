/**
 * PAMC Artifact Store — Zero-Dependency S3/Cloudflare R2 Uploader + Local TTL Cleanup
 * Uses Node.js built-in crypto (AWS SigV4) and global fetch (no aws-sdk required).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface S3ArtifactConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  publicBaseUrl?: string;
}

export interface UploadArtifactResult {
  uploaded: boolean;
  provider: 's3' | 'local';
  key: string;
  url: string;
  localDeleted: boolean;
  bytes: number;
}

export interface LocalCleanupResult {
  deletedFiles: number;
  freedBytes: number;
}

export interface TaskEvidenceSyncResult {
  evidenceDir: string;
  artifacts: UploadArtifactResult[];
}

function slugifySegment(value: string, fallback: string = 'item'): string {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/**
 * Deterministic R2/S3 key prefix separating every project, mission, and task:
 * projects/<projectSlug>-<shortProjectId>/missions/<missionId|standalone>/tasks/<taskId>
 */
export function buildArtifactKeyPrefix(params: {
  projectId: string;
  projectName?: string;
  missionId?: string | null;
  taskId: string;
}): string {
  const projSlug = slugifySegment(params.projectName || params.projectId, 'project');
  const shortProj = slugifySegment(params.projectId, 'id').slice(0, 12);
  const missionSeg = params.missionId ? slugifySegment(params.missionId, 'mission') : 'standalone';
  const taskSeg = slugifySegment(params.taskId, 'task');
  return `projects/${projSlug}-${shortProj}/missions/${missionSeg}/tasks/${taskSeg}`;
}

/**
 * Isolated local evidence directory per project & task so parallel or sequential
 * tasks across different repos never overwrite each other's screenshots/logs.
 */
export function getTaskEvidenceDir(
  evidenceRoot: string,
  params: { projectId: string; taskId: string }
): string {
  return path.join(
    path.resolve(evidenceRoot),
    slugifySegment(params.projectId, 'project'),
    slugifySegment(params.taskId, 'task')
  );
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function getSigningKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function encodeS3Key(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.json': 'application/json; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8'
  };
  return map[ext] || 'application/octet-stream';
}

export function getS3ConfigFromEnv(): S3ArtifactConfig | null {
  const endpoint = (process.env.PAMC_S3_ENDPOINT || '').trim().replace(/\/$/, '');
  const bucket = (process.env.PAMC_S3_BUCKET || '').trim();
  const accessKeyId = (process.env.PAMC_S3_ACCESS_KEY || '').trim();
  const secretAccessKey = (process.env.PAMC_S3_SECRET_KEY || '').trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: (process.env.PAMC_S3_REGION || 'auto').trim(),
    publicBaseUrl: (process.env.PAMC_S3_PUBLIC_URL || '').trim().replace(/\/$/, '') || undefined
  };
}

/**
 * Generate an AWS SigV4 presigned GET URL so private R2/S3 buckets stay secure.
 */
export function createPresignedGetUrl(
  config: S3ArtifactConfig,
  objectKey: string,
  expiresSeconds: number = 7 * 24 * 3600,
  now: Date = new Date()
): string {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const parsed = new URL(config.endpoint);
  const host = parsed.host;
  const canonicalUri = `/${encodeURIComponent(config.bucket)}/${encodeS3Key(objectKey)}`;
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const queryParams: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': 'host'
  };

  const canonicalQuerystring = Object.keys(queryParams)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
    .join('&');

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuerystring,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD'
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');

  return `${config.endpoint}${canonicalUri}?${canonicalQuerystring}&X-Amz-Signature=${signature}`;
}

/**
 * Upload a local file (e.g. QC screenshot or verification log) to Cloudflare R2 / S3
 * and optionally delete the local file immediately to save disk space.
 */
export async function uploadArtifactToS3(
  localFilePath: string,
  options?: {
    config?: S3ArtifactConfig | null;
    keyPrefix?: string;
    deleteLocalAfterUpload?: boolean;
  }
): Promise<UploadArtifactResult> {
  const config = options?.config ?? getS3ConfigFromEnv();
  const absPath = path.resolve(localFilePath);
  const body = fs.readFileSync(absPath);
  const baseName = path.basename(absPath);
  const datePrefix = new Date().toISOString().slice(0, 10);
  const prefix = (options?.keyPrefix || `evidence/${datePrefix}`).replace(/^\/+|\/+$/g, '');
  const objectKey = `${prefix}/${Date.now()}-${baseName}`;

  if (!config) {
    return {
      uploaded: false,
      provider: 'local',
      key: absPath,
      url: absPath,
      localDeleted: false,
      bytes: body.byteLength
    };
  }

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const parsed = new URL(config.endpoint);
  const host = parsed.host;
  const canonicalUri = `/${encodeURIComponent(config.bucket)}/${encodeS3Key(objectKey)}`;
  const payloadHash = sha256Hex(body);
  const contentType = guessContentType(absPath);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n');

  const signingKey = getSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const putUrl = `${config.endpoint}${canonicalUri}`;
  const res = await fetch(putUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization
    },
    body
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`R2/S3 upload failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  let localDeleted = false;
  if (options?.deleteLocalAfterUpload !== false) {
    try {
      fs.unlinkSync(absPath);
      localDeleted = true;
    } catch {
      localDeleted = false;
    }
  }

  const url = config.publicBaseUrl
    ? `${config.publicBaseUrl}/${encodeS3Key(objectKey)}`
    : createPresignedGetUrl(config, objectKey);

  return {
    uploaded: true,
    provider: 's3',
    key: objectKey,
    url,
    localDeleted,
    bytes: body.byteLength
  };
}

/**
 * Prune local evidence files older than ttlDays (default 3 days) so local disk stays lean.
 */
export function pruneLocalEvidence(
  evidenceDir: string,
  ttlDays: number = Number(process.env.PAMC_EVIDENCE_TTL_DAYS || 3),
  nowMs: number = Date.now()
): LocalCleanupResult {
  if (!fs.existsSync(evidenceDir)) {
    return { deletedFiles: 0, freedBytes: 0 };
  }
  const cutoffMs = nowMs - Math.max(0, ttlDays) * 24 * 60 * 60 * 1000;
  let deletedFiles = 0;
  let freedBytes = 0;

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        try {
          if (fs.readdirSync(full).length === 0 && full !== evidenceDir) {
            fs.rmdirSync(full);
          }
        } catch {}
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(full);
            deletedFiles += 1;
            freedBytes += st.size;
          }
        } catch {}
      }
    }
  };

  walk(evidenceDir);
  return { deletedFiles, freedBytes };
}

function collectFilesFromDir(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    out.push(path.join(dir, entry.name));
  }
  return out;
}

/** Legacy flat logs: evidence/<taskId>-LINT-….log (pre-scoped layout) */
function collectLegacyFlatEvidence(evidenceRoot: string, taskId: string): string[] {
  const root = path.resolve(evidenceRoot);
  if (!fs.existsSync(root) || !taskId) return [];
  const prefix = `${taskId}-`;
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(prefix)) continue;
    out.push(path.join(root, entry.name));
  }
  return out;
}

/**
 * Collect files from the task's scoped evidence directory (both PAMC evidenceRoot and
 * workspace evidence/<projectId>/<taskId>), plus legacy flat logs and explicit paths,
 * upload them to R2/S3 if configured (deleting local copies immediately), or keep them
 * isolated locally when R2 is not configured.
 */
export async function collectAndSyncTaskEvidence(params: {
  evidenceRoot: string;
  repoPath?: string;
  projectId: string;
  projectName?: string;
  missionId?: string | null;
  taskId: string;
  /** Extra absolute paths (e.g. quality check evidencePath) */
  extraFiles?: string[];
}): Promise<TaskEvidenceSyncResult> {
  const pamcTaskDir = getTaskEvidenceDir(params.evidenceRoot, params);
  const candidateDirs = [pamcTaskDir];
  if (params.repoPath) {
    const repoTaskDir = getTaskEvidenceDir(path.join(params.repoPath, 'evidence'), params);
    if (repoTaskDir !== pamcTaskDir) {
      candidateDirs.push(repoTaskDir);
    }
  }

  const keyPrefix = buildArtifactKeyPrefix(params);
  const cfg = getS3ConfigFromEnv();
  const artifacts: UploadArtifactResult[] = [];
  const seen = new Set<string>();

  const queue: string[] = [];
  for (const dir of candidateDirs) {
    queue.push(...collectFilesFromDir(dir));
  }
  queue.push(...collectLegacyFlatEvidence(params.evidenceRoot, params.taskId));
  for (const f of params.extraFiles || []) {
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) queue.push(path.resolve(f));
  }

  for (const fullPath of queue) {
    const abs = path.resolve(fullPath);
    if (seen.has(abs)) continue;
    seen.add(abs);
    const res = await uploadArtifactToS3(abs, {
      config: cfg,
      keyPrefix,
      deleteLocalAfterUpload: true
    });
    artifacts.push(res);
  }

  if (cfg) {
    for (const dir of candidateDirs) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {
        /* ignore */
      }
    }
  }

  return { evidenceDir: pamcTaskDir, artifacts };
}

/**
 * One-shot: upload every local evidence file under evidenceRoot to R2.
 * Groups by taskId parsed from `<taskId>-*` filenames when possible.
 */
export async function backfillAllLocalEvidenceToS3(params: {
  evidenceRoot: string;
  projectId?: string;
  projectName?: string;
  deleteLocalAfterUpload?: boolean;
}): Promise<{ uploaded: number; failed: number; artifacts: UploadArtifactResult[]; errors: string[] }> {
  const root = path.resolve(params.evidenceRoot);
  const cfg = getS3ConfigFromEnv();
  const artifacts: UploadArtifactResult[] = [];
  const errors: string[] = [];
  let uploaded = 0;
  let failed = 0;

  const files: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(root);

  const uuidRe =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/i;

  for (const file of files) {
    try {
      const base = path.basename(file);
      const m = base.match(uuidRe);
      const taskId = m?.[1] || 'orphan';
      const projectId = params.projectId || 'legacy';
      const keyPrefix = buildArtifactKeyPrefix({
        projectId,
        projectName: params.projectName || 'backfill',
        missionId: 'legacy-backfill',
        taskId
      });
      const res = await uploadArtifactToS3(file, {
        config: cfg,
        keyPrefix,
        deleteLocalAfterUpload: params.deleteLocalAfterUpload !== false
      });
      artifacts.push(res);
      if (res.uploaded || res.provider === 'local') uploaded += 1;
      else uploaded += 1;
    } catch (err: any) {
      failed += 1;
      errors.push(`${file}: ${err?.message || String(err)}`);
    }
  }

  return { uploaded, failed, artifacts, errors };
}
