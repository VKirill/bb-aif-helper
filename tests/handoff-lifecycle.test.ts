import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureCandidate,commitCandidate,releaseCandidateFiles,candidateDiff } from '../handoff-candidate.ts';
import { handoffReviewReply,reviewVerdict,savedCommitOutcome,HandoffReview,type Finding } from '../handoff-review.ts';
import { HandoffStore } from '../handoff-store.ts';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { resolveSettings } from '../handoff-settings.ts';
import type { Manifest } from '../handoff-plan-model.ts';

test('Review decisions depend on a terminal gate, mandatory evidence and round limits',()=>{
  const judge=(status:string,round:number,limit:number,extra='',id='F',role='review',unclear=false)=>{
    const data={schema_version:1,gate:role,status,blocking:status==='fail',blockers:status==='fail'?[{id,severity:'error',summary:'Дефект'}]:[],affected_files:[]};
    return reviewVerdict(handoffReviewReply({output:'```aif-gate-result\n'+JSON.stringify(data)+'\n```'+extra}),[{id,mandatory:true} as Finding],
      unclear?[{id,verdict:'drop',severity:'unchanged',assessment:'UNCLEAR',basisFiles:['app.js'],reason:'Нет данных',evidence:'app.js'}]:[],round,limit).decision;
  };
  for(const limit of [1,3]){
    assert.equal(judge('pass',1,limit),'accepted');
    assert.equal(judge('warn',1,limit),limit===1?'accepted':'rework_requested');assert.equal(judge('warn',limit,limit),'accepted');
    assert.equal(judge('fail',1,limit),limit===1?'manual_review_required':'rework_requested');
    assert.equal(judge('pass',limit,limit,'','F','review',true),'manual_review_required');
    for(const args of [['fail','','review-validation-failed','review'],['pass','\nmore','F','review'],['fail','','F','security'],['broken','','F','review']])
      assert.equal(judge(args[0],1,limit,args[1],args[2],args[3]),'incomplete');
  }
});
test('Enter and automatic control give no implicit commit permission',()=>{
  for(const task of [null,{executionOwner:'ai'},{executionOwner:'human',autoQueueCommitStatus:'pending'}])assert.equal(savedCommitOutcome(task,true)?.status,'not_required');
  const task={executionOwner:'ai',autoQueueCommitStatus:'pending'};
  assert.equal(savedCommitOutcome(task,false)?.status,'not_applicable');assert.equal(savedCommitOutcome(task,true),null);
  const sha='1'.repeat(40);assert.deepEqual(savedCommitOutcome({...task,autoQueueCommitStatus:'committed',commitSha:sha},true),{status:'committed',sha});
  assert.equal(savedCommitOutcome({...task,autoQueueCommitStatus:'no_changes'},true)?.status,'no_changes');
});
test('explicit local commit preserves foreign stage, rejects overlapping changes and recognizes its commit after lost reply',async t=>{
  const root=await mkdtemp(join(tmpdir(),'handoff-commit-')),storage=await mkdtemp(join(tmpdir(),'handoff-commit-store-'));
  t.after(async()=>{for(const dir of [root,storage])await rm(dir,{recursive:true,force:true});});
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  git('init','-qb','main');git('config','user.name','Test');git('config','user.email','t@localhost');
  git('config','core.autocrlf','true');
  for(const f of ['app','owner','shared'])await writeFile(join(root,f),f==='app'?'base\r\n':'base');git('add','.');git('commit','-qm','base');
  await writeFile(join(root,'owner'),'staged');git('add','owner');await writeFile(join(root,'owner'),'working');
  await writeFile(join(root,'shared'),'owner edit');
  const scope={root,runId:randomUUID()},snap=async()=>(await captureCandidate({...scope,git:true,exclude:[]},storage)).id;
  const proof:{diff:string}[]=[];
  const base=await snap(),commit=(candidate:string)=>commitCandidate({...scope,branch:'main',base,candidate,proof},storage);
  assert.equal((await commit(base)).status,'no_changes');
  await writeFile(join(root,'shared'),'owner plus coder');const invalid=await snap();await assert.rejects(commit(invalid),/постороннюю/);
  await writeFile(join(root,'shared'),'owner edit');await writeFile(join(root,'app'),'done\r\n');await writeFile(join(root,'extra'),'new');
  const candidate=await snap();await assert.rejects(commit(candidate),/не подтверждена/);
  const index=join(storage,'proof.index');
  const isolated=(...args:string[])=>execFileSync('git',['-C',root,...args],{env:{...process.env,GIT_INDEX_FILE:index},encoding:'utf8'});
  isolated('read-tree','HEAD');isolated('add','--','extra','app');proof.push({diff:isolated('diff','--cached','--binary','HEAD')});
  await assert.rejects(commitCandidate({...scope,base,candidate,proof,branch:'other'},storage),/Ветка/);
  const receipt=await commit(candidate);assert.equal(receipt.sha,git('rev-parse','HEAD'));assert.deepEqual(await commit(candidate),receipt);
  assert.equal(git('rev-list','--count','HEAD'),'2');assert.equal(git('show','HEAD:app'),'done');assert.equal(git('show','HEAD:extra'),'new');
  assert.equal(git('show',':owner'),'staged');assert.equal(await readFile(join(root,'owner'),'utf8'),'working');assert.equal(git('show','HEAD:owner'),'base');
});
for(const sub of ['', 'nested'])test('final commit includes only remaining work after owner commit in '+(sub||'root'),async t=>{
  const repo=await mkdtemp(join(tmpdir(),'handoff-final-')),storage=await mkdtemp(join(tmpdir(),'handoff-store-'));
  t.after(async()=>{for(const dir of [repo,storage])await rm(dir,{recursive:true,force:true});});
  const root=join(repo,sub);await mkdir(root,{recursive:true});
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args],{encoding:'utf8'});
  git('init','-qb','main',repo);git('config','user.name','Test');git('config','user.email','t@localhost');
  for(const name of ['a','b'])await writeFile(join(root,name),'original\n');
  git('add','.');git('commit','-qm','base');
  const scope={root,runId:randomUUID()},snap=async()=>(await captureCandidate({...scope,git:true,exclude:[]},storage)).id;
  const base=await snap(),proof:{diff:string}[]=[];
  await writeFile(join(root,'a'),'first\n');proof.push({diff:git('diff')});git('commit','-qam','owner');
  const parent=git('rev-parse','HEAD');
  const commit=async()=>commitCandidate({...scope,branch:'main',base,candidate:await snap(),proof},storage);
  assert.equal((await commit()).status,'no_changes');
  await writeFile(join(root,'b'),'second\n');proof.push({diff:git('diff')});
  assert.equal((await commit()).status,'committed');
  assert.equal(git('rev-parse','HEAD^'),parent);
  assert.equal(git('diff','--relative','--name-only','HEAD^','HEAD'),'b\n');
  assert.equal(git('status','--porcelain'),'');
});

