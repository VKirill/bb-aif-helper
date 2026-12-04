import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin, { legacyMigrations } from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { handoffWorkspace } from '../host.ts';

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
  db.prepare("INSERT INTO strict_runs(id,project_id,base_root,base_sha) VALUES ('old','project','/old','sha')").run();
  db.prepare("INSERT INTO project_modes VALUES ('project',1,1)").run();
  await plugin(h.bb);
  assert.deepEqual(db.prepare('SELECT base_root FROM strict_runs').get(), { base_root: '/old' });
  assert.deepEqual(db.prepare('SELECT enabled FROM project_modes').get(), { enabled: 1 });
  assert.deepEqual(db.prepare('SELECT * FROM handoff_runs').all(), []);
  assert.equal(await h.harness.behavior.callRpc('handoffStatus', { threadId: 'owner' }), null);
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
  await symlink(checkout, join(root, 'alias'));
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
