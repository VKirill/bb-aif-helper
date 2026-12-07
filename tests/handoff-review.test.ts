import { reviewProject } from './handoff-skill-fixture.ts';
import test from 'node:test';
import { mkdtemp,writeFile,rm,chmod,readFile } from 'node:fs/promises';
import { join,delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID,createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { candidateDiff,captureCandidate } from '../handoff-candidate.ts';
import assert from 'node:assert/strict';
import { reviewHelper } from '../handoff-review-helper.ts';
import { parseReplyGate } from '../gate.ts';
import { compactFindingHistory,compactReviewDiff,diffStatSummary,focusReviewDiff,handoffReviewReply,HandoffReview,readValidation,reviewRoles,reviewSource,validatorText,type Finding } from '../handoff-review.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';
import { createFakePluginHost,makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { resolveSettings } from '../handoff-settings.ts';
import { HandoffStore } from '../handoff-store.ts';
import type { Manifest } from '../handoff-plan-model.ts';
const f={id:'bad-auth',section:'critical',text:'Отсутствует проверка разрешения',files:['app.ts'],input:'гость',expected:'запрет',actual:'доступ',impact:'чтение',evidence:'app.ts:10',mandatory:true,basisFiles:['app.ts']};
const fence=(kind:string,data:unknown)=>'```'+kind+'\n'+JSON.stringify(data)+'\n```';
test('validator accepts a complete JSON reply or named block only for the assigned candidate and round',()=>{
  const packet={candidate:'snapshot',round:2};
  const payload={...packet,decisions:[]};
  for(const reply of [JSON.stringify(payload),fence('handoff-validation',payload)]){
    assert.deepEqual(readValidation(reply,packet,[]).decisions,[]);
  }
  for(const reply of [JSON.stringify({...payload,candidate:'stale'}),JSON.stringify({...payload,round:1}),JSON.stringify(payload)+' trailing text']){
    assert.throws(()=>readValidation(reply,packet,[]));
  }
});
function report(role:string,files:string[],items:typeof f[]=[],candidate='new',round=2){
  const observations=role==='review'?['Статический обзор снимка.','Проверен вызывающий модуль.']:'Статический обзор снимка.';
  return fence('handoff-review',{candidate,round,observations,changes:files.map(file=>({file,taskId:'1',reason:'Поведение',behavior:true})),items})
    +(role==='tests'?'':'\n'+fence('aif-gate-result',{schema_version:1,gate:role,status:items.length?'fail':'pass',blocking:!!items.length,
      affected_files:files,blockers:items.map(i=>({id:i.id,severity:'error',summary:i.text}))}));
}
test('optional roles use actual change and behavioral scope, including a deleted test',()=>{
  assert.deepEqual(reviewRoles(['old.test.ts'],false,true,false),['review','tests']);
  assert.deepEqual(reviewRoles(['app.ts'],true,true,true),['review','tests','security']);
  assert.deepEqual(reviewRoles(['readme.md'],false,true,true),['review','security']);
  assert.deepEqual(reviewRoles(['old.test.ts'],true,false,false),['review']);
});
test('fresh per-model read-only attempts share the verified candidate and aggregate only after valid audit',async t=>{
  const h=createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:['aif-chat']});t.after(()=>h.harness.lifecycle.dispose());await plugin(h.bb);
  const store=new HandoffStore(h.bb.storage.database(),h.bb.log),reviewer=new HandoffReview(store,h.bb);
  const model=(model:string)=>({model,providerId:'codex' as const,reasoningLevel:null});
  const settings=resolveSettings(model('default'),{tests:true,security:true,git:false,reviewer:model('main'),testsModel:model('tests'),securityModel:model('audit')});
  const r=store.start({threadId:'owner',hostId:'h',environmentId:'e',projectId:'p',branch:null,settings,request:'app',contextRefs:[],constraints:[],messageId:'start'});
  const m:Manifest={version:'v',entry:'PLAN.md',format:'x',documents:[{path:'PLAN.md',text:'[x]'}],tasks:[{id:1,title:'app',phase:1,source:'plan',detail:'app',dependsOn:[],kind:'code',files:['app.ts'],done:true}],verification:'проверено'};
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(r.id);
  reviewer.save(r,'execution','base','base');reviewer.save(r,'review','previous',{round:1,candidate:'old'});
  const get=()=>store.get(r.id);
  reviewer.move(r,'fixture','checked',{phase:'verify',taskId:'1',planVersion:'v',candidate:'new',verifyRound:1},{role:'verify',taskId:'1',round:1,selection:model('verify'),message:'verify'});
  function complete(role:string,text:string){
    const a=reviewer.attempt(get(),role,role==='verify'?1:2)!;
    store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId=? WHERE id=?").run(role,a.id);
    store.recordResult({attemptId:a.id,runId:r.id,candidate:'new',planVersion:'v',taskId:'1'},text);return a;
  }
  const verified=complete('verify','Native Verify');reviewer.save(r,'verify',verified.id,{decision:'review'});reviewer.move(get(),'fixture-review','verify',{phase:'review',reviewRound:2});
  const files=['app.ts','old.test.ts'];const c={root:'/checkout',settings,brief:{},read:async()=>m,write:async()=>m,capture:async()=>'new',
    diff:async(base:string)=>({files,diff:base==='base'?'FULL CHANGE':'SINCE R1'}),patch:async()=>({id:''}),apply:async()=>{}};
  for(const [role,model] of [['review','main'],['tests','tests'],['security','audit']]){
    assert.equal(await reviewer.collect(get(),c),null);
    const a=store.db.prepare("SELECT requested,message,resume FROM handoff_attempts WHERE role=?").get(role) as {requested:string;message:string;resume:string};
    assert.equal(JSON.parse(a.requested).model,model);assert.equal(a.resume,'never');assert.match(a.message,/^\/plan /);
    for(const word of ['FULL CHANGE','SINCE R1','Native Verify'])assert.ok(a.message.includes(word));
    if(role==='security')assert.match(a.message,/^\/plan \$aif-security-checklist\b[\s\S]*(?:not applicable|Git is disabled)/i);
    assert.match(a.message,/HANDOFF_MODE: 1/);
    complete(role,report(role,files,role==='security'?[f]:[]));
  }
  const packet=await reviewer.collect(get(),c);assert.equal(packet!.items[0].id,'security.bad-auth');assert.equal(packet!.sources.length,3);
  assert.equal(packet!.sources[0].draft.observations,'Статический обзор снимка.\nПроверен вызывающий модуль.');
  let dispatches=0;
  const reviewRoot = await reviewProject(t);
  await writeFile(join(reviewRoot,'.ai-factory.json'),JSON.stringify({agents:[{id:'universal',skillsDir:'.agents/skills'},{id:'codex',skillsDir:'.codex/skills'}]}));
  await writeFile(join(reviewRoot,'.codex/skills/aif-review/references/check-workflow.mjs'),"throw Error('project JavaScript must not execute')");
  const helper=async(operation:'prepare'|'finish',payload:unknown)=>JSON.parse(await reviewHelper({root:reviewRoot,operation,payload:JSON.stringify(payload)}));
  const explicit={...c,settings:{...settings,check:true,coupling:true,checkModel:model('validator')},helper};
  const items:Finding[]=[packet!.items[0],{...packet!.items[0],id:'tests.weak',section:'suggestion',mandatory:true}];
  const bundle={...packet!,items,sources:packet!.sources.map(s=>s.role==='review'?{...s,checks:[{command:'node release.cjs',seq:37,exit:1,output:'MODULE_NOT_FOUND'}]}:s)};
  await reviewer.validate(get(),explicit,bundle);await reviewer.validate(get(),explicit,bundle);
  const a=store.db.prepare("SELECT requested,message FROM handoff_attempts WHERE role='check'").all() as {message:string;requested:string}[];
  const child=makeThreadResponse({id:'check',providerId:'codex',projectId:r.projectId,parentThreadId:r.threadId,environmentId:r.environmentId});
  h.harness.sdk.stub('threads.spawn',({model,input}:{model:string;input:{text:string}[]})=>{
    dispatches++;assert.equal(model,'validator');assert.match(input[0].text,/FULL CHANGE/);return child;
  });
  h.harness.sdk.stub('threads.get',()=>child);h.harness.sdk.stub('threads.events.list',()=>[]);h.harness.sdk.stub('threads.queuedMessages.list',()=>[]);
  const runtime=new HandoffRuntime(store,h.bb);await runtime.sweep();await runtime.sweep();
  assert.equal(dispatches,1);assert.equal(JSON.parse(a[0].requested).model,'validator');
  assert.match(a[0].message,/FULL CHANGE/);assert.match(a[0].message,/"mode":"snapshot"/);assert.match(a[0].message,/Item 2/);
  assert.match(a[0].message,/review#msg=37/);assert.match(a[0].message,/MODULE_NOT_FOUND/);
  const decision=(id:string,unclear=false)=>({id,verdict:'drop',severity:'unchanged',assessment:unclear?'UNCLEAR':'NOT_REAL',reason:unclear?'unverified: нет покрытия':'Вызов проверяет роль',evidence:'app.ts:10',basisFiles:['app.ts']});
  const decisions=[decision(items[0].id),decision(items[1].id,true)];
  complete('check',JSON.stringify({candidate:'new',round:2,decisions:[{...decisions[0],assessment:'REAL'},decisions[1]]}));
  assert.equal(await reviewer.validate(get(),explicit,bundle),null);
  assert.equal(await reviewer.validate(get(),explicit,bundle),null);
  const correction=reviewer.attempt(get(),'check',2)!;
  assert.equal(correction.state,'reserved');
  store.db.exec('SAVEPOINT invalid_reply');
  try{
    complete('check',JSON.stringify({candidate:'new',round:2,decisions:[]}));
    await assert.rejects(reviewer.validate(get(),explicit,bundle),/неполный пакет/);
    assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='check'").all().length,2);
  }finally{
    store.db.exec('ROLLBACK TO invalid_reply');
    store.db.exec('RELEASE invalid_reply');
  }
  complete('check',JSON.stringify({candidate:'new',round:2,decisions}));
  const checked=await reviewer.validate(get(),explicit,bundle);assert.match(checked!.finished.output,/2 hidden/);assert.match(checked!.finished.output,/WARN.*review-validator unavailable/);
  assert.equal(checked!.decisions[1].assessment,'UNCLEAR');assert.equal(checked!.finished.review.items.length,0);
  for(const [index,list,expected] of [[1,[],false],[2,[{...items[0],id:'other.marker',text:'Issue (confidence: low)'}],true]] as const){
    const fixture={...bundle,sources:[{...bundle.sources[0],attempt:'other-'+index}],items:[...list]};
    const result=await reviewer.validate(get(),{...explicit,settings:{...settings,check:false,coupling:true}},fixture);
    if(!expected){
      const raw=parseReplyGate(result!.finished.output);
      assert.equal(raw.gate?.suggested_next?.command,'/aif-commit');assert.equal(raw.error,null);
      assert.deepEqual(result!.bbReply.gate,{...raw.gate,suggested_next:{...raw.gate!.suggested_next,command:null}});
      assert.equal(result!.bbReply.error,null);assert.equal(result!.bbReply.warning,null);
      const stored=reviewer.read<typeof result>(get(),'review_finish',fixture.sources[0].attempt)!;
      assert.equal(stored.finished.output,result!.finished.output);assert.deepEqual(stored.bbReply,result!.bbReply);
      const trailing={...result!.finished,output:result!.finished.output+'\nextra'};
      assert.ok(handoffReviewReply(trailing).error||handoffReviewReply(trailing).warning);
    }else assert.equal(result!.bbReply.output,result!.finished.output);
    assert.equal(result!.finished.output.includes('review-validation-failed'),expected);
    assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='check'").all().length,2);
  }
  await runtime.sweep();assert.equal(dispatches,1);
  const updated={...bundle,candidate:'changed',sources:[{...bundle.sources[0],attempt:'after-guard-edit'}],items:[]};
  const moved=reviewer.move(get(),'fixture-new-candidate','guard',{candidate:'changed',reviewRound:3});
  const retained=await reviewer.validate(moved,{...explicit,settings:{...settings,check:false},capture:async()=>'changed'},updated);
  assert.ok(retained!.items.some(i=>i.id==='security.bad-auth' && i.text.endsWith('(confidence: low)')));
  reviewer.move(get(),'fixture-restore','inspection',{candidate:'new',reviewRound:2});
  for(const verdict of ['keep','modify']){
    const d={...decision(items[0].id),verdict,assessment:'REAL',modified:'Уточнённая ошибка'};
    assert.match(validatorText([items[0]],[d]).text,new RegExp('Verdict: '+verdict));
  }
  await assert.rejects(reviewer.validate(get(),{...explicit,capture:async()=>'other'},bundle),/изменил/);
  const audit=reviewer.attempt(get(),'security',2)!;
  for(const bad of ['PASS',report('review',files),report('security',files,[],'other'),report('security',files)+'\nextra']){
    assert.throws(()=>reviewSource('security',{...audit,value:bad},get(),files,['1']));
  }
  await assert.rejects(reviewer.collect(get(),{...c,capture:async()=>'drift'}),/изменил/);
  assert.equal(store.db.prepare("SELECT id FROM handoff_attempts WHERE role='coder'").all().length,0);
});
test('installed prepare receives exact snapshot diff including index-only bytes and Git-off uses no Git executable',async t=>{
  const reviewRoot = await reviewProject(t);
  const root=await mkdtemp(join(tmpdir(),'review-source-')),storage=await mkdtemp(join(tmpdir(),'review-vault-')),tools=await mkdtemp(join(tmpdir(),'review-tools-'));
  t.after(async()=>{for(const dir of [root,storage,tools])await rm(dir,{recursive:true,force:true});});
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args]);
  git('init','-qb','main');await writeFile(join(root,'tracked.js'),'original\n');git('add','.');git('-c','user.name=Test','-c','user.email=t@localhost','commit','-qm','base');
  const log=join(tools,'called'),originalPath=process.env.PATH;
  await writeFile(join(tools,'git'),'#!/bin/sh\necho called >> "'+log+'"\nexit 1\n');await chmod(join(tools,'git'),0o755);
  for(const enabled of [true,false]){
    if(!enabled)process.env.PATH=tools+delimiter+originalPath;
    try{
      const ctx={root,runId:randomUUID()},snap=async()=>(await captureCandidate({...ctx,git:enabled,exclude:[]},storage)).id;
      const base=await snap();
      if(enabled){await writeFile(join(root,'tracked.js'),'staged only\n');git('add','tracked.js');await writeFile(join(root,'tracked.js'),'original\n');}
      await writeFile(join(root,'new-'+enabled+'.txt'),'bytes outside Files');
      const candidate=await snap(),delta=await candidateDiff({...ctx,base,candidate},storage);
      if(enabled){assert.match(delta.diff,/diff index "tracked.js"/);assert.match(delta.diff,/\+staged only/);}
      assert.match(delta.diff,/bytes outside Files/);
      const source={mode:'snapshot',base,candidate,files:delta.files,diff:{sha256:createHash('sha256').update(delta.diff).digest('hex')}};
      const json=await reviewHelper({root:reviewRoot,operation:'prepare',payload:JSON.stringify({review:{items:[f]},project_context:'project',diff:delta.diff,source,validator:{available:false,read_only_enforced:false}})});
      const prepared=JSON.parse(json);assert.deepEqual(prepared.source,source);assert.ok(prepared.task.prompt.includes(delta.diff));
    }finally{process.env.PATH=originalPath;}
  }
  await assert.rejects(readFile(log),{code:'ENOENT'});
});

