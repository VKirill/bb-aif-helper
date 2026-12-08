import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { legacyMigrations } from '../server.ts';
import { HandoffAttemptError, HandoffStore, handoffMigration } from '../handoff-store.ts';
import { HandoffRuntime } from '../handoff-runtime.ts';
import { handoffWorkspace } from '../host.ts';
import { ACCEPT_NO_CHANGES_COMMENT, handoffRecoveryGuidance, isAcceptNoChangesComment, isWorkspaceDriftReason } from '../lib/handoff-recovery.ts';
import { extractRequestedPlanRef, slugifyPlanTitle } from '../handoff-plan-model.ts';
import { resolveExistingPlan } from '../handoff-plan.ts';
import { matchCommandEvidence, matchesCheckCommand } from '../handoff-commands.ts';
import { HandoffResults, isReadOnlyVerificationTask } from '../handoff-results.ts';
import { snapshot } from './fixtures.ts';

const origin = { threadId: 'owner', projectId: 'project', hostId: 'host', environmentId: 'env', request: '  Второй\nвариант. ',
  branch: 'main', contextRefs: ['owner#42'], constraints: [], messageId: 'seq-43', settings: {} };
const effect = { role: 'coder' as const, round: 1, taskId: 'A', selection: { providerId: 'codex', model: 'chosen', reasoningLevel: 'high' }, message: 'Task A' };
function setup(dataDir?: string) {
  return createFakePluginHost({ pluginId: 'aif-chat', dataDir, agentSkillIds: ['aif-chat'], experimental_hostEntry: true });
}

test('migration opens populated strict and Helper storage without importing strict Runs', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  const db = h.bb.storage.database();
  assert.equal(legacyMigrations.length, 14);
  h.bb.storage.migrate(db, legacyMigrations);
  // Existing forks already created the legacy table; new Helper installations never need it.
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='strict_runs'").get(), undefined);
  db.exec('CREATE TABLE strict_runs(id TEXT, project_id TEXT, base_root TEXT, base_sha TEXT)');
  db.prepare("INSERT INTO strict_runs(id,project_id,base_root,base_sha) VALUES ('old','project','/old','sha')").run();
  db.prepare("INSERT INTO project_modes VALUES ('project',1,1)").run();
  await plugin(h.bb);
  assert.deepEqual(db.prepare('SELECT base_root FROM strict_runs').get(), { base_root: '/old' });
  assert.deepEqual(db.prepare('SELECT enabled FROM project_modes').get(), { enabled: 1 });
  assert.deepEqual(db.prepare('SELECT * FROM handoff_runs').all(), []);
  assert.equal(await h.harness.behavior.callRpc('handoffStatus', { threadId: 'owner' }), null);
});

test('research upgrade preserves existing projects and resumes legacy snapshots on the next reload', async t => {
  let h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  const db = h.bb.storage.database();
  h.bb.storage.migrate(db,[...legacyMigrations,handoffMigration,
    'CREATE TABLE handoff_profiles (scope TEXT NOT NULL, owner TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,owner))']);
  const planner = {providerId:'codex',model:'custom',reasoningLevel:null};
  db.prepare("INSERT INTO handoff_profiles VALUES ('project','old',?)").run(JSON.stringify({planner,coder:null}));
  const store = new HandoffStore(db,h.bb.log);
  const old = store.start({...origin,settings:{planner}});
  h.harness.sdk.stub('projects.list',() => [{id:'old'},{id:'existing-unused'}]);
  await plugin(h.bb);
  h = await h.harness.lifecycle.reload(plugin);
  const saved = h.bb.storage.database();
  const projects = saved.prepare("SELECT owner,value FROM handoff_profiles WHERE scope='project' ORDER BY owner").all() as {owner:string;value:string}[];
  assert.deepEqual(projects.map(p=>p.owner),['existing-unused','old','project']);
  for (const p of projects) assert.equal(JSON.parse(p.value).explore && JSON.parse(p.value).grilling,true);
  assert.deepEqual(JSON.parse(projects[1].value),{planner,coder:null,explore:true,grilling:true});
  const snapshot = saved.prepare('SELECT value FROM handoff_settings WHERE runId=?').get(old.id) as {value:string};
  assert.deepEqual(JSON.parse(snapshot.value),{planner,explore:true,grilling:true,exploreModel:planner});
});

test('one message creates one Run and receipt ownership survives duplicate and stale events', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const db = h.bb.storage.database();
  const store = new HandoffStore(db, h.bb.log);
  const run = store.start(origin);
  assert.equal(store.start(origin).id, run.id);
  assert.equal((await h.harness.behavior.callRpc('handoffStatus', { threadId: 'owner' }) as typeof run).request, origin.request);
  assert.throws(() => store.start({ ...origin, messageId: 'new' }));
  for (const id of ['A','B']) db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id,id);
  const event = { runId: run.id, eventId: 'first', revision: 1, phase: run.phase, decision: 'dispatch', basis: 'plan' };
  const first = store.transition(event, {}, effect);
  assert.deepEqual(store.transition(event, {}, effect), first);
  assert.throws(() => store.transition({ ...event, eventId: 'stale' }, {}, effect), /Устаревшая/);
  const second = { ...event, revision: first.revision, eventId: 'second' };
  assert.throws(() => store.transition(second, {}, effect), /UNIQUE/);
  store.transition(second, {}, { ...effect, taskId: 'B' });
  assert.equal(db.prepare('SELECT id FROM handoff_attempts').all().length, 2);
  const attempt = db.prepare("SELECT id FROM handoff_attempts WHERE taskId='A'").get() as { id: string };
  const binding = { attemptId: attempt.id, runId: run.id, taskId: 'A', candidate: null, planVersion: null };
  assert.throws(() => store.recordResult(binding, 'ok'), /устарела/);
  db.prepare("UPDATE handoff_attempts SET state='sent' WHERE id=?").run(attempt.id);
  assert.throws(() => store.recordResult({ ...binding, candidate: 'other' }, 'ok'), /соответствует/);
  store.recordResult(binding, 'ok');
  store.recordResult(binding, 'ok');
  assert.throws(() => store.recordResult(binding, 'other'), /расходится/);
});

for (const branch of ['main', null]) test(`shared workspace waits across restart, branch=${branch}`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'handoff-workspace-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  await symlink(checkout, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const artifact = '.ai-factory/PLAN.md';
  const workspace = await handoffWorkspace({ root: checkout, artifact });
  assert.deepEqual(await handoffWorkspace({ root: join(root, 'alias'), artifact }), workspace);
  const data = join(root, 'data');
  let h = setup(data);
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  let store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const a = store.start({ ...origin, branch });
  const b = store.start({ ...origin, threadId: 'second', branch });
  const event = { runId: a.id, phase: a.phase, revision: 1, eventId: 'plan', decision: 'planning', basis: 'brief' };
  store.transition(event, { phase: 'planning' }, undefined, workspace);
  const waiting = store.transition({ ...event, runId: b.id }, { phase: 'planning' }, undefined, workspace);
  assert.match(waiting.reason!, /заняты/);
  h = await h.harness.lifecycle.reload(plugin);
  store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  assert.deepEqual(store.get(b.id), waiting);
  const other = join(root, 'worktree');
  await mkdir(other);
  const c = store.start({ ...origin, threadId: 'third', branch });
  assert.equal(store.transition({ ...event, runId: c.id }, { phase: 'planning' }, undefined,
    await handoffWorkspace({ root: other, artifact })).phase, 'planning');
  store.transition({ ...event, phase: 'planning', eventId: 'stop', revision: 2 }, { phase: 'stopped' });
  await mkdir(join(checkout, '.ai-factory'));
  await writeFile(workspace.artifact, 'plan A');
  const retry = store.transition({ ...event, runId: b.id, revision: 2, eventId: 'retry' }, { phase: 'planning' }, undefined,
    await handoffWorkspace({ root: checkout, artifact }));
  assert.match(retry.reason!, /чужой план/);
});

test('BB transport reconciles a lost spawn reply, binds the accepted turn and stops across reload', async t => {
  let h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  let store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  let runtime = new HandoffRuntime(store, h.bb);
  const run = store.start(origin);
  const role = { ...effect, role: 'planner' as const, taskId: null, resume: 'resume_if_available' as const };
  const reserve = (id: string, selection = role.selection) => {
    const current = store.get(run.id);
    store.transition({ runId: run.id, eventId: id, phase: current.phase, revision: current.revision, decision: 'dispatch', basis: 'brief' }, {}, { ...role, selection });
  };
  let spawns = 0, sends = 0, stops = 0;
  let childVisible = false;
  let thread = makeThreadResponse({ id: 'child', providerId: 'codex', projectId: origin.projectId,
    parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'active' });
  let seq = 0;
  const rows: Array<{ type: string; scope: { kind: string; turnId?: string }; seq: number; data: unknown }> = [];
  function row(type: string, data: unknown, turnId?: string) {
    rows.push({ type, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, seq: ++seq, data });
  }
  function request(id: string, message: string, model: string, reasoningLevel: string) {
    row('client/turn/requested', { input: [{ type: 'text', text: message }], requestId: id, execution: { model, reasoningLevel } });
    row('turn/input/accepted', { clientRequestId: id, providerThreadId: 'provider-session' }, id);
  }
  function stubs() {
    const sdk = h.harness.sdk;
    sdk.stub('threads.spawn', (input: { input?: { text: string }[]; prompt?: string; projectId: string; parentThreadId: string; environment: unknown; providerId: string; model: string; reasoningLevel: string }) => {
      spawns++;
      assert.equal(input.parentThreadId, origin.threadId);
      assert.equal(input.projectId, origin.projectId);
      assert.deepEqual(input.environment, { type: 'reuse', environmentId: origin.environmentId });
      assert.equal(input.providerId, 'codex');
      request('one', input.prompt ?? input.input![0].text, input.model, input.reasoningLevel);
      throw new Error('simulated dropped reply');
    });
    sdk.stub('threads.send', (input: { threadId: string; input: { text: string }[]; model: string }) => {
      assert.equal(input.threadId, 'child');
      sends++;
      request('two', input.input[0].text, input.model, 'low');
      thread = makeThreadResponse({ ...thread, status: 'active', runtime: { displayStatus: 'active' } });
      return { ok: true, delivery: 'sent' };
    });
    sdk.stub('threads.childSummary', () => ({ nonDeletedChildCount: Number(childVisible) }));
    sdk.stub('threads.list', ({ archived }: { archived: boolean }) => archived ? [] : [thread]);
    sdk.stub('threads.events.list', () => rows);
    sdk.stub('threads.get', () => thread);
    sdk.stub('threads.queuedMessages.list', () => []);
    sdk.stub('threads.stop', () => {
      stops++;
      thread = makeThreadResponse({ ...thread, status: stops <= 2 ? 'stopping' : 'idle', runtime: { displayStatus: stops <= 2 ? 'stopping' : 'idle' } });
      return { ok: true };
    });
  }
  async function restart() {
    h = await h.harness.lifecycle.reload(plugin);
    stubs();
    store = new HandoffStore(h.bb.storage.database(), h.bb.log);
    runtime = new HandoffRuntime(store, h.bb);
  }
  reserve('plan-one');
  await restart();
  await runtime.sweep();
  assert.equal(runtime.attempts(run.id)[0].state, 'uncertain');
  await restart();
  await runtime.sweep();
  assert.equal(runtime.attempts(run.id)[0].state, 'uncertain');
  assert.equal(spawns, 1);
  childVisible = true;
  await runtime.sweep();
  const attached = runtime.attempts(run.id)[0];
  assert.equal(attached.threadId, 'child');
  assert.equal(attached.sessionId, 'provider-session');
  assert.equal(attached.turnId, 'one');
  assert.equal(attached.state, 'sent');
  assert.equal(attached.reportedModel, null);
  row('item/completed', { item: { type: 'agentMessage', text: 'first report' } }, 'one');
  row('turn/completed', { status: 'completed' }, 'one');
  thread = makeThreadResponse({ ...thread, status: 'idle', runtime: { displayStatus: 'idle' } });
  await restart();
  await runtime.sweep();
  await runtime.sweep();
  assert.equal(runtime.attempts(run.id)[0].state, 'completed');
  reserve('plan-two', { ...effect.selection, model: 'next' });
  await runtime.sweep();
  await runtime.sweep();
  const second = runtime.attempts(run.id)[1];
  assert.match(second.reason!, /reasoning/);
  assert.equal(JSON.parse(second.effective!).model, 'next');
  assert.equal(second.turnId, 'two');
  assert.equal(second.reportedModel, null);
  assert.equal(spawns, 1);
  assert.equal(sends, 1);
  await runtime.stop(run.id);
  assert.equal(store.get(run.id).stopping, true);
  await restart();
  await runtime.sweep();
  assert.equal(store.get(run.id).phase, 'stopped');
  assert.equal(runtime.attempts(run.id)[1].state, 'cancelled');
  assert.equal(store.db.prepare('SELECT * FROM handoff_results').all().length, 1);
});

for (const refused of [true, false]) test(refused
  ? 'BB refusal before creating a thread lets the owner stop an unstarted attempt'
  : 'an ambiguous BB conflict with empty history keeps Stop pending', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb);
  const run = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, effect.taskId);
  store.transition({ runId: run.id, eventId: 'refused', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'brief' }, {}, effect);
  let spawns = 0;
  h.harness.sdk.stub('threads.spawn', () => {
    spawns++;
    const status = refused ? 400 : 409;
    const code = refused ? 'parent_thread_invalid' : 'invalid_request';
    const detail = refused ? 'Parent thread is invalid' : 'Cannot append turn/input/accepted before turn/started is stored';
    throw Object.assign(new Error(`HTTP ${status}: ${detail}`), { name: 'BbHttpError', status, code });
  });
  h.harness.sdk.stub('threads.childSummary', () => ({ nonDeletedChildCount: 0 }));
  await runtime.sweep();
  await runtime.sweep();
  const reason = runtime.attempts(run.id)[0].reason;
  await runtime.stop(run.id);
  const stopped = store.get(run.id);
  assert.equal(stopped.phase, refused ? 'stopped' : run.phase);
  assert.equal(stopped.stopping, !refused);
  assert.match(reason!, refused ? /отклонил запуск/ : /не подтверждён/);
  assert.equal(runtime.attempts(run.id)[0].state, refused ? 'cancelled' : 'uncertain');
  assert.equal(spawns, 1);
});

