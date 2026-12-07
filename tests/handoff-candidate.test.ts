import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp,mkdir,readFile,rename,rm,writeFile,symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { captureCandidate,candidateDiff,saveTaskReport,preparePatch,applyPatch } from '../handoff-candidate.ts';

async function workspace(t:{after(cb:()=>Promise<void>):void}){
  const dir=await mkdtemp(join(tmpdir(),'candidate-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,'main'),storage=join(dir,'store'),runId=randomUUID();
  await mkdir(root);
  return {root,storage,dir,runId};
}
test('content snapshots include new, moved, dirty and binary files and keep reports separate',async t=>{
  const {root,storage,runId}=await workspace(t);
  const scope={root,runId};
  const capture=async()=>(await captureCandidate({...scope,git:false,exclude:['plan.md']},storage)).id;
  await writeFile(join(root,'old'),'old');
  const base=await capture();
  await rename(join(root,'old'),join(root,'new'));await writeFile(join(root,'binary'),Buffer.from([0,2]));
  await writeFile(join(root,'.env'),'private');await writeFile(join(root,'plan.md'),'progress');
  const candidate=await capture();
  const delta=await candidateDiff({...scope,base,candidate},storage);
  assert.deepEqual(delta.files,['binary','new','old']);assert.deepEqual(delta.deleted,['old']);assert.match(delta.diff,/Binary blobs/);assert.match(delta.diff,/\+old/);
  await mkdir(join(root,'coverage'));await writeFile(join(root,'coverage/report.xml'),'<test/>');
  const report=await saveTaskReport({...scope,file:'coverage/report.xml'},storage);
  assert.match(report.hash,/^[a-f0-9]{64}$/);assert.equal(await capture(),candidate);
  let linkedReport = true;
  try { await symlink(join(root, '.env'), join(root, 'report'), 'file'); }
  catch (e: any) {
    if (process.platform === 'win32' && e.code === 'EPERM') linkedReport = false;
    else throw e;
  }
  for (const file of linkedReport ? ['../main/.env', '.env', 'report'] : ['../main/.env', '.env']) {
    await assert.rejects(saveTaskReport({ ...scope, file }, storage));
  }
});
test('binary patch, replay, independent working copies and atomic collision preserve the owner index',async t=>{
  const {root,dir,storage,runId}=await workspace(t);
  const git=(cwd:string,...args:string[])=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim();
  git(root,'init','-qb','main');
  git(root,'config','core.autocrlf','false');
  for(const name of ['old','other','owner','conflict'])await writeFile(join(root,name),name+'\n');
  git(root,'add','.');git(root,'-c','user.name=Test','-c','user.email=t@localhost','commit','-qm','base');
  const sha=git(root,'rev-parse','HEAD');
  const workers=['first','second','empty'].map(name=>join(dir,name));
  for(const path of workers)git(root,'worktree','add','--quiet','--detach',path,sha);
  const [first,second,empty]=workers;
  const scope={root,runId};
  const capture=async()=>(await captureCandidate({...scope,git:true,exclude:[]},storage)).id;
  const prepare=(worker:string)=>preparePatch({...scope,worker,sha,attempt:randomUUID(),exclude:[]},storage);
  const apply=(id:string,recover=false)=>applyPatch({...scope,id,recover},storage);
  const original=await capture();
  await writeFile(join(root,'owner'),'staged');git(root,'add','owner');await writeFile(join(root,'owner'),'unstaged');
  assert.notEqual(await capture(),original);
  const index=git(root,'write-tree');
  await writeFile(join(first,'binary'),Buffer.from([0,242,5]));await rename(join(first,'old'),join(first,'moved'));
  await writeFile(join(second,'other'),'related edit');await writeFile(join(second,'conflict'),'related edit');
  const one=await prepare(first),two=await prepare(second);
  await apply(one.id);await apply(one.id,true);
  assert.deepEqual(await readFile(join(root,'binary')),Buffer.from([0,242,5]));
  await writeFile(join(root,'conflict'),'owner edit');
  await assert.rejects(prepare(second),/Патч не применён\.[\s\S]*conflict/);
  await assert.rejects(apply(two.id),/conflict/);await assert.rejects(apply(two.id,true),/conflict/);
  assert.equal(await readFile(join(root,'other'),'utf8'),'other\n');
  assert.equal((await readFile(join(root,'moved'),'utf8')).replace(/\r\n/g,'\n'),'old\n');
  await assert.rejects(prepare(empty),/Пустой/);assert.equal(git(root,'write-tree'),index);
  assert.equal(await readFile(join(root,'owner'),'utf8'),'unstaged');assert.equal(git(root,'rev-parse','HEAD'),sha);

  // Branch drift detection when expected branch is supplied.
  assert.ok((await captureCandidate({ ...scope, git: true, branch: 'main', exclude: ['plan.md'] }, storage)).id);
  git(root, 'checkout', '-qb', 'other-branch');
  await assert.rejects(
    captureCandidate({ ...scope, git: true, branch: 'main', exclude: ['plan.md'] }, storage),
    /Ветка репозитория изменилась: ожидалась «main», текущая «other-branch»/,
  );
  git(root, 'checkout', '-q', 'main');
});
