import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { snapshot, threadRuntime } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import type { DelegationChoice, DelegationDefaults, DelegationRole, DelegationState } from '../src/handoff/delegation.ts';
import { DEFAULT_AIF_PROJECT_CONFIG, isDefaultAifProjectConfig, type AifProjectConfigData } from '../src/project/aif-config.ts';

const pick = (providerId: string, model: string): DelegationChoice => ({ mode: 'bb', providerId, model });
const DEFAULTS: DelegationDefaults = {
  implement: pick('devin', 'swe-2-flash'),
  research: pick('codex', 'gpt-6.2-luna'),
  research2: { mode: 'self' },
  research3: { mode: 'self' },
  verify: pick('anthropic', 'claude-opus-4-5'),
  review: pick('openai', 'gpt-6.2-pro'),
};
const APPLIED_KEY = 'delegation-defaults-applied:host_test:/project';
const writes = (h: { hostCalls: { method: string; input: any }[] }) =>
  h.hostCalls.filter(c => c.method === 'setDelegation').map(c => c.input as { role?: DelegationRole; choice: DelegationChoice });

async function setup(options?: { configured?: boolean; aifConfig?: AifProjectConfigData | null }) {
  const configured = options?.configured ?? true;
  let aifConfig: AifProjectConfigData | null = options?.aifConfig !== undefined ? structuredClone(options.aifConfig) : null;
  let aifConfigTrackedInGit: boolean | null = false;
  let aifConfigUntouchedDefault: boolean | 'omit' | undefined = undefined;
  let onBeforeReadAifConfig: (() => Promise<void> | void) | null = null;
  let onBeforeDelegation: (() => Promise<void> | void) | null = null;
  let onBeforeSetDelegation: ((role: DelegationRole) => Promise<void> | void) | null = null;
  let writeAifConfigFailure: 'none' | 'throw' | 'error' | 'skippedProtected' = 'none';
  let envId = 'env_test';
  const state: DelegationState = {
    choice: { mode: 'self' },
    research: { mode: 'self' },
    research2: { mode: 'self' },
    research3: { mode: 'self' },
    verify: { mode: 'self' },
    review: { mode: 'self' },
    configured, foreign: null, error: null,
  };
  const hostCalls: { method: string; input: any }[] = [];
  const value = snapshot({ configured, profile: configured ? 'upstream' : 'none' });
  value.actions = workflowActions(value);
  const makeThread = () => makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: envId, status: 'idle', runtime: threadRuntime('idle') });
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      threads: { get: async () => makeThread(), list: async () => [] },
      environments: { get: async () => ({ id: envId, projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
      providers: { list: async () => [] },
    },
    experimental_callHostRpc: async call => {
      hostCalls.push({ method: call.method, input: structuredClone(call.input) });
      if (call.method === 'collect') return structuredClone(value);
      if (call.method === 'delegation') {
        if (onBeforeDelegation) await onBeforeDelegation();
        return structuredClone(state);
      }
      if (call.method === 'setDelegation') {
        const input = call.input as { choice: DelegationChoice; role?: DelegationRole };
        const role = input.role ?? 'implement';
        if (onBeforeSetDelegation) await onBeforeSetDelegation(role);
        if (role === 'implement') state.choice = input.choice; else state[role] = input.choice;
        return structuredClone(state);
      }
      if (call.method === 'localVersions') return { aif: null, aifhub: null, aifhubProfile: null };
      if (call.method === 'handoffReadProjectConfig') return { exists: false, raw: null, parsed: null, trackedInGit: false, error: null };
      if (call.method === 'readAifConfig') {
        if (onBeforeReadAifConfig) await onBeforeReadAifConfig();
        const computedUntouched =
          aifConfigUntouchedDefault === 'omit'
            ? undefined
            : aifConfigUntouchedDefault !== undefined
              ? aifConfigUntouchedDefault
              : isDefaultAifProjectConfig(aifConfig ?? DEFAULT_AIF_PROJECT_CONFIG);
        return {
          exists: aifConfig !== null,
          configured: state.configured,
          trackedInGit: aifConfigTrackedInGit,
          gitIgnored: false,
          ...(computedUntouched !== undefined ? { untouchedDefault: computedUntouched } : {}),
          config: structuredClone(aifConfig ?? DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      if (call.method === 'writeAifConfig') {
        if (writeAifConfigFailure === 'throw') throw new Error('transient host write error');
        if (writeAifConfigFailure === 'error') {
          return {
            exists: aifConfig !== null,
            configured: state.configured,
            trackedInGit: aifConfigTrackedInGit,
            gitIgnored: false,
            config: structuredClone(aifConfig ?? DEFAULT_AIF_PROJECT_CONFIG),
            error: 'Некорректный YAML в .ai-factory/config.yaml',
          };
        }
        if (writeAifConfigFailure === 'skippedProtected') {
          return {
            exists: true,
            configured: state.configured,
            trackedInGit: aifConfigTrackedInGit,
            gitIgnored: false,
            untouchedDefault: false,
            skippedProtected: true,
            config: structuredClone(aifConfig ?? DEFAULT_AIF_PROJECT_CONFIG),
            error: null,
          };
        }
        const patch = (call.input as { patch: { language?: any; workflow?: any; git?: any } }).patch;
        const base = aifConfig ?? structuredClone(DEFAULT_AIF_PROJECT_CONFIG);
        aifConfig = {
          language: { ...base.language, ...(patch.language ?? {}) },
          workflow: { ...base.workflow, ...(patch.workflow ?? {}) },
          git: { ...base.git, ...(patch.git ?? {}) },
        };
        return {
          exists: true,
          configured: state.configured,
          trackedInGit: aifConfigTrackedInGit,
          gitIgnored: false,
          config: structuredClone(aifConfig),
          error: null,
        };
      }
      throw new Error(`unexpected host rpc ${call.method}`);
    },
  });
  await plugin(h.bb);
  return {
    ...h,
    state,
    value,
    hostCalls,
    getAifConfig: () => aifConfig,
    setAifConfig: (next: AifProjectConfigData | null) => { aifConfig = next ? structuredClone(next) : null; },
    setTrackedInGit: (tracked: boolean | null) => { aifConfigTrackedInGit = tracked; },
    setUntouchedDefault: (v: boolean | 'omit' | undefined) => { aifConfigUntouchedDefault = v; },
    setOnBeforeReadAifConfig: (fn: (() => Promise<void> | void) | null) => { onBeforeReadAifConfig = fn; },
    setOnBeforeDelegation: (fn: (() => Promise<void> | void) | null) => { onBeforeDelegation = fn; },
    setOnBeforeSetDelegation: (fn: ((role: DelegationRole) => Promise<void> | void) | null) => { onBeforeSetDelegation = fn; },
    setWriteAifConfigFailure: (mode: 'none' | 'throw' | 'error' | 'skippedProtected') => { writeAifConfigFailure = mode; },
    setEnvId: (next: string) => { envId = next; },
  };
}

test('from-project stores all six project roles as plugin-wide defaults; an all-self project has nothing to take', async () => {
  const h = await setup();
  try {
    h.state.choice = pick('devin', 'swe-2-flash');
    h.state.research = pick('codex', 'gpt-6.2-luna');
    h.state.verify = pick('anthropic', 'claude-opus-4-5');
    h.state.review = pick('openai', 'gpt-6.2-pro');
    await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'from-project' });
    assert.deepEqual(await h.bb.storage.kv.get('delegation-defaults'), DEFAULTS);
    h.state.choice = { mode: 'self' }; h.state.research = { mode: 'self' };
    h.state.verify = { mode: 'self' }; h.state.review = { mode: 'self' };
    await assert.rejects(h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'from-project' }), /брать нечего/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('defaults auto-apply once to a configured all-self project and name what was written', async () => {
  const h = await setup();
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const first = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
    assert.ok(first.appliedDefaults.startsWith('Применены модели по умолчанию'));
    assert.match(first.appliedDefaults, /Код — devin\/swe-2-flash/);
    assert.match(first.appliedDefaults, /Проверка — anthropic\/claude-opus-4-5/);
    assert.match(first.appliedDefaults, /Ревью — openai\/gpt-6\.2-pro/);
    assert.deepEqual(writes(h).map(c => c.role ?? 'implement'), ['implement', 'research', 'research2', 'research3', 'verify', 'review']);
    assert.ok(await h.bb.storage.kv.get(APPLIED_KEY));
    const count = writes(h).length;
    const second = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
    assert.equal(second.appliedDefaults, null);
    assert.equal(writes(h).length, count);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('auto-apply stays off for a configured role, an existing mark, missing defaults or an unconfigured project', async () => {
  const scenarios: Array<(h: Awaited<ReturnType<typeof setup>>) => Promise<void>> = [
    async h => { await h.bb.storage.kv.set('delegation-defaults', DEFAULTS); h.state.choice = pick('devin', 'swe-2-flash'); },
    async h => { await h.bb.storage.kv.set('delegation-defaults', DEFAULTS); h.state.verify = pick('anthropic', 'claude-opus-4-5'); },
    async h => { await h.bb.storage.kv.set('delegation-defaults', DEFAULTS); h.state.review = pick('openai', 'gpt-6.2-pro'); },
    async h => { await h.bb.storage.kv.set('delegation-defaults', DEFAULTS); await h.bb.storage.kv.set(APPLIED_KEY, new Date().toISOString()); },
    async () => {},
    async h => { await h.bb.storage.kv.set('delegation-defaults', DEFAULTS); h.state.configured = false; },
  ];
  for (const prepare of scenarios) {
    const h = await setup();
    try {
      await prepare(h);
      const view = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
      assert.equal(view.appliedDefaults, null);
      assert.equal(writes(h).length, 0);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('a foreign phases.implement is skipped while the research and checker defaults still apply', async () => {
  const h = await setup();
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    h.state.foreign = 'other';
    const view = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
    assert.deepEqual(writes(h).map(c => c.role ?? 'implement'), ['research', 'research2', 'research3', 'verify', 'review']);
    assert.equal(h.state.choice.mode, 'self');
    assert.equal(h.state.research.mode, 'bb');
    assert.equal(h.state.verify.mode, 'bb');
    assert.equal(h.state.review.mode, 'bb');
    assert.match(view.appliedDefaults, /Разведчик 1 — codex\/gpt-6\.2-luna/);
    assert.match(view.appliedDefaults, /Проверка — anthropic\/claude-opus-4-5/);
    assert.match(view.appliedDefaults, /Ревью — openai\/gpt-6\.2-pro/);
    assert(!view.appliedDefaults.includes('Код —'));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a manual role save marks the project so stored defaults never auto-apply', async () => {
  const h = await setup();
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await h.harness.behavior.callRpc('setDelegation', { threadId: 'thr_test', role: 'implement', choice: { mode: 'self' } });
    assert.ok(await h.bb.storage.kv.get(APPLIED_KEY));
    const count = writes(h).length;
    const view = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
    assert.equal(view.appliedDefaults, null);
    assert.equal(writes(h).length, count);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('apply writes every default role and clear removes the stored defaults from the view', async () => {
  const h = await setup();
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const applied = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }) as any;
    assert.equal(writes(h).length, 6);
    assert.deepEqual(writes(h).map(c => c.role ?? 'implement'), ['implement', 'research', 'research2', 'research3', 'verify', 'review']);
    assert.deepEqual(applied.defaults, DEFAULTS);
    const cleared = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'clear' }) as any;
    assert.equal(await h.bb.storage.kv.get('delegation-defaults'), undefined);
    assert.equal(cleared.defaults, null);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('legacy 4-key delegation-defaults in KV parses cleanly and auto-applies with verify and review defaulted to self', async () => {
  const h = await setup();
  try {
    const legacy = {
      implement: pick('devin', 'swe-2-flash'),
      research: pick('codex', 'gpt-6.2-luna'),
      research2: { mode: 'self' },
      research3: { mode: 'self' },
    };
    await h.bb.storage.kv.set('delegation-defaults', legacy);
    const view = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' }) as any;
    assert.ok(view.appliedDefaults?.startsWith('Применены модели по умолчанию'));
    assert.deepEqual(view.defaults, { ...legacy, verify: { mode: 'self' }, review: { mode: 'self' } });
    assert.deepEqual(h.state.verify, { mode: 'self' });
    assert.deepEqual(h.state.review, { mode: 'self' });
    assert.deepEqual(h.state.choice, legacy.implement);
    assert.deepEqual(h.state.research, legacy.research);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('from-project captures Handoff settings alongside AI Factory roles, apply restores both, and clear removes both', async () => {
  const h = await setup();
  try {
    h.state.choice = pick('devin', 'swe-2-flash');
    h.state.verify = pick('anthropic', 'claude-opus-4-5');
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-6.2-pro', reasoningLevel: 'high', serviceTier: null },
        fixerModel: { providerId: 'devin', model: 'swe-2-1-medium', reasoningLevel: 'max', serviceTier: null },
        fixerStrongModel: { providerId: 'anthropic', model: 'claude-opus-4-5', reasoningLevel: 'high', serviceTier: null },
        explore: true,
        grilling: true,
        runPostVerify: true,
        autoReworkDelayMinutes: 5,
      },
    });
    const saved = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'from-project' }) as any;
    assert.equal(saved.handoffDefaults.planner.model, 'gpt-6.2-pro');
    assert.equal(saved.handoffDefaults.fixerModel.model, 'swe-2-1-medium');
    assert.equal(saved.handoffDefaults.fixerStrongModel.model, 'claude-opus-4-5');
    assert.equal(saved.handoffDefaults.coder.model, 'swe-2-flash');
    assert.equal(saved.handoffDefaults.verifier.model, 'claude-opus-4-5');
    assert.equal(saved.handoffDefaults.explore, true);
    assert.equal(saved.handoffDefaults.grilling, true);
    assert.equal(saved.handoffDefaults.autoReworkDelayMinutes, 5);

    // Wipe project Handoff overrides and delegation roles, then apply defaults back.
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {},
      inheritKeys: ['planner', 'fixerModel', 'fixerStrongModel', 'coder', 'verifier', 'explore', 'grilling', 'runPostVerify', 'autoReworkDelayMinutes'],
    });
    h.state.choice = { mode: 'self' };
    h.state.verify = { mode: 'self' };
    await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' });
    const bundle = await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(bundle.overrides.planner.model, 'gpt-6.2-pro');
    assert.equal(bundle.overrides.fixerModel.model, 'swe-2-1-medium');
    assert.equal(bundle.overrides.fixerStrongModel.model, 'claude-opus-4-5');
    assert.equal(bundle.overrides.explore, true);
    assert.equal(bundle.overrides.autoReworkDelayMinutes, 5);
    assert.equal(h.state.choice.mode, 'bb');
    assert.equal(h.state.verify.mode, 'bb');

    const cleared = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'clear' }) as any;
    assert.equal(cleared.defaults, null);
    assert.equal(cleared.handoffDefaults, null);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('from-project succeeds when AI Factory roles are all self if Handoff overrides exist', async () => {
  const h = await setup();
  try {
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {
        fixerModel: { providerId: 'devin', model: 'swe-2-1-medium', reasoningLevel: 'max', serviceTier: null },
        autoReworkDelayMinutes: 3,
      },
    });
    const saved = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'from-project' }) as any;
    assert.equal(saved.defaults, null);
    assert.equal(saved.handoffDefaults.fixerModel.model, 'swe-2-1-medium');
    assert.equal(saved.handoffDefaults.autoReworkDelayMinutes, 3);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('status RPC auto-applies saved AI Factory and Handoff defaults once AI Factory is installed from scratch', async () => {
  const h = await setup({ configured: false });
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'global',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-6.2-pro', reasoningLevel: 'high', serviceTier: null },
        fixerModel: { providerId: 'devin', model: 'swe-2-1-medium', reasoningLevel: 'max', serviceTier: null },
        explore: true,
        autoReworkDelayMinutes: 4,
      },
    });

    // Before AI Factory is installed in the folder, status must NOT apply or mark defaults.
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(writes(h).length, 0);
    assert.equal(await h.bb.storage.kv.get(APPLIED_KEY), undefined);

    // Simulate AI Factory freshly installed in this folder.
    h.state.configured = true;
    h.value.configured = true;
    h.value.profile = 'upstream';
    h.value.actions = workflowActions(h.value);

    // First status call after installation applies both AI Factory roles and Handoff project overrides without opening settings.
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(writes(h).length, 6);
    assert.equal(h.state.choice.mode, 'bb');
    assert.equal(h.state.verify.mode, 'bb');
    assert.ok(await h.bb.storage.kv.get(APPLIED_KEY));

    const projectSettings = await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(projectSettings.overrides.planner.model, 'gpt-6.2-pro');
    assert.equal(projectSettings.overrides.fixerModel.model, 'swe-2-1-medium');
    assert.equal(projectSettings.overrides.explore, true);
    assert.equal(projectSettings.overrides.autoReworkDelayMinutes, 4);

    // Subsequent status calls do not re-apply.
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(writes(h).length, 6);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('unified default profile captures and restores mode, roles, Handoff cycle, and config.yaml, and auto-applies on thread.idle after fresh install', async () => {
  const customConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict', improve_check: true, plan_mode: 'full' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop', branch_prefix: 'feat/', skip_push_after_commit: true },
  };
  const h = await setup({ configured: true, aifConfig: customConfig });
  try {
    h.state.choice = { mode: 'bb', providerId: 'devin', model: 'swe-2-flash', reasoning: 'high', parallel: 4 };
    await h.harness.behavior.callRpc('setWorkflowMode', { threadId: 'thr_test', mode: 'handoff' });
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {
        planner: { providerId: 'codex', model: 'gpt-6.2-pro', reasoningLevel: 'high', serviceTier: null },
        runPlanImprove: true,
        reviewStrategy: 'search_then_close',
        verifyMaxFixAttempts: 4,
        fixEscalateAfter: 2,
      },
    });

    const saved = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'from-project' }) as any;
    assert.equal(saved.workflowModeDefault, 'handoff');
    assert.equal(saved.defaults.implement.parallel, 4);
    assert.equal(saved.handoffDefaults.planner.model, 'gpt-6.2-pro');
    assert.equal(saved.handoffDefaults.runPlanImprove, true);
    assert.equal(saved.handoffDefaults.reviewStrategy, 'search_then_close');
    assert.equal(saved.handoffDefaults.verifyMaxFixAttempts, 4);
    assert.equal(saved.handoffDefaults.fixEscalateAfter, 2);
    assert.deepEqual(saved.aifConfigDefaults, customConfig);

    // Simulate a fresh unconfigured repo (clear project-level settings, mark unconfigured, drop applied marker)
    await h.bb.storage.kv.delete(APPLIED_KEY);
    await h.harness.behavior.callRpc('setWorkflowMode', { threadId: 'thr_test', mode: 'off' });
    await h.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {},
      inheritKeys: ['planner', 'coder', 'runPlanImprove', 'reviewStrategy', 'verifyMaxFixAttempts', 'fixEscalateAfter'],
    });
    h.state.choice = { mode: 'self' };
    h.state.configured = false;
    h.value.configured = false;
    h.value.profile = 'none';
    h.value.actions = workflowActions(h.value);
    h.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);

    // Observe the unconfigured checkout before installation (sets fresh-install-pending marker)
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    // Finish an install turn: AI Factory is now configured on disk -> thread.idle auto-applies the full unified profile immediately!
    h.state.configured = true;
    h.value.configured = true;
    h.value.profile = 'upstream';
    h.value.actions = workflowActions(h.value);
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'AI Factory установлен.',
    });

    assert.equal(h.state.choice.mode, 'bb');
    assert.equal((h.state.choice as any).parallel, 4);
    assert.deepEqual(h.getAifConfig(), customConfig);
    const wfAfter = await h.harness.behavior.callRpc('workflowMode', { threadId: 'thr_test' }) as any;
    assert.equal(wfAfter.mode, 'handoff');
    const hsAfter = await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(hsAfter.overrides.planner.model, 'gpt-6.2-pro');
    assert.equal(hsAfter.overrides.runPlanImprove, true);
    assert.equal(hsAfter.overrides.reviewStrategy, 'search_then_close');

    // Clear removes all 4 unified profile layers
    const cleared = await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'clear' }) as any;
    assert.equal(cleared.defaults, null);
    assert.equal(cleared.handoffDefaults, null);
    assert.equal(cleared.aifConfigDefaults, null);
    assert.equal(cleared.workflowModeDefault, null);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('opening status, aifProjectConfig, or handoffSettings on an existing configured project never overwrites config.yaml or settings', async () => {
  const existingConfig: AifProjectConfigData = {
    language: { ui: 'en', artifacts: 'en', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'lenient' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop', branch_prefix: 'task/' },
  };
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'main', branch_prefix: 'feature/' },
  };
  const h = await setup({ configured: true, aifConfig: existingConfig });
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await h.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await h.bb.storage.kv.set('workflow-mode-default', 'handoff');

    // Reading status, aifProjectConfig, and handoffSettings on an existing configured repo must be read-only
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    await h.harness.behavior.callRpc('aifProjectConfig', { threadId: 'thr_test' });
    await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' });

    assert.equal(writes(h).length, 0);
    assert.equal(h.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
    assert.deepEqual(h.getAifConfig(), existingConfig);
    assert.equal(await h.bb.storage.kv.get(APPLIED_KEY), undefined);
    const wf = await h.harness.behavior.callRpc('workflowMode', { threadId: 'thr_test' }) as any;
    assert.equal(wf.mode, 'off');

    // Even opening delegation tab on an existing project must never overwrite existing config.yaml
    await h.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    assert.equal(h.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
    assert.deepEqual(h.getAifConfig(), existingConfig);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('stale path marker never overwrites customized or git-tracked config.yaml or a different environment at the same path', async () => {
  const existingCustomConfig: AifProjectConfigData = {
    language: { ui: 'en', artifacts: 'en', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'lenient' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'main' },
  };
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };
  const h = await setup({ configured: false, aifConfig: null });
  try {
    await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await h.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);

    // 1. Observe unconfigured folder at /project on env_test
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    // 2. Replace checkout at same path with an existing repo that has customized (even untracked) config.yaml
    h.state.configured = true;
    h.value.configured = true;
    h.value.profile = 'upstream';
    h.value.actions = workflowActions(h.value);
    h.setAifConfig(existingCustomConfig);
    h.setTrackedInGit(false);

    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(h.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
    assert.deepEqual(h.getAifConfig(), existingCustomConfig);

    // 2b. Even a stock-default config.yaml that is tracked in Git must never be overwritten automatically
    const hTracked = await setup({ configured: false, aifConfig: null });
    try {
      await hTracked.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
      await hTracked.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      hTracked.state.configured = true;
      hTracked.value.configured = true;
      hTracked.value.profile = 'upstream';
      hTracked.value.actions = workflowActions(hTracked.value);
      hTracked.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
      hTracked.setTrackedInGit(true);
      await hTracked.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      assert.equal(hTracked.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
      assert.deepEqual(hTracked.getAifConfig(), DEFAULT_AIF_PROJECT_CONFIG);
    } finally { await hTracked.harness.lifecycle.dispose(); }

    // 3. Even with stock default config.yaml, if a DIFFERENT environmentId mounts /project, old marker must not apply
    const h2 = await setup({ configured: false, aifConfig: null });
    try {
      await h2.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
      await h2.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      h2.setEnvId('env_other_checkout');
      h2.state.configured = true;
      h2.value.configured = true;
      h2.value.profile = 'upstream';
      h2.value.actions = workflowActions(h2.value);
      h2.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
      await h2.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      assert.equal(h2.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
      assert.deepEqual(h2.getAifConfig(), DEFAULT_AIF_PROJECT_CONFIG);
    } finally { await h2.harness.lifecycle.dispose(); }
  } finally { await h.harness.lifecycle.dispose(); }
});

test('writeAifConfig failure leaves profile retryable for both manual apply and fresh-install auto-apply, and opening delegation does not cancel pending config apply', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };

  // A. Manual apply: exception and host error must reject (surface partial failure) and NOT markApplied
  for (const mode of ['throw', 'error'] as const) {
    const h = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
    try {
      await h.bb.storage.kv.set('delegation-defaults', DEFAULTS);
      await h.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
      h.setWriteAifConfigFailure(mode);
      await assert.rejects(
        h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
        /Профиль применён частично/,
        `manual apply must surface partial failure on ${mode}`,
      );
      assert.equal(await h.bb.storage.kv.get(APPLIED_KEY), undefined, `manual apply must not markApplied on ${mode}`);
      // Once host recovers, retry applies config.yaml and marks applied
      h.setWriteAifConfigFailure('none');
      await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' });
      assert.deepEqual(h.getAifConfig(), savedDefaultsConfig);
      assert.ok(await h.bb.storage.kv.get(APPLIED_KEY));
    } finally { await h.harness.lifecycle.dispose(); }
  }

  // B. Auto-apply: after delegation succeeds and writeAifConfig fails, next status retries ONLY config.yaml
  const hAuto = await setup({ configured: false, aifConfig: null });
  try {
    await hAuto.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hAuto.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hAuto.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hAuto.state.configured = true;
    hAuto.value.configured = true;
    hAuto.value.profile = 'upstream';
    hAuto.value.actions = workflowActions(hAuto.value);
    hAuto.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hAuto.setWriteAifConfigFailure('throw');

    await hAuto.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hAuto.state.choice.mode, 'bb');
    assert.equal(hAuto.hostCalls.filter(c => c.method === 'writeAifConfig').length, 1);
    assert.equal(await hAuto.bb.storage.kv.get(APPLIED_KEY), undefined);

    // Host recovers: next status must retry writeAifConfig even though delegation roles are already non-self
    hAuto.setWriteAifConfigFailure('none');
    await hAuto.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hAuto.hostCalls.filter(c => c.method === 'writeAifConfig').length, 2);
    assert.deepEqual(hAuto.getAifConfig(), savedDefaultsConfig);
    assert.ok(await hAuto.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hAuto.harness.lifecycle.dispose(); }

  // C. Opening delegation tab right after fresh install must not extinguish pending config.yaml auto-apply
  const hTab = await setup({ configured: false, aifConfig: null });
  try {
    await hTab.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hTab.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hTab.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hTab.state.configured = true;
    hTab.value.configured = true;
    hTab.value.profile = 'upstream';
    hTab.value.actions = workflowActions(hTab.value);
    hTab.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);

    await hTab.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    await hTab.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.deepEqual(hTab.getAifConfig(), savedDefaultsConfig);
    assert.ok(await hTab.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hTab.harness.lifecycle.dispose(); }
});

test('auto-apply refuses trackedInGit=null, untouchedDefault=false, and never overwrites concurrent manual setAifProjectConfig', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };

  // 1. trackedInGit === null (unknown git state) -> must NOT auto-write
  const hNull = await setup({ configured: false, aifConfig: null });
  try {
    await hNull.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hNull.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hNull.state.configured = true;
    hNull.value.configured = true;
    hNull.value.profile = 'upstream';
    hNull.value.actions = workflowActions(hNull.value);
    hNull.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hNull.setTrackedInGit(null);
    await hNull.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hNull.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
  } finally { await hNull.harness.lifecycle.dispose(); }

  // 2. untouchedDefault === false (e.g. raw file had invalid `git.base_branch: bad..branch`) -> must NOT auto-write
  const hDirtyRaw = await setup({ configured: false, aifConfig: null });
  try {
    await hDirtyRaw.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hDirtyRaw.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hDirtyRaw.state.configured = true;
    hDirtyRaw.value.configured = true;
    hDirtyRaw.value.profile = 'upstream';
    hDirtyRaw.value.actions = workflowActions(hDirtyRaw.value);
    hDirtyRaw.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hDirtyRaw.setTrackedInGit(false);
    hDirtyRaw.setUntouchedDefault(false);
    await hDirtyRaw.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hDirtyRaw.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
  } finally { await hDirtyRaw.harness.lifecycle.dispose(); }

  // 3. Concurrent manual setAifProjectConfig (`release`) during status auto-apply (`develop`): manual `release` must win
  const hRace = await setup({ configured: false, aifConfig: null });
  try {
    await hRace.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hRace.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hRace.state.configured = true;
    hRace.value.configured = true;
    hRace.value.profile = 'upstream';
    hRace.value.actions = workflowActions(hRace.value);
    hRace.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);

    // Start manual save FIRST and hold its config write queue slightly via Promise, while status auto-apply runs concurrently
    let manualStarted!: () => void;
    const manualStartedPromise = new Promise<void>(r => { manualStarted = r; });
    hRace.setOnBeforeReadAifConfig(async () => {
      await manualStartedPromise;
    });

    const manualPromise = (async () => {
      const p = hRace.harness.behavior.callRpc('setAifProjectConfig', {
        threadId: 'thr_test',
        patch: { git: { base_branch: 'release' } },
      });
      manualStarted();
      return p;
    })();
    const statusPromise = hRace.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    await Promise.all([manualPromise, statusPromise]);
    assert.equal(hRace.getAifConfig()?.git.base_branch, 'release');
  } finally { await hRace.harness.lifecycle.dispose(); }
});

