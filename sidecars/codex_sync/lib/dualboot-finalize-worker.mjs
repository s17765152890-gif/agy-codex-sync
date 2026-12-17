#!/usr/bin/env node
// Deferred transactions: never replace an active local SQLite database.
import { spawnSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DUALBOOT_STAGING_DIR as dir, finalizePending, pendingTask, getDualbootConfig } from './dualboot.mjs';
import { atomic,hashFile } from './dualboot-files.mjs';

const lock=join(dir,'worker.lock');
const result=join(dir,'last-result.json');
const mac=process.platform==='darwin';
const windows=process.platform==='win32';
function running() {
  if(mac){
    const r=spawnSync('/usr/bin/pgrep',['-f','/Antigravity[.]app/Contents/MacOS/Antigravity|language_server_macos']);
    if(r.status===0 || r.status===1) return r.status===0;
  }
  if(windows) {
    const r=spawnSync('tasklist',[],{encoding:'utf8'});
    if(r.status===0) return /Antigravity\.exe|language_server_windows/i.test(r.stdout);
  }
  throw Error('无法确认应用是否退出，已停止');
}
function report(message) {
  atomic(result,JSON.stringify({time:new Date().toISOString(),message}));
}
async function run() {
  mkdirSync(lock,{mode:0o700});
  let reopen=false,exe;
  try {
    const job=pendingTask();
    const id=process.argv[2];
    if(!job || !id || hashFile(join(dir,'pending-finalize.json'))!==id) throw Error('任务已变化');
    if(JSON.stringify(job.config)!==JSON.stringify(getDualbootConfig())) throw Error('挂载或配置发生变化');
    if(windows) {
      const r=spawnSync('powershell.exe',['-NoProfile','-Command',
        '(Get-Process -Name Antigravity | Select-Object -First 1).Path'],{encoding:'utf8'});
      exe=r.stdout?.trim();
      if(r.status!==0 || !exe?.toLowerCase().endsWith('\\antigravity.exe')) throw Error('无法确定 Windows 应用路径');
    }
    await delay(650);
    if(running()) {
      if(mac) spawnSync('/usr/bin/osascript',['-e','tell application "Antigravity" to quit'],{timeout:30000});
      else spawnSync('powershell.exe',['-NoProfile','-Command',
        'Get-Process Antigravity | Where-Object MainWindowHandle | ForEach-Object { $_.CloseMainWindow() }'],{timeout:15000});
      for(let i=0;i<45 && running();i++) await delay(1000);
      if(running()) throw Error('应用或语言服务仍在运行，已保留待处理任务');
    }
    reopen=true;
    const r=finalizePending(getDualbootConfig(),id);
    report(r.syncedIds ? '合入 '+r.syncedIds.length+' 条，保留本机不同的辅助文件 '+r.auxSkipped+' 个' : '已回滚 '+r.restored+' 个文件');
  } catch(e) {
    report('收尾失败，请核对后重试：'+e.message);
    process.exitCode=1;
  } finally {
    rmSync(lock,{recursive:true,force:true});
    if(reopen && !running()){
      const child=spawn(mac?'/usr/bin/open':exe,mac?['-a','Antigravity']:[],{detached:true,stdio:'ignore'});
      child.on('error',()=>report('请手动打开反重力并检查上一次操作'));
      child.unref();
    }
  }
}
await run();
