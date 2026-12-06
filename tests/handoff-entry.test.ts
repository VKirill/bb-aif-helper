import test from 'node:test';
import grillingText from '../lib/grilling-text.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext, makeMessageDispatchHookContext } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { PLUGIN_SKILLS } from '../model.ts';
import { HandoffStore } from '../handoff-store.ts';
import { handoffEntryFacts } from '../reader.ts';

test('direct planning ignores Explore files; research uses the Codex installation regardless of manifest order', async t => {
  const {mkdtemp,mkdir,writeFile,rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(),'handoff-entry-facts-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const agents = [{id:'universal',skillsDir:'.agents/skills'},{id:'codex',skillsDir:'.codex/skills'}];
  await writeFile(join(root,'.ai-factory.json'),JSON.stringify({agents}));
  const folder = join(root,'.codex/skills/aif-explore');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,'SKILL.md'),'# Explore');
  assert.deepEqual(await handoffEntryFacts({root,gitEnabled:false}),{explore:true,grilling:false,branch:null});
  await writeFile(join(folder,'SKILL.md'),'# Explore\n<!-- aif-ext:aif-ext-grilling:aif-explore:prepend:start -->');
  assert.deepEqual(await handoffEntryFacts({root,gitEnabled:false}),{explore:true,grilling:true,branch:null});
  await writeFile(join(root,'.ai-factory.json'),JSON.stringify({agents:[agents[1]]}));
  await writeFile(join(folder,'SKILL.md'),'x'.repeat(1024*1024+1));
  assert.deepEqual(await handoffEntryFacts({root,gitEnabled:false,inspectExplore:false}),{explore:false,grilling:false,branch:null});
  await assert.rejects(handoffEntryFacts({root,gitEnabled:false}),/1 MiB/);
});

test('handoffEntryFacts discovers Claude-only AI Factory installations without requiring Codex', async t => {
  const {mkdtemp,mkdir,writeFile,rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(),'handoff-entry-claude-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'.ai-factory.json'),JSON.stringify({agents:[{id:'claude',skillsDir:'.claude/skills'}]}));
  const folder = join(root,'.claude/skills/aif-explore');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,'SKILL.md'),'# Explore\n<!-- aif-ext:aif-ext-grilling:aif-explore:prepend:start -->');
  assert.deepEqual(await handoffEntryFacts({root,gitEnabled:false}),{explore:true,grilling:true,branch:null});
});

