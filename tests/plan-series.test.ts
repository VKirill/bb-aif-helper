import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { rpcContract, type HandoffModeView } from '../src/contract.ts';
import { DEFAULT_AIF_PROJECT_CONFIG } from '../src/project/aif-config.ts';
import { DEFAULT_HANDOFF_SETTINGS, DEFAULT_PROJECT_GIT, handoffSettingsViewSchema } from '../src/handoff/handoff-settings.ts';
import { handoffRunViewSchema, type HandoffRunView, type Snapshot } from '../src/model.ts';
import { parsePlanPartDescriptor, resolvePlanSeries, type PlanSeriesCandidate } from '../src/plans/plan-series.ts';
import { getPlanSeriesQueue } from '../src/handoff/handoff-server-bridge.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { createProject, createTask, findTaskById, handoffTaskExecution, setTaskFields, transitionTaskStatus, withTaskAttempt } from '../lib/handoff-core/data/index.ts';
import { notifyTaskBroadcast } from '../lib/handoff-core/agent/notifier.ts';
import type { TaskStatus } from '../lib/handoff-core/shared/types.ts';
import { createRuntimeCall, getRuntimeCallById, updateRuntimeCall } from '../lib/handoff-core/seam/call-journal.ts';
import { bindProject, initHandoffCoreDb } from '../lib/handoff-core/seam/bindings.ts';
import { startHandoffCore } from '../lib/handoff-core/seam/engine.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { setHandoffHostClient } from '../lib/handoff-core/seam/host-client.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import Database from 'better-sqlite3';
import { snapshot, threadRuntime, threadScope } from './fixtures.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of [
  'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node',
  'MutationObserver', 'getComputedStyle', 'CustomEvent', 'Event', 'NodeFilter', 'HTMLInputElement',
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  configurable: true,
  value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
});
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  configurable: true,
  value: (id: number) => clearTimeout(id),
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});

const { loadPluginApp, renderSlot: baseRenderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const { fireEvent, waitFor } = await import('@testing-library/react');
const app = await loadPluginApp(() => import('../src/app.tsx'));

const renderSlot: typeof baseRenderSlot = (registration, props, options) =>
  baseRenderSlot(registration, props, {
    ...options,
    experimental_rpcContract: rpcContract,
    rpc: { cardVisibility: () => ({ state: 'current' }), ...options?.rpc },
  });

const waitUntil = async (fn: () => boolean | Promise<boolean>, timeoutMs = 2500) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise<void>(r => setTimeout(r, 20));
  }
  assert.ok(await fn(), 'Condition did not become true within timeout');
};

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

