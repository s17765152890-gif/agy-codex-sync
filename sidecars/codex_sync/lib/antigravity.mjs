import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  AGY_BRAIN_DIR,
  AGY_DIR,
  AGY_SUMMARIES_DB,
  normalizeWinPath,
  pathCompareKey,
  withSqliteSnapshot,
} from './paths.mjs';

const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

export function hasConversationService() {
  return Boolean(LS_ADDRESS);
}

export async function callConversationService(method, body = {}) {
  if (!LS_ADDRESS) {
    throw new Error('当前环境未提供 ANTIGRAVITY_LS_ADDRESS，请在 Antigravity 侧边栏中运行此插件。');
  }
  const url = `http://${LS_ADDRESS}/product.v1.ConversationService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': CSRF_TOKEN,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    throw new Error(parsed?.message || parsed?.error || text || `HTTP ${res.status}`);
  }
  return parsed;
}

function parseWorkspaceUris(raw) {
  if (!raw) return '';
  if (Array.isArray(raw)) return normalizeWinPath(raw[0] || '');
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length) return normalizeWinPath(arr[0]);
  } catch {
    // Plain string
  }
  return normalizeWinPath(String(raw));
}

function readSummariesDbMap(limit = 200) {
  const map = new Map();
  const rows = withSqliteSnapshot(AGY_SUMMARIES_DB, (db) => {
    try {
      return db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status
           FROM conversation_summaries
           ORDER BY last_modified_time DESC
           LIMIT ?`
        )
        .all(limit);
    } catch {
      return [];
    }
  });
  if (Array.isArray(rows)) {
    for (const r of rows) {
      map.set(r.conversation_id, {
        id: r.conversation_id,
        title: r.title || '(无标题)',
        preview: r.preview || '',
        stepCount: r.step_count || 0,
        updatedAt: r.last_modified_time || '',
        updatedAtMs: Date.parse(r.last_modified_time || '') || 0,
        cwd: parseWorkspaceUris(r.workspace_uris),
        status: r.status || '',
      });
    }
  }
  return map;
}

export async function listAgySessions({ includeArchived = false, limit = 150 } = {}) {
  const dbMap = readSummariesDbMap(limit * 2);
  const byId = new Map();

  if (LS_ADDRESS) {
    try {
      let pageToken = '';
      const seen = new Set();
      do {
        const req = { pageSize: 100, includeArchived };
        if (pageToken) req.pageToken = pageToken;
        const res = await callConversationService('ListConversations', req);
        for (const c of res.conversations || []) {
          if (!c?.id) continue;
          const dbRow = dbMap.get(c.id);
          const updatedAt = c.state?.lastModifiedTime || c.updatedAt || dbRow?.updatedAt || '';
          const title = c.annotations?.title || c.metadata?.title || c.state?.summary || dbRow?.title || '(无标题)';
          const cwd =
            normalizeWinPath(c.metadata?.workspaceUris?.[0] || '') ||
            dbRow?.cwd ||
            '';
          const rawProjectId = c.metadata?.projectId || c.projectId || '';
          const projectId = rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : '';
          byId.set(c.id, {
            id: c.id,
            title: String(title).slice(0, 120),
            cwd,
            projectId,
            preview: dbRow?.preview || '',
            updatedAt,
            updatedAtMs: Date.parse(updatedAt) || dbRow?.updatedAtMs || 0,
            archived: Boolean(c.annotations?.archived),
            tags: Array.isArray(c.metadata?.tags) ? c.metadata.tags : [],
            hasTranscript: existsSync(getTranscriptPath(c.id)),
          });
        }
        pageToken = res.nextPageToken || '';
        if (!pageToken || seen.has(pageToken)) break;
        seen.add(pageToken);
      } while (byId.size < limit);
    } catch {
      // Fall back to conversation_summaries.db
    }
  }

  // Merge DB fallback rows if API unavailable or returned fewer items
  if (byId.size === 0) {
    for (const [id, row] of dbMap.entries()) {
      byId.set(id, {
        id,
        title: row.title.slice(0, 120),
        cwd: row.cwd,
        projectId: '',
        preview: row.preview,
        updatedAt: row.updatedAt,
        updatedAtMs: row.updatedAtMs,
        archived: false,
        tags: [],
        hasTranscript: existsSync(getTranscriptPath(id)),
      });
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    .slice(0, limit);
}

export function getTranscriptPath(conversationId) {
  const logsDir = join(AGY_BRAIN_DIR, conversationId, '.system_generated', 'logs');
  const full = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(full)) return full;
  return join(logsDir, 'transcript.jsonl');
}

function extractUserRequestText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m && m[1]) return m[1].trim();
  // Skip pure system messages
  if (raw.includes('<SYSTEM_MESSAGE>') && !raw.includes('<USER_REQUEST>')) return '';
  return raw.trim();
}

