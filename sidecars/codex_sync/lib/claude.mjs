import {
  appendFileSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { HOME, normalizeWinPath, pathCompareKey } from './paths.mjs';

export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude');
export const CLAUDE_PROJECTS_DIR = join(CLAUDE_DIR, 'projects');
export const CLAUDE_HISTORY_FILE = join(CLAUDE_DIR, 'history.jsonl');

/**
 * Encode a filesystem path into Claude Code's project folder slug.
 * Example: "D:\\Desktop\\AI&IDE&语言" -> "D--Desktop-AI-IDE---"
 */
export function encodeClaudeProjectSlug(rawCwd) {
  const clean = normalizeWinPath(rawCwd || '');
  if (!clean) return 'default';
  return clean.replace(/[^A-Za-z0-9-]/g, '-');
}

function readChunk(filePath, offset, length) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function cleanClaudeText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '')
    .trim();
}

function extractMessageText(content) {
  if (typeof content === 'string') return cleanClaudeText(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      const cleaned = cleanClaudeText(item.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join('\n\n').trim();
}

function readClaudeHistoryMap() {
  const map = new Map();
  if (!existsSync(CLAUDE_HISTORY_FILE)) return map;
  try {
    const raw = readFileSync(CLAUDE_HISTORY_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!obj?.sessionId) continue;
      const existing = map.get(obj.sessionId);
      const display = cleanClaudeText(obj.display || '');
      const project = normalizeWinPath(obj.project || '');
      const ts = Number(obj.timestamp) || 0;
      if (!existing) {
        map.set(obj.sessionId, {
          project,
          display,
          firstTimestamp: ts,
          lastTimestamp: ts,
        });
      } else {
        if (!existing.project && project) existing.project = project;
        if (!existing.display && display) existing.display = display;
        if (ts > existing.lastTimestamp) existing.lastTimestamp = ts;
      }
    }
  } catch {
    // Ignore unreadable history.jsonl
  }
  return map;
}

function inspectClaudeFileMetadata(filePath, fileSize) {
  const headText = readChunk(filePath, 0, Math.min(fileSize, 32768));
  const tailOffset = fileSize > 32768 ? Math.max(0, fileSize - 16384) : 0;
  const tailText = tailOffset > 0 ? readChunk(filePath, tailOffset, fileSize - tailOffset) : '';

  let cwd = '';
  let customTitle = '';
  let firstUserText = '';
  let lastPrompt = '';

  const parseLines = (text) => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
        cwd = normalizeWinPath(obj.cwd);
      }
      if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
        customTitle = obj.customTitle.trim();
      }
      if (obj.type === 'last-prompt' && typeof obj.lastPrompt === 'string' && obj.lastPrompt.trim()) {
        lastPrompt = cleanClaudeText(obj.lastPrompt);
      }
      if (!firstUserText && obj.type === 'user' && !obj.isSidechain && !obj.isMeta) {
        const txt = extractMessageText(obj.message?.content);
        if (txt) firstUserText = txt;
      }
    }
  };

  parseLines(headText);
  if (tailText) parseLines(tailText);

  return { cwd, customTitle, firstUserText, lastPrompt };
}