test('auto-apply protects missing git-tracked/unknown-git config.yaml and omitted untouchedDefault', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };

  // 1 & 2. exists=false with trackedInGit=true or trackedInGit=null must NEVER auto-write config.yaml
  for (const tracked of [true, null] as const) {
    const h = await setup({ configured: false, aifConfig: null });
    try {
      await h.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
      await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      h.state.configured = true;
      h.value.configured = true;
      h.value.profile = 'upstream';
      h.value.actions = workflowActions(h.value);
      h.setAifConfig(null);
      h.setTrackedInGit(tracked);
      await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      assert.equal(
        h.hostCalls.filter(c => c.method === 'writeAifConfig').length,
        0,
        `must not auto-write missing config.yaml when trackedInGit=${String(tracked)}`,
      );
    } finally { await h.harness.lifecycle.dispose(); }
  }

  // 3. exists=true with omitted untouchedDefault (undefined) must NOT fall back to normalized config
  const hOmit = await setup({ configured: false, aifConfig: null });
  try {
    await hOmit.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hOmit.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hOmit.state.configured = true;
    hOmit.value.configured = true;
    hOmit.value.profile = 'upstream';
    hOmit.value.actions = workflowActions(hOmit.value);
    hOmit.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hOmit.setTrackedInGit(false);
    hOmit.setUntouchedDefault('omit');
    await hOmit.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hOmit.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
  } finally { await hOmit.harness.lifecycle.dispose(); }
});