for (const nativeGrilling of [true,false]) test(`one accepted Enter and interview continuation after reload, native Grilling=${nativeGrilling}`, async t => {
  const parent = 'thr_entry', neighbor = 'thr_neighbor';
  let live = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: [...PLUGIN_SKILLS],
    experimental_callHostRpc: async ({ method }) => method === 'handoffEntryFacts' ? { grilling: nativeGrilling, branch: 'main' } : 'strict' });
  t.after(() => live.harness.lifecycle.dispose());
  let thread = makeThreadResponse({ id: parent, projectId: 'proj', environmentId: 'env', providerId: 'codex', status: 'active', runtime: { displayStatus: 'active' } });
  let activeWorkflowCount = 1, stops = 0, sends = 0, seq = 0;
  let pending = false;
  const previous = { providerId: 'codex', model: 'old', reasoningLevel: 'low' };
  const planner = { model: 'new', reasoningLevel: 'high' };
  const updates: unknown[] = [];
  const stopped: string[] = [];
  const events: any[] = [];
  function event(type: string, data: unknown, turnId?: string) {
    events.push({ type, seq: ++seq, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, data });
  }
  function message(requestId: string, text: string, fields: Record<string, unknown> = {}) {
    event('client/turn/requested', { requestId, initiator: 'user', senderThreadId: null, input: [{ type: 'text', text }], execution: planner, ...fields });
  }
  function accept(id: string) { event('turn/input/accepted', { clientRequestId: id, providerThreadId: 'session' },id); }
  function stubs() {
    const sdk = live.harness.sdk;
    sdk.stub('threads.get', ({ threadId }: { threadId: string }) => ({ ...thread, id: threadId, parentThreadId: threadId === parent ? null : parent }));
    sdk.stub('threads.list', () => [{ ...thread, activity: { activeWorkflowCount } }]);
    sdk.stub('threads.defaultExecutionOptions', () => previous);
    sdk.stub('threads.queuedMessages.list', () => []);
    sdk.stub('threads.stop', ({ threadId }: { threadId: string }) => { stopped.push(threadId); stops++; return { ok: true }; });
    sdk.stub('threads.update', (input: unknown) => { updates.push(input); return thread; });
    sdk.stub('threads.send', () => { sends++; throw new Error('unexpected send'); });
    sdk.stub('threads.interactions.list', () => pending ? [{ id: 'existing' }] : []);
    sdk.stub('environments.get', () => ({ id: 'env', hostId: 'host', projectId: 'proj', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
    sdk.stub('threads.events.list', (q: { types?: string[]; afterSeq?: string; order: string; limit: string }) => {
      const selected = events.filter(e => e.seq > Number(q.afterSeq ?? 0) && (!q.types || q.types.includes(e.type)));
      return (q.order === 'desc' ? selected.reverse() : selected).slice(0,Number(q.limit));
    });
    sdk.stub('providers.models', async () => ({ providers: [{ id: 'codex', available: true }], models: [{
      model: 'new', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }));
  }
  const rpc = (name: string, input = {}) => live.harness.behavior.callRpc(name,{ threadId: parent, ...input }) as Promise<any>;
  const tick = () => live.harness.behavior.emitThreadEvent('experimental_thread.events',{ thread, sequence: seq });
  const instructions = async (id: string) => (await live.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
    thread: { id }, project: { id: 'proj' } }))).instructions;
  stubs(); await plugin(live.bb);
  await rpc('setHandoffSettings',{scope:'project',patch:{explore:true,grilling:true}});
  message('queued-before','до активации');
  assert.equal((await rpc('enableHandoff',{ previous })).mode,'pending_if_busy');
  const cancelled = await rpc('stopHandoff',{ toAif:false });
  assert.equal(cancelled.mode,'off');
  assert.equal(cancelled.localAif,false);
  assert.equal(stops,0);
  assert.equal((await rpc('enableHandoff',{ previous })).mode,'pending_if_busy');
  thread = makeThreadResponse({ ...thread, status: 'idle', runtime: { displayStatus: 'idle' } });
  await tick();
  assert.equal(stops,0);
  pending = true; activeWorkflowCount = 0;
  await tick();
  assert.equal(stops,0);
  pending = false;
  await tick();
  assert.equal((await rpc('handoffMode')).mode,'armed');
  assert.deepEqual(updates,[],'arming Handoff must preserve the user thread model');
  assert.doesNotMatch(await instructions(neighbor) ?? '', /--grilling/);
  const activation = (await rpc('handoffMode')).activation;
  const itemId = parent + '/' + activation;
  const mention = live.harness.inspection.registrations.mentionProviders.find(p => p.id === 'handoff')!;
  assert.ok(mention);
  const context = (await mention.resolve(itemId)).context;
  function checkSources(configuration: string, markedInput: string) {
    assert.match(configuration, /\$aif-explore --grilling/);
    assert.match(configuration, /handoff-brief/);
    assert.equal(configuration.split(grillingText).length - 1,nativeGrilling ? 0 : 1);
    assert.match(markedInput, /\$aif-explore --grilling/);
    assert.match(markedInput, /handoff-brief/);
    assert.equal(markedInput.split(grillingText).length - 1,nativeGrilling ? 0 : 1);
  }
  checkSources(await instructions(parent) ?? '',context);
  const hook = live.harness.inspection.registrations.hooks['message.dispatch']!;
  const dispatch = makeMessageDispatchHookContext({thread:{id:parent},requestedExecution:planner,initiator:'user',senderThreadId:null});
  assert.equal((await hook(dispatch)).action,'reject');
  assert.equal((await hook({...dispatch,originPluginId:'provider-codex'})).action,'proceed');
  const resource = {kind:'plugin' as const,pluginId:'aif-chat',itemId:'handoff:'+itemId,label:'Handoff'};
  assert.equal((await hook({...dispatch,input:{text:'@Handoffзадача',blocks:[{type:'text',text:'@Handoffзадача',mentions:[{start:0,end:8,resource}]}]}})).action,'proceed');
  accept('queued-before');
  message('system','служебное сообщение',{ initiator:'system' }); accept('system');
  message('retry','старый текст',{ retryOfRequestId: 'queued-before' }); accept('retry');
  await tick();
  assert.equal(await rpc('handoffStatus'),null);
  const request = '  Давай второй вариант\n  ';
  message('first',request,{ input: [{ type:'text',text:'@Handoff'+request,
    mentions:[{start:0,end:8,resource:{kind:'plugin',pluginId:'aif-chat',itemId:'handoff:'+itemId,label:'Handoff'}}] },
    {type:'text',visibility:'agent-only',text:context},{ type:'localFile',path:'materials.txt' }] });
  await tick();
  assert.equal(await rpc('handoffStatus'),null);
  accept('first'); await tick(); await tick();
  const run = await rpc('handoffStatus');
  assert.equal(run.request,request);
  assert.equal(run.contextRefs.length,2);
  assert.equal(run.threadId,parent);
  assert.equal(run.branch,'main');
  event('system/userQuestion/lifecycle',{ payload: { kind:'user_question', questions:[{ prompt:'Какой срок?' }] }, status:'pending' },'first');
  await tick();
  live = await live.harness.lifecycle.reload(plugin); stubs();
  assert.equal((await rpc('handoffStatus')).question,'Какой срок?');
  const restored = live.harness.inspection.registrations.mentionProviders.find(p => p.id === 'handoff')!;
  checkSources(await instructions(parent) ?? '',(await restored.resolve(itemId)).context);
  event('system/userQuestion/lifecycle',{ payload:{ kind:'user_question',questions:[{ prompt:'Какой срок?' }] }, status:'resolved',
    resolution: { kind:'user_answer', answers:{ deadline:{freeText:'Завтра'} } } },'first');
  event('turn/completed',{ status:'completed' },'first');
  message('answer','Завтра'); accept('answer'); await tick();
  assert.equal((await rpc('handoffStatus')).id,run.id);
  assert.equal((await rpc('handoffStatus')).question,null);
  event('item/completed',{item:{type:'agentMessage',text:'Вопрос «Какой срок?» закрыт. Все решения согласованы.'}},'answer');
  event('turn/completed',{status:'completed'},'answer'); await tick();
  const waiting = await rpc('handoffStatus');
  assert.match(waiting.reason,/handoff-brief/);
  assert.match(waiting.reason,/отправьте/i);
  await tick();
  assert.equal((await rpc('handoffStatus')).revision, waiting.revision);
  message('resume','Продолжай'); accept('resume'); await tick();
  assert.equal((await rpc('handoffStatus')).reason,null);
  const store = new HandoffStore(live.bb.storage.database(), live.bb.log);
  assert.equal(store.db.prepare('SELECT id FROM handoff_runs').all().length,1);
  const children = ['child-a','child-b'];
  for (const id of children) {
    store.db.prepare('INSERT INTO handoff_tasks VALUES (?,?,?)').run(run.id,id,'{}');
    const current = store.get(run.id);
    store.transition({ runId: run.id, revision: current.revision, phase: current.phase, eventId: id, decision: 'dispatch', basis: id }, {},
      { role: 'coder', taskId: id, round: 1, selection: { providerId: 'codex', ...planner }, message: id });
    store.db.prepare("UPDATE handoff_attempts SET state='sent',threadId=? WHERE runId=? AND taskId=?").run(id,run.id,id);
  }
  stopped.length = 0;
  assert.equal((await rpc('stopHandoff',{ toAif:true })).mode,'off');
  assert.deepEqual(stopped.sort(),[...children].sort());
  assert.equal(store.get(run.id).phase,'stopped');
  assert.deepEqual(updates,[],'stopping Handoff must preserve the user thread model');
  assert.match(await instructions(parent) ?? '', /AI Factory mode/);
  assert.doesNotMatch(await instructions(neighbor) ?? '', /AI Factory mode/);
  assert.equal((await rpc('enableHandoff',{ previous })).mode,'armed');
  const disabled = await rpc('stopHandoff',{ toAif:false });
  assert.equal(disabled.mode,'off');
  assert.equal(disabled.localAif,false);
  assert.doesNotMatch(await instructions(parent) ?? '', /AI Factory mode/);
  assert.equal(sends,0);
});

