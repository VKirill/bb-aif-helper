import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, readdir, realpath, readlink, lstat, link, unlink, rename, rm } from 'node:fs/promises';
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
export type SnapshotInput={root:string;runId:string;git:boolean;exclude:string[];branch?:string|null};
type Patch={hash:string;ownerHead?:string;paths:{file:string;before:Image|null;after:Image|null}[]};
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
export async function releaseCandidateFiles(input:{root:string;runId:string},storage=storageRoot()) {
  if(!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(input.runId))throw new Error('Некорректный ID Run.');
  const folder=path.join(storage,digest(await realpath(input.root)),input.runId);
  await rm(folder,{recursive:true,force:true});
  return {released:true as const};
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
  if(input.git && input.branch){
    const current=scalar(await git(root,['symbolic-ref','--quiet','--short','HEAD']).catch(()=>Buffer.from('')));
    if(current!==input.branch){
      throw new Error(`Ветка репозитория изменилась: ожидалась «${input.branch}», текущая «${current||'detached HEAD'}».`);
    }
  }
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
    try {await git(top,['apply','--cached','--check',patchFile],idx);}
    catch(error){
      const stderr=(error as {stderr?:Buffer}).stderr?.toString().trim();
      if(!stderr)throw error;
      throw new Error('Проверка переноса остановлена. Патч не применён. '+stderr,{cause:error});
    }
    await git(top,['apply','--cached',patchFile],idx);
    for(const item of paths){
      const meta=(await git(top,['ls-files','--stage','-z','--',item.file],idx)).toString().split('\t')[0];
      if(!meta)continue;
      const [mode,blob]=meta.split(' ');
      if(!['120000','100644','100755'].includes(mode))throw new Error('Неподдерживаемый тип объекта Git.');
      const bytes=await git(top,mode==='120000'?['cat-file','blob',blob]:['cat-file','--filters','--path='+item.file,blob],idx);
      item.after={kind:mode==='120000'?'link':'file',mode:mode==='120000'?0o777:parseInt(mode,8)&0o777,hash:digest(bytes)};
    }
  } finally {await unlink(idx).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  // A worker checkpoint may be a detached child of the owner's branch.
  const ownerHead=scalar(await git(top,['merge-base',input.sha,'HEAD']));
  const data=JSON.stringify({hash,paths,ownerHead}),id=digest(data);await persist(folder,'transfer-'+id,data);
  return {id,files:names};
}
export async function applyPatch(input:{root:string;runId:string;id:string;recover:boolean},storage=storageRoot()){
  const folder=await vault(input.root,input.runId,storage);
  const p=await object<Patch>(folder,'transfer',input.id);
  const top=scalar(await git(input.root,['rev-parse','--show-toplevel']));
  const file=path.join(folder,'patch-'+p.hash);
  if(digest(await readFile(file))!==p.hash)throw new Error('Патч повреждён.');
  const match=(a:Image|null,b:Image|null)=>!a||!b?a===b:a.hash===b.hash && a.kind===b.kind && (process.platform==='win32'||(a.mode&0o111)===(b.mode&0o111));
  const images=await Promise.all(p.paths.map(e=>imageAt(top,e.file)));
  if(input.recover && images.every((image,i)=>match(image,p.paths[i].after)))return {applied:true as const};
  const conflicts=p.paths.filter((e,i)=>!match(images[i],e.before));
  if(conflicts.length)throw new Error('Конфликт переноса: '+conflicts.map(e=>e.file).join(', '));
  await git(top,['apply','--check',file]);await git(top,['apply',file]);
  const actual=await Promise.all(p.paths.map(e=>imageAt(top,e.file)));
  if(!actual.every((image,i)=>match(image,p.paths[i].after)))throw new Error('Состояние файлов изменилось после переноса.');
  return {applied:true as const};
}

export type Proof = (({diff:string} | {transfer:string} | {before:string; after:string}) & {snapshot?:string})[];

