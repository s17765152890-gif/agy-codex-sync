import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CODEX_CONFIG_FILE,
  CODEX_INDEX_FILE,
  CODEX_SESSIONS_DIR,
  CODEX_STATE_DB,
  forEachJsonlLine,
  generateUuidV7,
  normalizeWinPath,
  pathCompareKey,
  readFirstLine,
  toExtendedWinPath,
  withSqliteSnapshot,
} from './paths.mjs';

const SYSTEM_PREFIXES = [
  '<environment_context>',
  '<skills_instructions>',
  '<tools>',
  '<codex_apps_client_time_context>',
  '<permissions instructions>',
  '<collaboration_mode>',
  '<user_instructions>',
  '# AGENTS.md instructions',
];

function isSystemNoise(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  return SYSTEM_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function cleanUserText(raw) {
  let text = (raw || '').trim();
  const reqMarker = '## My request:\n';
  const idx = text.indexOf(reqMarker);
  if (idx !== -1 && text.startsWith('# Files mentioned by the user:')) {
    const header = text.slice(0, idx).trim();
    const body = text.slice(idx + reqMarker.length).trim();
    const fileMatches = [...header.matchAll(/^## ([^\n:]+):/gm)].map((m) => m[1]);
    return fileMatches.length ? `[附件: ${fileMatches.join(', ')}]\n${body}` : body;
  }
  return text;
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text);
    } else if (item.type === 'input_image') {
      parts.push('[图片附件]');
    }
  }
  return parts.join('\n').trim();
}

export function readCodexIndexMap() {
  const map = new Map();
  if (!existsSync(CODEX_INDEX_FILE)) return map;
  const raw = readFileSync(CODEX_INDEX_FILE, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.id) {
        map.set(obj.id, {
          title: obj.thread_name || '',
          updatedAt: obj.updated_at || '',
        });
      }
    } catch {
      // Skip malformed index line
    }
  }
  return map;
}

export function detectDefaultCodexProvider() {
  if (existsSync(CODEX_CONFIG_FILE)) {
    try {
      const cfg = readFileSync(CODEX_CONFIG_FILE, 'utf8');
      const m = cfg.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
      if (m && m[1]) return m[1];
    } catch {
      // Fallback below
    }
  }
  const fromDb = withSqliteSnapshot(CODEX_STATE_DB, (db) => {
    try {
      const row = db
        .prepare("SELECT model_provider FROM threads WHERE source = 'vscode' ORDER BY updated_at DESC LIMIT 1")
        .get();
      return row?.model_provider || '';
    } catch {
      return '';
    }
  });
  return fromDb || 'openai';
}

export function listCodexProjects() {
  const rows = withSqliteSnapshot(CODEX_STATE_DB, (db) => {
    try {
      return db
        .prepare(
          `SELECT p.id, p.name, r.path
           FROM projects p
           LEFT JOIN project_roots r ON p.id = r.project_id
           ORDER BY p.position ASC, p.name ASC`
        )
        .all();
    } catch {
      return [];
    }
  });
  if (!rows) return [];
  const seen = new Map();
  for (const r of rows) {
    if (!r?.id) continue;
    if (!seen.has(r.id)) {
      seen.set(r.id, {
        id: r.id,
        name: r.name || 'Unnamed',
        path: normalizeWinPath(r.path || ''),
      });
    }
  }
  return [...seen.values()];
}

function scanRolloutFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      scanRolloutFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

