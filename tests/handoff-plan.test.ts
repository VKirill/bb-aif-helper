import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, cp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync,spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { captureCandidate,candidateDiff,saveTaskReport } from '../handoff-candidate.ts';
import { HandoffResults } from '../handoff-results.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';
import { HandoffStore } from '../handoff-store.ts';
import { resolveSettings } from '../handoff-settings.ts';
import { HandoffPlanning } from '../handoff-planning.ts';
import { loadManifest, planDestination, preparePlanBranch, updatePlanBundle } from '../handoff-plan.ts';
import { type PlanOptions } from '../handoff-plan-model.ts';

const request = 'Давай второй вариант';
const brief = { goal:'Результат',slug:'second-option',criteria:['Видно два элемента'],constraints:[],outOfScope:['Поиск'],
  facts:[],proposals:[],unknowns:[],decisions:[],references:[{seq:2,quote:'Второй — два элемента'}],research:null,reconciliation:false };
const initial = (): PlanOptions => ({ runId:randomUUID(),mode:'full',slug:brief.slug,git:false,createBranch:false,
  baseBranch:'main',prefix:'feature/',sourceBranch:null });
async function project(t: { after(f: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(),'handoff-plan-'));
  t.after(() => rm(root,{ recursive:true,force:true }));
  await mkdir(join(root,'.ai-factory'));
  await writeFile(join(root,'.ai-factory/config.yaml'),'git:\n  enabled: true\n  create_branches: true\n');
  await cp('.codex/skills/aif-plan',join(root,'.codex/skills/aif-plan'),{recursive:true,dereference:true});
  await writeFile(join(root,'.ai-factory.json'),JSON.stringify({ agents:[{id:'codex',skillsDir:'.codex/skills'}] }));
  return root;
}
async function write(root: string, file: string, value: string) {
  await mkdir(dirname(join(root,file)),{recursive:true}); await writeFile(join(root,file),value);
}
const phaseName = 'phase-01-setup.md';
function body(o: PlanOptions) {
  return ['<!-- handoff:task:' + o.runId + ' -->',...(o.mode === 'ultra' ? ['<!-- aif:plan-mode:ultra -->'] : []),'# Plan',
    'Branch: none','Created: 2026-12-04','## Original Request',request,'## Settings','- Testing: yes','- Logging: standard','- Docs: no',
    '- Commit strategy: incremental','- Development methodology: implementation-first','## Goal and scope','Two elements. Out of scope: search.',
    ...(o.mode === 'ultra' ? ['## Architecture and Decisions','Single source.','## Phase Index','1. [Phase](' + phaseName + ')','## Cross-Phase Dependencies','None.'] : []),
    '## Tasks','- [ ] Task 1: Expected two elements. Test rendering. ' + (o.mode === 'ultra' ? '([details](' + phaseName + '#task-1-render)) ' : '') + 'Files: `app.ts`. Depends on none.',
    '## Definition of Done','Two elements after refresh.'].join('\n');
}
const phase = '## Task 1: Render\n### Verification\nTest rendering.\n### Acceptance Criteria\nExpected two elements.';
const evidence = { brief, request, layout:'classic' as const };

for (const mode of ['fast','full','ultra'] as const) test(mode + ' preserves a previous Run and validates the installed format', async t => {
  const root = await project(t);
  const o = { ...initial(),mode };
  const old = await planDestination({root,options:o});
  const doc = body(o);
  await write(root,old.entry,doc);
  if (mode === 'ultra') await write(root,join(dirname(old.entry),phaseName),phase);
  const read = () => loadManifest({root,options:o,entry:old.entry,evidence});
  const a = await read();
  assert.equal(a.tasks[0].id,1); assert.equal(a.documents.length,mode === 'ultra' ? 2 : 1);
  const fresh = {...o,runId:randomUUID()};
  const next = await planDestination({root,options:fresh});
  assert.notEqual(next.entry,old.entry); assert.equal(next.exists,false);
  await write(root,next.entry,body(fresh));
  assert.equal(await readFile(join(root,old.entry),'utf8'),doc);
  assert.equal((await read()).version,a.version);
  await write(root,old.entry,doc.replace('implementation-first','tdd'));
  await assert.rejects(read,/granularity/);
  await write(root,old.entry,doc);
  if (mode === 'ultra') {
    const file = join(dirname(old.entry),phaseName);
    await write(root,file,phase + '\nChanged last phase.');
    assert.notEqual((await read()).version,a.version);
    await write(root,file,phase + '\n' + phase); await assert.rejects(read,/связь Task/);
    await write(root,file,phase); await write(root,join(dirname(old.entry),'phase-02-other.md'),phase);
    await assert.rejects(read,/несвязанная/);
    await rm(join(root,file)); await assert.rejects(read,/отсутствует/);
  }
  await write(root,'.codex/skills/aif-plan/references/TASK-FORMAT.md','unknown');
  await assert.rejects(read,/не поддерживается/);
});

