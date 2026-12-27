import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
} from 'node:fs';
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

/**
 * Read only the first line of a text file without loading the entire file into memory.
 */
export function readFirstLine(filePath, maxBytes = 262144) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(16384);
    while (total < maxBytes) {
      const toRead = Math.min(buf.length, maxBytes - total);
      const bytesRead = readSync(fd, buf, 0, toRead, total);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(Buffer.from(slice.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(slice));
      total += bytesRead;
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r$/, '');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Stream a JSONL file line-by-line at the byte level so files larger than V8's
 * ~512 MiB string limit (and giant compacted/tool-output lines) never throw
 * ERR_STRING_TOO_LONG or exhaust memory.
 */
export async function forEachJsonlLine(
  filePath,
  onLine,
  { shouldSkipHead = null, maxLineBytes = 64 * 1024 * 1024, highWaterMark = 1024 * 1024 } = {}
) {
  const HEAD_PROBE_BYTES = 512;
  const stream = createReadStream(filePath, { highWaterMark });
  let parts = [];
  let bufferedBytes = 0;
  let skipping = false;
  let headChecked = false;

  const maybeSkipBuffered = () => {
    if (!shouldSkipHead || headChecked || bufferedBytes === 0) return;
    const headLen = Math.min(bufferedBytes, HEAD_PROBE_BYTES);
    let headBuf;
    if (parts.length === 1) {
      headBuf = parts[0].subarray(0, headLen);
    } else {
      const tmp = Buffer.allocUnsafe(headLen);
      let off = 0;
      for (const p of parts) {
        const take = Math.min(p.length, headLen - off);
        p.copy(tmp, off, 0, take);
        off += take;
        if (off >= headLen) break;
      }
      headBuf = tmp;
    }
    headChecked = true;
    if (shouldSkipHead(headBuf.toString('utf8'))) {
      skipping = true;
      parts = [];
      bufferedBytes = 0;
    }
  };

  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        if (!skipping) {
          const tail = chunk.subarray(start);
          if (tail.length > 0) {
            if (bufferedBytes + tail.length > maxLineBytes) {
              skipping = true;
              parts = [];
              bufferedBytes = 0;
            } else {
              parts.push(tail);
              bufferedBytes += tail.length;
              if (bufferedBytes >= HEAD_PROBE_BYTES && !headChecked) {
                maybeSkipBuffered();
              }
            }
          }
        }
        break;
      }

      if (skipping) {
        skipping = false;
        headChecked = false;
        parts = [];
        bufferedBytes = 0;
        start = nl + 1;
        continue;
      }

      const slice = chunk.subarray(start, nl);
      if (parts.length === 0) {
        if (slice.length > 0 && slice.length <= maxLineBytes) {
          const skip =
            shouldSkipHead &&
            shouldSkipHead(slice.subarray(0, Math.min(slice.length, HEAD_PROBE_BYTES)).toString('utf8'));
          if (!skip) {
            const line = slice.toString('utf8').trim();
            if (line) onLine(line);
          }
        }
      } else {
        if (bufferedBytes + slice.length <= maxLineBytes) {
          if (slice.length > 0) {
            parts.push(slice);
            bufferedBytes += slice.length;
          }
          if (!headChecked) maybeSkipBuffered();
          if (!skipping && parts.length > 0) {
            const line = Buffer.concat(parts).toString('utf8').trim();
            if (line) onLine(line);
          }
        }
        parts = [];
        bufferedBytes = 0;
      }
      skipping = false;
      headChecked = false;
      start = nl + 1;
    }
  }

  if (!skipping && parts.length > 0 && bufferedBytes <= maxLineBytes) {
    if (!headChecked) maybeSkipBuffered();
    if (!skipping && parts.length > 0) {
      const line = Buffer.concat(parts).toString('utf8').trim();
      if (line) onLine(line);
    }
  }
}