test('Handoff worker threads never recurse into spawn-checker or spawn-worker and watchdog flags stalled active workers', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000);
  const run = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, effect.taskId);
  const workerEffect = { ...effect, role: 'verify' as const, taskId: null, selection: { providerId: 'claude-code', model: 'sonnet', reasoningLevel: 'high', serviceTier: 'fast' } };
  store.transition({ runId: run.id, eventId: 'verify-start', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'verify' }, {}, workerEffect);
  const attempt = runtime.attempts(run.id)[0];
  const child = makeThreadResponse({ id: 'handoff-verify-child', providerId: 'claude-code', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'active', updatedAt: Date.now() - 120_000 });
  const msg = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(attempt.id) as { message: string }).message;
  h.harness.sdk.stub('threads.spawn', () => child);
  h.harness.sdk.stub('threads.get', () => child);
  h.harness.sdk.stub('environments.get', () => ({ id: origin.environmentId, hostId: origin.hostId, projectId: origin.projectId, path: '/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-1', input: [{ type: 'text', text: msg }], execution: { model: 'sonnet', reasoningLevel: 'high' } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn-1' }, data: { clientRequestId: 'req-1', providerThreadId: 'sess-1' } },
  ]);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  await runtime.sweep(); // dispatch
  await runtime.sweep(); // reconcile -> detects stall > 60s
  assert.match(runtime.attempts(run.id)[0].reason ?? '', /не проявляет активности/);

  const checker = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'handoff-verify-child', '--role', 'verify', '--brief', '/tmp/b.md', '--json']);
  assert.equal(checker.exitCode, 0);
  assert.equal(JSON.parse(checker.stdout!).delegated, false);

  const worker = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'handoff-verify-child', '--target', 'plan.md', '--task', '1', '--brief', '/tmp/b.md']);
  assert.equal(worker.exitCode, 1);
  assert.match(worker.stderr ?? '', /Handoff/);
});

test('read-only Handoff roles omit /plan mention on providers without builtin plan mode (e.g. pi) and still reconcile', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb);
  const run = store.start(origin);
  store.transition({ runId: run.id, eventId: 'review-pi', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'review' }, { phase: 'review' }, {
    role: 'review', taskId: null, round: 1,
    selection: { providerId: 'pi', model: 'openai-codex/gpt-6.2-astra', reasoningLevel: 'high' },
    message: '/aif-review check changes',
  });
  const spawned: any[] = [];
  const child = makeThreadResponse({ id: 'review-pi-child', providerId: 'pi', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle' });
  h.harness.sdk.stub('providers.list', () => [{ id: 'pi', available: true, composerActions: [{ kind: 'skills', trigger: '/' }] }]);
  h.harness.sdk.stub('threads.spawn', (input: any) => { spawned.push(input); return child; });
  h.harness.sdk.stub('threads.get', () => child);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-pi', input: [{ type: 'text', text: spawned[0].prompt }], execution: { model: 'openai-codex/gpt-6.2-astra', reasoningLevel: 'high' } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn-pi' }, data: { clientRequestId: 'req-pi', providerThreadId: 'sess-pi' } },
    { seq: 3, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-pi' }, data: { item: { type: 'agentMessage', text: 'review ok' } } },
    { seq: 4, type: 'turn/completed', scope: { kind: 'turn', turnId: 'turn-pi' }, data: { status: 'completed' } },
  ]);
  await runtime.sweep();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].input, undefined, 'must not pass /plan mention when provider lacks plan action');
  assert.match(spawned[0].prompt, /^\/aif-review check changes/);
  await runtime.sweep();
  assert.equal(runtime.attempts(run.id)[0].state, 'completed');
});

test('Stop cancels an uncreated uncertain attempt after the grace timeout instead of deadlocking forever', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 15 * 60_000, 1);
  const run = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, effect.taskId);
  store.transition({ runId: run.id, eventId: 'ambig', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'brief' }, {}, effect);
  h.harness.sdk.stub('threads.spawn', () => {
    throw Object.assign(new Error('HTTP 500: transient'), { name: 'BbHttpError', status: 500, code: 'internal' });
  });
  h.harness.sdk.stub('threads.childSummary', () => ({ nonDeletedChildCount: 0 }));
  await runtime.sweep(); // transitions to uncertain
  assert.equal(runtime.attempts(run.id)[0].state, 'uncertain');
  await runtime.stop(run.id); // first check starts grace timer
  await new Promise(r => setTimeout(r, 15));
  await runtime.sweep(); // grace elapsed with 0 created child threads -> cancels cleanly
  assert.equal(store.get(run.id).phase, 'stopped');
  assert.equal(runtime.attempts(run.id)[0].state, 'cancelled');
});

test('HTTP 400 non-worktree spawn refusal pauses the Run for owner recovery and Resume retries dispatch cleanly', async t => {
  for (const withCopy of [false, true]) {
    const h = setup();
    t.after(() => h.harness.lifecycle.dispose());
    await plugin(h.bb);
    const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
    const runtime = new HandoffRuntime(store, h.bb);
    const run = store.start(origin);
    store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, effect.taskId);
    const spec = withCopy
      ? { ...effect, copy: { basePath: '/proj', name: 'copy-1', ref: 'deadbeef' } }
      : effect;
    store.transition({ runId: run.id, eventId: 'refuse-pause', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'brief' }, {}, spec);
    let spawns = 0;
    let shouldFail = true;
    const child = makeThreadResponse({ id: 'retry-child', providerId: 'codex', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle' });
    h.harness.sdk.stub('threads.spawn', () => {
      spawns++;
      if (shouldFail) {
        throw Object.assign(new Error('HTTP 400: Invalid model requested'), { name: 'BbHttpError', status: 400, code: 'invalid_request' });
      }
      return child;
    });
    h.harness.sdk.stub('environments.get', () => ({
      id: origin.environmentId, hostId: origin.hostId, projectId: origin.projectId, path: '/proj', status: 'ready',
      environmentProviderId: 'aif-chat-worktree',
      environmentProviderSelection: { inputs: { basePath: '/proj', name: 'copy-1', ref: 'deadbeef' } },
      lifecycle: { phase: 'active' },
    }));
    await runtime.sweep();
    const paused = store.get(run.id);
    const recovery = store.recovery(paused);
    assert.ok(recovery, `non-worktree HTTP 400 (withCopy=${withCopy}) must pause Run with recovery`);
    assert.match(recovery.reason, /Invalid model requested/);
    assert.equal(runtime.attempts(run.id)[0].state, 'reserved');
    assert.equal(
      store.db.prepare("SELECT 1 FROM handoff_versions WHERE runId=? AND kind='execution' AND version='sequential'").get(run.id),
      undefined,
      'non-worktree HTTP 400 must not downgrade to sequential',
    );
    // Repeated sweep while paused does not re-dispatch.
    await runtime.sweep();
    assert.equal(spawns, 1);

    // Owner resolves the issue and clicks Resume -> reserved attempt reason clears and next sweep dispatches cleanly.
    shouldFail = false;
    store.resume(paused, 'Исправил модель');
    assert.equal(store.recovery(store.get(run.id)), null);
    await runtime.sweep();
    assert.equal(spawns, 2);
    assert.equal(runtime.attempts(run.id)[0].state, 'sent');
  }
});

test('handoffOutcome excludes owner grilling turns and deduplicates completed worker threads', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run = store.start(origin);
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message)
    VALUES ('g1',?,'grilling',NULL,1,'completed','{}','env','never',?,'q1'),
           ('g2',?,'grilling',NULL,2,'completed','{}','env','never',?,'q2'),
           ('p1',?,'planner',NULL,1,'completed','{}','env','never','thr_plan','plan1'),
           ('p2',?,'planner',NULL,2,'completed','{}','env','never','thr_plan','plan2')`)
    .run(run.id, origin.threadId, run.id, origin.threadId, run.id, run.id);
  const outcome = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as { sources: { role: string; threadId: string; taskId?: string; taskTitle?: string; round?: number }[] };
  assert.deepEqual(outcome.sources, [{ role: 'planner', threadId: 'thr_plan' }]);

  // Enrich taskId, taskTitle (from saved plan), and round (for gate/review roles).
  store.transition({ runId: run.id, revision: run.revision, phase: 'grilling', eventId: 'plan_v1', decision: 'plan', basis: 'test' }, { planVersion: 'v1' });
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,?,?,?)").run(
    run.id, 'plan', 'v1', JSON.stringify({ entry: 'PLAN.md', version: 'v1', format: 'x', documents: [], verification: '', tasks: [{ id: 4, title: 'Миграции SQLite' }] }),
  );
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'4','{}')").run(run.id);
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message)
    VALUES ('c4',?,'coder','4',1,'completed','{}','env','never','thr_c4','code'),
           ('tc4',?,'task_check','4',1,'completed','{}','env','never','thr_c4','check'),
           ('v1',?,'verify','4',1,'completed','{}','env','never','thr_v1','verify1'),
           ('v2',?,'verify','4',2,'completed','{}','env','never','thr_v2','verify2')`)
    .run(run.id, run.id, run.id, run.id);
  const enriched = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as { sources: unknown[] };
  assert.deepEqual(enriched.sources, [
    { role: 'planner', threadId: 'thr_plan' },
    { role: 'coder', threadId: 'thr_c4', taskId: '4', taskTitle: 'Миграции SQLite' },
    { role: 'task_check', threadId: 'thr_c4', taskId: '4', taskTitle: 'Миграции SQLite' },
    { role: 'verify', threadId: 'thr_v1', round: 1 },
    { role: 'verify', threadId: 'thr_v2', round: 2 },
  ]);
});

test('handoffRecoveryFix spawns a scoped repair thread and auto-resumes the paused Run when the repair thread completes', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run = store.start({
    ...origin,
    settings: {
      planner: { providerId: 'claude-code', model: 'claude-opus-5-5', reasoningLevel: 'high' },
      coder: { providerId: 'acp-antigravity', model: 'gemini-4-hydrogen', reasoningLevel: 'low' },
    },
  });
  // Activate handoff_modes row for the owner thread so experimental_thread.events triggers refreshEntry.
  store.db.prepare('INSERT INTO handoff_modes VALUES (?,?)').run(origin.threadId, JSON.stringify({
    mode: 'active', since: 0, projectId: origin.projectId, environmentId: origin.environmentId,
    hostId: origin.hostId, branch: 'main', settings: {}, runId: run.id, toAif: false,
    previous: null, planner: null, activation: 'act', reason: null, localAif: false,
  }));
  store.pause(run, new Error('Перед группой нужно разобрать изменения: AGENTS.md'));
  const paused = store.get(run.id);
  assert.ok(store.recovery(paused));

  let childStatus: 'active' | 'idle' = 'active';
  const spawned: any[] = [];
  const childThread = () => makeThreadResponse({
    id: 'thr_repair_1', projectId: origin.projectId, parentThreadId: origin.threadId,
    environmentId: origin.environmentId, providerId: 'acp-antigravity',
    status: childStatus, runtime: { displayStatus: childStatus }, queuedMessageCount: 0,
  });
  h.harness.sdk.stub('threads.spawn', (input: any) => { spawned.push(input); return childThread(); });
  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) =>
    threadId === 'thr_repair_1' ? childThread() : makeThreadResponse({ id: threadId, projectId: origin.projectId, environmentId: origin.environmentId, status: 'idle' }),
  );
  h.harness.sdk.stub('threads.events.list', ({ threadId }: { threadId: string }) =>
    threadId === 'thr_repair_1' && childStatus === 'idle'
      ? [{ seq: 5, type: 'turn/completed', scope: { kind: 'turn', turnId: 't1' }, data: { status: 'completed' } }]
      : [],
  );

  const res = await h.harness.behavior.callRpc('handoffRecoveryFix', {
    threadId: origin.threadId, runId: paused.id, revision: paused.revision,
    label: 'Закоммитить AGENTS.md',
    instruction: 'Выполни git add -- "AGENTS.md" и git commit.',
    resumeComment: 'Агент закоммитил AGENTS.md, можно продолжать.',
  }) as { threadId: string };
  assert.equal(res.threadId, 'thr_repair_1');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].providerId, 'acp-antigravity');
  assert.equal(spawned[0].model, 'gemini-4-hydrogen');
  assert.match(spawned[0].prompt, /AGENTS\.md/);

  const runningOutcome = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as any;
  assert.equal(runningOutcome.recoveryFix?.state, 'running');
  assert.equal(runningOutcome.recoveryFix?.threadId, 'thr_repair_1');

  // Once the repair thread completes, experimental_thread.events auto-resumes the paused Run.
  childStatus = 'idle';
  await h.harness.behavior.emitThreadEvent('experimental_thread.events', { thread: childThread(), sequence: 5 });
  const resumed = store.get(run.id);
  assert.equal(store.recovery(resumed), null, 'Run must auto-resume after repair thread finishes');
  assert.equal(resumed.reason, null);
  assert.ok(resumed.revision > paused.revision);
});

test('HandoffInput abandons a deleted (404) thread instead of retrying forever', async t => {
  const { HandoffInput } = await import('../handoff-input.ts');
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb);
  const input = new HandoffInput(h.bb, store, runtime, async () => { throw new Error('unused'); }, () => {});
  const run = store.start({ ...origin, threadId: 'thr_deleted_404' });
  store.db.prepare('INSERT OR REPLACE INTO handoff_modes VALUES (?,?)').run(
    'thr_deleted_404',
    JSON.stringify({ mode: 'active', activation: 'a1', previous: null, planner: null, reason: null, localAif: null, since: 0, projectId: 'project', environmentId: 'env', hostId: 'host', branch: 'main', settings: {}, runId: run.id, toAif: false }),
  );
  h.harness.sdk.stub('threads.events.list', () => { throw new Error('HTTP 404: Thread not found'); });
  assert.equal(input.pendingThreads().some(row => row.threadId === 'thr_deleted_404'), true);
  await input.refresh('thr_deleted_404');
  assert.equal(input.pendingThreads().some(row => row.threadId === 'thr_deleted_404'), false);
  assert.equal(input.view('thr_deleted_404').mode, 'off');
  assert.equal(store.get(run.id).stopping, true);
});

