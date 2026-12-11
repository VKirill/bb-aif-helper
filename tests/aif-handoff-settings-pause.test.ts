import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { resolveThreadEnvironmentId } from '../server.ts';
import { recordHandoffThreadLink } from '../handoff-server-bridge.ts';
import { readDelegation, writeDelegation } from '../delegation.ts';
import { cleanRpcObject } from '../model.ts';
import { threadRuntime } from './fixtures.ts';
import { findTaskById, handoffTaskExecution, setTaskFields, transitionTaskStatus } from '../lib/handoff-core/data/index.ts';
import type { TaskStatus } from '../lib/handoff-core/shared/types.ts';
import { executeSubagentQuery } from '../lib/handoff-core/agent/subagentQuery.ts';
import { getBbRuntimeAdapterDeps } from '../lib/handoff-core/seam/runtime-bootstrap.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { resetHandoffEnv } from '../lib/handoff-core/seam/env-source.ts';
import { unbindDb } from '../lib/handoff-core/shared/db.ts';
import type { DirtyFileEntry } from '../lib/handoff-core/seam/host-contract.ts';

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
  if (Object.keys(fields).length > 0 || status) {
    setTaskFields(taskId, { ...fields, ...(status ? { stageAttemptId: null } : {}) });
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

function assertStrictJsonNoUndefined(value: unknown, pathLabel = '$result'): void {
  assert.notEqual(value, undefined, `${pathLabel} must not be undefined`);
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJsonNoUndefined(item, `${pathLabel}[${idx}]`));
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    assert.notEqual(child, undefined, `${pathLabel}.${key} must not be undefined`);
    assertStrictJsonNoUndefined(child, `${pathLabel}.${key}`);
  }
}

