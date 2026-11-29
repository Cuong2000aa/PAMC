#!/usr/bin/env node
/**
 * Background supervisor: keep PAMC up + one-click /rerun until mission finishes.
 * Usage: node scripts/mission-supervisor.mjs <missionId>
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MISSION_ID = process.argv[2] || 'cffbc3fe-81f4-4050-a866-66167318c3c9';
const DB = path.join(ROOT, 'data', 'pamc.db');
const PID_FILE = path.join(ROOT, 'data', 'pamc.pid');
const LOG = path.join(ROOT, 'data', 'supervisor.log');
const BASE = process.env.PAMC_URL || 'http://127.0.0.1:3000';
const POLL_MS = Number(process.env.PAMC_SUPERVISOR_POLL_MS || 45_000);
const MAX_RERUNS = Number(process.env.PAMC_SUPERVISOR_MAX_RERUNS || 8);
const NODE = process.env.NODE_BIN || process.execPath || 'node';

let reruns = 0;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  fs.appendFileSync(LOG, line + '\n');
  console.log(line);
}

function sqlAll(q) {
  const db = new DatabaseSync(DB, { readOnly: true });
  try {
    return db.prepare(q).all();
  } finally {
    db.close();
  }
}

function pamcAlive() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function webUp() {
  try {
    const r = await fetch(BASE + '/', { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

function startPamc() {
  log('Starting PAMC…');
  const out = fs.openSync(path.join(ROOT, 'data', 'pamc.log'), 'a');
  const child = spawn(
    NODE,
    ['--max-old-space-size=4096', 'dist/src/index.js'],
    {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', out, out],
      env: {
        ...process.env,
        PAMC_ZOMBIE_NO_PULSE_MS: '60000',
        PAMC_PULSE_SILENT_MS: '90000'
      }
    }
  );
  fs.writeFileSync(PID_FILE, String(child.pid));
  child.unref();
  log(`PAMC spawned pid=${child.pid}`);
}

async function login() {
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.PAMC_ADMIN_PASSWORD || 'admin' })
  });
  const j = await r.json();
  if (!j.token) throw new Error('login failed: ' + JSON.stringify(j));
  return j.token;
}

async function rerun(token) {
  const r = await fetch(BASE + `/api/missions/${MISSION_ID}/rerun`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ autoDeliver: true })
  });
  return r.json();
}

async function pulses(token) {
  try {
    const r = await fetch(BASE + '/api/execution/pulses', {
      headers: { Authorization: `Bearer ${token}` }
    });
    return await r.json();
  } catch {
    return { pulses: [] };
  }
}

function missionSnapshot() {
  const m = sqlAll(`SELECT id, status, title FROM missions WHERE id = '${MISSION_ID}'`)[0];
  const tasks = sqlAll(
    `SELECT id, title, status, assigned_agent_id FROM tasks WHERE mission_id = '${MISSION_ID}' ORDER BY created_at`
  );
  return { m, tasks };
}

function needsRerun(tasks) {
  const active = tasks.filter((t) =>
    ['FAILED', 'RUNNING', 'ASSIGNED', 'DISPATCHING', 'IN_PROGRESS'].includes(t.status)
  );
  const hasReady = tasks.some((t) => t.status === 'READY');
  const allDone = tasks.every((t) => ['DONE', 'DELIVERED', 'APPROVED'].includes(t.status));
  if (allDone) return false;
  if (tasks.some((t) => t.status === 'FAILED')) return true;
  // RUNNING with no progress left to supervisor pulse check
  return hasReady || active.length > 0;
}

async function tick() {
  if (!(await webUp())) {
    if (!pamcAlive()) startPamc();
    await new Promise((r) => setTimeout(r, 2500));
    if (!(await webUp())) {
      log('Web still down after start');
      return 'RETRY';
    }
  }

  const { m, tasks } = missionSnapshot();
  if (!m) {
    log('Mission not found');
    return 'STOP';
  }
  log(`Mission ${m.status} | ` + tasks.map((t) => `${t.status}`).join(' → '));

  if (['COMPLETED', 'DELIVERED'].includes(m.status) || tasks.every((t) => ['DONE', 'DELIVERED', 'APPROVED'].includes(t.status))) {
    log('DONE — mission finished');
    return 'DONE';
  }

  const token = await login();
  const p = await pulses(token);
  const running = tasks.find((t) => t.status === 'RUNNING');
  const pulse = running ? (p.pulses || []).find((x) => x.taskId === running.id) : null;

  if (running && pulse && (pulse.liveness === 'LIVE' || pulse.liveness === 'SILENT')) {
    log(`Code live: ${pulse.liveness} pid=${pulse.pid} preview=${(pulse.lastChunkPreview || '').slice(0, 80)}`);
    return 'WAIT';
  }

  if (running && !pulse) {
    const age = Date.now() - (running.started_at || 0);
    // row may not expose started_at from SELECT — re-query
    const row = sqlAll(`SELECT started_at, updated_at FROM tasks WHERE id='${running.id}'`)[0];
    const anchor = row?.started_at || row?.updated_at || 0;
    const ageMs = Date.now() - Number(anchor || 0);
    if (ageMs < 90_000) {
      log(`RUNNING no pulse yet (age ${Math.round(ageMs / 1000)}s) — wait`);
      return 'WAIT';
    }
    log('Zombie RUNNING (no pulse) — rerun');
  }

  if (tasks.some((t) => t.status === 'FAILED') || (running && !pulse)) {
    if (reruns >= MAX_RERUNS) {
      log(`Max reruns ${MAX_RERUNS} reached — stop`);
      return 'STOP';
    }
    reruns += 1;
    const res = await rerun(token);
    log(`Rerun #${reruns}: ${JSON.stringify(res)}`);
    return 'WAIT';
  }

  if (tasks.some((t) => t.status === 'READY') && !running) {
    if (reruns >= MAX_RERUNS) return 'STOP';
    reruns += 1;
    const res = await rerun(token);
    log(`Kick READY via rerun #${reruns}: ${JSON.stringify(res)}`);
  }

  return 'WAIT';
}

async function main() {
  log(`Supervisor start mission=${MISSION_ID} poll=${POLL_MS}ms`);
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  for (;;) {
    let result = 'WAIT';
    try {
      result = await tick();
    } catch (err) {
      log(`Tick error: ${err.message || err}`);
    }
    if (result === 'DONE' || result === 'STOP') break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  log('Supervisor exit');
}

main();
