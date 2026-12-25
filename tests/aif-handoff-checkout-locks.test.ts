import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import pathMod from 'node:path';
import Database from 'better-sqlite3';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import {
  clearOrphanedCommitStatusForTask,
  hasActiveHandoffRunOnCheckout,
  listActiveHandoffPlansOnCheckout,
  listActiveHandoffRunsOnCheckout,
  listAllActiveHandoffRuns,
  peekTaskRevision,
  peekTaskRevisionToken,
  readTaskRevision,
  ensureHandoffServerTables,
} from '../src/handoff/handoff-server-bridge.ts';
import {
  checkoutBlockerStatusLabel,
  formatCheckoutBlockerSummary,
  formatCheckoutBusyError,
} from '../src/handoff/handoff-recovery-view.ts';
import type { HandoffCheckoutBlocker } from '../src/model.ts';
import { createProject, createTask, findTaskById, updateTaskStatus } from '../lib/handoff-core/data/index.ts';
import { setActiveStageAbortController } from '../lib/handoff-core/agent/stageAbort.ts';
import { bindProject, initHandoffCoreDb } from '../lib/handoff-core/seam/bindings.ts';
import { startHandoffCore } from '../lib/handoff-core/seam/engine.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { setHandoffHostClient } from '../lib/handoff-core/seam/host-client.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { setHandoffLogSink } from '../lib/handoff-core/seam/log-sink.ts';
import { setBbRuntimeAdapterDeps } from '../lib/handoff-core/seam/runtime-bootstrap.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import { threadRuntime } from './fixtures.ts';

const UPSTREAM_SHA = 'ef2170dc22ed2b14121a92080b81b8b4a';
const HOST_ID = 'host_1';