async function createSeriesWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aif-plan-series-'));
  await fs.mkdir(path.join(root, '.ai-factory', 'plans'), { recursive: true });
  for (const skill of ['aif-plan', 'aif-implement', 'aif-verify', 'aif-review', 'aif-security-checklist', 'aif-explore']) {
    const dir = path.join(root, '.ai-factory', 'skill-context', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill}\n\nStub skill.\n`);
  }
  await fs.writeFile(
    path.join(root, '.ai-factory.json'),
    JSON.stringify({ version: '2.24.0', agents: [{ id: 'codex', skillsDir: '.codex/skills', installedSkills: [] }] }, null, 2),
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'config.yaml'),
    [
      'workflow:',
      '  verify_mode: strict',
      'git:',
      '  enabled: true',
      '  base_branch: main',
      '  create_branches: false',
      '  branch_prefix: feature/',
      '  skip_push_after_commit: false',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'plans', 'ovh-clean-prod-part1-repo-ci.md'),
    '# Part 1: Repo & CI\n\n- [x] Task 1: Done\n',
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'plans', 'ovh-clean-prod-part2-db-deploy.md'),
    '# Part 2: DB & Deploy\n\n- [ ] Task 1: Setup DB\n- [ ] Task 2: Deploy\n',
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'plans', 'ovh-clean-prod-part3-cutover-cleanup.md'),
    '# Part 3: Cutover & Cleanup\n\n- [ ] Task 1: Switch Angie\n',
  );
  return { root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

async function createSeriesServerHarness(root: string, snapOverride?: Snapshot) {
  resetHandoffEnv();
  const hostId = 'host_series';
  let snapValue = snapOverride ?? snapshot({ root });
  snapValue.actions = workflowActions(snapValue);

  let spawnSeq = 0;
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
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

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }: { method: string; input: any }) => {
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'collect') {
        const clone = structuredClone(snapValue);
        clone.root = input.root ?? clone.root;
        if (input.target) {
          const found = clone.candidates.find(c => c.path === input.target);
          if (found && clone.target) {
            clone.target.path = found.path;
            clone.target.title = found.title;
            clone.target.kind = found.kind as any;
          }
        }
        clone.actions = workflowActions(clone);
        return clone;
      }
      if (method === 'delegation' || method === 'setDelegation') {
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
      if (method === 'readAifConfig' || method === 'writeAifConfig') {
        return {
          exists: true,
          configured: true,
          trackedInGit: true,
          gitIgnored: false,
          untouchedDefault: false,
          config: structuredClone(DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      if (method in hwaHandlers) {
        if (method === 'hwaGitStatus') {
          return { ok: true, value: { isRepo: true, branch: 'main', headSha: 'abc1234', dirtyFiles: [] } };
        }
        if (method === 'hwaAssertWorkingTreeClean') return { ok: true, value: null };
        if (method === 'hwaAssertCurrentBranch') return { ok: true, value: null };
        if (method === 'hwaGetCurrentBranch') return { ok: true, value: 'main' };
        if (method === 'hwaProjectSupportsTaskWorktrees') return { ok: true, value: false };
        if (method === 'hwaProjectUsesSharedBranchIsolation') return { ok: true, value: false };
        return await (hwaHandlers as unknown as Record<string, (i: any, ctx: unknown) => Promise<unknown>>)[method]!(input, {});
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    },
  });

  h.harness.sdk.stub('hosts.get', async ({ hostId: hid }: { hostId: string }) => ({
    id: hid,
    name: hid,
    status: 'online',
    os: { family: 'linux' },
  }) as any);
  h.harness.sdk.stub('projects.get', async () => ({
    id: 'proj_test',
    kind: 'standard',
    name: 'SelfyStudio',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [{ id: 'src_1', projectId: 'proj_test', hostId, path: root, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }) as any);
  h.harness.sdk.stub('projects.commands', async () => ({ commands: [] }) as any);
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
      composerActions: [{ kind: 'skills', trigger: '$' }],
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
  h.harness.sdk.stub('threads.list', async (args: { parentThreadId?: string; archived?: boolean }) => {
    return [...threads.values()].filter(t => {
      if (args.parentThreadId !== undefined && t.parentThreadId !== args.parentThreadId) return false;
      const isArch = t.archivedAt !== null && t.archivedAt !== undefined;
      if (args.archived === false && isArch) return false;
      if (args.archived === true && !isArch) return false;
      return true;
    });
  });
  h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => [] as any);
  h.harness.sdk.stub('threads.events.list', async () => [] as any);
  h.harness.sdk.stub('threads.output', async () => ({ output: null }));
  h.harness.sdk.stub('threads.send', async () => ({}) as any);
  h.harness.sdk.stub('threads.stop', async ({ threadId }: { threadId: string }) => {
    const existing = threads.get(threadId);
    if (existing) {
      threads.set(threadId, { ...existing, status: 'idle', runtime: threadRuntime('idle') });
    }
    return { ok: true as const, status: 'idle' as const, progress: 'complete' as const } as any;
  });
  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    spawnSeq += 1;
    const id = `thr_hoff_${spawnSeq}`;
    const child = makeThreadResponse({
      id,
      title: args.title ?? id,
      projectId: args.projectId ?? 'proj_test',
      sectionId: args.sectionId ?? null,
      environmentId: args.environment?.environmentId ?? 'env_test',
      parentThreadId: args.parentThreadId ?? null,
      providerId: args.providerId ?? 'codex',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    threads.set(id, child);
    return child;
  });

  await plugin(h.bb);
  return {
    ...h,
    threads,
    rpc: <T = any>(name: string, input: unknown) =>
      h.harness.behavior.callRpc(name as any, input as any) as Promise<T>,
  };
}

test('resolvePlanSeries recognizes SelfyStudio Part 1 -> Part 2 -> Part 3 and ignores unrelated old plans', () => {
  const candidates: PlanSeriesCandidate[] = [
    {
      path: '.ai-factory/plans/cf-saas-admin.md',
      title: 'CF SaaS Admin',
      kind: 'full',
      progress: { completed: 0, total: 8, verified: false },
    },
    {
      path: '.ai-factory/plans/cf-saas-auth.md',
      title: 'CF SaaS Auth',
      kind: 'full',
      progress: { completed: 0, total: 6, verified: false },
    },
    {
      path: '.ai-factory/plans/ovh-clean-prod-part1-repo-ci.md',
      title: 'Part 1: Repo & CI',
      kind: 'full',
      progress: { completed: 20, total: 20, verified: true },
    },
    {
      path: '.ai-factory/plans/ovh-clean-prod-part2-db-deploy.md',
      title: 'Part 2: DB & Deploy',
      kind: 'full',
      progress: { completed: 0, total: 5, verified: false },
    },
    {
      path: '.ai-factory/plans/ovh-clean-prod-part3-cutover-cleanup.md',
      title: 'Part 3: Cutover & Cleanup',
      kind: 'full',
      progress: { completed: 0, total: 4, verified: false },
    },
  ];

  // Unrelated plan -> null
  assert.equal(resolvePlanSeries('.ai-factory/plans/cf-saas-admin.md', candidates), null);

  // Part 2 selected when Part 1 is already 20/20 done -> queues [Part 2, Part 3]
  const fromPart2 = resolvePlanSeries('.ai-factory/plans/ovh-clean-prod-part2-db-deploy.md', candidates);
  assert.ok(fromPart2);
  assert.equal(fromPart2.seriesTotalCount, 3);
  assert.equal(fromPart2.selectedPartNumber, 2);
  assert.deepEqual(
    fromPart2.runnableParts.map(p => p.path),
    [
      '.ai-factory/plans/ovh-clean-prod-part2-db-deploy.md',
      '.ai-factory/plans/ovh-clean-prod-part3-cutover-cleanup.md',
    ],
  );

  // Part 3 alone at the tail -> only 1 remaining part, so not a multi-part queue
  assert.equal(resolvePlanSeries('.ai-factory/plans/ovh-clean-prod-part3-cutover-cleanup.md', candidates), null);

  // All 3 parts open from Part 1 -> queues [Part 1, Part 2, Part 3]
  const allOpen = candidates.map(c =>
    c.path.includes('part1') ? { ...c, progress: { completed: 0, total: 20, verified: false } } : c,
  );
  const fromPart1 = resolvePlanSeries('.ai-factory/plans/ovh-clean-prod-part1-repo-ci.md', allOpen);
  assert.ok(fromPart1);
  assert.deepEqual(fromPart1.runnableParts.map(p => p.partNumber), [1, 2, 3]);

  // Duplicate part numbers fail closed
  const ambiguous: PlanSeriesCandidate[] = [
    ...allOpen,
    {
      path: '.ai-factory/plans/ovh-clean-prod-part2-alt.md',
      title: 'Part 2 Alt',
      kind: 'full',
      progress: { completed: 0, total: 3, verified: false },
    },
  ];
  assert.equal(resolvePlanSeries('.ai-factory/plans/ovh-clean-prod-part1-repo-ci.md', ambiguous), null);

  // Token variations (`phase-2`, `stage3`, `часть-1`)
  assert.equal(parsePlanPartDescriptor('.ai-factory/plans/billing-phase-2-api.md')?.partNumber, 2);
  assert.equal(parsePlanPartDescriptor('.ai-factory/plans/migration-stage3.md')?.partNumber, 3);
  assert.equal(parsePlanPartDescriptor('.ai-factory/plans/рефактор-часть-1.md')?.partNumber, 1);
});

test('a series respects the RPC limit after skipping completed parts and identifies the next launch', () => {
  const plans = Array.from({ length: 32 }, (_, i) => ({
    path: `.ai-factory/plans/billing-part${i + 1}.md`, title: `Part ${i + 1}`, kind: 'full', closed: i === 1,
  }));
  const series = resolvePlanSeries(plans[0].path, plans);
  assert.ok(series);
  assert.equal(series.runnableParts.length, 30);
  assert.equal(series.runnableParts.at(-1)?.partNumber, 31);
  assert.deepEqual(series.deferredParts.map(p => p.partNumber), [32]);
  const launch = (parts: typeof series.runnableParts) => rpcContract.handoffLaunchPlan.input.safeParse({
    threadId: 'thr_local', planPath: plans[0].path, planKind: 'full',
    queuePlans: parts.map(p => ({ planPath: p.path, planTitle: p.title, partNumber: p.partNumber })),
  });
  assert.ok(launch(series.runnableParts).success);
  assert.equal(launch([...series.runnableParts, ...series.deferredParts]).success, false);
  assert.deepEqual(resolvePlanSeries(plans[0].path, plans.slice(0, -1))?.deferredParts, []);
});

test('server handoffLaunchPlan locks queued parts, auto-advances Part 2 -> Part 3 on completion, and halts on stopHandoff', async () => {
  const ws = await createSeriesWorkspace();
  const part2Path = '.ai-factory/plans/ovh-clean-prod-part2-db-deploy.md';
  const part3Path = '.ai-factory/plans/ovh-clean-prod-part3-cutover-cleanup.md';
  const snap = snapshot({
    root: ws.root,
    candidates: [
      { path: part2Path, title: 'Part 2: DB & Deploy', kind: 'full', progress: { completed: 0, total: 2, verified: false } },
      { path: part3Path, title: 'Part 3: Cutover & Cleanup', kind: 'full', progress: { completed: 0, total: 1, verified: false } },
    ],
    target: {
      id: 'ovh-clean-prod-part2-db-deploy',
      path: part2Path,
      title: 'Part 2: DB & Deploy',
      kind: 'full',
      tasks: [{ id: '1', title: 'Setup DB', done: false }],
    },
  });

  const h = await createSeriesServerHarness(ws.root, snap);
  try {
    const launched = await h.rpc('handoffLaunchPlan', {
      threadId: 'thr_origin',
      planPath: part2Path,
      planTitle: 'Part 2: DB & Deploy',
      planKind: 'full',
      verifyOnly: false,
      queuePlans: [
        { planPath: part2Path, planTitle: 'Part 2: DB & Deploy', partNumber: 2 },
        { planPath: part3Path, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3 },
      ],
    });
    assert.equal(launched.queuedCount, 2);
    const handoffThreadId = launched.threadId;
    assert.match(h.threads.get(handoffThreadId)?.title ?? '', /HOFF · Серия \(2 ч\.\)/);

    const view1 = await h.rpc('handoffStatus', { threadId: handoffThreadId });
    assert.ok(view1);
    assert.equal(view1.planPath, part2Path);
    assert.deepEqual(view1.series, {
      currentIndex: 0,
      totalCount: 2,
      state: 'active',
      items: [
        { planPath: part2Path, planTitle: 'Part 2: DB & Deploy', partNumber: 2, status: 'active' },
        { planPath: part3Path, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3, status: 'queued' },
      ],
    });

    // While Part 2 is active, another chat inspecting Part 3 sees it locked by this Handoff series!
    const otherStatus = await h.rpc('status', {
      threadId: 'thr_other',
      target: part3Path,
      phase: 'unknown',
    });
    assert.equal(otherStatus.planActiveElsewhere?.threadId, handoffThreadId);

    // Simulate Part 2 finishing with auto-commit (`committed`) INSIDE coordinator `withTaskAttempt` AsyncLocalStorage!
    forceTaskState(launched.taskId, {
      status: 'done',
      executionOwner: 'human',
      autoQueueCommitStatus: 'committed',
    });
    setTaskFields(launched.taskId, { stageAttemptId: 'attempt_part2_live' });
    await withTaskAttempt(
      {
        taskId: launched.taskId,
        attemptId: 'attempt_part2_live',
        coordinatorId: 'coord_live',
        ownershipRevision: findTaskById(launched.taskId)?.ownershipRevision ?? 0,
      },
      async () => {
        await notifyTaskBroadcast(launched.taskId, 'task:moved', { toStatus: 'done' });
      },
    );

    await waitUntil(async () => {
      const next = await h.rpc('handoffStatus', { threadId: handoffThreadId });
      return next?.planPath === part3Path && next.series?.currentIndex === 1;
    });

    const view2 = await h.rpc('handoffStatus', { threadId: handoffThreadId });
    assert.ok(view2);
    assert.notEqual(view2.id, launched.taskId);
    assert.equal(view2.planPath, part3Path);
    assert.equal(findTaskById(launched.taskId)?.status, 'verified');
    assert.deepEqual(view2.series, {
      currentIndex: 1,
      totalCount: 2,
      state: 'active',
      items: [
        { planPath: part2Path, planTitle: 'Part 2: DB & Deploy', partNumber: 2, status: 'completed' },
        { planPath: part3Path, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3, status: 'active' },
      ],
    });

    // Finish Part 3 -> series marks `completed` and leaves Part 3 visible!
    forceTaskState(view2.id, {
      status: 'done',
      executionOwner: 'human',
      autoQueueCommitStatus: 'committed',
    });
    const view2Done = await h.rpc('handoffStatus', { threadId: handoffThreadId });
    await h.rpc('handoffTaskEvent', {
      threadId: handoffThreadId,
      taskId: view2.id,
      revision: view2Done.revision,
      event: 'approve_done',
    });

    const viewDone = await h.rpc('handoffStatus', { threadId: handoffThreadId });
    assert.ok(viewDone);
    assert.equal(viewDone.series?.state, 'completed');
    assert.deepEqual(viewDone.series?.items.map((i: any) => i.status), ['completed', 'completed']);

    // Starting a fresh Handoff cycle (`forceNew: true`) in the same chat clears stale series state
    await h.rpc('enableHandoff', { threadId: handoffThreadId, previous: null, forceNew: true });
    assert.equal(
      getPlanSeriesQueue(h.bb.storage.database(), handoffThreadId),
      null,
      'enableHandoff(forceNew) must delete stale plan series queue row',
    );

    // Test stopHandoff halting an active series on Part 2 so Part 3 never starts
    const launched2 = await h.rpc('handoffLaunchPlan', {
      threadId: 'thr_origin',
      planPath: part2Path,
      planTitle: 'Part 2: DB & Deploy',
      planKind: 'full',
      verifyOnly: false,
      queuePlans: [
        { planPath: part2Path, planTitle: 'Part 2: DB & Deploy', partNumber: 2 },
        { planPath: part3Path, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3 },
      ],
    });
    await h.rpc('stopHandoff', { threadId: launched2.threadId, toAif: false });
    const stoppedOther = await h.rpc('status', {
      threadId: 'thr_other',
      target: part3Path,
      phase: 'unknown',
    });
    assert.equal(stoppedOther.planActiveElsewhere ?? null, null);

    // Test missing/deleted next plan file during advance stops series queue and releases lock
    const part4Path = '.ai-factory/plans/ovh-clean-prod-part4-smoke.md';
    await fs.writeFile(path.join(ws.root, part4Path), '# Part 4: Smoke\n\n- [ ] Task 1\n');
    const launched3 = await h.rpc('handoffLaunchPlan', {
      threadId: 'thr_origin',
      planPath: part2Path,
      planTitle: 'Part 2: DB & Deploy',
      planKind: 'full',
      verifyOnly: false,
      queuePlans: [
        { planPath: part2Path, planTitle: 'Part 2: DB & Deploy', partNumber: 2 },
        { planPath: part3Path, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3 },
        { planPath: part4Path, planTitle: 'Part 4: Smoke', partNumber: 4 },
      ],
    });
    // Remove Part 3 file before Part 2 finishes
    await fs.unlink(path.join(ws.root, part3Path));
    forceTaskState(launched3.taskId, {
      status: 'done',
      executionOwner: 'human',
      autoQueueCommitStatus: 'committed',
    });
    const view3Done = await h.rpc('handoffStatus', { threadId: launched3.threadId });
    await h.rpc('handoffTaskEvent', {
      threadId: launched3.threadId,
      taskId: launched3.taskId,
      revision: view3Done.revision,
      event: 'approve_done',
    });
    await waitUntil(async () => {
      const q = getPlanSeriesQueue(h.bb.storage.database(), launched3.threadId);
      return q?.state === 'stopped';
    });
    const part4Unlocked = await h.rpc('status', {
      threadId: 'thr_other',
      target: part4Path,
      phase: 'unknown',
    });
    assert.equal(
      part4Unlocked.planActiveElsewhere ?? null,
      null,
      'remaining queued parts must be unlocked when series halts on missing plan file',
    );
  } finally {
    await h.harness.lifecycle.dispose();
    unbindDb();
    resetHandoffEnv();
    await ws.cleanup();
  }
});

test('UI renders positive GitHub push toggle, multi-part series launch split button, and Часть X/Y badge in HandoffRunCard', async () => {
  // 1. Positive GitHub push toggle in AI Factory Settings
  const configPatches: any[] = [];
  let skipPush = false;
  const workflowTab = app.tabs.find(t => t.id === 'workflow')!;
  const tabSlot = renderSlot(
    workflowTab,
    { threadId: 'thr_1', projectId: 'proj_test', environmentId: 'env_1' } as any,
    {
      rpc: {
        status: () => snapshot(),
        delegation: () => ({
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: true,
          foreign: null,
          error: null,
          providers: [],
          children: [],
          checkerToggle: { verify: true, review: true },
        }),
        handoffSettings: () =>
          handoffSettingsViewSchema.parse({
            scope: 'project',
            projectId: 'proj_test',
            threadId: 'thr_1',
            taskId: null,
            effective: DEFAULT_HANDOFF_SETTINGS,
            overrides: {},
            inherited: DEFAULT_HANDOFF_SETTINGS,
            inheritedGit: { ...DEFAULT_PROJECT_GIT, skipPushAfterCommit: skipPush },
            projectConfigTrackedInGit: true,
            projectConfigGitIgnored: false,
            activeHandoffLock: false,
            providers: [],
          }),
        aifProjectConfig: () => ({
          exists: true,
          configured: true,
          trackedInGit: true,
          gitIgnored: false,
          untouchedDefault: false,
          activeHandoffLock: false,
          config: {
            ...DEFAULT_AIF_PROJECT_CONFIG,
            git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, skip_push_after_commit: skipPush },
          },
          error: null,
        }),
        setAifProjectConfig: (input: any) => {
          configPatches.push(input.patch);
          if (typeof input.patch?.git?.skip_push_after_commit === 'boolean') {
            skipPush = input.patch.git.skip_push_after_commit;
          }
          return {
            exists: true,
            configured: true,
            trackedInGit: true,
            gitIgnored: false,
            untouchedDefault: false,
            activeHandoffLock: false,
            config: {
              ...DEFAULT_AIF_PROJECT_CONFIG,
              git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, skip_push_after_commit: skipPush },
            },
            error: null,
          };
        },
        handoffDefaults: () => ({
          savedAt: null,
          handoff: null,
          config: null,
          providers: [],
        }),
        workflowMode: () => ({
          projectId: 'proj_test',
          mode: 'aif',
          scopeKey: 'project:proj_test',
          scopeLevel: 'project',
          scopeLabel: 'demo',
          inherited: false,
          projectMode: 'aif',
        }),
        chipScoring: () => ({ enabled: true, mode: 'local', source: 'default', model: null }),
        handoffCheckoutBlockers: () => ({ blockers: [] }),
      },
    },
  );
  try {
    fireEvent.click(await tabSlot.findByRole('tab', { name: /Настройки/ }));
    const gitGroupBtn = await tabSlot.findByRole('button', { name: /Git проекта.*отправка в GitHub вкл/ });
    fireEvent.click(gitGroupBtn);
    const pushCheckbox = (await tabSlot.findByRole('checkbox', {
      name: /Отправлять коммиты в GitHub \(git push\)/,
    })) as HTMLInputElement;
    assert.equal(pushCheckbox.checked, true);
    assert.equal(tabSlot.queryByText(/Не предлагать push/), null);
    fireEvent.click(pushCheckbox);
    await waitFor(() => {
      assert.deepEqual(configPatches, [{ git: { skip_push_after_commit: true } }]);
    });
  } finally {
    tabSlot.lifecycle.unmount();
  }

  // 2. WorkflowCard multi-part series launch button (series vs single)
  const part2 = '.ai-factory/plans/ovh-clean-prod-part2-db-deploy.md';
  const part3 = '.ai-factory/plans/ovh-clean-prod-part3-cutover-cleanup.md';
  let seriesSnap = snapshot({
    target: {
      id: 'ovh-clean-prod-part2-db-deploy',
      path: part2,
      title: 'Part 2: DB & Deploy',
      kind: 'full',
      tasks: [{ id: '1', title: 'Task 1', done: false }],
    },
    candidates: [
      {
        path: '.ai-factory/plans/ovh-clean-prod-part1-repo-ci.md',
        title: 'Part 1: Repo & CI',
        kind: 'full',
        progress: { completed: 20, total: 20, verified: true },
      },
      {
        path: part2,
        title: 'Part 2: DB & Deploy',
        kind: 'full',
        progress: { completed: 0, total: 5, verified: false },
      },
      {
        path: part3,
        title: 'Part 3: Cutover & Cleanup',
        kind: 'full',
        progress: { completed: 0, total: 4, verified: false },
      },
    ],
  });
  seriesSnap.actions = workflowActions(seriesSnap);
  const launchCalls: any[] = [];
  const cardId = '11111111-1111-4111-8111-111111111111';
  const cardSlot = renderSlot(
    app.messageDirectives[0],
    {
      attributes: { phase: 'plan', card: cardId },
      source: `::aif-chat{phase="plan" card="${cardId}"}`,
      message: { id: 'msg_1', threadId: 'thr_1', turnId: 'turn_1', projectId: 'proj_test' },
      openWorkspaceFile: null,
    } as any,
    {
      rpc: {
        status: () => seriesSnap,
        delegation: () => ({
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: true,
          foreign: null,
          error: null,
          providers: [],
          children: [],
          checkerToggle: { verify: true, review: true },
        }),
        handoffCheckoutBlockers: () => ({ blockers: [] }),
        handoffLaunchPlan: (input: any) => {
          launchCalls.push(input);
          return { threadId: 'thr_hoff_new', taskId: 'task_1', status: 'plan_ready', queuedCount: input.queuePlans?.length };
        },
      },
    },
  );
  try {
    const seriesBtn = await cardSlot.findByRole('button', { name: /Запустить серию \(2 ч\.\) в Handoff/ });
    fireEvent.click(seriesBtn);
    await waitFor(() => assert.equal(launchCalls.length, 1));
    assert.deepEqual(launchCalls[0].queuePlans, [
      { planPath: part2, planTitle: 'Part 2: DB & Deploy', partNumber: 2 },
      { planPath: part3, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3 },
    ]);

    const chevron = cardSlot.getByRole('button', { name: 'Выбрать объём запуска Handoff' });
    fireEvent.click(chevron);
    const singleItem = await waitFor(() =>
      document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Только выбранную часть"]')!,
    );
    assert.ok(singleItem);
    fireEvent.click(singleItem);
    await waitFor(() => assert.equal(launchCalls.length, 2));
    assert.equal(launchCalls[1].queuePlans, undefined);

    const extra = Array.from({ length: 29 }, (_, i) => ({
      path: `.ai-factory/plans/ovh-clean-prod-part${i + 4}.md`, title: `Part ${i + 4}`, kind: 'full',
    }));
    seriesSnap = { ...seriesSnap, candidates: [...seriesSnap.candidates, ...extra] };
    await cardSlot.behavior.experimental_invalidateRpc(['thread:thr_1']);
    const batch = await cardSlot.findByRole('button', { name: 'Запустить 30 из 31 ч. в Handoff' });
    fireEvent.click(cardSlot.getByRole('button', { name: 'Выбрать объём запуска Handoff' }));
    await waitFor(() => assert.match(document.body.textContent ?? '', /Следующий запуск с части № 32/));
    fireEvent.click(cardSlot.getByRole('button', { name: 'Выбрать объём запуска Handoff' }));
    fireEvent.click(batch);
    await waitFor(() => assert.equal(launchCalls.length, 3));
    assert.equal(launchCalls[2].queuePlans.length, 30);
    assert.equal(launchCalls[2].queuePlans.at(-1).partNumber, 31);
  } finally {
    cardSlot.lifecycle.unmount();
  }

  // 3. HandoffRunCard header `Часть 1/2` pill and `Данные запуска` ordered series list
  const runBanner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const modeView: HandoffModeView = {
    mode: 'active',
    activation: 'act_1',
    interview: false,
    research: null,
    reason: null,
    planner: null,
    previous: null,
    localAif: null,
  };
  const runView: HandoffRunView = handoffRunViewSchema.parse({
    id: 'task_part2',
    threadId: 'thr_hoff_1',
    projectId: 'proj_test',
    environmentId: 'env_1',
    hostId: 'host_1',
    status: 'implementing',
    revision: 1,
    stopping: false,
    autoMode: true,
    isFix: false,
    plannerMode: 'full',
    planPath: part2,
    branchName: null,
    baseBranch: 'main',
    reworkRequested: false,
    runPlanImprove: true,
    runPostVerify: true,
    skipReview: false,
    exploreEnabled: false,
    checklistProgress: { completed: 2, total: 5 },
    reviewIterationCount: 0,
    maxReviewIterations: 3,
    verifyFixAttempt: 0,
    verifyMaxFixAttempts: 3,
    question: null,
    grillingStallKind: null,
    summary: null,
    permittedActions: [],
    block: null,
    manualReview: null,
    recoveryFix: null,
    activeWorkers: [],
    completedSources: [],
    originThreadId: 'thr_1',
    series: {
      currentIndex: 0,
      totalCount: 2,
      state: 'active',
      items: [
        { planPath: part2, planTitle: 'Part 2: DB & Deploy', partNumber: 2, status: 'active' },
        { planPath: part3, planTitle: 'Part 3: Cutover & Cleanup', partNumber: 3, status: 'queued' },
      ],
    },
  });
  const runSlot = renderSlot(runBanner, {}, {
    composer: { scope: threadScope('thr_hoff_1') },
    rpc: {
      handoffMode: () => modeView,
      handoffStatus: () => runView,
      handoffCheckoutBlockers: () => ({ blockers: [] }),
    },
  });
  try {
    await runSlot.findByText('Часть 1/2');
    fireEvent.click(runSlot.getByRole('button', { name: /Данные запуска/ }));
    await runSlot.findByText(/1\. \.ai-factory\/plans\/ovh-clean-prod-part2-db-deploy\.md/);
    await runSlot.findByText(/2\. \.ai-factory\/plans\/ovh-clean-prod-part3-cutover-cleanup\.md/);
  } finally {
    runSlot.lifecycle.unmount();
  }
});

test('UI highlights Handoff config lock callout in burgundy with padlock icon and deduplicates Handoff planElsewhere + checkoutBlocker banners into one card', async () => {
  const blocker = {
    taskId: 'task_hoff_part2',
    parentThreadId: 'thr_hoff_99',
    parentState: 'live' as const,
    title: 'Implementation Plan: Clean OVH Production (Part 2 of 3)',
    status: 'in_progress',
    paused: false,
    commitStatus: null,
    reasons: ['pipeline' as const],
    updatedAt: '2026-12-17T19:58:00Z',
    worktreePath: null,
    bridgeState: 'active',
    intakeState: 'task_created',
    revision: '2',
    canRelease: true,
  };

  // 1. Burgundy lock banner in `Настройки AI Factory` (no raw backticks, padlock SVG, burgundy border)
  const workflowTab = app.tabs.find(t => t.id === 'workflow')!;
  const settingsSlot = renderSlot(
    workflowTab,
    { threadId: 'thr_1', projectId: 'proj_test', environmentId: 'env_1' } as any,
    {
      rpc: {
        status: () => snapshot(),
        delegation: () => ({
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: true,
          foreign: null,
          error: null,
          providers: [],
          children: [],
          checkerToggle: { verify: true, review: true },
        }),
        handoffSettings: () =>
          handoffSettingsViewSchema.parse({
            effective: DEFAULT_HANDOFF_SETTINGS,
            overrides: {},
            inheritedVerify: 'normal',
            inheritedGit: DEFAULT_PROJECT_GIT,
            gitInherited: true,
            issues: [],
            permissions: {
              canEditRoles: false,
              canEditPlanMode: false,
              canEditCycle: false,
              lockReason: 'Цикл Handoff активен — параметры заблокированы до завершения.',
            },
          }),
        aifProjectConfig: () => ({
          exists: true,
          configured: true,
          trackedInGit: true,
          gitIgnored: false,
          untouchedDefault: false,
          activeHandoffLock: true,
          config: DEFAULT_AIF_PROJECT_CONFIG,
          error: null,
        }),
        handoffDefaults: () => ({ savedAt: null, handoff: null, config: null, providers: [] }),
        workflowMode: () => ({
          projectId: 'proj_test',
          mode: 'aif',
          scopeKey: 'project:proj_test',
          scopeLevel: 'project',
          scopeLabel: 'demo',
          inherited: false,
          projectMode: 'aif',
        }),
        chipScoring: () => ({ enabled: true, mode: 'local', source: 'default', model: null }),
        handoffMode: () => ({
          mode: 'off',
          activation: null,
          interview: false,
          research: null,
          reason: null,
          planner: null,
          previous: null,
          localAif: null,
        }),
        handoffCheckoutBlockers: () => ({ hostId: 'host_1', rootPath: '/project', blockers: [blocker] }),
      },
    },
  );
  try {
    fireEvent.click(await settingsSlot.findByRole('tab', { name: /Настройки/ }));
    const badge = await settingsSlot.findByText('Заблокировано на время Handoff');
    assert.match(badge.className, /#881337/);
    const lockText = await settingsSlot.findByText(/Пока идёт цикл Handoff, правка/);
    const lockCallout = lockText.closest('[role="status"]');
    assert.ok(lockCallout);
    assert.match(lockCallout.className, /border-l-\[#881337\]/);
    assert.ok(lockCallout.querySelector('svg'), 'lock callout must render padlock icon');
    assert.equal(lockCallout.textContent?.includes('`'), false, 'no raw markdown backticks in JSX');
    // Must not render a second separate yellow HandoffCheckoutBlockerBanner inside AI Factory settings
    assert.equal(settingsSlot.queryByText('Рабочая папка занята запуском Handoff'), null);
  } finally {
    settingsSlot.lifecycle.unmount();
  }

  // 2. WorkflowCard deduplicates `planActiveElsewhere` + `checkoutBlockers` into ONE unified card
  const cardId = '22222222-2222-4222-8222-222222222222';
  const busySnap = snapshot({
    planActiveElsewhere: {
      threadId: 'thr_hoff_99',
      title: 'Implementation Plan: Clean OVH Production (Part 2 of 3)',
      kind: 'handoff',
      workerCount: 1,
    },
  });
  busySnap.actions = workflowActions(busySnap);
  const cardSlot = renderSlot(
    app.messageDirectives[0],
    {
      attributes: { phase: 'plan', card: cardId },
      source: `::aif-chat{phase="plan" card="${cardId}"}`,
      message: { id: 'msg_2', threadId: 'thr_1', turnId: 'turn_1', projectId: 'proj_test' },
      openWorkspaceFile: null,
    } as any,
    {
      rpc: {
        status: () => busySnap,
        delegation: () => ({
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: true,
          foreign: null,
          error: null,
          providers: [],
          children: [],
          checkerToggle: { verify: true, review: true },
        }),
        handoffMode: () => ({
          mode: 'off',
          activation: null,
          interview: false,
          research: null,
          reason: null,
          planner: null,
          previous: null,
          localAif: null,
        }),
        handoffCheckoutBlockers: () => ({ hostId: 'host_1', rootPath: '/project', blockers: [blocker] }),
      },
    },
  );
  try {
    await cardSlot.findByText('Рабочая папка занята запуском Handoff');
    assert.equal(
      cardSlot.queryByLabelText('План занят в другом чате'),
      null,
      'duplicate upper planElsewhereBanner must be suppressed when HandoffCheckoutBlockerBanner already covers it',
    );
    assert.equal(cardSlot.getAllByRole('button', { name: 'Открыть чат' }).length, 1);
  } finally {
    cardSlot.lifecycle.unmount();
  }
});

