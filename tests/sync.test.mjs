import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  listCodexProjects,
  listCodexSessions,
  readCodexMessages,
} from '../sidecars/codex_sync/lib/codex.mjs';
import {
  encodeClaudeProjectSlug,
  listClaudeProjects,
  listClaudeSessions,
  readClaudeMessages,
} from '../sidecars/codex_sync/lib/claude.mjs';
import {
  extractAgyProjects,
  listAgySessions,
  matchAgyProjectByCwd,
  readAgyMessages,
  readPowertoolsTypography,
} from '../sidecars/codex_sync/lib/antigravity.mjs';
import { buildHandoffPrompt } from '../sidecars/codex_sync/lib/sync-engine.mjs';
import { normalizeWinPath, generateUuidV7 } from '../sidecars/codex_sync/lib/paths.mjs';
import {
  buildSidebarInjectionScript,
  resolveDevToolsPortFile,
} from '../sidecars/codex_sync/lib/cdp-sidebar.mjs';

test('normalizeWinPath strips extended prefix and file URI', () => {
  assert.equal(normalizeWinPath('\\\\?\\D:\\MCU\\xiaozhi\\'), 'D:\\MCU\\xiaozhi');
  assert.equal(normalizeWinPath('file:///d:/codex/study'), 'D:\\codex\\study');
});

test('generateUuidV7 returns valid v7 UUID format', () => {
  const id = generateUuidV7();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('listCodexSessions and readCodexMessages read real local Codex data safely', () => {
  const sessions = listCodexSessions({ limit: 10 });
  const projects = listCodexProjects();
  assert.ok(Array.isArray(sessions));
  assert.ok(Array.isArray(projects));
  if (sessions.length > 0) {
    const first = sessions.find((s) => s.exists) || sessions[0];
    assert.ok(first.id);
    assert.ok(first.title);
    if (first.exists) {
      const detail = readCodexMessages(first.id);
      assert.ok(Array.isArray(detail.messages));
    }
  }
});

test('listAgySessions and readAgyMessages read real local Antigravity data safely', async () => {
  const sessions = await listAgySessions({ limit: 10 });
  assert.ok(Array.isArray(sessions));
  const withTranscript = sessions.find((s) => s.hasTranscript);
  if (withTranscript) {
    const detail = readAgyMessages(withTranscript.id);
    assert.ok(Array.isArray(detail.messages));
    const handoff = buildHandoffPrompt({
      sourceLabel: 'Antigravity',
      targetLabel: 'Codex',
      title: detail.title,
      cwd: detail.cwd,
      sourcePath: detail.transcriptPath,
      messages: detail.messages,
      maxChars: 4000,
    });
    assert.ok(handoff.includes('[跨工具会话同步'));
    assert.ok(handoff.length <= 4600);
  }
});

test('resolveDevToolsPortFile and buildSidebarInjectionScript produce valid output', () => {
  const winPath = resolveDevToolsPortFile({
    platform: 'win32',
    env: { APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' },
    home: 'C:\\Users\\demo',
  });
  assert.ok(winPath.endsWith('Antigravity\\DevToolsActivePort') || winPath.endsWith('Antigravity/DevToolsActivePort'));

  const script = buildSidebarInjectionScript({ sidecarId: 'agy-codex-sync/codex_sync' });
  assert.ok(script.includes('agy-codex-sync/codex_sync'));
  assert.ok(script.includes('toggle-aux-sidebar'));
  assert.ok(script.includes('a[href="/customizations"]'));
  assert.ok(script.includes('__agyCodexSyncSidebar'));
  // Ensure the generated script parses cleanly as valid JS
  assert.doesNotThrow(() => new Function(script));
});

test('extractAgyProjects and matchAgyProjectByCwd resolve exact and ancestor paths accurately', () => {
  const sample = [
    { id: 's1', projectId: 'outside-of-project', cwd: 'E:\\Safety_Asse', updatedAtMs: 100 },
    { id: 's2', projectId: 'pid-safety', cwd: 'E:\\Safety_Asse', updatedAtMs: 200 },
    { id: 's3', projectId: 'pid-safety', cwd: 'E:\\Safety_Asse\\20261120', updatedAtMs: 300 },
    { id: 's4', projectId: 'pid-other', cwd: 'D:\\Other', updatedAtMs: 150 },
  ];

  const projects = extractAgyProjects(sample);
  assert.equal(projects.length, 2);
  assert.equal(projects[0].id, 'pid-safety');
  assert.equal(projects[0].path, 'E:\\Safety_Asse');
  assert.equal(projects[0].updatedAtMs, 300);

  assert.equal(matchAgyProjectByCwd('E:\\Safety_Asse', projects)?.id, 'pid-safety');
  assert.equal(matchAgyProjectByCwd('e:/safety_asse/', projects)?.id, 'pid-safety');
  assert.equal(matchAgyProjectByCwd('E:\\Safety_Asse\\20261120', projects)?.id, 'pid-safety');
  assert.equal(matchAgyProjectByCwd('E:\\Safety_Asse_Backup', projects), null);
});

test('readPowertoolsTypography reads valid font settings and falls back safely', () => {
  const tmpFile = join(tmpdir(), `pt-typo-${randomUUID()}.json`);
  try {
    assert.deepEqual(readPowertoolsTypography(tmpFile), { fontFamily: '', fontWeight: 0 });

    writeFileSync(tmpFile, JSON.stringify({ enabled: true, customFont: 'ChillHuoSong_F', customFontWeight: 500 }), 'utf8');
    assert.deepEqual(readPowertoolsTypography(tmpFile), { fontFamily: 'ChillHuoSong_F', fontWeight: 500 });

    writeFileSync(tmpFile, JSON.stringify({ enabled: false, customFont: 'ChillHuoSong_F', customFontWeight: 500 }), 'utf8');
    assert.deepEqual(readPowertoolsTypography(tmpFile), { fontFamily: '', fontWeight: 0 });

    writeFileSync(tmpFile, JSON.stringify({ enabled: true, customFont: 'Arial; color: red', customFontWeight: 999 }), 'utf8');
    assert.deepEqual(readPowertoolsTypography(tmpFile), { fontFamily: '', fontWeight: 0 });
  } finally {
    try { unlinkSync(tmpFile); } catch {}
  }
});

test('encodeClaudeProjectSlug and Claude Code session reader work on local ~/.claude data', async () => {
  assert.equal(encodeClaudeProjectSlug('D:\\Desktop\\AI&IDE&语言'), 'D--Desktop-AI-IDE---');
  const sessions = listClaudeSessions({ limit: 15 });
  const projects = listClaudeProjects(sessions);
  assert.ok(Array.isArray(sessions));
  assert.ok(Array.isArray(projects));
  if (sessions.length > 0) {
    const first = sessions[0];
    assert.ok(first.id);
    assert.ok(first.title);
    const detail = await readClaudeMessages(first.id);
    assert.ok(Array.isArray(detail.messages));
    assert.equal(detail.id, first.id);
  }
});
