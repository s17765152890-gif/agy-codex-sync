import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, PAIRS_FILE } from './paths.mjs';
import { createCodexSession, readCodexMessages } from './codex.mjs';
import { createClaudeSession, readClaudeMessages } from './claude.mjs';
import { createAgyConversation, listAgyProjects, matchAgyProjectByCwd, readAgyMessages } from './antigravity.mjs';

export function readPairsStore() {
  if (!existsSync(PAIRS_FILE)) return { pairs: [] };
  try {
    const parsed = JSON.parse(readFileSync(PAIRS_FILE, 'utf8'));
    if (Array.isArray(parsed?.pairs)) return parsed;
  } catch {
    // Fallback
  }
  return { pairs: [] };
}

export function writePairsStore(store) {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = join(DATA_DIR, `pairs-${randomUUID()}.tmp`);
  let ownsTmp = false;
  try {
    const fd = openSync(tmp, 'wx');
    ownsTmp = true;
    try {
      writeFileSync(fd, JSON.stringify(store, null, 2), 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, PAIRS_FILE);
    ownsTmp = false;
  } finally {
    if (ownsTmp) {
      try { unlinkSync(tmp); } catch {}
    }
  }
}

export function upsertPair({ agyId, codexId = '', claudeId = '', provider = '', agyCount, codexCount, claudeCount, title, cwd }) {
  const store = readPairsStore();
  const now = new Date().toISOString();
  const resolvedProvider = provider || (claudeId ? 'claude' : 'codex');
  const existing = store.pairs.find((p) => {
    if (resolvedProvider === 'claude') return p.agyId === agyId && p.claudeId === claudeId;
    return p.agyId === agyId && p.codexId === codexId;
  });
  if (existing) {
    if (typeof agyCount === 'number') existing.agyCount = agyCount;
    if (typeof codexCount === 'number') existing.codexCount = codexCount;
    if (typeof claudeCount === 'number') existing.claudeCount = claudeCount;
    if (title) existing.title = title;
    if (cwd) existing.cwd = cwd;
    existing.provider = resolvedProvider;
    existing.lastSyncedAt = now;
  } else {
    store.pairs.push({
      id: randomUUID(),
      provider: resolvedProvider,
      agyId,
      codexId: codexId || '',
      claudeId: claudeId || '',
      agyCount: agyCount ?? 0,
      codexCount: codexCount ?? 0,
      claudeCount: claudeCount ?? 0,
      title: title || '',
      cwd: cwd || '',
      createdAt: now,
      lastSyncedAt: now,
    });
  }
  writePairsStore(store);
  return store;
}

export function unlinkPair(pairId) {
  const store = readPairsStore();
  store.pairs = store.pairs.filter((p) => p.id !== pairId);
  writePairsStore(store);
  return store;
}

/**
 * Build a clean, token-bounded handoff context preserving the initial request,
 * intermediate user requests, and the most recent full conversation turns.
 */
export function buildHandoffPrompt({
  sourceLabel,
  targetLabel,
  title,
  cwd,
  sourcePath,
  messages,
  fromIndex = 0,
  maxChars = 28000,
}) {
  const slice = messages.slice(Math.max(0, fromIndex));
  const lines = [
    `[跨工具会话同步 · ${sourceLabel} → ${targetLabel}]`,
    `原对话标题：${title || '(无标题)'}`,
    cwd ? `工作目录：${cwd}` : '',
    sourcePath ? `原始记录路径：${sourcePath}` : '',
    `同步范围：第 ${fromIndex + 1} ~ ${messages.length} 条消息（共 ${slice.length} 条）`,
    '',
    '请先消化以下来自另一端工具的完整上下文进展，然后用简短的一段话确认你已同步进度并准备好继续工作（除非原对话末尾有明确未完成的任务需要立刻继续）：',
    '',
    '---',
  ].filter((x) => x !== null);

  const formatted = slice.map((m, idx) => {
    const tag = m.role === 'user' ? '用户' : sourceLabel;
    return `### [${fromIndex + idx + 1}] ${tag}\n${m.text}`;
  });

  let joined = formatted.join('\n\n');
  if (joined.length > maxChars) {
    // Keep bounded first user turn + condensed middle user prompts + tail within budget
    const rawFirst = formatted[0] || '';
    const firstBudget = Math.max(400, Math.floor(maxChars * 0.25));
    const firstTurn = rawFirst.length > firstBudget
      ? `${rawFirst.slice(0, firstBudget)}\n... [首条消息已截断，完整内容见原始记录路径]`
      : rawFirst;
    const tailBudget = Math.floor(maxChars * 0.72);
    const tailParts = [];
    let used = 0;
    for (let i = formatted.length - 1; i >= 1; i--) {
      const part = formatted[i];
      if (used + part.length > tailBudget && tailParts.length >= 2) break;
      tailParts.unshift(part);
      used += part.length + 2;
    }
    const omittedCount = Math.max(0, formatted.length - 1 - tailParts.length);
    const middleUsers = slice
      .slice(1, 1 + omittedCount)
      .filter((m) => m.role === 'user')
      .map((m, i) => `- 历史提问 ${i + 1}: ${m.text.replace(/\s+/g, ' ').slice(0, 160)}`)
      .slice(0, 12);

    const middleBlock = omittedCount > 0
      ? [
          `> [已压缩中间 ${omittedCount} 条消息；如需查看原文可直接读取原始记录路径]`,
          ...middleUsers,
        ].join('\n')
      : '';

    joined = [firstTurn, middleBlock, ...tailParts].filter(Boolean).join('\n\n');
    if (joined.length > maxChars) {
      joined = `${joined.slice(0, Math.max(0, maxChars - 24))}\n... [已按预算截断]`;
    }
  }

  return `${lines.join('\n')}\n\n${joined}`;
}

export async function importCodexToAgy({
  codexId,
  customTitle = '',
  model = 'flash',
  projectId = '',
  autoMatchProject = true,
  maxChars = 28000,
}) {
  const codexData = await readCodexMessages(codexId);
  if (!codexData.messages.length) {
    throw new Error('该 Codex 会话中没有可提取的对话消息。');
  }

  let resolvedProjectId = '';
  let matchedProject = null;
  const requestedProjectId = String(projectId || '').trim();
  if (requestedProjectId === '__scratch__') {
    resolvedProjectId = '';
  } else if (requestedProjectId) {
    resolvedProjectId = requestedProjectId;
    try {
      const agyProjects = await listAgyProjects();
      matchedProject = agyProjects.find((p) => p.id === requestedProjectId) || null;
    } catch {
      // Best-effort project name lookup
    }
  } else if (autoMatchProject && codexData.cwd) {
    const agyProjects = await listAgyProjects();
    matchedProject = matchAgyProjectByCwd(codexData.cwd, agyProjects);
    if (matchedProject?.id) {
      resolvedProjectId = matchedProject.id;
    }
  }

  const baseTitle = customTitle.trim() || `⇄ [Codex] ${codexData.messages[0].text.split(/\r?\n/)[0].slice(0, 60)}`;
  const prompt = buildHandoffPrompt({
    sourceLabel: 'Codex',
    targetLabel: 'Antigravity',
    title: baseTitle,
    cwd: codexData.cwd,
    sourcePath: codexData.rolloutPath,
    messages: codexData.messages,
    fromIndex: 0,
    maxChars,
  });

  const created = await createAgyConversation({
    title: baseTitle,
    prompt,
    model,
    projectId: resolvedProjectId,
    tags: ['codex-sync'],
  });

  if (created.conversationId) {
    upsertPair({
      agyId: created.conversationId,
      codexId,
      agyCount: 1,
      codexCount: codexData.messages.length,
      title: baseTitle,
      cwd: codexData.cwd,
    });
  }

  return {
    ok: true,
    direction: 'codex-to-agy',
    codexId,
    conversationId: created.conversationId,
    title: created.title,
    projectId: resolvedProjectId,
    projectName: matchedProject?.name || '',
    projectPath: matchedProject?.path || '',
    messageCount: codexData.messages.length,
    promptPreview: prompt.slice(0, 400),
  };
}

export async function importAgyToCodex({
  agyId,
  customTitle = '',
  targetCwd = '',
  targetProjectId = '',
  modelProvider = '',
  registerInSqlite = true,
}) {
  const agyData = await readAgyMessages(agyId);
  if (!agyData.messages.length) {
    throw new Error('该反重力会话中没有可提取的对话消息。');
  }

  const title = customTitle.trim() || `⇄ [反重力] ${agyData.title}`;
  const cwd = targetCwd.trim() || agyData.cwd || process.cwd();

  const created = createCodexSession({
    title,
    cwd,
    messages: agyData.messages,
    modelProvider,
    projectId: targetProjectId,
    registerInSqlite,
  });

  upsertPair({
    agyId,
    codexId: created.threadId,
    agyCount: agyData.messages.length,
    codexCount: agyData.messages.length,
    title: created.title,
    cwd: created.cwd,
  });

  const handoffText = buildHandoffPrompt({
    sourceLabel: 'Antigravity',
    targetLabel: 'Codex',
    title: created.title,
    cwd: created.cwd,
    sourcePath: agyData.transcriptPath,
    messages: agyData.messages,
    fromIndex: 0,
    maxChars: 24000,
  });

  return {
    ok: true,
    direction: 'agy-to-codex',
    agyId,
    threadId: created.threadId,
    title: created.title,
    cwd: created.cwd,
    rolloutPath: created.rolloutPath,
    messageCount: agyData.messages.length,
    sqliteRegistered: created.sqliteRegistered,
    sqliteWarning: created.sqliteWarning,
    handoffText,
  };
}


export async function importClaudeToAgy({
  claudeId,
  customTitle = '',
  model = 'flash',
  projectId = '',
  autoMatchProject = true,
  maxChars = 28000,
}) {
  const claudeData = await readClaudeMessages(claudeId);
  if (!claudeData.messages.length) {
    throw new Error('该 Claude Code 会话中没有可提取的对话消息。');
  }

  let resolvedProjectId = '';
  let matchedProject = null;
  const requestedProjectId = String(projectId || '').trim();
  if (requestedProjectId === '__scratch__') {
    resolvedProjectId = '';
  } else if (requestedProjectId) {
    resolvedProjectId = requestedProjectId;
    try {
      const agyProjects = await listAgyProjects();
      matchedProject = agyProjects.find((p) => p.id === requestedProjectId) || null;
    } catch {
      // Best-effort project name lookup
    }
  } else if (autoMatchProject && claudeData.cwd) {
    const agyProjects = await listAgyProjects();
    matchedProject = matchAgyProjectByCwd(claudeData.cwd, agyProjects);
    if (matchedProject?.id) {
      resolvedProjectId = matchedProject.id;
    }
  }

  const baseTitle = customTitle.trim() || `⇄ [Claude] ${claudeData.title || claudeData.messages[0].text.split(/\r?\n/)[0].slice(0, 60)}`;
  const prompt = buildHandoffPrompt({
    sourceLabel: 'Claude Code',
    targetLabel: 'Antigravity',
    title: baseTitle,
    cwd: claudeData.cwd,
    sourcePath: claudeData.filePath,
    messages: claudeData.messages,
    fromIndex: 0,
    maxChars,
  });

  const created = await createAgyConversation({
    title: baseTitle,
    prompt,
    model,
    projectId: resolvedProjectId,
    tags: ['claude-sync'],
  });

  if (created.conversationId) {
    upsertPair({
      provider: 'claude',
      agyId: created.conversationId,
      claudeId,
      agyCount: 1,
      claudeCount: claudeData.messages.length,
      title: baseTitle,
      cwd: claudeData.cwd,
    });
  }

  return {
    ok: true,
    direction: 'claude-to-agy',
    claudeId,
    conversationId: created.conversationId,
    title: created.title,
    projectId: resolvedProjectId,
    projectName: matchedProject?.name || '',
    projectPath: matchedProject?.path || '',
    messageCount: claudeData.messages.length,
    promptPreview: prompt.slice(0, 400),
  };
}

export async function importAgyToClaude({
  agyId,
  customTitle = '',
  targetCwd = '',
  targetProjectSlug = '',
}) {
  const agyData = await readAgyMessages(agyId);
  if (!agyData.messages.length) {
    throw new Error('该反重力会话中没有可提取的对话消息。');
  }

  const title = customTitle.trim() || `⇄ [反重力] ${agyData.title}`;
  const cwd = targetCwd.trim() || agyData.cwd || process.cwd();

  const created = createClaudeSession({
    title,
    cwd,
    messages: agyData.messages,
    projectSlug: targetProjectSlug,
  });

  upsertPair({
    provider: 'claude',
    agyId,
    claudeId: created.sessionId,
    agyCount: agyData.messages.length,
    claudeCount: agyData.messages.length,
    title: created.title,
    cwd: created.cwd,
  });

  const handoffText = buildHandoffPrompt({
    sourceLabel: 'Antigravity',
    targetLabel: 'Claude Code',
    title: created.title,
    cwd: created.cwd,
    sourcePath: agyData.transcriptPath,
    messages: agyData.messages,
    fromIndex: 0,
    maxChars: 24000,
  });

  return {
    ok: true,
    direction: 'agy-to-claude',
    agyId,
    sessionId: created.sessionId,
    title: created.title,
    cwd: created.cwd,
    projectSlug: created.projectSlug,
    filePath: created.filePath,
    messageCount: agyData.messages.length,
    handoffText,
  };
}