export async function proofTree({root,runId,base,proof}:{root:string;runId:string;base:string;proof:Proof},current:string,index:string,storage=storageRoot()) {
  const folder=await vault(root,runId,storage);
  const {head}=await object<Snapshot>(folder,'snapshot',base);
  if(!head)throw new Error('В исходном снимке выполнения отсутствует Git HEAD.');
  const top=scalar(await git(root,['rev-parse','--show-toplevel']));
  const prefix=scalar(await git(root,['rev-parse','--show-prefix']));
  await git(top,['merge-base','--is-ancestor',head,current]);
  await git(top,['read-tree',head],index);
  let ownerHead=head;
  const touched=new Set<string>();
  const changed=['--no-renames','--name-only','-z'];

  // Bring committed owner changes into the replay before the worker that saw them.
  // Keep the accepted overlay on paths where the ledger still differs from the owner.
  async function advanceOwner(next:string) {
    if(next===ownerHead)return;
    await git(top,['merge-base','--is-ancestor',ownerHead,next]);
    const changes=await git(top,['diff',...changed,ownerHead,next]);
    const restore=changes.toString().split('\0').filter(file=>file && !touched.has(file));
    if(restore.length){
      const list=index+'.paths';
      await writeFile(list,restore.join('\0')+'\0',{flag:'wx'});
      try{await git(top,['restore','--staged','--source='+next,'--pathspec-from-file='+list,'--pathspec-file-nul'],index);}
      finally{await unlink(list);}
    }
    const pending=new Set((await git(top,['diff','--cached',...changed,next],index)).toString().split('\0'));
    for(const file of touched)if(!pending.has(file))touched.delete(file);
    ownerHead=next;
  }

  for(const source of proof){
    if('before' in source){
      const prev=await object<Snapshot>(folder,'snapshot',source.before);
      const next=await object<Snapshot>(folder,'snapshot',source.after);
      const observedHead=prev.head??undefined;
      if(observedHead)await advanceOwner(observedHead);
      const previous=ownerHead!==current?scalar(await git(top,['write-tree'],index)):null;
      const beforeMap=new Map(prev.entries.map(e=>[e.file,e.image]));
      const afterMap=new Map(next.entries.map(e=>[e.file,e.image]));
      for(const file of new Set([...beforeMap.keys(),...afterMap.keys()])){
        const prevImg=beforeMap.get(file)??null, nextImg=afterMap.get(file)??null;
        if(JSON.stringify(prevImg)===JSON.stringify(nextImg))continue;
        safeFile(root,file);
        const repoPath=prefix+file;
        if(!nextImg){
          await git(top,['rm','--cached','--ignore-unmatch','--',repoPath],index);
        }else{
          const blobPath=path.join(folder,'blob-'+nextImg.hash);
          const bytes=await readFile(blobPath);
          if(digest(bytes)!==nextImg.hash)throw new Error('Снимок файла кодера повреждён: '+file);
          const gitMode=nextImg.kind==='link'?'120000':(nextImg.mode&0o111)?'100755':'100644';
          const hashArgs=nextImg.kind==='link'?['hash-object','-w','--',blobPath]:['hash-object','-w','--path='+repoPath,'--',blobPath];
          const oid=scalar(await git(top,hashArgs));
          await git(top,['update-index','--add','--cacheinfo',`${gitMode},${oid},${repoPath}`],index);
        }
      }
      if(previous){
        const files=await git(top,['diff','--cached',...changed,previous],index);
        for(const file of files.toString().split('\0'))if(file)touched.add(file);
      }
      continue;
    }
    let patch:string, observedHead:string|undefined;
    if('transfer' in source){
      const transfer=await object<Patch>(folder,'transfer',source.transfer);
      observedHead=transfer.ownerHead;
      patch=path.join(folder,'patch-'+transfer.hash);
      if(digest(await readFile(patch))!==transfer.hash)throw new Error('Патч исполнителя повреждён.');
    }else{
      const name='turn-diff-'+digest(source.diff);
      await persist(folder,name,source.diff);patch=path.join(folder,name);
    }
    if(!observedHead && source.snapshot && source.snapshot!==base){
      observedHead=(await object<Snapshot>(folder,'snapshot',source.snapshot)).head??undefined;
    }
    if(observedHead)await advanceOwner(observedHead);
    const previous=ownerHead!==current?scalar(await git(top,['write-tree'],index)):null;
    try{await git(top,['apply','--cached',patch],index);}
    catch{throw new Error('Не удалось подтвердить состав коммита по патчу кодера.');}
    if(previous){
      const files=await git(top,['diff','--cached',...changed,previous],index);
      for(const file of files.toString().split('\0'))if(file)touched.add(file);
    }
  }
  await advanceOwner(current);
}