test('research choices survive reload only in their thread; direct Enter reserves the planner without an interview', async t => {
  const thread = (id: string) => makeThreadResponse({id,projectId:'project',environmentId:'env',providerId:'codex',status:'idle'});
  const planner = {providerId:'codex',model:'planner',reasoningLevel:'high'};
  const researcher = {...planner,model:'researcher',reasoningLevel:null};
  let exploreInstalled = true;
  const rows: any[] = [];
  const draftRows = new Map<string,any[]>();
  const purged = new Set<string>();
  let live = createFakePluginHost({pluginId:'aif-chat',experimental_hostEntry:true,agentSkillIds:[...PLUGIN_SKILLS],
    experimental_callHostRpc:async ({method}) => {
      if (method === 'handoffEntryFacts') return {explore:exploreInstalled,grilling:false,branch:null};
      if (method === 'handoffConfig') return 'normal';
      if (method === 'planDestination') return {checkout:'/project',artifact:'/project/PLAN.md',entry:'PLAN.md',exists:false,
        layout:'classic',base:null,branch:null,prepared:false,plan:'PLAN.md',plans:'plans'};
      if (method === 'preparePlanBranch') return {ok:true};
      throw new Error(method);
    }});
  t.after(() => live.harness.lifecycle.dispose());
  function stub() {
    const sdk = live.harness.sdk;
    sdk.stub('threads.experimental_listAncestors', ({threadIds}:{threadIds:string[]}) => ({threads:threadIds
      .filter(id=>!purged.has(id)).map(threadId=>({threadId,ancestorIds:[]}))}));
    sdk.stub('threads.get', ({threadId}:{threadId:string}) => thread(threadId));
    sdk.stub('threads.list', () => []);
    sdk.stub('threads.interactions.list', () => []);
    sdk.stub('threads.defaultExecutionOptions', () => planner);
    sdk.stub('threads.update', ({threadId}:{threadId:string}) => thread(threadId));
    sdk.stub('threads.stop', () => ({ok:true}));
    sdk.stub('threads.events.list', (q:{threadId:string;afterSeq?:string;order:string;limit:string;types?:string[]}) => {
      const events = (q.threadId === 'direct' ? rows : draftRows.get(q.threadId) ?? [])
        .filter(e=>e.seq>Number(q.afterSeq ?? 0) && (!q.types || q.types.includes(e.type)));
      return (q.order === 'desc' ? events.reverse() : events).slice(0,Number(q.limit));
    });
    sdk.stub('environments.get', () => ({id:'env',projectId:'project',hostId:'host',path:'/project',status:'ready',lifecycle:{phase:'active'}}));
    sdk.stub('providers.models', async () => ({providers:[{id:'codex',available:true}],models:[planner,researcher].map((p,i)=>({
      model:p.model,isDefault:i===0,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}))}));
  }
  stub(); await plugin(live.bb);
  const rpc = (name:string,threadId:string,input={}) => live.harness.behavior.callRpc(name,{threadId,...input}) as Promise<any>;
  const arm = (id:string) => rpc('enableHandoff',id,{previous:planner});
  const prompt = async (id:string,activation:string) => (await live.harness.inspection.registrations.mentionProviders
    .find(p=>p.id === 'handoff')!.resolve(id+'/'+activation)).context;
  const prepareDraft = (research: {explore:boolean;grilling?:boolean}) => live.harness.behavior.callRpc('prepareHandoffDraft',
    {projectId:'project',previous:planner,research}) as Promise<{id:string}>;
  const configure = (id:string) => live.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({thread:{id},project:{id:'project'}}));
  const dispatchDraft = (id:string,marker:string,label:string) => {
    const resource = {kind:'plugin' as const,pluginId:'aif-chat',itemId:'handoff:'+marker,label};
    const text = 'Задача@'+label;
    return makeMessageDispatchHookContext({thread:{id,status:'pending'},project:{id:'project'},initiator:'user',
      senderThreadId:null,parentThreadId:null,requestedExecution:planner,input:{text,
        blocks:[{type:'text',text,mentions:[{start:6,end:text.length,resource}]}]}});
  };
  const requested = (input:ReturnType<typeof dispatchDraft>['input']['blocks']) => ({seq:1,type:'client/turn/requested',scope:{kind:'thread'},
    data:{requestId:'first',target:{kind:'thread-start'},initiator:'user',input,execution:planner}});
  const accepted = {seq:2,type:'turn/input/accepted',scope:{kind:'turn',turnId:'first'},data:{clientRequestId:'first',providerThreadId:'s'}};
  const deleted = (id:string,status:'pending'|'starting'|'active') => live.harness.behavior.emitThreadEvent('thread.deleted',
    {thread:makeThreadResponse({...thread(id),status,deletedAt:Date.now()})});
  const tick = (id:string,status:'starting'|'idle'='idle') => live.harness.behavior.emitThreadEvent('experimental_thread.events',
    {thread:makeThreadResponse({...thread(id),status}),sequence:draftRows.get(id)?.length ?? 0});
  const hook = live.harness.inspection.registrations.hooks['message.dispatch']!;
  const preparing = dispatchDraft('preparing','preparing/wait','Подготовка Handoff');
  const mention = live.harness.inspection.registrations.mentionProviders.find(p=>p.id === 'handoff')!;
  await assert.rejects(async()=>mention.resolve('preparing/wait'),/Дождитесь подготовки Handoff/);
  assert.equal((await hook(preparing)).action,'reject');
  // Root composer has no thread ID when the owner selects Handoff.
  for (const [index,research] of [{explore:false},{explore:true,grilling:false},{explore:true,grilling:true}].entries()) {
    const id = 'new-'+index;
    const draft = await prepareDraft(research);
    const marker = 'draft/'+draft.id;
    const dispatch = dispatchDraft(id,marker,'Handoff');
    if (index === 0) {
      const unfinished = {...dispatch,input:{text:dispatch.input.text+' '+preparing.input.text,
        blocks:[...dispatch.input.blocks,...preparing.input.blocks]}};
      assert.deepEqual(await hook(unfinished),{action:'reject',message:'Дождитесь подготовки Handoff и отправьте задачу ещё раз.'});
      const discarded = dispatchDraft('discarded',marker,'Handoff');
      assert.equal((await hook(discarded)).action,'proceed');
      assert.equal((await hook(dispatch)).action,'reject');
      // A later hook rejects the first Enter. BB deletes only its pending thread.
      await deleted('discarded','pending');
    }
    if (index === 1) {
      assert.equal((await hook(dispatchDraft('old-orphan',marker,'Handoff'))).action,'proceed');
      assert.equal((await hook(dispatch)).action,'reject');
      // A purged thread with no recorded admission can outlive the plugin event.
      purged.add('old-orphan');
      const retry = await Promise.all([hook(dispatch),hook(dispatchDraft('competing-retry',marker,'Handoff'))]);
      assert.deepEqual(retry.map(r=>r.action),['proceed','reject']);
    }
    assert.equal((await hook(dispatch)).action,'proceed');
    assert.equal((await hook(dispatch)).action,'proceed');
    assert.equal((await hook(dispatchDraft('another',marker,'Handoff'))).action,'reject');
    await tick(id);
    assert.equal((await rpc('handoffMode',id)).mode,'off');
    draftRows.set(id,[requested(dispatch.input.blocks)]);
    await tick(id,'starting');
    assert.equal((await rpc('handoffMode',id)).mode,'off');
    if (index === 0) {
      await deleted('discarded','pending');
      // Even if a late deletion carries a pending snapshot, a journaled request is already admitted.
      await deleted(id,'pending');
      purged.add(id);
      assert.equal((await hook(dispatchDraft('another',marker,'Handoff'))).action,'reject');
    }
    assert.match(JSON.stringify((await configure(id)).tools),/handoff_start/);
    const instructions = await live.harness.behavior.callAgentTool('handoff_start',{},{threadId:id,projectId:'project'});
    assert.equal(String(instructions).includes('$aif-explore'),research.explore);
    assert.equal(String(instructions).includes('--grilling'),!!research.grilling);
    assert.equal((await rpc('handoffMode',id)).activation,draft.id);
    if (index === 2) {
      draftRows.get(id)!.push(accepted);
      await tick(id);
      const started = await rpc('handoffStatus',id);
      assert.equal(started.request,'Задача');
      assert.equal((await rpc('stopHandoff',id,{toAif:true})).mode,'off');
      assert.equal((await rpc('setAifMode',id,{on:true})).on,true);
      const next = makeMessageDispatchHookContext({thread:{id,status:'idle'},project:{id:'project'},initiator:'user'});
      assert.equal((await hook(next)).action,'proceed');
      draftRows.get(id)!.push({seq:3,type:'client/turn/requested',scope:{kind:'thread'},
        data:{requestId:'ordinary',initiator:'user',input:[{type:'text',text:'Обычное сообщение'}],execution:planner}},
      {seq:4,type:'turn/input/accepted',scope:{kind:'turn',turnId:'ordinary'},data:{clientRequestId:'ordinary',providerThreadId:'s'}});
      await tick(id);
      assert.equal((await rpc('handoffMode',id)).mode,'off');
      assert.equal((await rpc('handoffStatus',id)).id,started.id);
      assert.equal((await rpc('handoffStatus',id)).phase,'stopped');
      assert.doesNotMatch(JSON.stringify((await configure(id)).tools),/handoff_start/);
      assert.match((await configure(id)).instructions ?? '', /AI Factory mode/);
    }
  }
  const factoryDraft = await prepareDraft({explore:false});
  const factoryDispatch = dispatchDraft('local-factory','factory/'+factoryDraft.id,'AI Factory');
  assert.equal((await hook(factoryDispatch)).action,'proceed');
  draftRows.set('local-factory',[requested(factoryDispatch.input.blocks)]);
  await tick('local-factory','starting');
  assert.equal((await rpc('aifMode','local-factory')).on,true);
  assert.equal((await rpc('handoffMode','local-factory')).mode,'off');
  assert.equal(await rpc('handoffStatus','local-factory'),null);
  assert.match((await configure('local-factory')).instructions ?? '', /AI Factory mode/);
  assert.equal((await live.harness.behavior.callRpc('aifMode',{projectId:'project'}) as {on:boolean}).on,false);
  assert.equal((await rpc('aifMode','neighbor')).on,false);
  assert.doesNotMatch((await configure('neighbor')).instructions ?? '', /AI Factory mode/);
  exploreInstalled = false;
  const failedDraft = await prepareDraft({explore:true});
  const failed = dispatchDraft('failed-explore','draft/'+failedDraft.id,'Handoff');
  assert.equal((await hook(failed)).action,'proceed');
  draftRows.set('failed-explore',[requested(failed.input.blocks),accepted]);
  assert.match(JSON.stringify((await configure('failed-explore')).tools),/handoff_start/);
  await tick('failed-explore');
  assert.match((await rpc('handoffMode','failed-explore')).reason,/aif-explore/);
  await assert.rejects(live.harness.behavior.callAgentTool('handoff_start',{},{threadId:'failed-explore',projectId:'project'}),/aif-explore/);
  assert.equal((await rpc('setAifMode','failed-explore',{on:true})).on,true);
  assert.equal((await rpc('handoffMode','failed-explore')).reason,null);
  assert.match((await configure('failed-explore')).instructions ?? '',/AI Factory mode/);
  assert.doesNotMatch(JSON.stringify((await configure('failed-explore')).tools),/handoff_start/);
  assert.equal((await rpc('aifMode','neighbor')).on,false);
  assert.equal(await rpc('handoffStatus','failed-explore'),null);
  exploreInstalled = true;
  let m = await arm('research');
  assert.equal(m.research.offered,true);
  assert.equal(m.research.explore,false);
  const update = (patch:object) => rpc('setThreadResearch','research',{activation:m.activation,patch});
  m = await update({explore:true});
  m = await update({exploreModel:researcher});
  assert.deepEqual(m.planner,researcher);
  assert.match(await prompt('research',m.activation),/\$aif-explore с дословным/);
  assert.doesNotMatch(await prompt('research',m.activation),/--grilling/);
  const savedChoice = live.bb.storage.database().prepare('SELECT value FROM handoff_thread_research WHERE threadId=?').get('research') as {value:string};
  assert.deepEqual(JSON.parse(savedChoice.value).exploreModel,researcher);
  m = await update({grilling:true});
  assert.ok((await prompt('research',m.activation)).endsWith(grillingText));
  await rpc('stopHandoff','research',{toAif:false});
  // A project which already ran the old JSON Merge Patch may have this stored shape.
  live.bb.storage.database().prepare("UPDATE handoff_thread_research SET value=json_remove(value,'$.exploreModel.reasoningLevel') WHERE threadId=?").run('research');
  live = await live.harness.lifecycle.reload(plugin); stub();
  m = await arm('research');
  assert.deepEqual(m.planner,researcher);
  assert.ok((await prompt('research',m.activation)).endsWith(grillingText));
  const direct = await arm('direct');
  assert.equal(direct.research.explore,false);
  assert.doesNotMatch(await prompt('direct',direct.activation),/aif-explore|handoff-brief/);
  rows.push({seq:1,type:'client/turn/requested',scope:{kind:'thread'},data:{requestId:'enter',initiator:'user',
    input:[{type:'text',text:'Исходная задача'},{type:'localFile',path:'x.txt'}],execution:planner}},
    {seq:2,type:'turn/input/accepted',scope:{kind:'turn',turnId:'t'},data:{clientRequestId:'enter',providerThreadId:'s'}});
  for (let i=0;i<3;i++) await live.harness.behavior.emitThreadEvent('experimental_thread.events',{thread:thread('direct'),sequence:2});
  const run = await rpc('handoffStatus','direct');
  assert.equal(run.phase,'planning');
  const attempts = live.bb.storage.database().prepare('SELECT role,message FROM handoff_attempts WHERE runId=?').all(run.id) as {role:string;message:string}[];
  assert.deepEqual(attempts.map(a=>a.role),['planner']);
  assert.match(attempts[0].message,/Исходная задача/);
  assert.match(attempts[0].message,/direct#msg=1\/input\/1/);
  await assert.rejects(rpc('setThreadResearch','direct',{activation:direct.activation,patch:{explore:true}}));
  exploreInstalled = false;
  await rpc('setHandoffSettings','research',{scope:'project',patch:{explore:true,grilling:false}});
  const waiting = await rpc('handoffMode','research');
  assert.equal(waiting.mode,'arming');
  assert.match(waiting.reason,/aif-explore/);
  exploreInstalled = true;
  await live.harness.behavior.emitThreadEvent('experimental_thread.events',{thread:thread('research'),sequence:0});
  m = await rpc('handoffMode','research');
  assert.equal(m.research.offered,false);
  assert.equal(m.planner.model,'planner');
  assert.doesNotMatch(await prompt('research',m.activation),/--grilling/);
});