test('handoffOutcome distinguishes technical review recovery from manual review pause, recovery guidance retries crashes in verify/review, and 404 unlocks recoveryFix', async t => {
  const { handoffRecoveryGuidance } = await import('../lib/handoff-recovery.ts');
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run = store.start(origin);
  const inReview = store.transition({ runId: run.id, revision: run.revision, phase: run.phase, eventId: 'to-review', decision: 'review', basis: 'test' }, { phase: 'review' });

  // Technical pause (recovery) in phase === 'review' must NOT expose manualReview=true.
  store.pause(inReview, new Error('Проверяющий не завершил работу.'));
  const paused = store.get(run.id);
  const techOutcome = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as { manual: boolean; manualReview?: boolean; recovery?: boolean };
  assert.equal(techOutcome.manual, true);
  assert.equal(techOutcome.recovery, true);
  assert.equal(techOutcome.manualReview, false);

  // Technical crash in review or verify must offer 1-click instant_resume instead of Task N.
  for (const [phase, reason] of [
    ['review', 'Проверяющий не завершил работу.'],
    ['review', 'Перепроверка прервана.'],
    ['review', 'В журнале Review отсутствует команда: npm test'],
    ['verify', 'Попытка прервана.'],
  ] as const) {
    const g = handoffRecoveryGuidance(reason, phase, '4', { isRecovery: true });
    assert.equal(g.options[0].mode, 'instant_resume', `expected instant_resume for ${phase}: ${reason}`);
  }
  const manualVerifyGuidance = handoffRecoveryGuidance('Укажите Task N для исправления Verify.', 'verify', '4', { isRecovery: false });
  assert.equal(manualVerifyGuidance.options[0].mode, 'fill_comment');
  assert.equal(manualVerifyGuidance.options[1].mode, 'reverify');

  // If recoveryFix child thread returns 404, polling marks it failed so manual UI unlocks.
  store.db.prepare('INSERT INTO handoff_modes VALUES (?,?)').run(origin.threadId, JSON.stringify({
    mode: 'active', since: 0, projectId: origin.projectId, environmentId: origin.environmentId,
    hostId: origin.hostId, branch: 'main', settings: {}, runId: run.id, toAif: false,
    previous: null, planner: null, activation: 'act', reason: null, localAif: false,
  }));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'recovery_fix',?,?)").run(
    run.id, String(paused.revision), JSON.stringify({ threadId: 'thr_gone_404', label: 'Fix', resumeComment: 'done', state: 'running', error: null }),
  );
  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) => {
    if (threadId === 'thr_gone_404') throw Object.assign(new Error('HTTP 404: Thread not found'), { status: 404 });
    return makeThreadResponse({ id: threadId, projectId: origin.projectId, environmentId: origin.environmentId, status: 'idle' });
  });
  h.harness.sdk.stub('threads.events.list', () => []);
  await h.harness.behavior.emitThreadEvent('experimental_thread.events', {
    thread: makeThreadResponse({ id: 'thr_gone_404', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle' }),
    sequence: 1,
  });
  const after404 = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as { recoveryFix?: { state: string; error: string | null } };
  assert.equal(after404.recoveryFix?.state, 'failed');
  assert.match(after404.recoveryFix?.error ?? '', /удалён/i);

  // Genuine manual Review pause (without recovery) exposes manualReview=true.
  store.resume(paused, 'Повторить');
  const resumed = store.get(run.id);
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'manual',?,?)").run(
    run.id, String(resumed.revision), JSON.stringify({ reason: 'Manual review required' }),
  );
  const manualOutcome = await h.harness.behavior.callRpc('handoffOutcome', { threadId: origin.threadId }) as { manual: boolean; manualReview?: boolean; recovery?: boolean };
  assert.equal(manualOutcome.manual, true);
  assert.equal(manualOutcome.recovery, false);
  assert.equal(manualOutcome.manualReview, true);

  // Handoff worker subthreads suppress suggested command chips while preserving gate summary.
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message)
    VALUES ('rev-w1',?,'review',NULL,1,'completed','{}','env','never','thr_worker_review','review')`).run(run.id);
  h.harness.sdk.stub('threads.output', ({ threadId }: { threadId: string }) => ({
    output: threadId === 'thr_worker_review'
      ? 'Done.\n```aif-gate-result\n' + JSON.stringify({
          schema_version: 1, gate: 'review', status: 'fail', blocking: true,
          blockers: [{ id: 'R1', severity: 'error', summary: 'Fix bug' }],
          affected_files: ['a.ts'], suggested_next: { command: '/aif-fix', reason: 'Fix R1' },
        }) + '\n```'
      : '',
  }));
  const workerSuggestions = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_worker_review' }) as { items: unknown[]; gate: { status: string } | null };
  assert.equal(workerSuggestions.items.length, 0);
  assert.equal(workerSuggestions.gate?.status, 'fail');

  // Dedicated recovery UX for branch drift, closure-first review pause, and provider quota/rate-limit.
  const driftG = handoffRecoveryGuidance('Ветка репозитория изменилась: ожидалась «feature/cabinet», текущая «main».', 'review', '17');
  assert.equal(driftG.options[0].mode, 'agent_fix');
  assert.match(driftG.options[0].label, /feature\/cabinet/);
  const closureG = handoffRecoveryGuidance('Все прежние блокеры Review закрыты, но найдены новые (review.R55) — требуется решение владельца. review.R55 Bug', 'review', '17', { isRecovery: false });
  assert.equal(closureG.options[0].mode, 'fill_comment');
  assert.match(closureG.hint, /Принять без доработки/);
  const quotaG = handoffRecoveryGuidance('HTTP 429 rate limit exceeded', 'review', '17', { isRecovery: true });
  assert.equal(quotaG.options[0].mode, 'instant_resume');
  assert.match(quotaG.hint, /лимит/i);
});

