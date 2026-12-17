import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const privateData=mkdtempSync(join(tmpdir(),'agy-tests-'));
process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR=privateData;
test.after(()=>rmSync(privateData,{recursive:true,force:true}));
const {
  cancelPending, finalizePending, readDbStepSignatures, compareStepSignatures,
  convertUri,
  encodePb,
  encodeSummariesProtoMap,
  loadSummariesProtoMap,
  pbGetStr,
  parsePb,
  rewritePbUriFields,
  rollbackDualbootBackup,
  scanDualbootDiff,
  syncDualbootConversations,
}=await import('../lib/dualboot.mjs');

const UTF8 = new TextEncoder();

const DRIVE_MAP = {
  c: '/Volumes/Windows',
  d: '/Volumes/DataD',
  e: '/Volumes/DataE',
  f: '/Volumes/DataF',
  g: '/Volumes/DataG',
};

function makeTrajMetaBlob(uri, projectId) {
  return encodePb([
    [1, 2, encodePb([[1, 2, UTF8.encode(uri)]])],
    [7, 2, UTF8.encode(uri)],
    [8, 2, encodePb([[3, 2, UTF8.encode('Prompt mentioning E:\\RawCode\\ShouldNotChange')]])],
    [18, 2, UTF8.encode(projectId)],
  ]);
}

function makeRawSummary(title, uri, projectId) {
  return encodePb([
    [1, 2, UTF8.encode(title)],
    [9, 2, encodePb([[1, 2, UTF8.encode(uri)]])],
    [17, 2, encodePb([
      [1, 2, encodePb([[1, 2, UTF8.encode(uri)]])],
      [7, 2, UTF8.encode(uri)],
      [18, 2, UTF8.encode(projectId)],
    ])],
  ]);
}

function createConvDb(dbPath, cid, stepsSpec, uri, projectId) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory NUMERIC, metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run(`traj-${cid}`, cid);
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, has_subtrajectory, step_payload, step_format) VALUES (?, ?, 3, 0, ?, 0)');
  stepsSpec.forEach(([stype, payload], idx) => {
    ins.run(idx, stype, UTF8.encode(payload));
  });
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', makeTrajMetaBlob(uri, projectId));
  db.close();
}