test('Git preparation obeys the Run settings and can resume the same branch at its base', async t => {
  const root = await project(t);
  const git = (...args: string[]) => execFileSync('git',['-C',root,...args],{ encoding:'utf8' }).trim();
  const o = initial();
  // Git off also works outside a repository.
  await preparePlanBranch({root,options:o,destination:await planDestination({root,options:o})});
  git('init','-qb','main'); git('-c','user.name=Test','-c','user.email=t@localhost','commit','--allow-empty','-qm','base');
  o.git = true; o.sourceBranch = 'main';
  const keep = await planDestination({root,options:o}); await preparePlanBranch({root,options:o,destination:keep});
  assert.equal(git('branch','--show-current'),'main'); assert.match(keep.entry,/second-option.md$/);
  o.createBranch = true;
  const branch = await planDestination({root,options:o});
  await preparePlanBranch({root,options:o,destination:branch}); await preparePlanBranch({root,options:o,destination:branch});
  assert.equal(git('branch','--show-current'),'feature/second-option'); assert.match(branch.entry,/feature-second-option.md$/);
});

test('question, verified quote and planner packet survive reload without restarting the interview', async t => {
  const root = await project(t);
  const dataDir = join(root,'db');
  let h = createFakePluginHost({ pluginId:'aif-chat',dataDir,experimental_hostEntry:true,agentSkillIds:['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  function setup() {
    h.harness.sdk.stub('threads.events.list',() => [{ seq:2,type:'item/completed',data:{item:{type:'agentMessage',text:'Второй — два элемента'}} }]);
    const store = new HandoffStore(h.bb.storage.database(),h.bb.log);
    return { store, engine:new HandoffPlanning(store,h.bb,{
      destination:(_,options) => planDestination({root,options}),prepare:(_,options,destination) => preparePlanBranch({root,options,destination}),
      load:(_,options,d,b) => loadManifest({root,options,entry:d.entry,evidence:{ ...evidence,brief:b }}),
    }) };
  }
  let {store,engine} = setup();
  const run = store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'env',branch:null,request,contextRefs:['owner#3'],constraints:[],
    messageId:'start',settings:resolveSettings({providerId:'codex',model:'planner',reasoningLevel:'high'},{git:false})});
  store.db.prepare("INSERT INTO handoff_attempts(id,runId,role,round,state,requested,environmentId,resume,turnId,message) VALUES ('interview',?,'grilling',1,'completed','{}','env','never','turn','')").run(run.id);
  const fence = (label: string, value: unknown) => '```'+label+'\n'+JSON.stringify(value)+'\n```';
  store.db.prepare('INSERT INTO handoff_messages VALUES (?,?,?,?)').run('owner','s4',run.id,JSON.stringify({ kind:'planner',turnId:'turn',text:fence('handoff-brief',brief) }));
  await engine.advance('owner'); await engine.advance('owner');
  const attempt = () => store.db.prepare("SELECT * FROM handoff_attempts WHERE role='planner' ORDER BY rowid DESC LIMIT 1").get() as {id:string;message:string;state:string};
  function result(value: unknown) {
    const a=attempt(); store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(a.id);
    store.recordResult({attemptId:a.id,runId:run.id,taskId:null,candidate:null,planVersion:null},fence('handoff-plan',value));
  }
  assert.match(attempt().message,/Второй — два элемента/); assert.doesNotMatch(attempt().message,/HANDOFF_BRANCH_PREPARED/);
  result({kind:'question',question:'Какой цвет?',options:['Синий','Зелёный']}); await engine.advance('owner');
  h = await h.harness.lifecycle.reload(plugin); ({store,engine}=setup());
  assert.match(store.get(run.id).question!,/Какой цвет/);
  engine.ownerAnswer(store.get(run.id),'Старый ответ',1);
  assert.ok(store.get(run.id).question);
  engine.ownerAnswer(store.get(run.id),'Зелёный',10); await engine.advance('owner');
  assert.match(attempt().message,/Владелец ответил.*Зелёный/);
  const o = {...initial(),runId:run.id};
  const dest = await planDestination({root,options:o}); await write(root,dest.entry,body(o));
  result({kind:'written',entry:dest.entry}); await engine.advance('owner');
  assert.equal(store.get(run.id).phase,'plan_ready');
  assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='grilling'").all().length,1);
  store.db.prepare("UPDATE handoff_settings SET value=json_set(value,'$.control','manual') WHERE runId=?").run(run.id);
  const c=engine.improveContext(store.get(run.id),async()=>{throw new Error('replanning should not write files');});
  await new HandoffReady(store).action(store.get(run.id),c,'request_replanning','Использовать бирюзовый цвет.');
  assert.equal(store.get(run.id).phase,'planning');
  await engine.advance('owner');
  assert.match(attempt().message,/бирюзовый/);
  assert.match(attempt().message,/Второй — два элемента/);
});