async function createTempWorkspace(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aifh-settings-pause-'));
  await fs.mkdir(path.join(root, '.ai-factory', 'plans'), { recursive: true });
  for (const skill of ['aif-plan', 'aif-implement', 'aif-verify', 'aif-review', 'aif-security-checklist', 'aif-explore']) {
    const dir = path.join(root, '.ai-factory', 'skill-context', skill);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), `# ${skill}\n\nStub skill context for test.\n`);
  }
  await fs.writeFile(path.join(root, '.ai-factory.json'), JSON.stringify({
    version: '2.23.0',
    agents: [
      { id: 'codex', skillsDir: '.codex/skills', installedSkills: [] },
      { id: 'claude', skillsDir: '.claude/skills', installedSkills: [] },
    ],
  }, null, 2));
  await fs.writeFile(
    path.join(root, '.ai-factory', 'config.yaml'),
    [
      'workflow:',
      '  verify_mode: strict',
      'git:',
      '  enabled: true',
      '  base_branch: main',
      '  create_branches: true',
      '  branch_prefix: feature/',
      '  skip_push_after_commit: true',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(root, '.ai-factory', 'plans', 'demo.md'),
    '# Demo Plan\n\n- [ ] Task 1: Implement feature\n',
  );
  return {
    root,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

interface HarnessOptions {
  root: string;
  dirtyFiles?: DirtyFileEntry[];
  actualBranch?: string;
  useRealDelegation?: boolean;
  extraThreads?: string[];
}

async function createSettingsHarness(opts: HarnessOptions) {
  resetHandoffEnv();
  const threadId = 'thr_parent';
  const projectId = 'proj_1';
  const environmentId = 'env_1';
  const hostId = 'host_1';
  const parentModel = {
    providerId: 'codex',
    model: 'parent-default',
    reasoningLevel: 'medium',
    serviceTier: 'default',
    permissionMode: 'full' as const,
    source: 'client/thread/start' as const,
  };

  let parentEvents: any[] = [];
  let parentTurnSeq = 0;
  let childSeq = 0;
  const spawnedCalls: Array<{
    id: string;
    title?: string;
    prompt: string;
    providerId?: string;
    model?: string;
    parentNotifications?: string;
  }> = [];
  const childThreads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const childEvents = new Map<string, any[]>();
  const hostCalls: Array<{ method: string; input: unknown }> = [];
  const logErrors: string[] = [];
  let dirtyFiles = opts.dirtyFiles ?? [];
  let actualBranch = opts.actualBranch ?? 'main';
  let inMemoryDelegation = {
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

  const providersList = [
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
    {
      id: 'anthropic',
      pluginId: 'anthropic',
      displayName: 'Anthropic',
      available: true,
      capabilities: {
        modelCatalogScope: 'workspace',
        permissionModes: ['accept-edits', 'auto', 'full'],
        supportsFork: false,
        supportsNativeUserQuestion: true,
        supportsServiceTier: false,
        supportsSessionRewind: false,
        supportsThreadArchive: true,
        supportsThreadRename: true,
      },
      completedTurnDisplay: 'collapse',
      composerActions: [{ kind: 'skills', trigger: '/' }],
      logoUrl: null,
      maintenance: { health: false, installation: false, usage: false },
    },
  ];

  const modelsCatalog: Record<string, string[]> = {
    codex: ['parent-default', 'gpt-coder-1', 'gpt-coder-2', 'gpt-fixer-l1', 'gpt-fixer-l2', 'gpt-planner-2', 'gpt-verifier-2', 'gpt-reviewer-2'],
    anthropic: ['claude-coder', 'claude-planner', 'claude-verifier', 'claude-reviewer', 'claude-fixer-l1', 'claude-fixer-l2'],
  };

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }: { method: string; input: any }) => {
      hostCalls.push({ method, input: structuredClone(input) });
      if (method in hwaHandlers) {
        if (method === 'hwaGitStatus') {
          return {
            ok: true,
            value: {
              isRepo: true,
              branch: actualBranch,
              headSha: 'abc1234',
              dirtyFiles,
            },
          };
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
        if (method === 'hwaEnsureFeatureBranch') {
          actualBranch = input.explicitBranchName ?? 'feature/demo';
          return { ok: true, value: { action: 'created', branchName: actualBranch, reason: null } };
        }
        if (method === 'hwaRestorePersistedBranch') {
          actualBranch = input.persistedBranchName ?? actualBranch;
          return { ok: true, value: null };
        }
        if (method === 'hwaProjectSupportsTaskWorktrees') {
          return { ok: true, value: false };
        }
        if (method === 'hwaProjectUsesSharedBranchIsolation') {
          return { ok: true, value: true };
        }
        return await (hwaHandlers as unknown as Record<string, (i: any, ctx: unknown) => Promise<unknown>>)[method]!(input, {});
      }
      if (method === 'delegation') {
        if (opts.useRealDelegation) {
          return await readDelegation(input.root, { readOnly: input.readOnly });
        }
        return structuredClone(inMemoryDelegation);
      }
      if (method === 'setDelegation') {
        if (opts.useRealDelegation) {
          return await writeDelegation(input.root, input.choice, input.role);
        }
        const role = input.role ?? 'implement';
        const key = role === 'implement' ? 'choice' : role;
        (inMemoryDelegation as Record<string, unknown>)[key] = structuredClone(input.choice);
        return structuredClone(inMemoryDelegation);
      }
      if (method === 'resolveSkillFile') {
        const skillPath = path.join(opts.root, '.ai-factory', 'skill-context', String(input.skill), 'SKILL.md');
        const exists = await fs.access(skillPath).then(() => true).catch(() => false);
        return { path: exists ? skillPath : null };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
  });

  h.harness.sdk.stub('projects.get', async () => ({
    id: projectId,
    kind: 'standard',
    name: 'Test Project',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [{ id: 'src_1', projectId, hostId, path: opts.root, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }));
  h.harness.sdk.stub('environments.get', async () => ({
    id: environmentId,
    projectId,
    hostId,
    path: opts.root,
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  h.harness.sdk.stub('providers.list', async () => providersList);
  h.harness.sdk.stub('providers.models', async ({ providerId }: { providerId: string }) => {
    const ids = modelsCatalog[providerId] ?? ['default'];
    return {
      modelLoadError: null,
      permissionCeiling: 'full',
      providers: [],
      selectedOnlyModels: [],
      models: ids.map((id, idx) => ({
        id,
        model: id,
        displayName: id,
        description: id,
        isDefault: idx === 0,
        defaultReasoningEffort: 'medium',
        reasoningDiscovery: 'known',
        supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'medium' }, { reasoningEffort: 'high', description: 'high' }],
      })),
    };
  });
  h.harness.sdk.stub('projects.commands', async () => ({ commands: [] }));
  h.harness.sdk.stub('projects.defaultExecutionOptions', async () => parentModel);
  h.harness.sdk.stub('threads.defaultExecutionOptions', async () => parentModel);
  const extraThreadSet = new Set(opts.extraThreads ?? []);
  const extraEvents = new Map<string, any[]>();
  h.harness.sdk.stub('threads.get', async ({ threadId: id }: { threadId: string }) => {
    if (id === threadId || extraThreadSet.has(id)) {
      return makeThreadResponse({
        id,
        projectId,
        environmentId,
        providerId: 'codex',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    }
    const existing = childThreads.get(id);
    if (existing) return existing;
    throw Object.assign(new Error('Thread not found'), { status: 404 });
  });
  h.harness.sdk.stub('threads.list', async () => []);
  h.harness.sdk.stub('threads.interactions.list', async () => []);
  h.harness.sdk.stub('threads.queuedMessages.list', async () => []);
  h.harness.sdk.stub('threads.events.list', async (args: { threadId: string; order?: string; limit?: string | number; afterSeq?: string | number }) => {
    const source =
      args.threadId === threadId
        ? parentEvents
        : extraThreadSet.has(args.threadId)
          ? (extraEvents.get(args.threadId) ?? [])
          : (childEvents.get(args.threadId) ?? []);
    const afterSeq = args.afterSeq !== undefined ? Number(args.afterSeq) : -Infinity;
    const filtered = Number.isFinite(afterSeq) ? source.filter(ev => ev.seq > afterSeq) : [...source];
    const ordered = args.order === 'desc' ? [...filtered].reverse() : filtered;
    const limit = args.limit !== undefined ? Number(args.limit) : ordered.length;
    return ordered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : ordered.length);
  });
  h.harness.sdk.stub('threads.output', async () => ({ output: 'Done' }));
  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    childSeq += 1;
    const childId = `thr_child_${childSeq}`;
    const child = makeThreadResponse({
      id: childId,
      projectId,
      environmentId,
      parentThreadId: args.parentThreadId ?? threadId,
      providerId: args.providerId ?? 'codex',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    childThreads.set(childId, child);
    childEvents.set(childId, [
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: args.input ?? [] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
      {
        seq: 3,
        type: 'item/completed',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { item: { type: 'agentMessage', text: 'Done' } },
      },
      {
        seq: 4,
        type: 'turn/completed',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { status: 'completed' },
      },
    ]);
    spawnedCalls.push({
      id: childId,
      title: args.title,
      prompt: args.prompt,
      providerId: args.providerId,
      model: args.model,
      parentNotifications: args.parentNotifications,
    });
    return child;
  });
  h.harness.sdk.stub('threads.stop', async () => ({ ok: true }));
  h.harness.sdk.stub('threads.archive', async () => ({ ok: true }));

  const origError = h.bb.log.error.bind(h.bb.log);
  h.bb.log.error = (msg: string) => {
    logErrors.push(msg);
    origError(msg);
  };
  await plugin(h.bb);
  const rpc = async <T = any>(method: string, input: unknown): Promise<T> => {
    const result = await h.harness.behavior.callRpc(method, input);
    assertStrictJsonNoUndefined(result, method);
    return result as T;
  };

  return {
    ...h,
    rpc,
    threadId,
    projectId,
    environmentId,
    hostId,
    hostCalls,
    spawnedCalls,
    logErrors,
    nextTurnSeq() {
      parentTurnSeq += 1;
      return parentTurnSeq;
    },
    setParentEvents(events: any[]) {
      parentEvents = events;
    },
    setThreadEvents(targetThreadId: string, events: any[]) {
      if (targetThreadId === threadId) {
        parentEvents = events;
      } else {
        extraEvents.set(targetThreadId, events);
      }
    },
    setDirtyFiles(files: DirtyFileEntry[]) {
      dirtyFiles = files;
    },
    setActualBranch(branch: string) {
      actualBranch = branch;
    },
    async cleanup() {
      await h.harness.lifecycle.dispose();
      unbindDb();
      resetHandoffEnv();
    },
  };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function startTaskInBridge(h: Awaited<ReturnType<typeof createSettingsHarness>>, text = 'Implement demo feature') {
  const mode = await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
  assertStrictJsonNoUndefined(mode, 'enableHandoff');
  const n = h.nextTurnSeq();
  const baseSeq = (n - 1) * 10;
  h.setParentEvents([
    {
      seq: baseSeq + 1,
      type: 'client/turn/requested',
      scope: { kind: 'turn', turnId: `turn_init_${n}` },
      data: {
        requestId: `req_init_${n}`,
        initiator: 'user',
        input: [{ type: 'text', text, mentions: [] }],
      },
    },
    {
      seq: baseSeq + 2,
      type: 'turn/input/accepted',
      scope: { kind: 'turn', turnId: `turn_init_${n}` },
      data: { clientRequestId: `req_init_${n}` },
    },
  ]);
  let view = await h.rpc('handoffStatus', { threadId: h.threadId });
  assert.ok(view, 'handoffStatus should return active Run view');
  // Wait for the background wake() pollOnce tick to settle at a pause/terminal state before tests mutate DB or count hostCalls
  await waitUntil(async () => {
    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    const st = view?.status;
    return (
      st === 'blocked_external' ||
      st === 'done' ||
      st === 'backlog' ||
      (st === 'plan_ready' && !view?.autoMode) ||
      (st === 'review' && Boolean(view?.manualReview?.required))
    );
  });
  return view;
}

test('switching role models on pause (blocked_external, plan_ready, grilling, manualReview) via setDelegation (including self) and setHandoffSettings updates resolveStageSelection and threads.spawn', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // 1. Grilling phase (pre-task)
    await h.rpc('setHandoffSettings', {
      projectId: h.projectId,
      scope: 'project',
      patch: { explore: true, grilling: true, autoMode: false, fixEscalateAfter: 1 },
    });
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { requestId: 'req_g1', initiator: 'user', input: [{ type: 'text', text: 'Build auth', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { clientRequestId: 'req_g1' },
      },
    ]);
    let status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'grilling');

    // Switch planner and coder while paused in grilling via setHandoffSettings(scope='task')
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'anthropic', model: 'claude-planner', reasoningLevel: null, serviceTier: null },
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: null, serviceTier: null },
      },
    });

    // Complete grilling with handoff-brief -> creates task in planning
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { requestId: 'req_g1', initiator: 'user', input: [{ type: 'text', text: 'Build auth', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { clientRequestId: 'req_g1' },
      },
      {
        seq: 3,
        type: 'item/completed',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: {
          item: {
            type: 'agentMessage',
            text: '```handoff-brief\n{"slug":"auth","goal":"Build auth","constraints":[],"criteria":["Auth works"],"outOfScope":[],"decisions":[],"references":[],"facts":[],"proposals":[],"unknowns":[],"research":null,"reconciliation":false}\n```',
          },
        },
      },
      {
        seq: 4,
        type: 'turn/completed',
        scope: { kind: 'turn', turnId: 'turn_g1' },
        data: { status: 'completed' },
      },
    ]);
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.ok(
      status.status === 'planning' || status.status === 'plan_ready',
      `Expected planning/plan_ready, got ${status.status} (block=${JSON.stringify(status.block)}, spawns=${JSON.stringify(h.spawnedCalls)}, logErrors=${JSON.stringify(h.logErrors)})`,
    );
    const taskId = status.id;
    // Wait for background wake() pollOnce to spawn planner and finish its tick
    await waitUntil(async () => {
      status = await h.rpc('handoffStatus', { threadId: h.threadId });
      return h.spawnedCalls.some(c => c.model === 'claude-planner') && status?.status !== 'planning';
    });

    // Verify pre-task grilling overrides carried over into task (and planner spawn used claude-planner)!
    const resolveSelection = getBbRuntimeAdapterDeps()!.resolveStageSelection!;
    assert.equal((await resolveSelection({ taskId, workflowKind: 'planner', agentName: 'aif-plan', iteration: 1 }))?.model, 'claude-planner');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'claude-coder');
    assert.ok(
      h.spawnedCalls.some(c => c.model === 'claude-planner'),
      'planner child spawned right after grilling must use pre-task grilling override claude-planner',
    );

    // 2. Pause in plan_ready (autoMode=false)
    forceTaskState(taskId, {
      status: 'plan_ready',
      autoMode: false,
      plan: '# Demo Plan\n\n- [ ] Task 1: Implement\n',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'plan_ready');

    // Change planner on plan_ready pause via setHandoffSettings(scope='task')
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-planner-2', reasoningLevel: null, serviceTier: null },
      },
    });
    // Change coder via setDelegation (from «Исполнители») -> overrides stale task.roleOverrides.coder!
    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-coder-2' },
    });

    assert.equal((await resolveSelection({ taskId, workflowKind: 'planner', agentName: 'aif-plan', iteration: 1 }))?.model, 'gpt-planner-2');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'gpt-coder-2');

    // 3. Pause in blocked_external (from implementing)
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Runtime request failed',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'blocked_external');

    // Switch verifier, fixerModel (L1), fixerStrongModel (L2) on blocked_external
    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'verify',
      choice: { mode: 'bb', providerId: 'anthropic', model: 'claude-verifier' },
    });
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        fixerModel: { providerId: 'codex', model: 'gpt-fixer-l1', reasoningLevel: null, serviceTier: null },
        fixerStrongModel: { providerId: 'anthropic', model: 'claude-fixer-l2', reasoningLevel: null, serviceTier: null },
      },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verifier', agentName: 'aif-verify', iteration: 1 }))?.model, 'claude-verifier');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verify-fix', agentName: 'aif-fix', iteration: 1 }))?.model, 'gpt-fixer-l1');
    assert.equal((await resolveSelection({ taskId, workflowKind: 'verify-fix', agentName: 'aif-fix', iteration: 2 }))?.model, 'claude-fixer-l2');

    // Also test returning coder to mode: 'self' via setDelegation while paused!
    // First set a task override for coder, then return implement to self via setDelegation
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: null, serviceTier: null },
      },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 }))?.model, 'claude-coder');

    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'self' },
    });
    // Must fall back to parent thread's default model (`parent-default`) instead of stale `claude-coder`!
    const afterSelf = await resolveSelection({ taskId, workflowKind: 'implementer', agentName: 'aif-implement', iteration: 1 });
    assert.equal(afterSelf?.model, 'parent-default');

    // 4. Pause in review with manualReviewRequired = true
    forceTaskState(taskId, {
      status: 'review',
      manualReviewRequired: true,
      executionOwner: 'human',
      reviewIterationCount: 1,
      updatedAt: new Date(Date.now() + 300).toISOString(),
    });
    status = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(status.status, 'review');
    assert.equal(status.manualReview?.required, true);
    assert.deepEqual(status.permittedActions, ['complete_review', 'request_review_changes']);

    await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'review',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-reviewer-2' },
    });
    assert.equal((await resolveSelection({ taskId, workflowKind: 'reviewer', agentName: 'aif-review', iteration: 1 }))?.model, 'gpt-reviewer-2');

    // Verify real `executeSubagentQuery` spawns a child thread with the newly switched model!
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        coder: { providerId: 'codex', model: 'gpt-coder-1', reasoningLevel: null, serviceTier: null },
      },
    });
    forceTaskState(taskId, {
      status: 'implementing',
      executionOwner: 'ai',
      manualReviewRequired: false,
      reworkRequested: false,
      updatedAt: new Date(Date.now() + 400).toISOString(),
    });
    await executeSubagentQuery({
      taskId,
      projectRoot: ws.root,
      agentName: 'aif-implement',
      prompt: '/aif-implement',
      profileMode: 'task',
      workflowKind: 'implementer',
    });
    const lastSpawn = h.spawnedCalls.at(-1);
    assert.ok(lastSpawn, 'executeSubagentQuery must spawn a BB child thread');
    assert.equal(lastSpawn.providerId, 'codex');
    assert.equal(lastSpawn.model, 'gpt-coder-1');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('permissions.{canEditRoles,canEditPlanMode,canEditCycle} match server rules across all scopes and statuses', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // Global & project scopes are always editable even when a Run is active
    const taskView = await startTaskInBridge(h);
    const taskId = taskView.id;
    forceTaskState(taskId, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    const globalView = await h.rpc('handoffSettings', { scope: 'global' });
    assert.deepEqual(globalView.permissions, {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    });

    const projectView = await h.rpc('handoffSettings', { projectId: h.projectId, scope: 'project' });
    assert.deepEqual(projectView.permissions, {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    });

    // Task scope: active background stage -> roles editable, planMode & cycle locked
    const runningTaskView = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
    assert.equal(runningTaskView.permissions.canEditRoles, true);
    assert.equal(runningTaskView.permissions.canEditPlanMode, false);
    assert.equal(runningTaskView.permissions.canEditCycle, false);

    // Server rejects changing planMode or cycle while locked
    await assert.rejects(
      h.rpc('setHandoffSettings', { threadId: h.threadId, scope: 'task', patch: { planMode: 'full' } }),
      /зафиксирован|Идёт выполнение/,
    );
    await assert.rejects(
      h.rpc('setHandoffSettings', { threadId: h.threadId, scope: 'task', patch: { skipReview: true } }),
      /зафиксирован|Идёт выполнение/,
    );

    // Pause states: blocked_external, plan_ready, manualReview -> roles editable, planMode & cycle false
    for (const patch of [
      { status: 'blocked_external' as const, blockedFromStatus: 'implementing' as const, manualReviewRequired: false },
      { status: 'plan_ready' as const, blockedFromStatus: null, autoMode: false, manualReviewRequired: false },
      { status: 'review' as const, blockedFromStatus: null, manualReviewRequired: true },
    ]) {
      forceTaskState(taskId, { ...patch, updatedAt: new Date(Date.now() + 200).toISOString() });
      const v = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
      assert.equal(v.permissions.canEditRoles, true);
      assert.equal(v.permissions.canEditPlanMode, false);
      assert.equal(v.permissions.canEditCycle, false);
    }

    // Done / verified / stopped -> all editable again
    for (const finalStatus of ['done', 'verified'] as const) {
      forceTaskState(taskId, { status: finalStatus, manualReviewRequired: false, updatedAt: new Date(Date.now() + 300).toISOString() });
      const v = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
      assert.deepEqual(v.permissions, {
        canEditRoles: true,
        canEditPlanMode: true,
        canEditCycle: true,
        lockReason: null,
      });
    }
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('zero writes to .ai-factory.json during active Run and automatic flush of pending_delegation_sync on verified and stopped', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root, useRealDelegation: true });
  try {
    const aifJsonPath = path.join(ws.root, '.ai-factory.json');
    const beforeJson = await fs.readFile(aifJsonPath, 'utf8');

    // Start Run 1 -> move to implementing
    let view = await startTaskInBridge(h);
    const taskId = view.id;
    forceTaskState(taskId, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    // Call delegation & setDelegation from NewThreadWorkflowPanel (`projectId` only) during active Run
    const delCallsStart = h.hostCalls.filter(c => c.method === 'delegation').length;
    const delRead = await h.rpc('delegation', { projectId: h.projectId });
    assert.equal(delRead.choice.mode, 'self');
    const delCallsAfter = h.hostCalls.filter(c => c.method === 'delegation');
    assert.equal(delCallsAfter.length - delCallsStart, 1);
    for (const call of delCallsAfter) {
      assert.equal((call.input as { readOnly?: boolean }).readOnly, true);
    }

    const setRes = await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' },
    });
    // UI immediately sees pending model overlay
    assert.deepEqual(setRes.choice, { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' });
    // ZERO host.setDelegation calls and ZERO bytes changed in .ai-factory.json!
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 0);
    assert.equal(await fs.readFile(aifJsonPath, 'utf8'), beforeJson);

    // Move task to done -> approve_done -> verified => triggers pending_delegation_sync flush!
    forceTaskState(taskId, { status: 'done', updatedAt: new Date(Date.now() + 200).toISOString() });
    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    await h.rpc('handoffTaskEvent', {
      threadId: h.threadId,
      taskId: view.id,
      revision: view.revision,
      event: 'approve_done',
      comment: null,
      commitOnApprove: false,
    });

    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 1);
    const flushedDisk = await readDelegation(ws.root, { readOnly: true });
    assert.deepEqual(flushedDisk.choice, { mode: 'bb', providerId: 'codex', model: 'gpt-coder-1' });

    // Start Run 2 -> active in implementing -> setDelegation back to self -> stopHandoff flushes!
    const view2 = await startTaskInBridge(h, 'Second run');
    forceTaskState(view2.id, { status: 'implementing', updatedAt: new Date(Date.now() + 300).toISOString() });
    const afterStopSet = await h.rpc('setDelegation', {
      projectId: h.projectId,
      role: 'implement',
      choice: { mode: 'self' },
    });
    assert.deepEqual(afterStopSet.choice, { mode: 'self' });
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 1);

    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    assert.equal(h.hostCalls.filter(c => c.method === 'setDelegation').length, 2);
    const flushedAfterStop = await readDelegation(ws.root, { readOnly: true });
    assert.deepEqual(flushedAfterStop.choice, { mode: 'self' });
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('soft fallback reading of legacy handoff_profiles with deprecated keys (peerModel, checkModel, coupling)', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    const db = h.bb.storage.database();
    db.prepare('INSERT OR REPLACE INTO handoff_profiles (scope, owner, value) VALUES (?, ?, ?)').run(
      'project',
      h.projectId,
      JSON.stringify({
        planner: { providerId: 'anthropic', model: 'claude-planner' },
        peerModel: { providerId: 'codex', model: 'legacy-peer' },
        checkModel: { providerId: 'codex', model: 'legacy-check' },
        testsModel: { providerId: 'codex', model: 'legacy-tests' },
        coupling: 'strict',
        check: true,
        peer: true,
        control: 'manual',
        improve: true,
        reviewLimit: 7,
        fixLimit: 4,
        createPlanBranch: true,
      }),
    );

    const view = await h.rpc('handoffSettings', { projectId: h.projectId, scope: 'project' });
    assert.deepEqual(view.effective.planner, {
      providerId: 'anthropic',
      model: 'claude-planner',
      reasoningLevel: null,
      serviceTier: null,
    });
    assert.equal(view.effective.autoMode, false);
    assert.equal(view.effective.runPlanImprove, true);
    assert.equal(view.effective.maxReviewIterations, 7);
    assert.equal(view.effective.verifyMaxFixAttempts, 4);
    assert.equal(view.effective.createBranches, true);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffRecoveryFix builds safe prompts strictly from fixKind and server-verified dirtyFiles/branch and resumes on idle', async () => {
  const ws = await createTempWorkspace();
  const dirty: DirtyFileEntry[] = [
    { path: 'src/app.ts', staged: false, unstaged: true, untracked: false },
  ];
  const h = await createSettingsHarness({ root: ws.root, dirtyFiles: dirty, actualBranch: 'other-branch' });
  try {
    let view = await startTaskInBridge(h);
    const taskId = view.id;

    // Simulate dirty_worktree block
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      blockedReason: 'Branch isolation failure (dirty_worktree): uncommitted changes present',
      branchName: 'feature/demo',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });

    view = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(view.block?.errorCategory, 'dirty_worktree');
    assert.deepEqual(view.block?.dirtyFiles, dirty);

    // Reject traversal or non-dirty paths
    await assert.rejects(
      h.rpc('handoffRecoveryFix', {
        threadId: h.threadId,
        taskId,
        revision: view.revision,
        fixKind: 'commit_dirty',
        targetPaths: ['../outside.ts'],
      }),
      /Недопустимый относительный путь/,
    );
    await assert.rejects(
      h.rpc('handoffRecoveryFix', {
        threadId: h.threadId,
        taskId,
        revision: view.revision,
        fixKind: 'commit_dirty',
        targetPaths: ['not-in-dirty-list.ts'],
      }),
      /отсутствует в списке/,
    );

    // Valid commit_dirty spawns child thread with server-built prompt & parentNotifications='off'
    const fixingView = await h.rpc('handoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: view.revision,
      fixKind: 'commit_dirty',
      targetPaths: ['src/app.ts'],
    });
    assert.equal(fixingView.recoveryFix?.state, 'running');
    assert.equal(fixingView.recoveryFix?.fixKind, 'commit_dirty');
    const fixSpawn = h.spawnedCalls.at(-1)!;
    assert.equal(fixSpawn.parentNotifications, 'off');
    assert.match(fixSpawn.prompt, /src\/app\.ts/);
    assert.match(fixSpawn.prompt, /Не переключай ветку/i);

    // Recovery child succeeded and cleaned dirty worktree + ensured branch -> clear simulated dirt/branch drift
    // before child emits idle so wake() resumes cleanly instead of re-blocking on simulated host state.
    h.setDirtyFiles([]);
    h.setActualBranch('feature/demo');
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: fixSpawn.id, parentThreadId: h.threadId, status: 'idle' }),
      lastAssistantText: 'Committed',
    });

    const resumedView = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.notEqual(
      resumedView.status,
      'blocked_external',
      `Expected recovery resume, still blocked: ${JSON.stringify(resumedView.block)} logErrors=${JSON.stringify(h.logErrors)}`,
    );
    assert.equal(resumedView.recoveryFix, null);
    assert.equal(resumedView.block, null);
    assert.equal(findTaskById(taskId)?.blockedFromStatus, null);

    // Test restore_branch + cancelHandoffRecoveryFix
    h.setActualBranch('other-branch');
    forceTaskState(taskId, {
      status: 'blocked_external',
      blockedFromStatus: 'verify',
      blockedReason: 'Branch isolation failure (branch_drift): switched branch',
      branchName: 'feature/demo',
      updatedAt: new Date(Date.now() + 200).toISOString(),
    });
    const driftView = await h.rpc('handoffStatus', { threadId: h.threadId });
    assert.equal(driftView.block?.errorCategory, 'branch_drift');
    assert.deepEqual(driftView.block?.branch, { expected: 'feature/demo', actual: 'other-branch' });

    const restoringView = await h.rpc('handoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: driftView.revision,
      fixKind: 'restore_branch',
      targetPaths: [],
    });
    assert.equal(restoringView.recoveryFix?.fixKind, 'restore_branch');
    assert.match(h.spawnedCalls.at(-1)!.prompt, /feature\/demo/);

    const cancelledView = await h.rpc('cancelHandoffRecoveryFix', {
      threadId: h.threadId,
      taskId,
      revision: restoringView.revision,
    });
    assert.equal(cancelledView.recoveryFix, null);
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('all 13 Handoff RPCs return strict JSON without undefined keys (cleanRpcObject / normalizeRpcJsonResult)', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // 1. prepareHandoffDraft, handoffDraft, cancelHandoffDraft
    const draft = await h.rpc('prepareHandoffDraft', { projectId: h.projectId, previous: null });
    assert.ok(draft.id);
    const fetchedDraft = await h.rpc('handoffDraft', { projectId: h.projectId, id: draft.id });
    assert.equal(fetchedDraft?.id, draft.id);
    const cancelledDraft = await h.rpc('cancelHandoffDraft', { projectId: h.projectId, id: draft.id });
    assert.deepEqual(cancelledDraft, { ok: true });

    // 2. handoffMode, enableHandoff, setThreadResearch, handoffStatus (null before start)
    assert.equal(await h.rpc('handoffStatus', { threadId: h.threadId }), null);
    await h.rpc('handoffMode', { threadId: h.threadId });
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    const armedMode = await h.rpc<any>('handoffMode', { threadId: h.threadId });
    await h.rpc('setThreadResearch', {
      threadId: h.threadId,
      activation: armedMode.activation,
      patch: { explore: true, grilling: false },
    });
    await h.rpc('setThreadResearch', {
      threadId: h.threadId,
      activation: armedMode.activation,
      patch: { explore: false, grilling: false },
    });

    // 3. Start task -> handoffSettings / setHandoffSettings / handoffTaskEvent / stopHandoff
    await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'task' });
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'task',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-planner-2', reasoningLevel: null, serviceTier: null },
      },
    });
    h.setParentEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { requestId: 'req_1', initiator: 'user', input: [{ type: 'text', text: 'Ship feature', mentions: [] }] },
      },
      {
        seq: 2,
        type: 'turn/input/accepted',
        scope: { kind: 'turn', turnId: 'turn_1' },
        data: { clientRequestId: 'req_1' },
      },
    ]);
    let view = await h.rpc('handoffStatus', { threadId: h.threadId });
    await waitUntil(async () => {
      view = await h.rpc('handoffStatus', { threadId: h.threadId });
      return view?.status !== 'planning';
    });
    forceTaskState(view.id, { status: 'plan_ready', autoMode: false, updatedAt: new Date(Date.now() + 100).toISOString() });
    const readyView = await h.rpc('handoffStatus', { threadId: h.threadId });
    await h.rpc('handoffTaskEvent', {
      threadId: h.threadId,
      taskId: readyView.id,
      revision: readyView.revision,
      event: 'start_implementation',
      comment: null,
      commitOnApprove: false,
    });
    await h.rpc('stopHandoff', { threadId: h.threadId, toAif: false });
    // Verify cleanRpcObject strips nested undefined keys as expected
    assertStrictJsonNoUndefined(cleanRpcObject({ a: 1, b: undefined, c: [{ x: undefined, y: 2 }] }));
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('handoffSettings and delegation RPC enrich providerDisplay from BB provider and cached model catalog', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'project',
      patch: {
        reviewer: { providerId: 'codex', model: 'gpt-reviewer-2', reasoningLevel: 'high', serviceTier: null },
      },
    });
    const settings = await h.rpc('handoffSettings', { threadId: h.threadId, scope: 'project' });
    assertStrictJsonNoUndefined(settings);
    assert.equal(settings.providerDisplay?.codex?.name, 'Codex');
    assert.equal(settings.providerDisplay?.codex?.models?.['gpt-reviewer-2'], 'gpt-reviewer-2');

    const del = await h.rpc('delegation', { threadId: h.threadId });
    assertStrictJsonNoUndefined(del);
    assert.equal(del.providerDisplay?.codex?.name, 'Codex');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('resolveStageSelection resolves section profile from live thread environment even when task binding points to parent workspace root', async () => {
  const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aif-section-parent-'));
  const sectionRoot = path.join(parentRoot, 'sub-plugin');
  await fs.mkdir(path.join(sectionRoot, '.ai-factory', 'plans'), { recursive: true });
  await fs.writeFile(
    path.join(sectionRoot, '.ai-factory', 'config.yaml'),
    'git:\n  enabled: false\n  base_branch: main\n  create_branches: false\n',
    'utf8',
  );
  const h = await createSettingsHarness({ root: sectionRoot });
  try {
    // Override projects.get so parentRoot is the project root and sectionRoot is a nested section checkout
    h.harness.sdk.stub('projects.get', async () => ({
      id: h.projectId,
      kind: 'standard',
      name: 'Parent Workspace',
      gitRemoteUrl: null,
      createdAt: 1,
      updatedAt: 1,
      sources: [{ id: 'src_1', projectId: h.projectId, hostId: h.hostId, path: parentRoot, type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
    }));

    // Save section-level coder setting via Settings UI RPC (scoped to sectionRoot)
    await h.rpc('setHandoffSettings', {
      threadId: h.threadId,
      scope: 'project',
      patch: {
        coder: { providerId: 'anthropic', model: 'claude-coder', reasoningLevel: 'high', serviceTier: null },
      },
    });

    const view = await startTaskInBridge(h);
    const taskId = view.id;

    // Simulate legacy pre-fix binding where task's bridge/project binding recorded parentRoot instead of sectionRoot
    const db = h.bb.storage.database();
    db.prepare('UPDATE aifh_thread_bridge_state SET root_path = ? WHERE parent_thread_id = ?').run(parentRoot, h.threadId);
    db.prepare('UPDATE aifh_project_bindings SET root_path = ?, root_key = ? WHERE bb_project_id = ?').run(parentRoot, parentRoot, h.projectId);

    const deps = getBbRuntimeAdapterDeps();
    assert.ok(deps?.resolveStageSelection, 'expected resolveStageSelection wired into BbRuntimeAdapterDeps');
    const selected = await deps.resolveStageSelection!({
      taskId,
      projectId: h.projectId,
      workflowKind: 'implementer',
      agentName: 'implementer',
      iteration: 1,
      modelOverride: null,
      runtimeId: 'codex',
      providerId: 'codex',
    });
    assert.equal(selected?.providerId, 'anthropic');
    assert.equal(selected?.model, 'claude-coder');
  } finally {
    await h.cleanup();
    await fs.rm(parentRoot, { recursive: true, force: true });
  }
});

test('handoffTaskEvent approve_done with commitOnApprove clears running state on human-owned task and surfaces failed state on commit error', async () => {
  // Case 1: human-owned task in done -> ensureAutoQueueTaskCommit clears running at ownership boundary -> done transitions to verified
  {
    const ws = await createTempWorkspace();
    const h = await createSettingsHarness({ root: ws.root });
    try {
      const started = await startTaskInBridge(h);
      const taskId = started.id;
      forceTaskState(taskId, {
        status: 'done',
        executionOwner: 'human',
        autoQueueCommitStatus: null,
        updatedAt: new Date(Date.now() + 200).toISOString(),
      });
      const before = await h.rpc('handoffStatus', { threadId: h.threadId });
      assert.ok(before);

      const immediate = await h.rpc('handoffTaskEvent', {
        threadId: h.threadId,
        taskId: before.id,
        revision: before.revision,
        event: 'approve_done',
        comment: null,
        commitOnApprove: true,
      });
      assert.ok(immediate.commit?.status === 'running' || immediate.commit?.status === 'idle');

      await waitUntil(() => {
        const task = findTaskById(taskId);
        return Boolean(task && task.autoQueueCommitStatus !== 'running' && task.autoQueueCommitStatus !== 'pending');
      }, 2000);
      const settled = findTaskById(taskId)!;
      assert.equal(settled.status, 'verified');
      assert.equal(settled.autoQueueCommitStatus, null);
    } finally {
      await h.cleanup();
      await ws.cleanup();
    }
  }

  // Case 2: commit throws (branch mismatch on dirty git repo) -> background approve_done marks failed instead of staying stuck in running
  {
    const ws = await createTempWorkspace();
    execFileSync('git', ['init', '-b', 'other-branch'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws.root, stdio: 'ignore' });
    await fs.writeFile(path.join(ws.root, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: ws.root, stdio: 'ignore' });
    execFileSync('git', ['commit', '--no-verify', '--no-gpg-sign', '--allow-empty', '-m', 'init'], { cwd: ws.root, stdio: 'ignore' });
    await fs.writeFile(path.join(ws.root, 'dirty.txt'), 'uncommitted change\n');
    const dirty: DirtyFileEntry[] = [
      { path: 'dirty.txt', staged: false, unstaged: false, untracked: true },
    ];
    const h = await createSettingsHarness({ root: ws.root, dirtyFiles: dirty, actualBranch: 'other-branch' });
    try {
      const started = await startTaskInBridge(h);
      const taskId = started.id;
      await h.rpc('setHandoffSettings', {
        threadId: h.threadId,
        scope: 'task',
        patch: { git: true, commitMode: 'commit' },
      });
      forceTaskState(taskId, {
        status: 'done',
        branchName: 'feature/expected-branch',
        autoQueueCommitStatus: null,
        updatedAt: new Date(Date.now() + 200).toISOString(),
      });
      const before = await h.rpc('handoffStatus', { threadId: h.threadId });
      assert.ok(before);

      const immediate = await h.rpc('handoffTaskEvent', {
        threadId: h.threadId,
        taskId: before.id,
        revision: before.revision,
        event: 'approve_done',
        comment: null,
        commitOnApprove: true,
      });
      assert.ok(
        immediate.commit?.status === 'running' || immediate.commit?.status === 'failed',
        `expected running or failed immediately, got ${immediate.commit?.status}`,
      );

      await waitUntil(() => {
        const task = findTaskById(taskId);
        return Boolean(task && task.autoQueueCommitStatus !== 'running' && task.autoQueueCommitStatus !== 'pending');
      }, 2000);
      const settled = findTaskById(taskId)!;
      assert.equal(settled.status, 'done');
      assert.equal(settled.autoQueueCommitStatus, 'failed');
      assert.ok(settled.autoQueueCommitError && settled.autoQueueCommitError.length > 0);
    } finally {
      await h.cleanup();
      await ws.cleanup();
    }
  }
});

test('resolveThreadEnvironmentId prefers environment.id, falls back to environmentId and workEnvironmentIds[0], or returns null', () => {
  assert.equal(
    resolveThreadEnvironmentId({
      environment: { id: 'env_nested' },
      environmentId: 'env_flat',
      workEnvironmentIds: ['env_work_0'],
    }),
    'env_nested',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: 'env_flat',
      workEnvironmentIds: ['env_work_0'],
    }),
    'env_flat',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: null,
      workEnvironmentIds: ['env_harness_0', 'env_harness_1'],
    }),
    'env_harness_0',
  );
  assert.equal(
    resolveThreadEnvironmentId({
      environment: null,
      environmentId: null,
      workEnvironmentIds: [],
    }),
    null,
  );
  assert.equal(resolveThreadEnvironmentId({}), null);
});