test('defaults auto-apply and manual apply re-check active Handoff run right before writing config.yaml', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };
  const insertActiveTask = (db: any) => {
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, root_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('hproj_1', 'Test', '/project', nowIso, nowIso);
    db.prepare(
      `INSERT OR IGNORE INTO aifh_project_bindings (project_id, bb_project_id, host_id, root_path, root_key, path_flavor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('hproj_1', 'proj_test', 'host_test', '/project', '/project', 'posix', nowIso);
    db.prepare(
      `INSERT INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('htask_race', 'hproj_1', 'Race Task', 'desc', 'implementing', 1, nowIso, nowIso);
  };

  // A. Auto-apply: active Handoff starts while awaiting readAifConfig -> MUST NOT write config.yaml or markApplied
  const hAuto = await setup({ configured: false, aifConfig: null });
  try {
    await hAuto.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hAuto.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hAuto.state.configured = true;
    hAuto.value.configured = true;
    hAuto.value.profile = 'upstream';
    hAuto.value.actions = workflowActions(hAuto.value);
    hAuto.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hAuto.setOnBeforeReadAifConfig(() => {
      insertActiveTask(hAuto.bb.storage.database());
    });

    await hAuto.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hAuto.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
    assert.equal(await hAuto.bb.storage.kv.get(APPLIED_KEY), undefined);
  } finally { await hAuto.harness.lifecycle.dispose(); }

  // B. Manual apply: active Handoff starts after initial activeRun check (during delegation host call) -> MUST NOT write config.yaml or markApplied
  const hManual = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hManual.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hManual.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    hManual.setOnBeforeDelegation(() => {
      insertActiveTask(hManual.bb.storage.database());
    });

    await assert.rejects(
      hManual.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
      /Профиль применён частично/,
    );
    assert.equal(hManual.hostCalls.filter(c => c.method === 'writeAifConfig').length, 0);
    assert.equal(await hManual.bb.storage.kv.get(APPLIED_KEY), undefined);
  } finally { await hManual.harness.lifecycle.dispose(); }
});