function setupCoreEnv(t: test.TestContext) {
  const sqlite = new Database(':memory:');
  const tmpRoot = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'aifh-locks-'));
  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: 'Locks Project', rootPath: tmpRoot });
  assert.ok(project);
  bindProject({
    projectId: project.id,
    hostId: HOST_ID,
    rootPath: tmpRoot,
    pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
    bbProjectId: 'bb_proj_1',
    bbEnvironmentId: 'env_1',
  });
  setHandoffHostClient({
    call: async (method, input) => {
      const handler = (hwaHandlers as unknown as Record<string, (arg: unknown, ctx?: unknown) => unknown>)[method];
      return handler(input, {}) as never;
    },
  });
  t.after(() => {
    setBbRuntimeAdapterDeps(null);
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    resetHandoffEnv();
    unbindDb();
    try { sqlite.close(); } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
  return { sqlite, tmpRoot, projectId: project.id };
}

async function createTaskAsync(projectId: string, title: string, status: string, commit: 'pending' | 'running' | null): Promise<string> {
  const created = (await createTask({ projectId, title, description: 'lock test' })) as { id: string };
  if (commit) {
    updateTaskStatus(created.id, status as never, { autoQueueCommitStatus: commit } as never);
  } else {
    updateTaskStatus(created.id, status as never);
  }
  return created.id;
}

function setIntakeStopped(sqlite: Database.Database, taskId: string, parentThreadId: string): void {
  ensureHandoffServerTables(sqlite);
  sqlite.exec('CREATE TABLE IF NOT EXISTS aifh_thread_intake (id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL, activation TEXT NOT NULL, task_id TEXT, route TEXT NOT NULL, state TEXT NOT NULL, cursor_seq INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const hit = sqlite.prepare('SELECT id FROM aifh_thread_intake WHERE task_id = ? LIMIT 1').get(taskId) as { id: string } | undefined;
  const now = new Date().toISOString();
  if (hit) {
    sqlite.prepare('UPDATE aifh_thread_intake SET state = ' + chr(39) + 'stopped' + chr(39) + ', parent_thread_id = ?, updated_at = ? WHERE id = ?').run(parentThreadId, now, hit.id);
  } else {
    sqlite.prepare('INSERT INTO aifh_thread_intake (id, parent_thread_id, activation, task_id, route, state, cursor_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ' + chr(39) + 'plan' + chr(39) + ', ' + chr(39) + 'stopped' + chr(39) + ', 0, ?, ?)').run('intake_' + taskId.slice(0, 12), parentThreadId, 'act_1', taskId, now, now);
  }
}

function chr(n: number): string { return String.fromCharCode(n); }

function makeBlocker(patch: Partial<HandoffCheckoutBlocker> = {}): HandoffCheckoutBlocker {
  return {
    taskId: 'task_1',
    parentThreadId: 'thr_parent',
    title: 'Demo task',
    status: 'implementing',
    paused: false,
    commitStatus: null,
    reasons: ['pipeline'],
    parentState: 'live',
    updatedAt: '2026-12-14T00:00:00.000Z',
    worktreePath: null,
    bridgeState: 'active',
    intakeState: 'active',
    revision: '3',
    canRelease: true,
    ...patch,
  };
}

test('stopped zombie with stale pending commit does not block checkout', async (t) => {
  const env = setupCoreEnv(t);
  const taskId = await createTaskAsync(env.projectId, 'Zombie review', 'review', 'pending');
  env.sqlite.prepare('UPDATE tasks SET paused = 1 WHERE id = ?').run(taskId);
  setIntakeStopped(env.sqlite, taskId, 'thr_parent_zombie');
  assert.equal(hasActiveHandoffRunOnCheckout(env.sqlite, HOST_ID, env.tmpRoot), false);
  assert.deepEqual(listActiveHandoffRunsOnCheckout(env.sqlite, HOST_ID, env.tmpRoot), []);
  assert.deepEqual(listActiveHandoffPlansOnCheckout(env.sqlite, HOST_ID, env.tmpRoot), []);
  assert.equal(listAllActiveHandoffRuns(env.sqlite).filter((r) => r.taskId === taskId).length, 0);
});

test('engine reconcile clears stale pending on review and implementing, keeps live abort task', async (t) => {
  const env = setupCoreEnv(t);
  const reviewTask = await createTaskAsync(env.projectId, 'Review zombie', 'review', 'pending');
  const implTask = await createTaskAsync(env.projectId, 'Implementing zombie', 'implementing', 'pending');
  const liveTask = await createTaskAsync(env.projectId, 'Live running', 'implementing', 'running');
  setActiveStageAbortController(liveTask, new AbortController());
  t.after(() => setActiveStageAbortController(liveTask, null));
  const sdk = {
    providers: { list: async () => [], models: async () => ({ models: [] }) },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => { throw new Error('no spawn'); },
      send: async () => { throw new Error('no send'); },
      archive: async () => ({ archivedThreadIds: [], ok: true }),
      get: async (arg: { threadId: string }) => makeThreadResponse({ id: arg.threadId, projectId: 'bb_proj_1', environmentId: 'env_1', status: 'idle', runtime: threadRuntime('idle') }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => ({ ok: true as const, progress: 'complete' as const, status: 'idle' as const }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };
  const handle = startHandoffCore({ sqlite: env.sqlite, sdk: sdk as never, autoStart: false, now: () => Date.now() });
  t.after(async () => { await handle.stop(); });
  await handle.reconcileNow();
  assert.equal(findTaskById(reviewTask)?.autoQueueCommitStatus, null);
  assert.equal(findTaskById(implTask)?.autoQueueCommitStatus, null);
  assert.equal(findTaskById(liveTask)?.autoQueueCommitStatus, 'running');
});

test('verified task with pending or running commit still holds checkout lock', async (t) => {
  const env = setupCoreEnv(t);
  const pendTask = await createTaskAsync(env.projectId, 'Verified pending', 'verified', 'pending');
  env.sqlite.prepare('UPDATE tasks SET paused = 1 WHERE id = ?').run(pendTask);
  assert.equal(hasActiveHandoffRunOnCheckout(env.sqlite, HOST_ID, env.tmpRoot), true);
  const runsPend = listActiveHandoffRunsOnCheckout(env.sqlite, HOST_ID, env.tmpRoot);
  const hitPend = runsPend.find((r) => r.taskId === pendTask);
  assert.ok(hitPend);
  assert.ok(hitPend.reasons.includes('commit'));
  env.sqlite.prepare('DELETE FROM tasks WHERE id = ?').run(pendTask);
  const runTask = await createTaskAsync(env.projectId, 'Verified running', 'verified', 'running');
  env.sqlite.prepare('UPDATE tasks SET paused = 1 WHERE id = ?').run(runTask);
  assert.equal(hasActiveHandoffRunOnCheckout(env.sqlite, HOST_ID, env.tmpRoot), true);
  const runsRun = listActiveHandoffRunsOnCheckout(env.sqlite, HOST_ID, env.tmpRoot);
  const hitRun = runsRun.find((r) => r.taskId === runTask);
  assert.ok(hitRun);
  assert.ok(hitRun.reasons.includes('commit'));
});

test('live in-flight commit call keeps zombie blocking and refuses blind clear', async (t) => {
  const env = setupCoreEnv(t);
  const taskId = await createTaskAsync(env.projectId, 'Stopped with live call', 'review', 'pending');
  setIntakeStopped(env.sqlite, taskId, 'thr_parent_live');
  const now = new Date().toISOString();
  env.sqlite.exec('CREATE TABLE IF NOT EXISTS aifh_runtime_calls (call_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, stage_attempt_id TEXT NOT NULL, workflow_kind TEXT NOT NULL, logical_slot TEXT NOT NULL, iteration INTEGER NOT NULL, bb_thread_id TEXT, environment_id TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL, marker TEXT NOT NULL, cursor_seq INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, stop_requested INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
  env.sqlite.prepare('INSERT INTO aifh_runtime_calls (call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration, bb_thread_id, environment_id, provider_id, model, marker, cursor_seq, state, stop_requested, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('call_1', taskId, 'att_1', 'commit', 'slot', 1, 'thr_child_1', 'env_1', 'codex', 'gpt', 'm', 0, 'running', 0, now, now);
  const runs = listActiveHandoffRunsOnCheckout(env.sqlite, HOST_ID, env.tmpRoot);
  assert.ok(runs.some((r) => r.taskId === taskId));
  const cleared = clearOrphanedCommitStatusForTask(env.sqlite, taskId, { hasLiveAbortController: false });
  assert.equal(cleared.cleared, false);
  assert.equal(cleared.outcome, 'live_commit_busy');
});

test('readTaskRevision changes on commit status transitions', async (t) => {
  const env = setupCoreEnv(t);
  const taskId = await createTaskAsync(env.projectId, 'Revision task', 'implementing', null);
  const rev0 = readTaskRevision(env.sqlite, taskId);
  env.sqlite.prepare('UPDATE tasks SET auto_queue_commit_status = ' + chr(39) + 'pending' + chr(39) + ', updated_at = ? WHERE id = ?').run(new Date(Date.now() + 1000).toISOString(), taskId);
  const rev1 = readTaskRevision(env.sqlite, taskId);
  assert.ok(rev1 !== rev0);
  env.sqlite.prepare('UPDATE tasks SET auto_queue_commit_status = NULL, updated_at = ? WHERE id = ?').run(new Date(Date.now() + 2000).toISOString(), taskId);
  const rev2 = readTaskRevision(env.sqlite, taskId);
  assert.ok(rev2 !== rev1);
});

test('clearOrphanedCommitStatusForTask pending cleared, running failed, live abort refused', async (t) => {
  const env = setupCoreEnv(t);
  const pendingTask = await createTaskAsync(env.projectId, 'Pending orphan', 'review', 'pending');
  const pendingRes = clearOrphanedCommitStatusForTask(env.sqlite, pendingTask, { hasLiveAbortController: false });
  assert.deepEqual(pendingRes, { cleared: true, outcome: 'cleared_pending' });
  assert.equal(findTaskById(pendingTask)?.autoQueueCommitStatus, null);
  const runningTask = await createTaskAsync(env.projectId, 'Running orphan', 'review', 'running');
  const runningRes = clearOrphanedCommitStatusForTask(env.sqlite, runningTask, { hasLiveAbortController: false });
  assert.deepEqual(runningRes, { cleared: true, outcome: 'failed_running' });
  assert.equal(findTaskById(runningTask)?.autoQueueCommitStatus, 'failed');
  const abortTask = await createTaskAsync(env.projectId, 'Abort live', 'review', 'pending');
  setActiveStageAbortController(abortTask, new AbortController());
  t.after(() => setActiveStageAbortController(abortTask, null));
  const abortRes = clearOrphanedCommitStatusForTask(env.sqlite, abortTask, { hasLiveAbortController: true });
  assert.equal(abortRes.cleared, false);
  assert.equal(abortRes.outcome, 'live_commit_busy');
});

test('blocker status labels cover done paused archived deleted stopping stale commit', () => {
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ status: 'done', reasons: ['pipeline'], parentState: 'live' })), 'Ждёт подтверждения (done)');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ status: 'implementing', paused: true, reasons: ['pipeline'] })), 'На паузе');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ parentState: 'archived' })), 'Чат в архиве');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ parentState: 'deleted' })), 'Чат удалён');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ bridgeState: 'stopping', reasons: ['pipeline'] })), 'Останавливается…');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ reasons: ['commit'], commitStatus: 'running', status: 'done' })), 'Создаётся коммит…');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ reasons: ['pipeline', 'commit'], commitStatus: 'running', status: 'done' })), 'Создаётся коммит…');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ reasons: ['pipeline', 'commit'], commitStatus: 'pending', status: 'done' })), 'Ожидает коммит');
  assert.equal(checkoutBlockerStatusLabel(makeBlocker({ reasons: ['commit'], commitStatus: 'pending', status: 'review', bridgeState: 'stopped', intakeState: 'stopped' })), 'Зависший флаг коммита');
});