test('compactReviewDiff keeps small diffs verbatim, compacts oversized diffs skipping lockfiles and prioritizing focus files, and resume cancels oversized failed review attempts', async t => {
  const small = '--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-old\n+new\n';
  assert.equal(compactReviewDiff(small, ['app.ts'], 1000), small);

  const lock = '--- a/package-lock.json\n+++ b/package-lock.json\n' + '+line\n'.repeat(500);
  const regular = '--- a/src/a.ts\n+++ b/src/a.ts\n' + '+const a = 1;\n'.repeat(300);
  const focused = '--- a/src/focus.ts\n+++ b/src/focus.ts\n+export const fixed = true;\n';
  const huge = [lock, regular, focused].join('\n');
  const compacted = compactReviewDiff(huge, ['package-lock.json', 'src/a.ts', 'src/focus.ts'], 2000, new Set(['src/focus.ts']));
  assert.ok(compacted.length <= 2200);
  assert.match(compacted, /package-lock\.json \(\+500\/-0, lockfile omitted\)/);
  assert.match(compacted, /export const fixed = true/);
  assert.doesNotMatch(compacted, /\+line\n\+line\n\+line/);

  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const reviewer = new HandoffReview(store, h.bb);
  const settings = resolveSettings({ providerId: 'codex', model: 'm', reasoningLevel: null }, { git: false });
  const run = store.start({ threadId: 'owner', projectId: 'p', environmentId: 'e', hostId: 'h', branch: null, settings, request: 'req', messageId: 'm1', contextRefs: [], constraints: [] });
  const moved = store.transition({ runId: run.id, phase: run.phase, revision: run.revision, eventId: 'rev', decision: 'rev', basis: 'rev' }, { phase: 'review', candidate: 'c1', planVersion: 'p1', reviewRound: 1 }, {
    role: 'review', round: 1, taskId: null, selection: settings.reviewer!, message: 'X'.repeat(130_000), resume: 'never',
  });
  const bad = store.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? AND role='review'").get(run.id) as { id: string };
  store.db.prepare("UPDATE handoff_attempts SET state='failed' WHERE id=?").run(bad.id);
  const { HandoffAttemptError } = await import('../handoff-store.ts');
  store.pause(moved, new HandoffAttemptError(bad.id, 'Context overflow'));
  const paused = store.get(run.id);
  store.resume(paused, 'Повторить с компактным diff');
  const resumed = store.get(run.id);
  assert.equal((store.db.prepare('SELECT state FROM handoff_attempts WHERE id=?').get(bad.id) as { state: string }).state, 'cancelled');
  assert.equal(reviewer.attempt(resumed, 'review', 1), undefined);
});