export function listClaudeSessions({ limit = 150 } = {}) {
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return [];
  const historyMap = readClaudeHistoryMap();
  const entries = [];

  let projectDirs = [];
  try {
    projectDirs = readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }

  for (const dir of projectDirs) {
    const dirPath = join(CLAUDE_PROJECTS_DIR, dir.name);
    let files = [];
    try {
      files = readdirSync(dirPath, { withFileTypes: true }).filter(
        (f) => f.isFile() && f.name.endsWith('.jsonl')
      );
    } catch {
      continue;
    }

    for (const f of files) {
      const filePath = join(dirPath, f.name);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (st.size < 20) continue;
      const id = f.name.slice(0, -6);
      entries.push({ id, projectSlug: dir.name, filePath, size: st.size, mtimeMs: st.mtimeMs });
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results = [];

  for (const entry of entries) {
    if (results.length >= limit) break;
    const hist = historyMap.get(entry.id);
    const meta = inspectClaudeFileMetadata(entry.filePath, entry.size);
    const cwd = meta.cwd || hist?.project || '';
    const rawTitle =
      meta.customTitle ||
      hist?.display ||
      meta.firstUserText ||
      meta.lastPrompt ||
      `Claude 会话 ${entry.id.slice(0, 8)}`;
    const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 120) || `Claude 会话 ${entry.id.slice(0, 8)}`;

    results.push({
      id: entry.id,
      title,
      cwd,
      projectSlug: entry.projectSlug,
      filePath: entry.filePath,
      updatedAt: new Date(entry.mtimeMs).toISOString(),
      updatedAtMs: entry.mtimeMs,
      exists: true,
    });
  }

  return results;
}

export function listClaudeProjects(sessions = null) {
  const list = Array.isArray(sessions) ? sessions : listClaudeSessions({ limit: 300 });
  const byKey = new Map();

  for (const s of list) {
    const cleanPath = normalizeWinPath(s.cwd || '');
    const key = cleanPath ? pathCompareKey(cleanPath) : s.projectSlug;
    if (!key || byKey.has(key)) continue;
    const name = cleanPath ? basename(cleanPath) || cleanPath : s.projectSlug;
    byKey.set(key, {
      id: s.projectSlug,
      name,
      path: cleanPath,
    });
  }

  return [...byKey.values()];
}

export function findClaudeSessionFile(sessionId) {
  if (!sessionId || !existsSync(CLAUDE_PROJECTS_DIR)) return null;
  const targetName = `${sessionId}.jsonl`;
  let projectDirs = [];
  try {
    projectDirs = readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return null;
  }
  for (const dir of projectDirs) {
    const candidate = join(CLAUDE_PROJECTS_DIR, dir.name, targetName);
    if (existsSync(candidate)) {
      return { filePath: candidate, projectSlug: dir.name };
    }
  }
  return null;
}

export async function readClaudeMessages(sessionId) {
  const found = findClaudeSessionFile(sessionId);
  if (!found) {
    throw new Error(`找不到 Claude Code 会话文件: ${sessionId}`);
  }

  const historyMap = readClaudeHistoryMap();
  const hist = historyMap.get(sessionId);
  const messages = [];
  let cwd = hist?.project || '';
  let customTitle = '';

  const rl = createInterface({
    input: createReadStream(found.filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = normalizeWinPath(obj.cwd);
    }
    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
    }
    if (obj.isSidechain || obj.isMeta) continue;

    if (obj.type === 'user' && obj.message?.role === 'user') {
      const text = extractMessageText(obj.message.content);
      if (text) {
        messages.push({ role: 'user', text, timestamp: obj.timestamp || '' });
      }
    } else if (obj.type === 'assistant' && obj.message?.role === 'assistant') {
      const text = extractMessageText(obj.message.content);
      if (text) {
        messages.push({ role: 'assistant', text, timestamp: obj.timestamp || '' });
      }
    }
  }

  const title =
    customTitle ||
    hist?.display ||
    messages.find((m) => m.role === 'user')?.text?.split(/\r?\n/)[0]?.slice(0, 80) ||
    `Claude 会话 ${sessionId.slice(0, 8)}`;

  return {
    id: sessionId,
    title,
    cwd,
    projectSlug: found.projectSlug,
    filePath: found.filePath,
    messages,
  };
}

/**
 * Create a new Claude Code session JSONL file from Antigravity messages
 * and append an entry to ~/.claude/history.jsonl.
 */
export function createClaudeSession({
  title,
  cwd,
  messages,
  projectSlug = '',
}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('没有可导入的消息内容');
  }

  const sessionId = randomUUID();
  const cleanCwd = normalizeWinPath(cwd || process.cwd());
  const safeTitle = (title || '⇄ [反重力] 导入会话').replace(/\r?\n/g, ' ').trim().slice(0, 140);

  // Resolve project directory slug: prefer explicit slug or matching existing project
  let resolvedSlug = String(projectSlug || '').trim();
  if (!resolvedSlug && cleanCwd) {
    const existingProjects = listClaudeProjects();
    const targetKey = pathCompareKey(cleanCwd);
    const matched = existingProjects.find((p) => p.path && pathCompareKey(p.path) === targetKey);
    resolvedSlug = matched?.id || encodeClaudeProjectSlug(cleanCwd);
  }
  if (!resolvedSlug) resolvedSlug = 'default';

  const targetDir = join(CLAUDE_PROJECTS_DIR, resolvedSlug);
  mkdirSync(targetDir, { recursive: true });
  const filePath = join(targetDir, `${sessionId}.jsonl`);

  const nowMs = Date.now();
  const lines = [];
  lines.push(JSON.stringify({ type: 'custom-title', customTitle: safeTitle, sessionId }));

  let parentUuid = null;
  let lastUserPrompt = safeTitle;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const isUser = msg.role === 'user';
    const uuid = randomUUID();
    const ts = msg.timestamp && !Number.isNaN(Date.parse(msg.timestamp))
      ? new Date(msg.timestamp).toISOString()
      : new Date(nowMs + i * 1000).toISOString();

    if (isUser) {
      lastUserPrompt = msg.text.slice(0, 200);
      lines.push(
        JSON.stringify({
          parentUuid,
          isSidechain: false,
          userType: 'external',
          cwd: cleanCwd,
          sessionId,
          version: '2.1.0',
          type: 'user',
          message: {
            role: 'user',
            content: msg.text,
          },
          uuid,
          timestamp: ts,
        })
      );
    } else {
      lines.push(
        JSON.stringify({
          parentUuid,
          isSidechain: false,
          userType: 'external',
          cwd: cleanCwd,
          sessionId,
          version: '2.1.0',
          type: 'assistant',
          message: {
            id: `msg_${uuid.replace(/-/g, '').slice(0, 24)}`,
            type: 'message',
            role: 'assistant',
            model: 'antigravity-imported',
            content: [{ type: 'text', text: msg.text }],
            stop_reason: 'end_turn',
          },
          uuid,
          timestamp: ts,
        })
      );
    }
    parentUuid = uuid;
  }

  lines.push(
    JSON.stringify({
      type: 'last-prompt',
      lastPrompt: lastUserPrompt,
      leafUuid: parentUuid,
      sessionId,
    })
  );

  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');

  // Append UTF-8 index record to ~/.claude/history.jsonl
  try {
    mkdirSync(CLAUDE_DIR, { recursive: true });
    appendFileSync(
      CLAUDE_HISTORY_FILE,
      JSON.stringify({
        display: safeTitle,
        pastedContents: {},
        timestamp: nowMs,
        project: cleanCwd,
        sessionId,
      }) + '\n',
      'utf8'
    );
  } catch {
    // Non-fatal
  }

  return {
    sessionId,
    title: safeTitle,
    cwd: cleanCwd,
    projectSlug: resolvedSlug,
    filePath,
  };
}
