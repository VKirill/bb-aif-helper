import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, realpath, lstat, open, rename, unlink, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Reader, safeRelative } from './reader.ts';
import type { Manifest } from './handoff-plan-model.ts';

const exec = promisify(execFile);

// Check the entire repository even when the BB project uses only one subdirectory.
export async function checkpointGroup({root,docs,branch}: {root:string;docs:Manifest['documents'];branch:string}) {
  const cmd = async (cwd:string,args:string[],index?:string) => (await exec('git',['--no-optional-locks','--literal-pathspecs','-C',cwd,...args],
    { timeout:30000,maxBuffer:16<<20,env:index ? {...process.env,GIT_INDEX_FILE:index}:process.env })).stdout;
  const top=await realpath((await cmd(root,['rev-parse','--show-toplevel'])).trim());
  const head=async()=> (await cmd(top,['rev-parse','HEAD'])).trim();
  const branchName=async()=> (await cmd(top,['branch','--show-current'])).trim();
  if (await branchName()!==branch) throw new Error('Ветка изменилась перед запуском группы.');
  const base=await head();
  const owned=new Map<string,string>();
  const read=new Reader(await realpath(root));
  for(const d of docs) {
    const file=await read.resolve(safeRelative(d.path));
    if (!(await lstat(file)).isFile() || !(await readFile(file)).equals(Buffer.from(d.text))) throw new Error('Изменилась редакция плана: '+d.path);
    owned.set(path.relative(top,file).split(path.sep).join('/'),d.text);
  }
  const status=async()=>await cmd(top,['status','--porcelain=v1','-z','--untracked-files=all']);
  const initial=await status();

  const paths:string[]=[];
  for(const row of initial.split('\0').filter(Boolean)) {
    const file=row.slice(3);
    if(!owned.has(file) || !['??',' M','M ','MM','A ','AM'].includes(row.slice(0,2))) throw new Error('Перед группой нужно разобрать изменения: '+file);
    if(row[0]!=='?' && row[0]!==' ' && (await cmd(top,['show',':'+file]))!==owned.get(file)) throw new Error('Посторонняя staged-правка: '+file);
    paths.push(file);
  }
  for(const file of owned.keys()) {
    if(!paths.includes(file) && !(await cmd(top,['ls-files','--',file])).trim()) paths.push(file);
  }
  if(!paths.length)return {sha:base};
  const tmp=await mkdtemp(path.join(tmpdir(),'handoff-index-'));
  try {
    const index=path.join(tmp,'index');
    await cmd(top,['read-tree',base],index);
    await cmd(top,['add','-f','--',...paths],index);
    for(const file of paths) {
      if((await cmd(top,['show',':'+file],index))!==owned.get(file)) throw new Error('Изменилась редакция при подготовке: '+file);
    }
    const tree=(await cmd(top,['write-tree'],index)).trim();
    const indexPath=(await cmd(top,['rev-parse','--path-format=absolute','--git-path','index'])).trim();
    const lock=await open(indexPath+'.lock','wx',0o666);
    let promoted=false;
    try {
      if(await status()!==initial || await head()!==base || await branchName()!==branch) throw new Error('Рабочая копия изменилась перед контрольным коммитом.');
      for(const file of paths) {
        if(!(await readFile(path.join(top,file))).equals(Buffer.from(owned.get(file)!))) throw new Error('План изменился перед контрольным коммитом.');
      }
      const sha=(await cmd(top,['commit-tree',tree,'-p',base,'-m','chore: checkpoint handoff plan'])).trim();
      const nextIndex=path.join(tmp,'next-index');
      await copyFile(indexPath,nextIndex);
      await cmd(top,['restore','--staged','--source='+sha,'--',...paths],nextIndex);
      await lock.writeFile(await readFile(nextIndex));
      await lock.sync();
      await lock.close();
      await cmd(top,['update-ref','refs/heads/'+branch,sha,base]);
      await rename(indexPath+'.lock',indexPath);
      promoted=true;
      if(await status() || await head()!==sha || await branchName()!==branch) throw new Error('Рабочая копия изменилась после контрольного коммита.');
      return {sha};
    } finally {
      await lock.close();
      if(!promoted) await unlink(indexPath+'.lock');
    }
  } finally { await rm(tmp,{recursive:true,force:true}); }
}