test('done is terminal, explicit review restart and owner changes reserve the same task and start fresh counters',async t=>{
  let h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat']});t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  let store=new HandoffStore(h.bb.storage.database(),h.bb.log),review=new HandoffReview(store,h.bb);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{git:false});
  const m:Manifest={entry:'PLAN.md',version:'v',format:'x',documents:[{path:'PLAN.md',text:'[x]'}],verification:'check',
    tasks:[{id:1,title:'app',source:'PLAN.md',detail:'fix',done:true,dependsOn:[],phase:1,files:['app'],kind:'code'}]};
  const c={root:'/p',settings,brief:{},read:async()=>m,capture:async()=>'candidate',write:async()=>m,diff:async()=>({diff:'',files:[]}),patch:async()=>({id:''}),apply:async()=>{},terminalCommit:async()=>({status:'not_required' as const,sha:null})};
  for(const action of ['approve_done','request_changes','restart'] as const){
    const r=store.start({threadId:action,projectId:'p',environmentId:'e',hostId:'h',branch:null,settings,request:'app',messageId:'r',contextRefs:[],constraints:[]});
    const get=()=>store.get(r.id);store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(r.id);
    store.transition({runId:r.id,revision:1,phase:'grilling',eventId:'prepared',decision:'fixture',basis:'review'},{phase:'review',taskId:'1',candidate:'candidate',planVersion:'v',verifyRound:1,reviewRound:2},
      undefined,{checkout:'/p/'+action,artifact:'/plan/'+action,exists:false});
    if(action==='restart')review.save(get(),'manual',String(get().revision),{reason:'blocker'});
    else{
      review.save(get(),'accepting','candidate',{base:'base',candidate:'candidate',key:'review',reason:'Review принят.',sources:[],warnings:[]});
      await assert.rejects(review.advance(get(),{...c,terminalCommit:async()=>{throw new Error('disk failure');}}),/disk failure/);
      assert.equal(get().phase,'review');
      h=await h.harness.lifecycle.reload(plugin);store=new HandoffStore(h.bb.storage.database(),h.bb.log);review=new HandoffReview(store,h.bb);
      await review.advance(get(),c);assert.equal(get().phase,'done');
    }
    await review.owner(get(),c,action,'Поправь стык двух изменений');
    if(action==='approve_done')assert.equal(get().phase,'verified');
    else{
      assert.equal(get().phase,'implementing');assert.equal(get().taskId,'1');assert.equal(get().reviewRound,0);assert.equal(get().verifyRound,0);
      const a=store.db.prepare("SELECT taskId,resume,message FROM handoff_attempts WHERE runId=? AND role='coder'").get(r.id) as {resume:string;taskId:string;message:string};
      assert.equal(a.resume,'never');assert.equal(a.taskId,'1');assert.match(a.message,/стык двух изменений/);
    }
  }
});
test('Review returns the checked task in a new session and a restarted Run verifies the new candidate from round one',async t=>{
  let h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat']});t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  let store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const review=new HandoffReview(store,h.bb),settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{git:false});
  const m:Manifest={entry:'PLAN.md',version:'progress',format:'x',documents:[{path:'PLAN.md',text:'[x] Task 1'}],verification:'check',
    tasks:[{id:1,title:'output',source:'PLAN.md',detail:'Проверка: `node --check app.js`',done:true,dependsOn:[],phase:1,files:['app.js'],kind:'code'}]};
  const r=store.start({threadId:'owner',projectId:'p',environmentId:'e',hostId:'h',branch:null,settings,request:'app',messageId:'r',contextRefs:['attachment'],constraints:[]});
  const get=()=>store.get(r.id);store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(r.id);
  store.transition({runId:r.id,revision:1,phase:'grilling',eventId:'case',decision:'fixture',basis:'Review 1'},{phase:'review',taskId:'1',candidate:'old',planVersion:m.version,verifyRound:2,reviewRound:1},undefined,{checkout:'/p',artifact:'/p/plan',exists:false});
  review.save(r,'execution','group',{ids:[1],snapshot:'base',root:'/p'});review.save(r,'plan',m.version,m);
  const c={root:'/p',settings,brief:{},read:async()=>m,capture:async()=>'fixed',write:async()=>{throw new Error('Ledger is closed');},
    diff:async()=>({diff:'delta',files:['app.js']}),patch:async()=>({id:''}),apply:async()=>{}};
  review.fix(get(),c,m,'review','R1: на стыке патчей выводится один элемент.');
  const a=store.db.prepare("SELECT * FROM handoff_attempts WHERE role='coder'").get() as {id:string;resume:string;message:string;taskId:string};
  assert.equal(a.resume,'never');assert.equal(a.taskId,'1');assert.match(a.message,/стыке патчей/);
  const finish=(id:string,thread:string,turn:string)=>{
    store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId=?,turnId=? WHERE id=?").run(thread,turn,id);
    store.recordResult({attemptId:id,runId:r.id,candidate:'old',taskId:'1',planVersion:m.version},'Готово.');
  };
  finish(a.id,'fresh-coder','code');
  h=await h.harness.lifecycle.reload(plugin);store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const {HandoffResults}=await import('../handoff-results.ts');
  const results=new HandoffResults(store,h.bb);await results.advance(get(),c);
  const check=store.db.prepare("SELECT id FROM handoff_attempts WHERE role='task_check'").get() as {id:string};
  finish(check.id,'fresh-coder','local');
  h.harness.sdk.stub('threads.events.list',()=>[{seq:5,scope:{kind:'turn',turnId:'local'},type:'item/completed',data:{item:{type:'commandExecution',cwd:'/p',command:'node --check app.js',status:'completed',exitCode:0}}}]);
  await results.advance(get(),c);assert.equal(get().phase,'verify');assert.equal(get().candidate,'fixed');assert.equal(get().verifyRound,1);assert.equal(get().reviewRound,2);assert.equal(get().taskId,'1');
});

