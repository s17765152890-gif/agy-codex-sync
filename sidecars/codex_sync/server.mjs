import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SidecarApp } from 'sidecar_sdk';
import {
  detectDefaultCodexProvider,
  listCodexProjects,
  listCodexSessions,
  readCodexMessages,
} from './lib/codex.mjs';
import {
  listClaudeProjects,
  listClaudeSessions,
  readClaudeMessages,
} from './lib/claude.mjs';
import {
  extractAgyProjects,
  hasConversationService,
  listAgySessions,
  readAgyMessages,
  readPowertoolsTypography,
} from './lib/antigravity.mjs';
import {
  buildHandoffPrompt,
  importAgyToClaude,
  importAgyToCodex,
  importClaudeToAgy,
  importCodexToAgy,
  readPairsStore,
  unlinkPair,
} from './lib/sync-engine.mjs';
import { startCdpSidebarInjector } from './lib/cdp-sidebar.mjs';
import {
  DUALBOOT_STAGING_DIR, cancelPending,
  listDualbootBackups,
  previewDualbootSession,
  rollbackDualbootBackup,
  saveDualbootConfig,
  scanDualbootDiff,
  spawnLocalFinalizeAndRelaunch,
  syncDualbootConversations,
} from './lib/dualboot.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));

for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (err) => {
    if (err?.code === 'EPIPE') return;
  });
}

const app = new SidecarApp();