test('failed manual re-apply clears stale full-applied marker and failed setAifProjectConfig does not markApplied', async () => {
  const firstDefaults: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };
  const updatedDefaults: AifProjectConfigData = {
    ...firstDefaults,
    git: { ...firstDefaults.git, base_branch: 'release' },
  };

  // A. First apply succeeds (full=true), then re-apply fails -> stale full marker MUST be cleared
  const h = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await h.bb.storage.kv.set('aif-config-defaults', firstDefaults);
    await h.bb.storage.kv.set('workflow-mode-default', 'aif');
    await h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' });
    assert.ok(await h.bb.storage.kv.get(APPLIED_KEY));

    await h.bb.storage.kv.set('aif-config-defaults', updatedDefaults);
    h.setWriteAifConfigFailure('error');
    await assert.rejects(
      h.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
      /Профиль применён частично/,
    );
    assert.equal(await h.bb.storage.kv.get(APPLIED_KEY), undefined, 'stale full-applied marker must be cleared on partial failure');
    const partial = await h.bb.storage.kv.get<Record<string, string>>('delegation-defaults-parts:host_test:/project');
    assert.ok(partial?.mode);
    assert.equal(partial?.config, undefined);
  } finally { await h.harness.lifecycle.dispose(); }

  // B. Direct setAifProjectConfig returning result.error must NOT markApplied or erase fresh install marker
  const hDirect = await setup({ configured: false, aifConfig: null });
  try {
    await hDirect.bb.storage.kv.set('aif-config-defaults', firstDefaults);
    await hDirect.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hDirect.state.configured = true;
    hDirect.value.configured = true;
    hDirect.value.profile = 'upstream';
    hDirect.value.actions = workflowActions(hDirect.value);
    hDirect.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hDirect.setWriteAifConfigFailure('error');

    const res = await hDirect.harness.behavior.callRpc('setAifProjectConfig', {
      threadId: 'thr_test',
      patch: { git: { base_branch: 'release' } },
    }) as any;
    assert.ok(res.error);
    assert.equal(await hDirect.bb.storage.kv.get(APPLIED_KEY), undefined);
    assert.ok(await hDirect.bb.storage.kv.get('aif-fresh-install-pending:host_test:/project'));
  } finally { await hDirect.harness.lifecycle.dispose(); }
});

