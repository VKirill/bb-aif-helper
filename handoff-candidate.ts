import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, readdir, realpath, readlink, lstat, link, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Reader, safeRelative } from './reader.ts';
import { WATCH_IGNORED } from './live-updates.ts';

const exec=promisify(execFile);
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const storageRoot=()=>path.join(homedir(),'.bb-aif-helper','handoff');
type Image={kind:'file'|'link';mode:number;hash:string};
type Entry={file:string;image:Image};
type Staged={file:string;head:Image|null;index:Image|null;blob:string|null};
type Snapshot={entries:Entry[];staged?:Staged[];head:string|null;index:string|null;excluded:string[]};
export type SnapshotInput={root:string;runId:string;git:boolean;exclude:string[]};
type Patch={hash:string;paths:{file:string;before:Image|null;after:Image|null}[]};
async function git(root:string,args:string[],index?:string){
  return (await exec('git',['--no-optional-locks','--literal-pathspecs','-C',root,...args],{encoding:'buffer',timeout:120000,maxBuffer:64<<20,env:index?{...process.env,GIT_INDEX_FILE:index}:process.env})).stdout;
}
const scalar=(buf:Buffer)=>buf.toString().trimEnd();
const ignored=new Set([...WATCH_IGNORED,'.ssh','.aws','.gnupg','.venv','.npm-cache','.env','.hg','.svn']);
function excluded(file:string,extra:string[]){
  return extra.includes(file)||file.split('/').some(s=>ignored.has(s)||/^\.env(?:\.|$)|\.(?:pem|p12|pfx|key)$|^id_(?:rsa|ed25519)|^\.npmrc$|^credentials(?:\.json)?$/i.test(s));
}
async function vault(root:string,runId:string,storage:string){
  if(!/^[a-f\d-]{36}$/i.test(runId))throw new Error('Некорректный ID Run.');
  const folder=path.join(storage,digest(await realpath(root)),runId);
  await mkdir(folder,{recursive:true,mode:0o700});return folder;
}
async function persist(folder:string,name:string,data:Buffer|string){
  const dest=path.join(folder,name),tmp=dest+'.'+randomUUID();
  await writeFile(tmp,data,{flag:'wx',mode:0o600});
  try {await link(tmp,dest);} catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  finally{await unlink(tmp);}
}
function safeFile(root:string,file:string){
  if(!file || file.includes('\\') || file.split('/').some(s=>!s||s==='..'||s==='.'||s==='.git') || path.isAbsolute(file))throw new Error('Недопустимый путь кандидата.');
  return path.join(root,file);
}
async function imageAt(root:string,file:string,folder?:string):Promise<Image|null>{
  const dest=safeFile(root,file);
  // A directory in an older image can since have become a link. Never traverse it.
  let parent=root;
  for(const segment of file.split('/').slice(0,-1)){
    parent=path.join(parent,segment);
    try{if(!(await lstat(parent)).isDirectory())throw new Error('Изменилась папка '+file);}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
  }
  let st;try{st=await lstat(dest);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
  if(!st.isFile()&&!st.isSymbolicLink())throw new Error('Специальный файл вне поддерживаемого снимка: '+file);
  const bytes=st.isSymbolicLink()?await readlink(dest,{encoding:'buffer'}):await readFile(dest);
  const hash=digest(bytes);
  if(folder)await persist(folder,'blob-'+hash,bytes);
  return {kind:st.isSymbolicLink()?'link':'file',mode:st.mode&0o777,hash};
}
async function listFiles(root:string,except:string[],dir=''):Promise<string[]>{
  const result:string[]=[];
  for(const item of await readdir(path.join(root,dir),{withFileTypes:true})){
    const file=dir?dir+'/'+item.name:item.name;if(excluded(file,except))continue;
    if(item.isDirectory()){for(const child of await listFiles(root,except,file))result.push(child);}
    else result.push(file);
  }
  return result;
}
async function stagedFiles(root:string,folder:string,exclude:string[]){
  const changed=(await git(root,['diff','--cached','--name-only','--relative','--no-renames','-z','HEAD','--','.'])).toString().split('\0').filter(f=>f&&!excluded(f,exclude));
  const result:Staged[]=[];
  for(const file of changed){
    safeFile(root,file);
    const raw=(await git(root,['ls-files','--stage','-z','--',file])).toString().split('\0').filter(Boolean);
    if(raw.length>1)throw new Error('В индексе не разрешён конфликт: '+file);
    const index=raw[0]?.split('\t')[0].split(' ');
    const head=(await git(root,['ls-tree','-z','HEAD','--',file])).toString().split('\t')[0].split(' ');
    const blobImage=async(mode:string|undefined,oid:string|undefined):Promise<Image|null>=>{
      if(!oid)return null;
      if(!['120000','100644','100755'].includes(mode??''))throw new Error('Неподдерживаемый тип объекта Git: '+file);
      const data=await git(root,['cat-file','blob',oid]),hash=digest(data);
      await persist(folder,'blob-'+hash,data);
      return {kind:mode==='120000'?'link':'file',mode:mode==='120000'?0o777:parseInt(mode!,8)&0o777,hash};
    };
    result.push({file,head:await blobImage(head[0],head[2]),index:await blobImage(index?.[0],index?.[1]),blob:index?.[1]??null});
  }
  return result;
}
export async function captureCandidate(input:SnapshotInput,storage=storageRoot()){
  const root=await realpath(input.root),folder=await vault(root,input.runId,storage);
  const files=input.git?(await git(root,['ls-files','-z','--cached','--others','--exclude-standard','--','.'])).toString().split('\0').filter(Boolean):await listFiles(root,input.exclude);
  const entries:Entry[]=[];
  for(const file of [...new Set(files)].sort()){
    if(excluded(file,input.exclude))continue;
    const image=await imageAt(root,file,folder);if(image)entries.push({file,image});
  }
  const snap:Snapshot={entries,staged:input.git?await stagedFiles(root,folder,input.exclude):[],head:input.git?scalar(await git(root,['rev-parse','HEAD'])):null,
    index:input.git?digest((await git(root,['ls-files','-sz','--','.'])).toString().split('\0').filter(r=>r && !excluded(r.slice(r.indexOf('\t')+1),input.exclude)).join('\0')):null,
    excluded:[...input.exclude].sort()};
  const data=JSON.stringify(snap),id=digest(data);await persist(folder,'snapshot-'+id,data);
  return {id,head:snap.head};
}
async function object<T>(folder:string,kind:string,id:string):Promise<T>{
  if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Неизвестный материал Run.');
  const data=await readFile(path.join(folder,kind+'-'+id));
  if(digest(data)!==id)throw new Error('Материал Run повреждён.');
  return JSON.parse(data.toString());
}
export async function candidateDiff(input:{root:string;runId:string;base:string;candidate:string},storage=storageRoot()){
  const folder=await vault(input.root,input.runId,storage);
  const [a,b]=await Promise.all([input.base,input.candidate].map(id=>object<Snapshot>(folder,'snapshot',id)));
  const old=new Map(a.entries.map(e=>[e.file,e.image])),now=new Map(b.entries.map(e=>[e.file,e.image]));
  const files:string[]=[],deleted:string[]=[],chunks:string[]=[];
  const leftIndex=new Map(a.staged?.map(e=>[e.file,e])),rightIndex=new Map(b.staged?.map(e=>[e.file,e]));
  async function render(f:string,x:Image|undefined|null,y:Image|undefined|null,layer:string){
    if(JSON.stringify(x??null)===JSON.stringify(y??null))return;
    if(!files.includes(f)){files.push(f);if(!now.has(f))deleted.push(f);}
    const bytes=async(i?:Image|null)=>i?await readFile(path.join(folder,'blob-'+i.hash)):Buffer.alloc(0);
    const [left,right]=await Promise.all([bytes(x),bytes(y)]);
    chunks.push('diff '+layer+' '+JSON.stringify(f)+' '+(x?.kind??'absent')+' '+(x?.mode.toString(8)??'-')+' '+(x?.hash??'-')+' → '+(y?.kind??'absent')+' '+(y?.mode.toString(8)??'-')+' '+(y?.hash??'-'));
    if(!left.includes(0)&&!right.includes(0)){
      chunks.push('--- '+(x?'a/'+f:'/dev/null'),'+++ '+(y?'b/'+f:'/dev/null'));
      const lines=(b:Buffer)=>b.length?b.toString().replace(/\n$/,'').split('\n'):[];
      const before=lines(left),after=lines(right);
      chunks.push('@@ -'+(before.length?1:0)+','+before.length+' +'+(after.length?1:0)+','+after.length+' @@');
      for(const [sign,rows,buf] of [['-',before,left],['+',after,right]] as const){
        for(const row of rows)chunks.push(sign+row);
        if(buf.length && buf.at(-1)!==10)chunks.push('\\ No newline at end of file');
      }
    }else chunks.push('Binary blobs '+(x?.hash??'-')+' '+(y?.hash??'-'),'before-base64 '+left.toString('base64'),'after-base64 '+right.toString('base64'));
  }
  for(const f of [...new Set([...old.keys(),...now.keys(),...leftIndex.keys(),...rightIndex.keys()])].sort()){
    await render(f,old.get(f),now.get(f),'worktree');
    const before=leftIndex.get(f),after=rightIndex.get(f);
    if(before||after)await render(f,before?before.index:after?.head,after?after.index:before?.head,'index');
  }
  return {files,deleted,diff:chunks.join('\n'),base:input.base,candidate:input.candidate};
}
export async function saveTaskReport(input:{root:string;runId:string;file:string},storage=storageRoot()){
  const file=safeRelative(input.file);
  const parts=file.split('/');
  if(parts.some(s=>s==='.bb'||excluded(s,[])&&!['coverage','dist','build'].includes(s)))throw new Error('Недоступный путь отчёта.');
  const folder=await vault(input.root,input.runId,storage);
  const reader=new Reader(input.root);
  const text=await reader.read(file);
  if(text===null)throw new Error('Не найден отчёт '+file);
  const hash=digest(text);await persist(folder,'report-'+hash,text);
  return {file,hash};
}
export async function preparePatch(input:{root:string;worker:string;runId:string;attempt:string;sha:string;exclude:string[]},storage=storageRoot()){
  const folder=await vault(input.root,input.runId,storage);
  const worker=await realpath(input.worker),root=await realpath(input.root);
  const workerTop=scalar(await git(worker,['rev-parse','--show-toplevel']));
  if(workerTop===scalar(await git(root,['rev-parse','--show-toplevel'])) || scalar(await git(worker,['rev-parse','HEAD']))!==input.sha)throw new Error('Рабочая копия или HEAD исполнителя изменились.');
  if(await realpath(scalar(await git(worker,['rev-parse','--path-format=absolute','--git-common-dir'])))!==await realpath(scalar(await git(root,['rev-parse','--path-format=absolute','--git-common-dir']))))throw new Error('Рабочая копия другого репозитория.');
  const prefix=scalar(await git(root,['rev-parse','--show-prefix']));
  const changed=await Promise.all([['diff','--name-only','--no-renames','-z','HEAD'],['ls-files','-z','--others','--exclude-standard']].map(args=>git(workerTop,args)));
  const allowed=(file:string)=>file.startsWith(prefix)&&!excluded(file.slice(prefix.length),input.exclude);
  for(const file of changed.flatMap(b=>b.toString().split('\0').filter(Boolean))){
    if(!allowed(file))throw new Error('Патч затрагивает служебный файл или выходит за границы проекта: '+file);
  }
  await git(workerTop,['add','-A']);
  const names=(await git(workerTop,['diff','--cached','--name-only','-z','--no-renames','HEAD'])).toString().split('\0').filter(Boolean);
  if(!names.length)throw new Error('Пустой патч исполнителя.');
  for(const file of names) if(!file.startsWith(prefix)||excluded(file.slice(prefix.length),input.exclude))throw new Error('Патч затрагивает служебный файл или выходит за границы проекта: '+file);
  const patch=await git(workerTop,['diff','--cached','--binary','--full-index','--no-ext-diff','HEAD']);
  const hash=digest(patch);await persist(folder,'patch-'+hash,patch);
  const patchFile=path.join(folder,'patch-'+hash);
  const top=scalar(await git(root,['rev-parse','--show-toplevel']));
  const idx=path.join(folder,'index-'+randomUUID());
  const paths:Patch['paths']=[];
  try {
    await git(top,['read-tree','HEAD'],idx);
    for(const file of names){
      const before=await imageAt(top,file);
      if(before)await git(top,['add','-f','--',file],idx);
      else await git(top,['update-index','--force-remove','--',file],idx);
      paths.push({file,before,after:null});
    }
    await git(top,['apply','--cached','--check',patchFile],idx);
    await git(top,['apply','--cached',patchFile],idx);
    for(const item of paths){
      const meta=(await git(top,['ls-files','--stage','-z','--',item.file],idx)).toString().split('\t')[0];
      if(!meta)continue;
      const [mode,blob]=meta.split(' ');
      if(!['120000','100644','100755'].includes(mode))throw new Error('Неподдерживаемый тип объекта Git.');
      const bytes=await git(top,['cat-file','blob',blob]);
      item.after={kind:mode==='120000'?'link':'file',mode:mode==='120000'?0o777:parseInt(mode,8)&0o777,hash:digest(bytes)};
    }
  } finally {await unlink(idx).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  const data=JSON.stringify({hash,paths}),id=digest(data);await persist(folder,'transfer-'+id,data);
  return {id,files:names};
}
export async function applyPatch(input:{root:string;runId:string;id:string;recover:boolean},storage=storageRoot()){
  const folder=await vault(input.root,input.runId,storage);
  const p=await object<Patch>(folder,'transfer',input.id);
  const top=scalar(await git(input.root,['rev-parse','--show-toplevel']));
  const file=path.join(folder,'patch-'+p.hash);
  if(digest(await readFile(file))!==p.hash)throw new Error('Патч повреждён.');
  const match=(a:Image|null,b:Image|null)=>!a||!b?a===b:a.hash===b.hash && a.kind===b.kind && (a.mode&0o111)===(b.mode&0o111);
  const images=await Promise.all(p.paths.map(e=>imageAt(top,e.file)));
  if(input.recover && images.every((image,i)=>match(image,p.paths[i].after)))return {applied:true as const};
  const conflicts=p.paths.filter((e,i)=>!match(images[i],e.before));
  if(conflicts.length)throw new Error('Конфликт переноса: '+conflicts.map(e=>e.file).join(', '));
  await git(top,['apply','--check',file]);await git(top,['apply',file]);
  const actual=await Promise.all(p.paths.map(e=>imageAt(top,e.file)));
  if(!actual.every((image,i)=>match(image,p.paths[i].after)))throw new Error('Состояние файлов изменилось после переноса.');
  return {applied:true as const};
}