test('partial Ultra write resumes from known bytes and protects an independently edited phase',async t=>{
  const root=await project(t), options={...initial(),mode:'ultra' as const};
  const {entry}=await planDestination({root,options});
  const file=join(dirname(entry),phaseName);
  await write(root,entry,body(options));await write(root,file,phase);
  const input={root,entry,options,evidence};
  const before=await loadManifest(input);
  const after=before.documents.map(d=>({...d,text:d.text+'\nПриёмка обновлена.'}));
  await write(root,file,'чужая правка');
  await assert.rejects(updatePlanBundle({...input,before,after}),/изменён независимо/);
  assert.equal(await readFile(join(root,entry),'utf8'),before.documents[0].text);
  await write(root,file,after[1].text);
  const applied=await updatePlanBundle({...input,before,after});
  assert.deepEqual(applied.documents,after);
  assert.equal((await updatePlanBundle({...input,before,after})).version,applied.version);
});

import { formattedPlan,HandoffReady } from '../handoff-ready.ts';
test('plan-checker covers ready, mixed, complete model output, fragment, empty and fallback',()=>{
  const ready='# Plan\n## Tasks\n- [x] Finished\n- [ ] Next';
  assert.equal(formattedPlan(''),''); assert.equal(formattedPlan(ready),ready);
  assert.equal(formattedPlan(ready.replace('[ ] Next','Next')),ready);
  const old='# Plan\n## Tasks\n1. Implement result\n2. Test changes';
  const full=old.replace('1.','- [ ]').replace('2.','- [ ]');
  assert.equal(formattedPlan(old),null);assert.equal(formattedPlan(old,full),full);
  assert.equal(formattedPlan(old,'- [ ] fragment'),old);
  assert.equal(formattedPlan('# Plan\n- Do work','fragment'),'# Plan\n- [ ] Do work');
  assert.throws(()=>formattedPlan(old,'  '),/Пустой/);
});
for(const exit of [0,1])for(const withReport of [false,true])test('manual fast_fix through Verify, command exit '+exit+', native report '+withReport,async t=>{
  const root=await project(t), options={...initial(),mode:'ultra' as const};
  const h=createFakePluginHost({pluginId:'aif-chat',agentSkillIds:['aif-chat'],experimental_hostEntry:true});
  t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const store=new HandoffStore(h.bb.storage.database(),h.bb.log);
  const settings=resolveSettings({providerId:'codex',model:'test',reasoningLevel:null},{control:'manual',git:false});
  const run=store.start({threadId:'owner',hostId:'host',projectId:'p',environmentId:'env',branch:null,settings,request,contextRefs:[],constraints:[],messageId:'r'});
  options.runId=run.id;
  const d=await planDestination({root,options});const entry=d.entry;
  await write(root,entry,body(options));await write(root,join(dirname(entry),phaseName),phase);
  const input={root,options,entry,evidence};
  const m=await loadManifest(input);
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(run.id,m.version,JSON.stringify(m));
  store.transition({runId:run.id,revision:1,phase:'grilling',eventId:'plan',decision:'ready',basis:'test'},
    {phase:'plan_ready',planVersion:m.version},undefined,d);
  const ready=new HandoffReady(store);const get=()=>store.get(run.id);
  const artifacts=await project(t);
  const scope={root,runId:run.id};
  const c={settings,brief,root,report:(file:string)=>saveTaskReport({...scope,file},artifacts),capture:async(m:Awaited<ReturnType<typeof loadManifest>>)=>(await captureCandidate({...scope,git:false,exclude:m.documents.map(d=>d.path)},artifacts)).id,
    diff:(base:string,candidate:string)=>candidateDiff({...scope,base,candidate},artifacts),
    patch:async()=>{throw new Error('single coder should not transfer patches');},apply:async()=>{throw new Error('unexpected apply');},
    read:()=>loadManifest(input),write:(before:typeof m,after:typeof m.documents)=>updatePlanBundle({...input,before,after})};
  const count=(role:string)=>store.db.prepare('SELECT id FROM handoff_attempts WHERE role=?').all(role).length;
  function finish(value:string){
    const a=store.db.prepare("SELECT id FROM handoff_attempts WHERE role='fast_fix' ORDER BY rowid DESC LIMIT 1").get() as {id:string};
    store.db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(a.id);
    store.recordResult({runId:run.id,attemptId:a.id,taskId:null,candidate:null,planVersion:m.version},value);
  }
  await assert.rejects(ready.action(get(),c,'fast_fix',''),/комментарий/);
  await ready.action(get(),c,'fast_fix','Исправь фазу.'); finish('fragment'); await ready.advance(get(),c);
  assert.equal(get().planVersion,m.version);assert.equal(count('coder'),0);
  await ready.action(get(),c,'fast_fix','Исправь фазу.');
  const docs=m.documents.map((d,i)=>i?{...d,text:d.text+'\nПроверить также цвет.\nПроверка: `node --check app.js`'}:d);
  finish('```handoff-documents\n'+JSON.stringify(docs)+'\n```');await ready.advance(get(),c);
  const fixed=get();assert.equal(fixed.phase,'plan_ready');assert.notEqual(fixed.planVersion,m.version);
  assert.equal(count('coder'),0);await ready.action(fixed,c,'start_implementation','');
  assert.equal(get().acceptedVersion,fixed.planVersion);assert.equal(count('coder'),1);assert.equal(count('formatter'),0);
  await assert.rejects(ready.action(get(),c,'start_implementation',''));
  const child=makeThreadResponse({ id:'worker',parentThreadId:run.threadId,projectId:run.projectId,environmentId:run.environmentId,providerId:'codex' });
  const calls: string[]=[];
  h.harness.sdk.stub('threads.spawn',({prompt}:{prompt:string})=>{calls.push(prompt);return child;});
  h.harness.sdk.stub('threads.get',()=>child);
  h.harness.sdk.stub('threads.events.list',()=>[]);
  h.harness.sdk.stub('threads.queuedMessages.list',()=>[]);
  const runtime=new HandoffRuntime(store,h.bb);
  await runtime.sweep();await runtime.sweep();
  assert.equal(calls.length,1);
  for(const part of [entry,phaseName,fixed.planVersion!,'Проверить также цвет.']) assert.ok(calls[0].includes(part),part);
  assert.deepEqual(store.db.prepare("SELECT taskId,state,threadId FROM handoff_attempts WHERE role='coder'").get(),{taskId:'1',state:'sent',threadId:'worker'});
  const rows:{type:string;data:unknown;scope:{kind:string;turnId?:string};seq:number}[]=[];
  const row=(type:string,data:unknown,turnId?:string)=>rows.push({type,data,scope:turnId?{kind:'turn',turnId}:{kind:'thread'},seq:rows.length+1});
  function turn(id:string,message:string){
    row('client/turn/requested',{requestId:id,input:[{type:'text',text:message}],execution:{model:'test'}});
    row('turn/input/accepted',{clientRequestId:id,providerThreadId:'session'},id);
  }
  h.harness.sdk.stub('threads.events.list',()=>rows);
  turn('code',calls[0]);
  await write(root,'app.js',exit?'const = invalid;':'const elements = ["one","two"];');
  row('item/completed',{item:{type:'agentMessage',text:'Созданы два элемента.'}},'code');
  row('turn/completed',{status:'completed'},'code');
  await runtime.sweep();
  const results=new HandoffResults(store,h.bb);
  await results.advance(get(),c);
  assert.equal((await c.read()).tasks[0].done,false);
  h.harness.sdk.stub('threads.send',({input}:{input:{text:string}[]})=>{
    assert.match(input[0].text,/node --check app.js/);turn('check',input[0].text);
    const output=spawnSync(process.execPath,['--check','app.js'],{cwd:root,encoding:'utf8'});
    row('item/completed',{item:{type:'commandExecution',cwd:root,command:'node --check app.js',exitCode:output.status,status:exit?'failed':'completed',aggregatedOutput:output.stdout+output.stderr}},'check');
    if(withReport)row('item/completed',{item:{type:'agentMessage',text:'HANDOFF_REPORT coverage/report.txt'}},'check');
    row('turn/completed',{status:'completed'},'check');
    return {ok:true,delivery:'sent'};
  });
  await runtime.sweep();await runtime.sweep();
  if(withReport)await write(root,'coverage/report.txt','Отчёт запуска.');
  if(exit){await assert.rejects(results.advance(get(),c),/код выхода 1/);assert.equal(get().phase,'implementing');assert.equal((await c.read()).tasks[0].done,false);}
  else await results.advance(get(),c);
  const rec=store.db.prepare("SELECT value FROM handoff_versions WHERE kind='task_result'").get() as {value:string};
  const fact=JSON.parse(rec.value).checked[0];assert.equal(fact.exitCode,exit);assert.match(fact.outputRef,/worker#msg=/);
  assert.equal(!!fact.report?.hash,withReport);
  if(exit)return;
  assert.equal((await c.read()).tasks[0].done,true);
  await results.advance(get(),c);
  assert.equal(get().phase,'verify');assert.equal(get().verifyRound,1);
  assert.equal(get().acceptedVersion,fixed.planVersion);assert.notEqual(get().planVersion,fixed.planVersion);
  assert.equal(calls.length,1);assert.equal(count('task_check'),1);

});