test('tagless new-thread Handoff binds via system draft without any @Handoff mention and cancelHandoffDraft suppresses it', async t => {
  const planner = { providerId: 'codex', model: 'planner', reasoningLevel: 'high' };
  const thread = (id: string) => makeThreadResponse({ id, projectId: 'project', environmentId: 'env', providerId: 'codex', status: 'idle', runtime: { displayStatus: 'idle' } });
  const draftRows = new Map<string, any[]>();
  const live = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'handoffConfig') return 'normal';
      if (method === 'handoffEntryFacts') return { explore: true, grilling: true, branch: 'main' };
      if (method === 'planDestination') return { checkout: '/project', artifact: '/project/PLAN.md', entry: 'PLAN.md', exists: false, layout: 'classic', base: null, branch: null, prepared: false, plan: 'PLAN.md', plans: 'plans' };
      if (method === 'preparePlanBranch') return { ok: true };
      throw new Error(method);
    },
  });
  t.after(() => live.harness.lifecycle.dispose());
  live.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) => thread(threadId));
  live.harness.sdk.stub('threads.list', () => []);
  live.harness.sdk.stub('threads.interactions.list', () => []);
  live.harness.sdk.stub('threads.defaultExecutionOptions', () => planner);
  live.harness.sdk.stub('threads.update', ({ threadId }: { threadId: string }) => thread(threadId));
  live.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  live.harness.sdk.stub('threads.events.list', (q: { threadId: string; afterSeq?: string; order: string; limit: string; types?: string[] }) => {
    const events = (draftRows.get(q.threadId) ?? [])
      .filter(e => e.seq > Number(q.afterSeq ?? 0) && (!q.types || q.types.includes(e.type)));
    return (q.order === 'desc' ? events.reverse() : events).slice(0, Number(q.limit));
  });
  live.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'project', hostId: 'host', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
  live.harness.sdk.stub('providers.models', async ({ providerId }: { providerId?: string } = {}) => ({
    providers: [{ id: 'codex', available: true }, { id: 'antigravity', available: true }],
    models: providerId === 'antigravity'
      ? [{ model: 'gemini-4-neon', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }]
      : [{ model: planner.model, isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
  }));
  await plugin(live.bb);

  const hook = live.harness.inspection.registrations.hooks['message.dispatch']!;
  const configure = (id: string) => live.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id }, project: { id: 'project' } }),
  );
  const plainDispatch = (id: string, text: string) => makeMessageDispatchHookContext({
    thread: { id, status: 'pending' }, project: { id: 'project' }, initiator: 'user',
    senderThreadId: null, parentThreadId: null, requestedExecution: planner,
    input: { text, blocks: [{ type: 'text', text, mentions: [] }] },
  });

  // 1. Arm a tagless system draft for a new thread.
  const draft = await live.harness.behavior.callRpc('prepareHandoffDraft', {
    projectId: 'project', previous: planner, research: { explore: true, grilling: true }, system: true,
  }) as { id: string };
  const dispatch = plainDispatch('sys-new-1', 'Сделай фичу без тега');
  assert.equal((await hook(dispatch)).action, 'proceed');

  // 2. First turn receives handoff_start + Handoff system instructions with zero mentions.
  const cfg = await configure('sys-new-1');
  assert.deepEqual(cfg.tools.map((tool: any) => tool.name), ['handoff_start']);
  assert.deepEqual(cfg.skills, []);
  assert.match(cfg.instructions ?? '', /handoff_start/);

  // 3. Journaled plain user message (zero mentions) activates Handoff and starts the Run cleanly.
  draftRows.set('sys-new-1', [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r1', target: { kind: 'thread-start' }, initiator: 'user', input: dispatch.input.blocks, execution: planner } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'r1' }, data: { clientRequestId: 'r1', providerThreadId: 's1' } },
  ]);
  const instructions = await live.harness.behavior.callAgentTool('handoff_start', {}, { threadId: 'sys-new-1', projectId: 'project' });
  assert.match(String(instructions), /\$aif-explore/);
  assert.match(String(instructions), /--grilling/);
  await live.harness.behavior.emitThreadEvent('experimental_thread.events', {
    thread: makeThreadResponse({ ...thread('sys-new-1'), status: 'idle' }), sequence: 2,
  });
  const started = await live.harness.behavior.callRpc('handoffStatus', { threadId: 'sys-new-1' }) as { request: string; phase: string };
  assert.equal(started.request, 'Сделай фичу без тега');
  assert.equal(started.phase, 'grilling');

  // 4. Switching provider/model in the bottom composer picker is accepted without HTTP 409 and uses its skill prefix.
  await live.harness.behavior.callRpc('prepareHandoffDraft', {
    projectId: 'project', previous: planner, research: { explore: true, grilling: true }, system: true,
  });
  const altExec = { providerId: 'antigravity', model: 'gemini-4-neon', reasoningLevel: 'high' };
  const altDispatch = makeMessageDispatchHookContext({
    thread: { id: 'sys-new-alt', status: 'pending' }, project: { id: 'project' }, initiator: 'user',
    senderThreadId: null, parentThreadId: null, requestedExecution: altExec,
    input: { text: 'Ускорить кластеризацию', blocks: [{ type: 'text', text: 'Ускорить кластеризацию', mentions: [] }] },
  });
  assert.equal((await hook(altDispatch)).action, 'proceed');
  draftRows.set('sys-new-alt', [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r-alt', target: { kind: 'thread-start' }, initiator: 'user', input: altDispatch.input.blocks, execution: altExec } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'r-alt' }, data: { clientRequestId: 'r-alt', providerThreadId: 's-alt' } },
  ]);
  const altInstructions = await live.harness.behavior.callAgentTool('handoff_start', {}, { threadId: 'sys-new-alt', projectId: 'project' });
  assert.match(String(altInstructions), /\/aif-explore --grilling/);
  await live.harness.behavior.emitThreadEvent('experimental_thread.events', {
    thread: makeThreadResponse({ ...thread('sys-new-alt'), status: 'idle' }), sequence: 2,
  });
  const altRun = await live.harness.behavior.callRpc('handoffStatus', { threadId: 'sys-new-alt' }) as { request: string; phase: string };
  assert.equal(altRun.request, 'Ускорить кластеризацию');
  assert.equal(altRun.phase, 'grilling');

  // 5. Cancelling a system draft suppresses binding on the next new thread (0 tokens).
  const draft2 = await live.harness.behavior.callRpc('prepareHandoffDraft', {
    projectId: 'project', previous: planner, research: { explore: false }, system: true,
  }) as { id: string };
  assert.deepEqual(await live.harness.behavior.callRpc('cancelHandoffDraft', { projectId: 'project', id: draft2.id }), { ok: true });
  assert.equal((await hook(plainDispatch('sys-new-2', 'Обычный вопрос'))).action, 'proceed');
  const offCfg = await configure('sys-new-2');
  assert.deepEqual(offCfg.tools, []);
  assert.deepEqual(offCfg.skills, []);
  assert.equal(offCfg.instructions ?? '', '');
});