test('round-5 regressions: auto-apply skips delegation on active Handoff with readOnly, respects skippedProtected, and manual role error clears stale applied marker', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };
  const insertActiveTask = (db: any) => {
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, root_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('hproj_r5', 'Test', '/project', nowIso, nowIso);
    db.prepare(
      `INSERT OR IGNORE INTO aifh_project_bindings (project_id, bb_project_id, host_id, root_path, root_key, path_flavor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('hproj_r5', 'proj_test', 'host_test', '/project', '/project', 'posix', nowIso);
    db.prepare(
      `INSERT OR IGNORE INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('htask_r5', 'hproj_r5', 'Active Task', 'desc', 'implementing', 1, nowIso, nowIso);
  };

  // 1. Auto-apply delegation: reads delegation with readOnly=true and writes 0 roles when active Handoff starts during delegation read
  const hAutoDel = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hAutoDel.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    hAutoDel.setOnBeforeDelegation(() => {
      insertActiveTask(hAutoDel.bb.storage.database());
    });
    await hAutoDel.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    const delCalls = hAutoDel.hostCalls.filter(c => c.method === 'delegation');
    assert.ok(delCalls.length >= 1);
    assert.equal(delCalls[0].input.readOnly, true);
    assert.equal(writes(hAutoDel).length, 0);
    assert.equal(await hAutoDel.bb.storage.kv.get(APPLIED_KEY), undefined);
  } finally { await hAutoDel.harness.lifecycle.dispose(); }

  // 2. Auto-apply config: host returns skippedProtected=true -> preserves existing config and clears fresh install marker
  const hSkip = await setup({ configured: false, aifConfig: null });
  try {
    await hSkip.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hSkip.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    hSkip.state.configured = true;
    hSkip.value.configured = true;
    hSkip.value.profile = 'upstream';
    hSkip.value.actions = workflowActions(hSkip.value);
    hSkip.setAifConfig({ ...DEFAULT_AIF_PROJECT_CONFIG, git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'release' } });
    hSkip.setUntouchedDefault(true);
    hSkip.setWriteAifConfigFailure('skippedProtected');
    await hSkip.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hSkip.getAifConfig()?.git.base_branch, 'release');
    assert.equal(await hSkip.bb.storage.kv.get('aif-fresh-install-pending:host_test:/project'), undefined);
  } finally { await hSkip.harness.lifecycle.dispose(); }

  // 3. Manual re-apply: first apply succeeds (full=true), second apply writes `implement` then fails on `research` -> clears stale APPLIED_KEY & saves partial state without `delegation`
  const hRoleErr = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hRoleErr.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hRoleErr.bb.storage.kv.set('workflow-mode-default', 'aif');
    await hRoleErr.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' });
    assert.ok(await hRoleErr.bb.storage.kv.get(APPLIED_KEY));

    const updatedDefaults: DelegationDefaults = { ...DEFAULTS, implement: pick('devin', 'swe-2-pro') };
    await hRoleErr.bb.storage.kv.set('delegation-defaults', updatedDefaults);
    hRoleErr.setOnBeforeSetDelegation(role => {
      if (role === 'research') throw new Error('disk full writing research');
    });
    await assert.rejects(
      hRoleErr.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
      /Профиль применён частично/,
    );
    assert.equal(await hRoleErr.bb.storage.kv.get(APPLIED_KEY), undefined, 'stale full marker must be cleared on delegation role write error');
    const partial = await hRoleErr.bb.storage.kv.get<Record<string, string>>('delegation-defaults-parts:host_test:/project');
    assert.equal(partial?.delegation, undefined);
    assert.ok(partial?.mode);
  } finally { await hRoleErr.harness.lifecycle.dispose(); }
});

test('round-6 regressions: all delegation reads are readOnly, workflow_modes exception clears stale applied marker, partial auto-roles retry cleanly, and manual setDelegation serializes with auto-apply', async () => {
  // 1. ALL delegation host reads during `delegation` RPC must pass readOnly=true
  const hRo = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hRo.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hRo.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    const delCalls = hRo.hostCalls.filter(c => c.method === 'delegation');
    assert.ok(delCalls.length >= 2);
    for (const c of delCalls) {
      assert.equal(c.input.readOnly, true, 'every delegation read must pass readOnly: true');
    }
  } finally { await hRo.harness.lifecycle.dispose(); }

  // 2. Exception when writing workflow_modes during manual re-apply must clear stale APPLIED_KEY and record partial state
  const hModeErr = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hModeErr.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hModeErr.bb.storage.kv.set('workflow-mode-default', 'aif');
    await hModeErr.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' });
    assert.ok(await hModeErr.bb.storage.kv.get(APPLIED_KEY));

    const db = hModeErr.bb.storage.database();
    db.exec(`CREATE TRIGGER fail_workflow_modes_insert BEFORE INSERT ON workflow_modes BEGIN SELECT RAISE(ABORT, 'mode write failed'); END;`);
    await assert.rejects(
      hModeErr.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
      /Профиль применён частично/,
    );
    assert.equal(await hModeErr.bb.storage.kv.get(APPLIED_KEY), undefined, 'stale APPLIED_KEY must be cleared when workflow_modes fails');
    const partial = await hModeErr.bb.storage.kv.get<Record<string, unknown>>('delegation-defaults-parts:host_test:/project');
    assert.ok(partial?.delegation);
    assert.equal(partial?.mode, undefined);
  } finally { await hModeErr.harness.lifecycle.dispose(); }

  // 3. Partial auto-apply failure on `research` after writing `implement`: next run retries ONLY remaining roles and succeeds
  const hRetryRoles = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hRetryRoles.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    let failResearch = true;
    hRetryRoles.setOnBeforeSetDelegation(role => {
      if (role === 'research' && failResearch) throw new Error('transient research failure');
    });
    await hRetryRoles.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    assert.equal(hRetryRoles.state.choice.mode, 'bb');
    assert.equal(hRetryRoles.state.research.mode, 'self');
    assert.equal(await hRetryRoles.bb.storage.kv.get(APPLIED_KEY), undefined);

    // Recover and call delegation again: must retry remaining roles without re-writing `implement`
    failResearch = false;
    const writesBeforeRetry = writes(hRetryRoles).length;
    await hRetryRoles.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    const retriedRoles = writes(hRetryRoles).slice(writesBeforeRetry).map(w => w.role ?? 'implement');
    assert.equal(retriedRoles.includes('implement'), false, 'already written implement role should not be overwritten on retry');
    assert.equal(retriedRoles.includes('research'), true);
    assert.equal(retriedRoles.includes('verify'), true);
    assert.equal(retriedRoles.includes('review'), true);
    assert.equal(hRetryRoles.state.research.mode, 'bb');
    assert.equal(hRetryRoles.state.review.mode, 'bb');
    assert.ok(await hRetryRoles.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hRetryRoles.harness.lifecycle.dispose(); }

  // 4. Concurrent manual setDelegation vs auto-apply: manual choice wins and is not overwritten by auto-apply
  const hManualRace = await setup({ configured: true, aifConfig: DEFAULT_AIF_PROJECT_CONFIG });
  try {
    await hManualRace.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    let manualStarted!: () => void;
    const manualStartedPromise = new Promise<void>(r => { manualStarted = r; });
    let holdAutoOnce = true;
    hManualRace.setOnBeforeDelegation(async () => {
      if (holdAutoOnce) {
        holdAutoOnce = false;
        await manualStartedPromise;
      }
    });
    const autoPromise = hManualRace.harness.behavior.callRpc('delegation', { threadId: 'thr_test' });
    const manualChoice = pick('anthropic', 'manual-choice');
    const manualPromise = (async () => {
      const p = hManualRace.harness.behavior.callRpc('setDelegation', {
        threadId: 'thr_test',
        role: 'review',
        choice: manualChoice,
      });
      manualStarted();
      return p;
    })();
    await Promise.all([autoPromise, manualPromise]);
    assert.deepEqual(hManualRace.state.review, manualChoice, 'manual setDelegation must not be overwritten by concurrent auto-apply');
  } finally { await hManualRace.harness.lifecycle.dispose(); }
});

