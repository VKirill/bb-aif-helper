import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp,mkdir,cp,rm,writeFile,readFile } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFakePluginHost,makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';
import { HandoffStore } from '../handoff-store.ts';
import { planDestination,preparePlanBranch,loadManifest,updatePlanBundle } from '../handoff-plan.ts';
import { candidateDiff,captureCandidate } from '../handoff-candidate.ts';
import { reviewHelper } from '../handoff-review-helper.ts';
import type { HandoffRun } from '../model.ts';

const block=(tag:string,data:unknown)=>'```'+tag+'\n'+JSON.stringify(data)+'\n```';
test('one Enter through Improve, peer, two independent Reviews and done across two plugin reloads',async t=>{
  const root=await mkdtemp(join(tmpdir(),'handoff-e2e-')),storage=await mkdtemp(join(tmpdir(),'handoff-evidence-'));
  t.after(async()=>{for(const dir of [root,storage])await rm(dir,{recursive:true,force:true});});
  await mkdir(join(root,'.ai-factory'));await writeFile(join(root,'.ai-factory/config.yaml'),'git:\n  enabled: false\n');
  await writeFile(join(root,'.ai-factory.json'),JSON.stringify({agents:[{id:'codex',skillsDir:'.codex/skills'}]}));
  for(const name of ['aif-plan','aif-review'])await cp('.codex/skills/'+name,join(root,'.codex/skills',name),{recursive:true,dereference:true});
  for(const [name,refresh] of [['verify','false'],['refresh','true']])await writeFile(join(root,name+'.cjs'),
    "require('node:assert/strict').equal(require('./app.cjs')("+refresh+").length, 2);");
  let entry='';
  let h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat'],experimental_callHostRpc:async({method,input})=>{
    if(method==='handoffConfig')return 'normal';
    if(method==='handoffEntryFacts')return {grilling:true,branch:null};
    if(method==='planDestination'){const d=await planDestination(input as Parameters<typeof planDestination>[0]);entry=d.entry;return d;}
    if(method==='preparePlanBranch')return preparePlanBranch(input as Parameters<typeof preparePlanBranch>[0]);
    if(method==='loadManifest')return loadManifest(input as Parameters<typeof loadManifest>[0]);
    if(method==='updatePlanBundle')return updatePlanBundle(input as Parameters<typeof updatePlanBundle>[0]);
    if(method==='captureCandidate')return captureCandidate(input as Parameters<typeof captureCandidate>[0],storage);
    if(method==='candidateDiff')return candidateDiff(input as Parameters<typeof candidateDiff>[0],storage);
    if(method==='reviewHelper')return reviewHelper(input as Parameters<typeof reviewHelper>[0]);
    throw new Error('Unexpected host operation '+method);
  }});
  t.after(()=>h.harness.lifecycle.dispose());
  const parent='owner',thread=makeThreadResponse({id:parent,projectId:'p',environmentId:'env',providerId:'codex',status:'idle'});
  const request='  Давай второй вариант  ',quote='Второй вариант — две карточки.';
  const rows=new Map<string,{seq:number;type:string;data:unknown;scope:{kind:string;turnId?:string}}[]>();
  const children=new Map<string,typeof thread>(),sent:{role:string;id:string;turn:string;prompt:string}[]=[];
  const event=(id:string,type:string,data:unknown,turnId?:string)=>{
    const history=rows.get(id)??[];history.push({seq:history.length+1,type,data,scope:turnId?{kind:'turn',turnId}:{kind:'thread'}});rows.set(id,history);
  };
  function begin(id:string,turn:string,text:string){
    event(id,'client/turn/requested',{requestId:turn,initiator:'user',input:[{type:'text',text}],execution:{model:'chosen',reasoningLevel:'high'}});
    event(id,'turn/input/accepted',{clientRequestId:turn,providerThreadId:'session-'+id},turn);
  }
  function finish(id:string,turn:string,text:string){
    event(id,'item/completed',{item:{type:'agentMessage',text}},turn);event(id,'turn/completed',{status:'completed'},turn);
  }
  function stubs(){
    const sdk=h.harness.sdk;
    sdk.stub('threads.get',({threadId}:{threadId:string})=>children.get(threadId)??thread);
    sdk.stub('threads.list',()=>[thread]);sdk.stub('threads.interactions.list',()=>[]);sdk.stub('threads.queuedMessages.list',()=>[]);
    sdk.stub('threads.defaultExecutionOptions',()=>({model:'previous',reasoningLevel:'low'}));sdk.stub('threads.stop',()=>({ok:true}));sdk.stub('threads.update',()=>thread);
    sdk.stub('environments.get',()=>({id:'env',hostId:'host',projectId:'p',path:root,status:'ready',lifecycle:{phase:'active'}}));
    sdk.stub('providers.models',async()=>({providers:[{id:'codex',available:true}],models:[{model:'chosen',isDefault:true,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]}));
    sdk.stub('threads.events.list',({threadId,afterSeq,types,order,limit}:{threadId:string;afterSeq?:string;types?:string[];order:string;limit:string})=>{
      const selected=(rows.get(threadId)??[]).filter(r=>r.seq>Number(afterSeq??0)&&(!types||types.includes(r.type)));
      return (order==='desc'?selected.reverse():selected).slice(0,Number(limit));
    });
    sdk.stub('threads.spawn',({title,prompt,input,model}:{title:string;prompt?:string;input?:{text:string}[];model:string})=>{
      assert.equal(model,'chosen');const role=title.split(' · ')[1],id=role+'-'+(children.size+1),turn='turn-'+(sent.length+1);
      const child=makeThreadResponse({...thread,id,parentThreadId:parent});children.set(id,child);
      const message=prompt??input![0].text;sent.push({role,id,turn,prompt:message});begin(id,turn,message);return child;
    });
    sdk.stub('threads.send',({threadId,input}:{threadId:string;input:{text:string}[]})=>{
      assert.ok(children.has(threadId));const turn='turn-'+(sent.length+1);
      sent.push({role:'task_check',id:threadId,turn,prompt:input[0].text});begin(threadId,turn,input[0].text);return {ok:true,delivery:'sent'};
    });
  }
  const rpc=(method:string,input={})=>h.harness.behavior.callRpc(method,{threadId:parent,...input});
  const get=()=>rpc('handoffStatus') as Promise<HandoffRun>;
  const tick=()=>h.harness.behavior.emitThreadEvent('experimental_thread.events',{thread,sequence:rows.get(parent)?.length??0});
  let runtime!:HandoffRuntime;
  function connect(){runtime=new HandoffRuntime(new HandoffStore(h.bb.storage.database(),h.bb.log),h.bb);stubs();}
  const reload=async()=>{h=await h.harness.lifecycle.reload(plugin);connect();};
  await plugin(h.bb);connect();
  event(parent,'item/completed',{item:{type:'agentMessage',text:'Первый вариант — одна карточка. '+quote}});
  await rpc('setHandoffSettings',{scope:'project',patch:{improve:true,peer:true,git:false}});
  await rpc('enableHandoff',{previous:null});begin(parent,'original',request);
  event(parent,'system/userQuestion/lifecycle',{payload:{kind:'user_question',questions:[{prompt:'Сколько карточек?'}]},status:'pending'},'original');
  await tick();const initial=await get();assert.equal(initial.request,request);assert.equal(initial.question,'Сколько карточек?');
  await reload();assert.equal((await get()).question,initial.question);
  event(parent,'system/userQuestion/lifecycle',{payload:{kind:'user_question',questions:[{prompt:'Сколько карточек?'}]},status:'resolved',resolution:{kind:'user_answer',answers:{count:{freeText:'Две'}}}},'original');
  const brief={slug:'two',goal:'Показать две карточки',criteria:['При открытии видно две карточки'],constraints:[],outOfScope:['поиск'],
    decisions:[],references:[{seq:1,quote}],facts:[],proposals:[],unknowns:[],research:null,reconciliation:false};
  finish(parent,'original',block('handoff-brief',brief));await tick();
  const native=(id:string,turn:string,command:string,file:string,args:string[])=>{
    const cmd=spawnSync(file,args,{cwd:root,encoding:'utf8'});assert.equal(cmd.error,undefined);
    event(id,'item/completed',{item:{type:'commandExecution',cwd:root,command,exitCode:cmd.status,status:cmd.status===0?'completed':'failed',
      aggregatedOutput:cmd.stdout+cmd.stderr}},turn);return cmd.status;
  };
  const reviewed:string[]=[],refreshed:(number|null)[]=[];
  let handled=0,reloaded=false;
  for(let n=0;n<100;n++){
    await runtime.sweep();await tick();const r=await get();if(r.phase==='done')break;
    if(handled===sent.length)continue;
    const {role,id,turn,prompt}=sent[handled++];
    if(role==='planner'){
      assert.ok(prompt.includes(quote));await mkdir(dirname(join(root,entry)),{recursive:true});
      await writeFile(join(root,entry),['<!-- handoff:task:'+r.id+' -->','# План','Branch: none','Created: 2026-12-04','## Original Request',request.trim(),
        '## Settings','- Testing: yes','- Logging: standard','- Docs: no','- Commit strategy: single-commit','- Development methodology: implementation-first',
        '## Goal','Две карточки. Out of scope: поиск.','## Tasks','- [ ] Task 1: Ожидается две карточки. Проверка: `node verify.cjs`. Files: `app.cjs`. Depends on none.',
        '## Definition of Done','Проверка: `node verify.cjs`'].join('\n'));finish(id,turn,block('handoff-plan',{kind:'written',entry}));
    }else if(role==='improve')finish(id,turn,block('handoff-improve',{version:r.planVersion,proposals:[]}));
    else if(role==='peer')finish(id,turn,block('handoff-peer',{version:r.planVersion,opinions:[],additions:[]}));
    else if(role==='coder'){
      assert.equal(r.taskId,'1');
      if(!reloaded){await reload();reloaded=true;}
      if(reviewed.length){assert.ok(prompt.includes('refresh'));assert.match(await readFile(join(root,entry),'utf8'),/\[x\] Task 1/);}
      await writeFile(join(root,'app.cjs'),reviewed.length?'module.exports = () => [1,2];':'module.exports = refreshed => refreshed ? [1] : [1,2];');
      finish(id,turn,'Проверен вывод. Изменён app.cjs.');
    }else if(role==='task_check'){
      assert.equal(native(id,turn,'node verify.cjs',process.execPath,['verify.cjs']),0);finish(id,turn,'Локальная проверка прошла.');
    }else if(role==='verify'){
      const command="sha256sum -- '"+entry+"'";
      assert.ok(prompt.includes(command));assert.equal(r.verifyRound,1);
      assert.equal(native(id,turn,command,'sha256sum',['--',entry]),0);
      assert.equal(native(id,turn,'node verify.cjs',process.execPath,['verify.cjs']),0);
      const gate={schema_version:1,gate:'verify',status:'pass',blocking:false,affected_files:['app.cjs'],blockers:[]};
      finish(id,turn,block('handoff-verify',{candidate:r.candidate,plan:r.planVersion,criteria:['B1','T1','plan','C1'].map(id=>({id,action:'node verify.cjs',observation:'При открытии две карточки.',outcome:'pass'}))})+'\n'+block('aif-gate-result',gate));
    }else if(role==='review'){
      reviewed.push(r.candidate!);assert.equal(r.reviewRound,reviewed.length);
      const exit=native(id,turn,'node refresh.cjs',process.execPath,['refresh.cjs']);refreshed.push(exit);
      const items=exit?[{id:'refresh',section:'critical',text:'После refresh пропадает вторая карточка',files:['app.cjs'],input:'обновление',expected:'2',actual:'1',impact:'потеря карточки',evidence:'node refresh.cjs',mandatory:true,basisFiles:['app.cjs']}]:[];
      finish(id,turn,block('handoff-review',{candidate:r.candidate,round:r.reviewRound,observations:'Проверено обновление экрана.',items,resolved:exit?[]:[{id:'review.refresh',evidence:'node refresh.cjs завершился с кодом 0: после обновления две карточки',basisFiles:['app.cjs']}],
        changes:[{file:'app.cjs',taskId:'1',reason:'Формирование карточек',behavior:true}]})+'\n'+block('aif-gate-result',{schema_version:1,gate:'review',status:exit?'fail':'pass',blocking:!!exit,
          blockers:items.map(i=>({id:i.id,severity:'error',summary:i.text})),affected_files:['app.cjs']}));
    }else assert.fail(role);
  }
  const done=await get();assert.equal(done.phase,'done',JSON.stringify({phase:done.phase,reason:done.reason,sent:sent.map(s=>s.role)}));
  assert.equal(done.id,initial.id);assert.equal(done.taskId,'1');assert.notEqual(reviewed[0],reviewed[1]);assert.deepEqual(refreshed,[1,0]);
  assert.deepEqual(sent.map(s=>s.role),['planner','improve','peer','coder','task_check','verify','review','coder','task_check','verify','review']);
  assert.equal(new Set(sent.filter(s=>['coder','verify','review'].includes(s.role)).map(s=>s.id)).size,6);
  assert.match((await rpc('handoffOutcome') as {summary:string}).summary,/not_required/);await tick();
  assert.equal((await rpc('handoffMode') as {mode:string}).mode,'off');assert.equal(await rpc('handoffStatus',{threadId:'neighbor'}),null);
  begin(parent,'discuss','Обсудим результат');await tick();assert.equal((await get()).id,done.id);assert.equal(sent.length,11);
  const attempts = new HandoffRuntime(new HandoffStore(h.bb.storage.database(),h.bb.log),h.bb).attempts(done.id);
  for(const a of attempts){assert.equal(JSON.parse(a.requested).model,'chosen');assert.equal(a.reportedModel,null);}
  t.diagnostic('SDK fixture '+done.id+'; R1 '+reviewed[0]+'; R2 '+reviewed[1]+'; node refresh.cjs exit '+refreshed.join(' → '));

});
