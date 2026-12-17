import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, HOME } from './paths.mjs';

import { atomic, checkTarget, commitFiles, digest, exclusive, hashFile, identities, inside, readBackup, restoreBackup, validateId } from './dualboot-files.mjs';
import { mkdtempSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DUALBOOT_CONFIG_FILE = join(DATA_DIR, 'dualboot-config.json');
export const DUALBOOT_STAGING_DIR = join(DATA_DIR, 'dualboot-staging');
export const DUALBOOT_BACKUPS_DIR = join(DATA_DIR, 'dualboot-backups');
export const DUALBOOT_CONFLICTS_DIR = join(DATA_DIR, 'dualboot-conflicts');

// =============================================================================
// 1. Lossless Protobuf Wire Codec (supports 64-bit BigInt varints)
// =============================================================================

export function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) {
      out.push(b | 0x80);
    } else {
      out.push(b);
      break;
    }
  }
  return Uint8Array.from(out);
}

export function decodeVarint(buf, pos) {
  let res = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    res |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [res, pos];
    shift += 7n;
  }
  throw new Error('Truncated protobuf varint');
}

export function parsePb(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const fields = [];
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, nextPos] = decodeVarint(bytes, pos);
    pos = nextPos;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 0) throw new Error('Invalid protobuf field number 0');
    let val;
    if (wt === 0) {
      [val, pos] = decodeVarint(bytes, pos);
    } else if (wt === 1) {
      if (pos + 8 > bytes.length) throw new Error('Truncated 64-bit field');
      val = bytes.subarray(pos, pos + 8);
      pos += 8;
    } else if (wt === 2) {
      let lenBig;
      [lenBig, pos] = decodeVarint(bytes, pos);
      const len = Number(lenBig);
      if (pos + len > bytes.length) throw new Error('Truncated length-delimited field');
      val = bytes.subarray(pos, pos + len);
      pos += len;
    } else if (wt === 5) {
      if (pos + 4 > bytes.length) throw new Error('Truncated 32-bit field');
      val = bytes.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wt}`);
    }
    fields.push([fn, wt, val]);
  }
  return fields;
}

export function encodePb(fields) {
  const chunks = [];
  let total = 0;
  const push = (u8) => {
    chunks.push(u8);
    total += u8.length;
  };
  for (const [fn, wt, val] of fields) {
    push(encodeVarint((BigInt(fn) << 3n) | BigInt(wt)));
    if (wt === 0) {
      push(encodeVarint(val));
    } else if (wt === 1 || wt === 5) {
      push(val instanceof Uint8Array ? val : new Uint8Array(val));
    } else if (wt === 2) {
      const b = val instanceof Uint8Array ? val : new Uint8Array(val);
      push(encodeVarint(b.length));
      push(b);
    } else {
      throw new Error(`Unsupported protobuf wire type ${wt}`);
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });
const UTF8_ENCODER = new TextEncoder();

export function pbGetStr(buf, fieldNum) {
  try {
    for (const [fn, wt, val] of parsePb(buf)) {
      if (fn === fieldNum && wt === 2) return UTF8_DECODER.decode(val);
    }
  } catch {
    // ignore malformed
  }
  return '';
}

export function loadSummariesProtoMap(pbPath) {
  const map = new Map();
  if (!pbPath || !existsSync(pbPath)) return map;
  try {
    const buf = readFileSync(pbPath);
    map.wire=[];
    for (const [fn, wt, val] of parsePb(buf)) {
      if (fn !== 1) { map.wire.push({field:[fn,wt,val]}); continue; }
      if (wt !== 2) throw Error('Unknown proto field');
      let cid = '';
      let raw = null;
      for (const [sfn, swt, sval] of parsePb(val)) {
        if (sfn === 1 && swt === 2) cid = UTF8_DECODER.decode(sval);
        else if (sfn === 2 && swt === 2) raw = sval;
      }
      if (!cid || !raw || map.has(cid)) throw Error('Invalid proto entry');
      map.set(cid, raw);
      map.wire.push({cid,entry:parsePb(val)});
    }
  } catch {
    throw Error('摘要 Protobuf 无法解析，拒绝覆盖');
  }
  return map;
}

export function encodeSummariesProtoMap(map) {
  const outer = [];
  // Keep unrecognized envelope and entry fields in their original order.
  const done=new Set();
  for(const {field,cid,entry} of map.wire || []) {
    if(field) { outer.push(field); continue; }
    if(!map.has(cid)) continue;
    done.add(cid);
    outer.push([1,2,encodePb(entry.map(([n,w,v])=>[n,w,n===2 && w===2 ? map.get(cid) : v]))]);
  }
  const keys = [...map.keys()].filter(k=>!done.has(k)).sort();
  for (const cid of keys) {
    const raw = map.get(cid);
    if (!raw) continue;
    const entry = encodePb([
      [1, 2, UTF8_ENCODER.encode(cid)],
      [2, 2, raw],
    ]);
    outer.push([1, 2, entry]);
  }
  return encodePb(outer);
}

// =============================================================================
// 2. Bidirectional Path & URI Conversion (Win <-> Mac, Surgical Protobuf Fields)
// =============================================================================

const RAW_SUMMARY_URI_PATHS = new Set([
  '9.1',
  '9.2',
  '17.1.1',
  '17.1.2',
  '17.7',
]);

const TRAJ_META_URI_PATHS = new Set([
  '1.1',
  '1.2',
  '7',
]);

function encodeUriPathPreservingSlashes(posixPath) {
  return posixPath
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':'))
    .join('/')
    .replace(/&/g, '%26');
}

/**
 * Convert a structured file:/// URI between Windows and macOS using driveMap ({ c: '/Volumes/Windows', ... }).
 */
export function convertUri(uri, targetPlatform, driveMap) {
  if (!uri || typeof uri !== 'string' || !uri.startsWith('file:///')) return uri;
  const normalizedMap = normalizeDriveMap(driveMap);

  if (targetPlatform === 'darwin') {
    let rest = uri.slice('file:///'.length);
    try { rest = decodeURIComponent(rest); } catch {}
    if (rest.startsWith('\\\\?\\') || rest.startsWith('//?/')) rest = rest.slice(4);
    const m = /^([A-Za-z]):[\\/]?(.*)$/.exec(rest);
    if (!m) return uri;
    const drv = m[1].toLowerCase();
    const mountRoot = normalizedMap[drv];
    if (!mountRoot) return uri;
    const tail = m[2].replace(/\\/g, '/').replace(/^\/+/, '');
    const macPath = tail ? `${mountRoot.replace(/\/+$/, '')}/${tail}` : mountRoot.replace(/\/+$/, '');
    const encoded = encodeUriPathPreservingSlashes(macPath);
    return `file://${encoded.startsWith('/') ? encoded : '/' + encoded}`;
  }

  if (targetPlatform === 'win32') {
    let macPath = uri.slice('file://'.length);
    try { macPath = decodeURIComponent(macPath); } catch {}
    if (!macPath.startsWith('/')) return uri;
    // Match longest mountRoot prefix first
    const entries = Object.entries(normalizedMap)
      .map(([drv, root]) => [drv, root.replace(/\/+$/, '')])
      .sort((a, b) => b[1].length - a[1].length);
    for (const [drv, root] of entries) {
      if (macPath === root || macPath.startsWith(root + '/')) {
        const tail = macPath.slice(root.length).replace(/^\/+/, '');
        const encodedTail = tail
          ? tail.split('/').map((seg) => encodeURIComponent(seg)).join('/')
          : '';
        return encodedTail ? `file:///${drv}%3A/${encodedTail}` : `file:///${drv}%3A`;
      }
    }
    return uri;
  }

  return uri;
}