test('HandoffRuntime auto-retries transient read-only failures up to limit before pausing', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000, 30_000, 2, 0);
  const run = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run.id);
  store.transition({ runId: run.id, eventId: 'rev-start', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'review' },
    { phase: 'review', reviewRound: 1 }, { ...effect, role: 'review', taskId: '1', round: 1 });
  let spawnIdx = 0;
  const msgs = new Map<string, string>();
  h.harness.sdk.stub('threads.spawn', ({ prompt, input }: { prompt?: string; input?: { text: string }[] }) => {
    const id = `thr-rev-${++spawnIdx}`;
    msgs.set(id, prompt ?? input?.[0]?.text ?? '');
    return makeThreadResponse({ id, providerId: effect.selection.providerId, projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle' });
  });
  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) =>
    makeThreadResponse({ id: threadId, providerId: effect.selection.providerId, projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle' }));
  h.harness.sdk.stub('environments.get', () => ({ id: origin.environmentId, hostId: origin.hostId, projectId: origin.projectId, path: '/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('threads.events.list', ({ threadId }: { threadId: string }) => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: `req-${threadId}`, input: [{ type: 'text', text: msgs.get(threadId) ?? '' }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: `turn-${threadId}` }, data: { clientRequestId: `req-${threadId}`, providerThreadId: `sess-${threadId}` } },
    { seq: 3, type: 'turn/completed', scope: { kind: 'turn', turnId: `turn-${threadId}` }, data: { status: 'failed' } },
  ]);

  // Attempt 1 fails -> auto-retry #1 queued, run NOT paused.
  await runtime.sweep(); await runtime.sweep();
  assert.equal(store.recovery(store.get(run.id)), null);
  assert.equal(runtime.attempts(run.id).length, 2);
  assert.equal(runtime.attempts(run.id)[1].state, 'reserved');

  // Attempt 2 fails -> auto-retry #2 queued, run NOT paused.
  await runtime.sweep(); await runtime.sweep();
  assert.equal(store.recovery(store.get(run.id)), null);
  assert.equal(runtime.attempts(run.id).length, 3);
  assert.equal(runtime.attempts(run.id)[2].state, 'reserved');

  // Attempt 3 fails -> limit (2 retries) reached, run pauses for manual recovery.
  await runtime.sweep(); await runtime.sweep();
  assert.ok(store.recovery(store.get(run.id)));
  assert.equal(runtime.attempts(run.id).length, 3);
  assert.equal(runtime.attempts(run.id)[2].state, 'failed');
});

test('owner thread with grilling attempt is not misclassified as a Handoff worker in suggestions', async t => {
  const snap = snapshot({ root: '/proj', skills: ['aif-verify', 'aif-fix', 'aif-plan', 'aif-implement'] });
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      return structuredClone(snap);
    },
  });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run = store.start(origin);
  // Simulate a completed grilling attempt recorded on the owner thread, then Handoff stopped.
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message)
    VALUES ('grill-1',?,'grilling',NULL,1,'completed','{}','env','never',?,'interview')`).run(run.id, origin.threadId);
  store.transition({ runId: run.id, eventId: 'stop-done', phase: run.phase, revision: run.revision, decision: 'stopped', basis: 'done' }, { phase: 'stopped', stopping: false, reason: null });
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: origin.threadId, projectId: origin.projectId, environmentId: origin.environmentId, providerId: 'claude-code', status: 'idle' }));
  h.harness.sdk.stub('environments.get', () => ({ id: origin.environmentId, hostId: origin.hostId, projectId: origin.projectId, path: '/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('threads.events.list', () => []);
  h.harness.sdk.stub('threads.output', () => ({ output: 'Done.\nNext step: `/aif-verify`' }));
  const view = await h.harness.behavior.callRpc('suggestions', { threadId: origin.threadId }) as { items: Array<{ id: string }> };
  assert.ok(view.items.some(item => item.id === 'aif-verify'), 'owner thread after grilling must still receive AI Factory command suggestions');
});

test('HandoffRuntime attaches native BB skill mentions when available and falls back to agent-only SKILL.md path otherwise', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { resolveSkillFile } = await import('../handoff-workspace.ts');
  const dir = await mkdtemp(join(tmpdir(), 'handoff-skill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.claude/skills/aif-implement'), { recursive: true });
  await writeFile(join(dir, '.ai-factory.json'), JSON.stringify({ agents: [{ id: 'claude', skillsDir: '.claude/skills' }] }));
  await writeFile(join(dir, '.claude/skills/aif-implement/SKILL.md'), '# aif-implement\n');
  assert.deepEqual(await resolveSkillFile({ root: dir, skill: 'aif-implement' }), { path: '.claude/skills/aif-implement/SKILL.md' });
  assert.deepEqual(await resolveSkillFile({ root: dir, skill: 'aif-missing' }), { path: null });

  const spawned: Array<{ providerId: string; prompt?: string; input?: Array<{ type: string; text: string; mentions?: Array<{ start: number; end: number; resource: { kind: string; source: string; name: string; trigger: string } }>; visibility?: string }> }> = [];
  h.harness.sdk.stub('providers.list', () => [
    { id: 'claude-code', composerActions: [{ kind: 'plan', command: { trigger: '/', name: 'plan' } }] },
    { id: 'acp-antigravity', composerActions: [] },
  ]);
  h.harness.sdk.stub('projects.commands', ({ provider }: { provider: string }) => ({
    commands: provider === 'claude-code'
      ? [{ name: 'aif-review', source: 'skill', origin: 'project', description: 'Review', argumentHint: null }]
      : [],
  }));
  h.harness.sdk.stub('threads.spawn', (payload: typeof spawned[number]) => {
    spawned.push(payload);
    return makeThreadResponse({ id: `thr-skill-${spawned.length}`, providerId: payload.providerId, projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'active' });
  });
  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) =>
    makeThreadResponse({ id: threadId, providerId: 'claude-code', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'active' }));
  h.harness.sdk.stub('threads.events.list', () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);

  const runtime = new HandoffRuntime(store, h.bb, 60_000, 30_000, 2, 0, async (_run, _env, skill) => (await resolveSkillFile({ root: dir, skill })).path);

  // Case 1: claude-code review -> gets BOTH native /plan AND native /aif-review skill mention!
  const run1 = store.start(origin);
  store.transition({ runId: run1.id, eventId: 'rev-skill', phase: run1.phase, revision: run1.revision, decision: 'dispatch', basis: 'review' },
    { phase: 'review', reviewRound: 1 }, { ...effect, role: 'review', taskId: null, round: 1, selection: { providerId: 'claude-code', model: 'sonnet', reasoningLevel: null }, message: '/aif-review in draft-preparation mode.' });
  await runtime.sweep();
  assert.equal(spawned[0].input?.length, 1);
  assert.deepEqual(
    spawned[0].input?.[0].mentions?.map(m => ({ name: m.resource.name, source: m.resource.source, slice: spawned[0].input![0].text.slice(m.start, m.end) })),
    [
      { name: 'plan', source: 'command', slice: '/plan' },
      { name: 'aif-review', source: 'skill', slice: '/aif-review' },
    ],
  );

  // Case 2: acp-antigravity coder when skills are only in .claude/skills -> gets agent-only SKILL.md fallback block while block 0 stays exact!
  const run2 = store.start({ ...origin, threadId: 'owner-2', messageId: 'm2' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run2.id);
  store.transition({ runId: run2.id, eventId: 'coder-skill', phase: run2.phase, revision: run2.revision, decision: 'dispatch', basis: 'coder' },
    { taskId: '1' }, { ...effect, role: 'coder', taskId: '1', round: 1, selection: { providerId: 'acp-antigravity', model: 'gemini', reasoningLevel: null }, message: '/aif-implement @PLAN.md\nImplement Task 1.' });
  await runtime.sweep();
  assert.equal(spawned[1].input?.length, 2);
  assert.match(spawned[1].input?.[0].text ?? '', /^\/aif-implement @PLAN\.md/);
  assert.equal(spawned[1].input?.[1].visibility, 'agent-only');
  assert.match(spawned[1].input?.[1].text ?? '', /\.claude\/skills\/aif-implement\/SKILL\.md/);
});

test('P0-1: deleted worker thread (404) lets Stop cancel the attempt and release the workspace, and Stop skips unrelated owner turns', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run = store.start(origin);
  store.transition({ runId: run.id, eventId: 'res-ws', phase: run.phase, revision: run.revision, decision: 'plan', basis: 'ws' },
    { phase: 'planning' }, { ...effect, role: 'planner', taskId: null, round: 1 }, { checkout: '/proj', artifact: '/proj/PLAN.md', exists: false });
  const a = store.db.prepare('SELECT id FROM handoff_attempts WHERE runId=?').get(run.id) as { id: string };
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='deleted-worker' WHERE id=?").run(a.id);

  // Worker thread was deleted in BB (404).
  h.harness.sdk.stub('threads.get', () => {
    const err = Object.assign(new Error('HTTP 404: Thread not found'), { name: 'BbHttpError', status: 404, code: 'thread_not_found' });
    throw err;
  });
  const runtime = new HandoffRuntime(store, h.bb);
  await runtime.stop(run.id);
  assert.equal(store.get(run.id).phase, 'stopped');
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM handoff_reservations WHERE runId=?').get(run.id) as { n: number }).n, 0);

  // Separate run: Stop must NOT call threads.stop when a newer unrelated turn is running on the thread.
  const run2 = store.start({ ...origin, threadId: 'owner-foreign', messageId: 'm-foreign' });
  store.transition({ runId: run2.id, eventId: 'p2', phase: run2.phase, revision: run2.revision, decision: 'plan', basis: 'ws2' },
    { phase: 'planning' }, { ...effect, role: 'planner', taskId: null, round: 1, message: 'plan prompt' }, { checkout: '/proj2', artifact: '/proj2/PLAN.md', exists: false });
  const a2 = store.db.prepare('SELECT id, message FROM handoff_attempts WHERE runId=?').get(run2.id) as { id: string; message: string };
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='shared-worker' WHERE id=?").run(a2.id);
  const stopCalls: string[] = [];
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'shared-worker', parentThreadId: run2.threadId, projectId: run2.projectId, environmentId: run2.environmentId, providerId: 'codex', status: 'active' }));
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('threads.stop', ({ threadId }: { threadId: string }) => { stopCalls.push(threadId); return { ok: true }; });
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r1', input: [{ type: 'text', text: a2.message }] } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't1' }, data: { clientRequestId: 'r1', providerThreadId: 's1' } },
    { seq: 3, type: 'turn/completed', scope: { kind: 'turn', turnId: 't1' }, data: { status: 'completed' } },
    { seq: 4, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r2', input: [{ type: 'text', text: 'Owner manual follow-up' }] } },
  ]);
  await runtime.stop(run2.id);
  assert.deepEqual(stopCalls, []);
  assert.equal(store.get(run2.id).phase, 'stopped');

  // Queued-only attempt (!trace && owned.length > 0): delete queued message and skip threads.stop so any active foreign turn survives.
  const run3 = store.start({ ...origin, threadId: 'owner-queued', messageId: 'm-queued' });
  store.transition({ runId: run3.id, eventId: 'p3', phase: run3.phase, revision: run3.revision, decision: 'plan', basis: 'ws3' },
    { phase: 'planning' }, { ...effect, role: 'planner', taskId: null, round: 1, message: 'queued plan prompt' }, { checkout: '/proj3', artifact: '/proj3/PLAN.md', exists: false });
  const a3 = store.db.prepare('SELECT id, message FROM handoff_attempts WHERE runId=?').get(run3.id) as { id: string; message: string };
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='queued-worker' WHERE id=?").run(a3.id);
  const queuedStops: string[] = [];
  const deletedQueued: string[] = [];
  let queueItems = [{ id: 'q1', content: [{ type: 'text', text: a3.message }] }];
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'queued-worker', parentThreadId: run3.threadId, projectId: run3.projectId, environmentId: run3.environmentId, providerId: 'codex', status: 'active' }));
  h.harness.sdk.stub('threads.events.list', () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', () => queueItems);
  h.harness.sdk.stub('threads.queuedMessages.delete', ({ queuedMessageId }: { queuedMessageId: string }) => {
    deletedQueued.push(queuedMessageId);
    queueItems = queueItems.filter(q => q.id !== queuedMessageId);
    return { ok: true };
  });
  h.harness.sdk.stub('threads.stop', ({ threadId }: { threadId: string }) => { queuedStops.push(threadId); return { ok: true }; });
  await runtime.stop(run3.id);
  assert.deepEqual(deletedQueued, ['q1']);
  assert.deepEqual(queuedStops, [], 'queued-only attempt must not call threads.stop');
  assert.equal(store.get(run3.id).phase, 'stopped');
});

test('P1-A5: waiting workspace reservation does not churn revision on identical waiting reason', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const blocker = store.start(origin);
  store.transition({ runId: blocker.id, eventId: 'b1', phase: blocker.phase, revision: blocker.revision, decision: 'plan', basis: 'b' },
    { phase: 'planning' }, undefined, { checkout: '/shared', artifact: '/shared/P1.md', exists: false });

  const waiter = store.start({ ...origin, threadId: 'owner-wait', messageId: 'mw' });
  const r1 = store.transition({ runId: waiter.id, eventId: 'w1', phase: waiter.phase, revision: waiter.revision, decision: 'plan', basis: 'w' },
    { phase: 'planning' }, undefined, { checkout: '/shared', artifact: '/shared/P2.md', exists: false });
  assert.equal(r1.revision, 2);
  assert.match(r1.reason ?? '', /заняты другим Run/);
  const r2 = store.transition({ runId: waiter.id, eventId: 'w2', phase: r1.phase, revision: r1.revision, decision: 'plan', basis: 'w' },
    { phase: 'planning' }, undefined, { checkout: '/shared', artifact: '/shared/P2.md', exists: false });
  assert.equal(r2.revision, 2, 'identical waiting reason must not increment revision');
});

test('workspace drift after group acceptance re-baselines cleanly on owner resume and keeps commitProof/commitCandidate valid', async t => {
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { captureCandidate, commitCandidate } = await import('../handoff-candidate.ts');
  const { checkpointGroup } = await import('../handoff-checkpoint.ts');
  const { GateLedger } = await import('../handoff-gates.ts');
  const { resolveSettings } = await import('../handoff-settings.ts');
  const { handoffRecoveryGuidance, isWorkspaceDriftReason } = await import('../lib/handoff-recovery.ts');

  const root = await mkdtemp(join(tmpdir(), 'handoff-rebaseline-'));
  const storage = await mkdtemp(join(tmpdir(), 'handoff-rebaseline-vault-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(storage, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const planText = [
    '# Plan',
    '',
    '## Tasks',
    '',
    '- [x] Task 1: First task. Files: `task1.txt`.',
    '  Verification: `echo ok`',
    '- [ ] Task 2: Second task. Files: `task2.txt`.',
    '  Verification: `echo ok`',
    '- [ ] Task 3: Third task. Files: `task3.txt`.',
    '  Verification: `echo ok`',
    '',
  ].join('\n');
  await writeFile(join(root, 'base.txt'), 'init\n');
  await writeFile(join(root, 'plan.md'), planText);
  git('add', 'base.txt', 'plan.md');
  git('commit', '-qm', 'init');
  const head0 = git('rev-parse', 'HEAD');

  const readManifestFromDisk = async () => {
    const text = await readFile(join(root, 'plan.md'), 'utf8');
    const version = createHash('sha256').update(text).digest('hex');
    return {
      entry: 'plan.md',
      format: 'aif-plan/1.0.0:test',
      version,
      documents: [{ path: 'plan.md', text }],
      tasks: [
        { id: 1, title: 'First task', done: true, phase: 1, kind: 'code' as const, dependsOn: [], files: ['task1.txt'], source: 'plan.md', detail: 'Verification: `echo ok`' },
        { id: 2, title: 'Second task', done: false, phase: 1, kind: 'code' as const, dependsOn: [1], files: ['task2.txt'], source: 'plan.md', detail: 'Verification: `echo ok`' },
        { id: 3, title: 'Third task', done: false, phase: 1, kind: 'code' as const, dependsOn: [1], files: ['task3.txt'], source: 'plan.md', detail: 'Verification: `echo ok`' },
      ],
      verification: 'echo ok',
    };
  };
  const manifest = await readManifestFromDisk();

  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }) => {
      if (method === 'loadManifest') return readManifestFromDisk();
      if (method === 'captureCandidate') return captureCandidate(input as Parameters<typeof captureCandidate>[0], storage);
      if (method === 'checkpointGroup') return checkpointGroup(input as Parameters<typeof checkpointGroup>[0], storage);
      if (method === 'commitCandidate') return commitCandidate(input as Parameters<typeof commitCandidate>[0], storage);
      return {};
    },
  });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: origin.threadId, projectId: origin.projectId, environmentId: origin.environmentId, status: 'idle' }));
  h.harness.sdk.stub('environments.get', () => ({ id: origin.environmentId, hostId: origin.hostId, projectId: origin.projectId, path: root, status: 'ready', lifecycle: { phase: 'active' } }));
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const run0 = store.start({
    ...origin,
    settings: resolveSettings({ providerId: 'codex', model: 'm', reasoningLevel: null }, { git: true, parallel: 2 }),
  });
  const s0 = await captureCandidate({ root, runId: run0.id, git: true, branch: 'main', exclude: ['plan.md'] }, storage);

  // Task 1 wrote task1.txt and was accepted at s1.
  await writeFile(join(root, 'task1.txt'), 'from-task-1\n');
  const s1 = await captureCandidate({ root, runId: run0.id, git: true, branch: 'main', exclude: ['plan.md'] }, storage);

  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'plan',?,?)").run(run0.id, manifest.version, JSON.stringify(manifest));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'planning','packet',?)").run(run0.id, JSON.stringify({
    destination: {
      checkout: root, artifact: join(root, 'plan.md'), exists: false, entry: 'plan.md',
      plan: 'plan.md', plans: '.', branch: 'main', base: head0, prepared: true, layout: 'classic',
    },
    options: { runId: run0.id, mode: 'full', slug: 'rebaseline-test', git: true, createBranch: false, baseBranch: 'main', prefix: '', sourceBranch: 'main' },
    brief: {
      slug: 'rebaseline-test', goal: 'test', constraints: [], criteria: ['ok'], outOfScope: [],
      decisions: [], references: [], facts: [], proposals: [], unknowns: [], research: null, reconciliation: false,
    },
  }));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','base',?)").run(run0.id, JSON.stringify(s0.id));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','group',?)").run(run0.id, JSON.stringify({
    ids: [1], sha: head0, root, snapshot: s0.id, sequential: false, reason: null,
  }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}'),(?,'2','{}'),(?,'3','{}')").run(run0.id, run0.id, run0.id);
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,planVersion,candidate,state,requested,environmentId,resume,threadId,turnId,message)
    VALUES ('coder-1',?,'coder','1',1,?,?,'completed','{}','env','never','thr-c1','turn-c1','task 1')`).run(run0.id, manifest.version, s0.id);
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'task_result','coder-1',?)").run(run0.id, JSON.stringify({
    startSnapshot: s0.id, candidate: s1.id, checked: [{ seq: 1, command: 'echo ok', cwd: root, exitCode: 0, outputRef: 'thr-c1#msg=1', report: null }],
  }));
  const implRun = store.transition(
    { runId: run0.id, phase: run0.phase, revision: run0.revision, eventId: 'impl', decision: 'implementing', basis: 'test' },
    { phase: 'implementing', base: head0, planVersion: manifest.version, acceptedVersion: manifest.version, candidate: s1.id, taskId: '1', reason: null },
    undefined,
    { checkout: root, artifact: join(root, 'plan.md'), exists: false },
  );

  // Recovery/owner commits Task 1 + an unrelated file on main -> HEAD advances to head1, tree is clean.
  await writeFile(join(root, 'unrelated.txt'), 'owner-committed\n');
  git('add', '-A');
  git('commit', '-qm', 'chore: commit pending changes');
  const head1 = git('rev-parse', 'HEAD');
  assert.notEqual(head1, head0);

  // Silent tamper detection MUST still reject checkpointGroup with stale accepted snapshot.
  await assert.rejects(
    () => checkpointGroup({
      root, docs: manifest.documents, branch: 'main',
      accepted: { runId: implRun.id, base: s0.id, candidate: s1.id, proof: [{ before: s0.id, after: s1.id, snapshot: s0.id }] },
    }, storage),
    /Рабочая копия изменилась после приёмки группы\./,
  );

  // Pause on workspace drift and verify guidance UX + helper classification.
  store.pause(implRun, new Error('Рабочая копия изменилась после приёмки группы.'));
  const paused = store.get(implRun.id);
  assert.equal(isWorkspaceDriftReason(paused.reason), true);
  assert.equal(isWorkspaceDriftReason('Перед группой нужно разобрать неподтверждённые изменения.'), false);
  assert.equal(isWorkspaceDriftReason('Перед группой нужно разобрать неподтверждённые изменения.', { afterRecoveryFix: true }), true);
  const guidance = handoffRecoveryGuidance(paused.reason, 'implementing', '1', { isRecovery: true });
  assert.equal(guidance.options[0].id, 'resync-workspace');
  assert.equal(guidance.options[0].mode, 'instant_resume');
  assert.equal(guidance.options[0].recommended, true);

  // Owner clicks resume (even via the generic restart action) -> re-baselines onto head1 cleanly without stopping the Run!
  const resumed = await h.harness.behavior.callRpc('outcomeAction', {
    threadId: origin.threadId,
    runId: paused.id,
    revision: paused.revision,
    action: 'restart',
    comment: 'Повторить шаг и проверки',
  }) as { revision: number; base: string; candidate: string; reason: string | null; phase: string };
  assert.equal(resumed.phase, 'implementing');
  assert.equal(resumed.reason, null);
  assert.equal(resumed.base, head1);
  assert.equal(store.recovery(store.get(paused.id)), null);

  const ledger = new GateLedger(store);
  const newBase = ledger.read<string>(store.get(paused.id), 'execution', 'base');
  assert.equal(newBase, resumed.candidate);
  assert.notEqual(newBase, s0.id);
  assert.deepEqual(await ledger.commitProof(store.get(paused.id), h.bb), []);

  // Next parallel group checkpoint (with accepted omitted because candidate === base) succeeds at head1!
  const ck = await checkpointGroup({ root, docs: manifest.documents, branch: 'main' }, storage);
  assert.equal(ck.sha, head1);

  // Task 2 executes on top of head1 and commits cleanly via commitCandidate using only post-rebaseline proof.
  await writeFile(join(root, 'task2.txt'), 'from-task-2\n');
  const s2 = await captureCandidate({ root, runId: paused.id, git: true, branch: 'main', exclude: ['plan.md'] }, storage);
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,planVersion,candidate,state,requested,environmentId,resume,threadId,turnId,message)
    VALUES ('coder-2',?,'coder','2',1,?,?,'completed','{}','env','never','thr-c2','turn-c2','task 2')`).run(paused.id, manifest.version, newBase);
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'task_result','coder-2',?)").run(paused.id, JSON.stringify({
    startSnapshot: newBase, candidate: s2.id, checked: [{ seq: 2, command: 'echo ok', cwd: root, exitCode: 0, outputRef: 'thr-c2#msg=2', report: null }],
  }));
  h.harness.sdk.stub('threads.events.list', () => []);
  const proofAfterRebase = await ledger.commitProof(store.get(paused.id), h.bb);
  assert.equal(proofAfterRebase.length, 1);
  const committed = await commitCandidate({
    root, runId: paused.id, branch: 'main', base: newBase!, candidate: s2.id, proof: proofAfterRebase,
  }, storage);
  assert.equal(committed.status, 'committed');
  assert.equal(git('rev-parse', 'HEAD^'), head1);
  assert.equal(git('show', 'HEAD:task2.txt'), 'from-task-2');

  // Re-baseline during review phase transitions back to verify (never skips verification), and refuses mutated plan files.
  const reviewRun = store.transition(
    { runId: paused.id, phase: 'implementing', revision: store.get(paused.id).revision, eventId: 'to-rev', decision: 'review', basis: 'test' },
    { phase: 'review', candidate: s2.id, verifyRound: 1, reviewRound: 1, reason: null },
  );
  store.pause(reviewRun, new Error('Кандидат изменился после проверки.'));
  const pausedReview = store.get(paused.id);
  await writeFile(join(root, 'plan.md'), planText + '\n<!-- mutated -->\n');
  await assert.rejects(
    () => h.harness.behavior.callRpc('outcomeAction', {
      threadId: origin.threadId, runId: pausedReview.id, revision: pausedReview.revision, action: 'restart', comment: 'resume',
    }),
    /комплект плана изменён вне Run/,
  );
  await writeFile(join(root, 'plan.md'), planText);
  const reviewResumed = await h.harness.behavior.callRpc('outcomeAction', {
    threadId: origin.threadId, runId: pausedReview.id, revision: pausedReview.revision, action: 'restart', comment: 'resume',
  }) as { phase: string; verifyRound: number };
  assert.equal(reviewResumed.phase, 'verify');
  assert.equal(reviewResumed.verifyRound, 1);
});

test('grillingContainsQuestion detects questions inside Markdown blockquotes while ignoring code fences and handoff-brief', async () => {
  const { grillingContainsQuestion } = await import('../confirmation.ts');
  const { handoffGrillingQuickActions } = await import('../lib/handoff-recovery.ts');

  // Blockquoted interview questions (exact pattern produced by Gemini/Claude in grilling).
  const quoted = [
    'Чтобы я понял, передавать ли задачу дальше по цепочке Handoff, уточните два момента.',
    '',
    '> **1. Маршрут работы.** Продолжаем идти по цепочке Handoff на основе готового плана?',
    '> **2. Условия.** Оставляем без изменений все договорённости?',
  ].join('\n');
  assert.equal(grillingContainsQuestion(quoted), true);

  // Code fence or inline code with ? is NOT a question.
  assert.equal(grillingContainsQuestion('Проверил код:\n```ts\nconst x = a ? 1 : 2;\n```\nГотово.'), false);
  assert.equal(grillingContainsQuestion('Проверил параметр `foo?bar` и завершил.'), false);

  // Message containing handoff-brief ends the interview even if it has ?.
  assert.equal(grillingContainsQuestion('Всё ясно?\n```handoff-brief\n{"slug":"x"}\n```'), false);

  // Quick-action buttons for grilling stalls.
  const missingBrief = handoffGrillingQuickActions('Интервью завершилось без вопроса и итогового блока handoff-brief. Отправьте «Продолжи интервью» в этом чате.');
  assert.deepEqual(missingBrief.map(a => a.id), ['finish-brief', 'continue-interview']);
  assert.equal(missingBrief[0].recommended, true);
  assert.equal(missingBrief[1].prompt, 'Продолжи интервью');

  const quoteErr = handoffGrillingQuickActions('Цитата сводки не подтверждена журналом исходного треда.');
  assert.deepEqual(quoteErr.map(a => a.id), ['fix-brief', 'continue-interview']);
  assert.deepEqual(handoffGrillingQuickActions('Рабочая папка или план заняты другим Run.'), []);
});

test('task_check failure auto-fixes with L1 -> L2 escalation, passes report & history, commits cleanly via commitCandidate, and GateLedger.fix escalates across rounds', async t => {
  const { createHash } = await import('node:crypto');
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { captureCandidate, candidateDiff, commitCandidate } = await import('../handoff-candidate.ts');
  const { HandoffResults } = await import('../handoff-results.ts');
  const { GateLedger } = await import('../handoff-gates.ts');
  const { resolveSettings } = await import('../handoff-settings.ts');
  const { handoffRecoveryGuidance } = await import('../lib/handoff-recovery.ts');

  const root = await mkdtemp(join(tmpdir(), 'handoff-autofix-'));
  const storage = await mkdtemp(join(tmpdir(), 'handoff-autofix-vault-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(storage, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');

  const planText = [
    '# Plan',
    '',
    '## Tasks',
    '',
    '- [ ] Task 1: Add greeting module. Files: `app.js`.',
    '  Verification: `node --check app.js`',
    '',
  ].join('\n');
  await writeFile(join(root, 'app.js'), 'export const x = 1;\n');
  await writeFile(join(root, 'plan.md'), planText);
  git('add', 'app.js', 'plan.md');
  git('commit', '-qm', 'init');
  const head0 = git('rev-parse', 'HEAD');

  const readManifest = async () => {
    const text = await readFile(join(root, 'plan.md'), 'utf8');
    return {
      entry: 'plan.md',
      format: 'aif-plan/1.0.0:test',
      version: createHash('sha256').update(text).digest('hex'),
      documents: [{ path: 'plan.md', text }],
      tasks: [{
        id: 1, title: 'Add greeting module', done: /- \[x\] Task 1:/m.test(text), phase: 1, kind: 'code' as const,
        dependsOn: [], files: ['app.js'], source: 'plan.md', detail: 'Verification: `node --check app.js`',
      }],
      verification: 'node --check app.js',
    };
  };

  const coderModel = { providerId: 'acp-antigravity', model: 'gemini-fast', reasoningLevel: 'low' };
  const strongModel = { providerId: 'claude-code', model: 'claude-opus', reasoningLevel: 'high' };
  const settings = resolveSettings(coderModel, {
    git: true, parallel: 1, fixLimit: 2, fixEscalateAfter: 1, fixerStrongModel: strongModel,
  });

  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const results = new HandoffResults(store, h.bb);
  const ledger = new GateLedger(store);
  const manifest0 = await readManifest();
  const run0 = store.start({ ...origin, settings });
  const baseSnap = await captureCandidate({ root, runId: run0.id, git: true, branch: 'main', exclude: ['plan.md'] }, storage);

  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'plan',?,?)").run(run0.id, manifest0.version, JSON.stringify(manifest0));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','base',?)").run(run0.id, JSON.stringify(baseSnap.id));
  store.db.prepare("INSERT OR REPLACE INTO handoff_versions VALUES (?,'execution','group',?)").run(run0.id, JSON.stringify({
    ids: [1], sha: head0, root, snapshot: baseSnap.id, sequential: false, reason: null,
  }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(run0.id);
  store.transition(
    { runId: run0.id, phase: run0.phase, revision: run0.revision, eventId: 'start-impl', decision: 'implementing', basis: 'test' },
    { phase: 'implementing', base: head0, planVersion: manifest0.version, acceptedVersion: manifest0.version, taskId: '1', reason: null },
    undefined,
    { checkout: root, artifact: join(root, 'plan.md'), exists: false },
  );

  const c = {
    settings,
    brief: { goal: 'test' },
    root,
    branch: 'main',
    read: readManifest,
    write: async (_m: Awaited<ReturnType<typeof readManifest>>, docs: Array<{ path: string; text: string }>) => {
      await writeFile(join(root, docs[0].path), docs[0].text);
      return readManifest();
    },
    capture: async (m: Awaited<ReturnType<typeof readManifest>>) => (await captureCandidate({ root, runId: run0.id, git: true, branch: 'main', exclude: m.documents.map(d => d.path) }, storage)).id,
    diff: (base: string, candidate: string) => candidateDiff({ root, runId: run0.id, base, candidate }, storage),
    patch: async () => { throw new Error('unused'); },
    apply: async () => { throw new Error('unused'); },
  };

  // Track synthetic BB command events by threadId.
  const eventsByThread = new Map<string, Array<{ seq: number; type: string; scope: { kind: string; turnId?: string }; data: unknown }>>();
  h.harness.sdk.stub('threads.events.list', ({ threadId }: { threadId: string }) => eventsByThread.get(threadId) ?? []);

  const completeLatest = (role: 'coder' | 'task_check', threadId: string, turnId: string, reportText: string, exitCode?: number) => {
    const a = store.db.prepare('SELECT id FROM handoff_attempts WHERE runId=? AND role=? ORDER BY rowid DESC LIMIT 1').get(run0.id, role) as { id: string };
    store.db.prepare("UPDATE handoff_attempts SET state='completed', threadId=?, turnId=? WHERE id=?").run(threadId, turnId, a.id);
    store.db.prepare('INSERT OR REPLACE INTO handoff_results VALUES (?,?)').run(a.id, reportText);
    if (exitCode !== undefined) {
      eventsByThread.set(threadId, [{
        seq: 13, type: 'item/completed', scope: { kind: 'turn', turnId },
        data: { item: { type: 'commandExecution', cwd: root, command: 'node --check app.js', exitCode, status: exitCode === 0 ? 'completed' : 'failed' } },
      }]);
    }
    return a.id;
  };

  // 1) Original coder introduces a syntax error -> task_check fails with exitCode 2.
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,taskId,round,planVersion,candidate,state,requested,environmentId,resume,threadId,turnId,message)
    VALUES ('coder-orig',?,'coder','1',1,?,NULL,'completed',?,'env','never','thr-orig','turn-orig','initial')`).run(run0.id, manifest0.version, JSON.stringify(coderModel));
  await writeFile(join(root, 'app.js'), 'export const x = (;\n');
  await results.advance(store.get(run0.id), c); // schedules task_check #1
  completeLatest('task_check', 'thr-chk-1', 'turn-chk-1', 'FAIL: SyntaxError unexpected token ; in app.js:1', 2);

  // Advance -> MUST NOT pause! Schedules auto-fix attempt #1 on Tier L1 (= coderModel) with /aif-fix --fix-now --no-patch and failure report.
  await results.advance(store.get(run0.id), c);
  assert.equal(store.recovery(store.get(run0.id)), null);
  const fix1 = store.db.prepare("SELECT * FROM handoff_attempts WHERE runId=? AND role='coder' ORDER BY rowid DESC LIMIT 1").get(run0.id) as { id: string; requested: string; message: string; state: string };
  assert.equal(fix1.state, 'reserved');
  assert.deepEqual(JSON.parse(fix1.requested), coderModel);
  assert.match(fix1.message, /^\/aif-fix --fix-now --no-patch/);
  assert.match(fix1.message, /Tier L1 \(gemini-fast\) · attempt 1\/2/);
  assert.match(fix1.message, /SyntaxError unexpected token/);

  // 2) L1 fixer edits app.js but STILL leaves a bug -> task_check fails with exitCode 1.
  await writeFile(join(root, 'app.js'), 'export const x = [;\n');
  completeLatest('coder', 'thr-fix-1', 'turn-fix-1', 'Attempted L1 fix.');
  await results.advance(store.get(run0.id), c); // schedules task_check #2
  completeLatest('task_check', 'thr-chk-2', 'turn-chk-2', 'FAIL: SyntaxError unexpected token ; after [ in app.js:1', 1);

  // Advance -> escalates to Tier L2 (= strongModel) with prior failed attempt summary!
  await results.advance(store.get(run0.id), c);
  assert.equal(store.recovery(store.get(run0.id)), null);
  const fix2 = store.db.prepare("SELECT * FROM handoff_attempts WHERE runId=? AND role='coder' ORDER BY rowid DESC LIMIT 1").get(run0.id) as { id: string; requested: string; message: string; state: string };
  assert.equal(fix2.state, 'reserved');
  assert.deepEqual(JSON.parse(fix2.requested), strongModel);
  assert.match(fix2.message, /^\/aif-fix --fix-now --no-patch/);
  assert.match(fix2.message, /Tier L2 escalation \(claude-opus\) · attempt 2\/2/);
  assert.match(fix2.message, /Previous auto-fix attempts that STILL failed/);
  assert.match(fix2.message, /Attempt #1 \(L1, gemini-fast\)/);

  // 3) L2 fixer fixes app.js cleanly -> task_check exits 0 -> Task 1 completed & commitCandidate succeeds!
  await writeFile(join(root, 'app.js'), 'export const x = 42;\n');
  completeLatest('coder', 'thr-fix-2', 'turn-fix-2', 'Fixed root cause in app.js.');
  await results.advance(store.get(run0.id), c); // schedules task_check #3
  completeLatest('task_check', 'thr-chk-3', 'turn-chk-3', 'PASS: node --check app.js exited 0', 0);
  await results.advance(store.get(run0.id), c);

  const afterTask1 = store.get(run0.id);
  assert.equal((await readManifest()).tasks[0].done, true);
  assert.ok(afterTask1.candidate);
  const proof = await ledger.commitProof(afterTask1, h.bb);
  assert.equal(proof.length, 3, 'original coder + L1 fix + L2 fix form a complete proof chain');
  const committed = await commitCandidate({
    root, runId: run0.id, branch: 'main', base: baseSnap.id, candidate: afterTask1.candidate!, proof,
  }, storage);
  assert.equal(committed.status, 'committed');
  assert.equal(git('show', 'HEAD:app.js'), 'export const x = 42;');

  // 4) GateLedger.fix escalates Verify/Review rework from L1 (round 1) -> L2 (round 2) using /aif-fix --fix-now --no-patch.
  const verifyR1 = store.transition(
    { runId: run0.id, phase: afterTask1.phase, revision: afterTask1.revision, eventId: 'v1', decision: 'verify', basis: 'test' },
    { phase: 'verify', verifyRound: 1 },
  );
  ledger.fix(verifyR1, c, await readManifest(), 'verify', 'Verify round 1 failure', [1]);
  const vFix1 = store.db.prepare("SELECT id, requested, message FROM handoff_attempts WHERE runId=? AND role='coder' ORDER BY rowid DESC LIMIT 1").get(run0.id) as { id: string; requested: string; message: string };
  assert.deepEqual(JSON.parse(vFix1.requested), coderModel);
  assert.match(vFix1.message, /^\/aif-fix --fix-now --no-patch/);
  assert.match(vFix1.message, /Tier L1 \(gemini-fast\)/);
  store.db.prepare("UPDATE handoff_attempts SET state='completed' WHERE id=?").run(vFix1.id);

  const verifyR2 = store.transition(
    { runId: run0.id, phase: store.get(run0.id).phase, revision: store.get(run0.id).revision, eventId: 'v2', decision: 'verify', basis: 'test' },
    { phase: 'verify', verifyRound: 2 },
  );
  ledger.fix(verifyR2, c, await readManifest(), 'verify', 'Verify round 2 failure', [1]);
  const vFix2 = store.db.prepare("SELECT requested, message FROM handoff_attempts WHERE runId=? AND role='coder' ORDER BY rowid DESC LIMIT 1").get(run0.id) as { requested: string; message: string };
  assert.deepEqual(JSON.parse(vFix2.requested), strongModel);
  assert.match(vFix2.message, /^\/aif-fix --fix-now --no-patch/);
  assert.match(vFix2.message, /Tier L2 escalation \(claude-opus\)/);

  // 5) Recovery guidance for exhausted auto-fix shows clear task-fix action instead of generic crash text.
  const guidance = handoffRecoveryGuidance('Task 7: код выхода 2 · thr_x#msg=13 (авто-фикс 2/2 не устранил ошибку: FAIL)', 'implementing', '7', { isRecovery: true });
  assert.equal(guidance.options[0].id, 'retry-task-fix');
  assert.equal(guidance.options[0].mode, 'instant_resume');
});

