import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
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
  hasConversationService,
  listAgySessions,
  readAgyMessages,
} from './lib/antigravity.mjs';
import {
  buildHandoffPrompt,
  importAgyToCodex,
  importCodexToAgy,
  readPairsStore,
  unlinkPair,
} from './lib/sync-engine.mjs';
import { startCdpSidebarInjector } from './lib/cdp-sidebar.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const indexHtml = () => readFileSync(join(__dirname, 'index.html'), 'utf8');

for (const stream of [process.stdout, process.stderr]) {
  stream?.on?.('error', (err) => {
    if (err?.code === 'EPIPE') return;
  });
}

const apiHandlers = {
  '/api/overview': async (data = {}) => {
    const includeArchived = Boolean(data.includeArchived);
    const [agySessions, codexSessions, codexProjects] = await Promise.all([
      listAgySessions({ includeArchived, limit: 150 }),
      Promise.resolve(listCodexSessions({ includeArchived, limit: 150 })),
      Promise.resolve(listCodexProjects()),
    ]);
    const { pairs } = readPairsStore();

    const agyLinked = new Set(pairs.map((p) => p.agyId));
    const codexLinked = new Set(pairs.map((p) => p.codexId));

    return {
      ok: true,
      hasConversationService: hasConversationService(),
      defaultCodexProvider: detectDefaultCodexProvider(),
      codexProjects,
      pairs,
      agySessions: agySessions.map((s) => ({ ...s, linked: agyLinked.has(s.id) })),
      codexSessions: codexSessions.map((s) => ({ ...s, linked: codexLinked.has(s.id) })),
    };
  },

  '/api/preview': async (data = {}) => {
    const source = String(data.source || '').trim();
    const id = String(data.id || '').trim();
    if (!id) throw new Error('缺少会话 ID');

    if (source === 'codex') {
      const res = readCodexMessages(id);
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

    if (source === 'agy') {
      const res = readAgyMessages(id);
      const previewMsgs = res.messages.slice(-24);
      const handoffText = buildHandoffPrompt({
        sourceLabel: 'Antigravity',
        targetLabel: 'Codex',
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
  },

  '/api/import-to-agy': async (data = {}) => {
    const codexId = String(data.codexId || '').trim();
    if (!codexId) throw new Error('请选择要导入的 Codex 会话');
    return importCodexToAgy({
      codexId,
      customTitle: String(data.customTitle || ''),
      model: String(data.model || 'flash'),
      projectId: String(data.projectId || ''),
    });
  },

  '/api/import-to-codex': async (data = {}) => {
    const agyId = String(data.agyId || '').trim();
    if (!agyId) throw new Error('请选择要导入的反重力会话');
    return importAgyToCodex({
      agyId,
      customTitle: String(data.customTitle || ''),
      targetCwd: String(data.targetCwd || ''),
      targetProjectId: String(data.targetProjectId || ''),
      registerInSqlite: data.registerInSqlite !== false,
    });
  },

  '/api/unlink': async (data = {}) => {
    const pairId = String(data.pairId || '').trim();
    if (!pairId) throw new Error('缺少 pairId');
    const store = unlinkPair(pairId);
    return { ok: true, pairs: store.pairs };
  },

  '/api/reveal-file': async (data = {}) => {
    const target = resolve(String(data.path || ''));
    if (!target || !existsSync(target)) throw new Error('目标路径不存在');
    if (process.platform === 'win32') {
      const psCmd = 'Start-Process -FilePath explorer.exe -ArgumentList (\'/select,"\' + $env:AGY_REVEAL_PATH + \'"\')';
      await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
        env: { ...process.env, AGY_REVEAL_PATH: target },
        windowsHide: true,
        timeout: 15000,
      });
    }
    return { ok: true, path: target };
  },
};

function startEmbeddedHttpServer() {
  let localUrl = '';
  const server = createServer(async (req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(indexHtml());
      return;
    }

    const handler = req.method === 'POST' ? apiHandlers[reqPath] : null;
    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : {};
      const result = await handler(body);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || String(err) }));
    }
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') {
      localUrl = `http://127.0.0.1:${addr.port}/`;
    }
  });
  server.unref?.();

  return () => localUrl;
}

const app = new SidecarApp();
app.page('/', indexHtml);
for (const [route, handler] of Object.entries(apiHandlers)) {
  app.api(route, handler);
}

const getUiUrl = startEmbeddedHttpServer();
startCdpSidebarInjector({ getUiUrl });

app.run();