test('stopping Handoff on a thread in error status completes immediately without deadlocking and arming never overwrites thread model', async t => {
  const planner = { providerId: 'acp-antigravity', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
  let threadStatus: 'idle' | 'error' = 'idle';
  const updateCalls: unknown[] = [];
  const makeErrThread = () => makeThreadResponse({
    id: 'thr-err', projectId: 'project', environmentId: 'env', providerId: 'acp-antigravity',
    status: threadStatus, runtime: { displayStatus: threadStatus },
  });
  const live = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'handoffConfig') return 'normal';
      if (method === 'handoffEntryFacts') return { explore: true, grilling: true, branch: 'main' };
      throw new Error(method);
    },
  });
  t.after(() => live.harness.lifecycle.dispose());
  live.harness.sdk.stub('threads.get', () => makeErrThread());
  live.harness.sdk.stub('threads.list', () => [makeErrThread()]);
  live.harness.sdk.stub('threads.interactions.list', () => []);
  live.harness.sdk.stub('threads.defaultExecutionOptions', () => ({ model: 'gemini-4-neon', reasoningLevel: 'high' }));
  live.harness.sdk.stub('threads.update', (arg: unknown) => { updateCalls.push(arg); return makeErrThread(); });
  live.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  live.harness.sdk.stub('threads.events.list', () => []);
  live.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'project', hostId: 'host', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
  live.harness.sdk.stub('providers.models', async () => ({
    providers: [{ id: 'acp-antigravity', available: true }],
    models: [{ model: 'claude-opus-5.5', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }],
  }));
  await plugin(live.bb);

  // 1. Arming Handoff on an open acp-antigravity thread must NOT overwrite the user's thread model.
  const armed = await live.harness.behavior.callRpc('enableHandoff', { threadId: 'thr-err', previous: { providerId: 'acp-antigravity', model: 'gemini-4-neon', reasoningLevel: 'high' } }) as any;
  assert.equal(armed.mode, 'armed');
  assert.equal(updateCalls.length, 0, 'arming Handoff must never overwrite the open thread model');

  // 2. Open-thread Handoff injects instructions via bb.agents.configure and requires one-time @Handoff context on the launching armed turn.
  const cfg = await live.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: 'thr-err' }, project: { id: 'project' } }),
  );
  assert.match(cfg.instructions ?? '', /Координатор ведёт Run/);
  const hook = live.harness.inspection.registrations.hooks['message.dispatch']!;
  assert.equal((await hook(makeMessageDispatchHookContext({
    thread: { id: 'thr-err', status: 'idle' }, project: { id: 'project' }, initiator: 'user',
    input: { text: 'пиши план', blocks: [{ type: 'text', text: 'пиши план', mentions: [] }] },
  }))).action, 'reject');
  const armResource = { kind: 'plugin' as const, pluginId: 'aif-chat', itemId: 'handoff:thr-err/' + armed.activation, label: 'Handoff' };
  assert.equal((await hook(makeMessageDispatchHookContext({
    thread: { id: 'thr-err', status: 'idle' }, project: { id: 'project' }, initiator: 'user',
    input: { text: '@Handoffпиши план', blocks: [{ type: 'text', text: '@Handoffпиши план', mentions: [{ start: 0, end: 8, resource: armResource }] }] },
  }))).action, 'proceed');

  // 3. Simulate turn failure putting the thread into status='error', then stop Handoff — must NOT deadlock in 'stopping'.
  threadStatus = 'error';
  const stopped = await live.harness.behavior.callRpc('stopHandoff', { threadId: 'thr-err', toAif: false }) as any;
  assert.equal(stopped.mode, 'off');
  assert.equal(stopped.reason, null);
  assert.equal(updateCalls.length, 0, 'stopping Handoff must never overwrite the thread model');
  assert.equal((await hook(makeMessageDispatchHookContext({
    thread: { id: 'thr-err', status: 'error' }, project: { id: 'project' }, initiator: 'user',
    input: { text: 'продолжаем', blocks: [{ type: 'text', text: 'продолжаем', mentions: [] }] },
  }))).action, 'proceed');

  // 4. Even if a thread was already stuck in mode='stopping' on status='error' (e.g. before upgrade), refresh() clears it immediately.
  live.bb.storage.database().prepare("UPDATE handoff_modes SET mode=json_set(mode,'$.mode','stopping','$.reason','Ожидается остановка исполнителей.') WHERE threadId=?").run('thr-err');
  await live.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: makeErrThread(), sequence: 0 });
  const recovered = await live.harness.behavior.callRpc('handoffMode', { threadId: 'thr-err' }) as any;
  assert.equal(recovered.mode, 'off');
  assert.equal(recovered.reason, null);
});

