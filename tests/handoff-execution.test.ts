import { randomUUID } from 'node:crypto';
import { applyPatch, captureCandidate, commitCandidate, preparePatch, type Proof } from '../handoff-candidate.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareGroup,nextGroup,reserveGroup } from '../handoff-execution.ts';
import { checkpointGroup } from '../handoff-checkpoint.ts';
import type { Manifest } from '../handoff-plan-model.ts';
import { resolveSettings } from '../handoff-settings.ts';
import { createFakePluginHost,makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';

const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{parallel:4});
function plan():Manifest {
  return {entry:'plans/one.md',version:'v',format:'test',verification:'check',documents:[{path:'plans/one.md',text:'plan'}],
    tasks:[1,2,3,4].map(id=>({id,source:'plan.md',phase:1,title:'Task '+id,detail:'Edit file '+id,kind:'code',files:['src/f'+id],done:false,dependsOn:[]}))};
}
test('scheduler respects formats, limits, completed dependencies, overlap and sequential fallback',()=>{
  for(const entry of ['plans/full.md','PLAN.md','plans/ultra/index.md','FIX_PLAN.md']){
    for(const limit of [1,2,3,4] as const){
      const m={...plan(),entry};
      assert.equal(nextGroup(m,{...settings,parallel:limit},false).ids.length,/index|FIX/.test(entry)?1:limit);
      assert.equal(nextGroup(m,{...settings,git:false},false).ids.length,1);
    }
  }
  const m=plan();m.tasks[1].files=['src/f1/sub'];m.tasks[2].dependsOn=[1];
  assert.deepEqual(nextGroup(m,settings,false).ids,[1,4]);m.tasks[0].done=true;
  assert.deepEqual(nextGroup(m,settings,false).ids,[2,3,4]);
  m.tasks[1].dependsOn=[99];assert.ok(nextGroup(m,settings,false).sequential);
  m.tasks[1].dependsOn=[3];m.tasks[2].dependsOn=[2];assert.ok(nextGroup(m,settings,false).sequential);
});
test('checkpoint preserves foreign staged, unstaged and untracked files and workers start at the verified SHA',async t=>{
  const root=await mkdtemp(join(tmpdir(),'handoff-group-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(cwd:string,...args:string[])=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim();
  git(root,'init','-qb','main');git(root,'config','user.name','Test');git(root,'config','user.email','test@localhost');
  await writeFile(join(root,'base'),'base');git(root,'add','base');git(root,'commit','-qm','base');
  git(root,'config','core.autocrlf','true');
  const sub=join(root,'part');await mkdir(sub);
  await writeFile(join(sub,'plan.md'),'ours\r\n');
  const docs=[{path:'plan.md',text:'ours\r\n'}],prepare=()=>checkpointGroup({root:sub,branch:'main',docs});
  await writeFile(join(root,'other'),'outside');await assert.rejects(prepare,/other/);
  git(root,'add','other');await assert.rejects(prepare,/other/);assert.equal(git(root,'show',':other'),'outside');
  git(root,'commit','-qm','other');await writeFile(join(root,'base'),'changed');await assert.rejects(prepare,/base/);
  await writeFile(join(root,'base'),'base');await writeFile(join(sub,'plan.md'),'mixed');git(sub,'add','plan.md');
  await writeFile(join(sub,'plan.md'),'ours\r\n');await assert.rejects(prepare,/staged/);
  git(sub,'add','plan.md');const {sha}=await prepare();assert.equal(sha,git(root,'rev-parse','HEAD'));assert.equal(git(root,'status','--porcelain'),'');
  assert.equal((await prepare()).sha,sha);
  for(const id of [1,2]){
    const dir=await mkdtemp(join(tmpdir(),'handoff-copy-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    git(root,'worktree','add','-q','--detach',dir,sha);
    await writeFile(join(dir,'part','file'+id),'worker result '+id);
    git(dir,'add','-A');assert.equal(git(dir,'diff','--cached','--name-only'),'part/file'+id);
    assert.equal(git(dir,'rev-parse','HEAD'),sha);assert.equal(await readFile(join(dir,'part/plan.md'),'utf8'),'ours\r\n');
  }
});
test('next parallel group uses the proven previous work while preserving HEAD and unrelated edits',async t=>{
  const root=await mkdtemp(join(tmpdir(),'two-groups-')),storage=await mkdtemp(join(tmpdir(),'two-vault-'));
  t.after(async()=>{for(const p of [root,storage])await rm(p,{recursive:true,force:true});});
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8'});
  git('init','-qb','main');git('config','user.name','Test');git('config','user.email','t@localhost');git('config','core.autocrlf','true');
  await writeFile(join(root,'code.txt'),'one\r\n');git('add','.');git('commit','-qm','base');
  const docs=[{path:'plan.md',text:'[ ] first\r\n'}];
  await writeFile(join(root,'plan.md'),docs[0].text);
  const first=await checkpointGroup({root,docs,branch:'main'});
  const runId=randomUUID();
  const snapshot=async()=>(await captureCandidate({root,runId,git:true,exclude:['plan.md']},storage)).id;
  const base=await snapshot();
  await writeFile(join(root,'code.txt'),'two\r\n');
  const proof=[{diff:git('diff','--','code.txt')}];
  const accepted={runId,base,candidate:await snapshot(),proof};
  docs[0].text='[x] first\r\n';await writeFile(join(root,'plan.md'),docs[0].text);
  const prepare=()=>checkpointGroup({root,branch:'main',docs,accepted},storage);
  const next=await prepare();
  assert.equal(git('show',next.sha+':code.txt'),'two\n');
  assert.equal(git('show',next.sha+':plan.md'),'[x] first\n');
  assert.equal(git('rev-parse','HEAD').trim(),first.sha);assert.equal(git('show',':code.txt'),'one\n');
  // A planned owner commit can include all or only part of the accepted work.
  await writeFile(join(root,'owner-note'),'committed independently');
  git('add','code.txt','owner-note');git('commit','-qm','first group');
  const owner=git('rev-parse','HEAD').trim();
  accepted.candidate=await snapshot();
  const committed=await prepare();
  assert.equal(git('show',committed.sha+':code.txt'),'two\n');
  assert.equal(git('show',committed.sha+':owner-note'),'committed independently');
  await writeFile(join(root,'code.txt'),'three\r\n');
  proof.push({diff:git('diff','--','code.txt')});
  accepted.candidate=await snapshot();
  const mixed=await prepare();
  assert.equal(git('show',mixed.sha+':code.txt'),'three\n');
  assert.equal(git('rev-parse',mixed.sha+'^').trim(),owner);
  assert.equal(git('rev-parse','HEAD').trim(),owner);
  assert.equal(git('show',':code.txt'),'two\n');
  // Both edits cancel relative to the original tree, but differ from the owner's commit.
  git('add','code.txt');git('commit','-qm','second group');
  await writeFile(join(root,'code.txt'),'one\r\n');
  proof.push({diff:git('diff','--','code.txt')});accepted.candidate=await snapshot();
  const reverted=await prepare();assert.equal(git('show',reverted.sha+':code.txt'),'one\n');
  assert.equal(git('show','HEAD:code.txt'),'three\n');
  await writeFile(join(root,'new-file'),'temporary');git('add','new-file');
  proof.push({diff:git('diff','--cached','--','new-file')});git('commit','-qm','new file');
  await rm(join(root,'new-file'));proof.push({diff:git('diff','--','new-file')});accepted.candidate=await snapshot();
  assert.equal(git('ls-tree',(await prepare()).sha,'--','new-file'),'');
  assert.equal(git('show','HEAD:new-file'),'temporary');
  await writeFile(join(root,'other'),'owner');
  await assert.rejects(prepare,/приёмки/);
  accepted.candidate=await snapshot();
  await assert.rejects(prepare,/неподтверждённые/);
  assert.equal(await readFile(join(root,'other'),'utf8'),'owner');
  await rm(join(root,'other'));accepted.candidate=await snapshot();
  const commit=()=>commitCandidate({root,branch:'main',...accepted},storage);
  const result=await commit();assert.equal(result.status,'committed');
  assert.deepEqual(git('diff','--name-only','HEAD^','HEAD').trim().split('\n'),['code.txt','new-file']);
  assert.equal(git('show','HEAD:owner-note'),'committed independently');
  assert.deepEqual(await commit(),result);
});

for (const parallel of [true, false]) test('replay edits to a file introduced by the owner in '+(parallel?'a worker copy':'the main checkout'), async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-owner-base-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const root = join(dir, 'project'), worker = join(dir, 'worker'), storage = join(dir, 'storage');
  await mkdir(root);
  const git = (...args:string[]) => execFileSync('git', ['-C',root,...args], {encoding:'utf8'}).trimEnd();
  git('init','-qb','main');
  git('config','user.name','Test');
  git('config','user.email','t@localhost');
  await writeFile(join(root,'first'), 'base\n');
  git('add','first');
  git('commit','-qm','base');
  const scope = {root, runId:randomUUID()};
  const snapshot = async () => (await captureCandidate({...scope,git:true,exclude:[]}, storage)).id;
  const base = await snapshot();
  await writeFile(join(root,'first'), 'task one\n');
  const diff = (file:string) => execFileSync('git',['-C',root,'diff','--',file],{encoding:'utf8'});
  const proof:Proof = [{diff:diff('first')}];
  await writeFile(join(root,'notes'), 'owner text\n');
  git('add','first','notes');
  git('commit','-qm','owner checkpoint');
  const owner = git('rev-parse','HEAD');
  const start = await snapshot();
  const checkpoint = async () => checkpointGroup({root,docs:[],branch:'main',accepted:{...scope,base,candidate:await snapshot(),proof}}, storage);
  if (parallel) {
    const {sha} = await checkpoint();
    git('worktree','add','-q','--detach',worker,sha);
    await writeFile(join(worker,'notes'),'task two\n');
    const patch = await preparePatch({...scope,worker,sha,attempt:randomUUID(),exclude:[]}, storage);
    await applyPatch({...scope,id:patch.id,recover:false},storage);
    proof.push({transfer:patch.id});
  } else {
    await writeFile(join(root,'notes'),'task two\n');
    proof.push({diff:diff('notes'),snapshot:start});
  }
  assert.equal(git('show',(await checkpoint()).sha+':notes'),'task two');
  assert.equal(git('rev-parse','HEAD'),owner);
  await writeFile(join(root,'notes'),'unconfirmed edit\n');
  await assert.rejects(checkpoint, /неподтверждённые/);
  const commit = async () => commitCandidate({...scope,branch:'main',base,candidate:await snapshot(),proof},storage);
  await assert.rejects(commit,/не подтверждена/);
  await writeFile(join(root,'notes'),'task two\n');
  assert.equal((await commit()).status,'committed');
  assert.equal(git('rev-parse','HEAD^'),owner);
  assert.equal(git('diff','--name-only','HEAD^','HEAD'),'notes');
  assert.equal(git('show','HEAD:notes'),'task two');
});

for (const refusal of ['environment error', 'BB preflight refusal', 'delayed attachment then BB preflight refusal'] as const) test(`partial spawn preserves active workers and cancels unstarted siblings after ${refusal}`,async t=>{
  let h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  let store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const run=store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'env',branch:'main',settings,request:'build',contextRefs:[],constraints:[],messageId:'r'});
  const m=plan();
  const ready=store.transition({runId:run.id,phase:run.phase,revision:1,eventId:'p',decision:'plan',basis:'ok'},{phase:'plan_ready',planVersion:m.version},undefined,{checkout:'/project',artifact:'/project/plan.md',exists:false});
  const c={root:'/project',settings,brief:'test',checkpoint:async()=> 'sha'};
  reserveGroup(store,ready,m,c,await prepareGroup(store,ready,m,c),true);
  const copies:any[]=[];
  function env(i:number) {return {id:'env-'+i,projectId:'p',hostId:'host',environmentProviderId:'aif-chat-worktree',
    environmentProviderSelection:{inputs:copies[i-1]},status:i===2?'error':'ready'};}
  let child=makeThreadResponse({id:'c1',parentThreadId:'owner',projectId:'p',environmentId:'env-1',providerId:'codex',status:'active'});
  const stopped:string[]=[];
  let firstPrompt='';
  const delayed=refusal.startsWith('delayed');
  function stubs(){
    h.harness.sdk.stub('threads.spawn',({environment,prompt}:{environment:{inputs:unknown};prompt:string})=>{
      copies.push(environment.inputs);
      if(copies.length===2){
        if(refusal!=='environment error')throw Object.assign(new Error('HTTP 400: unknown environment provider'),{
          name:'BbHttpError',status:400,code:'invalid_request',
        });
        throw new Error('provision failed');
      }
      firstPrompt=prompt;
      return delayed ? {...child,environmentId:null,status:'pending'} : child;
    });
    h.harness.sdk.stub('environments.get',()=>env(1));
    h.harness.sdk.stub('environments.list',()=>refusal!=='environment error'?[env(1)]:[env(1),env(2)]);
    h.harness.sdk.stub('threads.childSummary',()=>({nonDeletedChildCount:1}));
    h.harness.sdk.stub('threads.list',({archived}:{archived:boolean})=>archived?[]:[child]);
    h.harness.sdk.stub('threads.get',()=>child);
    h.harness.sdk.stub('threads.events.list',()=>delayed?[{seq:1,type:'client/turn/requested',scope:{kind:'thread'},data:{
      requestId:'first',input:[{type:'text',text:firstPrompt}],execution:{model:'test',reasoningLevel:null}}}]:[]);
    h.harness.sdk.stub('threads.queuedMessages.list',()=>[]);
    h.harness.sdk.stub('threads.stop',({threadId}:{threadId:string})=>{
      stopped.push(threadId);
      child=makeThreadResponse({...child,status:'idle',runtime:{displayStatus:'idle'}});
      return {ok:true};
    });
  }
  stubs();await new HandoffRuntime(store,h.bb).sweep();
  assert.equal(copies.length,delayed?1:2);
  h=await h.harness.lifecycle.reload(plugin);stubs();store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const runtime=new HandoffRuntime(store,h.bb);
  await runtime.sweep();assert.equal(copies.length,2);
  assert.deepEqual(store.db.prepare('SELECT state FROM handoff_attempts ORDER BY rowid').all().map(row=>(row as {state:string}).state),['sent','failed','cancelled','cancelled']);
  assert.deepEqual((await prepareGroup(store,store.get(run.id),m,c)).ids,[1]);
  assert.deepEqual(stopped,[]);
  await runtime.stop(run.id);
  assert.deepEqual(stopped,['c1']);
  assert.equal(store.get(run.id).phase,'stopped');
});
