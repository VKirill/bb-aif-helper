import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { handoffEntryFacts } from '../reader.ts';

test('installed project skill contains the grilling extension', async () => {
  assert.deepEqual(await handoffEntryFacts({ root: process.cwd(), gitEnabled: false }), { grilling: true, branch: null });
});

test('one accepted Enter in the source thread, questions survive reload and stop restores only that thread', async t => {
  const parent = 'thr_entry', neighbor = 'thr_neighbor';
  let live = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'],
    experimental_callHostRpc: async ({ method }) => method === 'handoffEntryFacts' ? { grilling: true, branch: 'main' } : 'strict' });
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
  message('queued-before','до активации');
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
  assert.deepEqual(updates,[{ threadId: parent, ...planner }]);
  assert.match(await instructions(parent) ?? '', /\$aif-explore --grilling/);
  assert.doesNotMatch(await instructions(neighbor) ?? '', /--grilling/);
  accept('queued-before');
  message('system','служебное сообщение',{ initiator:'system' }); accept('system');
  message('retry','старый текст',{ retryOfRequestId: 'queued-before' }); accept('retry');
  await tick();
  assert.equal(await rpc('handoffStatus'),null);
  const request = '  Давай второй вариант\n  ';
  message('first',request,{ input: [{ type:'text',text:request },{ type:'localFile',path:'materials.txt' }] });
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
  event('system/userQuestion/lifecycle',{ payload:{ kind:'user_question',questions:[{ prompt:'Какой срок?' }] }, status:'resolved',
    resolution: { kind:'user_answer', answers:{ deadline:{freeText:'Завтра'} } } },'first');
  event('turn/completed',{ status:'completed' },'first');
  message('answer','Завтра'); accept('answer'); await tick();
  assert.equal((await rpc('handoffStatus')).id,run.id);
  assert.equal((await rpc('handoffStatus')).question,null);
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
  assert.deepEqual(stopped.sort(),[...children,parent].sort());
  assert.equal(store.get(run.id).phase,'stopped');
  assert.deepEqual(updates.at(-1),{ threadId: parent, model:'old', reasoningLevel:'low' });
  assert.match(await instructions(parent) ?? '', /AI Factory mode/);
  assert.doesNotMatch(await instructions(neighbor) ?? '', /AI Factory mode/);
  assert.equal(sends,0);
});
