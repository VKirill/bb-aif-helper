import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { snapshot, threadRuntime } from './fixtures.ts';
import { workflowActions } from '../workflow.ts';
import type { DelegationChoice, DelegationDefaults, DelegationRole, DelegationState } from '../delegation.ts';
import { DEFAULT_AIF_PROJECT_CONFIG, type AifProjectConfigData } from '../aif-config.ts';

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
  const thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') });
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      threads: { get: async () => thread, list: async () => [] },
      environments: { get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
      providers: { list: async () => [] },
    },
    experimental_callHostRpc: async call => {
      hostCalls.push({ method: call.method, input: structuredClone(call.input) });
      if (call.method === 'collect') return structuredClone(value);
      if (call.method === 'delegation') return structuredClone(state);
      if (call.method === 'setDelegation') {
        const input = call.input as { choice: DelegationChoice; role?: DelegationRole };
        const role = input.role ?? 'implement';
        if (role === 'implement') state.choice = input.choice; else state[role] = input.choice;
        return structuredClone(state);
      }
      if (call.method === 'localVersions') return { aif: null, aifhub: null, aifhubProfile: null };
      if (call.method === 'handoffReadProjectConfig') return { exists: false, raw: null, parsed: null, trackedInGit: false, error: null };
      if (call.method === 'readAifConfig') {
        return {
          exists: aifConfig !== null,
          configured,
          trackedInGit: false,
          gitIgnored: false,
          config: structuredClone(aifConfig ?? DEFAULT_AIF_PROJECT_CONFIG),
          error: null,
        };
      }
      if (call.method === 'writeAifConfig') {
        const patch = (call.input as { patch: { language?: any; workflow?: any; git?: any } }).patch;
        const base = aifConfig ?? structuredClone(DEFAULT_AIF_PROJECT_CONFIG);
        aifConfig = {
          language: { ...base.language, ...(patch.language ?? {}) },
          workflow: { ...base.workflow, ...(patch.workflow ?? {}) },
          git: { ...base.git, ...(patch.git ?? {}) },
        };
        return {
          exists: true,
          configured,
          trackedInGit: false,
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
    h.setAifConfig(DEFAULT_AIF_PROJECT_CONFIG);

    // Finish an install turn: AI Factory is now configured on disk -> thread.idle auto-applies the full unified profile immediately!
    h.state.configured = true;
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
