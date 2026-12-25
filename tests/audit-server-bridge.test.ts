import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeThreadResponse,
} from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { DEFAULT_AIF_PROJECT_CONFIG } from '../src/project/aif-config.ts';
import { resolveEffectiveSettings } from '../src/handoff/handoff-settings.ts';
import { normalizeWorkspaceDir } from '../src/workspace/workspace-path.ts';
import {
  buildHandoffBlockInfo,
  buildHandoffRunView,
  clearActivePlanWorker,
  ensureHandoffServerTables,
  hasActiveHandoffRunOnCheckout,
  isTaskEligibleForManualReviewAutoRework,
  localizeCommitError,
  readStoredProfile,
  readTaskRevision,
  recordActivePlanWorker,
  recordHandoffThreadLink,
  syncManualReviewAutoReworkTimer,
} from '../src/handoff/handoff-server-bridge.ts';
import {
  createProject,
  createTask,
  findTaskById,
  handoffTaskExecution,
  listTaskComments,
  setTaskFields,
  transitionTaskStatus,
} from '../lib/handoff-core/data/index.ts';
import type { TaskStatus } from '../lib/handoff-core/shared/types.ts';
import { bindProject, initHandoffCoreDb } from '../lib/handoff-core/seam/bindings.ts';
import { createRuntimeCall } from '../lib/handoff-core/seam/call-journal.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { setHandoffHostClient } from '../lib/handoff-core/seam/host-client.ts';
import { setHandoffLogSink } from '../lib/handoff-core/seam/log-sink.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import { snapshot, threadRuntime } from './fixtures.ts';

const UPSTREAM_SHA = 'ef2170dc22ed2b1714ea92132094e80b81b8d0a4';

const tick = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

function forceTaskState(
  taskId: string,
  patch: Partial<Parameters<typeof setTaskFields>[1]> & {
    status?: TaskStatus;
    executionOwner?: 'human' | 'ai';
  },
): void {
  const { status, executionOwner, ...fields } = patch;
  const current = findTaskById(taskId);
  if (!current) throw new Error(`Task ${taskId} not found`);
  if (Object.keys(fields).length > 0 || status || executionOwner) {
    setTaskFields(taskId, {
      lockedBy: null,
      lockedUntil: null,
      ...fields,
      ...(status ? { stageAttemptId: null } : {}),
    });
  }
  if (status && status !== current.status) {
    const res = transitionTaskStatus({
      taskId,
      status,
      actor: { kind: 'system', id: 'test', displayNameSnapshot: 'Test' },
      reason: 'test setup',
    });
    if (!res.ok) throw new Error(`transitionTaskStatus(${taskId} -> ${status}) failed: ${res.message}`);
  }
  if (executionOwner) {
    const latest = findTaskById(taskId);
    if (!latest) throw new Error(`Task ${taskId} disappeared`);
    if (latest.executionOwner !== executionOwner) {
      const ho = handoffTaskExecution({
        taskId,
        executionOwner,
        expectedOwnershipRevision: latest.ownershipRevision,
        actor: { kind: 'system', id: 'test', displayNameSnapshot: 'Test' },
        reason: 'test setup',
      });
      if (!ho.ok) throw new Error(`handoffTaskExecution(${taskId} -> ${executionOwner}) failed: ${ho.code}`);
    }
  }
}