export function readAgyMessages(conversationId) {
  const transcriptPath = getTranscriptPath(conversationId);
  if (!existsSync(transcriptPath)) {
    throw new Error(`找不到反重力会话记录文件: ${transcriptPath}`);
  }

  const raw = readFileSync(transcriptPath, 'utf8');
  const messages = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const ts = obj.created_at || '';
    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      const text = extractUserRequestText(obj.content);
      if (text) {
        messages.push({ role: 'user', text, timestamp: ts });
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
      const text = obj.content.trim();
      messages.push({ role: 'assistant', text, timestamp: ts });
    }
  }

  const dbRow = readSummariesDbMap(500).get(conversationId);
  return {
    id: conversationId,
    title: dbRow?.title || `反重力会话 ${conversationId.slice(0, 8)}`,
    cwd: dbRow?.cwd || '',
    transcriptPath,
    messages,
  };
}

export async function createAgyConversation({
  title,
  prompt,
  model = 'flash',
  projectId = '',
  tags = ['codex-sync'],
}) {
  const body = {
    title: (title || '⇄ [Codex] 导入会话').slice(0, 140),
    model,
    tags,
    prompt: [{ text: prompt }],
  };
  if (projectId) body.projectId = projectId;
  const res = await callConversationService('CreateConversation', body);
  const conv = res.conversation || res;
  return {
    conversationId: conv.id || '',
    title: conv.metadata?.title || body.title,
    raw: conv,
  };
}

/**
 * Extract distinct Antigravity projects from loaded conversation summaries.
 */
export function extractAgyProjects(sessions = []) {
  const byId = new Map();
  for (const s of sessions) {
    const projectId = s?.projectId || '';
    const cwd = normalizeWinPath(s?.cwd || '');
    if (!projectId || projectId === 'outside-of-project' || !cwd) continue;

    const updatedAtMs = Number(s.updatedAtMs) || 0;
    const existing = byId.get(projectId);
    if (!existing) {
      byId.set(projectId, {
        id: projectId,
        path: cwd,
        name: basename(cwd) || cwd,
        updatedAtMs,
      });
      continue;
    }

    if (updatedAtMs > existing.updatedAtMs) {
      existing.updatedAtMs = updatedAtMs;
    }
    if (cwd.length < existing.path.length) {
      existing.path = cwd;
      existing.name = basename(cwd) || cwd;
    }
  }

  return [...byId.values()].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
}

export async function listAgyProjects({ limit = 500 } = {}) {
  const sessions = await listAgySessions({ includeArchived: true, limit });
  return extractAgyProjects(sessions);
}

/**
 * Match a working directory against known Antigravity projects (exact or ancestor match).
 */
export function matchAgyProjectByCwd(targetCwd, agyProjects = []) {
  const key = pathCompareKey(targetCwd);
  if (!key) return null;

  let bestMatch = null;
  let bestKeyLen = -1;

  for (const p of agyProjects) {
    const pKey = pathCompareKey(p?.path || '');
    if (!pKey) continue;
    if (pKey === key) {
      return { id: p.id, path: p.path, name: p.name };
    }
    if (key.startsWith(pKey + '\\') && pKey.length > bestKeyLen) {
      bestKeyLen = pKey.length;
      bestMatch = { id: p.id, path: p.path, name: p.name };
    }
  }

  return bestMatch;
}

const VALID_FONT_WEIGHTS = new Set([300, 400, 500, 600, 700]);
const UNSAFE_FONT_CHARS_RE = /[;{}\\<>\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Read custom UI font settings from agy-powertools if installed and enabled.
 */
export function readPowertoolsTypography(
  settingsPath = join(AGY_DIR, 'plugin_data', 'agy-powertools', 'settings.json')
) {
  if (!settingsPath || !existsSync(settingsPath)) {
    return { fontFamily: '', fontWeight: 0 };
  }
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (raw?.enabled === false) {
      return { fontFamily: '', fontWeight: 0 };
    }
    const rawFont = typeof raw?.customFont === 'string' ? raw.customFont.trim() : '';
    const fontFamily =
      rawFont.length > 0 && rawFont.length <= 128 && !UNSAFE_FONT_CHARS_RE.test(rawFont)
        ? rawFont
        : '';
    const w = Number(raw?.customFontWeight || 0);
    const fontWeight = VALID_FONT_WEIGHTS.has(w) ? w : 0;
    return { fontFamily, fontWeight };
  } catch {
    return { fontFamily: '', fontWeight: 0 };
  }
}