app.page('/', () => {
  const html = readFileSync(join(__dirname, 'index.html'), 'utf8');
  const typo = readPowertoolsTypography();
  const safeFont = typo.fontFamily.replace(/["\\]/g, '');
  const weightRule = typo.fontWeight ? `body { font-weight: ${typo.fontWeight}; }` : '';
  const fontCss = safeFont ? `:root { --ui-font: "${safeFont}", var(--ui-font-default); } ${weightRule}` : '';
  return html.replace('/*__POWERTOOLS_FONT_CSS__*/', fontCss);
});

app.api('/api/overview', async (data = {}) => {
  const includeArchived = Boolean(data.includeArchived);
  const [allAgySessions, codexSessions, codexProjects, claudeSessions] = await Promise.all([
    listAgySessions({ includeArchived: true, limit: 500 }),
    Promise.resolve(listCodexSessions({ includeArchived, limit: 150 })),
    Promise.resolve(listCodexProjects()),
    Promise.resolve(listClaudeSessions({ limit: 150 })),
  ]);
  const claudeProjects = listClaudeProjects(claudeSessions);
  const agyProjects = extractAgyProjects(allAgySessions);
  const agySessions = (includeArchived ? allAgySessions : allAgySessions.filter((s) => !s.archived)).slice(0, 150);
  const { pairs } = readPairsStore();

  const agyLinked = new Set(pairs.map((p) => p.agyId));
  const codexLinked = new Set(pairs.filter((p) => p.codexId).map((p) => p.codexId));
  const claudeLinked = new Set(pairs.filter((p) => p.claudeId).map((p) => p.claudeId));

  return {
    ok: true,
    hasConversationService: hasConversationService(),
    defaultCodexProvider: detectDefaultCodexProvider(),
    typography: readPowertoolsTypography(),
    agyProjects,
    codexProjects,
    claudeProjects,
    pairs,
    agySessions: agySessions.map((s) => ({ ...s, linked: agyLinked.has(s.id) })),
    codexSessions: codexSessions.map((s) => ({ ...s, linked: codexLinked.has(s.id) })),
    claudeSessions: claudeSessions.map((s) => ({ ...s, linked: claudeLinked.has(s.id) })),
  };
});

app.api('/api/preview', async (data = {}) => {
  const source = String(data.source || '').trim();
  const id = String(data.id || '').trim();
  if (!id) throw new Error('缺少会话 ID');

  if (source === 'codex') {
    const res = await readCodexMessages(id);
    const previewMsgs = res.messages.slice(-24);
    const handoffText = buildHandoffPrompt({
      sourceLabel: 'Codex',
      targetLabel: 'Antigravity',
      title: data.title || `Codex 会话 ${id.slice(0, 8)}`,
      cwd: res.cwd,
      sourcePath: res.rolloutPath,
      messages: res.messages,
      fromIndex: 0,
      maxChars: 24000,
    });
    return {
      ok: true,
      source: 'codex',
      id,
      cwd: res.cwd,
      filePath: res.rolloutPath,
      totalMessages: res.messages.length,
      messages: previewMsgs,
      handoffText,
    };
  }

  if (source === 'claude') {
    const res = await readClaudeMessages(id);
    const previewMsgs = res.messages.slice(-24);
    const handoffText = buildHandoffPrompt({
      sourceLabel: 'Claude Code',
      targetLabel: 'Antigravity',
      title: data.title || res.title || `Claude 会话 ${id.slice(0, 8)}`,
      cwd: res.cwd,
      sourcePath: res.filePath,
      messages: res.messages,
      fromIndex: 0,
      maxChars: 24000,
    });
    return {
      ok: true,
      source: 'claude',
      id,
      cwd: res.cwd,
      filePath: res.filePath,
      totalMessages: res.messages.length,
      messages: previewMsgs,
      handoffText,
    };
  }

  if (source === 'agy') {
    const res = await readAgyMessages(id);
    const previewMsgs = res.messages.slice(-24);
    const targetLabel = data.target === 'claude' ? 'Claude Code' : 'Codex';
    const handoffText = buildHandoffPrompt({
      sourceLabel: 'Antigravity',
      targetLabel,
      title: data.title || res.title,
      cwd: res.cwd,
      sourcePath: res.transcriptPath,
      messages: res.messages,
      fromIndex: 0,
      maxChars: 24000,
    });
    return {
      ok: true,
      source: 'agy',
      id,
      cwd: res.cwd,
      filePath: res.transcriptPath,
      totalMessages: res.messages.length,
      messages: previewMsgs,
      handoffText,
    };
  }

  throw new Error(`未知的 source 类型: ${source}`);
});

app.api('/api/import-to-agy', async (data = {}) => {
  const source = String(data.source || (data.claudeId ? 'claude' : 'codex')).trim();
  if (source === 'claude') {
    const claudeId = String(data.claudeId || data.id || '').trim();
    if (!claudeId) throw new Error('请选择要导入的 Claude Code 会话');
    return importClaudeToAgy({
      claudeId,
      customTitle: String(data.customTitle || ''),
      model: String(data.model || 'flash'),
      projectId: String(data.projectId || ''),
      autoMatchProject: data.autoMatchProject !== false,
    });
  }
  const codexId = String(data.codexId || data.id || '').trim();
  if (!codexId) throw new Error('请选择要导入的 Codex 会话');
  return importCodexToAgy({
    codexId,
    customTitle: String(data.customTitle || ''),
    model: String(data.model || 'flash'),
    projectId: String(data.projectId || ''),
    autoMatchProject: data.autoMatchProject !== false,
  });
});

app.api('/api/import-to-codex', async (data = {}) => {
  const agyId = String(data.agyId || '').trim();
  if (!agyId) throw new Error('请选择要导入的反重力会话');
  return importAgyToCodex({
    agyId,
    customTitle: String(data.customTitle || ''),
    targetCwd: String(data.targetCwd || ''),
    targetProjectId: String(data.targetProjectId || ''),
    registerInSqlite: data.registerInSqlite !== false,
  });
});

app.api('/api/import-to-claude', async (data = {}) => {
  const agyId = String(data.agyId || '').trim();
  if (!agyId) throw new Error('请选择要导入的反重力会话');
  return importAgyToClaude({
    agyId,
    customTitle: String(data.customTitle || ''),
    targetCwd: String(data.targetCwd || ''),
    targetProjectSlug: String(data.targetProjectSlug || ''),
  });
});

app.api('/api/unlink', async (data = {}) => {
  const pairId = String(data.pairId || '').trim();
  if (!pairId) throw new Error('缺少 pairId');
  const store = unlinkPair(pairId);
  return { ok: true, pairs: store.pairs };
});

function lastResult() {
  try { return JSON.parse(readFileSync(join(DUALBOOT_STAGING_DIR,'last-result.json'),'utf8')); }
  catch { return null; }
}
app.api('/api/dualboot/cancel', async (data={})=>{
  if(data.confirmed!==true) throw Error('请确认取消');
  return cancelPending();
});

app.api('/api/dualboot/scan', async () => {
  const diff = scanDualbootDiff();
  const hasPendingFinalize = existsSync(join(DUALBOOT_STAGING_DIR, 'pending-finalize.json'));
  return {
    ...diff,
    hasPendingFinalize,
    lastResult:lastResult(), backups: listDualbootBackups(),
  };
});

app.api('/api/dualboot/config', async (data = {}) => {
  if (existsSync(join(DUALBOOT_STAGING_DIR,'pending-finalize.json'))) throw Error('请先完成或取消待处理任务');
  const config = saveDualbootConfig({peerGeminiDir:data.peerGeminiDir,driveMap:data.driveMap});
  const diff = scanDualbootDiff(config);
  const hasPendingFinalize = existsSync(join(DUALBOOT_STAGING_DIR, 'pending-finalize.json'));
  return {
    ...diff,
    hasPendingFinalize,
    lastResult:lastResult(), backups: listDualbootBackups(),
  };
});

app.api('/api/dualboot/preview', async (data = {}) => {
  const id = String(data.id || '').trim();
  const side = data.side === 'local' ? 'local' : 'peer';
  if (!id) throw new Error('缺少会话 ID');
  return previewDualbootSession(id, side);
});

app.api('/api/dualboot/sync', async (data = {}) => {
  const direction = data.direction;
  const conversationIds = Array.isArray(data.conversationIds) ? data.conversationIds.map(String) : [];
  const confirmWritePeer = data.confirmWritePeer === true && data.checked === true;
  return syncDualbootConversations({ direction, conversationIds, confirmWritePeer, expected:data.expected });
});

app.api('/api/dualboot/finalize', async (data={}) => {
  if(data.confirmed!==true) throw Error('请确认退出并合入');
  return spawnLocalFinalizeAndRelaunch();
});

app.api('/api/dualboot/rollback', async (data = {}) => {
  const backupId = String(data.backupId || '').trim();
  if (!backupId) throw new Error('缺少 backupId');
  return rollbackDualbootBackup(backupId,data.confirmed);
});

app.api('/api/reveal-file', async (data = {}) => {
  const target = resolve(String(data.path || ''));
  if (!target || !existsSync(target)) throw new Error('目标路径不存在');
  if (process.platform === 'win32') {
    const psCmd = 'Start-Process -FilePath explorer.exe -ArgumentList (\'/select,"\' + $env:AGY_REVEAL_PATH + \'"\')';
    await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
      env: { ...process.env, AGY_REVEAL_PATH: target },
      windowsHide: true,
      timeout: 15000,
    });
  } else if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', target], { timeout: 10000 });
  }
  return { ok: true, path: target };
});

startCdpSidebarInjector();
app.run();