async function createTempWorkspace(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aif-audit-slice2-'));
  await fs.mkdir(path.join(root, '.ai-factory', 'plans'), { recursive: true });
  for (const skill of ['aif-plan', 'aif-implement', 'aif-verify', 'aif-review', 'aif-security-checklist', 'aif-explore']) {
    const dir = path.join(root, '.ai-factory', 'skill-context', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill}\n\nStub skill.\n`);
  }
  await fs.writeFile(
    path.join(root, '.ai-factory.json'),
    JSON.stringify({ version: '2.23.0', agents: [{ id: 'codex', skillsDir: '.codex/skills', installedSkills: [] }] }, null, 2),
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'config.yaml'),
    ['workflow:', '  verify_mode: strict', 'git:', '  enabled: true', '  base_branch: main', '  create_branches: true', '  branch_prefix: feature/', '  skip_push_after_commit: true'].join('\n'),
  );
  await fs.writeFile(path.join(root, '.ai-factory', 'plans', 'demo.md'), '# Demo Plan\n\n- [ ] Task 1: Implement\n');
  return { root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

interface AuditHarnessOptions {
  root?: string;
  hostId?: string;
  hostOsFamily?: 'linux' | 'macos' | 'windows';
  beforeStart?: (db: Database.Database, threads: Map<string, ReturnType<typeof makeThreadResponse>>) => void;
}

async function createAuditHarness(opts: AuditHarnessOptions = {}) {
  resetHandoffEnv();
  const root = opts.root ?? '/project';
  const hostId = opts.hostId ?? 'host_test';
  let snapValue = snapshot({ root });
  snapValue.actions = workflowActions(snapValue);

  let outputText: string | null = null;
  let sendCount = 0;
  let sendError: Error | null = null;
  let spawnError: Error | null = null;
  let commandsError: Error | null = null;
  let watchFailCount = 0;
  let collections = 0;
  let spawnSeq = 0;
  const hostCalls: Array<{ method: string; input: any; hostId?: string }> = [];
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const threadEvents = new Map<string, any[]>();
  const environments = new Map<string, any>();

  environments.set('env_test', {
    id: 'env_test',
    projectId: 'proj_test',
    path: root,
    hostId,
    status: 'ready',
    lifecycle: { phase: 'active' },
  });

  const getOrMakeThread = (id: string) => {
    const found = threads.get(id);
    if (found) return found;
    const created = makeThreadResponse({
      id,
      projectId: 'proj_test',
      sectionId: 'sec_test',
      providerId: 'codex',
      environmentId: 'env_test',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    threads.set(id, created);
    return created;
  };
  getOrMakeThread('thr_origin');
  getOrMakeThread('thr_other');

  let dirtyFiles: Array<{ path: string; staged: boolean; unstaged: boolean; untracked: boolean }> = [
    { path: 'src/dirty.ts', staged: false, unstaged: true, untracked: false },
  ];
  const actualBranch = 'feature/demo';
  let savePlanHook: ((input: any) => Promise<{ path: string }>) | null = null;
  let mergeHook: ((input: any) => Promise<any>) | null = null;

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input, hostId: callHostId }: { method: string; input: any; hostId?: string }) => {
      hostCalls.push({ method, input: structuredClone(input), hostId: callHostId });
      if (method === 'watch') {
        if (watchFailCount > 0) {
          watchFailCount -= 1;
          throw new Error('simulated watch failure');
        }
        return { ok: true as const };
      }
      if (method === 'unwatch') return { ok: true as const };
      if (method === 'collect') {
        collections += 1;
        const clone = structuredClone(snapValue);
        clone.root = input.root ?? clone.root;
        clone.actions = workflowActions(clone);
        return clone;
      }
      if (method === 'delegation') {
        return {
          choice: { mode: 'self' as const },
          research: { mode: 'self' as const },
          research2: { mode: 'self' as const },
          research3: { mode: 'self' as const },
          verify: { mode: 'self' as const },
          review: { mode: 'self' as const },
          configured: true,
          foreign: null,
          error: null,
        };
      }
      if (method === 'setDelegation') {
        return {
          choice: { mode: 'self' as const },
          research: { mode: 'self' as const },
          research2: { mode: 'self' as const },
          research3: { mode: 'self' as const },
          verify: { mode: 'self' as const },
          review: { mode: 'self' as const },
          configured: true,
          foreign: null,
          error: null,
        };
      }
      if (method === 'resolveSkillFile') return { path: null };
      if (method === 'savePlan') {
        if (savePlanHook) return await savePlanHook(input);
        return { path: '.bb/aif-helper/plans/saved.md' };
      }
      if (method === 'readAifConfig') {
        return {
          exists: true,
          configured: true,
          trackedInGit: false,
          gitIgnored: false,
          untouchedDefault: false,
          config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      if (method === 'writeAifConfig') {
        return {
          exists: true,
          configured: true,
          trackedInGit: false,
          gitIgnored: false,
          untouchedDefault: false,
          config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      if (method === 'inspectMergeTargets') {
        return {
          ok: true,
          rootTop: input.root,
          baseWorktreePath: null,
          sourceSha: 'abc1234',
          baseSha: 'def5678',
          aheadOfBase: 1,
          error: null,
        };
      }
      if (method === 'mergeToBase') {
        if (mergeHook) return await mergeHook(input);
        return {
          ok: true,
          merged: true,
          pushed: Boolean(input.push),
          checkedOutBaseBranch: true,
          sourceBranch: input.sourceBranch,
          baseBranch: input.baseBranch,
          mergeCommitSha: 'deadbeef',
          pushError: null,
          error: null,
        };
      }
      if (method in hwaHandlers) {
        if (method === 'hwaGitStatus') {
          return { ok: true, value: { isRepo: true, branch: actualBranch, headSha: 'abc1234', dirtyFiles } };
        }
        if (method === 'hwaAssertWorkingTreeClean') {
          if (dirtyFiles.length > 0) {
            return {
              ok: false,
              error: {
                type: 'branch_isolation',
                kind: 'dirty_worktree',
                message: 'dirty_worktree: uncommitted changes present',
                branchName: input.branchName ?? null,
                actualBranch,
                projectRoot: input.projectRoot,
                dirtyFiles,
              },
            };
          }
          return { ok: true, value: null };
        }
        if (method === 'hwaAssertCurrentBranch') {
          if (actualBranch !== input.expected) {
            return {
              ok: false,
              error: {
                type: 'branch_isolation',
                kind: 'branch_drift',
                message: `branch_drift: expected ${input.expected}, got ${actualBranch}`,
                branchName: input.expected,
                actualBranch,
                projectRoot: input.projectRoot,
                dirtyFiles,
              },
            };
          }
          return { ok: true, value: null };
        }
        if (method === 'hwaProjectSupportsTaskWorktrees') return { ok: true, value: false };
        if (method === 'hwaProjectUsesSharedBranchIsolation') return { ok: true, value: true };
        return await (hwaHandlers as unknown as Record<string, (i: any, ctx: unknown) => Promise<unknown>>)[method]!(input, {});
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    },
  });

  h.harness.sdk.stub('hosts.get', async ({ hostId: hid }: { hostId: string }) => ({
    id: hid,
    name: hid,
    status: 'online',
    os: { family: opts.hostOsFamily ?? 'linux' },
  }) as any);
  h.harness.sdk.stub('projects.get', async () => ({
    id: 'proj_test',
    kind: 'standard',
    name: 'Audit Project',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [{ id: 'src_1', projectId: 'proj_test', hostId, path: root, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }) as any);
  h.harness.sdk.stub('projects.commands', async () => {
    if (commandsError) throw commandsError;
    return { commands: [{ name: 'aif-improve', source: 'skill', origin: 'project', argumentHint: null }] } as any;
  });
  const defaultExec = {
    providerId: 'codex',
    model: 'gpt-default',
    reasoningLevel: 'medium',
    serviceTier: 'default',
    permissionMode: 'full' as const,
    source: 'client/thread/start' as const,
  };
  h.harness.sdk.stub('projects.defaultExecutionOptions', async () => defaultExec as any);
  h.harness.sdk.stub('threads.defaultExecutionOptions', async () => defaultExec as any);
  h.harness.sdk.stub('providers.list', async () => [
    {
      id: 'codex',
      pluginId: 'codex',
      displayName: 'Codex',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace',
        permissionModes: ['accept-edits', 'auto', 'full'],
        supportsFork: false,
        supportsNativeUserQuestion: false,
        supportsServiceTier: true,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse',
      composerActions: [
        { kind: 'skills', trigger: '$' },
        { kind: 'plan', command: { trigger: '/', name: 'plan', trailingText: ' ' } },
      ],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
  ] as any);
  h.harness.sdk.stub('providers.models', async () => ({
    modelLoadError: null,
    permissionCeiling: 'full',
    providers: [],
    selectedOnlyModels: [],
    models: [
      {
        id: 'gpt-default',
        model: 'gpt-default',
        displayName: 'gpt-default',
        description: 'default',
        isDefault: true,
        defaultReasoningEffort: 'medium',
        reasoningDiscovery: 'known',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'medium' }],
      },
    ],
  }) as any);
  h.harness.sdk.stub('environments.get', async ({ environmentId }: { environmentId: string }) => {
    const env = environments.get(environmentId);
    if (!env) throw Object.assign(new Error('Env not found'), { status: 404 });
    return env;
  });
  h.harness.sdk.stub('threads.get', async ({ threadId }: { threadId: string }) => {
    const found = threads.get(threadId);
    if (!found) throw Object.assign(new Error('Thread not found'), { status: 404 });
    return found;
  });
  h.harness.sdk.stub('threads.list', async (args: { parentThreadId?: string; archived?: boolean; offset?: number; limit?: number }) => {
    const all = [...threads.values()].filter(t => {
      if (args.parentThreadId !== undefined && t.parentThreadId !== args.parentThreadId) return false;
      const isArch = t.archivedAt !== null && t.archivedAt !== undefined;
      if (args.archived === false && isArch) return false;
      if (args.archived === true && !isArch) return false;
      return true;
    });
    const offset = args.offset ?? 0;
    const limit = args.limit ?? 100;
    return all.slice(offset, offset + limit);
  });
  h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => [] as any);
  h.harness.sdk.stub('threads.events.list', async (args: { threadId: string; order?: string; limit?: string | number; afterSeq?: string | number }) => {
    const rows = threadEvents.get(args.threadId) ?? [];
    const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
    const filtered = Number.isFinite(afterSeq) ? rows.filter(r => r.seq > afterSeq) : [...rows];
    const ordered = args.order === 'desc' ? [...filtered].reverse() : filtered;
    const lim = args.limit !== undefined ? Number(args.limit) : ordered.length;
    return ordered.slice(0, Number.isFinite(lim) && lim > 0 ? lim : ordered.length);
  });
  h.harness.sdk.stub('threads.output', async () => ({ output: outputText }));
  h.harness.sdk.stub('threads.send', async () => {
    if (sendError) throw sendError;
    sendCount += 1;
    return {} as any;
  });
  h.harness.sdk.stub('threads.stop', async ({ threadId }: { threadId: string }) => {
    const existing = threads.get(threadId);
    if (existing) {
      threads.set(threadId, { ...existing, status: 'idle', runtime: threadRuntime('idle') });
    }
    return { ok: true as const, status: 'idle' as const, progress: 'complete' as const } as any;
  });
  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    if (spawnError) throw spawnError;
    spawnSeq += 1;
    const id = `thr_spawn_${spawnSeq}`;
    const child = makeThreadResponse({
      id,
      projectId: args.projectId ?? 'proj_test',
      sectionId: args.sectionId ?? null,
      environmentId: args.environment?.environmentId ?? 'env_test',
      parentThreadId: args.parentThreadId ?? null,
      providerId: args.providerId ?? 'codex',
      status: 'active',
      runtime: threadRuntime('active'),
    });
    threads.set(id, child);
    return child;
  });

  if (opts.beforeStart) {
    opts.beforeStart(h.bb.storage.database(), threads);
  }
  await plugin(h.bb);

  return {
    ...h,
    threads,
    threadEvents,
    environments,
    hostCalls,
    get snapValue() {
      return snapValue;
    },
    set snapValue(v: ReturnType<typeof snapshot>) {
      snapValue = v;
    },
    get sendCount() {
      return sendCount;
    },
    get collections() {
      return collections;
    },
    setOutput(text: string | null) {
      outputText = text;
    },
    setSendError(err: Error | null) {
      sendError = err;
    },
    setSpawnError(err: Error | null) {
      spawnError = err;
    },
    setCommandsError(err: Error | null) {
      commandsError = err;
    },
    setWatchFailCount(n: number) {
      watchFailCount = n;
    },
    setDirtyFiles(files: typeof dirtyFiles) {
      dirtyFiles = files;
    },
    setSavePlanHook(fn: typeof savePlanHook) {
      savePlanHook = fn;
    },
    setMergeHook(fn: typeof mergeHook) {
      mergeHook = fn;
    },
    rpc: <T = any>(name: string, input: unknown) => h.harness.behavior.callRpc(name as any, input as any) as Promise<T>,
    async cleanup() {
      await h.harness.lifecycle.dispose();
      unbindDb();
      resetHandoffEnv();
    },
  };
}

async function seedActiveHandoffTask(
  h: Awaited<ReturnType<typeof createAuditHarness>>,
  threadId: string,
  root: string,
  title = 'Audit Handoff Task',
) {
  const existingEvents = h.threadEvents.get(threadId) ?? [];
  const baseSeq = Math.max(0, ...existingEvents.map((e: any) => Number(e?.seq ?? 0)));
  await h.rpc('enableHandoff', { threadId, previous: null });
  const turnId = `turn_${baseSeq + 1}`;
  const reqId = `req_${baseSeq + 1}`;
  h.threadEvents.set(threadId, [
    ...existingEvents,
    {
      seq: baseSeq + 1,
      type: 'client/turn/requested',
      scope: { kind: 'turn', turnId },
      data: {
        requestId: reqId,
        initiator: 'user',
        input: [{ type: 'text', text: title, mentions: [] }],
      },
    },
    {
      seq: baseSeq + 2,
      type: 'turn/input/accepted',
      scope: { kind: 'turn', turnId },
      data: { clientRequestId: reqId },
    },
  ]);
  await h.rpc('handoffStatus', { threadId });
  const db = h.bb.storage.database();
  const row = db
    .prepare('SELECT i.task_id AS task_id FROM aifh_thread_intake i WHERE i.parent_thread_id = ? AND i.task_id IS NOT NULL ORDER BY i.updated_at DESC LIMIT 1')
    .get(threadId) as { task_id: string } | undefined;
  assert.ok(row?.task_id, `Expected active Handoff task on ${threadId} (${root})`);
  return row.task_id;
}

test('F-01: isKnownNonRecoveryChild matches aifh_runtime_calls.bb_thread_id and prevents runtime worker events from polluting recovery outcomes', async () => {
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();
    const taskId = await seedActiveHandoffTask(h, 'thr_origin', ws.root);
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): dirty files',
      branchName: 'feature/demo',
      paused: false,
    });
    createRuntimeCall(db, {
      callId: 'aifh_call_1',
      taskId,
      stageAttemptId: 'attempt_1',
      workflowKind: 'implementer',
      logicalSlot: 'coder',
      iteration: 1,
      bbThreadId: 'thr_runtime_worker',
      environmentId: 'env_test',
      providerId: 'codex',
      model: 'gpt-default',
      marker: 'marker_1',
      state: 'failed',
    });

    let spawnEntered!: () => void;
    const spawnEnteredP = new Promise<void>(r => { spawnEntered = r; });
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>(r => { releaseSpawn = r; });

    h.harness.sdk.stub('threads.spawn', async () => {
      spawnEntered();
      await spawnGate;
      const child = makeThreadResponse({
        id: 'thr_real_recovery',
        projectId: 'proj_test',
        environmentId: 'env_test',
        parentThreadId: 'thr_origin',
        providerId: 'codex',
        status: 'active',
        runtime: threadRuntime('active'),
      });
      h.threads.set(child.id, child);
      return child;
    });

    const rev = readTaskRevision(db, findTaskById(taskId)!);
    const fixPromise = h.rpc('handoffRecoveryFix', {
      threadId: 'thr_origin',
      taskId,
      revision: rev,
      fixKind: 'commit_dirty',
      targetPaths: ['src/dirty.ts'],
    });
    await spawnEnteredP;

    for (let i = 0; i < 10; i++) {
      await h.harness.behavior.emitThreadEvent('thread.failed', {
        thread: makeThreadResponse({
          id: 'thr_runtime_worker',
          parentThreadId: 'thr_origin',
          status: 'error',
          runtime: threadRuntime('error'),
        }),
        error: 'runtime worker failed',
      });
    }

    releaseSpawn();
    const view = await fixPromise;
    assert.equal(view.recoveryFix?.state, 'running');
    assert.equal(view.recoveryFix?.threadId, 'thr_real_recovery');
    const earlyCount = (db.prepare('SELECT COUNT(*) AS cnt FROM aifh_recovery_early_outcomes').get() as { cnt: number }).cnt;
    assert.equal(earlyCount, 0, 'runtime worker thread.failed must be filtered by bb_thread_id');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('C1-01: JSON watcher keys invalidate on plan locks, watchers use bounded FIFO eviction, and origin_thread_id invalidates on worker completion', async () => {
  const h = await createAuditHarness();
  try {
    const db = h.bb.storage.database();

    // Verify legacy table migration adds origin_thread_id idempotently
    const memDb = new Database(':memory:');
    memDb.exec(`
      CREATE TABLE aif_active_plan_workers (
        worker_thread_id TEXT PRIMARY KEY,
        parent_thread_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        root_key TEXT NOT NULL,
        plan_path TEXT NOT NULL,
        worker_title TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    ensureHandoffServerTables(memDb);
    recordActivePlanWorker(memDb, {
      workerThreadId: 'w_1',
      parentThreadId: 'w_1',
      originThreadId: 'orig_1',
      hostId: 'host_test',
      rootKey: '/project',
      planPath: '.ai-factory/plans/demo.md',
      workerTitle: 'Worker 1',
    });
    const clearedRows = clearActivePlanWorker(memDb, 'w_1');
    assert.equal(clearedRows.length, 1);
    assert.equal(clearedRows[0]?.originThreadId, 'orig_1');
    memDb.close();

    // Register status/v1 JSON watcher keys on both thr_origin and thr_other
    const originStatus = await h.rpc('status', { threadId: 'thr_origin', phase: 'plan' });
    await h.rpc('status', { threadId: 'thr_other', phase: 'plan' });

    const invBeforeLaunch = h.harness.inspection.experimental_rpcInvalidations.length;
    const launched = await h.rpc('run', {
      threadId: 'thr_origin',
      target: '.ai-factory/plans/demo.md',
      phase: 'plan',
      fingerprint: originStatus.fingerprint,
      actionId: 'improve',
      requestId: randomUUID(),
    });
    assert.equal(launched.sent, true);

    const launchTags = h.harness.inspection.experimental_rpcInvalidations
      .slice(invBeforeLaunch)
      .flatMap(e => e ?? []);
    assert.ok(launchTags.includes('thread:thr_other'), 'sibling checkout watcher must be invalidated via JSON status/v1 key');
    clearActivePlanWorker(db, 'thr_origin');

    // Record an active plan worker with origin_thread_id = 'thr_origin'
    const spawnedId = 'thr_spawned_plan_worker';
    h.threads.set(
      spawnedId,
      makeThreadResponse({
        id: spawnedId,
        projectId: 'proj_test',
        environmentId: 'env_test',
        providerId: 'codex',
        status: 'active',
        runtime: threadRuntime('active'),
      }),
    );
    recordActivePlanWorker(db, {
      workerThreadId: spawnedId,
      parentThreadId: spawnedId,
      originThreadId: 'thr_origin',
      hostId: 'host_test',
      rootKey: '/project',
      planPath: '.ai-factory/plans/demo.md',
      workerTitle: 'Spawned Plan Worker',
    });

    // Bounded FIFO eviction: register 105 distinct status keys (>100) and verify thr_other is NOT wiped at 101
    for (let i = 0; i < 105; i++) {
      const tid = `thr_extra_${i}`;
      const envId = `env_extra_${i}`;
      h.environments.set(envId, {
        id: envId,
        projectId: 'proj_test',
        path: `/other-root-${i}`,
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      });
      h.threads.set(
        tid,
        makeThreadResponse({
          id: tid,
          projectId: 'proj_test',
          environmentId: envId,
          providerId: 'codex',
          status: 'idle',
          runtime: threadRuntime('idle'),
        }),
      );
      await h.rpc('status', { threadId: tid });
    }

    // Complete spawned worker -> must invalidate threadTag(spawnedId), threadTag(thr_origin), AND sibling watcher thr_other!
    h.threads.set(spawnedId, {
      ...h.threads.get(spawnedId)!,
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    const invBeforeIdle = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: h.threads.get(spawnedId)!,
      lastAssistantText: 'Done',
    });
    const idleTags = h.harness.inspection.experimental_rpcInvalidations
      .slice(invBeforeIdle)
      .flatMap(e => e ?? []);
    assert.ok(idleTags.includes(`thread:${spawnedId}`), 'worker parentThreadId tag must be invalidated');
    assert.ok(idleTags.includes('thread:thr_origin'), 'originThreadId tag must be invalidated when plan worker finishes');
    assert.ok(idleTags.includes('thread:thr_other'), 'watchers must survive >100 entries instead of watchers.clear()');
  } finally {
    await h.cleanup();
  }
});