test('bb.agents.configure resolves project-level AIF mode on BB 0.52 hostless threads and registers alwaysListed tools', async () => {
  const ws = await createTempWorkspace();
  const h = await createSettingsHarness({ root: ws.root });
  try {
    // Both tools must declare experimental_alwaysListed: true
    const statusTool = h.harness.registrations.agentTools.find((t) => t.name === 'aif_chat_status');
    const handoffTool = h.harness.registrations.agentTools.find((t) => t.name === 'handoff_start');
    assert.ok(statusTool, 'aif_chat_status tool must be registered');
    assert.ok(handoffTool, 'handoff_start tool must be registered');
    assert.equal((statusTool as { alwaysListed?: boolean }).alwaysListed, true);
    assert.equal((handoffTool as { alwaysListed?: boolean }).alwaysListed, true);

    // Enable project-level AI Factory mode
    await h.rpc('setWorkflowMode', { projectId: h.projectId, mode: 'aif' });

    const hostlessCtx = {
      ...makePluginAgentConfigurationContext({
        thread: { id: 'thr_hostless_on', parentThreadId: null },
        project: { id: h.projectId, kind: 'standard', name: 'Hostless Project', gitRemoteUrl: null },
        provider: { id: 'codex', model: 'parent-default', capabilities: { supportsNativeUserQuestion: false } },
      }),
      environment: null,
      host: null,
    };
    const configuredOn = await h.harness.behavior.resolveAgentConfiguration(hostlessCtx);
    assert.equal(
      configuredOn.tools.some((t) => t.name === 'aif_chat_status' && (t as { alwaysListed?: boolean }).alwaysListed === true),
      true,
    );
    assert.equal(configuredOn.skills.includes('aif-chat'), true);
    assert.ok(configuredOn.instructions && configuredOn.instructions.length > 0);

    // When project-level mode is off, hostless configure returns empty tools without throwing
    await h.rpc('setWorkflowMode', { projectId: h.projectId, mode: 'off' });
    const configuredOff = await h.harness.behavior.resolveAgentConfiguration({
      ...hostlessCtx,
      thread: { ...hostlessCtx.thread, id: 'thr_hostless_off' },
    });
    assert.deepEqual(configuredOff.tools, []);
    assert.deepEqual(configuredOff.skills, []);

    const modeReadFailures = h.harness.inspection.logEntries.filter(
      (entry) => (entry.level === 'warn' || entry.level === 'error') && entry.message.includes('aif-mode read failed'),
    );
    assert.deepEqual(modeReadFailures, []);

    // Armed Handoff thread receives alwaysListed handoff_start
    await h.rpc('enableHandoff', { threadId: h.threadId, previous: null });
    const configuredHandoff = await h.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: h.threadId, parentThreadId: null },
        project: { id: h.projectId },
        environment: { id: h.environmentId, path: ws.root },
        host: { id: h.hostId, name: 'Test host' },
      }),
    );
    assert.equal(
      configuredHandoff.tools.some((t) => t.name === 'handoff_start' && (t as { alwaysListed?: boolean }).alwaysListed === true),
      true,
    );
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});