test('owner can route an ambiguous Verify finding to a specific task from the manual state',async t=>{
  const h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat']});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const store=new HandoffStore(h.bb.storage.database(),h.bb.log),review=new HandoffReview(store,h.bb);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{git:false});
  const m:Manifest={entry:'PLAN.md',version:'progress',format:'x',documents:[{path:'PLAN.md',text:'[x]'}],verification:'check',
    tasks:[1,2].map(id=>({id,title:'output',source:'PLAN.md',detail:'Проверка: `node --check app'+id+'.js`',
      done:true,dependsOn:[],phase:1,files:['shared.js'],kind:'code'}))};
  const r=store.start({threadId:'owner',projectId:'p',environmentId:'e',hostId:'h',branch:null,settings,request:'app',messageId:'r',contextRefs:[],constraints:[]});
  for(const id of [1,2])store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(r.id,String(id));
  const run=store.transition({runId:r.id,revision:1,phase:'grilling',eventId:'case',decision:'fixture',basis:'Verify'},{phase:'verify',taskId:'2',candidate:'old',planVersion:m.version,verifyRound:1},
    undefined,{checkout:'/p',artifact:'/p/plan',exists:false});
  review.save(run,'manual',String(run.revision),{reason:'Укажите Task N.'});
  const c={root:'/p',settings,brief:{},read:async()=>m,capture:async()=>'old',write:async()=>m,diff:async()=>({diff:'',files:[]}),patch:async()=>({id:''}),apply:async()=>{}};
  await assert.rejects(review.owner(run,c,'restart','Исправить ошибку.'),/Укажите Task N/);
  assert.equal(store.get(r.id).phase,'verify');
  await review.owner(run,c,'restart','Task 1: исправить ошибку.');
  assert.equal(store.get(r.id).taskId,'1');
  const attempt=store.db.prepare("SELECT taskId,message FROM handoff_attempts WHERE role='coder'").get() as {taskId:string;message:string};
  assert.equal(attempt.taskId,'1');assert.match(attempt.message,/app1\.js/);assert.doesNotMatch(attempt.message,/app2\.js/);
});