test('C1-02: rpc.run and rpc.runSuggestion enforce Handoff checkout lock, active child workers, live gate, plan locks, and message.dispatch plan lock', async () => {
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();
    const s1 = await h.rpc('status', { threadId: 'thr_origin', phase: 'plan', force: true });

    // 1. Active Handoff run on checkout blocks both rpc.run and rpc.runSuggestion
    await seedActiveHandoffTask(h, 'thr_other', ws.root);
    await assert.rejects(
      h.rpc('run', {
        threadId: 'thr_origin',
        target: '.ai-factory/plans/demo.md',
        phase: 'plan',
        fingerprint: s1.fingerprint,
        actionId: 'improve',
        requestId: randomUUID(),
      }),
      /Handoff|занята/i,
    );

    h.setOutput('`$aif-implement "@.ai-factory/plans/demo.md"`');
    const sug1 = await h.rpc('suggestions', { threadId: 'thr_origin' });
    await assert.rejects(
      h.rpc('runSuggestion', {
        threadId: 'thr_origin',
        sourceKey: sug1.sourceKey,
        fingerprint: sug1.fingerprint,
        commandId: 'aif-implement',
        requestId: randomUUID(),
      }),
      /Handoff|занята/i,
    );
    await h.rpc('stopHandoff', { threadId: 'thr_other', toAif: false });

    // 2. Active child worker blocks rpc.runSuggestion
    const childWorker = makeThreadResponse({
      id: 'thr_active_child',
      projectId: 'proj_test',
      environmentId: 'env_test',
      parentThreadId: 'thr_origin',
      title: 'Checker Subthread',
      status: 'active',
      runtime: threadRuntime('active'),
    });
    h.threads.set(childWorker.id, childWorker);
    const sug2 = await h.rpc('suggestions', { threadId: 'thr_origin' });
    await assert.rejects(
      h.rpc('runSuggestion', {
        threadId: 'thr_origin',
        sourceKey: sug2.sourceKey,
        fingerprint: sug2.fingerprint,
        commandId: 'aif-implement',
        requestId: randomUUID(),
      }),
      /дочерний агент/i,
    );
    h.threads.delete(childWorker.id);

    // 3. Plan active elsewhere blocks rpc.runSuggestion
    recordActivePlanWorker(db, {
      workerThreadId: 'thr_other_worker',
      parentThreadId: 'thr_other',
      hostId: 'host_test',
      rootKey: normalizeWorkspaceDir(ws.root, false),
      planPath: '.ai-factory/plans/demo.md',
      workerTitle: 'Other Worker',
    });
    h.threads.set(
      'thr_other_worker',
      makeThreadResponse({
        id: 'thr_other_worker',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'active',
        runtime: threadRuntime('active'),
      }),
    );
    const sug3 = await h.rpc('suggestions', { threadId: 'thr_origin' });
    await assert.rejects(
      h.rpc('runSuggestion', {
        threadId: 'thr_origin',
        sourceKey: sug3.sourceKey,
        fingerprint: sug3.fingerprint,
        commandId: 'aif-implement',
        requestId: randomUUID(),
      }),
      /другом чате/i,
    );
    clearActivePlanWorker(db, 'thr_other_worker');
    h.threads.delete('thr_other_worker');

    // 4. message.dispatch records aif_active_plan_workers when a locked /aif-... command is sent on a selected plan
    await h.bb.storage.kv.set('selection:thr_origin', {
      environmentId: 'env_test',
      target: '.ai-factory/plans/demo.md',
      phase: 'plan',
    });
    const dispatchHook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    await dispatchHook(
      makeMessageDispatchHookContext({
        thread: { id: 'thr_origin', parentThreadId: null, status: 'pending' },
        project: { id: 'proj_test' },
        environment: { id: 'env_test', hostId: 'host_test', path: ws.root },
        initiator: 'user',
        input: {
          text: '$aif-implement',
          blocks: [{ type: 'text', text: '$aif-implement', mentions: [] }],
        },
      }),
    );
    const lockedRow = db
      .prepare('SELECT plan_path FROM aif_active_plan_workers WHERE worker_thread_id = ?')
      .get('thr_origin') as { plan_path: string } | undefined;
    assert.equal(lockedRow?.plan_path, '.ai-factory/plans/demo.md');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('C1-03: pre-dispatch read failure never bricks deliveries or sets updating-versions, while threads.send failure marks uncertain', async () => {
  const h = await createAuditHarness();
  try {
    h.snapValue = snapshot({
      configured: false,
      profile: 'none',
      phase: 'unknown',
      target: null,
      candidates: [],
      skills: [],
    });
    const view = await h.rpc('status', { threadId: 'thr_origin', force: true });
    h.setSendError(new Error('transport failed during send'));
    await assert.rejects(
      h.rpc('run', {
        threadId: 'thr_origin',
        target: '',
        phase: 'unknown',
        fingerprint: view.fingerprint,
        actionId: 'basic-install',
        requestId: randomUUID(),
      }),
      /Исход отправки не подтверждён/,
    );
    // updating-versions MUST NOT be written when threads.send failed!
    assert.equal(await h.bb.storage.kv.get('updating-versions:thr_origin'), undefined);
    const deliveries = await h.bb.storage.kv.get<any[]>('deliveries:thr_origin');
    assert.equal(deliveries?.[0]?.state, 'uncertain');
  } finally {
    await h.cleanup();
  }
});

test('C1-04: manual mergeToBase rejects when active child workers or live aif_active_plan_workers exist on checkedRoots', async () => {
  const h = await createAuditHarness();
  try {
    const db = h.bb.storage.database();
    let mergeCalls = 0;
    h.setMergeHook(async () => {
      mergeCalls += 1;
      return {
        ok: true,
        merged: true,
        pushed: false,
        checkedOutBaseBranch: true,
        sourceBranch: 'feature/demo',
        baseBranch: 'main',
        mergeCommitSha: 'abc1234',
        pushError: null,
        error: null,
      };
    });
    h.snapValue = snapshot({
      phase: 'done',
      target: {
        path: '.ai-factory/plans/demo.md',
        title: 'Demo',
        id: 'demo',
        kind: 'full',
        tasks: [{ id: '1', title: '1. Done', done: true }],
      },
      worktree: {
        isGitRepo: true,
        branch: 'feature/demo',
        baseBranch: 'main',
        headSha: 'abc1234',
        aheadOfBase: 1,
        hasUncommitted: false,
        hasTrackedUncommitted: false,
      } as any,
    });
    const card = await h.rpc('status', { threadId: 'thr_origin', phase: 'done', force: true });

    // 1. Live plan worker in another chat blocks manual mergeToBase
    h.threads.set(
      'thr_plan_worker',
      makeThreadResponse({
        id: 'thr_plan_worker',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'active',
        runtime: threadRuntime('active'),
      }),
    );
    recordActivePlanWorker(db, {
      workerThreadId: 'thr_plan_worker',
      parentThreadId: 'thr_other',
      hostId: 'host_test',
      rootKey: '/project',
      planPath: '.ai-factory/plans/other.md',
      workerTitle: 'Active Plan Worker',
    });

    const blockedByPlanWorker = await h.rpc('mergeToBase', {
      threadId: 'thr_origin',
      target: '.ai-factory/plans/demo.md',
      phase: 'done',
      fingerprint: card.fingerprint,
      sourceBranch: 'feature/demo',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(blockedByPlanWorker.ok, false);
    assert.equal(blockedByPlanWorker.merged, false);
    assert.equal(mergeCalls, 0);

    // Mark thr_plan_worker idle -> stale row pruned, now add active child worker on thr_origin
    h.threads.set('thr_plan_worker', {
      ...h.threads.get('thr_plan_worker')!,
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    const freshCard = await h.rpc('status', { threadId: 'thr_origin', phase: 'done', force: true });
    h.threads.set(
      'thr_child_sub',
      makeThreadResponse({
        id: 'thr_child_sub',
        projectId: 'proj_test',
        environmentId: 'env_test',
        parentThreadId: 'thr_origin',
        status: 'active',
        runtime: threadRuntime('active'),
      }),
    );
    const blockedByChild = await h.rpc('mergeToBase', {
      threadId: 'thr_origin',
      target: '.ai-factory/plans/demo.md',
      phase: 'done',
      fingerprint: freshCard.fingerprint,
      sourceBranch: 'feature/demo',
      baseBranch: 'main',
      push: false,
    });
    assert.equal(blockedByChild.ok, false);
    assert.equal(mergeCalls, 0);
  } finally {
    await h.cleanup();
  }
});

test('C1-05: setAifMode disarms armed Handoff bridge and invalidates handoff-sidebar; setWorkflowMode serializes and invalidates handoff scope', async () => {
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({ root: ws.root });
  try {
    await h.rpc('enableHandoff', { threadId: 'thr_origin', previous: null });
    assert.equal((await h.rpc('handoffMode', { threadId: 'thr_origin' })).mode, 'armed');

    const invBefore = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.rpc('setAifMode', { threadId: 'thr_origin', on: true });
    assert.notEqual((await h.rpc('handoffMode', { threadId: 'thr_origin' })).mode, 'armed');
    const tags = h.harness.inspection.experimental_rpcInvalidations.slice(invBefore).flatMap(e => e ?? []);
    assert.ok(tags.includes('handoff-sidebar'));
    assert.ok(tags.includes('thread:thr_origin'));

    await h.rpc('setWorkflowMode', { threadId: 'thr_origin', mode: 'handoff' });
    assert.equal((await h.rpc('handoffMode', { threadId: 'thr_origin' })).mode, 'armed');
    const invBeforeDisarm = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.rpc('setWorkflowMode', { threadId: 'thr_origin', mode: 'aif' });
    assert.notEqual((await h.rpc('handoffMode', { threadId: 'thr_origin' })).mode, 'armed');
    const disarmTags = h.harness.inspection.experimental_rpcInvalidations.slice(invBeforeDisarm).flatMap(e => e ?? []);
    assert.ok(disarmTags.includes('handoff-sidebar'));
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('C1-06..C1-11: draft metadata consumption & cancellation, thread.deleted hygiene, updating-versions invalidateRoot, saveCompletedPlan epoch guard, watch failure cleanup, CLI reset invalidation, and archived recovery cancel', async () => {
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();

    // 1. C1-06: prepareHandoffDraft + cancelHandoffDraft({ projectId }) deletes rows & KV metadata
    const customExplore = { providerId: 'codex', model: 'gpt-explore-custom', reasoningLevel: 'high', serviceTier: null };
    const prevSel = { providerId: 'codex', model: 'gpt-prev', reasoningLevel: 'medium', serviceTier: null };
    const draft1 = await h.rpc('prepareHandoffDraft', {
      projectId: 'proj_test',
      previous: prevSel,
      research: { explore: true, grilling: true, exploreModel: customExplore },
    });
    assert.ok(await h.bb.storage.kv.get(`handoff-draft-meta:${draft1.id}`));
    await h.rpc('cancelHandoffDraft', { projectId: 'proj_test' });
    assert.equal(await h.bb.storage.kv.get(`handoff-draft-meta:${draft1.id}`), undefined);
    const remainingDrafts = db
      .prepare("SELECT COUNT(*) AS cnt FROM aifh_thread_drafts WHERE project_id = 'proj_test' AND status = 'draft'")
      .get() as { cnt: number };
    assert.equal(remainingDrafts.cnt, 0);

    // 2. C1-06: message.dispatch with handoff:draft/<id> consumes meta, seeds handoff-previous, and writes pre-task exploreModel
    const draft2 = await h.rpc('prepareHandoffDraft', {
      projectId: 'proj_test',
      previous: prevSel,
      research: { explore: true, grilling: true, exploreModel: customExplore },
    });
    h.threads.set(
      'thr_from_draft',
      makeThreadResponse({
        id: 'thr_from_draft',
        projectId: 'proj_test',
        environmentId: 'env_test',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }),
    );
    const dispatchHook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    await dispatchHook(
      makeMessageDispatchHookContext({
        thread: { id: 'thr_from_draft', parentThreadId: null, providerId: 'codex', status: 'pending' },
        project: { id: 'proj_test', name: 'Audit Project' },
        environment: { id: 'env_test', hostId: 'host_test', path: ws.root },
        initiator: 'user',
        input: {
          text: '@Handoff build auth',
          blocks: [
            {
              type: 'text',
              text: '@Handoff build auth',
              mentions: [
                {
                  start: 0,
                  end: 8,
                  resource: { kind: 'plugin', pluginId: 'aif-chat', itemId: `handoff:draft/${draft2.id}`, label: 'Handoff' },
                },
              ],
            },
          ],
        },
      }),
    );
    assert.equal(await h.bb.storage.kv.get(`handoff-draft-meta:${draft2.id}`), undefined);
    assert.deepEqual(await h.bb.storage.kv.get('handoff-previous:thr_from_draft'), prevSel);
    const bridgeRow = db
      .prepare('SELECT activation FROM aifh_thread_bridge_state WHERE parent_thread_id = ?')
      .get('thr_from_draft') as { activation: string } | undefined;
    assert.ok(bridgeRow?.activation);
    const storedPreProfile = readStoredProfile(db, 'task', [`thread:thr_from_draft:${bridgeRow!.activation}`]);
    assert.deepEqual(storedPreProfile.exploreModel, customExplore);

    // Link thr_from_draft to thr_origin, then delete thr_from_draft -> C1-06 cleans link, KV, profile, bridge state & invalidates thr_origin
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_from_draft',
      originThreadId: 'thr_origin',
      taskId: 'task_dummy',
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo',
    });
    const invBeforeDelete = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.harness.behavior.emitThreadEvent('thread.deleted', {
      thread: h.threads.get('thr_from_draft')!,
    });
    assert.equal(await h.bb.storage.kv.get('handoff-previous:thr_from_draft'), undefined);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS cnt FROM aifh_thread_links WHERE handoff_thread_id = ?').get('thr_from_draft') as { cnt: number }).cnt,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS cnt FROM aifh_profiles WHERE scope = 'task' AND scope_key LIKE 'thread:thr_from_draft%'").get() as { cnt: number }).cnt,
      0,
    );
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS cnt FROM aifh_thread_bridge_state WHERE parent_thread_id = ?').get('thr_from_draft') as { cnt: number }).cnt,
      0,
    );
    const delTags = h.harness.inspection.experimental_rpcInvalidations.slice(invBeforeDelete).flatMap(e => e ?? []);
    assert.ok(delTags.includes('thread:thr_origin'));
    assert.ok(delTags.includes('handoff-sidebar'));

    // 3. C1-07: thread.idle updating-versions parses [uEnvId, uPath, uHostId] and invalidates SnapshotCache + sibling watchers
    await h.rpc('status', { threadId: 'thr_other', force: true });
    const collectionsBeforeUpdate = h.collections;
    const versionKey = JSON.stringify(['env_test', ws.root, 'host_test', 'codex-app', '']);
    await h.bb.storage.kv.set('updating-versions:thr_origin', { key: versionKey });
    const invBeforeVerIdle = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: h.threads.get('thr_origin')!,
      lastAssistantText: 'Updated CLI',
    });
    const verIdleTags = h.harness.inspection.experimental_rpcInvalidations.slice(invBeforeVerIdle).flatMap(e => e ?? []);
    assert.ok(verIdleTags.includes('thread:thr_other'), 'sibling watcher must be invalidated after updating-versions finishes');
    await h.rpc('status', { threadId: 'thr_other' });
    assert.ok(h.collections > collectionsBeforeUpdate, 'SnapshotCache for root must be invalidated on updating-versions idle');

    // 4. C1-08: saveCompletedPlan skips overwriting selection if threadMergeEpochs bumped during savePlan
    h.snapValue = snapshot({ root: ws.root, configured: false, profile: 'none', target: null, candidates: [], skills: [] });
    h.threadEvents.set('thr_origin', [
      {
        seq: 1,
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: '<proposed_plan>\n# Plan\n- [ ] Step 1\n</proposed_plan>' } },
      },
    ]);
    await h.bb.storage.kv.set('selection:thr_origin', { environmentId: 'env_test', target: 'keep-me.md', phase: 'explore' });
    h.setSavePlanHook(async () => {
      await h.harness.behavior.emitThreadEvent('message.queued', { entry: { threadId: 'thr_origin' } } as any);
      return { path: '.bb/aif-helper/plans/exported.md' };
    });
    await h.rpc('planDocument', { threadId: 'thr_origin', text: '# Plan\n- [ ] Step 1' });
    const selAfterRace = await h.bb.storage.kv.get<any>('selection:thr_origin');
    assert.equal(selAfterRace?.target, 'keep-me.md', 'bumped merge epoch during savePlan must prevent overwriting selection');
    h.setSavePlanHook(null);

    // 5. C1-10: failed host.call('watch') cleans up liveRoots so next subscriber retries watch, and onDispose fires unwatch
    h.setWatchFailCount(1);
    const stopFailWatch = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_origin' } });
    await tick(25);
    assert.equal(h.hostCalls.filter(c => c.method === 'watch').length, 1);
    stopFailWatch();
    const stopOkWatch = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_other' } });
    await tick(25);
    assert.equal(h.hostCalls.filter(c => c.method === 'watch').length, 2, 'second subscriber must retry watch after failed first watch');

    // 6. C1-11: CLI reset invalidates threadTag, and thread.archived cancels active recovery fix child
    const invBeforeCli = h.harness.inspection.experimental_rpcInvalidations.length;
    const resetRes = await h.harness.behavior.runCli(['reset', '--thread', 'thr_origin']);
    assert.equal(resetRes.exitCode, 0);
    const cliTags = h.harness.inspection.experimental_rpcInvalidations.slice(invBeforeCli).flatMap(e => e ?? []);
    assert.ok(cliTags.includes('thread:thr_origin'));

    h.snapValue = snapshot({ root: ws.root });
    const archTaskId = await seedActiveHandoffTask(h, 'thr_origin', ws.root, 'Archive Recovery Task');
    forceTaskState(archTaskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): dirty',
      branchName: 'feature/demo',
      paused: false,
    });
    const fixView = await h.rpc('handoffRecoveryFix', {
      threadId: 'thr_origin',
      taskId: archTaskId,
      revision: readTaskRevision(db, findTaskById(archTaskId)!),
      fixKind: 'commit_dirty',
      targetPaths: ['src/dirty.ts'],
    });
    const recChildId = fixView.recoveryFix.threadId as string;
    await h.harness.behavior.emitThreadEvent('thread.archived', {
      thread: { ...h.threads.get(recChildId)!, archivedAt: Date.now() },
    });
    await tick(20);
    const recState = db.prepare('SELECT state FROM aifh_recovery_fixes WHERE child_thread_id = ?').get(recChildId) as { state: string };
    assert.equal(recState.state, 'cancelled');

    // Dispose while stopOkWatch is still active -> onDispose must fire unwatch!
    await h.harness.lifecycle.dispose();
    stopOkWatch();
    assert.ok(h.hostCalls.some(c => c.method === 'unwatch'), 'bb.onDispose must fire unwatch on active liveRoots');
  } finally {
    unbindDb();
    resetHandoffEnv();
    await ws.cleanup();
  }
});