test('stall watchdog uses latest event createdAt (ignoring lastReadAt updatedAt), stops stalled worker, fails attempt and pauses Run', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000, 100);
  const run = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run.id, effect.taskId);
  store.transition({ runId: run.id, eventId: 'coder-start', phase: run.phase, revision: run.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const attempt = runtime.attempts(run.id)[0];
  const msg = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(attempt.id) as { message: string }).message;

  // Simulate user opening the hung worker thread: updatedAt is NOW, while last real turn event is 20 min old!
  const twentyMinAgo = Date.now() - 20 * 60_000;
  let workerThread = makeThreadResponse({
    id: 'stalled-coder',
    providerId: 'codex',
    projectId: origin.projectId,
    parentThreadId: origin.threadId,
    environmentId: origin.environmentId,
    status: 'active',
    updatedAt: Date.now(),
  });
  let stoppedCalls = 0;
  h.harness.sdk.stub('threads.spawn', () => workerThread);
  h.harness.sdk.stub('threads.get', () => workerThread);
  h.harness.sdk.stub('threads.stop', () => {
    stoppedCalls++;
    workerThread = makeThreadResponse({ ...workerThread, status: 'idle', runtime: { displayStatus: 'idle' } });
    return { ok: true };
  });
  h.harness.sdk.stub('threads.events.list', (req: { order?: string; limit?: string }) => {
    const evs = [
      { seq: 1, createdAt: twentyMinAgo, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-1', input: [{ type: 'text', text: msg }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
      { seq: 2, createdAt: twentyMinAgo + 500, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn-1' }, data: { clientRequestId: 'req-1', providerThreadId: 'sess-1' } },
    ];
    return req.order === 'desc' ? [evs[evs.length - 1]] : evs;
  });
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);

  await runtime.sweep(); // dispatch
  await runtime.sweep(); // reconcile -> detects stall via event.createdAt, stops thread, marks failed, pauses Run

  assert.equal(stoppedCalls, 1, 'stalled worker thread MUST be stopped via threads.stop');
  const updated = runtime.attempts(run.id)[0];
  assert.equal(updated.state, 'failed');
  assert.match(updated.reason ?? '', /не проявляет активности/);
  const paused = store.get(run.id);
  const recovery = store.recovery(paused);
  assert.ok(recovery, 'Run must pause with recovery after stalled worker is stopped');
  assert.equal(recovery?.attemptId, updated.id);
});