test('enableHandoff fails pre-flight with a clear Russian message when Git HEAD/baseBranch is broken', async t => {
  const errThread = makeThreadResponse({ id: 'thr-bad-git', projectId: 'project', environmentId: 'env', providerId: 'codex', status: 'idle', runtime: { displayStatus: 'idle' } });
  const live = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'handoffConfig') return 'normal';
      if (method === 'handoffEntryFacts') return {
        explore: true, grilling: true, branch: 'main',
        gitError: 'Текущий коммит Git (HEAD) отсутствует или повреждён в этом репозитории. Почините Git или отключите Git в настройках «Цикл Handoff».',
      };
      throw new Error(method);
    },
  });
  t.after(() => live.harness.lifecycle.dispose());
  live.harness.sdk.stub('threads.get', () => errThread);
  live.harness.sdk.stub('threads.list', () => [errThread]);
  live.harness.sdk.stub('threads.interactions.list', () => []);
  live.harness.sdk.stub('threads.defaultExecutionOptions', () => ({ model: 'planner', reasoningLevel: 'high' }));
  live.harness.sdk.stub('threads.events.list', () => []);
  live.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'project', hostId: 'host', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
  live.harness.sdk.stub('providers.models', async () => ({
    providers: [{ id: 'codex', available: true }],
    models: [{ model: 'planner', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
  }));
  await plugin(live.bb);

  await assert.rejects(
    live.harness.behavior.callRpc('enableHandoff', { threadId: 'thr-bad-git', previous: null }),
    /Текущий коммит Git \(HEAD\) отсутствует или повреждён/,
  );
  assert.equal((await live.harness.behavior.callRpc('handoffMode', { threadId: 'thr-bad-git' }) as any).mode, 'off');
});