test('C1-09: Windows backslash paths invalidate SnapshotCache via setAifProjectConfig and normalize appliedDefaultsKey', async () => {
  const winRoot = 'C:\\Users\\Dev\\Project';
  const h = await createAuditHarness({ root: winRoot, hostId: 'host_win', hostOsFamily: 'windows' });
  try {
    await h.rpc('status', { threadId: 'thr_origin' });
    await h.rpc('status', { threadId: 'thr_other' });
    const beforeCols = h.collections;
    const invBefore = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.rpc('setAifProjectConfig', {
      threadId: 'thr_origin',
      patch: { git: { base_branch: 'develop' } },
    });
    const tags = h.harness.inspection.experimental_rpcInvalidations.slice(invBefore).flatMap(e => e ?? []);
    assert.ok(tags.includes('thread:thr_other'), 'sibling watcher on Windows backslash path must be invalidated');
    await h.rpc('status', { threadId: 'thr_other' });
    assert.ok(h.collections > beforeCols, 'SnapshotCache JSON-escaped Windows path must be invalidated');
    assert.ok(
      await h.bb.storage.kv.get('delegation-defaults-applied:host_win:c:/users/dev/project'),
      'appliedDefaultsKey must normalize Windows backslash paths case-insensitively',
    );
  } finally {
    await h.cleanup();
  }
});