export function listCodexSessions({ includeArchived = false, limit = 150 } = {}) {
  const indexMap = readCodexIndexMap();
  const byId = new Map();

  const dbRows = withSqliteSnapshot(CODEX_STATE_DB, (db) => {
    try {
      const where = includeArchived ? "source = 'vscode'" : "source = 'vscode' AND archived = 0";
      return db
        .prepare(
          `SELECT id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, first_user_message, archived, project_id, name
           FROM threads
           WHERE ${where}
           ORDER BY updated_at DESC
           LIMIT ?`
        )
        .all(limit);
    } catch {
      return [];
    }
  });

  if (Array.isArray(dbRows)) {
    for (const r of dbRows) {
      const idx = indexMap.get(r.id);
      const rawTitle = idx?.title || r.name || r.title || r.first_user_message || '(无标题)';
      const cleanTitle = cleanUserText(rawTitle).split(/\r?\n/)[0].slice(0, 120) || '(无标题)';
      const rolloutPath = normalizeWinPath(r.rollout_path || '');
      byId.set(r.id, {
        id: r.id,
        title: cleanTitle,
        cwd: normalizeWinPath(r.cwd || ''),
        rolloutPath,
        createdAt: r.created_at ? new Date(r.created_at * 1000).toISOString() : '',
        updatedAt: r.updated_at ? new Date(r.updated_at * 1000).toISOString() : idx?.updatedAt || '',
        updatedAtMs: r.updated_at ? r.updated_at * 1000 : Date.parse(idx?.updatedAt || '') || 0,
        modelProvider: r.model_provider || '',
        projectId: r.project_id || '',
        archived: Boolean(r.archived),
        exists: rolloutPath ? existsSync(rolloutPath) : false,
      });
    }
  }

  // Fallback: include any recent rollout files not yet in state_5.sqlite
  if (byId.size < limit && existsSync(CODEX_SESSIONS_DIR)) {
    const files = scanRolloutFiles(CODEX_SESSIONS_DIR)
      .map((f) => ({ path: f, mtimeMs: statSync(f).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 60);

    for (const f of files) {
      try {
        const firstLine = readFirstLine(f.path);
        if (!firstLine) continue;
        const meta = JSON.parse(firstLine);
        if (meta?.type !== 'session_meta') continue;
        const p = meta.payload || {};
        const id = p.id || p.session_id;
        if (!id || byId.has(id)) continue;
        if (typeof p.source === 'object' && p.source?.subagent) continue;
        const idx = indexMap.get(id);
        byId.set(id, {
          id,
          title: (idx?.title || `Codex 会话 ${id.slice(0, 8)}`).slice(0, 120),
          cwd: normalizeWinPath(p.cwd || ''),
          rolloutPath: normalizeWinPath(f.path),
          createdAt: p.timestamp || new Date(f.mtimeMs).toISOString(),
          updatedAt: idx?.updatedAt || new Date(f.mtimeMs).toISOString(),
          updatedAtMs: Date.parse(idx?.updatedAt || '') || f.mtimeMs,
          modelProvider: p.model_provider || '',
          projectId: '',
          archived: false,
          exists: true,
        });
      } catch {
        // Ignore unreadable rollout
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    .slice(0, limit);
}

function findCodexThreadMeta(sessionId) {
  const fromDb = withSqliteSnapshot(CODEX_STATE_DB, (db) => {
    try {
      const row = db
        .prepare('SELECT rollout_path, cwd, model_provider FROM threads WHERE id = ?')
        .get(sessionId);
      if (!row) return null;
      return {
        rolloutPath: row.rollout_path ? normalizeWinPath(row.rollout_path) : '',
        cwd: row.cwd ? normalizeWinPath(row.cwd) : '',
        modelProvider: row.model_provider || '',
      };
    } catch {
      return null;
    }
  });
  if (fromDb?.rolloutPath && existsSync(fromDb.rolloutPath)) return fromDb;

  const files = scanRolloutFiles(CODEX_SESSIONS_DIR);
  const match = files.find((f) => f.includes(sessionId));
  return {
    rolloutPath: match ? normalizeWinPath(match) : '',
    cwd: fromDb?.cwd || '',
    modelProvider: fromDb?.modelProvider || '',
  };
}

export function findCodexRolloutPath(sessionId) {
  return findCodexThreadMeta(sessionId).rolloutPath;
}

const CODEX_SKIP_HEAD_RE =
  /^\s*\{\s*(?:"(?:timestamp|ordinal)"\s*:\s*(?:"[^"]*"|\d+)\s*,\s*)*(?:"type"\s*:\s*"(?:compacted|world_state|token_usage_record|turn_context)"|"type"\s*:\s*"response_item"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:custom_tool_call_output|function_call_output|custom_tool_call|function_call|reasoning)"|"type"\s*:\s*"event_msg"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?!user_message"|agent_message")[^"]+")/;

export function isSkippableCodexLineHead(head) {
  return CODEX_SKIP_HEAD_RE.test(head);
}

export async function parseCodexRolloutFile(rolloutPath, sessionId = '') {
  if (!rolloutPath || !existsSync(rolloutPath)) {
    throw new Error(`找不到 Codex 会话文件: ${sessionId || rolloutPath}`);
  }

  const messages = [];
  let cwd = '';
  let modelProvider = '';

  await forEachJsonlLine(
    rolloutPath,
    (trimmed) => {
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      const ts = obj.timestamp || '';

      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.cwd) cwd = normalizeWinPath(obj.payload.cwd);
        if (obj.payload.model_provider) modelProvider = obj.payload.model_provider;
        return;
      }

      if (obj.type === 'response_item' && obj.payload?.type === 'message') {
        const role = obj.payload.role;
        if (role !== 'user' && role !== 'assistant') return;
        let text = extractContentText(obj.payload.content);
        if (isSystemNoise(text)) return;
        if (role === 'user') text = cleanUserText(text);
        if (!text) return;

        const prev = messages[messages.length - 1];
        if (prev && prev.role === role && prev.text === text) return;
        messages.push({ role, text, timestamp: ts });
      } else if (obj.type === 'event_msg' && obj.payload) {
        const et = obj.payload.type;
        if (et === 'user_message' && typeof obj.payload.message === 'string') {
          const text = cleanUserText(obj.payload.message);
          if (!isSystemNoise(text)) {
            const prev = messages[messages.length - 1];
            if (!prev || prev.role !== 'user' || prev.text !== text) {
              messages.push({ role: 'user', text, timestamp: ts });
            }
          }
        } else if (et === 'agent_message' && typeof obj.payload.message === 'string') {
          const text = obj.payload.message.trim();
          if (text) {
            const prev = messages[messages.length - 1];
            if (!prev || prev.role !== 'assistant' || prev.text !== text) {
              messages.push({ role: 'assistant', text, timestamp: ts });
            }
          }
        }
      }
    },
    { shouldSkipHead: isSkippableCodexLineHead }
  );

  return {
    id: sessionId,
    rolloutPath,
    cwd,
    modelProvider,
    messages,
  };
}

export async function readCodexMessages(sessionId) {
  const meta = findCodexThreadMeta(sessionId);
  if (!meta.rolloutPath || !existsSync(meta.rolloutPath)) {
    throw new Error(`找不到 Codex 会话文件: ${sessionId}`);
  }
  const parsed = await parseCodexRolloutFile(meta.rolloutPath, sessionId);
  return {
    ...parsed,
    cwd: meta.cwd || parsed.cwd,
    modelProvider: meta.modelProvider || parsed.modelProvider,
  };
}

function formatRolloutTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/**
 * Create a native Codex Rollout JSONL session and safely register it in session_index.jsonl
 * and (optionally) state_5.sqlite so it shows up directly in the Codex Desktop sidebar.
 */
export function createCodexSession({
  title,
  cwd,
  messages,
  modelProvider,
  projectId,
  registerInSqlite = true,
}) {
  const now = new Date();
  const isoNow = now.toISOString();
  const epochSec = Math.floor(now.getTime() / 1000);
  const epochMs = now.getTime();
  const threadId = generateUuidV7();
  const provider = modelProvider || detectDefaultCodexProvider();
  const cleanCwd = normalizeWinPath(cwd || process.cwd());
  const extCwd = toExtendedWinPath(cleanCwd);
  const safeTitle = (title || '⇄ [反重力] 导入会话').replace(/\r?\n/g, ' ').trim().slice(0, 140);

  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const targetDir = join(CODEX_SESSIONS_DIR, year, month, day);
  mkdirSync(targetDir, { recursive: true });

  const fileName = `rollout-${formatRolloutTimestamp(now)}-${threadId}.jsonl`;
  const rolloutPath = join(targetDir, fileName);
  const extRolloutPath = toExtendedWinPath(rolloutPath);

  const lines = [];
  let ordinal = 0;
  lines.push(
    JSON.stringify({
      timestamp: isoNow,
      ordinal: ordinal++,
      type: 'session_meta',
      payload: {
        id: threadId,
        session_id: threadId,
        timestamp: isoNow,
        cwd: extCwd || cleanCwd,
        runtime_workspace_roots: extCwd ? [extCwd] : [],
        originator: 'codex_vscode',
        cli_version: '0.1.0',
        source: 'vscode',
        model_provider: provider,
        history_mode: 'paginated',
      },
    })
  );

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const ts = msg.timestamp || isoNow;
    const isUser = msg.role === 'user';
    lines.push(
      JSON.stringify({
        timestamp: ts,
        ordinal: ordinal++,
        type: 'response_item',
        payload: {
          type: 'message',
          id: `msg_sync_${threadId.slice(0, 8)}_${i}`,
          role: isUser ? 'user' : 'assistant',
          content: [
            {
              type: isUser ? 'input_text' : 'output_text',
              text: msg.text,
            },
          ],
        },
      })
    );
    lines.push(
      JSON.stringify({
        timestamp: ts,
        ordinal: ordinal++,
        type: 'event_msg',
        payload: {
          type: isUser ? 'user_message' : 'agent_message',
          message: msg.text,
        },
      })
    );
  }

  writeFileSync(rolloutPath, lines.join('\n') + '\n', 'utf8');

  // Append UTF-8 record to session_index.jsonl
  try {
    mkdirSync(CODEX_SESSIONS_DIR, { recursive: true });
    const indexEntry = JSON.stringify({
      id: threadId,
      thread_name: safeTitle,
      updated_at: isoNow,
    });
    appendFileSync(CODEX_INDEX_FILE, indexEntry + '\n', 'utf8');
  } catch {
    // Non-fatal
  }

  let sqliteRegistered = false;
  let sqliteWarning = '';

  if (registerInSqlite && existsSync(CODEX_STATE_DB)) {
    let db = null;
    try {
      db = new DatabaseSync(CODEX_STATE_DB);
      db.exec('PRAGMA busy_timeout = 3000');

      // Auto-resolve project_id if not explicitly specified
      let resolvedProjectId = projectId || null;
      if (!resolvedProjectId && cleanCwd) {
        const targetKey = pathCompareKey(cleanCwd);
        const roots = db.prepare('SELECT project_id, path FROM project_roots').all();
        for (const r of roots) {
          if (pathCompareKey(r.path) === targetKey) {
            resolvedProjectId = r.project_id;
            break;
          }
        }
      }

      const firstUser = messages.find((m) => m.role === 'user')?.text?.slice(0, 400) || safeTitle;
      const preview = firstUser.slice(0, 160);

      const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
      const record = {
        id: threadId,
        rollout_path: extRolloutPath || rolloutPath,
        created_at: epochSec,
        updated_at: epochSec,
        source: 'vscode',
        model_provider: provider,
        cwd: extCwd || cleanCwd,
        title: safeTitle,
        sandbox_policy: JSON.stringify({ type: 'workspace-write' }),
        approval_mode: 'on-request',
        tokens_used: 0,
        has_user_event: 1,
        archived: 0,
        cli_version: '0.1.0',
        first_user_message: firstUser,
        memory_mode: 'enabled',
        created_at_ms: epochMs,
        updated_at_ms: epochMs,
        preview,
        recency_at: epochSec,
        recency_at_ms: epochMs,
        history_mode: 'paginated',
        name: safeTitle,
        is_pinned: 0,
        project_id: resolvedProjectId,
        originator: 'codex_vscode',
      };

      const validKeys = Object.keys(record).filter((k) => cols.has(k));
      const placeholders = validKeys.map(() => '?').join(', ');
      const values = validKeys.map((k) => record[k]);

      db.prepare(`INSERT OR REPLACE INTO threads (${validKeys.join(', ')}) VALUES (${placeholders})`).run(...values);
      sqliteRegistered = true;
    } catch (err) {
      sqliteWarning = `Rollout 文件已写入，但写入 Codex 数据库时遇到占用或锁（${err.message}）。关闭 Codex 后可重试，或直接用会话 ID 恢复。`;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  return {
    threadId,
    title: safeTitle,
    cwd: cleanCwd,
    rolloutPath,
    modelProvider: provider,
    sqliteRegistered,
    sqliteWarning,
  };
}
