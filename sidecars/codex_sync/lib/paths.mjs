import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const HOME = homedir();
export const AGY_DIR = join(HOME, '.gemini', 'antigravity');
export const AGY_BRAIN_DIR = join(AGY_DIR, 'brain');
export const AGY_SUMMARIES_DB = join(AGY_DIR, 'conversation_summaries.db');

export const CODEX_DIR = process.env.CODEX_HOME || join(HOME, '.codex');
export const CODEX_SESSIONS_DIR = join(CODEX_DIR, 'sessions');
export const CODEX_INDEX_FILE = join(CODEX_DIR, 'session_index.jsonl');
export const CODEX_STATE_DB = join(CODEX_DIR, 'state_5.sqlite');
export const CODEX_CONFIG_FILE = join(CODEX_DIR, 'config.toml');

export const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(AGY_DIR, 'sidecar_data', 'agy-codex-sync', 'codex_sync', 'data');
export const PAIRS_FILE = join(DATA_DIR, 'pairs.json');

mkdirSync(DATA_DIR, { recursive: true });

/**
 * Normalize Windows paths (strip \\?\ prefix, unify slashes, lowercase drive letter).
 */
export function normalizeWinPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (p.startsWith('file:///')) {
    try {
      p = decodeURIComponent(p.slice(8));
    } catch {
      p = p.slice(8);
    }
    if (process.platform !== 'win32' && !/^[A-Za-z]:/.test(p) && !p.startsWith('/')) {
      p = '/' + p;
    }
  }
  if (p.startsWith('\\\\?\\')) p = p.slice(4);
  if (p.startsWith('//?/')) p = p.slice(4);
  p = normalize(p).replace(/[\\/]+$/, '');
  if (/^[A-Za-z]:/.test(p)) {
    p = (p[0].toUpperCase() + p.slice(1)).replace(/\//g, '\\');
  }
  return p;
}

export function pathCompareKey(rawPath) {
  return normalizeWinPath(rawPath).toLowerCase();
}

export function toExtendedWinPath(rawPath) {
  const norm = normalizeWinPath(rawPath);
  if (!norm) return '';
  if (process.platform === 'win32' && /^[A-Za-z]:\\/.test(norm)) {
    return '\\\\?\\' + norm;
  }
  return norm;
}

/**
 * Safely query a SQLite database (with active WAL/SHM) by copying a point-in-time snapshot
 * to a temp folder first, avoiding any lock contention with running Codex / Antigravity processes.
 */
export function withSqliteSnapshot(dbPath, fn) {
  if (!existsSync(dbPath)) return null;
  const snapDir = join(tmpdir(), `agy-codex-snap-${randomUUID()}`);
  mkdirSync(snapDir, { recursive: true });
  const snapDb = join(snapDir, 'snap.db');
  let db = null;
  try {
    copyFileSync(dbPath, snapDb);
    for (const ext of ['-wal', '-shm']) {
      if (existsSync(dbPath + ext)) {
        try {
          copyFileSync(dbPath + ext, snapDb + ext);
        } catch {
          // Best-effort WAL/SHM copy
        }
      }
    }
    db = new DatabaseSync(snapDb, { readOnly: true });
    return fn(db);
  } finally {
    try { db?.close(); } catch {}
    try { rmSync(snapDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Generate a time-ordered UUIDv7 (matching Codex thread IDs like 01a2...).
 */
export function generateUuidV7() {
  const now = BigInt(Date.now());
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[0] = Number((now >> 40n) & 0xffn);
  bytes[1] = Number((now >> 32n) & 0xffn);
  bytes[2] = Number((now >> 24n) & 0xffn);
  bytes[3] = Number((now >> 16n) & 0xffn);
  bytes[4] = Number((now >> 8n) & 0xffn);
  bytes[5] = Number(now & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