test('runtime handles idle/error without turn/completed, stale recordResult cancellation, and error-status stop without deadlocking', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000, 50, 0);

  // Case 1: Worker hits status='error' without turn/completed -> fails attempt and pauses Run immediately.
  const run1 = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run1.id, effect.taskId);
  store.transition({ runId: run1.id, eventId: 'd1', phase: run1.phase, revision: run1.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a1 = runtime.attempts(run1.id)[0];
  const m1 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a1.id) as { message: string }).message;
  const errThread = makeThreadResponse({ id: 'err-coder', providerId: 'codex', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'error', runtime: { displayStatus: 'error' } });
  h.harness.sdk.stub('threads.spawn', () => errThread);
  h.harness.sdk.stub('threads.get', () => errThread);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r1', input: [{ type: 'text', text: m1 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't1' }, data: { clientRequestId: 'r1', providerThreadId: 's1' } },
  ]);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  await runtime.sweep();
  await runtime.sweep();
  assert.equal(runtime.attempts(run1.id)[0].state, 'failed');
  assert.ok(store.recovery(store.get(run1.id)), 'worker error without turn/completed must pause Run');

  // Case 2: Stopping a Run with a worker in status='error' transitions to phase='stopped' cleanly.
  const run2 = store.start({ ...origin, threadId: 'parent-2', messageId: 'msg-2' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run2.id, effect.taskId);
  store.transition({ runId: run2.id, eventId: 'd2', phase: run2.phase, revision: run2.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a2 = runtime.attempts(run2.id)[0];
  const m2 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a2.id) as { message: string }).message;
  const errStopThread = makeThreadResponse({ id: 'err-stop', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-2', environmentId: origin.environmentId, status: 'error', runtime: { displayStatus: 'error' } });
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId=? WHERE id=?").run('err-stop', a2.id);
  h.harness.sdk.stub('threads.get', () => errStopThread);
  h.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r2', input: [{ type: 'text', text: m2 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't2' }, data: { clientRequestId: 'r2', providerThreadId: 's2' } },
  ]);
  await runtime.stop(run2.id);
  assert.equal(store.get(run2.id).phase, 'stopped');
  assert.equal(runtime.attempts(run2.id)[0].state, 'cancelled');

  // Case 3: Stale recordResult (candidate changed while worker ran) cancels attempt instead of deadlocking state='sent'.
  const run3 = store.start({ ...origin, threadId: 'parent-3', messageId: 'msg-3' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run3.id, effect.taskId);
  store.transition({ runId: run3.id, eventId: 'd3', phase: run3.phase, revision: run3.revision, decision: 'dispatch', basis: 'coder' }, { candidate: 'cand-old' }, effect);
  const a3 = runtime.attempts(run3.id)[0];
  const m3 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a3.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId=? WHERE id=?").run('stale-worker', a3.id);
  store.transition({ runId: run3.id, eventId: 'rebase', phase: run3.phase, revision: store.get(run3.id).revision, decision: 'rebaseline', basis: 'new' }, { candidate: 'cand-new' });
  const staleThread = makeThreadResponse({ id: 'stale-worker', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-3', environmentId: origin.environmentId, status: 'idle', runtime: { displayStatus: 'idle' } });
  h.harness.sdk.stub('threads.get', () => staleThread);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'r3', input: [{ type: 'text', text: m3 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't3' }, data: { clientRequestId: 'r3', providerThreadId: 's3' } },
    { seq: 3, type: 'item/completed', scope: { kind: 'turn', turnId: 't3' }, data: { item: { type: 'agentMessage', text: 'stale output' } } },
    { seq: 4, type: 'turn/completed', scope: { kind: 'turn', turnId: 't3' }, data: { status: 'completed' } },
  ]);
  await runtime.sweep();
  assert.equal(runtime.attempts(run3.id)[0].state, 'cancelled');

  // Case 4: Stopping a Run with a lingering active grilling attempt cancels grilling and reaches phase='stopped'.
  const run4 = store.start({ ...origin, threadId: 'parent-4', messageId: 'msg-4' });
  store.db.prepare(`INSERT INTO handoff_attempts(id,runId,role,round,state,environmentId,resume,threadId,requested,message)
    VALUES ('grill-1',?,'grilling',1,'sent',?,'resume_if_available',?,?,?)`).run(run4.id, origin.environmentId, 'parent-4', JSON.stringify(effect.selection), 'hi');
  await runtime.stop(run4.id);
  assert.equal(store.get(run4.id).phase, 'stopped');
  const grillState = (store.db.prepare("SELECT state FROM handoff_attempts WHERE id='grill-1'").get() as { state: string }).state;
  assert.equal(grillState, 'cancelled');
});

