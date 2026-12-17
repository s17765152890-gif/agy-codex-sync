import {
  closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DATA_DIR } from './paths.mjs';

export const backups = join(DATA_DIR, 'dualboot-backups');
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const hashFile = path => existsSync(path) ? digest(readFileSync(path)) : null;
export function validateId(id) {
  if (typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) throw Error('会话或项目 ID 无效');
  return id;
}

export function inside(root, key) {
  if (!key || isAbsolute(key) || key.split(/[\\/]/).some(v=>!v || v==='.' || v==='..' || v.includes(':')))
    throw Error('非法相对路径');
  const path = resolve(root,key);
  for (let p=path;p!==resolve(root);p=dirname(p)) {
    if (p===dirname(p) || lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink())
      throw Error('拒绝越界或符号链接');
  }
  return path;
}

export function identities(cfg) {
  return [cfg.localGeminiDir,cfg.peerGeminiDir].map(root=>{
    if (!isAbsolute(root)) throw Error('请指定完整数据目录');
    const path = realpathSync(root);
    const st = statSync(inside(path,'antigravity'));
    if (!st.isDirectory()) throw Error('无效的 Antigravity 目录');
    return [path,st.dev,st.ino];
  });
}

export function atomic(path, data, check=()=>{}) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const tmp = join(dirname(path),'.agy-'+randomUUID());
  try {
    writeFileSync(tmp,data,{flag:'wx',mode:0o600});
    const fd=openSync(tmp,'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    check();
    renameSync(tmp,path);
  } finally { rmSync(tmp,{force:true}); }
}

export function exclusive(fn) {
  const lock=join(DATA_DIR,'dualboot-write.lock');
  try { mkdirSync(lock,{mode:0o700}); }
  catch (e) {
    if (e.code!=='EEXIST') throw e;
    throw Error('另一个同步或恢复任务正在运行。若上次异常退出，请先核对备份和锁目录。');
  }
  try { return fn(); } finally { rmSync(lock,{recursive:true,force:true}); }
}

// Never discard a destination WAL. A nonempty WAL needs a clean app close.
export function checkTarget(path, expected) {
  if (path.endsWith('.db')) {
    for (const suffix of ['-wal','-journal']) {
      const st=lstatSync(path+suffix,{throwIfNoEntry:false});
      if (st && (!st.isFile() || st.size)) throw Error('目标数据库有未合并的 WAL 或日志，已中止，请正常退出应用后重试');
    }
  }
  if(hashFile(path)!==expected) throw Error('目标已变化，未覆盖，请重新扫描');
}

function restore(dir,manifest,entries) {
  const root=manifest.targetGeminiDir;
  for (const f of entries) {
    const path=inside(root,f.rel);
    checkTarget(path,f.after);
    if (f.before!==null && hashFile(inside(dir,f.rel))!==f.before) throw Error('备份不完整，拒绝恢复');
  }
  // Keep a rescue copy of the current generation, including newly created files.
  const rescue=join(dir,'undo-'+randomUUID());
  for (const f of entries) {
    const path=inside(root,f.rel);
    const copy=inside(rescue,f.rel);
    mkdirSync(dirname(copy),{recursive:true,mode:0o700});
    copyFileSync(path,copy);
    if(hashFile(copy)!==f.after) throw Error('回滚前文件发生变化');
  }
  const done=[];
  try {
    for(const f of entries) {
      const path=inside(root,f.rel);
      const guard=()=>checkTarget(path,f.after);
      if(f.before===null) { guard(); rmSync(path); }
      else atomic(path,readFileSync(inside(dir,f.rel)),guard);
      done.push(f);
    }
  } catch(e) {
    for(const f of done.reverse()) atomic(inside(root,f.rel),readFileSync(inside(rescue,f.rel)),
      ()=>checkTarget(inside(root,f.rel),f.before));
    throw e;
  }
}

export function commitFiles(root, direction, plans, verify=()=>{}) {
  const id=direction+'_'+Date.now()+'_'+randomUUID();
  const dir=inside(backups,id);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const files=[];
  const manifest={version:2,createdAt:new Date().toISOString(),direction,targetGeminiDir:realpathSync(root),files};
  const save=state=>atomic(join(dir,'manifest.json'),JSON.stringify({...manifest,state},null,2));
  for(const [rel,{src,before}] of plans) {
    const path=inside(root,rel);
    checkTarget(path,before);
    if(before!==null) {
      const dest=inside(dir,rel);
      mkdirSync(dirname(dest),{recursive:true,mode:0o700});
      copyFileSync(path,dest);
      if(hashFile(dest)!==before) throw Error('备份校验失败');
    }
    const after=hashFile(src);
    if(!after) throw Error('暂存文件缺失');
    files.push({rel,before,after});
  }
  verify();
  save('prepared');
  const done=[];
  try {
    for(const f of files) {
      const path=inside(root,f.rel);
      const bytes=readFileSync(plans.get(f.rel).src);
      if(digest(bytes)!==f.after) throw Error('暂存内容已变化');
      atomic(path,bytes,()=>checkTarget(path,f.before));
      done.push(f);
    }
    for(const f of done) checkTarget(inside(root,f.rel),f.after);
    save('committed');
    return dir;
  } catch(e) {
    restore(dir,manifest,done.reverse());
    save('reverted');
    throw e;
  }
}

export function readBackup(id) {
  if(!/^(push|pull)_\d{13}_[0-9a-f-]{36}$/.test(id)) throw Error('旧备份或无效快照，需人工核对');
  const dir=inside(backups,id);
  const m=JSON.parse(readFileSync(inside(dir,'manifest.json'),'utf8'));
  if (m.version!==2 || m.state!=='committed' || !id.startsWith(m.direction+'_')) throw Error('快照已恢复或未完成');
  return {dir,m};
}

export function restoreBackup(id,root) {
  const {dir,m}=readBackup(id);
  if(realpathSync(root)!==m.targetGeminiDir) throw Error('当前配置与备份目标不一致');
  for(const f of m.files) {
    const key=f.rel.split(sep).join('/');
    if(!/^(antigravity\/(conversation_summaries\.db|agyhub_summaries_proto\.pb|conversations\/[\w-]+\.db|annotations\/[\w-]+\.pbtxt|brain\/[\w-]+\/.+)|config\/projects\/[\w-]+\.json)$/.test(key)) throw Error('备份含非同步路径');
  }
  restore(dir,m,[...m.files].reverse());
  atomic(join(dir,'manifest.json'),JSON.stringify({...m,state:'restored'},null,2));
  return {ok:true,backupId:id,restored:m.files.length,direction:m.direction};
}