test('C2-01 & C2-09: buildHandoffBlockInfo classifies all 8 prefixes, localizeCommitError translates upstream strings while preserving custom hooks, and syncManualReviewAutoReworkTimer recomputes on cycle/delay changes', async () => {
  const ws = await createTempWorkspace();
  const sqlite = new Database(':memory:');
  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  ensureHandoffServerTables(sqlite);
  setHandoffHostClient({
    call: async (method, input) => {
      if (method === 'hwaGitStatus') {
        return { ok: true, value: { isRepo: true, branch: 'feature/demo', headSha: 'abc', dirtyFiles: [] } } as never;
      }
      const handler = (hwaHandlers as unknown as Record<string, (arg: unknown, ctx?: unknown) => unknown>)[method];
      return (await handler(input, {})) as never;
    },
  });
  try {
    const project = createProject({ name: 'C2 Project', rootPath: ws.root });
    assert.ok(project);
    bindProject({
      projectId: project.id,
      hostId: 'host_1',
      rootPath: ws.root,
      pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
      bbProjectId: 'proj_1',
      bbEnvironmentId: 'env_1',
    });
    const task = await createTask({ projectId: project.id, title: 'Block Test', description: 'desc' });
    assert.ok(task);
    const effective = resolveEffectiveSettings({});

    const cases: Array<[string, string]> = [
      ['Verify stage timed out. The working tree may contain partial remediation changes.', 'verify_remediation_failed'],
      ['Request exceeded the model context limit.', 'context_length'],
      ['Request blocked by provider content policy.', 'content_filter'],
      ['Runtime permissions blocked this task. Check profile.', 'permission'],
      ['Runtime stream failed. Task will retry.', 'stream'],
      ['Auto-queue commit left uncommitted changes. Inspect the work tree and retry.', 'dirty_worktree'],
      ['Auto-queue commit changed the task branch. Restore the task branch and retry.', 'branch_drift'],
      ['Watchdog: task stale in implementing for 45m', 'timeout'],
    ];
    for (const [reason, expectedCategory] of cases) {
      forceTaskState(task.id, {
        status: 'blocked_external',
        blockedFromStatus: 'verify',
        blockedReason: reason,
      });
      const block = await buildHandoffBlockInfo({
        task: findTaskById(task.id)!,
        calls: [],
        effective,
        projectRoot: '/repo',
        baseBranch: 'main',
      });
      assert.equal(block.errorCategory, expectedCategory, `Expected ${expectedCategory} for "${reason}"`);
    }

    // localizeCommitError & buildHandoffRunView commit.error
    assert.match(localizeCommitError('Auto-queue commit left uncommitted changes. Inspect the work tree and retry.') ?? '', /незакоммиченные изменения/);
    assert.match(localizeCommitError('Task status changed before the transition could be applied') ?? '', /Статус задачи изменился/);
    assert.match(localizeCommitError('Task not found') ?? '', /Задача не найдена/);
    assert.equal(localizeCommitError('pre-commit hook rejected'), 'pre-commit hook rejected');

    forceTaskState(task.id, {
      status: 'done',
      autoQueueCommitStatus: 'failed',
      autoQueueCommitError: 'Auto-queue commit did not create exactly one commit. Inspect agent logs and retry.',
    });
    const runView = await buildHandoffRunView({
      db: sqlite,
      threadId: 'thr_1',
      bridgeView: {
        mode: 'active',
        taskId: task.id,
        taskStatus: 'done',
        bbProjectId: 'proj_1',
        environmentId: 'env_1',
        hostId: 'host_1',
        rootPath: '/repo',
        autoMode: true,
        plannerMode: 'fast',
        explore: true,
        grilling: true,
        activation: 'act_1',
        intakeId: 'int_1',
        route: 'plan',
        errorText: null,
        grillingTurnHasQuestion: false,
        grillingStallKind: null,
      } as any,
      effective,
      questionText: null,
    });
    assert.match(runView?.commit?.error ?? '', /Автоматический коммит не создал/);

    // C2-09: syncManualReviewAutoReworkTimer recomputes on delay edit and re-entering review
    const t0 = Date.parse('2026-12-17T10:00:00.000Z');
    const c1 = syncManualReviewAutoReworkTimer(sqlite, {
      taskId: task.id,
      parentThreadId: 'thr_1',
      taskUpdatedAt: '2026-12-17T10:00:00.000Z',
      delayMinutes: 5,
      maxRounds: 3,
      eligible: true,
      nowMs: t0,
    });
    assert.equal(c1.autoReworkAt, '2026-12-17T10:05:00.000Z');

    // Editing autoReworkDelayMinutes from 5 -> 15 two minutes later shifts deadline to 10:15:00 (not stuck at 10:05:00)
    const c1Edited = syncManualReviewAutoReworkTimer(sqlite, {
      taskId: task.id,
      parentThreadId: 'thr_1',
      taskUpdatedAt: '2026-12-17T10:00:00.000Z',
      delayMinutes: 15,
      maxRounds: 3,
      eligible: true,
      nowMs: t0 + 2 * 60_000,
    });
    assert.equal(c1Edited.autoReworkAt, '2026-12-17T10:15:00.000Z');

    // Re-entering review 30 minutes later with new taskUpdatedAt recomputes from nowMs + 15m (never 0ms!)
    const tReenter = t0 + 30 * 60_000;
    const c2 = syncManualReviewAutoReworkTimer(sqlite, {
      taskId: task.id,
      parentThreadId: 'thr_1',
      taskUpdatedAt: '2026-12-17T10:30:00.000Z',
      delayMinutes: 15,
      maxRounds: 3,
      eligible: true,
      nowMs: tReenter,
    });
    assert.equal(c2.autoReworkAt, '2026-12-17T10:45:00.000Z');
  } finally {
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    unbindDb();
    sqlite.close();
    await ws.cleanup();
  }
});