test('reviewSource and collect accept bare string blocker IDs and pre-prefixed item IDs without double prefixing', async t => {
  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const reviewer = new HandoffReview(store, h.bb);
  const model = { model: 'm', providerId: 'codex' as const, reasoningLevel: null };
  const settings = resolveSettings(model, { git: false, tests: false, security: false });
  const run = store.start({ threadId: 'owner', hostId: 'h', environmentId: 'e', projectId: 'p', branch: null, settings, request: 'app', contextRefs: [], constraints: [], messageId: 'm1' });
  const m: Manifest = { version: 'v', entry: 'PLAN.md', format: 'x', documents: [{ path: 'PLAN.md', text: '[x]' }], tasks: [{ id: 1, title: 'app', phase: 1, source: 'plan', detail: 'app', dependsOn: [], kind: 'code', files: ['app.ts'], done: true }], verification: 'ok' };
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run.id);
  reviewer.save(run, 'execution', 'base', 'base');
  reviewer.move(run, 'v', 'v', { phase: 'verify', taskId: '1', planVersion: 'v', candidate: 'new', verifyRound: 1 }, { role: 'verify', taskId: '1', round: 1, selection: model, message: 'verify' });
  const v = reviewer.attempt(store.get(run.id), 'verify', 1)!;
  store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId='v' WHERE id=?").run(v.id);
  store.recordResult({ attemptId: v.id, runId: run.id, candidate: 'new', planVersion: 'v', taskId: '1' }, 'ok');
  reviewer.save(store.get(run.id), 'verify', v.id, { decision: 'review' });
  reviewer.move(store.get(run.id), 'r', 'r', { phase: 'review', reviewRound: 1 });
  const c = { root: '/checkout', settings, brief: {}, read: async () => m, write: async () => m, capture: async () => 'new', diff: async () => ({ files: ['app.ts'], diff: 'diff' }), patch: async () => ({ id: '' }), apply: async () => {} };
  assert.equal(await reviewer.collect(store.get(run.id), c), null);
  const a = reviewer.attempt(store.get(run.id), 'review', 1)!;
  store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId='r' WHERE id=?").run(a.id);
  const reply = fence('handoff-review', {
    candidate: 'new', round: 1, observations: 'Audit',
    changes: [{ file: 'app.ts', taskId: '1', reason: 'fix', behavior: true }],
    items: [{ ...f, id: 'review.R22' }, { ...f, id: 'R11' }],
  }) + '\n' + fence('aif-gate-result', {
    schema_version: 1, gate: 'review', status: 'fail', blocking: true,
    affected_files: ['app.ts'],
    blockers: ['review.R22', 'R11'],
  });
  store.recordResult({ attemptId: a.id, runId: run.id, candidate: 'new', planVersion: 'v', taskId: '1' }, reply);
  const packet = await reviewer.collect(store.get(run.id), c);
  assert.ok(packet);
  assert.deepEqual(packet.items.map(i => i.id), ['review.R22', 'review.R11']);

  const paused = reviewer.move(store.get(run.id), 'manual_review_required', a.id, { reason: 'External post-push check' });
  reviewer.save(paused, 'manual', String(paused.revision), { reason: 'External post-push check', attempt: a.id });
  await reviewer.owner(paused, { ...c, terminalCommit: async () => ({ status: 'not_required', sha: null }) }, 'approve_done', 'Accepted after manual review');
  assert.equal(store.get(run.id).phase, 'done');
  assert.equal(store.get(run.id).reason, 'Accepted after manual review');
});