// The persisted commit object identifies an acknowledged commit even if the host reply was lost.
export async function commitCandidate(input:{root:string;runId:string;branch:string;base:string;candidate:string;proof:Proof},storage=storageRoot()){
  const root=await realpath(input.root),folder=await vault(root,input.runId,storage);
  const base=await object<Snapshot>(folder,'snapshot',input.base);
  const end=await object<Snapshot>(folder,'snapshot',input.candidate);
  if(!end.head||!base.head)throw new Error('В снимке отсутствует Git HEAD.');
  const ref='refs/heads/'+input.branch;
  if(scalar(await git(root,['symbolic-ref','HEAD']))!==ref)throw new Error('Ветка Run изменилась.');
  const head=()=>git(root,['rev-parse','HEAD']).then(scalar);
  const receipt=path.join(folder,'commit-'+input.candidate);
  const indexFile=scalar(await git(root,['rev-parse','--path-format=absolute','--git-path','index']));
  const temporary=indexFile+'.handoff-'+input.runId+'-'+input.candidate;
  const lock=indexFile+'.lock';
  const dirty=new Set([...(base.staged??[]),...(end.staged??[])].map(s=>s.file));
  const before=new Map(base.entries.map(e=>[e.file,e.image])),after=new Map(end.entries.map(e=>[e.file,e.image]));
  const paths=new Set([...before.keys(),...after.keys()]);
  for(const file of paths)if(JSON.stringify(before.get(file))===JSON.stringify(after.get(file)))paths.delete(file);
  const diffPaths=['--name-only','--relative','--no-renames','-z'];
  const verifyFiles=async()=>{
    for(const f of paths)if(JSON.stringify(await imageAt(root,f))!==JSON.stringify(after.get(f)??null))throw new Error('Файл изменился после Review: '+f);
  };
  let saved:{sha:string;indexHash:string;nextHash:string}|null=null;
  try{saved=JSON.parse(await readFile(receipt,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  if(!saved){
    const snapshot=await captureCandidate({root,runId:input.runId,git:true,exclude:end.excluded},storage);
    if(snapshot.id!==input.candidate)throw new Error('Рабочая копия изменилась перед коммитом.');
    if(!paths.size && JSON.stringify(base.staged)!==JSON.stringify(end.staged))throw new Error('Неоднозначные изменения в индексе.');
    const idx=path.join(folder,'build-'+randomUUID());
    try{
      const top=scalar(await git(root,['rev-parse','--show-toplevel']));
      const prefix=(await git(root,['rev-parse','--show-prefix'])).toString().replace(/\r?\n$/,'');
      await proofTree(input,end.head,idx,storage);
      const provenTree=scalar(await git(root,['write-tree'],idx));
      const remaining=(await git(root,['diff','--cached',...diffPaths,end.head,'--','.'],idx)).toString().split('\0').filter(Boolean);
      for(const file of remaining)paths.add(file);
      await git(root,['read-tree',end.head],idx);
      for(const file of paths){
        if(dirty.has(file))throw new Error('Путь содержит staged-правки: '+file);
        const initial=before.get(file);
        const entry=scalar(await git(root,['ls-tree','-z',base.head,'--',file])).split('\t')[0].split(' ');
        const mode=(i:Image)=>i.kind==='link'?'120000':(i.mode&0o111)?'100755':'100644';
        const blobId=async(image:Image,write:boolean)=>{
          const blobFile=path.join(folder,'blob-'+image.hash);
          if(digest(await readFile(blobFile))!==image.hash)throw new Error('Снимок повреждён.');
          return scalar(await git(top,['hash-object',...(write?['-w']:[]),image.kind==='link'?'--no-filters':'--path='+prefix+file,blobFile]));
        };
        if(initial?(!entry[2]||mode(initial)!==entry[0]||await blobId(initial,false)!==entry[2]):!!entry[2])
          throw new Error('Путь содержал постороннюю правку до задачи: '+file);
        const next=after.get(file);
        if(next){
          const oid=await blobId(next,true);
          await git(top,['update-index','--add','--cacheinfo',mode(next),oid,prefix+file],idx);
        }else await git(root,['update-index','--force-remove','--',file],idx);
      }
      const tree=scalar(await git(root,['write-tree'],idx));
      if(provenTree!==tree)throw new Error('Часть изменений не подтверждена журналом исполнителей.');
      if(!remaining.length)return {status:'no_changes' as const,sha:null};

      const sha=scalar(await git(root,['commit-tree',tree,'-p',end.head,'-m','feat: complete Handoff '+input.runId,'-m','Candidate: '+input.candidate]));
      const original=await readFile(indexFile);
      const nextIdx=idx+'-next';
      try{
        await writeFile(nextIdx,original,{flag:'wx',mode:0o600});
        await git(root,['restore','--staged','--source='+sha,'--',...remaining],nextIdx);
        const nextBytes=await readFile(nextIdx),nextHash=digest(nextBytes);
        await persist(folder,'index-'+nextHash,nextBytes);
        await persist(folder,'commit-'+input.candidate,JSON.stringify({sha,indexHash:digest(original),nextHash}));
      }finally{await unlink(nextIdx).catch(e=>{if(e.code!=='ENOENT')throw e;});}
      saved=JSON.parse(await readFile(receipt,'utf8'));
    }finally{await unlink(idx).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  }
  if(!saved)throw new Error('Нет записи подготовленного коммита.');
  const sha=saved.sha,current=await head();
  const committed=await git(root,['diff',...diffPaths,end.head,sha,'--','.']);
  for(const file of committed.toString().split('\0'))if(file)paths.add(file);
  await verifyFiles();
  if(current!==end.head && current!==sha)throw new Error('HEAD изменился после Review.');
  if(current===sha && digest(await readFile(indexFile))===saved.nextHash)return {status:'committed' as const,sha};
  const bytes=await readFile(path.join(folder,'index-'+saved.nextHash));
  if(digest(bytes)!==saved.nextHash)throw new Error('Нарушена целостность подготовленного индекса.');
  try{await writeFile(temporary,bytes,{flag:'wx',mode:0o600});}
  catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||digest(await readFile(temporary))!==saved.nextHash)throw e;}
  try{await link(temporary,lock);}
  catch(e){
    if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;
    const [own,actual]=await Promise.all([lstat(temporary),lstat(lock)]);
    if(own.ino!==actual.ino||own.dev!==actual.dev)throw new Error('Индекс занят другой операцией Git.');
  }
  let promoted=false;
  try{
    if(digest(await readFile(indexFile))!==saved.indexHash || scalar(await git(root,['symbolic-ref','HEAD']))!==ref)throw new Error('Индекс или ветка изменились после подготовки.');
    await verifyFiles();
    if(current!==sha)await git(root,['update-ref',ref,sha,end.head]);
    await rename(lock,indexFile);promoted=true;
  }finally{if(!promoted)await unlink(lock);await unlink(temporary);}
  return {status:'committed' as const,sha};
}