test('C2-02, C2-03 & C2-04: auto-rework eligibility, handoffTaskEvent pre-comment validation, orphaned pre-spawn & startup recovery reconciliation, and post-spawn throw cleanup', async () => {
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({
    root: ws.root,
    beforeStart: (startupDb, startupThreads) => {
      ensureHandoffServerTables(startupDb);
      const tIso = new Date().toISOString();
      startupDb.prepare(
        `INSERT INTO aifh_recovery_fixes (
          id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
        ) VALUES ('rf_startup_null', 'task_startup', 'thr_origin', 'commit_dirty', '[]', NULL, 'running', NULL, ?, ?)`,
      ).run(tIso, tIso);
      startupThreads.set(
        'thr_startup_child',
        makeThreadResponse({
          id: 'thr_startup_child',
          projectId: 'proj_test',
          environmentId: 'env_test',
          parentThreadId: 'thr_origin',
          providerId: 'codex',
          status: 'idle',
          runtime: threadRuntime('idle'),
        }),
      );
      startupDb.prepare(
        `INSERT INTO aifh_recovery_fixes (
          id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
        ) VALUES ('rf_startup_settled', 'task_startup', 'thr_origin', 'commit_dirty', '[]', 'thr_startup_child', 'stopping', NULL, ?, ?)`,
      ).run(tIso, tIso);
    },
  });
  try {
    const db = h.bb.storage.database();
    await tick(25);
    assert.equal(
      (db.prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ?').get('rf_startup_null') as { state: string }).state,
      'failed',
      'orphaned pre-spawn recovery fix must be marked failed on plugin startup',
    );
    assert.equal(
      (db.prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ?').get('rf_startup_settled') as { state: string }).state,
      'cancelled',
      'orphaned stopping recovery fix with settled child must reconcile on plugin startup',
    );

    const taskId = await seedActiveHandoffTask(h, 'thr_origin', ws.root);

    // 1. C2-02: isTaskEligibleForManualReviewAutoRework requires human owner, intake.stop_requested !== 1, 0 active calls, 0 active recovery fixes
    forceTaskState(taskId, {
      status: 'review',
      manualReviewRequired: true,
      paused: false,
      executionOwner: 'ai',
    });
    assert.equal(
      isTaskEligibleForManualReviewAutoRework(db, findTaskById(taskId), 'thr_origin', 'active'),
      false,
      'AI-owned review task must not be eligible for auto-rework timer',
    );
    forceTaskState(taskId, { executionOwner: 'human' });
    assert.equal(isTaskEligibleForManualReviewAutoRework(db, findTaskById(taskId), 'thr_origin', 'active'), true);

    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO aifh_recovery_fixes (
        id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
      ) VALUES ('rf_temp', ?, 'thr_origin', 'commit_dirty', '[]', 'thr_c', 'running', NULL, ?, ?)`,
    ).run(taskId, nowIso, nowIso);
    assert.equal(isTaskEligibleForManualReviewAutoRework(db, findTaskById(taskId), 'thr_origin', 'active'), false);
    db.prepare('DELETE FROM aifh_recovery_fixes WHERE id = ?').run('rf_temp');

    // 2. C2-03: Invalid request_verify_rework or disallowed action does NOT insert orphaned task_comments
    const commentsBefore = listTaskComments(taskId).length;
    const revReview = readTaskRevision(db, findTaskById(taskId)!);
    await assert.rejects(
      h.rpc('handoffTaskEvent', {
        threadId: 'thr_origin',
        taskId,
        revision: revReview,
        event: 'request_verify_rework',
        comment: 'Must not be persisted on invalid state!',
      }),
      /только после остановки на этапе Verify/,
    );
    assert.equal(listTaskComments(taskId).length, commentsBefore, 'failed validation must write 0 orphaned comments');

    await assert.rejects(
      h.rpc('handoffTaskEvent', {
        threadId: 'thr_origin',
        taskId,
        revision: revReview,
        event: 'approve_done',
        comment: 'Also must not be persisted!',
      }),
      /недоступно/,
    );
    assert.equal(listTaskComments(taskId).length, commentsBefore);

    // 3. C2-04 (a): Orphaned pre-spawn aifh_recovery_fixes (child_thread_id IS NULL, 0 in-flight attempts) is marked 'failed' by cancelHandoffRecoveryFix
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): dirty',
      branchName: 'feature/demo',
      paused: false,
    });
    db.prepare(
      `INSERT INTO aifh_recovery_fixes (
        id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
      ) VALUES ('rf_orphan_cancel', ?, 'thr_origin', 'commit_dirty', '["src/dirty.ts"]', NULL, 'running', NULL, ?, ?)`,
    ).run(taskId, nowIso, nowIso);
    const revOrphan = readTaskRevision(db, findTaskById(taskId)!);
    await h.rpc('cancelHandoffRecoveryFix', {
      threadId: 'thr_origin',
      taskId,
      revision: revOrphan,
      fixId: 'rf_orphan_cancel',
    });
    const orphanAfterCancel = db
      .prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ?')
      .get('rf_orphan_cancel') as { state: string };
    assert.equal(orphanAfterCancel.state, 'failed');

    // 4. C2-04 (b): Post-restart simulation (persisted running recovery fix with already-idle child_thread_id & empty pendingRecoveryOutcomes) reconciles on handoffStatus!
    h.threads.set(
      'thr_restarted_child',
      makeThreadResponse({
        id: 'thr_restarted_child',
        projectId: 'proj_test',
        environmentId: 'env_test',
        parentThreadId: 'thr_origin',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }),
    );
    h.setDirtyFiles([]);
    db.prepare(
      `INSERT INTO aifh_recovery_fixes (
        id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
      ) VALUES ('rf_post_restart', ?, 'thr_origin', 'commit_dirty', '["src/dirty.ts"]', 'thr_restarted_child', 'running', NULL, ?, ?)`,
    ).run(taskId, nowIso, nowIso);
    await h.rpc('handoffStatus', { threadId: 'thr_origin' });
    const postRestartState = db
      .prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ?')
      .get('rf_post_restart') as { state: string };
    assert.equal(postRestartState.state, 'completed', 'getHandoffStatusView must reconcile settled recovery child even without RAM pendingRecoveryOutcomes');

    // 5. C2-04 (c): Post-spawn SQLite throw inside handoffRecoveryFix stops spawnedThreadIdForCleanup before releasing
    h.setDirtyFiles([{ path: 'src/dirty.ts', staged: false, unstaged: true, untracked: false }]);
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): dirty',
      branchName: 'feature/demo',
      paused: false,
    });
    let stopCalledForLeaked: string | null = null;
    h.harness.sdk.stub('threads.stop', async ({ threadId: tid }: { threadId: string }) => {
      stopCalledForLeaked = tid;
      const t = h.threads.get(tid);
      if (t) h.threads.set(tid, { ...t, status: 'idle', runtime: threadRuntime('idle') });
      return { ok: true as const, status: 'idle' as const, progress: 'complete' as const } as any;
    });
    db.exec(`
      CREATE TRIGGER fail_child_bind BEFORE UPDATE OF child_thread_id ON aifh_recovery_fixes
      WHEN NEW.child_thread_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'simulated post-spawn db failure'); END;
    `);
    await assert.rejects(
      h.rpc('handoffRecoveryFix', {
        threadId: 'thr_origin',
        taskId,
        revision: readTaskRevision(db, findTaskById(taskId)!),
        fixKind: 'commit_dirty',
        targetPaths: ['src/dirty.ts'],
      }),
      /simulated post-spawn db failure/,
    );
    db.exec('DROP TRIGGER IF EXISTS fail_child_bind');
    assert.ok(stopCalledForLeaked, 'handoffRecoveryFix catch must stop already-spawned child thread');

    // 6. C2-04 (d): Orphaned pre-spawn row (child_thread_id IS NULL) does NOT deadlock stopHandoff (confirmExtraTaskWorkStopped marks it failed)
    db.prepare(
      `INSERT INTO aifh_recovery_fixes (
        id, task_id, parent_thread_id, fix_kind, target_paths_json, child_thread_id, state, error_text, created_at, updated_at
      ) VALUES ('rf_orphan_stop', ?, 'thr_origin', 'commit_dirty', '["src/dirty.ts"]', NULL, 'running', NULL, ?, ?)`,
    ).run(taskId, nowIso, nowIso);
    const stoppedMode = await h.rpc('stopHandoff', { threadId: 'thr_origin', toAif: false });
    assert.equal(stoppedMode.mode, 'stopped');
    assert.equal(
      (db.prepare('SELECT state FROM aifh_recovery_fixes WHERE id = ?').get('rf_orphan_stop') as { state: string }).state,
      'failed',
    );
    assert.equal(hasActiveHandoffRunOnCheckout(db, 'host_test', ws.root), false);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('C2-02, C2-03 & C1-10: atomic transaction rollback on handoffTaskExecution/auto-rework failure and historyEpochs/deletedThreads guard on thread.deleted preventing gate resurrection', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const fakeNow = Date.now();
  const ws = await createTempWorkspace();
  const h = await createAuditHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();
    await h.rpc('setHandoffSettings', {
      projectId: 'proj_test',
      scope: 'project',
      patch: { autoReworkDelayMinutes: 1, autoReworkMaxRounds: 3 },
    });
    const taskId = await seedActiveHandoffTask(h, 'thr_origin', ws.root);
    forceTaskState(taskId, {
      status: 'review',
      manualReviewRequired: true,
      paused: false,
      executionOwner: 'human',
    });
    const refreshedBeforeTimer = findTaskById(taskId)!;
    const dueIso = new Date(Date.now() - 60_000).toISOString();
    db.prepare(`
      INSERT INTO aifh_manual_review_timers (
        task_id, parent_thread_id, auto_rounds_used, scheduled_for, cancelled_for_updated_at, review_entered_at, delay_minutes, updated_at
      ) VALUES (?, 'thr_origin', 0, ?, NULL, ?, 1, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        auto_rounds_used = 0,
        scheduled_for = excluded.scheduled_for,
        review_entered_at = excluded.review_entered_at,
        delay_minutes = 1,
        updated_at = excluded.updated_at
    `).run(taskId, dueIso, refreshedBeforeTimer.updatedAt, new Date().toISOString());

    // Block task_executor_history inserts to simulate handoffTaskExecution failure AFTER applyTaskAction inside transaction
    db.exec(`
      CREATE TRIGGER block_handoff_owner_write BEFORE INSERT ON task_executor_history
      BEGIN SELECT RAISE(ABORT, 'simulated ownership handoff failure'); END;
    `);
    const beforeTask = findTaskById(taskId)!;
    const beforeComments = listTaskComments(taskId).length;

    // 1. C2-02: Auto-rework timer tick fails inside commitAutoRework -> rolls back transition, never burns auto_rounds_used, writes 0 comments!
    t.mock.timers.tick(15_000);
    await tick(60);
    const afterFailedAutoRework = findTaskById(taskId)!;
    assert.equal(afterFailedAutoRework.status, 'review', 'C2-02: commitAutoRework must roll back applyTaskAction on handoff failure');
    assert.equal(afterFailedAutoRework.executionOwner, 'human');
    const timerRowAfterFail = db
      .prepare('SELECT auto_rounds_used, scheduled_for FROM aifh_manual_review_timers WHERE task_id = ?')
      .get(taskId) as { auto_rounds_used: number; scheduled_for: string | null };
    assert.equal(timerRowAfterFail.auto_rounds_used, 0, 'C2-02: failed commitAutoRework must NEVER burn auto_rounds_used');
    assert.equal(timerRowAfterFail.scheduled_for, dueIso);
    assert.equal(listTaskComments(taskId).length, beforeComments, 'C2-02: failed commitAutoRework must write 0 orphaned comments');

    // 2. C2-03: Manual handoffTaskEvent request_review_changes also rolls back atomically on handoffTaskExecution failure
    await assert.rejects(
      h.rpc('handoffTaskEvent', {
        threadId: 'thr_origin',
        taskId,
        revision: readTaskRevision(db, beforeTask),
        event: 'request_review_changes',
        comment: 'Must roll back atomically if handoffTaskExecution fails!',
      }),
      /simulated ownership handoff failure/,
    );
    const afterFailedTx = findTaskById(taskId)!;
    assert.equal(afterFailedTx.status, 'review', 'C2-03: applyTaskAction status transition must roll back when handoffTaskExecution fails');
    assert.equal(afterFailedTx.executionOwner, 'human');
    assert.equal(listTaskComments(taskId).length, beforeComments, 'C2-03: createTaskComment must roll back atomically');
    db.exec('DROP TRIGGER IF EXISTS block_handoff_owner_write');

    // 2b. Once trigger is dropped, auto-rework preserves autoReviewState ledger and pins reviewIterationCount to maxReviewIterations - 1 (focused closure pass)
    setTaskFields(taskId, {
      maxReviewIterations: 3,
      reviewIterationCount: 3,
      autoReviewState: {
        strategy: 'closure_first',
        iteration: 3,
        findings: [{ id: 'f_keep_ledger', source: 'code_review', text: 'Preserve open blocker across auto-rework' }],
      },
    });
    t.mock.timers.tick(15_000);
    await tick(60);
    const afterSuccessAutoRework = findTaskById(taskId)!;
    const timerRowAfterSuccess = db
      .prepare('SELECT auto_rounds_used FROM aifh_manual_review_timers WHERE task_id = ?')
      .get(taskId) as { auto_rounds_used: number };
    assert.equal(timerRowAfterSuccess.auto_rounds_used, 1);
    assert.notEqual(afterSuccessAutoRework.status, 'review');
    assert.equal(afterSuccessAutoRework.manualReviewRequired, false);
    assert.equal(afterSuccessAutoRework.reviewIterationCount, 2, 'auto-rework must set reviewIterationCount to maxReviewIterations - 1 for a single closure_first check');
    assert.deepEqual(
      afterSuccessAutoRework.autoReviewState?.findings.map(f => f.id),
      ['f_keep_ledger'],
      'auto-rework must preserve autoReviewState findings ledger instead of wiping it to null',
    );

    // 3. C1-10: In-flight chatChecks load (2nd events.list call inside status) resolving AFTER thread.deleted must NOT resurrect aif_chat_check_history rows
    let eventsCallCount = 0;
    let chatChecksEntered!: () => void;
    const chatChecksEnteredP = new Promise<void>(r => { chatChecksEntered = r; });
    let releaseEvents!: () => void;
    const eventsGate = new Promise<void>(r => { releaseEvents = r; });
    const failGateJson = JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b1', severity: 'error', summary: 'fail' }],
      affected_files: ['.ai-factory/plans/demo.md'],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    });
    const gateEvents = [
      {
        seq: 1,
        createdAt: fakeNow,
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${failGateJson}\n\`\`\`` } },
      },
    ];
    h.threads.set(
      'thr_del_race',
      makeThreadResponse({
        id: 'thr_del_race',
        projectId: 'proj_test',
        environmentId: 'env_test',
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }),
    );
    h.harness.sdk.stub('threads.events.list', async (args: { threadId: string }) => {
      if (args.threadId === 'thr_del_race') {
        eventsCallCount += 1;
        if (eventsCallCount === 2) {
          chatChecksEntered();
          await eventsGate;
        }
        return gateEvents as any;
      }
      return [] as any;
    });
    const statusP = h.rpc('status', { threadId: 'thr_del_race', force: true });
    await chatChecksEnteredP;
    await h.harness.behavior.emitThreadEvent('thread.deleted', {
      thread: h.threads.get('thr_del_race')!,
    });
    releaseEvents();
    await statusP.catch(() => undefined);
    const resurrected = db
      .prepare('SELECT COUNT(*) AS cnt FROM aif_chat_check_history WHERE thread_id = ?')
      .get('thr_del_race') as { cnt: number };
    assert.equal(resurrected.cnt, 0, 'C1-10: bumped historyEpochs & deletedThreads on thread.deleted must prevent resurrecting gate history rows');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('buildHandoffBlockInfo extracts latest validated Verify blockers from trailing json fallback and across retries with earlier reports', async () => {
  const ws = await createTempWorkspace();
  const sqlite = new Database(':memory:');
  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  ensureHandoffServerTables(sqlite);
  setHandoffHostClient({
    call: async (method, input) => {
      const handler = (hwaHandlers as unknown as Record<string, (arg: unknown, ctx?: unknown) => unknown>)[method];
      return (await handler(input, {})) as never;
    },
  });
  try {
    const project = createProject({ name: 'P-Verify-Blockers', rootPath: ws.root });
    assert.ok(project);
    bindProject({
      projectId: project.id,
      hostId: 'host_1',
      rootPath: ws.root,
      pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
      bbProjectId: 'proj_1',
      bbEnvironmentId: 'env_1',
    });
    const task = await createTask({ projectId: project.id, title: 'Verify JSON Blockers', description: 'D' });
    assert.ok(task);
    const effective = resolveEffectiveSettings({});

    // 1. Single trailing ```json Verify FAIL report (no suggested_next)
    const jsonOnlyFail = [
      '## Verification',
      '',
      'Verification found a blocking issue.',
      '',
      '```json',
      JSON.stringify({
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'B1', severity: 'error', file: 'src/auth.ts', summary: 'Missing export in auth.ts' }],
        affected_files: ['src/auth.ts'],
      }),
      '```',
    ].join('\n');

    forceTaskState(task.id, {
      status: 'blocked_external',
      blockedFromStatus: 'verify',
      blockedReason: 'Verify stage returned a blocking gate result. No supported automatic remediation command.',
      reviewComments: jsonOnlyFail,
    });
    const blockSingle = await buildHandoffBlockInfo({
      task: findTaskById(task.id)!,
      calls: [],
      effective,
      projectRoot: '/repo',
      baseBranch: 'main',
    });
    assert.equal(blockSingle.errorCategory, 'verify_blocking_gate');
    assert.deepEqual(blockSingle.gateBlockers, [
      { id: 'B1', severity: 'error', file: 'src/auth.ts', summary: 'Missing export in auth.ts' },
    ]);

    // 2. Retry after an earlier aif-gate-result report with different blockers -> latest trailing json wins
    const retryAfterExplicit = [
      '## Verification',
      '',
      'Earlier failed attempt.',
      '',
      '```aif-gate-result',
      JSON.stringify({
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'B0', severity: 'error', file: 'src/old.ts', summary: 'Stale blocker from attempt 1' }],
        suggested_next: { command: '/aif-fix', reason: 'Fix B0' },
      }),
      '```',
      '',
      '## Verify remediation 1',
      '',
      'Fixed B0.',
      '',
      jsonOnlyFail,
    ].join('\n');

    forceTaskState(task.id, {
      reviewComments: retryAfterExplicit,
    });
    const blockRetryJson = await buildHandoffBlockInfo({
      task: findTaskById(task.id)!,
      calls: [],
      effective,
      projectRoot: '/repo',
      baseBranch: 'main',
    });
    assert.equal(blockRetryJson.errorCategory, 'verify_blocking_gate');
    assert.deepEqual(blockRetryJson.gateBlockers, [
      { id: 'B1', severity: 'error', file: 'src/auth.ts', summary: 'Missing export in auth.ts' },
    ]);

    // 3. Retry after an earlier trailing json report -> latest explicit aif-gate-result wins
    const retryToExplicit = [
      jsonOnlyFail,
      '',
      '## Verification',
      '',
      'Retry found a new explicit blocker.',
      '',
      '```aif-gate-result',
      JSON.stringify({
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'B2', severity: 'error', file: 'src/new.ts', summary: 'Latest explicit blocker' }],
      }),
      '```',
    ].join('\n');

    forceTaskState(task.id, {
      reviewComments: retryToExplicit,
    });
    const blockRetryExplicit = await buildHandoffBlockInfo({
      task: findTaskById(task.id)!,
      calls: [],
      effective,
      projectRoot: '/repo',
      baseBranch: 'main',
    });
    assert.equal(blockRetryExplicit.errorCategory, 'verify_blocking_gate');
    assert.deepEqual(blockRetryExplicit.gateBlockers, [
      { id: 'B2', severity: 'error', file: 'src/new.ts', summary: 'Latest explicit blocker' },
    ]);

    // 4. Mixed string + object blockers in latest trailing json report reuse gate.ts string normalization
    const mixedBlockersJson = [
      '## Verification',
      '',
      'Mixed blockers report.',
      '',
      '```json',
      JSON.stringify({
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [
          'B1: broken',
          'B2',
          'Unhandled edge case in parser',
          { id: 'B4', severity: 'warning', file: 'src/parser.ts', summary: 'Structured object blocker' },
        ],
        affected_files: ['src/parser.ts'],
      }),
      '```',
    ].join('\n');

    forceTaskState(task.id, {
      reviewComments: `${retryToExplicit}\n\n${mixedBlockersJson}`,
    });
    const blockMixed = await buildHandoffBlockInfo({
      task: findTaskById(task.id)!,
      calls: [],
      effective,
      projectRoot: '/repo',
      baseBranch: 'main',
    });
    assert.equal(blockMixed.errorCategory, 'verify_blocking_gate');
    assert.deepEqual(blockMixed.gateBlockers, [
      { id: 'B1', severity: 'error', file: null, summary: 'broken' },
      { id: 'B2', severity: 'error', file: null, summary: 'B2' },
      { id: 'blocker-3', severity: 'error', file: null, summary: 'Unhandled edge case in parser' },
      { id: 'B4', severity: 'warning', file: 'src/parser.ts', summary: 'Structured object blocker' },
    ]);
  } finally {
    setHandoffHostClient(null);
    sqlite.close();
    await ws.cleanup();
  }
});