test('compactReviewDiff handles candidateDiff worktree/index headers, binary blobs, and git diff cleanly, and oversized check resume clears review_prepared cache', async t => {
  const candidateStyle = [
    'diff worktree "src/a.ts" file 100644 h1 → file 100644 h2',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,300 @@',
    ...Array(200).fill('+const a = 1;'),
    'diff index "src/a.ts" file 100644 h1 → file 100644 h3',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    '+export const staged = true;',
    'diff worktree "assets/logo.png" absent - - → file 100644 h4',
    'Binary blobs - h4',
    'before-base64 ',
    'after-base64 ' + 'QUFB'.repeat(400),
    'diff worktree "bun.lockb" file 100644 h5 → file 100644 h6',
    'Binary blobs h5 h6',
    'before-base64 ' + 'QkJC'.repeat(200),
    'after-base64 ' + 'Q0ND'.repeat(200),
    'diff worktree "src/focus.ts" file 100644 h7 → file 100644 h8',
    '--- a/src/focus.ts',
    '+++ b/src/focus.ts',
    '@@ -1,1 +1,1 @@',
    '+export const ok = true;',
  ].join('\n');
  const compactCandidate = compactReviewDiff(
    candidateStyle,
    ['src/a.ts', 'assets/logo.png', 'bun.lockb', 'src/focus.ts'],
    2000,
    new Set(['src/focus.ts']),
  );
  assert.doesNotMatch(compactCandidate, /unknown \(\+0\/-0\)/);
  assert.match(compactCandidate, /- assets\/logo\.png \(binary omitted\)/);
  assert.match(compactCandidate, /- bun\.lockb \(binary, lockfile omitted\)/);
  assert.doesNotMatch(compactCandidate, /after-base64 QUFB/);
  assert.match(compactCandidate, /diff worktree "src\/focus\.ts"/);
  assert.match(compactCandidate, /export const ok = true/);

  const gitDiff = [
    'diff --git a/src/one.ts b/src/one.ts',
    'index 111..222 100644',
    '--- a/src/one.ts',
    '+++ b/src/one.ts',
    '@@ -1 +1,120 @@',
    ...Array(120).fill('+const one = 1;'),
    'diff --git a/src/two.ts b/src/two.ts',
    'index 333..444 100644',
    '--- a/src/two.ts',
    '+++ b/src/two.ts',
    '@@ -1 +1 @@',
    '+const two = 2;',
  ].join('\n');
  const compactGit = compactReviewDiff(gitDiff, ['src/one.ts', 'src/two.ts'], 1800, new Set(['src/two.ts']));
  assert.equal((compactGit.match(/^- src\/one\.ts /gm) ?? []).length, 1);
  assert.equal((compactGit.match(/^- src\/two\.ts /gm) ?? []).length, 1);
  assert.match(compactGit, /diff --git a\/src\/two\.ts b\/src\/two\.ts[\s\S]*const two = 2/);

  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const settings = resolveSettings({ providerId: 'codex', model: 'm', reasoningLevel: null }, { git: false });
  const run = store.start({ threadId: 'owner', projectId: 'p', environmentId: 'e', hostId: 'h', branch: null, settings, request: 'req', messageId: 'm2', contextRefs: [], constraints: [] });
  const moved = store.transition({ runId: run.id, phase: run.phase, revision: run.revision, eventId: 'chk', decision: 'chk', basis: 'chk' }, { phase: 'review', candidate: 'c1', planVersion: 'p1', reviewRound: 1 }, {
    role: 'check', round: 1, taskId: null, selection: settings.reviewer!, message: 'Y'.repeat(130_000), resume: 'never',
  });
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'review_prepared','rev-attempt-1',?)").run(run.id, JSON.stringify({ huge: true }));
  const bad = store.db.prepare("SELECT id FROM handoff_attempts WHERE runId=? AND role='check'").get(run.id) as { id: string };
  store.db.prepare("UPDATE handoff_attempts SET state='failed' WHERE id=?").run(bad.id);
  const { HandoffAttemptError } = await import('../handoff-store.ts');
  store.pause(moved, new HandoffAttemptError(bad.id, 'Context overflow'));
  store.resume(store.get(run.id), 'Повторить check');
  assert.equal((store.db.prepare('SELECT state FROM handoff_attempts WHERE id=?').get(bad.id) as { state: string }).state, 'cancelled');
  assert.equal(store.db.prepare("SELECT 1 FROM handoff_versions WHERE runId=? AND kind='review_prepared'").get(run.id), undefined);
});