test('owner can trigger reverify from a manual Verify pause to run a fresh Verify attempt with room for fix',async t=>{
  const h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat']});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const store=new HandoffStore(h.bb.storage.database(),h.bb.log),review=new HandoffReview(store,h.bb);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{git:false});
  const m:Manifest={entry:'PLAN.md',version:'progress',format:'x',documents:[{path:'PLAN.md',text:'[x]'}],verification:'check',
    tasks:[{id:1,title:'output',source:'PLAN.md',detail:'Проверка: `node --check app1.js`',done:true,dependsOn:[],phase:1,files:['app1.js'],kind:'code'}]};
  const r=store.start({threadId:'owner',projectId:'p',environmentId:'e',hostId:'h',branch:null,settings,request:'app',messageId:'r',contextRefs:[],constraints:[]});
  const run=store.transition({runId:r.id,revision:1,phase:'grilling',eventId:'case',decision:'fixture',basis:'Verify'},
    {phase:'verify',taskId:'1',candidate:'cand1',planVersion:m.version,verifyRound:3,verifyLimit:3,reason:'Нет подтверждения чтения всех документов Run.'},
    undefined,{checkout:'/p',artifact:'/p/plan',exists:false});
  const c={root:'/p',settings,brief:{},read:async()=>m,capture:async()=>'cand1',write:async()=>m,diff:async()=>({diff:'',files:[]}),patch:async()=>({id:''}),apply:async()=>{}};
  await assert.rejects(review.owner(run,c,'reverify',''),/только на паузе этапа Verify/);
  review.save(run,'manual',String(run.revision),{reason:'Нет подтверждения чтения всех документов Run.'});
  await assert.rejects(review.owner(run,{...c,capture:async()=>'cand2'},'reverify',''),/Кандидат изменился/);
  await review.owner(run,c,'reverify','Повторный Verify');
  const next=store.get(r.id);
  assert.equal(next.phase,'verify');
  assert.equal(next.verifyRound,4);
  assert.equal(next.verifyLimit,5);
  assert.equal(next.reason,null);
  assert.equal(review.read(next,'manual',String(next.revision)),null);
  assert.equal((store.db.prepare("SELECT COUNT(*) as n FROM handoff_attempts WHERE runId=? AND role='coder'").get(r.id) as {n:number}).n,0);
});

test('terminal cleanup releases only the specified Run and can be replayed',async t=>{
  const root=await mkdtemp(join(tmpdir(),'cleanup-project-')),storage=await mkdtemp(join(tmpdir(),'cleanup-store-'));
  t.after(async()=>{for(const p of [root,storage])await rm(p,{recursive:true,force:true});});
  await writeFile(join(root,'file'),'source');
  const first={root,runId:randomUUID()},other={root,runId:randomUUID()};
  const snap=async(scope:typeof first)=>(await captureCandidate({...scope,git:false,exclude:[]},storage)).id;
  const a=await snap(first),b=await snap(other);
  await releaseCandidateFiles(first,storage);await releaseCandidateFiles(first,storage);
  await assert.rejects(candidateDiff({...first,base:a,candidate:a},storage),{code:'ENOENT'});
  assert.deepEqual((await candidateDiff({...other,base:b,candidate:b},storage)).files,[]);
  assert.equal(await readFile(join(root,'file'),'utf8'),'source');
});