export function convertAbsPath(rawPath, targetPlatform, driveMap) {
  if (!rawPath || typeof rawPath !== 'string') return rawPath;
  const normalizedMap = normalizeDriveMap(driveMap);

  if (targetPlatform === 'darwin') {
    const cleaned = rawPath.replace(/^\\\\\?\\/, '');
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(cleaned);
    if (!m) return rawPath;
    const root = normalizedMap[m[1].toLowerCase()];
    if (!root) return rawPath;
    const tail = m[2].replace(/\\/g, '/').replace(/^\/+/, '');
    return tail ? `${root.replace(/\/+$/, '')}/${tail}` : root.replace(/\/+$/, '');
  }

  if (targetPlatform === 'win32') {
    const entries = Object.entries(normalizedMap)
      .map(([drv, root]) => [drv, root.replace(/\/+$/, '')])
      .sort((a, b) => b[1].length - a[1].length);
    for (const [drv, root] of entries) {
      if (rawPath === root || rawPath.startsWith(root + '/')) {
        const tail = rawPath.slice(root.length).replace(/^\/+/, '').replace(/\//g, '\\');
        return tail ? `${drv.toUpperCase()}:\\${tail}` : `${drv.toUpperCase()}:\\`;
      }
    }
    return rawPath;
  }

  return rawPath;
}

export function convertWorkspaceUrisJson(raw, targetPlatform, driveMap) {
  if (!raw) return raw;
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return JSON.stringify(arr.map((u) => (typeof u === 'string' ? convertUri(u, targetPlatform, driveMap) : u)));
    }
  } catch {
    // Plain URI string
  }
  return convertUri(raw, targetPlatform, driveMap);
}

export function rewritePermissionGrant(grant, targetPlatform, driveMap) {
  if (typeof grant !== 'string') return grant;
  const m = /^([a-z_]+)\((.+)\)$/.exec(grant);
  if (!m) return grant;
  const [, tool, arg] = m;
  if (['read_file', 'write_file', 'edit_file', 'list_dir', 'grep_search', 'find_by_name'].includes(tool)) {
    return `${tool}(${convertAbsPath(arg, targetPlatform, driveMap)})`;
  }
  return grant;
}

export function rewritePbUriFields(buf, allowedPaths, targetPlatform, driveMap, prefix = '') {
  let fields;
  try {
    fields = parsePb(buf);
  } catch {
    return { buf, changed: 0 };
  }
  const ancestors = new Set();
  for (const p of allowedPaths) {
    const parts = p.split('.');
    for (let i = 1; i < parts.length; i++) ancestors.add(parts.slice(0, i).join('.'));
  }

  let changed = 0;
  const outFields = [];
  for (const [fn, wt, val] of fields) {
    const curPath = prefix ? `${prefix}.${fn}` : String(fn);
    let nextVal = val;
    if (wt === 2 && allowedPaths.has(curPath)) {
      const s = UTF8_DECODER.decode(val);
      const ns = convertUri(s, targetPlatform, driveMap);
      if (ns !== s) {
        nextVal = UTF8_ENCODER.encode(ns);
        changed += 1;
      }
    } else if (wt === 2 && ancestors.has(curPath)) {
      const sub = rewritePbUriFields(val, allowedPaths, targetPlatform, driveMap, curPath);
      if (sub.changed > 0) {
        nextVal = sub.buf;
        changed += sub.changed;
      }
    }
    outFields.push([fn, wt, nextVal]);
  }
  return { buf: changed > 0 ? encodePb(outFields) : buf, changed };
}

// =============================================================================
// 3. Config & Auto-Discovery (Zero hardcoded usernames!)
// =============================================================================

export function normalizeDriveMap(map = {}) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    const drv = String(k || '').trim().replace(/:$/, '').toLowerCase();
    const root = String(v || '').trim().replace(/\/+$/, '');
    if (/^[a-z]$/.test(drv) && root) out[drv] = root;
  }
  return out;
}

export function autoDetectDualbootConfig() {
  const localPlatform = process.platform === 'win32' ? 'win32' : 'darwin';
  const localGeminiDir = join(HOME, '.gemini');
  const peerPlatform = localPlatform === 'darwin' ? 'win32' : 'darwin';
  let peerGeminiDir = '';
  const driveMap = {};

  if (localPlatform === 'darwin' && existsSync('/Volumes')) {
    try {
      const vols = readdirSync('/Volumes');
      // Detect Windows system volume and standard DataD..DataG volumes
      for (const v of vols) {
        const vp = join('/Volumes', v);
        if (v.toLowerCase() === 'windows' && existsSync(join(vp, 'Users'))) {
          driveMap.c = vp;
        }
        const m = /^data([d-z])$/i.exec(v);
        if (m) driveMap[m[1].toLowerCase()] = vp;
      }
      // Scan /Volumes/*/Users/*/.gemini/antigravity for peer Windows profile (skip root symlink & self!)
      let localReal = localGeminiDir;
      try { localReal = realpathSync(localGeminiDir); } catch {}
      const sortedVols = [...vols].sort((a, b) => (b.toLowerCase() === 'windows' ? 1 : 0) - (a.toLowerCase() === 'windows' ? 1 : 0));
      for (const v of sortedVols) {
        const vp = join('/Volumes', v);
        try {
          if (lstatSync(vp).isSymbolicLink() && realpathSync(vp) === '/') continue;
        } catch { continue; }
        const usersDir = join(vp, 'Users');
        if (!existsSync(usersDir)) continue;
        let users = [];
        try { users = readdirSync(usersDir); } catch { continue; }
        for (const u of users) {
          if (['Public', 'Default', 'Default User', 'All Users', 'Shared'].includes(u)) continue;
          const candidate = join(usersDir, u, '.gemini');
          if (!existsSync(join(candidate, 'antigravity', 'conversation_summaries.db'))) continue;
          try {
            if (realpathSync(candidate) === localReal) continue;
          } catch {}
          peerGeminiDir = candidate;
          if (!driveMap.c) driveMap.c = vp;
          break;
        }
        if (peerGeminiDir) break;
      }
    } catch {
      // ignore volume scan errors
    }
  }

  return {
    localPlatform,
    localGeminiDir,
    peerPlatform,
    peerGeminiDir,
    driveMap,
  };
}