test('Wave 1 audit fixes: retryOfRequestId chains, brief idle grace, stopSince persistence, inCheckoutFix resume, Review drift regex, and GateLedger.fix L1->L2 seeding', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000, 30, 0);

  // 1) BB provider-retry chain (retryOfRequestId) succeeds instead of failing with "несколько отправок".
  const run1 = store.start(origin);
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run1.id, effect.taskId);
  store.transition({ runId: run1.id, eventId: 'd1', phase: run1.phase, revision: run1.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a1 = runtime.attempts(run1.id)[0];
  const m1 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a1.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='bb-retry-worker' WHERE id=?").run(a1.id);
  const retryThread = makeThreadResponse({ id: 'bb-retry-worker', providerId: 'codex', projectId: origin.projectId, parentThreadId: origin.threadId, environmentId: origin.environmentId, status: 'idle', runtime: { displayStatus: 'idle' } });
  h.harness.sdk.stub('threads.get', () => retryThread);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-1', input: [{ type: 'text', text: m1 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't-1' }, data: { clientRequestId: 'req-1', providerThreadId: 's-1' } },
    { seq: 3, type: 'turn/completed', scope: { kind: 'turn', turnId: 't-1' }, data: { status: 'failed' } },
    { seq: 4, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-2', retryOfRequestId: 'req-1', input: [{ type: 'text', text: m1 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 5, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't-2' }, data: { clientRequestId: 'req-2', providerThreadId: 's-1' } },
    { seq: 6, type: 'item/completed', scope: { kind: 'turn', turnId: 't-2' }, data: { item: { type: 'agentMessage', text: 'retried ok' } } },
    { seq: 7, type: 'turn/completed', scope: { kind: 'turn', turnId: 't-2' }, data: { status: 'completed' } },
  ]);
  await runtime.sweep();
  assert.equal(runtime.attempts(run1.id)[0].state, 'completed');

  // 2) Brief idle before turn/input/accepted does NOT fail on the first sweep.
  const run2 = store.start({ ...origin, threadId: 'parent-w1-2', messageId: 'msg-w1-2' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run2.id, effect.taskId);
  store.transition({ runId: run2.id, eventId: 'd2', phase: run2.phase, revision: run2.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a2 = runtime.attempts(run2.id)[0];
  const m2 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a2.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='brief-idle' WHERE id=?").run(a2.id);
  const idleThread = makeThreadResponse({ id: 'brief-idle', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-w1-2', environmentId: origin.environmentId, status: 'idle', runtime: { displayStatus: 'idle' } });
  h.harness.sdk.stub('threads.get', () => idleThread);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-idle', input: [{ type: 'text', text: m2 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
  ]);
  await runtime.sweep();
  assert.equal(runtime.attempts(run2.id)[0].state, 'sent', 'brief idle before turn/input/accepted must wait for grace window');
  assert.equal(store.recovery(store.get(run2.id)), null);

  // 3) Unsettled stalled worker does NOT reset stopSince; after grace window it pauses visibly without duplicate spawn.
  const run3 = store.start({ ...origin, threadId: 'parent-w1-3', messageId: 'msg-w1-3' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run3.id, effect.taskId);
  store.transition({ runId: run3.id, eventId: 'd3', phase: run3.phase, revision: run3.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a3 = runtime.attempts(run3.id)[0];
  const m3 = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(a3.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='stuck-active' WHERE id=?").run(a3.id);
  const stuckThread = makeThreadResponse({ id: 'stuck-active', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-w1-3', environmentId: origin.environmentId, status: 'active', runtime: { displayStatus: 'active' } });
  const oldTs = Date.now() - 20 * 60_000;
  h.harness.sdk.stub('threads.get', () => stuckThread);
  h.harness.sdk.stub('threads.stop', () => ({ ok: true })); // thread remains active
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, createdAt: oldTs, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-s', input: [{ type: 'text', text: m3 }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, createdAt: oldTs + 100, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't-s' }, data: { clientRequestId: 'req-s', providerThreadId: 's-s' } },
  ]);
  await runtime.sweep(); // records stopSince
  assert.equal(store.recovery(store.get(run3.id)), null);
  await new Promise(r => setTimeout(r, 45));
  await runtime.sweep(); // stopSince persisted (>30ms) -> pauses Run visibly without spawning duplicate
  assert.ok(store.recovery(store.get(run3.id)), 'unsettled stop must pause Run after stopSince timeout');
  assert.equal(runtime.attempts(run3.id).length, 1, 'must NOT spawn duplicate while worker is still active');

  // 4) Parallel inCheckoutFix crash preserves applied+inCheckoutFix receipt on Resume AND supports overrideSelection.
  const run4 = store.start({ ...origin, threadId: 'parent-w1-4', messageId: 'msg-w1-4' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,?,'{}')").run(run4.id, effect.taskId);
  store.transition({ runId: run4.id, eventId: 'd4', phase: run4.phase, revision: run4.revision, decision: 'dispatch', basis: 'coder' }, {}, effect);
  const a4 = runtime.attempts(run4.id)[0];
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'task_result',?,?)").run(run4.id, a4.id, JSON.stringify({ applied: true, startSnapshot: 'snap-1', inCheckoutFix: true }));
  store.db.prepare("UPDATE handoff_attempts SET state='failed', reason='crash' WHERE id=?").run(a4.id);
  store.pause(store.get(run4.id), new HandoffAttemptError(a4.id, 'crash'));
  const overrideModel = { providerId: 'claude-code', model: 'claude-opus-5-5', reasoningLevel: 'high' };
  store.resume(store.get(run4.id), 'Поправил модель', undefined, overrideModel);
  const resumedA4 = runtime.attempts(run4.id).at(-1)!;
  assert.deepEqual(JSON.parse(resumedA4.requested), overrideModel, 'overrideSelection must replace previous rejected model');
  const resumedReceiptRow = store.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='task_result' AND version=?").get(run4.id, resumedA4.id) as { value: string } | undefined;
  assert.ok(resumedReceiptRow, 'resumed inCheckoutFix attempt must retain task_result receipt');
  const resumedReceipt = JSON.parse(resumedReceiptRow.value) as { applied?: boolean; inCheckoutFix?: boolean };
  assert.equal(resumedReceipt.applied, true);
  assert.equal(resumedReceipt.inCheckoutFix, true);

  // 5) Review/HEAD drift error strings are classified as workspace drift.
  for (const driftMsg of [
    'Версия изменилась во время Review.',
    'Кандидат изменился после Review.',
    'Файл изменился после Review: src/app.ts',
    'HEAD изменился после Review.',
    'Ветка Run изменилась.',
    'Кандидат изменился во время проверки Task 1.',
  ]) {
    assert.equal(isWorkspaceDriftReason(driftMsg), true, `expected drift classification for: ${driftMsg}`);
  }
});

test('Wave 1 P0-1, P0-2, P1-1 & Variant 1: rebaseline keeps review_base/base and invalidates stale gates, cleanup preserves unapplied worktrees, main-checkout children auto-archive, and thread.deleted releases reservations', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  const archived: string[] = [];
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) => {
    const found = threads.get(threadId);
    if (!found) throw Object.assign(new Error('Not Found'), { status: 404 });
    return found;
  });
  h.harness.sdk.stub('threads.archive', ({ threadId }: { threadId: string }) => {
    archived.push(threadId);
    const cur = threads.get(threadId);
    if (cur) threads.set(threadId, { ...cur, archivedAt: Date.now() });
    return { ok: true };
  });
  h.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  h.harness.sdk.stub('threads.events.list', () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('environments.get', ({ environmentId }: { environmentId: string }) => ({ id: environmentId, projectId: origin.projectId, hostId: origin.hostId, path: '/tmp/fake-workspace' }));
  h.harness.sdk.stub('host.invoke', () => ({ ok: true }));

  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);

  // P0-2: rebaseline during review with unchanged HEAD keeps execution/base & sets execution/gate_after_rowid;
  // when HEAD changes after completed code, execution/review_base freezes the original pre-Run snapshot.
  const runRb = store.start({ ...origin, threadId: 'parent-rb', messageId: 'msg-rb' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(runRb.id);
  store.db.prepare("INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message,reason) VALUES ('att-rb-c',?,'coder','1',1,'completed','{}',?,'never','thr-rb-c','msg',null)").run(runRb.id, origin.environmentId);
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','base',?)").run(runRb.id, JSON.stringify('snap-base-0'));
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','proof_after_rowid','10')").run(runRb.id);
  store.transition({ runId: runRb.id, eventId: 'rb-rev', phase: runRb.phase, revision: runRb.revision, decision: 'review', basis: 'test' }, { phase: 'review', base: 'sha-head-1', candidate: 'snap-cand-1' });
  store.pause(store.get(runRb.id), new Error('Версия изменилась во время Review.'));
  store.resume(store.get(runRb.id), 'Принять текущее состояние', { head: 'sha-head-1', snapshot: 'snap-cand-2' });
  const baseUnchanged = JSON.parse((store.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='base'").get(runRb.id) as { value: string }).value) as string;
  const gateAfterRow = store.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='gate_after_rowid'").get(runRb.id) as { value: string } | undefined;
  assert.equal(baseUnchanged, 'snap-base-0', 'rebaseline with unchanged HEAD must NOT overwrite execution/base snapshot with candidate');
  assert.ok(gateAfterRow && Number(gateAfterRow.value) >= 1, 'rebaseline must record execution/gate_after_rowid');
  assert.equal(store.get(runRb.id).candidate, 'snap-cand-2');
  assert.equal(store.get(runRb.id).phase, 'verify', 'rebaseline from review must route back through verify');
  // Now test headChanged rebaseline: execution/review_base freezes snap-base-0 while execution/base advances to snap-cand-3.
  store.pause(store.get(runRb.id), new Error('HEAD изменился после Review.'));
  store.resume(store.get(runRb.id), 'Принять новый коммит', { head: 'sha-head-2', snapshot: 'snap-cand-3' });
  const baseAfterHead = JSON.parse((store.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='base'").get(runRb.id) as { value: string }).value) as string;
  const reviewBaseAfter = JSON.parse((store.db.prepare("SELECT value FROM handoff_versions WHERE runId=? AND kind='execution' AND version='review_base'").get(runRb.id) as { value: string }).value) as string;
  assert.equal(baseAfterHead, 'snap-cand-3', 'rebaseline with changed HEAD updates commit base');
  assert.equal(reviewBaseAfter, 'snap-base-0', 'execution/review_base must preserve original pre-Run snapshot for Review diff');

  // P0-1 + Variant 1: cleanup archives applied worktree + completed main-checkout child, NEVER unapplied worktree.
  const runStop = store.start({ ...origin, threadId: 'parent-stop', messageId: 'msg-stop' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}'),(?,'2','{}')").run(runStop.id, runStop.id);
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,message,reason) VALUES
    ('att-unapplied',?,'coder','1',1,'cancelled','{}','env-wt-1','never','thr-wt-unapplied','msg','stopped'),
    ('att-applied',?,'coder','2',1,'completed','{}','env-wt-2','never','thr-wt-applied','msg',null),
    ('att-main-verify',?,'verify',null,1,'completed','{}',?,'never','thr-main-verify','msg',null)`).run(runStop.id, runStop.id, runStop.id, origin.environmentId);
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'worker_copy','att-unapplied','true'),(?,'worker_copy','att-applied','true')").run(runStop.id, runStop.id);
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'task_result','att-applied',?)").run(runStop.id, JSON.stringify({ applied: true }));
  store.transition({ runId: runStop.id, eventId: 'stop-end', phase: runStop.phase, revision: runStop.revision, decision: 'stopped', basis: 'test' }, { phase: 'stopped', stopping: false });
  for (const [id, envId] of [['thr-wt-unapplied', 'env-wt-1'], ['thr-wt-applied', 'env-wt-2'], ['thr-main-verify', origin.environmentId]] as const) {
    threads.set(id, makeThreadResponse({ id, providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-stop', environmentId: envId, status: 'idle', runtime: { displayStatus: 'idle' } }));
  }
  const cleanupSvc = h.harness.behavior.runService('handoff-cleanup');
  await new Promise(r => setTimeout(r, 30));
  cleanupSvc.controller.abort();
  await cleanupSvc.done;
  assert.equal(archived.includes('thr-wt-unapplied'), false, 'P0-1: unapplied worker_copy worktree thread must NEVER be archived');
  assert.equal(archived.includes('thr-wt-applied'), true, 'applied worktree thread should be archived');
  assert.equal(archived.includes('thr-main-verify'), true, 'Variant 1: main-checkout child thread should be archived');

  // P1-1: thread.deleted abandons active Run and releases workspace reservations.
  const runDel = store.start({ ...origin, threadId: 'parent-del', messageId: 'msg-del' });
  store.transition(
    { runId: runDel.id, eventId: 'del-impl', phase: runDel.phase, revision: runDel.revision, decision: 'implementing', basis: 'test' },
    { phase: 'implementing' },
    undefined,
    { checkout: '/tmp/fake-workspace', artifact: '/tmp/fake-workspace/plan.md', exists: false },
  );
  const beforeRes = store.db.prepare('SELECT count(*) as c FROM handoff_reservations WHERE runId=?').get(runDel.id) as { c: number };
  assert.equal(beforeRes.c, 2, 'implementing Run holds checkout + artifact reservations');
  await h.harness.behavior.emitThreadEvent('thread.deleted', { thread: makeThreadResponse({ id: 'parent-del' }) });
  const deletedRun = store.get(runDel.id);
  assert.equal(deletedRun.phase, 'stopped', 'deleted owner thread must stop active Run');
  const remainingRes = store.db.prepare('SELECT count(*) as c FROM handoff_reservations WHERE runId=?').get(runDel.id) as { c: number };
  assert.equal(remainingRes.c, 0, 'deleted owner thread must release workspace reservations');
});

test('Handoff 4-point reliability: existing-plan adoption + slugify, 0-diff verification & acceptNoChanges, hung-command stall + relaxed command matching, and coder evidence reuse', async t => {
  // 1) Readable slugify & existing-plan ref extraction
  assert.equal(slugifyPlanTitle('Рефакторинг архитектуры модулей'), 'refaktoring-arkhitektury-moduley');
  assert.equal(slugifyPlanTitle('@Handoff /aif-implement refactor-structured-modules-architecture.md'), 'refactor-structured-modules-architecture');
  assert.equal(extractRequestedPlanRef('@Handoff /aif-implement refactor-structured-modules-architecture.md'), 'refactor-structured-modules-architecture.md');
  assert.equal(extractRequestedPlanRef('@Handoff/aif-implement feature-structured-modules-refactor'), 'feature-structured-modules-refactor');
  assert.equal(extractRequestedPlanRef('.ai-factory/plans/my-plan.md'), '.ai-factory/plans/my-plan.md');
  assert.equal(extractRequestedPlanRef('Добавь кнопку экспорта'), null);

  // 1b) resolveExistingPlan adopts both full single-file plan and ultra folder plan without creating duplicates
  const dir = await mkdtemp(join(tmpdir(), 'aif-adopt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.ai-factory/plans/feature-ultra'), { recursive: true });
  await writeFile(join(dir, '.ai-factory/plans/my-refactor.md'), [
    '# Рефакторинг',
    'Branch: main',
    'Created: 2026-12-08',
    '## Tasks',
    '- [ ] Task 1: Базовая настройка.',
    '  - Files: `src/a.ts`',
    '- [ ] Task 2: Провести полную сквозную проверку и сравнение с эталоном. (depends on 1)',
    '  - Files: `scripts/golden.py` (read-only)',
    '## Definition of Done',
    '- Verification: `uv run pytest`',
  ].join('\n'));
  await writeFile(join(dir, '.ai-factory/plans/feature-ultra/index.md'), [
    '<!-- aif:plan-mode:ultra -->',
    '# Ultra Plan',
    '## Phase Index',
    '1. [Phase 1](phase-01-core.md) — Tasks 1-1',
    '## Tasks',
    '- [ ] Task 1: Core ([details](phase-01-core.md#task-1-core)) — Files: `src/core.ts`',
    '## Definition of Done',
    '- Verification: `npm test`',
  ].join('\n'));
  await writeFile(join(dir, '.ai-factory/plans/feature-ultra/phase-01-core.md'), [
    '# Phase 1',
    '## Task 1: Core',
    '- Verification: `npm test`',
    '- Expected: passes',
  ].join('\n'));
  const baseOpts = { runId: '00000000-0000-4000-8000-000000000001', mode: 'full' as const, slug: 'my-refactor', git: false, createBranch: false, baseBranch: 'main', prefix: 'feature/', sourceBranch: null };
  const fullRes = await resolveExistingPlan({ root: dir, options: baseOpts, ref: 'my-refactor.md' });
  assert.equal(fullRes.found, true, `must adopt existing full plan: ${!fullRes.found ? fullRes.reason : ''}`);
  if (fullRes.found) {
    assert.equal(fullRes.mode, 'full');
    assert.equal(fullRes.destination.adopted, true);
    assert.equal(fullRes.manifest.tasks.length, 2);
    assert.deepEqual(fullRes.manifest.tasks[1].dependsOn, [1]);
  }
  const ultraRes = await resolveExistingPlan({ root: dir, options: baseOpts, ref: 'feature-ultra' });
  assert.equal(ultraRes.found, true, 'must adopt existing ultra folder plan even when setting mode is full');
  if (ultraRes.found) {
    assert.equal(ultraRes.mode, 'ultra');
    assert.equal(ultraRes.destination.entry, '.ai-factory/plans/feature-ultra/index.md');
    assert.equal(ultraRes.manifest.documents.length, 2);
  }

  // 3a) Relaxed command evidence matching (harmless flags / < /dev/null / CI=1 / passing && chain) while preserving safety
  assert.equal(matchesCheckCommand('uv run pytest -q', 'uv run pytest'), true);
  assert.equal(matchesCheckCommand('make ci VENV=.venv < /dev/null', 'make ci VENV=.venv'), true);
  assert.equal(matchesCheckCommand('CI=1 npm test 2>&1', 'npm test'), true);
  assert.equal(matchesCheckCommand('npm test 2>&1 | tail -20', 'npm test'), false, 'pipes masking exit code must stay rejected');
  assert.equal(matchesCheckCommand('npm test && echo extra', 'npm test'), false, 'single-command matcher stays strict');
  const chainedFacts = [{ seq: 5, command: 'uv run pytest -q && cargo test', exit: 0, cwd: dir }];
  assert.equal(matchCommandEvidence(chainedFacts, 'uv run pytest', dir)?.seq, 5);
  assert.equal(matchCommandEvidence(chainedFacts, 'cargo test', dir)?.seq, 5);
  assert.equal(matchCommandEvidence([{ seq: 6, command: 'uv run pytest && cargo test', exit: 1, cwd: dir }], 'uv run pytest', dir), undefined);

  // 3b) Hung command appears in stall watchdog message
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 1_000, 30, 0);
  const runStall = store.start({ ...origin, threadId: 'parent-stall-cmd', messageId: 'msg-stall-cmd' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'10','{}')").run(runStall.id);
  store.transition({ runId: runStall.id, eventId: 'st-d', phase: runStall.phase, revision: runStall.revision, decision: 'dispatch', basis: 'coder' }, {}, { ...effect, taskId: '10' });
  const attStall = runtime.attempts(runStall.id)[0];
  const msgStall = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(attStall.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='thr-stall-cmd' WHERE id=?").run(attStall.id);
  let stallStatus: 'active' | 'idle' = 'active';
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'thr-stall-cmd', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-stall-cmd', environmentId: origin.environmentId, status: stallStatus, runtime: { displayStatus: stallStatus } }));
  h.harness.sdk.stub('threads.stop', () => { stallStatus = 'idle'; return { ok: true }; });
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  const oldTs = Date.now() - 20 * 60_000;
  h.harness.sdk.stub('threads.events.list', ({ types }: { types?: string[] }) => {
    if (types?.includes('item/started')) {
      return [
        { seq: 10, createdAt: oldTs + 500, type: 'item/started', scope: { kind: 'turn', turnId: 't-hung' }, data: { item: { id: 'cmd-1', type: 'commandExecution', command: 'make ci VENV=.venv' } } },
      ];
    }
    return [
      { seq: 1, createdAt: oldTs, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-h', input: [{ type: 'text', text: msgStall }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
      { seq: 2, createdAt: oldTs + 100, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't-hung' }, data: { clientRequestId: 'req-h', providerThreadId: 's-h' } },
    ];
  });
  await runtime.sweep();
  const stallRec = store.recovery(store.get(runStall.id));
  assert.ok(stallRec && stallRec.reason.includes('make ci VENV=.venv'), `expected hung command in stall reason, got: ${stallRec?.reason}`);

  // 2 & 4) Coder proven BB command evidence skips redundant task_check, stale evidence before fileChange does NOT, and 0-diff verification / acceptNoChanges works
  const guidance = handoffRecoveryGuidance('Task 21 не содержит изменений.', 'implementing', '21', { isRecovery: true });
  assert.equal(guidance.options[0].id, 'accept-no-changes');
  assert.equal(guidance.options[0].mode, 'instant_resume');
  assert.equal(isAcceptNoChangesComment(ACCEPT_NO_CHANGES_COMMENT), true);

  const results = new HandoffResults(store, h.bb);
  const runEv = store.start({ ...origin, threadId: 'parent-ev', messageId: 'msg-ev' });
  const planManifest = fullRes.found ? fullRes.manifest : (() => { throw new Error('expected fullRes'); })();
  store.transition(
    { runId: runEv.id, eventId: 'ev-impl', phase: runEv.phase, revision: runEv.revision, decision: 'impl', basis: 'test' },
    { phase: 'implementing', planVersion: planManifest.version, taskId: '1' },
    undefined,
    { checkout: dir, artifact: join(dir, '.ai-factory/plans/my-refactor.md'), exists: true, adopted: true },
  );
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(runEv.id, planManifest.version, JSON.stringify(planManifest));
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','group',?)").run(runEv.id, JSON.stringify({ ids: [1, 2], sha: null, root: dir, snapshot: 'snap-0', sequential: true, reason: null }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}'),(?,'2','{}')").run(runEv.id, runEv.id);
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message) VALUES
    ('c-ev-1',?,'coder','1',1,'completed','{}',?,'never','thr-c-ev-1','turn-c1','msg')`).run(runEv.id, origin.environmentId);
  let curManifest = planManifest;
  const ctx = {
    root: dir,
    settings: { coder: effect.selection, git: false, fixLimit: 0, parallel: 1 } as any,
    brief: {},
    read: async () => curManifest,
    write: async (m: typeof planManifest, docs: typeof planManifest.documents) => {
      curManifest = { ...m, version: m.version + '-next', documents: docs, tasks: m.tasks.map(t => docs[0].text.includes(`[x] Task ${t.id}:`) ? { ...t, done: true } : t) };
      return curManifest;
    },
    capture: async () => 'snap-1',
    diff: async () => ({ files: ['src/a.ts'], diff: '+a' }),
    patch: async () => ({ id: 'p' }),
    apply: async () => ({}),
  };

  // Case 4a: coder ran fileChange (seq 1) THEN uv run pytest -q exit 0 (seq 2) -> skips task_check!
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-c1' }, data: { item: { type: 'fileChange', status: 'completed' } } },
    { seq: 2, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-c1' }, data: { item: { type: 'commandExecution', command: 'uv run pytest -q', exitCode: 0, status: 'completed', cwd: dir } } },
  ]);
  await results.advance(store.get(runEv.id), ctx);
  const checksAfterProven = store.db.prepare("SELECT count(*) as c FROM handoff_attempts WHERE runId=? AND role='task_check'").get(runEv.id) as { c: number };
  assert.equal(checksAfterProven.c, 0, 'proven post-mutation coder command evidence must skip redundant task_check');
  assert.equal(curManifest.tasks[0].done, true, 'Task 1 must complete directly using proven coder evidence');

  // Case 2a: Task 2 is a read-only verification task with 0 repo diff + proven coder command evidence -> completes without pausing!
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message) VALUES
    ('c-ev-2',?,'coder','2',1,'completed','{}',?,'never','thr-c-ev-2','turn-c2','msg')`).run(runEv.id, origin.environmentId);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-c2' }, data: { item: { type: 'commandExecution', command: 'uv run pytest', exitCode: 0, status: 'completed', cwd: dir } } },
  ]);
  await results.advance(store.get(runEv.id), { ...ctx, diff: async () => ({ files: [], diff: '' }) });
  assert.equal(curManifest.tasks[1].done, true, 'read-only verification Task 2 with 0 repo diff and passing evidence must complete without false pause');
});

test('PR #7 review P1s: waiting-for-host Stop preserves lock until reconnect, compound git status && mutator invalidates coder evidence, and Add smoke tests vs Run existing smoke tests', async t => {
  const h = setup();
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const store = new HandoffStore(h.bb.storage.database(), h.bb.log);
  const runtime = new HandoffRuntime(store, h.bb, 60_000, 30, 0);

  // P1 #1: Manual Stop while host is unreachable (status: active, displayStatus: waiting-for-host) must NOT falsely cancel or stop Run.
  const runHost = store.start({ ...origin, threadId: 'parent-wfh', messageId: 'msg-wfh' });
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(runHost.id);
  store.transition(
    { runId: runHost.id, eventId: 'wfh-d', phase: runHost.phase, revision: runHost.revision, decision: 'implementing', basis: 'coder' },
    { phase: 'implementing' },
    { ...effect, taskId: '1' },
    { checkout: '/tmp/wfh-ws', artifact: '/tmp/wfh-ws/plan.md', exists: false },
  );
  const aHost = runtime.attempts(runHost.id)[0];
  const mHost = (store.db.prepare('SELECT message FROM handoff_attempts WHERE id=?').get(aHost.id) as { message: string }).message;
  store.db.prepare("UPDATE handoff_attempts SET state='sent', threadId='thr-wfh' WHERE id=?").run(aHost.id);
  let hostState: { status: 'active' | 'idle'; displayStatus: 'waiting-for-host' | 'idle' } = { status: 'active', displayStatus: 'waiting-for-host' };
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'thr-wfh', providerId: 'codex', projectId: origin.projectId, parentThreadId: 'parent-wfh', environmentId: origin.environmentId, status: hostState.status, runtime: { displayStatus: hostState.displayStatus } }));
  h.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  h.harness.sdk.stub('threads.queuedMessages.list', () => []);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'thread' }, data: { requestId: 'req-wfh', input: [{ type: 'text', text: mHost }], execution: { model: effect.selection.model, reasoningLevel: effect.selection.reasoningLevel } } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 't-wfh' }, data: { clientRequestId: 'req-wfh', providerThreadId: 's-wfh' } },
  ]);
  await runtime.stop(runHost.id);
  await new Promise(r => setTimeout(r, 45));
  await runtime.sweep();
  assert.equal(runtime.attempts(runHost.id)[0].state, 'sent', 'unsettled waiting-for-host worker must stay sent');
  assert.match(runtime.attempts(runHost.id)[0].reason ?? '', /Потеряна связь с хостом/);
  assert.equal(store.get(runHost.id).phase, 'implementing', 'Run must NOT claim stopped while host is unreachable');
  assert.equal(store.get(runHost.id).stopping, true);
  assert.equal((store.db.prepare('SELECT count(*) as c FROM handoff_reservations WHERE runId=?').get(runHost.id) as { c: number }).c, 2, 'workspace reservations must remain protected');
  // Once host reconnects and settles thread to idle, Stop completes cleanly.
  hostState = { status: 'idle', displayStatus: 'idle' };
  await runtime.sweep();
  assert.equal(runtime.attempts(runHost.id)[0].state, 'cancelled');
  assert.equal(store.get(runHost.id).phase, 'stopped');
  assert.equal((store.db.prepare('SELECT count(*) as c FROM handoff_reservations WHERE runId=?').get(runHost.id) as { c: number }).c, 0);

  // P1 #2: Compound command `git status --short && npm run format:write` after pytest invalidates coder evidence -> MUST spawn task_check.
  const dir = await mkdtemp(join(tmpdir(), 'aif-pr7-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const results = new HandoffResults(store, h.bb);
  const makeManifest = (taskTitle: string, taskDetail: string) => ({
    entry: '.ai-factory/plans/p.md',
    format: 'adopted/1.0.0',
    version: 'v-pr7-' + taskTitle.slice(0, 8),
    documents: [{ path: '.ai-factory/plans/p.md', text: `## Tasks\n- [ ] Task 1: ${taskTitle}\n` }],
    tasks: [{ id: 1, title: taskTitle, done: false, files: ['src/export.ts'], dependsOn: [] as number[], phase: 1, kind: 'code' as 'code' | 'commit' | 'deploy', source: '.ai-factory/plans/p.md', detail: taskDetail }],
    verification: '- Verification: `uv run pytest`',
  });

  const mMut = makeManifest('Format export module', 'Format and test.\nVerification: `uv run pytest`');
  const runMut = store.start({ ...origin, threadId: 'parent-mut', messageId: 'msg-mut' });
  store.transition(
    { runId: runMut.id, eventId: 'mut-i', phase: runMut.phase, revision: runMut.revision, decision: 'impl', basis: 'test' },
    { phase: 'implementing', planVersion: mMut.version, taskId: '1' },
    undefined,
    { checkout: dir, artifact: join(dir, '.ai-factory/plans/p.md'), exists: false },
  );
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(runMut.id, mMut.version, JSON.stringify(mMut));
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','group',?)").run(runMut.id, JSON.stringify({ ids: [1], sha: null, root: dir, snapshot: 'snap-0', sequential: true, reason: null }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(runMut.id);
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message) VALUES
    ('c-mut-1',?,'coder','1',1,'completed','{}',?,'never','thr-mut-1','turn-mut-1','msg')`).run(runMut.id, origin.environmentId);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-mut-1' }, data: { item: { type: 'commandExecution', command: 'uv run pytest', exitCode: 0, status: 'completed', cwd: dir } } },
    { seq: 2, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-mut-1' }, data: { item: { type: 'commandExecution', command: 'git status --short && npm run format:write', exitCode: 0, status: 'completed', cwd: dir } } },
  ]);
  await results.advance(store.get(runMut.id), {
    root: dir, settings: { coder: effect.selection, git: false, fixLimit: 0, parallel: 1 } as any, brief: {},
    read: async () => mMut, write: async (m, docs) => ({ ...m, documents: docs }), capture: async () => 'snap-1',
    diff: async () => ({ files: ['src/export.ts'], diff: '+fmt' }), patch: async () => ({ id: 'p' }), apply: async () => ({}),
  });
  const spawnedChecks = store.db.prepare("SELECT count(*) as c FROM handoff_attempts WHERE runId=? AND role='task_check'").get(runMut.id) as { c: number };
  assert.equal(spawnedChecks.c, 1, 'compound git status && format:write after pytest MUST invalidate stale evidence and spawn task_check');

  // P1 #3: "Add smoke tests for the new export endpoint" MUST reject 0-diff, while "Run existing smoke tests for the export endpoint" accepts 0-diff with passing evidence.
  assert.equal(isReadOnlyVerificationTask({ title: 'Add smoke tests for the new export endpoint', detail: 'Add smoke tests and run `uv run pytest`' }), false);
  assert.equal(isReadOnlyVerificationTask({ title: 'Run existing smoke tests for the export endpoint', detail: 'Run existing smoke tests: `uv run pytest`' }), true);

  const mAddSmoke = makeManifest('Add smoke tests for the new export endpoint', 'Add smoke tests for export.\nVerification: `uv run pytest`');
  const runAddSmoke = store.start({ ...origin, threadId: 'parent-add-smoke', messageId: 'msg-add-smoke' });
  store.transition(
    { runId: runAddSmoke.id, eventId: 'as-i', phase: runAddSmoke.phase, revision: runAddSmoke.revision, decision: 'impl', basis: 'test' },
    { phase: 'implementing', planVersion: mAddSmoke.version, taskId: '1' },
    undefined,
    { checkout: dir + '/a', artifact: dir + '/a/p.md', exists: false },
  );
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(runAddSmoke.id, mAddSmoke.version, JSON.stringify(mAddSmoke));
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','group',?)").run(runAddSmoke.id, JSON.stringify({ ids: [1], sha: null, root: dir, snapshot: 'snap-0', sequential: true, reason: null }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(runAddSmoke.id);
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message) VALUES
    ('c-as-1',?,'coder','1',1,'completed','{}',?,'never','thr-as-1','turn-as-1','msg')`).run(runAddSmoke.id, origin.environmentId);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-as-1' }, data: { item: { type: 'commandExecution', command: 'uv run pytest', exitCode: 0, status: 'completed', cwd: dir } } },
  ]);
  await assert.rejects(
    results.advance(store.get(runAddSmoke.id), {
      root: dir, settings: { coder: effect.selection, git: false, fixLimit: 0, parallel: 1 } as any, brief: {},
      read: async () => mAddSmoke, write: async (m, docs) => ({ ...m, documents: docs }), capture: async () => 'snap-0',
      diff: async () => ({ files: [], diff: '' }), patch: async () => ({ id: 'p' }), apply: async () => ({}),
    }),
    /не содержит изменений/,
    'Add smoke tests with 0 diff MUST fail even when existing pytest passes',
  );

  let mRunSmoke = makeManifest('Run existing smoke tests for the export endpoint', 'Run existing smoke tests.\nVerification: `uv run pytest`');
  const runExecSmoke = store.start({ ...origin, threadId: 'parent-run-smoke', messageId: 'msg-run-smoke' });
  store.transition(
    { runId: runExecSmoke.id, eventId: 'rs-i', phase: runExecSmoke.phase, revision: runExecSmoke.revision, decision: 'impl', basis: 'test' },
    { phase: 'implementing', planVersion: mRunSmoke.version, taskId: '1' },
    undefined,
    { checkout: dir + '/b', artifact: dir + '/b/p.md', exists: false },
  );
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'plan',?,?)").run(runExecSmoke.id, mRunSmoke.version, JSON.stringify(mRunSmoke));
  store.db.prepare("INSERT INTO handoff_versions VALUES (?,'execution','group',?)").run(runExecSmoke.id, JSON.stringify({ ids: [1], sha: null, root: dir, snapshot: 'snap-0', sequential: true, reason: null }));
  store.db.prepare("INSERT INTO handoff_tasks VALUES (?,'1','{}')").run(runExecSmoke.id);
  store.db.prepare(`INSERT INTO handoff_attempts (id,runId,role,taskId,round,state,requested,environmentId,resume,threadId,turnId,message) VALUES
    ('c-rs-1',?,'coder','1',1,'completed','{}',?,'never','thr-rs-1','turn-rs-1','msg')`).run(runExecSmoke.id, origin.environmentId);
  h.harness.sdk.stub('threads.events.list', () => [
    { seq: 1, type: 'item/completed', scope: { kind: 'turn', turnId: 'turn-rs-1' }, data: { item: { type: 'commandExecution', command: 'uv run pytest', exitCode: 0, status: 'completed', cwd: dir } } },
  ]);
  await results.advance(store.get(runExecSmoke.id), {
    root: dir, settings: { coder: effect.selection, git: false, fixLimit: 0, parallel: 1 } as any, brief: {},
    read: async () => mRunSmoke,
    write: async (m, docs) => { mRunSmoke = { ...m, version: m.version + '-done', documents: docs, tasks: m.tasks.map(t => ({ ...t, done: true })) }; return mRunSmoke; },
    capture: async () => 'snap-0',
    diff: async () => ({ files: [], diff: '' }), patch: async () => ({ id: 'p' }), apply: async () => ({}),
  });
  assert.equal(mRunSmoke.tasks[0].done, true, 'Run existing smoke tests with 0 diff and passing pytest should complete cleanly');
});