test('handoffEntryFacts checks both HEAD and baseBranch commits so unborn HEAD never slips past pre-flight', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'handoff-git-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runGit = (...args: string[]) => exec('git', ['-C', root, ...args]);

  await runGit('init', '-b', 'main');
  await runGit('config', 'user.email', 'test@example.com');
  await runGit('config', 'user.name', 'Test User');
  await writeFile(join(root, 'README.md'), '# test\n');
  await runGit('add', 'README.md');
  await runGit('commit', '-m', 'init');

  const ok = await handoffEntryFacts({ root, gitEnabled: true, baseBranch: 'main', inspectExplore: false });
  assert.equal(ok.gitError, undefined);
  assert.equal(ok.branch, 'main');

  // Unborn HEAD even though baseBranch "main" exists must be caught pre-flight.
  await runGit('symbolic-ref', 'HEAD', 'refs/heads/unborn-branch');
  const unborn = await handoffEntryFacts({ root, gitEnabled: true, baseBranch: 'main', inspectExplore: false });
  assert.match(unborn.gitError ?? '', /Текущий коммит Git \(HEAD\) отсутствует или повреждён/);

  // Valid HEAD with missing baseBranch must report the missing baseBranch.
  await runGit('symbolic-ref', 'HEAD', 'refs/heads/main');
  const missingBase = await handoffEntryFacts({ root, gitEnabled: true, baseBranch: 'release/missing', inspectExplore: false });
  assert.match(missingBase.gitError ?? '', /Базовая ветка Git «release\/missing» не найдена или повреждена/);
});