test('engine reconcileNow does not falsely pause task on internal stage_timeout stop_pending cleanup', async (t) => {
  const sqlite = new Database(':memory:');
  t.after(() => {
    unbindDb();
    sqlite.close();
  });
  initHandoffCoreDb(sqlite, 'ef2170dc22ed2b1714ea92132094e80b81b8d0a4');

  const proj = (await createProject({ name: 'TimeoutTest', rootPath: '/tmp/timeout-proj' }))!;
  bindProject({
    projectId: proj.id,
    hostId: 'h1',
    rootPath: '/tmp/timeout-proj',
    pathFlavor: 'posix',
    bbProjectId: 'proj_1',
    bbEnvironmentId: 'env_1',
  });
  setHandoffHostClient({
    call: async (method: string, input: unknown) =>
      (hwaHandlers as unknown as Record<string, (i: unknown, ctx: unknown) => Promise<unknown>>)[method]!(input, {}),
  } as any);
  const task = (await createTask({
    projectId: proj.id,
    title: 'Long CI deploy task',
    description: 'desc',
    plannerMode: 'full',
  }))!;
  forceTaskState(task.id, { status: 'implementing', executionOwner: 'ai' });

  const engine = startHandoffCore({
    sqlite,
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: 'proj_1',
            parentThreadId: 'thr_parent_timeout',
            environmentId: 'env_1',
            status: 'idle',
            runtime: threadRuntime('idle'),
          }),
        stop: async () => ({ status: 'idle', progress: 'complete' }) as never,
        archive: async () => ({ archivedCount: 0, threadIds: [] }) as never,
        queuedMessages: { list: async () => [] },
        events: { list: async () => [] },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) =>
          ({ id: environmentId, projectId: 'proj_1', hostId: 'h1', path: '/tmp/timeout-proj', status: 'ready' }) as never,
      },
    } as never,
    autoStart: false,
  });
  t.after(async () => {
    await engine.stop();
  });

  createRuntimeCall(sqlite, {
    callId: 'call_internal_timeout',
    taskId: task.id,
    stageAttemptId: 'sa_timeout_1',
    workflowKind: 'implementer',
    logicalSlot: 'implementer',
    iteration: 1,
    bbThreadId: 'thr_child_timeout',
    environmentId: 'env_1',
    providerId: 'antigravity-pool',
    model: 'gemini-4-hydrogen',
    marker: 'aifh_timeout_marker',
    state: 'running',
  });
  updateRuntimeCall(sqlite, 'call_internal_timeout', {
    state: 'stop_pending',
    stopRequested: true,
    errorJson: JSON.stringify({
      op: 'stop',
      providerCode: 'stage_timeout',
      message: 'BB child timed out and was stopped',
    }),
  });

  const summary = await engine.reconcileNow();
  assert.equal(summary.confirmedStops, 1);
  assert.equal(getRuntimeCallById(sqlite, 'call_internal_timeout')?.state, 'cancelled');
  const afterTimeoutTask = findTaskById(task.id)!;
  assert.equal(afterTimeoutTask.paused, false, 'internal 60-minute stage_timeout must NEVER set paused=true');
  assert.equal(afterTimeoutTask.lockedBy, null, 'barrier lock must be released immediately after stop confirmation');

  // Contrast: an owner-initiated stop_pending (no internal timeout errorJson) MUST pause the task
  createRuntimeCall(sqlite, {
    callId: 'call_owner_stop',
    taskId: task.id,
    stageAttemptId: 'sa_owner_2',
    workflowKind: 'implementer',
    logicalSlot: 'implementer',
    iteration: 2,
    bbThreadId: 'thr_child_owner_stop',
    environmentId: 'env_1',
    providerId: 'antigravity-pool',
    model: 'gemini-4-hydrogen',
    marker: 'aifh_owner_marker',
    state: 'running',
  });
  updateRuntimeCall(sqlite, 'call_owner_stop', {
    state: 'stop_pending',
    stopRequested: true,
  });
  await engine.reconcileNow();
  assert.equal(findTaskById(task.id)?.paused, true, 'owner manual stop must still set paused=true');
});