test('round-7 regressions: protected config keeps freshInstallKey for unfinished roles, auto-apply survives DB exceptions without losing role progress, and manual workflow mode beats concurrent auto-apply', async () => {
  const savedDefaultsConfig: AifProjectConfigData = {
    language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
    workflow: { ...DEFAULT_AIF_PROJECT_CONFIG.workflow, verify_mode: 'strict' },
    git: { ...DEFAULT_AIF_PROJECT_CONFIG.git, base_branch: 'develop' },
  };

  // B7: Protected config.yaml must NOT delete freshInstallKey while delegation roles are still unfinished
  const hB7 = await setup({ configured: false, aifConfig: null });
  try {
    await hB7.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hB7.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hB7.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hB7.state.configured = true;
    hB7.value.configured = true;
    hB7.value.profile = 'upstream';
    hB7.value.actions = workflowActions(hB7.value);
    hB7.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);
    hB7.setTrackedInGit(true); // protected!

    let failResearch = true;
    hB7.setOnBeforeSetDelegation(role => {
      if (role === 'research' && failResearch) throw new Error('temp research error');
    });
    await hB7.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hB7.state.choice.mode, 'bb');
    assert.equal(hB7.state.research.mode, 'self');
    assert.ok(await hB7.bb.storage.kv.get('aif-fresh-install-pending:host_test:/project'), 'freshInstallKey must survive while roles remain unfinished');

    // Recover: next `status` call must automatically finish remaining roles!
    failResearch = false;
    await hB7.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hB7.state.research.mode, 'bb');
    assert.equal(hB7.state.review.mode, 'bb');
    assert.ok(await hB7.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hB7.harness.lifecycle.dispose(); }

  // B8: Exception writing workflow_modes during auto-apply must preserve written delegationRoles and allow recovery
  const hB8 = await setup({ configured: false, aifConfig: null });
  try {
    await hB8.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    await hB8.bb.storage.kv.set('workflow-mode-default', 'aif');
    await hB8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hB8.state.configured = true;
    hB8.value.configured = true;
    hB8.value.profile = 'upstream';
    hB8.value.actions = workflowActions(hB8.value);
    const db = hB8.bb.storage.database();
    db.exec(`CREATE TRIGGER fail_wm_auto BEFORE INSERT ON workflow_modes BEGIN SELECT RAISE(ABORT, 'wm temp fail'); END;`);
    await hB8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(hB8.state.choice.mode, 'bb');
    assert.equal(await hB8.bb.storage.kv.get(APPLIED_KEY), undefined);
    const partial = await hB8.bb.storage.kv.get<{ delegationRoles?: string[]; mode?: string }>('delegation-defaults-parts:host_test:/project');
    assert.ok((partial?.delegationRoles?.length ?? 0) === 6);
    assert.equal(partial?.mode, undefined);

    // Drop trigger and retry status: mode `aif` must now be applied and APPLIED_KEY set
    db.exec(`DROP TRIGGER fail_wm_auto;`);
    await hB8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const modeView = await hB8.harness.behavior.callRpc('workflowMode', { threadId: 'thr_test' }) as any;
    assert.equal(modeView.mode, 'aif');
    assert.ok(await hB8.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hB8.harness.lifecycle.dispose(); }

  // B11: Manual setWorkflowMode('aif') during auto-apply with default 'handoff' must NOT be overwritten by auto-apply
  const hB11 = await setup({ configured: false, aifConfig: null });
  try {
    await hB11.bb.storage.kv.set('aif-config-defaults', savedDefaultsConfig);
    await hB11.bb.storage.kv.set('workflow-mode-default', 'handoff');
    await hB11.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hB11.state.configured = true;
    hB11.value.configured = true;
    hB11.value.profile = 'upstream';
    hB11.value.actions = workflowActions(hB11.value);
    hB11.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);

    let readCfgEntered!: () => void;
    const readCfgEnteredPromise = new Promise<void>(r => { readCfgEntered = r; });
    let releaseReadCfg!: () => void;
    const readCfgHold = new Promise<void>(r => { releaseReadCfg = r; });
    hB11.setOnBeforeReadAifConfig(async () => {
      readCfgEntered();
      await readCfgHold;
    });

    const autoStatusPromise = hB11.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    await readCfgEnteredPromise;
    const manualModePromise = hB11.harness.behavior.callRpc('setWorkflowMode', { threadId: 'thr_test', mode: 'aif' });
    releaseReadCfg();
    await Promise.all([autoStatusPromise, manualModePromise]);
    const finalMode = await hB11.harness.behavior.callRpc('workflowMode', { threadId: 'thr_test' }) as any;
    assert.equal(finalMode.mode, 'aif', 'manual setWorkflowMode(aif) must not be overwritten by concurrent auto-apply(handoff)');
  } finally { await hB11.harness.lifecycle.dispose(); }
});