function createSummariesDb(dbPath, rows) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
      project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
      battle_id TEXT, winning_conversation_id TEXT, not_fully_idle NUMERIC, killed NUMERIC,
      last_user_input_time TEXT, last_user_input_step_index INTEGER, app_data_dir TEXT,
      raw_summary BLOB, group_id TEXT
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED,
      last_step_created_at UNINDEXED, archived UNINDEXED, user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED, title, workspace, project, user_body, agent_body
    );
  `);
  const ins = db.prepare(`INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const fts = db.prepare(`INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) {
    ins.run(
      r.id, r.title, '', r.steps, r.updatedAt, JSON.stringify([r.uri]),
      'CASCADE_RUN_STATUS_IDLE', '', r.projectId, '', '', 0, '', '', 0, 0,
      r.updatedAt, 0, 'antigravity', r.rawSummary, ''
    );
    fts.run(r.id, 0, 0, r.steps, 1797497704445948000n, r.steps, 0, 0, '', '', r.title, r.uri, r.projectId, r.body || r.title, '');
  }
  db.close();
}

test('Bidirectional URI conversion round-trips Chinese, spaces, and & cleanly', () => {
  const cases = [
    ['file:///e%3A/HS%E2%80%94%E2%80%94ocean', 'file:///Volumes/DataE/HS%E2%80%94%E2%80%94ocean'],
    ['file:///f%3A/Desktop/AI%26IDE%26%E8%AF%AD%E8%A8%80', 'file:///Volumes/DataF/Desktop/AI%26IDE%26%E8%AF%AD%E8%A8%80'],
    ['file:///d%3A/Desktop/%E6%B2%88%E4%B9%90%20%E7%AE%80%E5%8E%86%E7%AD%89', 'file:///Volumes/DataD/Desktop/%E6%B2%88%E4%B9%90%20%E7%AE%80%E5%8E%86%E7%AD%89'],
  ];
  for (const [winUri, macUri] of cases) {
    assert.equal(convertUri(winUri, 'darwin', DRIVE_MAP), macUri);
    assert.equal(convertUri(macUri, 'win32', DRIVE_MAP), winUri);
  }
  // External URLs remain untouched
  assert.equal(convertUri('https://github.com/example/repo', 'darwin', DRIVE_MAP), 'https://github.com/example/repo');
});

test('Surgical protobuf URI rewrite preserves non-URI prompt text untouched', () => {
  const winUri = 'file:///e%3A/Safety_Asse';
  const blob = makeTrajMetaBlob(winUri, 'proj-1');
  const toMac = rewritePbUriFields(blob, new Set(['1.1', '1.2', '7']), 'darwin', DRIVE_MAP);
  assert.equal(toMac.changed, 2);
  assert.equal(pbGetStr(toMac.buf, 7), 'file:///Volumes/DataE/Safety_Asse');
  // Prompt field f8.f3 must NOT be altered!
  const f8 = parsePb(toMac.buf).find(([fn]) => fn === 8)[2];
  assert.equal(pbGetStr(f8, 3), 'Prompt mentioning E:\\RawCode\\ShouldNotChange');
  // Round-trip back to Windows
  const backWin = rewritePbUriFields(toMac.buf, new Set(['1.1', '1.2', '7']), 'win32', DRIVE_MAP);
  assert.equal(pbGetStr(backWin.buf, 7), winUri);
});

test('Isolated end-to-end bidirectional scan, pull, push, conflict guard, and rollback', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-dualboot-test-'));
  try {
    const macGem = join(sandbox, 'mac_gemini');
    const winGem = join(sandbox, 'win_gemini');
    const macAgy = join(macGem, 'antigravity');
    const winAgy = join(winGem, 'antigravity');
    mkdirSync(join(macGem, 'config', 'projects'), { recursive: true });
    mkdirSync(join(winGem, 'config', 'projects'), { recursive: true });

    const projId = 'proj-safety-1';
    const winUri = 'file:///e%3A/Safety_Asse';
    const macUri = 'file:///Volumes/DataE/Safety_Asse';

    // Project exists on Mac only first (to verify push copies project JSON with Windows URI!)
    writeFileSync(join(macGem, 'config', 'projects', `${projId}.json`), JSON.stringify({
      id: projId, name: 'Safety_Asse',
      projectResources: { resources: [{ folderUri: macUri }] },
    }));

    const baseSteps = [[14, 'step-0'], [15, 'step-1'], [14, 'step-2']];

    // 1. synced
    createConvDb(join(macAgy, 'conversations', 'conv-synced.db'), 'conv-synced', baseSteps, macUri, projId);
    createConvDb(join(winAgy, 'conversations', 'conv-synced.db'), 'conv-synced', baseSteps, winUri, projId);

    // 2. peer_only (Windows has new conv)
    createConvDb(join(winAgy, 'conversations', 'conv-win-only.db'), 'conv-win-only', baseSteps, winUri, projId);

    // 3. peer_ahead (Windows continued from 3 -> 5 steps)
    createConvDb(join(macAgy, 'conversations', 'conv-win-ahead.db'), 'conv-win-ahead', baseSteps, macUri, projId);
    createConvDb(join(winAgy, 'conversations', 'conv-win-ahead.db'), 'conv-win-ahead', [...baseSteps, [15, 'win-3'], [14, 'win-4']], winUri, projId);
    mkdirSync(join(winAgy, 'brain', 'conv-win-ahead', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(winAgy, 'brain', 'conv-win-ahead', '.system_generated', 'logs', 'transcript.jsonl'), '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"hello from win"}\n');

    // 4. local_only (Mac has brand new conv)
    createConvDb(join(macAgy, 'conversations', 'conv-mac-only.db'), 'conv-mac-only', baseSteps, macUri, projId);
    mkdirSync(join(macAgy, 'brain', 'conv-mac-only', '.system_generated', 'logs'), { recursive: true });
    writeFileSync(join(macAgy, 'brain', 'conv-mac-only', '.system_generated', 'logs', 'transcript.jsonl'), '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"hello from mac"}\n');

    // 5. local_ahead (Mac continued from 3 -> 5 steps)
    createConvDb(join(winAgy, 'conversations', 'conv-mac-ahead.db'), 'conv-mac-ahead', baseSteps, winUri, projId);
    createConvDb(join(macAgy, 'conversations', 'conv-mac-ahead.db'), 'conv-mac-ahead', [...baseSteps, [15, 'mac-3'], [14, 'mac-4']], macUri, projId);

    // 6. conflict (diverged at step 3 with different payload lengths)
    createConvDb(join(macAgy, 'conversations', 'conv-conflict.db'), 'conv-conflict', [...baseSteps, [15, 'mac-diverged-long-payload']], macUri, projId);
    createConvDb(join(winAgy, 'conversations', 'conv-conflict.db'), 'conv-conflict', [...baseSteps, [15, 'win']], winUri, projId);

    createSummariesDb(join(macAgy, 'conversation_summaries.db'), [
      { id: 'conv-synced', title: 'Synced', steps: 3, updatedAt: '2026-12-17T01:00:00Z', uri: macUri, projectId: projId, rawSummary: makeRawSummary('Synced', macUri, projId) },
      { id: 'conv-win-ahead', title: 'Win Ahead', steps: 3, updatedAt: '2026-12-17T01:00:00Z', uri: macUri, projectId: projId, rawSummary: makeRawSummary('Win Ahead', macUri, projId) },
      { id: 'conv-mac-only', title: 'Mac Only', steps: 3, updatedAt: '2026-12-17T05:00:00Z', uri: macUri, projectId: projId, rawSummary: makeRawSummary('Mac Only', macUri, projId) },
      { id: 'conv-mac-ahead', title: 'Mac Ahead', steps: 5, updatedAt: '2026-12-17T06:00:00Z', uri: macUri, projectId: projId, rawSummary: makeRawSummary('Mac Ahead', macUri, projId) },
      { id: 'conv-conflict', title: 'Conflict', steps: 4, updatedAt: '2026-12-17T04:00:00Z', uri: macUri, projectId: projId, rawSummary: makeRawSummary('Conflict', macUri, projId) },
    ]);
    createSummariesDb(join(winAgy, 'conversation_summaries.db'), [
      { id: 'conv-synced', title: 'Synced', steps: 3, updatedAt: '2026-12-17T01:00:00Z', uri: winUri, projectId: projId, rawSummary: makeRawSummary('Synced', winUri, projId) },
      { id: 'conv-win-only', title: 'Win Only', steps: 3, updatedAt: '2026-12-17T05:00:00Z', uri: winUri, projectId: projId, rawSummary: makeRawSummary('Win Only', winUri, projId) },
      { id: 'conv-win-ahead', title: 'Win Ahead', steps: 5, updatedAt: '2026-12-17T06:00:00Z', uri: winUri, projectId: projId, rawSummary: makeRawSummary('Win Ahead', winUri, projId) },
      { id: 'conv-mac-ahead', title: 'Mac Ahead', steps: 3, updatedAt: '2026-12-17T01:00:00Z', uri: winUri, projectId: projId, rawSummary: makeRawSummary('Mac Ahead', winUri, projId) },
      { id: 'conv-conflict', title: 'Conflict', steps: 4, updatedAt: '2026-12-17T04:00:00Z', uri: winUri, projectId: projId, rawSummary: makeRawSummary('Conflict', winUri, projId) },
    ]);
    writeFileSync(join(macAgy, 'agyhub_summaries_proto.pb'), encodeSummariesProtoMap(new Map()));
    writeFileSync(join(winAgy, 'agyhub_summaries_proto.pb'), encodeSummariesProtoMap(new Map()));

    const testCfg = {
      localPlatform: 'darwin',
      localGeminiDir: macGem,
      peerPlatform: 'win32',
      peerGeminiDir: winGem,
      driveMap: DRIVE_MAP,
    };

    // A. Scan detects all 6 states accurately
    const scan1 = scanDualbootDiff(testCfg);
    assert.equal(scan1.counts.synced, 1);
    assert.equal(scan1.counts.peer_only, 1);
    assert.equal(scan1.counts.peer_ahead, 1);
    assert.equal(scan1.counts.local_only, 1);
    assert.equal(scan1.counts.local_ahead, 1);
    assert.equal(scan1.counts.conflict, 1);

    function request(scan, ids) {
      return {conversationIds:ids,expected:Object.fromEntries(scan.items.map(i=>[i.id,i.snapshot]))};
    }
    const push=request(scan1,['conv-mac-only','conv-mac-ahead','conv-conflict']);
    assert.throws(()=>syncDualbootConversations({...push,direction:'push',configOverride:testCfg,confirmWritePeer:'false'}),/二次确认/);
    assert.throws(()=>syncDualbootConversations({direction:'push',conversationIds:[],configOverride:testCfg,confirmWritePeer:true}),/全量/);
    assert.throws(()=>scanDualbootDiff({...testCfg,peerGeminiDir:macGem}),/同一/);
    const summary=join(winAgy,'conversation_summaries.db');
    const orig=readFileSync(summary);
    const wal=summary+'-wal';
    writeFileSync(wal,'not-empty');
    assert.throws(()=>syncDualbootConversations({...push,direction:'push',configOverride:testCfg,confirmWritePeer:true}),/WAL|database/);
    assert.equal(readFileSync(wal,'utf8'),'not-empty');
    rmSync(wal);
    assert.deepEqual(readFileSync(summary),orig);
    const cli=join(winGem,'antigravity-cli','conversations');
    mkdirSync(cli,{recursive:true});
    writeFileSync(join(cli,'conv-mac-only.db'),'other');
    assert.equal(scanDualbootDiff(testCfg).counts.protected,1);
    rmSync(join(cli,'conv-mac-only.db'));
    // B. Push without confirmWritePeer MUST fail
    assert.throws(
      () => syncDualbootConversations({ direction: 'push', confirmWritePeer: false, configOverride: testCfg }),
      /二次确认/
    );

    // C. Push WITH confirmWritePeer syncs local_only + local_ahead -> Windows, rewrites URIs to Win, protects conflict!
    const pushRes = syncDualbootConversations({ ...push,direction: 'push', confirmWritePeer: true, configOverride: testCfg });
    assert.equal(pushRes.ok, true);
    assert.deepEqual(pushRes.syncedIds.sort(), ['conv-mac-ahead', 'conv-mac-only']);
    assert.deepEqual(pushRes.skippedConflicts, ['conv-conflict']);
    assert.deepEqual(pushRes.projectsSynced, [projId]);

    // Verify Windows project JSON URI converted back to Windows format
    const winProj = JSON.parse(readFileSync(join(winGem, 'config', 'projects', `${projId}.json`), 'utf8'));
    assert.equal(winProj.projectResources.resources[0].folderUri, winUri);

    // Verify Windows conversation_summaries.db has conv-mac-only + updated conv-mac-ahead (5 steps) with Win URI
    const wdb = new DatabaseSync(join(winAgy, 'conversation_summaries.db'), { readOnly: true });
    const rowMacOnly = wdb.prepare('SELECT step_count, workspace_uris FROM conversation_summaries WHERE conversation_id=?').get('conv-mac-only');
    const rowMacAhead = wdb.prepare('SELECT step_count, workspace_uris FROM conversation_summaries WHERE conversation_id=?').get('conv-mac-ahead');
    assert.equal(rowMacOnly.step_count, 3);
    assert.equal(rowMacOnly.workspace_uris, JSON.stringify([winUri]));
    assert.equal(rowMacAhead.step_count, 5);
    const ns=wdb.prepare("SELECT last_modified_time FROM conversations_fts WHERE conversation_id='conv-mac-only'");
    ns.setReadBigInts(true);
    assert.equal(ns.get().last_modified_time,1797497704445948000n);
    wdb.close();

    // Verify Windows agyhub_summaries_proto.pb updated
    const wPb = loadSummariesProtoMap(join(winAgy, 'agyhub_summaries_proto.pb'));
    assert.ok(wPb.has('conv-mac-only'));
    assert.ok(wPb.has('conv-mac-ahead'));

    // D. Rollback the push backup and confirm Windows returns to 3 steps on conv-mac-ahead!
    const bakId = pushRes.backupDir.split('/').pop();
    const brainFile=join(winAgy,'brain','conv-mac-only','.system_generated','logs','transcript.jsonl');
    const oldText=readFileSync(brainFile);
    writeFileSync(brainFile,'newer');
    assert.throws(()=>rollbackDualbootBackup(bakId,true,testCfg),/目标已变化/);
    assert.equal(readFileSync(brainFile,'utf8'),'newer');
    writeFileSync(brainFile,oldText);
    const rbRes = rollbackDualbootBackup(bakId,true,testCfg);
    assert.equal(existsSync(brainFile),false);
    assert.equal(existsSync(join(winAgy,'conversations','conv-mac-only.db')),false);
    assert.equal(existsSync(join(winGem,'config','projects',projId+'.json')),false);
    assert.deepEqual(readFileSync(summary),orig);
    assert.equal(rbRes.ok, true);
    const wdbAfterRb = new DatabaseSync(join(winAgy, 'conversation_summaries.db'), { readOnly: true });
    const rowAfterRb = wdbAfterRb.prepare('SELECT step_count FROM conversation_summaries WHERE conversation_id=?').get('conv-mac-ahead');
    assert.equal(rowAfterRb.step_count, 3);
    wdbAfterRb.close();

    // E. Pull (Windows -> Mac) syncs peer_only + peer_ahead, converts URIs to Mac, protects conflict!
    const opts={...request(scan1,['conv-win-ahead','conv-win-only','conv-conflict']),direction:'pull',configOverride:testCfg};
    const queued=syncDualbootConversations(opts);
    assert.equal(queued.needsLocalFinalize,true);
    assert.deepEqual(queued.skippedConflicts,['conv-conflict']);
    assert.equal(existsSync(join(macAgy,'conversations','conv-win-only.db')),false);
    const dst=join(macAgy,'conversations','conv-win-ahead.db');
    const original=readFileSync(dst);
    const changed=new DatabaseSync(dst);
    changed.prepare('UPDATE steps SET step_payload=? WHERE idx=1').run(UTF8.encode('STEP-1'));
    changed.close();
    assert.throws(()=>finalizePending(testCfg),/变化|分叉/);
    assert.equal(existsSync(join(macAgy,'conversations','conv-win-only.db')),false);
    writeFileSync(dst,original);
    const pullRes=finalizePending(testCfg);
    assert.equal(pullRes.ok, true);
    assert.deepEqual(pullRes.syncedIds.sort(), ['conv-win-ahead', 'conv-win-only']);


    const mConvDb = new DatabaseSync(join(macAgy, 'conversations', 'conv-win-ahead.db'), { readOnly: true });
    assert.equal(mConvDb.prepare('SELECT count(*) AS c FROM steps').get().c, 5);
    const mBlob = mConvDb.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get().data;
    assert.equal(pbGetStr(mBlob, 7), macUri);
    mConvDb.close();

    rollbackDualbootBackup(pullRes.backupDir.split('/').pop(),true,testCfg);
    finalizePending(testCfg);
    assert.deepEqual(readFileSync(dst),original);
    // Clean up test backups & staging created inside DATA_DIR during isolated test
    try { rmSync(pushRes.backupDir, { recursive: true, force: true }); } catch {}
    try { rmSync(pullRes.backupDir, { recursive: true, force: true }); } catch {}
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('equal byte lengths do not hide a fork, even with a longer tail',()=>{
  const a=join(privateData,'a.db'), b=join(privateData,'b.db');
  createConvDb(a,'x',[[1,'ABC']],'','p');
  createConvDb(b,'x',[[1,'XYZ']],'','p');
  const left=readDbStepSignatures(a),right=readDbStepSignatures(b);
  assert.equal(compareStepSignatures(left,right),'conflict');
  assert.equal(compareStepSignatures(left,[...right,'tail']),'conflict');
});

test('WAL-only steps are included without modifying source files',()=>{
  const a=join(privateData,'wal.db');
  createConvDb(a,'x',[[1,'A']],'','p');
  const db=new DatabaseSync(a);
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO steps(idx,step_type,status,step_payload) VALUES(1,2,3,X'42')");
    const wal=readFileSync(a+'-wal'),main=readFileSync(a);
    assert.equal(readDbStepSignatures(a).length,2);
    assert.deepEqual(readFileSync(a+'-wal'),wal);
    assert.deepEqual(readFileSync(a),main);
  } finally { db.close(); }
});

test('unknown proto fields survive, malformed protobuf blocks writes',()=>{
  const file=join(privateData,'s.pb');
  const pb=encodePb([[2,0,7],[1,2,encodePb([[1,2,UTF8.encode('abc')],[2,2,UTF8.encode('ok')],[3,0,4]])]]);
  writeFileSync(file,pb);
  assert.deepEqual(encodeSummariesProtoMap(loadSummariesProtoMap(file)),pb);
  writeFileSync(file,new Uint8Array([10,30]));
  assert.throws(()=>loadSummariesProtoMap(file),/Protobuf/);
});

test('an interrupted second write restores the first and keeps the changed source intact',async()=>{
  const {commitFiles,hashFile}=await import('../lib/dualboot-files.mjs');
  const root=mkdtempSync(join(privateData,'target-'));
  const srcA=join(privateData,'from-a'), srcB=join(privateData,'from-b');
  const a=join(root,'a');
  writeFileSync(a,'old');
  writeFileSync(srcA,'first');
  writeFileSync(srcB,'second');
  const plans=new Map([['a',{src:srcA,before:hashFile(a)}],['b',{src:srcB,before:null}]]);
  assert.throws(()=>commitFiles(root,'push',plans,()=>writeFileSync(srcB,'unexpected')),/暂存内容/);
  assert.equal(readFileSync(a,'utf8'),'old');
  assert.equal(existsSync(join(root,'b')),false);
  assert.equal(readFileSync(srcB,'utf8'),'unexpected');
});

test('reject traversal and linked destinations before any write',async()=>{
  const {inside,validateId}=await import('../lib/dualboot-files.mjs');
  const {symlinkSync}=await import('node:fs');
  assert.throws(()=>validateId('../bad'));
  assert.throws(()=>inside(privateData,'../bad'));
  const dir=mkdtempSync(join(privateData,'links-'));
  symlinkSync(privateData,join(dir,'jump'),'junction');
  assert.throws(()=>inside(dir,'jump/file'));
});