test('blocker summary and busy error name task thread and count', () => {
  const summary = formatCheckoutBlockerSummary(makeBlocker({ title: 'Demo task', status: 'done', reasons: ['pipeline'], parentThreadId: 'thr_1', parentState: 'live' }));
  assert.match(summary, /Demo task/);
  assert.match(summary, /thr_1/);
  const deleted = formatCheckoutBlockerSummary(makeBlocker({ parentState: 'deleted', parentThreadId: 'thr_9' }));
  assert.match(deleted, /thr_9/);
  const err = formatCheckoutBusyError([makeBlocker({ title: 'Demo', parentThreadId: 'thr_1' }), makeBlocker({ taskId: 'task_2', title: 'Second' })], 'launch');
  assert.match(err, /активный цикл Handoff/);
  assert.match(err, /ещё 1/);
});

async function createTempWorkspace(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'aifh-locks-'));
  fs.mkdirSync(pathMod.join(root, '.ai-factory', 'plans'), { recursive: true });
  const skills = ['aif-plan', 'aif-implement', 'aif-verify', 'aif-review', 'aif-security-checklist', 'aif-explore'];
  for (const skill of skills) {
    const dir = pathMod.join(root, '.ai-factory', 'skill-context', skill);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pathMod.join(dir, 'SKILL.md'), '# ' + skill + '\n\nStub.\n');
  }
  fs.writeFileSync(pathMod.join(root, '.ai-factory.json'), JSON.stringify({ version: '2.23.0', agents: [{ id: 'codex', skillsDir: '.codex/skills', installedSkills: [] }] }));
  fs.writeFileSync(pathMod.join(root, '.ai-factory', 'config.yaml'), 'workflow:\n  verify_mode: strict\ngit:\n  enabled: true\n  base_branch: main\n');
  fs.writeFileSync(pathMod.join(root, '.ai-factory', 'plans', 'demo.md'), '# Demo\n\n- [ ] Task 1\n');
  return { root, cleanup: async () => { fs.rmSync(root, { recursive: true, force: true }); } };
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`waitUntil timed out after ${timeoutMs}ms`);
}