export function getDualbootConfig() {
  const detected = autoDetectDualbootConfig();
  if (!existsSync(DUALBOOT_CONFIG_FILE)) return detected;
  try {
    const saved = JSON.parse(readFileSync(DUALBOOT_CONFIG_FILE, 'utf8'));
    return {
      localPlatform: saved.localPlatform || detected.localPlatform,
      localGeminiDir: saved.localGeminiDir || detected.localGeminiDir,
      peerPlatform: saved.peerPlatform || detected.peerPlatform,
      peerGeminiDir: saved.peerGeminiDir || detected.peerGeminiDir,
      driveMap: saved.driveMap ? normalizeDriveMap(saved.driveMap) : detected.driveMap,
    };
  } catch {
    throw Error('双系统配置读取失败，拒绝使用默认目标');
  }
}

export function saveDualbootConfig(partial = {}) {
  const current = getDualbootConfig();
  if(partial.peerGeminiDir && !isAbsolute(String(partial.peerGeminiDir).trim())) throw Error('对端需要绝对路径');
  if(partial.driveMap) {
    const entries=Object.entries(partial.driveMap);
    const normalized=normalizeDriveMap(partial.driveMap);
    const roots=Object.values(normalized);
    if(Array.isArray(partial.driveMap)||entries.length!==roots.length||new Set(roots).size!==roots.length||
       roots.some(r=>!r.startsWith('/')||r.split('/').includes('..'))) throw Error('请核对盘符和挂载目录，不能重复或越界');
  }
  const next = {
    localPlatform: partial.localPlatform || current.localPlatform,
    localGeminiDir: partial.localGeminiDir ? resolve(String(partial.localGeminiDir)) : current.localGeminiDir,
    peerPlatform: partial.peerPlatform || current.peerPlatform,
    peerGeminiDir: partial.peerGeminiDir !== undefined ? String(partial.peerGeminiDir).trim() : current.peerGeminiDir,
    driveMap: partial.driveMap ? normalizeDriveMap(partial.driveMap) : current.driveMap,
  };
  if(next.peerGeminiDir) {
    const roots=identities(next);
    if(roots[0][0]===roots[1][0]) throw Error('本机与对端不能相同');
    for(const [root] of roots) {
      if(!existsSync(inside(root,'antigravity/conversation_summaries.db')) ||
        !existsSync(inside(root,'antigravity/conversations'))) throw Error('所选目录缺少数据库或会话目录');
    }
  }
  mkdirSync(dirname(DUALBOOT_CONFIG_FILE), { recursive: true });
  atomic(DUALBOOT_CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// =============================================================================
// 4. Safe SQLite Snapshot & Step Signature Comparison
// =============================================================================

function stamp(path) {
  return JSON.stringify(['','-wal','-journal'].map(ext=>{
    const st=lstatSync(path+ext,{bigint:true,throwIfNoEntry:false});
    if(!st) return null;
    if(!st.isFile()) throw Error('数据库必须是普通文件');
    return [st.ino,st.size,st.mtimeNs,st.ctimeNs].map(String);
  }));
}

function withTempDbCopy(dbPath, fn, {checkpoint=false}={}) {
  if (!dbPath || !existsSync(dbPath)) throw Error('缺少数据库，请重新扫描');
  const dir=mkdtempSync(join(tmpdir(),'agy-db-'));
  const snapDb=join(dir,'work.db');
  let db;
  try {
    const before=stamp(dbPath);
    copyFileSync(dbPath,snapDb);
    const hadWal=Boolean(statSync(dbPath+'-wal',{throwIfNoEntry:false})?.size);
    if (hadWal) copyFileSync(dbPath+'-wal',snapDb+'-wal');
    if (statSync(dbPath+'-journal',{throwIfNoEntry:false})?.size) throw Error('数据库正在写入，请稍后重试');
    if(before!==stamp(dbPath)) throw Error('读取期间数据库发生变化，请重试');
    // Rebuild SHM only inside our private copy. Never open live files via SQLite.
    db=new DatabaseSync(snapDb);
    if(hadWal && db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw Error('WAL 恢复失败');
    if(checkpoint && db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode!=='delete') throw Error('无法生成独立快照');
    return fn(db,{snapDb,hadWal});
  } finally {
    if(db?.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

export function readDbStepSignatures(dbPath) {
  return withTempDbCopy(dbPath, db=>{
    const rows=db.prepare('SELECT idx,step_type,status,step_format,has_subtrajectory,step_payload FROM steps ORDER BY idx');
    const sigs=[];
    for(const r of rows.iterate()) {
      const payload=r.step_payload===null ? null : digest(r.step_payload);
      sigs.push(JSON.stringify([r.idx,r.step_type,r.status,r.step_format,r.has_subtrajectory,payload]));
    }
    return sigs;
  });
}

export function compareStepSignatures(localSigs, peerSigs) {
  if (localSigs.length === peerSigs.length) {
    for (let i = 0; i < localSigs.length; i++) {
      if (localSigs[i] !== peerSigs[i]) return 'conflict';
    }
    return 'synced';
  }
  if (peerSigs.length > localSigs.length) {
    for (let i = 0; i < localSigs.length; i++) {
      if (localSigs[i] !== peerSigs[i]) return 'conflict';
    }
    return 'peer_ahead';
  }
  for (let i = 0; i < peerSigs.length; i++) {
    if (localSigs[i] !== peerSigs[i]) return 'conflict';
  }
  return 'local_ahead';
}

function readSummariesIndex(agyDir) {
  const dbPath = join(agyDir, 'conversation_summaries.db');
  const map = new Map();
  if (!existsSync(dbPath)) return map;
  withTempDbCopy(dbPath, (db) => {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, not_fully_idle,
             workspace_uris, project_id, parent_conversation_id, nesting_depth, raw_summary
      FROM conversation_summaries
    `).all();
    for (const r of rows) {
      let title = String(r.title || '').trim();
      if (!title && r.raw_summary) {
        title = pbGetStr(r.raw_summary, 1).trim();
      }
      map.set(r.conversation_id, {
        id: r.conversation_id,
        title,
        preview: String(r.preview || ''),
        busy: Boolean(r.not_fully_idle),
        stepCount: Number(r.step_count || 0),
        updatedAt: String(r.last_modified_time || ''),
        updatedAtMs: Date.parse(r.last_modified_time || '') || 0,
        workspaceUris: String(r.workspace_uris || ''),
        projectId: String(r.project_id || 'outside-of-project'),
        parentId: String(r.parent_conversation_id || ''),
        nestingDepth: Number(r.nesting_depth || 0),
      });
    }
  });
  return map;
}

function readProjectsMap(geminiDir) {
  const map = new Map();
  const dir = join(geminiDir, 'config', 'projects');
  if (!existsSync(dir)) return map;
  for (const fn of readdirSync(dir)) {
    if (!fn.endsWith('.json')) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, fn), 'utf8'));
      if (d?.sidecar) continue;
      map.set(fn.slice(0, -5), d);
    } catch {}
  }
  return map;
}

function listDbFilesMap(agyDir) {
  const map = new Map();
  const dir = join(agyDir, 'conversations');
  if (!existsSync(dir)) return map;
  for (const fn of readdirSync(dir)) {
    if (!fn.endsWith('.db')) continue;
    const cid = validateId(fn.slice(0, -3));
    const full = join(dir, fn);
    try {
      const st = statSync(full);
      const walPath = full + '-wal';
      const walSize = existsSync(walPath) ? statSync(walPath).size : 0;
      map.set(cid, { path: full, size: st.size, mtimeMs: st.mtimeMs, walSize });
    } catch (err) { throw err; }
  }
  return map;
}

function extractReadableCwd(workspaceUris) {
  if (!workspaceUris) return '';
  try {
    const arr = JSON.parse(workspaceUris);
    if (Array.isArray(arr) && arr[0]) {
      const u = String(arr[0]);
      if (u.startsWith('file://')) return decodeURIComponent(u.slice(7));
      return u;
    }
  } catch {}
  return String(workspaceUris);
}

// =============================================================================
// 5. Real-Time Semantic Diff Scanner (Zero Writes!)
// =============================================================================

export function scanDualbootDiff(configOverride = null) {
  const cfg = configOverride ? { ...getDualbootConfig(), ...configOverride } : getDualbootConfig();
  const localAgy = join(cfg.localGeminiDir, 'antigravity');
  const peerAgy = cfg.peerGeminiDir ? join(cfg.peerGeminiDir, 'antigravity') : '';
  if (cfg.peerGeminiDir && !isAbsolute(cfg.peerGeminiDir)) throw Error('对端需要绝对路径');
  const peerAvailable = Boolean(peerAgy && existsSync(join(peerAgy, 'conversations')));

  if (!peerAvailable) {
    return {
      ok: true,
      peerAvailable: false,
      config: cfg,
      counts: { peer_only: 0, peer_ahead: 0, local_only: 0, local_ahead: 0, conflict: 0, synced: 0, total: 0 },
      items: [],
      missingProjectsPull: [],
      missingProjectsPush: [],
    };
  }

  const roots=identities(cfg);
  if(roots[0][0]===roots[1][0] || (roots[0][1]===roots[1][1] && roots[0][2]===roots[1][2])) throw Error('两端指向同一目录');
  const binding=[roots,cfg.localPlatform,cfg.peerPlatform,cfg.driveMap];
  for(const [dir] of roots) {
    for(const path of ['antigravity/conversations','antigravity/conversation_summaries.db','antigravity/agyhub_summaries_proto.pb','config/projects']) inside(dir,path);
  }
  const localDbs = listDbFilesMap(localAgy);
  const peerDbs = listDbFilesMap(peerAgy);
  const localMeta = readSummariesIndex(localAgy);
  const peerMeta = readSummariesIndex(peerAgy);
  const localProjects = readProjectsMap(cfg.localGeminiDir);
  const peerProjects = readProjectsMap(cfg.peerGeminiDir);

  const allIds = new Set([...localDbs.keys(), ...peerDbs.keys()]);
  const items = [];
  const counts = { protected: 0, peer_only: 0, peer_ahead: 0, local_only: 0, local_ahead: 0, conflict: 0, synced: 0, total: 0 };

  for (const cid of allIds) {
    const ldb = localDbs.get(cid);
    const pdb = peerDbs.get(cid);
    const lm = localMeta.get(cid);
    const pm = peerMeta.get(cid);

    // Skip internal subagent child conversations from cluttering list unless diverged
    const parentId = lm?.parentId || pm?.parentId || '';
    const projectId = lm?.projectId || pm?.projectId || 'outside-of-project';
    const projectName =
      localProjects.get(projectId)?.name ||
      peerProjects.get(projectId)?.name ||
      (projectId === 'outside-of-project' ? '暂存会话' : projectId.slice(0, 8));

    let status = 'synced';
    let snapshot;
    let localSteps = lm?.stepCount ?? 0;
    let peerSteps = pm?.stepCount ?? 0;

    const lSigs=ldb ? readDbStepSignatures(ldb.path) : null;
    const pSigs=pdb ? readDbStepSignatures(pdb.path) : null;
    localSteps=lSigs?.length || 0;
    peerSteps=pSigs?.length || 0;
    status=!ldb ? 'peer_only' : !pdb ? 'local_only' : compareStepSignatures(lSigs,pSigs);
    snapshot=digest(JSON.stringify([binding,cid,lSigs,pSigs]));
    // A legacy PB or an orphan summary on the other side is not an empty slot.
    if ((!ldb && (lm || existsSync(join(localAgy,'conversations',cid+'.pb')))) ||
        (!pdb && (pm || existsSync(join(peerAgy,'conversations',cid+'.pb'))))) status='protected';

    let reason=status==='protected' ? '目标已有同 ID 摘要或旧版文件' : '';
    if(['local_only','peer_only','local_ahead','peer_ahead'].includes(status)) {
      const fromLocal=status.startsWith('local');
      const other=fromLocal ? cfg.peerGeminiDir : cfg.localGeminiDir;
      const meta=fromLocal ? lm : pm;
      const alt=['antigravity-ide','antigravity-cli'].find(dir=>['.db','.pb'].some(ext=>
        existsSync(join(other,dir,'conversations',cid+ext))));
      if (alt && (!ldb || !pdb)) reason='同 ID 已在对端 '+alt+' 中，跨配置档需单独处理';
      else if(!meta || meta.stepCount!==(fromLocal ? localSteps : peerSteps)) reason='源摘要缺失或步数不符';
      else if(meta.busy) reason='源会话尚未空闲';
      if(reason) status='protected';
    }
    const title = (lm?.title || pm?.title || `会话 ${cid.slice(0, 8)}`).slice(0, 140);
    const updatedAtMs = Math.max(lm?.updatedAtMs || 0, pm?.updatedAtMs || 0, ldb?.mtimeMs || 0, pdb?.mtimeMs || 0);
    const updatedAt = updatedAtMs ? new Date(updatedAtMs).toISOString() : '';
    const cwd = extractReadableCwd(lm?.workspaceUris || pm?.workspaceUris || '');

    counts[status] = (counts[status] || 0) + 1;
    counts.total += 1;

    items.push({
      id: cid,
      snapshot, reason,
      title,
      status,
      localSteps,
      peerSteps,
      projectId,
      projectName,
      cwd,
      parentId,
      updatedAt,
      updatedAtMs,
      hasLocal: Boolean(ldb),
      hasPeer: Boolean(pdb),
    });
  }

  // Sort: actionable changes first (conflict -> peer_ahead/peer_only -> local_ahead/local_only -> synced), then newest first
  const priority = { protected: 0, conflict: 0, peer_ahead: 1, peer_only: 2, local_ahead: 3, local_only: 4, synced: 5 };
  items.sort((a, b) => (priority[a.status] - priority[b.status]) || (b.updatedAtMs - a.updatedAtMs));

  const missingProjectsPull = [...peerProjects.keys()].filter((id) => !localProjects.has(id));
  const missingProjectsPush = [...localProjects.keys()].filter((id) => !peerProjects.has(id));

  return {
    ok: true,
    peerAvailable: true,
    config: cfg,
    counts,
    items,
    legacyPb: [localAgy,peerAgy].map(root=>readdirSync(join(root,'conversations')).filter(f=>f.endsWith('.pb')).length),
    missingProjectsPull,
    missingProjectsPush,
  };
}

// =============================================================================
// 6. Preview Dual-Boot Session (reads latest side's brain/transcript.jsonl)
// =============================================================================

export function previewDualbootSession(cid, side = 'peer', configOverride = null) {
  const cfg = configOverride ? { ...getDualbootConfig(), ...configOverride } : getDualbootConfig();
  const root=side==='local' ? cfg.localGeminiDir : cfg.peerGeminiDir;
  if(!root || !isAbsolute(root)) throw Error('会话目录不可用');
  const rootAgy=inside(root,'antigravity');
  validateId(cid);
  const logsDir = inside(rootAgy, join('brain', cid, '.system_generated', 'logs'));
  const candidates = [];
  const chunksDir = join(logsDir, 'chunks', 'transcript');
  if (existsSync(chunksDir)) {
    for (const fn of readdirSync(chunksDir).sort()) {
      if (fn.endsWith('.jsonl')) candidates.push(join(chunksDir, fn));
    }
  }
  if (!candidates.length) {
    for (const fn of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const p = join(logsDir, fn);
      if (existsSync(p)) { candidates.push(p); break; }
    }
  }

  const messages = [];
  for (const fp of candidates) {
    const raw = readFileSync(fp, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
        const c = String(obj.content || '');
        const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(c);
        const text = (m ? m[1] : c).trim();
        if (text && !text.startsWith('<SYSTEM_MESSAGE>')) {
          messages.push({ role: 'user', text, timestamp: obj.created_at || '' });
        }
      } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
        messages.push({ role: 'assistant', text: obj.content.trim(), timestamp: obj.created_at || '' });
      }
    }
  }

  return {
    ok: true,
    id: cid,
    side,
    totalMessages: messages.length,
    messages: messages.slice(-24),
  };
}

// =============================================================================
// 7. File-Level Helpers for Syncing .db, brain/, annotations/, projects/
// =============================================================================

function prepareConversationDbForTarget(srcDbPath, dstTempPath, targetPlatform, driveMap) {
  return withTempDbCopy(
    srcDbPath,
    (db, { snapDb, hadWal }) => {
      let uriRewrites = 0;
      const metaRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get();
      if (metaRow?.data) {
        const { buf, changed } = rewritePbUriFields(metaRow.data, TRAJ_META_URI_PATHS, targetPlatform, driveMap);
        if (changed > 0) {
          db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id='main'").run(buf);
          uriRewrites = changed;
        }
      }
      const stepCount = db.prepare('SELECT count(*) AS c FROM steps').get().c;
      const ic = db.prepare('PRAGMA integrity_check;').get();
      const ok = Object.values(ic || {})[0] === 'ok';
      if (!ok) throw new Error(`SQLite integrity_check failed for ${srcDbPath}`);
      db.close();
      mkdirSync(dirname(dstTempPath), { recursive: true });
      copyFileSync(snapDb, dstTempPath);
      return { hadWal, uriRewrites, stepCount };
    },
    { readOnly: false, checkpoint: true }
  );
}

function syncProjectFile(projectId, srcGeminiDir, dstGeminiDir, targetPlatform, driveMap) {
  if (!projectId || projectId === 'outside-of-project' || projectId === 'default-cli-project') return false;
  validateId(projectId);
  const srcP = inside(srcGeminiDir, join("config","projects", `${projectId}.json`));
  const dstP = join(dstGeminiDir, 'config', 'projects', `${projectId}.json`);
  if (!existsSync(srcP) || existsSync(dstP)) return false;
  try {
    const d = JSON.parse(readFileSync(srcP, 'utf8'));
    if (d?.sidecar) return false;
    const resources = d?.projectResources?.resources;
    if (Array.isArray(resources)) {
      for (const r of resources) {
        if (typeof r?.folderUri === 'string') r.folderUri = convertUri(r.folderUri, targetPlatform, driveMap);
        if (typeof r?.gitFolder?.folderUri === 'string') {
          r.gitFolder.folderUri = convertUri(r.gitFolder.folderUri, targetPlatform, driveMap);
        }
      }
    }
    const grants = d?.permissionGrants?.permissionGrants;
    if (grants && typeof grants === 'object') {
      for (const mode of ['allow', 'deny']) {
        if (Array.isArray(grants[mode])) {
          grants[mode] = grants[mode].map((g) => rewritePermissionGrant(g, targetPlatform, driveMap));
        }
      }
    }
    mkdirSync(dirname(dstP), { recursive: true });
    writeFileSync(dstP, JSON.stringify(d, null, 2) + '\n', 'utf8');
    return true;
  } catch (e) {
    throw e;
  }
}

/**
 * Merge selected conversation IDs from srcAgy's conversation_summaries.db + agyhub_summaries_proto.pb
 * into a clean target summaries DB + proto file (converting URIs to targetPlatform).
 */
export function mergeSummariesIntoTarget({
  srcAgy,
  dstSummariesSrc,
  dstAgyhubSrc,
  outSummariesDb,
  outAgyhubPb,
  conversationIds,
  targetPlatform,
  driveMap,
}) {
  const idSet = new Set(conversationIds);
  mkdirSync(dirname(outSummariesDb), { recursive: true });
  for (const ext of ['', '-wal', '-shm']) {
    if (existsSync(outSummariesDb + ext)) rmSync(outSummariesDb + ext, { force: true });
  }

  // Copy destination's existing summaries DB as base (checkpointed cleanly)
  if (!existsSync(dstSummariesSrc)) {
    throw new Error(`目标摘要库不存在: ${dstSummariesSrc}`);
  }
  withTempDbCopy(
    dstSummariesSrc,
    (db, { snapDb }) => {
      db.close();
      copyFileSync(snapDb, outSummariesDb);
    },
    { readOnly: false, checkpoint: true }
  );

  // Read source rows & FTS rows for target IDs
  const srcRows = new Map();
  const srcFts = new Map();
  const parents=new Map();
  withTempDbCopy(join(srcAgy, 'conversation_summaries.db'), (sdb) => {
    const getParent=sdb.prepare("SELECT name FROM sqlite_master WHERE name='conversation_parents'").get()
      ? sdb.prepare("SELECT parent_id FROM conversation_parents WHERE conversation_id=?") : null;
    for (const cid of idSet) {
      const parent=getParent?.get(cid)?.parent_id;
      if(parent) parents.set(cid,parent);
      const summaryQuery=sdb.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?');
      summaryQuery.setReadBigInts(true);
      const row=summaryQuery.get(cid);
      if (!row) throw Error('会话缺少来源摘要，未提交');
      srcRows.set(cid,row);
      try {
        const stmt = sdb.prepare(`
          SELECT conversation_id, chunk_index, chunk_first_step, chunk_last_step,
                 last_modified_time, step_count, last_step_created_at, archived,
                 user_step_byte_offsets, agent_step_byte_offsets, title, workspace,
                 project, user_body, agent_body
          FROM conversations_fts WHERE conversation_id = ?
        `);
        stmt.setReadBigInts(true);
        const fts=stmt.all(cid);
        if (fts.length) srcFts.set(cid, fts);
      } catch(e) {
        if(!/no such table: conversations_fts/.test(e.message)) throw e;
      }
    }
  });

  const srcPbMap = loadSummariesProtoMap(join(srcAgy, 'agyhub_summaries_proto.pb'));
  const dstPbMap = loadSummariesProtoMap(dstAgyhubSrc);

  const outDb = new DatabaseSync(outSummariesDb);
  let mergedCount = 0;
  let ftsAdded = 0;
  try {
    const colInfo = outDb.prepare('PRAGMA table_info(conversation_summaries)').all();
    const cols = colInfo.map((c) => c.name);
    const insertSql = `INSERT OR REPLACE INTO conversation_summaries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
    const insertStmt = outDb.prepare(insertSql);

    const ftsCols = [
      'conversation_id', 'chunk_index', 'chunk_first_step', 'chunk_last_step',
      'last_modified_time', 'step_count', 'last_step_created_at', 'archived',
      'user_step_byte_offsets', 'agent_step_byte_offsets', 'title', 'workspace',
      'project', 'user_body', 'agent_body',
    ];
    const hasFts = Boolean(outDb.prepare("SELECT name FROM sqlite_master WHERE name='conversations_fts'").get());
    const delFtsStmt = hasFts ? outDb.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?') : null;
    const insFtsStmt = hasFts
      ? outDb.prepare(`INSERT INTO conversations_fts (${ftsCols.join(',')}) VALUES (${ftsCols.map(() => '?').join(',')})`)
      : null;

    for (const cid of idSet) {
      const row = srcRows.get(cid);
      if (!row) continue;
      const copy = { ...row };
      copy.workspace_uris = convertWorkspaceUrisJson(copy.workspace_uris || '', targetPlatform, driveMap);
      if (copy.app_data_dir === 'antigravity-cli') copy.app_data_dir = 'antigravity';

      let raw = copy.raw_summary || srcPbMap.get(cid) || null;
      if (!raw?.length) throw Error('缺少 Protobuf 摘要，停止合并');
      if (raw) {
        parsePb(raw);
        const res = rewritePbUriFields(raw, RAW_SUMMARY_URI_PATHS, targetPlatform, driveMap);
        raw = res.buf;
        copy.raw_summary = raw;
        dstPbMap.set(cid, raw);
      }
      if (!String(copy.title || '').trim() && raw) {
        const rawT = pbGetStr(raw, 1).trim();
        if (rawT) copy.title = rawT;
      }

      insertStmt.run(...cols.map((c) => (copy[c] === undefined ? '' : copy[c])));
      mergedCount += 1;

      if (hasFts) {
        delFtsStmt.run(cid);
        for (const fr of srcFts.get(cid) || []) {
          const fc = { ...fr };
          if (fc.workspace) fc.workspace = convertUri(fc.workspace, targetPlatform, driveMap);
          insFtsStmt.run(...ftsCols.map((c) => (fc[c] === undefined ? '' : fc[c])));
          ftsAdded += 1;
        }
      }
    }

    if (parents.size && outDb.prepare("SELECT name FROM sqlite_master WHERE name='conversation_parents'").get()) {
      const insert=outDb.prepare('INSERT OR IGNORE INTO conversation_parents (conversation_id,parent_id) VALUES (?,?)');
      for(const [id,parent] of parents) insert.run(id,parent);
    }
    const ic = outDb.prepare('PRAGMA integrity_check;').get();
    if (Object.values(ic || {})[0] !== 'ok') {
      throw new Error('Merged conversation_summaries.db failed integrity_check');
    }
  } finally {
    outDb.close();
  }

  writeFileSync(outAgyhubPb, encodeSummariesProtoMap(dstPbMap));
  return { mergedCount, ftsAdded, totalProtoEntries: dstPbMap.size };
}

// =============================================================================
// 8. Bidirectional Sync Execution (Pull: Peer->Local, Push: Local->Peer)
// =============================================================================

const pendingFile=join(DUALBOOT_STAGING_DIR,'pending-finalize.json');
const summary='antigravity/conversation_summaries.db';
const proto='antigravity/agyhub_summaries_proto.pb';
const dbKey=id=>'antigravity/conversations/'+validateId(id)+'.db';

function assertOffline(cfg) {
  if(realpathSync(cfg.localGeminiDir)!==realpathSync(join(HOME,'.gemini'))) return;
  const win=process.platform==='win32';
  const r=win ? spawnSync('tasklist',[],{encoding:'utf8'}) :
    spawnSync('pgrep',['-f','/Antigravity[.]app/Contents/MacOS/Antigravity|language_server_macos'],{encoding:'utf8'});
  if(win ? r.status!==0 || /Antigravity\.exe|language_server_windows/i.test(r.stdout) : r.status!==1)
    throw Error('请先完全退出反重力与语言服务。本机仍在使用，未写入。');
}

function snapshotFor(cfg,id,local,peer) {
  return digest(JSON.stringify([[identities(cfg),cfg.localPlatform,cfg.peerPlatform,cfg.driveMap],id,local,peer]));
}

// Pull queues IDs only. The offline worker recomputes all decisions after quit.
export function syncDualbootConversations({
  direction,conversationIds,confirmWritePeer=false,configOverride=null,expected={},
}={}) {
  if(!['push','pull'].includes(direction)) throw Error('请选择明确的方向');
  if(direction==='push' && confirmWritePeer!==true) throw Error('写回对端需要显式二次确认');
  if(!Array.isArray(conversationIds)||!conversationIds.length) throw Error('未选择会话，禁止隐式全量同步');
  return exclusive(()=>{
    const scan=scanDualbootDiff(configOverride);
    if(!scan.peerAvailable) throw Error('对端不可用');
    const items=new Map(scan.items.map(i=>[i.id,i]));
    const wanted=[...new Set(conversationIds.map(validateId))];
    const selections=[], skippedConflicts=[];
    for(const id of wanted) {
      const item=items.get(id);
      if(!item || expected[id]!==item.snapshot) throw Error('选择或内容已变化，请刷新后重新确认');
      if(['conflict','protected'].includes(item.status)) { skippedConflicts.push(id); continue; }
      if(!(direction==='push'?['local_only','local_ahead']:['peer_only','peer_ahead']).includes(item.status))
        throw Error('方向不匹配或已同步，请刷新');
      selections.push({id,snapshot:item.snapshot,projectId:item.projectId});
    }
    if(!selections.length) return {ok:true,syncedIds:[],skippedConflicts,message:'所选条目均受保护'};
    const cfg=scan.config;
    if(direction==='push') return {...applySync(cfg,direction,selections),skippedConflicts};
    if(existsSync(pendingFile)) {
      const old=JSON.parse(readFileSync(pendingFile,'utf8'));
      if(old.version!==2 || JSON.stringify(old.config)!==JSON.stringify(cfg) || old.rollback)
        throw Error('已有不同的待处理任务，请先核对或取消');
      for(const prior of old.selections) if(!wanted.includes(prior.id)) selections.push(prior);
    }
    atomic(pendingFile,JSON.stringify({version:2,config:cfg,selections}));
    return {ok:true,syncedIds:[],queuedIds:selections.map(i=>i.id),skippedConflicts,needsLocalFinalize:true};
  });
}

function applySync(cfg,direction,selections) {
  const pull=direction==='pull';
  const src=pull?cfg.peerGeminiDir:cfg.localGeminiDir;
  const dst=pull?cfg.localGeminiDir:cfg.peerGeminiDir;
  const platform=pull?cfg.localPlatform:cfg.peerPlatform;
  const srcAgy=inside(src,'antigravity');
  const plans=new Map(), projectsSynced=[], watch=new Map();
  let totalBrainFiles=0,totalUriRewrites=0,auxSkipped=0;
  const stage=mkdtempSync(join(tmpdir(),'agy-sync-'));
  function track(path) { watch.set(path,stamp(path)); }
  function add(key,path,before=null) {
    checkTarget(inside(dst,key),before);
    plans.set(key,{src:path,before});
  }
  function auxiliary(key) {
    const source=inside(src,key);
    if(!existsSync(source)) return;
    if(existsSync(inside(dst,key))) {
      if(hashFile(source)!==hashFile(inside(dst,key))) auxSkipped++;
      return;
    }
    track(source);
    add(key,source);
    if(key.startsWith('antigravity/brain/')) totalBrainFiles++;
  }
  function brain(dir) {
    const source=inside(src,dir);
    if(!existsSync(source)) return;
    for(const e of readdirSync(source,{withFileTypes:true})) {
      const rel=dir+'/'+e.name;
      if(e.isDirectory()) brain(rel);
      else if(e.isFile()) auxiliary(rel);
    }
  }
  function verify() {
    if(pull) assertOffline(cfg);
    for(const [p,v] of watch) if(stamp(p)!==v) throw Error('同步期间源文件变化，请重新扫描');
  }
  try {
    if(pull) assertOffline(cfg);
    const db=inside(dst,summary),pb=inside(dst,proto);
    const dbBefore=hashFile(db),pbBefore=hashFile(pb);
    checkTarget(db,dbBefore);
    track(inside(src,summary));
    track(inside(src,proto));
    const targetRows=readSummariesIndex(inside(dst,'antigravity'));
    const sourceRows=readSummariesIndex(srcAgy);
    const targetProto=loadSummariesProtoMap(pb);
    for(const {id,snapshot,projectId} of selections) {
      const key=dbKey(id),from=inside(src,key),to=inside(dst,key);
      const before=hashFile(to);
      checkTarget(to,before);
      if(before===null && (['antigravity-cli','antigravity-ide'].some(folder=>['.db','.pb'].some(ext=>
        existsSync(join(dst,folder,'conversations',id+ext)))) || targetRows.has(id)||targetProto.has(id)||existsSync(inside(dst,key.slice(0,-3)+'.pb'))))
        throw Error('目标已有同 ID 的其他格式记录，拒绝覆盖');
      track(from);
      const tmp=inside(stage,key);
      const prep=prepareConversationDbForTarget(from,tmp,platform,cfg.driveMap);
      totalUriRewrites+=prep.uriRewrites;
      const a=readDbStepSignatures(tmp);
      const b=before===null?null:readDbStepSignatures(to);
      if(snapshotFor(cfg,id,pull?b:a,pull?a:b)!==snapshot ||
         (b && compareStepSignatures(b,a)!=='peer_ahead')) throw Error('会话发生变化或分叉，未提交');
      const meta=sourceRows.get(id);
      if(!meta || meta.busy || meta.stepCount!==a.length) throw Error('摘要缺失或步数不匹配，请等待会话保存后再试');
      add(key,tmp,before);
      auxiliary('antigravity/annotations/'+id+'.pbtxt');
      brain('antigravity/brain/'+id);
      const pid=meta.projectId;
      if(pid && !['outside-of-project','default-cli-project'].includes(pid)) {
        const project='config/projects/'+validateId(pid)+'.json';
        if(!existsSync(inside(dst,project)) && !plans.has(project)) {
          track(inside(src,project));
          if(syncProjectFile(pid,src,stage,platform,cfg.driveMap)) {
            add(project,inside(stage,project));
            projectsSynced.push(pid);
          }
        }
      }
    }
    const syncedIds=selections.map(s=>s.id);
    const outSummariesDb=inside(stage,summary),outAgyhubPb=inside(stage,proto);
    const indexResult=mergeSummariesIntoTarget({srcAgy,dstSummariesSrc:db,dstAgyhubSrc:pb,
      outSummariesDb,outAgyhubPb,conversationIds:syncedIds,targetPlatform:platform,driveMap:cfg.driveMap});
    if(indexResult.mergedCount!==syncedIds.length) throw Error('索引数量不符，未写入');
    add(proto,outAgyhubPb,pbBefore);
    add(summary,outSummariesDb,dbBefore);
    const backupDir=commitFiles(dst,direction,plans,verify);
    return {ok:true,syncedIds,backupDir,indexResult,totalBrainFiles,auxSkipped,totalUriRewrites,projectsSynced,errors:[]};
  } finally { rmSync(stage,{recursive:true,force:true}); }
}

export function pendingTask() {
  if(!existsSync(pendingFile)) return null;
  const job=JSON.parse(readFileSync(pendingFile,'utf8'));
  if(job.version!==2) throw Error('旧版任务无法自动提交，请核对后取消并重新选择');
  return job;
}
export function cancelPending() {
  return exclusive(()=>{
    if(existsSync(pendingFile)) atomic(join(DUALBOOT_STAGING_DIR,'cancelled-'+randomUUID()+'.json'),readFileSync(pendingFile));
    rmSync(pendingFile,{force:true});
    return {ok:true};
  });
}
export function finalizePending(cfg=getDualbootConfig(),expectedHash) {
  return exclusive(()=>{
    const job=pendingTask();
    if(!job || JSON.stringify(cfg)!==JSON.stringify(job.config) || (expectedHash && hashFile(pendingFile)!==expectedHash))
      throw Error('任务或配置变化，未执行');
    assertOffline(cfg);
    const result=job.rollback ? restoreBackup(job.rollback,cfg.localGeminiDir) : applySync(cfg,'pull',job.selections);
    rmSync(pendingFile);
    return result;
  });
}

export function spawnLocalFinalizeAndRelaunch() {
  const job=pendingTask();
  if(!job || JSON.stringify(job.config)!==JSON.stringify(getDualbootConfig())) throw Error('没有匹配的待处理任务');
  const node=join(HOME,'.local','bin','node');
  const runtime=process.platform==='darwin' && existsSync(node) ? node : process.execPath;
  const env={...process.env,ANTIGRAVITY_EXECUTABLE_DATA_DIR:DATA_DIR};
  if(runtime!==process.execPath) {
    for(const k of Object.keys(env)) if(k.startsWith('ELECTRON_')||k==='NODE_OPTIONS'||k==='NODE_PATH') delete env[k];
  }
  const probe=spawnSync(runtime,['-e',"require('node:sqlite')"],{env,timeout:5000,stdio:'ignore'});
  if(probe.status!==0) throw Error('收尾进程缺少可用的 Node SQLite 环境');
  const child=spawn(runtime,[join(__dirname,'dualboot-finalize-worker.mjs'),hashFile(pendingFile)],{
    detached:true,stdio:'ignore',env
  });
  child.unref();
  return {ok:true,pid:child.pid,message:'已安排退出后复核并提交，结果请查看双系统面板'};
}

export function listDualbootBackups() {
  if(!existsSync(DUALBOOT_BACKUPS_DIR)) return [];
  const out=[];
  for(const id of readdirSync(DUALBOOT_BACKUPS_DIR)) {
    try {
      const {m}=readBackup(id);
      out.push({id,direction:m.direction,createdAt:m.createdAt,count:m.files.length});
    } catch {}
  }
  return out.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20);
}

export function rollbackDualbootBackup(id,confirmed=false,cfg=getDualbootConfig()) {
  if(confirmed!==true) throw Error('回滚需要明确确认');
  return exclusive(()=>{
    const {m}=readBackup(id);
    if(m.direction==='push') return restoreBackup(id,cfg.peerGeminiDir);
    if(existsSync(pendingFile)) throw Error('请先完成或取消现有任务');
    if(realpathSync(cfg.localGeminiDir)!==m.targetGeminiDir) throw Error('备份目标不符');
    atomic(pendingFile,JSON.stringify({version:2,config:cfg,rollback:id}));
    return {ok:true,needsLocalFinalize:true};
  });
}