test('sidebarThreadStatuses returns exact Handoff/linked badges and nulls with zero host RPC calls', async () => {
  const ws = await createTempWorkspace();
  const extraThreads = ['thr_active', 'thr_attention', 'thr_verified', 'thr_stopped', 'thr_linked_live_child', 'thr_linked_attn_child', 'thr_linked_done_child'];
  const h = await createSettingsHarness({ root: ws.root, extraThreads });
  try {
    const startThreadTask = async (targetThreadId: string, text: string) => {
      await h.rpc('enableHandoff', { threadId: targetThreadId, previous: null });
      const n = h.nextTurnSeq();
      const baseSeq = (n - 1) * 10;
      h.setThreadEvents(targetThreadId, [
        {
          seq: baseSeq + 1,
          type: 'client/turn/requested',
          scope: { kind: 'turn', turnId: `turn_${targetThreadId}_${n}` },
          data: { requestId: `req_${targetThreadId}_${n}`, initiator: 'user', input: [{ type: 'text', text, mentions: [] }] },
        },
        {
          seq: baseSeq + 2,
          type: 'turn/input/accepted',
          scope: { kind: 'turn', turnId: `turn_${targetThreadId}_${n}` },
          data: { clientRequestId: `req_${targetThreadId}_${n}` },
        },
      ]);
      let view = await h.rpc('handoffStatus', { threadId: targetThreadId });
      await waitUntil(async () => {
        view = await h.rpc('handoffStatus', { threadId: targetThreadId });
        const st = view?.status;
        return st === 'blocked_external' || st === 'done' || st === 'backlog' || st === 'plan_ready' || st === 'review';
      });
      return view;
    };

    const activeTask = await startThreadTask('thr_active', 'Active task');
    forceTaskState(activeTask.id, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    const attentionTask = await startThreadTask('thr_attention', 'Blocked task');
    forceTaskState(attentionTask.id, {
      status: 'blocked_external',
      blockedFromStatus: 'implementing',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });

    const verifiedTask = await startThreadTask('thr_verified', 'Verified task');
    forceTaskState(verifiedTask.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const stoppedTask = await startThreadTask('thr_stopped', 'Stopped task');
    forceTaskState(stoppedTask.id, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });
    await h.rpc('stopHandoff', { threadId: 'thr_stopped', toAif: false });

    const linkedLiveChild = await startThreadTask('thr_linked_live_child', 'Linked live');
    forceTaskState(linkedLiveChild.id, { status: 'implementing', updatedAt: new Date(Date.now() + 100).toISOString() });

    const linkedAttnChild = await startThreadTask('thr_linked_attn_child', 'Linked attention');
    forceTaskState(linkedAttnChild.id, {
      status: 'blocked_external',
      blockedFromStatus: 'verify',
      updatedAt: new Date(Date.now() + 100).toISOString(),
    });

    const linkedDoneChild = await startThreadTask('thr_linked_done_child', 'Linked verified');
    forceTaskState(linkedDoneChild.id, { status: 'verified', updatedAt: new Date(Date.now() + 100).toISOString() });

    const db = h.bb.storage.database();
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_live_child',
      originThreadId: 'thr_origin_live',
      taskId: linkedLiveChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_attn_child',
      originThreadId: 'thr_origin_attn',
      taskId: linkedAttnChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });
    recordHandoffThreadLink(db, {
      handoffThreadId: 'thr_linked_done_child',
      originThreadId: 'thr_origin_verified',
      taskId: linkedDoneChild.id,
      planPath: '.ai-factory/plans/demo.md',
      planTitle: 'Demo Plan',
    });

    const hostCallsBefore = h.hostCalls.length;
    const sdkCallsBefore = h.harness.inspection.sdk.calls.length;

    const statuses = await h.rpc<Record<string, unknown>>('sidebarThreadStatuses', {
      threadIds: [
        'thr_active',
        'thr_attention',
        'thr_verified',
        'thr_stopped',
        'thr_origin_live',
        'thr_origin_attn',
        'thr_origin_verified',
        'thr_ordinary',
      ],
    });

    assert.deepEqual(statuses, {
      thr_active: { kind: 'handoff', tone: 'live', label: 'Handoff', needsAttention: false },
      thr_attention: { kind: 'handoff', tone: 'warning', label: 'Handoff · Блок', needsAttention: true },
      thr_verified: null,
      thr_stopped: null,
      thr_origin_live: { kind: 'linked', tone: 'live', label: 'Handoff', needsAttention: false },
      thr_origin_attn: { kind: 'linked', tone: 'warning', label: 'Handoff · Решение', needsAttention: true },
      thr_origin_verified: null,
      thr_ordinary: null,
    });

    assert.deepEqual(await h.rpc('sidebarThreadStatuses', { threadIds: [] }), {});
    assert.equal(h.hostCalls.length, hostCallsBefore, 'sidebarThreadStatuses must make zero host RPC calls');
    assert.equal(h.harness.inspection.sdk.calls.length, sdkCallsBefore, 'sidebarThreadStatuses must make zero SDK calls');
  } finally {
    await h.cleanup();
    await ws.cleanup();
  }
});