test('canonical core: git=true Review sends stat-only summary without inline diff, deduplicates finding history, and focuses validator diff to finding files', async t => {
  const historyRows = [
    { version: 'r1/review.R1', value: JSON.stringify({ finding: { ...f, id: 'review.R1', text: 'First bug' }, decision: null }) },
    { version: 'r1/review.R2', value: JSON.stringify({ finding: { ...f, id: 'review.R2', text: 'Second bug' }, decision: { id: 'review.R2', assessment: 'REAL', verdict: 'keep' } }) },
    { version: 'r2/review.R1', value: JSON.stringify({ finding: { ...f, id: 'review.R1', text: 'First bug' }, decision: { id: 'review.R1', assessment: 'NOT_REAL', verdict: 'drop' } }) },
    { version: 'r2/review.R2', value: JSON.stringify({ finding: { ...f, id: 'review.R2', text: 'Second bug updated' }, decision: { id: 'review.R2', assessment: 'REAL', verdict: 'keep' } }) },
  ];
  const deduped = JSON.parse(compactFindingHistory(historyRows));
  assert.deepEqual(deduped.resolvedIds, ['review.R1']);
  assert.equal(deduped.open.length, 1);
  assert.equal(deduped.open[0].id, 'review.R2');
  assert.equal(deduped.open[0].text, 'Second bug updated');

  const multiDiff = [
    'diff worktree "src/a.ts" file 100644 h1 → file 100644 h2',
    '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '+SECRET_INLINE_BODY_A',
    'diff worktree "src/b.ts" file 100644 h3 → file 100644 h4',
    '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1 +1 @@', '+FOCUS_BODY_B',
  ].join('\n');
  const focused = focusReviewDiff(multiDiff, ['src/a.ts', 'src/b.ts'], new Set(['src/b.ts']), 10_000);
  assert.match(focused, /FOCUS_BODY_B/);
  assert.doesNotMatch(focused, /SECRET_INLINE_BODY_A/);
  assert.match(diffStatSummary(multiDiff, ['src/a.ts', 'src/b.ts']), /- src\/a\.ts \(\+1\/-0\)/);

  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'] });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const reviewer = new HandoffReview(store, h.bb);
  const model = { model: 'm', providerId: 'codex' as const, reasoningLevel: null };
  const settings = resolveSettings(model, { git: true, tests: false, security: false });
  const run = store.start({ threadId: 'owner', hostId: 'h', environmentId: 'e', projectId: 'p', branch: 'main', settings, request: 'req', contextRefs: [], constraints: [], messageId: 'm-git' });
  const m: Manifest = { version: 'v', entry: 'PLAN.md', format: 'x', documents: [{ path: 'PLAN.md', text: '[x]' }], tasks: [{ id: 1, title: 'app', phase: 1, source: 'plan', detail: 'app', dependsOn: [], kind: 'code', files: ['src/a.ts', 'src/b.ts'], done: true }], verification: 'ok' };
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run.id);
  reviewer.save(run, 'execution', 'base', 'base');
  reviewer.move(run, 'v', 'v', { phase: 'verify', taskId: '1', planVersion: 'v', candidate: 'new', verifyRound: 1 }, { role: 'verify', taskId: '1', round: 1, selection: model, message: 'verify' });
  const v = reviewer.attempt(store.get(run.id), 'verify', 1)!;
  store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId='v' WHERE id=?").run(v.id);
  store.recordResult({ attemptId: v.id, runId: run.id, candidate: 'new', planVersion: 'v', taskId: '1' }, 'ok');
  reviewer.save(store.get(run.id), 'verify', v.id, { decision: 'review' });
  reviewer.move(store.get(run.id), 'r', 'r', { phase: 'review', reviewRound: 1 });
  const c = { root: '/checkout', settings, brief: {}, read: async () => m, write: async () => m, capture: async () => 'new', diff: async () => ({ files: ['src/a.ts', 'src/b.ts'], diff: multiDiff }), patch: async () => ({ id: '' }), apply: async () => {} };
  assert.equal(await reviewer.collect(store.get(run.id), c), null);
  const rev = reviewer.attempt(store.get(run.id), 'review', 1)!;
  assert.match(rev.message, /Review scope rule:/);
  assert.match(rev.message, /- src\/a\.ts \(\+1\/-0\)/);
  assert.doesNotMatch(rev.message, /SECRET_INLINE_BODY_A/, 'git=true Review must not inline raw diff into initial prompt');
  assert.doesNotMatch(rev.message, /FOCUS_BODY_B/, 'git=true Review must not inline raw diff into initial prompt');

  // Previously resolved findings must NOT be resurrected as (confidence: low) when their basisFiles change later.
  const reviewRoot = await reviewProject(t);
  const helper = async (operation: 'prepare' | 'finish', payload: unknown) =>
    JSON.parse(await reviewHelper({ root: reviewRoot, operation, payload: JSON.stringify(payload) }));
  reviewer.save(store.get(run.id), 'finding', 'old-key/review.R01', {
    finding: { ...f, id: 'review.R01', files: ['src/b.ts'], basisFiles: ['src/b.ts'] },
    candidate: 'old-cand',
    round: 1,
    decision: { id: 'review.R01', assessment: 'NOT_REAL', verdict: 'drop', severity: 'unchanged', reason: 'Устранено в текущем кандидате.', evidence: 'fixed', basisFiles: ['src/b.ts'] },
  });
  const emptyPacket = {
    sources: [{ role: 'review' as const, attempt: 'fresh-review-key', thread: 'r', draft: { candidate: 'new', round: 1, observations: 'Clean', changes: [], items: [], resolved: [] }, gate: null }],
    items: [], base: 'base', candidate: 'new', round: 1, previous: null, files: ['src/a.ts', 'src/b.ts'], diff: multiDiff,
  };
  const validated = await reviewer.validate(store.get(run.id), { ...c, settings: { ...settings, check: false }, helper }, emptyPacket);
  assert.ok(validated);
  assert.equal(validated.items.length, 0, 'resolved finding must not be resurrected as (confidence: low)');
  assert.equal(validated.finished.output.includes('review-validation-failed'), false);

  // Comma-separated multi-task changes[].taskId (e.g. "1,2") expands cleanly and validates against tasks.
  const multiTaskReply = fence('handoff-review', {
    candidate: 'new', round: 1, observations: 'Shared helper',
    changes: [{ file: 'src/shared.ts', taskId: '1,2', reason: 'Shared helper', behavior: true }],
    items: [],
  }) + '\n' + fence('aif-gate-result', {
    schema_version: 1, gate: 'review', status: 'pass', blocking: false, affected_files: ['src/shared.ts'], blockers: [],
  });
  const parsedMulti = reviewSource('review', { ...rev, value: multiTaskReply }, store.get(run.id), ['src/shared.ts'], ['1', '2']);
  assert.deepEqual(parsedMulti.draft.changes.map(ch => ch.taskId), ['1', '2']);

  // Non-skill shell hints in suggested_next.command (e.g. "test-bench .") on FAIL are normalized to null,
  // while actual skill bypass attempts (e.g. "/aif-commit") are still rejected.
  const shellHintReply = fence('handoff-review', {
    candidate: 'new', round: 1, observations: 'Bench pending',
    changes: [],
    items: [{ id: 'review.R19', section: 'critical', text: 'Bench not run', files: ['src/shared.ts'], input: 'bench', expected: 'pass', actual: 'exit 2', impact: 'untested', evidence: 'log', mandatory: true, basisFiles: ['src/shared.ts'], taskIds: [1] }],
  }) + '\n' + fence('aif-gate-result', {
    schema_version: 1, gate: 'review', status: 'fail', blocking: true, affected_files: ['src/shared.ts'],
    blockers: [{ id: 'review.R19', severity: 'error', file: 'src/shared.ts', summary: 'Bench not run' }],
    suggested_next: { command: 'test-bench .', reason: 'Run after push.' },
  });
  const parsedShellHint = reviewSource('review', { ...rev, value: shellHintReply }, store.get(run.id), ['src/shared.ts'], ['1', '2']);
  assert.equal(parsedShellHint.gate?.suggested_next?.command, null);
  assert.equal(parsedShellHint.gate?.suggested_next?.reason, 'Run after push.');

  const bypassReply = shellHintReply.replace('"test-bench ."', '"/aif-commit"');
  assert.throws(() => reviewSource('review', { ...rev, value: bypassReply }, store.get(run.id), ['src/shared.ts'], ['1', '2']), /suggested_next\.command/);

  // Canonical closure-first convergence guard: if round 1 had blocker review.R1, and round 2 closes R1
  // but introduces a brand-new blocker review.R2, Handoff stops rework ping-pong and escalates to manual review.
  const cfRun = store.start({ threadId: 'cf-owner', hostId: 'h', environmentId: 'e', projectId: 'p', branch: null,
    settings: resolveSettings(model, { git: true, check: false, tests: false, security: false, reviewLimit: 3 }),
    request: 'cf', contextRefs: [], constraints: [], messageId: 'cf-start' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(cfRun.id);
  const cfManifest: Manifest = { version: 'v1', entry: 'PLAN.md', format: 'x',
    documents: [{ path: 'PLAN.md', text: '- [x] Task 1: app' }],
    tasks: [{ id: 1, title: 'app', phase: 1, source: 'plan', detail: 'app', dependsOn: [], kind: 'code', files: ['src/a.ts'], done: true }],
    verification: 'ok' };
  reviewer.save(cfRun, 'execution', 'base', 'base');
  reviewer.save(cfRun, 'review', 'previous', { round: 1, candidate: 'cand-r1' });
  reviewer.save(cfRun, 'review_packet', 'att-r1', { candidate: 'cand-r1', round: 1, sources: [] });
  reviewer.save(cfRun, 'review_finish', 'att-r1', {
    candidate: 'cand-r1', items: [], decisions: [],
    finished: { output: '', warnings: [], counters: {}, review: { items: [] } },
    bbReply: { output: '', error: null, warning: null, gate: { schema_version: 1, gate: 'review', status: 'fail', blocking: true,
      blockers: [{ id: 'review.R1', severity: 'error', file: 'src/a.ts', summary: 'Old bug' }], affected_files: ['src/a.ts'], suggested_next: null } },
  });
  reviewer.move(cfRun, 'fixture-v', 'ok', { phase: 'verify', taskId: '1', planVersion: 'v1', candidate: 'cand-r2', verifyRound: 1 },
    { role: 'verify', taskId: '1', round: 1, selection: model, message: 'verify' });
  const cfVer = reviewer.attempt(store.get(cfRun.id), 'verify', 1)!;
  store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId='v' WHERE id=?").run(cfVer.id);
  store.recordResult({ attemptId: cfVer.id, runId: cfRun.id, candidate: 'cand-r2', planVersion: 'v1', taskId: '1' }, 'Verify pass');
  reviewer.save(store.get(cfRun.id), 'verify', cfVer.id, { decision: 'review' });
  reviewer.move(store.get(cfRun.id), 'fixture-r2', cfVer.id, { phase: 'review', reviewRound: 2 });
  const cfCtx = { root: '/checkout', settings: resolveSettings(model, { git: true, check: false, tests: false, security: false, reviewLimit: 3 }),
    brief: {}, read: async () => cfManifest, write: async () => cfManifest, capture: async () => 'cand-r2',
    diff: async () => ({ files: ['src/a.ts'], diff: 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1;\n' }),
    patch: async () => ({ id: '' }), apply: async () => {}, helper };
  await reviewer.advance(store.get(cfRun.id), cfCtx);
  const cfRev = reviewer.attempt(store.get(cfRun.id), 'review', 2)!;
  store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId='r2' WHERE id=?").run(cfRev.id);
  const cfReply = fence('handoff-review', {
    candidate: 'cand-r2', round: 2, observations: 'R1 fixed, found new R2',
    changes: [{ file: 'src/a.ts', taskId: '1', reason: 'fix', behavior: true }],
    resolved: [{ id: 'review.R1', evidence: 'Fixed in src/a.ts', basisFiles: ['src/a.ts'] }],
    items: [{ id: 'review.R2', section: 'critical', text: 'Brand new blocker', files: ['src/a.ts'],
      input: 'in', expected: 'exp', actual: 'act', impact: 'imp', evidence: 'ev', mandatory: true, basisFiles: ['src/a.ts'], taskIds: [1] }],
  }) + '\n' + fence('aif-gate-result', {
    schema_version: 1, gate: 'review', status: 'fail', blocking: true, affected_files: ['src/a.ts'],
    blockers: [{ id: 'review.R2', severity: 'error', file: 'src/a.ts', summary: 'Brand new blocker' }],
    suggested_next: { command: '/aif-fix', reason: 'Fix R2' },
  });
  store.recordResult({ attemptId: cfRev.id, runId: cfRun.id, candidate: 'cand-r2', planVersion: 'v1', taskId: '1' }, cfReply);
  await reviewer.advance(store.get(cfRun.id), cfCtx);
  const afterCf = store.get(cfRun.id);
  assert.equal(afterCf.phase, 'review', 'closure-first must stop rework ping-pong in review phase');
  assert.match(afterCf.reason ?? '', /Все прежние блокеры Review закрыты.*review\.R2/);
  assert.ok(reviewer.read(afterCf, 'manual', String(afterCf.revision)), 'closure-first must save manual review pause');
});