type GetOverride = (id: string) => unknown;
async function createLockHarness(root: string, extra?: { getOverride?: GetOverride; threads?: string[] }) {
  resetHandoffEnv();
  const threadId = 'thr_parent';
  const projectId = 'proj_1';
  const environmentId = 'env_1';
  const hostId = 'host_1';
  const parentModel = { providerId: 'codex', model: 'parent-default', reasoningLevel: 'medium', serviceTier: 'default', permissionMode: 'full' as const, source: 'client/thread/start' as const };
  let parentEvents: unknown[] = [];
  let childSeq = 0;
  const childThreads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const childEvents = new Map<string, unknown[]>();
  const threadsGetCalls: string[] = [];
  let getOverride: GetOverride | undefined = extra && extra.getOverride;
  const extraThreads = new Set((extra && extra.threads) || []);
  const providersList = [{ id: 'codex', pluginId: 'codex', displayName: 'Codex', available: true, capabilities: { modelCatalogScope: 'workspace', permissionModes: ['accept-edits', 'auto', 'full'], supportsFork: false, supportsNativeUserQuestion: false, supportsServiceTier: true, supportsSessionRewind: false, supportsThreadArchive: true, supportsThreadRename: true }, completedTurnDisplay: 'collapse', composerActions: [{ kind: 'skills', trigger: '$' }], logoUrl: null, maintenance: { health: false, installation: false, usage: false } }];
  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async (arg: { method: string; input: unknown }) => {
      const method = arg.method;
      const input = arg.input as Record<string, unknown>;
      if (method in hwaHandlers) {
        if (method === 'hwaGitStatus') return { ok: true, value: { isRepo: true, branch: 'main', headSha: 'abc1234', dirtyFiles: [] } };
        if (method === 'hwaAssertWorkingTreeClean') return { ok: true, value: null };
        if (method === 'hwaAssertCurrentBranch') return { ok: true, value: null };
        if (method === 'hwaEnsureFeatureBranch') return { ok: true, value: { action: 'created', branchName: 'feature/demo', reason: null } };
        if (method === 'hwaRestorePersistedBranch') return { ok: true, value: null };
        if (method === 'hwaProjectSupportsTaskWorktrees') return { ok: true, value: false };
        if (method === 'hwaProjectUsesSharedBranchIsolation') return { ok: true, value: true };
        return await (hwaHandlers as unknown as Record<string, (i: unknown, ctx: unknown) => Promise<unknown>>)[method](input, {});
      }
      if (method === 'delegation') return { choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify: { mode: 'self' }, review: { mode: 'self' }, configured: true, foreign: null, error: null };
      if (method === 'setDelegation') return { choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify: { mode: 'self' }, review: { mode: 'self' }, configured: true, foreign: null, error: null };
      if (method === 'resolveSkillFile') return { path: null };
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'collect') return { ok: true };
      if (method === 'inspectMergeTargets') return { ok: true, rootTop: root, baseWorktreePath: null, error: null };
      if (method === 'mergeToBase') return { ok: true, merged: true, pushed: true, sourceBranch: 'feature/demo', baseBranch: 'main', mergeCommitSha: 'abcdef1', pushError: null, error: null };
      if (method === 'writeAifConfig') return { exists: true, configured: true, trackedInGit: false, gitIgnored: false, untouchedDefault: false, config: {}, error: null };
      throw new Error('Unexpected host call: ' + method);
    },
  });
  h.harness.sdk.stub('projects.get', async () => ({ id: projectId, kind: 'standard', name: 'Test', gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: [{ id: 'src_1', projectId, hostId, path: root, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }));
  h.harness.sdk.stub('environments.get', async () => ({ id: environmentId, projectId, hostId, path: root, status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('providers.list', async () => providersList);
  h.harness.sdk.stub('providers.models', async () => ({ modelLoadError: null, permissionCeiling: 'full', providers: [], selectedOnlyModels: [], models: [{ id: 'parent-default', model: 'parent-default', displayName: 'parent', description: 'p', isDefault: true, defaultReasoningEffort: 'medium', reasoningDiscovery: 'known', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'm' }] }] }));
  h.harness.sdk.stub('projects.commands', async () => ({ commands: [] }));
  h.harness.sdk.stub('projects.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('threads.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('threads.get', async (arg: { threadId: string }) => {
    threadsGetCalls.push(arg.threadId);
    if (getOverride) {
      const v = getOverride(arg.threadId);
      if (v !== undefined) {
        if ((v as { __throw?: unknown }).__throw !== undefined) throw (v as { __throw: unknown }).__throw;
        return v;
      }
    }
    if (arg.threadId === threadId || extraThreads.has(arg.threadId)) return makeThreadResponse({ id: arg.threadId, projectId, environmentId, providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    const existing = childThreads.get(arg.threadId);
    if (existing) return existing;
    throw Object.assign(new Error('Thread not found'), { status: 404 });
  });
  h.harness.sdk.stub('threads.list', async () => []);
  h.harness.sdk.stub('threads.interactions.list', async () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => []);
  h.harness.sdk.stub('threads.events.list', async (arg: { threadId: string }) => {
    if (arg.threadId === threadId) return parentEvents as never;
    return (childEvents.get(arg.threadId) || []) as never;
  });
  h.harness.sdk.stub('threads.output', async () => ({ output: 'Done' }));
  h.harness.sdk.stub('threads.spawn', async (arg: Record<string, unknown>) => {
    childSeq += 1;
    const childId = 'thr_child_' + childSeq;
    const child = makeThreadResponse({ id: childId, projectId, environmentId, parentThreadId: (arg.parentThreadId as string) || threadId, providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    childThreads.set(childId, child);
    return child;
  });
  h.harness.sdk.stub('threads.stop', async () => ({ ok: true }));
  h.harness.sdk.stub('threads.archive', async () => ({ ok: true }));
  await plugin(h.bb);
  const rpc = async <T>(method: string, input: unknown): Promise<T> => {
    const res = await h.harness.behavior.callRpc(method, input);
    return res as T;
  };
  return {
    h, rpc, threadId, projectId, environmentId, hostId, threadsGetCalls,
    setGetOverride(fn: GetOverride | undefined) { getOverride = fn; },
    setParentEvents(ev: unknown[]) { parentEvents = ev; },
    runCli: (args: string[]) => h.harness.behavior.runCli(args),
    emit: (event: string, payload: unknown) => (h.harness.behavior.emitThreadEvent as unknown as (e: string, pl: unknown) => Promise<unknown>)(event, payload),
    cleanup: async () => { await h.harness.lifecycle.dispose(); unbindDb(); resetHandoffEnv(); },
  };
}

async function startHandoffTask(h: Awaited<ReturnType<typeof createLockHarness>>): Promise<string> {
  await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
  h.setParentEvents([
    { seq: 1, type: 'client/turn/requested', scope: { kind: 'turn', turnId: 'turn_1' }, data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Build feature', mentions: [] }] } },
    { seq: 2, type: 'turn/input/accepted', scope: { kind: 'turn', turnId: 'turn_1' }, data: { clientRequestId: 'req_1' } },
  ]);
  let taskId = '';
  await waitUntil(async () => {
    const view = await h.rpc<{ id?: string; status?: string }>('handoffStatus', { threadId: h.threadId });
    if (view && view.id) {
      taskId = view.id as string;
      const st = view.status as string;
      return st === 'blocked_external' || st === 'done' || st === 'backlog' || st === 'plan_ready' || st === 'review' || st === 'implementing';
    }
    return false;
  });
  assert.ok(taskId, 'handoff task must be created');
  return taskId;
}

test('handoffCheckoutBlockers is read-only and returns structured blockers', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'review' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    const before = JSON.stringify(listActiveHandoffRunsOnCheckout(db, 'host_1', ws.root).map((r) => r.taskId).sort());
    const res = await h.rpc<{ hostId: string | null; rootPath: string | null; blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(res.hostId, 'host_1');
    assert.equal(res.rootPath, ws.root);
    assert.ok(Array.isArray(res.blockers));
    assert.ok(res.blockers.some((b) => b.taskId === taskId));
    const hit = res.blockers.find((b) => b.taskId === taskId) as HandoffCheckoutBlocker;
    assert.ok(hit.parentThreadId);
    assert.ok(hit.title !== undefined);
    assert.ok(Array.isArray(hit.reasons) && hit.reasons.length > 0);
    assert.ok(typeof hit.revision === 'string' || hit.revision === null);
    assert.equal(typeof hit.canRelease, 'boolean');
    const after = JSON.stringify(listActiveHandoffRunsOnCheckout(db, 'host_1', ws.root).map((r) => r.taskId).sort());
    assert.equal(after, before, 'blocker inspection must not mutate DB');
    assert.equal(h.threadsGetCalls.filter((id) => id === hit.parentThreadId).length >= 1, true, 'probe must query parent thread liveness');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('ghost parent probe maps live archived deleted unknown without auto-clearing', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'review' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    const live = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(live.blockers.find((b) => b.taskId === taskId)?.parentState, 'live');
    h.setGetOverride((id) => id === 'thr_parent' ? ({ id: 'thr_parent', archivedAt: Date.now(), deletedAt: null }) : undefined);
    const archived = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(archived.blockers.find((b) => b.taskId === taskId)?.parentState, 'archived');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'archived probe without auto-stop must keep lock');
    h.setGetOverride((id) => id === 'thr_parent' ? ({ id: 'thr_parent', archivedAt: null, deletedAt: Date.now() }) : undefined);
    const deleted = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(deleted.blockers.find((b) => b.taskId === taskId)?.parentState, 'deleted');
    h.setGetOverride((id) => { if (id === 'thr_parent') throw Object.assign(new Error('Thread not found'), { status: 404 }); return undefined; });
    const gone = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(gone.blockers.find((b) => b.taskId === taskId)?.parentState, 'deleted');
    h.setGetOverride((id) => { if (id === 'thr_parent') throw Object.assign(new Error('Forbidden'), { status: 403 }); return undefined; });
    const unknown = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(unknown.blockers.find((b) => b.taskId === taskId)?.parentState, 'unknown');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'transient 403 must preserve lock');
    h.setGetOverride((id) => { if (id === 'thr_parent') throw Object.assign(new Error('Server error'), { status: 500 }); return undefined; });
    const unknown500 = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    assert.equal(unknown500.blockers.find((b) => b.taskId === taskId)?.parentState, 'unknown');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('parent archive auto-stops handoff and unarchive never restarts', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root);
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'review' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true);
    await h.emit('thread.archived', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, status: 'idle', runtime: threadRuntime('idle') }) });
    await waitUntil(() => hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root) === false, 6000);
    const modeAfter = await h.rpc<{ mode: string }>('handoffMode', { threadId: h.threadId });
    assert.ok(modeAfter.mode === 'stopped' || modeAfter.mode === 'stopping' || modeAfter.mode === 'off', 'archived parent must stop, got ' + modeAfter.mode);
    const statusAfter = findTaskById(taskId)?.status as string;
    await h.emit('thread.unarchived', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, status: 'idle', runtime: threadRuntime('idle') }) });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(findTaskById(taskId)?.status as string, statusAfter, 'unarchive must not restart stopped run');
    const modeAfterUn = await h.rpc<{ mode: string }>('handoffMode', { threadId: h.threadId });
    assert.ok(modeAfterUn.mode !== 'active', 'unarchive must not reactivate handoff');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('parent delete auto-stops handoff and frees checkout', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root);
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'implementing' + chr(39) + ' WHERE id = ?').run(taskId);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true);
    await h.emit('thread.deleted', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, status: 'idle', runtime: threadRuntime('idle') }) });
    await waitUntil(() => hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root) === false, 6000);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('release RPC validates revision and owner and never touches unrelated thread', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    const blockers = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    const hit = blockers.blockers.find((b) => b.taskId === taskId) as HandoffCheckoutBlocker;
    assert.ok(hit);
    await assert.rejects(() => h.rpc('handoffReleaseCheckoutLock', { threadId: h.threadId, taskId, expectedRevision: 'stale-rev-0' }), /устарело|Обновите список/);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'stale revision must stop nothing');
    await assert.rejects(() => h.rpc('handoffReleaseCheckoutLock', { threadId: h.threadId, taskId, expectedParentThreadId: 'thr_someone_else' }), /устарело|владелец/);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'stale owner must stop nothing');
    const released = await h.rpc<{ outcome: string; taskId: string; remainingBlockers: HandoffCheckoutBlocker[] }>('handoffReleaseCheckoutLock', { threadId: h.threadId, taskId, expectedParentThreadId: hit.parentThreadId, expectedRevision: hit.revision });
    assert.equal(released.outcome, 'released', 'release of paused done task with no live child must be released');
    assert.deepEqual(released.remainingBlockers, []);
    const again = await h.rpc<{ outcome: string }>('handoffReleaseCheckoutLock', { threadId: h.threadId, taskId });
    assert.equal(again.outcome, 'already_clear', 'repeat release must report already_clear');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('CLI handoff-locks inspects read-only, releases targeted lock, rejects all plus release', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    const before = JSON.stringify(listActiveHandoffRunsOnCheckout(db, 'host_1', ws.root).map((r) => r.taskId).sort());
    const inspected = await h.runCli(['handoff-locks', '--thread', 'thr_other', '--json']);
    assert.equal(inspected.exitCode, 0);
    const payload = JSON.parse(inspected.stdout as string) as { blockers: HandoffCheckoutBlocker[] };
    assert.ok(payload.blockers.some((b) => b.taskId === taskId));
    const afterInspect = JSON.stringify(listActiveHandoffRunsOnCheckout(db, 'host_1', ws.root).map((r) => r.taskId).sort());
    assert.equal(afterInspect, before, 'CLI inspection must stay read-only');
    const all = await h.runCli(['handoff-locks', '--all', '--json']);
    assert.equal(all.exitCode, 0);
    const allPayload = JSON.parse(all.stdout as string) as HandoffCheckoutBlocker[];
    assert.ok(Array.isArray(allPayload));
    assert.ok(allPayload.some((b) => b.taskId === taskId));
    const rejected = await h.runCli(['handoff-locks', '--all', '--release', taskId, '--json']);
    assert.notEqual(rejected.exitCode, 0);
    assert.match((rejected.stderr || '') + (rejected.stdout || ''), /нельзя использовать вместе/);
    const badFlags = await h.runCli(['handoff-locks', '--thread', 'thr_other', '--expect-revision', '0:deadbeef', '--json']);
    assert.notEqual(badFlags.exitCode, 0);
    assert.match((badFlags.stderr || '') + (badFlags.stdout || ''), /только вместе с --release/);
    const blocker = payload.blockers.find((b) => b.taskId === taskId) as HandoffCheckoutBlocker;
    assert.ok(blocker.revision, 'blocker must include revision token');
    const staleCli = await h.runCli(['handoff-locks', '--thread', 'thr_other', '--release', taskId, '--expect-revision', '0:000000000000', '--json']);
    assert.notEqual(staleCli.exitCode, 0);
    assert.match((staleCli.stderr || '') + (staleCli.stdout || ''), /устарело/);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'stale CLI release must leave lock intact');
    const wrongOwnerCli = await h.runCli(['handoff-locks', '--thread', 'thr_other', '--release', taskId, '--expect-parent', 'thr_wrong_owner', '--json']);
    assert.notEqual(wrongOwnerCli.exitCode, 0);
    assert.match((wrongOwnerCli.stderr || '') + (wrongOwnerCli.stdout || ''), /владелец|устарело/);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'wrong owner CLI release must leave lock intact');
    const released = await h.runCli([
      'handoff-locks', '--thread', 'thr_other',
      '--release', taskId,
      '--expect-parent', blocker.parentThreadId ?? '',
      '--expect-revision', blocker.revision,
      '--json',
    ]);
    assert.equal(released.exitCode, 0);
    const relPayload = JSON.parse(released.stdout as string) as { outcome: string; taskId: string };
    assert.equal(relPayload.taskId, taskId);
    assert.equal(relPayload.outcome, 'released');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('listActiveHandoffRunsOnCheckout and peekTaskRevisionToken are strictly read-only and detect multi-step state changes', async (t) => {
  const env = setupCoreEnv(t);
  ensureHandoffServerTables(env.sqlite);
  const taskId = await createTaskAsync(env.projectId, 'Read-only check', 'review', null);
  const countBefore = (env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM aifh_task_revisions').get() as { cnt: number }).cnt;
  assert.equal(countBefore, 0);

  // State A -> State B with zero rows in aifh_task_revisions must produce distinct tokens
  const runsA = listActiveHandoffRunsOnCheckout(env.sqlite, HOST_ID, env.tmpRoot);
  assert.equal(runsA.length, 1);
  assert.match(runsA[0]?.revision ?? '', /^0:[0-9a-f]{12}$/);
  assert.equal(peekTaskRevision(env.sqlite, taskId), 0);
  const tokenA = peekTaskRevisionToken(env.sqlite, taskId);
  assert.equal(runsA[0]?.revision, tokenA);

  env.sqlite.prepare('UPDATE tasks SET paused = 1 WHERE id = ?').run(taskId);
  const tokenB = peekTaskRevisionToken(env.sqlite, taskId);
  assert.notEqual(tokenB, tokenA, 'State A -> State B without stored revision row must yield distinct tokens');
  const countAfterAB = (env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM aifh_task_revisions').get() as { cnt: number }).cnt;
  assert.equal(countAfterAB, 0, 'read-only checkout inspection must never write into aifh_task_revisions');

  // Seed stored revision at State B, then mutate twice (State C -> State D) without touching aifh_task_revisions
  assert.equal(readTaskRevision(env.sqlite, taskId), 0);
  env.sqlite.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ' WHERE id = ?').run(taskId);
  const tokenC = peekTaskRevisionToken(env.sqlite, taskId);
  env.sqlite.prepare('UPDATE tasks SET auto_queue_commit_status = ' + chr(39) + 'pending' + chr(39) + ' WHERE id = ?').run(taskId);
  const tokenD = peekTaskRevisionToken(env.sqlite, taskId);
  assert.notEqual(tokenD, tokenC, 'State C -> State D after stored revision must yield distinct tokens');
});

test('handoffReleaseCheckoutLock rejects real multi-step state change between listing and release', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    // Seed initial revision at state B, then move to state C before UI lists blockers
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'review' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    readTaskRevision(db, taskId);
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ' WHERE id = ?').run(taskId);

    const listedC = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    const blockerC = listedC.blockers.find((b) => b.taskId === taskId) as HandoffCheckoutBlocker;
    assert.ok(blockerC?.revision);

    // State changes again (C -> D) before the user clicks confirm release
    db.prepare('UPDATE tasks SET auto_queue_commit_status = ' + chr(39) + 'pending' + chr(39) + ' WHERE id = ?').run(taskId);

    await assert.rejects(
      () => h.rpc('handoffReleaseCheckoutLock', {
        threadId: 'thr_other',
        taskId,
        expectedParentThreadId: blockerC.parentThreadId,
        expectedRevision: blockerC.revision,
      }),
      /устарело/,
      'release with revision token from state C must be rejected after task transitioned to state D',
    );
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'stale release must not stop task');

    // Re-listing gets fresh token D and release succeeds cleanly
    const listedD = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_other' });
    const blockerD = listedD.blockers.find((b) => b.taskId === taskId) as HandoffCheckoutBlocker;
    assert.notEqual(blockerD.revision, blockerC.revision);
    const released = await h.rpc<{ outcome: string }>('handoffReleaseCheckoutLock', {
      threadId: 'thr_other',
      taskId,
      expectedParentThreadId: blockerD.parentThreadId,
      expectedRevision: blockerD.revision,
    });
    assert.equal(released.outcome, 'released');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('finalizeStopForThread directly clears stale pending auto_queue_commit_status during stop', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root);
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'review' + chr(39) + ', paused = 1, auto_queue_commit_status = ' + chr(39) + 'pending' + chr(39) + ' WHERE id = ?').run(taskId);
    assert.equal(findTaskById(taskId)?.autoQueueCommitStatus, 'pending');
    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    assert.equal(findTaskById(taskId)?.autoQueueCommitStatus, null, 'stopHandoff -> finalizeStopForThread must clear stale pending commit status');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), false);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('parent archive with unsettled child call stays stopping until child settles; newer owner is protected', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_owner_new'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'implementing' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    const now = new Date().toISOString();
    const childId = 'thr_pending_child_stop';
    db.prepare(
      'INSERT INTO aifh_runtime_calls (call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration, bb_thread_id, environment_id, provider_id, model, marker, cursor_seq, state, stop_requested, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('call_pending_1', taskId, 'att_pending_1', 'implementer', 'implementer', 1, childId, h.environmentId, 'codex', 'parent-default', 'm_pending_1', 0, 'running', 0, now, now);

    let childSettled = false;
    h.h.harness.sdk.stub('threads.stop', async (arg: { threadId: string }) => {
      if (arg.threadId === childId && !childSettled) {
        return { status: 'active', progress: 'in-progress' };
      }
      return { status: 'idle', progress: 'complete' };
    });
    h.setGetOverride((id) => {
      if (id === childId) {
        return makeThreadResponse({
          id: childId,
          projectId: h.projectId,
          environmentId: h.environmentId,
          parentThreadId: h.threadId,
          status: childSettled ? 'idle' : 'active',
          runtime: threadRuntime(childSettled ? 'idle' : 'active'),
        });
      }
      return undefined;
    });

    // Archiving parent while child stop is pending must keep checkout locked in stopping
    await h.emit('thread.archived', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, archivedAt: Date.now(), status: 'idle', runtime: threadRuntime('idle') }) });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true, 'checkout must stay locked while child stop is unsettled');
    const stoppingMode = await h.rpc<{ mode: string }>('handoffMode', { threadId: h.threadId });
    assert.equal(stoppingMode.mode, 'stopping');

    // Targeted release while child is still running must return exact 'stopping'
    const releaseWhileBusy = await h.rpc<{ outcome: string }>('handoffReleaseCheckoutLock', { threadId: 'thr_owner_new', taskId });
    assert.equal(releaseWhileBusy.outcome, 'stopping');

    // Once child settles, targeted release finishes stop and frees checkout
    childSettled = true;
    const releaseAfterSettle = await h.rpc<{ outcome: string }>('handoffReleaseCheckoutLock', { threadId: 'thr_owner_new', taskId });
    assert.equal(releaseAfterSettle.outcome, 'released');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), false);

    // A newer owner acquires the checkout; archiving/unarchiving the old parent must NOT touch the newer owner
    await h.rpc('enableHandoff', { threadId: 'thr_owner_new', previous: null });
    const newModeBefore = await h.rpc<{ mode: string }>('handoffMode', { threadId: 'thr_owner_new' });
    assert.equal(newModeBefore.mode, 'armed');
    await h.emit('thread.unarchived', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, archivedAt: null, status: 'idle', runtime: threadRuntime('idle') }) });
    await h.emit('thread.archived', { thread: makeThreadResponse({ id: h.threadId, projectId: h.projectId, environmentId: h.environmentId, archivedAt: Date.now(), status: 'idle', runtime: threadRuntime('idle') }) });
    await new Promise((r) => setTimeout(r, 120));
    const newModeAfter = await h.rpc<{ mode: string }>('handoffMode', { threadId: 'thr_owner_new' });
    assert.equal(newModeAfter.mode, 'armed', 'old parent archive/unarchive must never disrupt newer owner');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('ghost parent auto-stop unblocks handoffLaunchPlan when old parent thread is archived/deleted', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_launcher'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true);

    // Mark original owner thread as archived (e.g. missed event while server was down)
    h.setGetOverride((id) => {
      if (id === 'thr_parent') {
        return makeThreadResponse({
          id: 'thr_parent',
          projectId: h.projectId,
          environmentId: h.environmentId,
          archivedAt: Date.now(),
          deletedAt: null,
          status: 'idle',
          runtime: threadRuntime('idle'),
        });
      }
      return undefined;
    });

    // Launch from another thread must auto-stop the confirmed archived ghost and succeed!
    const launched = await h.rpc<{ threadId: string }>('handoffLaunchPlan', {
      threadId: 'thr_launcher',
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo',
      planKind: 'full',
      verifyOnly: false,
    });
    assert.ok(launched.threadId, 'handoffLaunchPlan must succeed after auto-stopping archived ghost owner');
    const oldBridge = db.prepare('SELECT state FROM aifh_thread_bridge_state WHERE parent_thread_id = ?').get('thr_parent') as { state: string } | undefined;
    assert.equal(oldBridge?.state, 'stopped');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('ghost parent auto-stop unblocks enableHandoff when old parent thread is deleted (404)', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_enabler'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true);

    // Simulate deleted parent thread returning 404 from threads.get
    h.setGetOverride((id) => {
      if (id === 'thr_parent') throw Object.assign(new Error('Thread not found'), { status: 404 });
      return undefined;
    });

    const enabled = await h.rpc<{ mode: string }>('enableHandoff', { threadId: 'thr_enabler', previous: null });
    assert.equal(enabled.mode, 'armed', 'enableHandoff must arm after auto-stopping deleted 404 ghost owner');
    const oldBridge = db.prepare('SELECT state FROM aifh_thread_bridge_state WHERE parent_thread_id = ?').get('thr_parent') as { state: string } | undefined;
    assert.equal(oldBridge?.state, 'stopped');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffReleaseCheckoutLock refuses to release a task belonging to a different checkout', async () => {
  const wsA = await createTempWorkspace();
  const wsB = await createTempWorkspace();
  const h = await createLockHarness(wsA.root, { threads: ['thr_folder_b'] });
  try {
    const taskA = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskA);

    // Point thr_folder_b to a different environment/root (wsB)
    h.h.harness.sdk.stub('threads.get', async (arg: { threadId: string }) => {
      if (arg.threadId === 'thr_folder_b') {
        return makeThreadResponse({ id: 'thr_folder_b', projectId: h.projectId, environmentId: 'env_b', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
      }
      return makeThreadResponse({ id: arg.threadId, projectId: h.projectId, environmentId: h.environmentId, providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
    });
    h.h.harness.sdk.stub('environments.get', async (arg: { environmentId: string }) => {
      if (arg.environmentId === 'env_b') {
        return { id: 'env_b', projectId: h.projectId, hostId: h.hostId, path: wsB.root, status: 'ready', lifecycle: { phase: 'active' } };
      }
      return { id: h.environmentId, projectId: h.projectId, hostId: h.hostId, path: wsA.root, status: 'ready', lifecycle: { phase: 'active' } };
    });

    const res = await h.rpc<{ outcome: string }>('handoffReleaseCheckoutLock', { threadId: 'thr_folder_b', taskId: taskA });
    assert.equal(res.outcome, 'already_clear', 'foreign checkout must not see or stop taskA');
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', wsA.root), true, 'taskA on Folder A must remain untouched');
  } finally {
    await h.cleanup();
    await wsA.cleanup();
    await wsB.cleanup();
  }
});

test('403/500/network errors containing "not found" stay unknown and never trigger ghost auto-stop', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_enabler'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);

    const nonDeleteErrors = [
      Object.assign(new Error('Resource not found or forbidden'), { status: 403 }),
      Object.assign(new Error('Upstream not found'), { status: 500 }),
      new Error('Host not found'),
    ];
    for (const err of nonDeleteErrors) {
      h.setGetOverride((id) => { if (id === 'thr_parent') throw err; return undefined; });
      const res = await h.rpc<{ blockers: HandoffCheckoutBlocker[] }>('handoffCheckoutBlockers', { threadId: 'thr_enabler' });
      assert.equal(res.blockers.find((b) => b.taskId === taskId)?.parentState, 'unknown', `error "${err.message}" must map to unknown`);
      // Launching on the same checkout must NOT auto-stop the live task and must stay rejected!
      await assert.rejects(
        () => h.rpc('handoffLaunchPlan', {
          threadId: 'thr_enabler',
          planPath: '.ai-factory/plans/demo.md',
          planTitle: 'Demo',
          planKind: 'full',
          verifyOnly: false,
        }),
        /активный цикл Handoff|занят/,
        `error "${err.message}" must never unlock checkout`,
      );
      const oldBridge = db.prepare('SELECT state FROM aifh_thread_bridge_state WHERE parent_thread_id = ?').get('thr_parent') as { state: string } | undefined;
      assert.notEqual(oldBridge?.state, 'stopped', `error "${err.message}" must never stop parent bridge`);
      assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_1', ws.root), true);
    }
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('checkout lock query fails closed on SQLite errors instead of returning empty list', (t) => {
  const env = setupCoreEnv(t);
  ensureHandoffServerTables(env.sqlite);
  const proxyDb = new Proxy(env.sqlite, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (sql.includes('FROM tasks t JOIN aifh_project_bindings')) {
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
          }
          return target.prepare(sql);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  assert.throws(
    () => hasActiveHandoffRunOnCheckout(proxyDb, HOST_ID, env.tmpRoot),
    /SQLITE_BUSY/,
    'DB errors must propagate instead of pretending the checkout is free',
  );
});

test('stop preserves pending commit with live abort controller and unsettled uncertain calls, and revision tracks new calls', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', auto_queue_commit_status = ' + chr(39) + 'pending' + chr(39) + ' WHERE id = ?').run(taskId);

    const revBeforeCall = peekTaskRevisionToken(db, taskId);
    const nowIso = new Date().toISOString();
    // Insert an unsettled 'uncertain' commit runtime call
    db.prepare(
      'INSERT INTO aifh_runtime_calls (call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration, bb_thread_id, environment_id, provider_id, model, marker, state, cursor_seq, stop_requested, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('call_uncertain_1', taskId, 'att_u1', 'commit', 'commit', 1, null, h.environmentId, 'codex', 'gpt-5', 'm_u1', 'uncertain', 0, 1, nowIso, nowIso);
    const revAfterCall = peekTaskRevisionToken(db, taskId);
    assert.notEqual(revAfterCall, revBeforeCall, 'adding an unsettled runtime call must change revision token');

    // Stopping must stay in 'stopping' and keep auto_queue_commit_status intact while 'uncertain' call remains
    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    const modeAfterStop = await h.rpc<{ mode: string }>('handoffMode', { threadId: h.threadId });
    assert.equal(modeAfterStop.mode, 'stopping', 'bridge must remain stopping while uncertain call exists');
    assert.equal(findTaskById(taskId)?.autoQueueCommitStatus, 'pending', 'pending commit must not be cleared while uncertain call exists');

    // Engine startup reconciler must ALSO preserve commit status while uncertain commit call exists
    const recHandle = startHandoffCore({
      sqlite: db,
      sdk: h.h.harness.sdk as never,
      autoStart: false,
      now: () => Date.now(),
    });
    try {
      await recHandle.reconcileNow();
    } finally {
      await recHandle.stop();
    }
    assert.equal(findTaskById(taskId)?.autoQueueCommitStatus, 'pending', 'reconciler must not clear commit status on uncertain commit call');

    // Also test pending commit with live abort controller (no uncertain call)
    db.prepare("UPDATE aifh_runtime_calls SET state = 'completed' WHERE call_id = 'call_uncertain_1'").run();
    const ctrl = new AbortController();
    setActiveStageAbortController(taskId, ctrl);
    try {
      await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
      const modeWithCtrl = await h.rpc<{ mode: string }>('handoffMode', { threadId: h.threadId });
      assert.equal(modeWithCtrl.mode, 'stopping', 'bridge must remain stopping while live abort controller exists for pending commit');
      assert.equal(findTaskById(taskId)?.autoQueueCommitStatus, 'pending');
    } finally {
      setActiveStageAbortController(taskId, null);
    }
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('CLI handoff-locks shows owning thread own lock, and releaseCheckoutLock reports accurate outcomes', async () => {
  const ws = await createTempWorkspace();
  const h = await createLockHarness(ws.root, { threads: ['thr_other'] });
  try {
    const taskId = await startHandoffTask(h);
    const db = h.h.bb.storage.database() as Database.Database;
    db.prepare('UPDATE tasks SET status = ' + chr(39) + 'done' + chr(39) + ', paused = 1 WHERE id = ?').run(taskId);

    // Blocker 6: running handoff-locks from the OWNING thread must still show its own lock!
    const fromOwner = await h.runCli(['handoff-locks', '--thread', h.threadId, '--json']);
    assert.equal(fromOwner.exitCode, 0);
    const ownerPayload = JSON.parse(fromOwner.stdout as string) as { blockers: HandoffCheckoutBlocker[] };
    assert.ok(ownerPayload.blockers.some((b) => b.taskId === taskId), 'CLI handoff-locks from owner thread must report own blocking task');

    // Blocker 7a & 7b: add a second ownerless task with an unsettled call on the SAME checkout
    const binding = db.prepare('SELECT project_id FROM aifh_project_bindings LIMIT 1').get() as { project_id: string };
    const orphanTaskId = 'task_orphan_call_1';
    const nowIso = new Date().toISOString();
    db.prepare(
      'INSERT INTO tasks (id, project_id, title, description, status, paused, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(orphanTaskId, binding.project_id, 'Orphan call task', 'desc', 'verified', nowIso, nowIso);
    db.prepare(
      'INSERT INTO aifh_runtime_calls (call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration, bb_thread_id, environment_id, provider_id, model, marker, state, cursor_seq, stop_requested, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('call_orphan_1', orphanTaskId, 'att_o1', 'implementer', 'impl', 1, null, h.environmentId, 'codex', 'gpt-5', 'm_o1', 'running', 0, 0, nowIso, nowIso);

    // Releasing ownerless task with active call (no stop was requested!) must report 'still_blocked', NOT 'stopping'
    const orphanRelease = await h.rpc<{ outcome: string; message: string }>('handoffReleaseCheckoutLock', {
      threadId: 'thr_other',
      taskId: orphanTaskId,
    });
    assert.equal(orphanRelease.outcome, 'still_blocked', 'ownerless task with no stop requested must return still_blocked');

    // Releasing taskId while orphanTaskId still blocks must say other blockers remain (not "папка освобождена")
    const partialRelease = await h.rpc<{ outcome: string; message: string; remainingBlockers: HandoffCheckoutBlocker[] }>('handoffReleaseCheckoutLock', {
      threadId: 'thr_other',
      taskId,
    });
    assert.equal(partialRelease.outcome, 'released');
    assert.equal(partialRelease.remainingBlockers.length, 1);
    assert.match(partialRelease.message, /другие блокировки \(1\)/);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});