test('round-8 regressions: retry syncs failed profile writes, manual Handoff settings and explicit off mode survive concurrent auto-apply, and partial manual apply evicts written pending role', async () => {
  // 1. Blocker 10 (Mode A & B): SQLite error during syncProjectProfileForDelegation AND during writeStoredProfile must recover on retry
  const h10 = await setup({ configured: false, aifConfig: null });
  try {
    await h10.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = h10.bb.storage.database();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ autoReworkDelayMinutes: 9 }), new Date().toISOString());
    await h10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    h10.state.configured = true;
    h10.value.configured = true;
    h10.value.profile = 'upstream';
    h10.value.actions = workflowActions(h10.value);

    // Mode A: fail aifh_profiles write when syncing delegation roles
    db.exec(`CREATE TRIGGER fail_profiles_a BEFORE INSERT ON aifh_profiles WHEN NEW.scope = 'project' BEGIN SELECT RAISE(ABORT, 'profile sync fail'); END;`);
    await h10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(h10.state.choice.mode, 'bb');
    assert.equal(await h10.bb.storage.kv.get(APPLIED_KEY), undefined, 'must stay partial when profile sync fails');

    // Recover: Mode A retry must sync delegation roles into aifh_profiles AND apply globalHandoff
    db.exec(`DROP TRIGGER fail_profiles_a;`);
    await h10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const hs10 = await h10.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(hs10.overrides.coder?.model, 'swe-2-flash', 'retry must sync previously written delegation roles into project profile');
    assert.equal(hs10.overrides.autoReworkDelayMinutes, 9, 'retry must also apply global Handoff defaults');
    assert.ok(await h10.bb.storage.kv.get(APPLIED_KEY));
  } finally { await h10.harness.lifecycle.dispose(); }

  // 2. Blocker 11: Concurrent setHandoffSettings during delayed auto-apply role write must NOT be overwritten
  const h11 = await setup({ configured: false, aifConfig: null });
  try {
    await h11.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = h11.bb.storage.database();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ coder: { providerId: 'codex', model: 'DEFAULT', reasoningLevel: null, serviceTier: null }, autoReworkDelayMinutes: 9 }), new Date().toISOString());
    await h11.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    h11.state.configured = true;
    h11.value.configured = true;
    h11.value.profile = 'upstream';
    h11.value.actions = workflowActions(h11.value);

    let roleEntered!: () => void;
    const roleEnteredPromise = new Promise<void>(r => { roleEntered = r; });
    let releaseRole!: () => void;
    const roleHold = new Promise<void>(r => { releaseRole = r; });
    let heldOnce = false;
    h11.setOnBeforeSetDelegation(async () => {
      if (!heldOnce) {
        heldOnce = true;
        roleEntered();
        await roleHold;
      }
    });

    const autoPromise = h11.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    await roleEnteredPromise;
    const manualSettingsPromise = h11.harness.behavior.callRpc('setHandoffSettings', {
      threadId: 'thr_test',
      scope: 'project',
      patch: {
        coder: { providerId: 'codex', model: 'manual', reasoningLevel: null, serviceTier: null },
        autoReworkDelayMinutes: 4,
      },
    });
    releaseRole();
    await Promise.all([autoPromise, manualSettingsPromise]);
    const hs11 = await h11.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(hs11.overrides.coder?.model, 'manual', 'manual coder must survive concurrent auto-apply');
    assert.equal(hs11.overrides.autoReworkDelayMinutes, 4, 'manual delay must survive concurrent auto-apply');
  } finally { await h11.harness.lifecycle.dispose(); }

  // 3. Blocker 12: Partial manual apply evicts each written role from pending_delegation_sync immediately before later role fails
  const h12 = await setup({ configured: true, aifConfig: null });
  try {
    const db = h12.bb.storage.database();
    await h12.bb.storage.kv.set('delegation-defaults', {
      ...DEFAULTS,
      implement: { mode: 'bb', providerId: 'codex', model: 'new-model' },
    });
    db.prepare(`
      INSERT OR REPLACE INTO aifh_pending_delegation_sync (host_id, root_key, root_path, payload_json, updated_at)
      VALUES ('host_test', '/project', '/project', ?, ?)
    `).run(JSON.stringify({ implement: { mode: 'bb', providerId: 'codex', model: 'old-model' }, research: { mode: 'bb', providerId: 'codex', model: 'old-r' } }), new Date().toISOString());

    h12.setOnBeforeSetDelegation(async role => {
      if (role === 'research') throw new Error('disk write failed on research');
    });
    await assert.rejects(
      () => h12.harness.behavior.callRpc('setDelegationDefaults', { threadId: 'thr_test', action: 'apply' }),
      /частично|disk write failed/i,
    );
    const pendingRow = db.prepare(`SELECT payload_json FROM aifh_pending_delegation_sync WHERE host_id = 'host_test'`).get() as { payload_json: string } | undefined;
    const remaining = pendingRow ? JSON.parse(pendingRow.payload_json) : {};
    assert.equal(remaining.implement, undefined, 'already-written implement role must be evicted from pending_delegation_sync immediately');
    assert.equal(remaining.research?.model, 'old-r', 'unwritten research pending entry stays intact');
  } finally { await h12.harness.lifecycle.dispose(); }

  // 4. Blocker 13: Explicit setWorkflowMode('off') and setAifMode(false) during auto-apply must NOT be overwritten by default 'handoff'
  for (const disableKind of ['workflowMode', 'aifMode'] as const) {
    const h13 = await setup({ configured: false, aifConfig: null });
    try {
      await h13.bb.storage.kv.set('delegation-defaults', DEFAULTS);
      await h13.bb.storage.kv.set('workflow-mode-default', 'handoff');
      await h13.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

      h13.state.configured = true;
      h13.value.configured = true;
      h13.value.profile = 'upstream';
      h13.value.actions = workflowActions(h13.value);

      let roleEntered!: () => void;
      const roleEnteredPromise = new Promise<void>(r => { roleEntered = r; });
      let releaseRole!: () => void;
      const roleHold = new Promise<void>(r => { releaseRole = r; });
      let held = false;
      h13.setOnBeforeSetDelegation(async () => {
        if (!held) {
          held = true;
          roleEntered();
          await roleHold;
        }
      });

      const autoPromise = h13.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
      await roleEnteredPromise;
      const disablePromise = disableKind === 'workflowMode'
        ? h13.harness.behavior.callRpc('setWorkflowMode', { threadId: 'thr_test', mode: 'off' })
        : h13.harness.behavior.callRpc('setAifMode', { threadId: 'thr_test', on: false });
      releaseRole();
      await Promise.all([autoPromise, disablePromise]);
      const wf = await h13.harness.behavior.callRpc('workflowMode', { threadId: 'thr_test' }) as any;
      assert.equal(wf.mode, 'off', `explicit ${disableKind} off must not be overwritten by auto-apply(handoff)`);
    } finally { await h13.harness.lifecycle.dispose(); }
  }

  // 5. Round-9 Blocker 8: Failed syncProjectProfileForDelegation + retry keeps deterministic GLOBAL overlay priority
  const hR9_8 = await setup({ configured: false, aifConfig: null });
  try {
    await hR9_8.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = hR9_8.bb.storage.database();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ coder: { providerId: 'codex', model: 'GLOBAL', reasoningLevel: null, serviceTier: null } }), new Date().toISOString());
    await hR9_8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hR9_8.state.configured = true;
    hR9_8.value.configured = true;
    hR9_8.value.profile = 'upstream';
    hR9_8.value.actions = workflowActions(hR9_8.value);

    db.exec(`CREATE TRIGGER fail_r9_sync BEFORE INSERT ON aifh_profiles WHEN NEW.scope = 'project' BEGIN SELECT RAISE(ABORT, 'sync fail once'); END;`);
    await hR9_8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(await hR9_8.bb.storage.kv.get(APPLIED_KEY), undefined);

    db.exec(`DROP TRIGGER fail_r9_sync;`);
    await hR9_8.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const hsR9_8 = await hR9_8.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(hsR9_8.overrides.coder?.model, 'GLOBAL', 'retry after sync failure must preserve global Handoff overlay priority');
    assert.ok(await hR9_8.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hR9_8.harness.lifecycle.dispose(); }

  // 6. Round-9 Blocker 10: Failed pending_delegation_sync delete during auto-apply must be retried and cleared before marking applied
  const hR9_10 = await setup({ configured: false, aifConfig: null });
  try {
    await hR9_10.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = hR9_10.bb.storage.database();
    await hR9_10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hR9_10.state.configured = true;
    hR9_10.value.configured = true;
    hR9_10.value.profile = 'upstream';
    hR9_10.value.actions = workflowActions(hR9_10.value);
    db.prepare(`
      INSERT OR REPLACE INTO aifh_pending_delegation_sync (host_id, root_key, root_path, payload_json, updated_at)
      VALUES ('host_test', '/project', '/project', ?, ?)
    `).run(JSON.stringify({ implement: { mode: 'bb', providerId: 'codex', model: 'OLD' } }), new Date().toISOString());

    db.exec(`CREATE TRIGGER fail_pending_del BEFORE DELETE ON aifh_pending_delegation_sync BEGIN SELECT RAISE(ABORT, 'pending del fail'); END;`);
    await hR9_10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(await hR9_10.bb.storage.kv.get(APPLIED_KEY), undefined, 'must not mark applied when pending sync eviction failed');

    db.exec(`DROP TRIGGER fail_pending_del;`);
    await hR9_10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const pendingAfter = db.prepare(`SELECT payload_json FROM aifh_pending_delegation_sync WHERE host_id = 'host_test'`).get();
    assert.equal(pendingAfter, undefined, 'retry must evict stale pending_delegation_sync row');
    assert.ok(await hR9_10.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hR9_10.harness.lifecycle.dispose(); }

  // 7. Round-10 Blocker 7 & 8: Checkpoint is written per role BEFORE next role starts, and syncProjectProfileForDelegation rolls back atomically on paused-task override failure
  const hR10 = await setup({ configured: false, aifConfig: null });
  try {
    await hR10.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = hR10.bb.storage.database();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ coder: { providerId: 'codex', model: 'GLOBAL', reasoningLevel: null, serviceTier: null } }), new Date().toISOString());
    await hR10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hR10.state.configured = true;
    hR10.value.configured = true;
    hR10.value.profile = 'upstream';
    hR10.value.actions = workflowActions(hR10.value);

    let checkpointAtResearch: string[] | undefined;
    hR10.setOnBeforeSetDelegation(async role => {
      if (role === 'research') {
        const parts = await hR10.bb.storage.kv.get<{ delegationRoles?: string[] }>('delegation-defaults-parts:host_test:/project');
        checkpointAtResearch = parts?.delegationRoles;
      }
    });
    await hR10.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.ok(checkpointAtResearch?.includes('implement'), 'first role must be checkpointed to KV BEFORE second role starts writing');
  } finally { await hR10.harness.lifecycle.dispose(); }

  // 8. Round-11 Blocker 8: Updating another pending role (review) must not resurrect a superseded role (implement=OLD)
  const hR11_8 = await setup({ configured: true, aifConfig: null });
  try {
    const db = hR11_8.bb.storage.database();
    const nowIso = new Date().toISOString();
    // Create active Handoff task on /project so setDelegation queues into aifh_pending_delegation_sync
    db.prepare(`INSERT OR REPLACE INTO projects (id, name, root_path, created_at, updated_at) VALUES ('p_r11_8', 'P', '/project', ?, ?)`).run(nowIso, nowIso);
    db.prepare(`INSERT OR REPLACE INTO aifh_project_bindings (project_id, bb_project_id, host_id, root_path, root_key, path_flavor, created_at) VALUES ('p_r11_8', 'proj_1', 'host_test', '/project', '/project', 'posix', ?)`).run(nowIso);
    db.prepare(`INSERT OR REPLACE INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at) VALUES ('t_r11_8', 'p_r11_8', 'Active', 'd', 'implementing', 'medium', ?, ?)`).run(nowIso, nowIso);

    const setDelegationWrites = () =>
      hR11_8.hostCalls
        .filter(c => c.method === 'setDelegation')
        .map(c => {
          const inp = c.input as { role: string; choice: { mode: string; model?: string } };
          return { role: inp.role, model: inp.choice.model ?? inp.choice.mode };
        });

    // Step 1: queue implement=OLD while task active
    await hR11_8.harness.behavior.callRpc('setDelegation', {
      threadId: 'thr_test',
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'OLD' },
    });
    assert.equal(setDelegationWrites().length, 0);

    // Step 2: finish task, force SQLite delete failure during manual implement=NEW write -> KV marks implement superseded
    db.prepare(`UPDATE tasks SET status = 'verified' WHERE id = 't_r11_8'`).run();
    db.exec(`CREATE TRIGGER fail_r11_del BEFORE DELETE ON aifh_pending_delegation_sync BEGIN SELECT RAISE(ABORT, 'del fail'); END;`);
    await assert.rejects(() => hR11_8.harness.behavior.callRpc('setDelegation', {
      threadId: 'thr_test',
      role: 'implement',
      choice: { mode: 'bb', providerId: 'codex', model: 'NEW' },
    }));
    db.exec(`DROP TRIGGER fail_r11_del;`);
    assert.deepEqual(setDelegationWrites(), [{ role: 'implement', model: 'NEW' }]);

    // Step 3: start another active run and update ONLY review=R
    db.prepare(`UPDATE tasks SET status = 'implementing' WHERE id = 't_r11_8'`).run();
    await hR11_8.harness.behavior.callRpc('setDelegation', {
      threadId: 'thr_test',
      role: 'review',
      choice: { mode: 'bb', providerId: 'codex', model: 'R' },
    });

    // Step 4: verify stale implement=OLD was pruned and is never visible or flushed
    const pendingRow = db.prepare(`SELECT payload_json FROM aifh_pending_delegation_sync WHERE host_id = 'host_test'`).get() as { payload_json: string } | undefined;
    const parsedPending = pendingRow ? JSON.parse(pendingRow.payload_json) : {};
    assert.equal(parsedPending.implement, undefined, 'stale superseded implement=OLD must be pruned when another role is updated');
    assert.equal(parsedPending.review?.model, 'R');
  } finally { await hR11_8.harness.lifecycle.dispose(); }

  // 9. Round-11 Blocker 9: Active run appearing mid-auto-apply defers Handoff global overlay so retry preserves GLOBAL > swe-2-flash priority
  const hR11_9 = await setup({ configured: false, aifConfig: null });
  try {
    await hR11_9.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = hR11_9.bb.storage.database();
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ coder: { providerId: 'codex', model: 'GLOBAL', reasoningLevel: null, serviceTier: null } }), nowIso);
    await hR11_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hR11_9.state.configured = true;
    hR11_9.value.configured = true;
    hR11_9.value.profile = 'upstream';
    hR11_9.value.actions = workflowActions(hR11_9.value);

    // Simulate active task appearing BEFORE auto-apply writes delegation roles
    db.prepare(`INSERT OR REPLACE INTO projects (id, name, root_path, created_at, updated_at) VALUES ('p_r11_9', 'P', '/project', ?, ?)`).run(nowIso, nowIso);
    db.prepare(`INSERT OR REPLACE INTO aifh_project_bindings (project_id, bb_project_id, host_id, root_path, root_key, path_flavor, created_at) VALUES ('p_r11_9', 'proj_1', 'host_test', '/project', '/project', 'posix', ?)`).run(nowIso);
    db.prepare(`INSERT OR REPLACE INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at) VALUES ('t_r11_9', 'p_r11_9', 'Active', 'd', 'implementing', 'medium', ?, ?)`).run(nowIso, nowIso);

    await hR11_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(await hR11_9.bb.storage.kv.get(APPLIED_KEY), undefined, 'auto-apply must defer while active task holds checkout');
    const partsMid = await hR11_9.bb.storage.kv.get<{ handoff?: string }>('delegation-defaults-parts:host_test:/project');
    assert.equal(partsMid?.handoff, undefined, 'global Handoff overlay must stay deferred until delegation roles apply');

    // Finish active task and retry -> deterministic delegation -> global Handoff overlay keeps GLOBAL
    db.prepare(`UPDATE tasks SET status = 'verified' WHERE id = 't_r11_9'`).run();
    await hR11_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const hsR11_9 = await hR11_9.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(hsR11_9.overrides.coder?.model, 'GLOBAL', 'retry after active-run deferral must keep GLOBAL coder priority over swe-2-flash');
    assert.ok(await hR11_9.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hR11_9.harness.lifecycle.dispose(); }

  // 10. Round-12 Blocker 9: Active Handoff task starting AFTER delegation roles write and BEFORE globalHandoff overlay defers globalHandoff
  const hR12_9 = await setup({ configured: false, aifConfig: null });
  try {
    await hR12_9.bb.storage.kv.set('delegation-defaults', DEFAULTS);
    const db = hR12_9.bb.storage.database();
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT OR REPLACE INTO aifh_profiles (scope, scope_key, profile_json, updated_at) VALUES ('global', '', ?, ?)`)
      .run(JSON.stringify({ coder: { providerId: 'codex', model: 'GLOBAL', reasoningLevel: null, serviceTier: null } }), nowIso);
    await hR12_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });

    hR12_9.state.configured = true;
    hR12_9.value.configured = true;
    hR12_9.value.profile = 'upstream';
    hR12_9.value.actions = workflowActions(hR12_9.value);

    // Start an active implementing task right on the last delegation role write so it is active before globalHandoff lock acquires
    hR12_9.setOnBeforeSetDelegation(async role => {
      if (role === 'review') {
        db.prepare(`INSERT OR REPLACE INTO projects (id, name, root_path, created_at, updated_at) VALUES ('p_r12_9', 'P', '/project', ?, ?)`).run(nowIso, nowIso);
        db.prepare(`INSERT OR REPLACE INTO aifh_project_bindings (project_id, bb_project_id, host_id, root_path, root_key, path_flavor, created_at) VALUES ('p_r12_9', 'proj_1', 'host_test', '/project', '/project', 'posix', ?)`).run(nowIso);
        db.prepare(`INSERT OR REPLACE INTO tasks (id, project_id, title, description, status, priority, created_at, updated_at) VALUES ('t_r12_9', 'p_r12_9', 'Active Mid', 'd', 'implementing', 'medium', ?, ?)`).run(nowIso, nowIso);
      }
    });
    await hR12_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const midSettings = await hR12_9.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.notEqual(midSettings.overrides.coder?.model, 'GLOBAL', 'globalHandoff must NOT mutate coder while implementing task is active');
    assert.equal(await hR12_9.bb.storage.kv.get(APPLIED_KEY), undefined, 'must not mark defaults fully applied while globalHandoff deferred');

    // Once active task finishes, next auto-apply completes globalHandoff cleanly
    db.prepare(`UPDATE tasks SET status = 'verified' WHERE id = 't_r12_9'`).run();
    await hR12_9.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const finalSettings = await hR12_9.harness.behavior.callRpc('handoffSettings', { threadId: 'thr_test', scope: 'project' }) as any;
    assert.equal(finalSettings.overrides.coder?.model, 'GLOBAL');
    assert.ok(await hR12_9.bb.storage.kv.get(APPLIED_KEY));
  } finally { await hR12_9.harness.lifecycle.dispose(); }
});
