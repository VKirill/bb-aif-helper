import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import {
  DEFAULT_PROJECT_GIT,
  GIT_SETTING_KEYS,
  delegationToHandoffLayer,
  isGitInherited,
  profileSchema,
  resolveSettings,
  parseStoredSettings,
  selectFixModel,
  enabledRoles,
  checkCommands,
  stripSharedRoleOverrides,
  type ProjectGit,
  type Scope,
  type Profile,
  type Settings,
} from '../handoff-settings.ts';
import type { DelegationChoice, DelegationRole, DelegationState } from '../delegation.ts';

test('settings preserve false overrides, limits, conditional roles and all Review combinations', () => {
  const base = resolveSettings(null);
  assert.deepEqual([base.git,base.baseBranch,base.createPlanBranch,base.branchPrefix,base.skipPushPrompt,base.planMode,base.parallel],
    [true,'main',false,'feature/',false,'full',1]);
  assert.deepEqual([base.improveLimit,base.reviewLimit,base.verifyLimit],[3,3,3]);
  for (const n of [0,1.5,1,3,5]) for (const key of ['improveLimit','reviewLimit','verifyLimit'])
    assert.equal(profileSchema.safeParse({ [key]: n }).success, Number.isInteger(n) && n >= 1);
  assert.equal(resolveSettings(null, { git: false }, { git: true }, { git: false }).git, false);
  for (let mask = 0; mask < 16; mask++) {
    const [check,coupling,tests,security] = [1,2,4,8].map(bit => !!(mask & bit));
    const s = resolveSettings(null, { check,coupling,tests,security });
    assert.equal(checkCommands(s).review, '$aif-review' + (check ? ' +check' : '') + (coupling ? ' +coupling' : ''));
    assert.equal(enabledRoles(s).includes('checkModel'), check);
    assert.equal(enabledRoles(s).includes('testsModel'), tests);
    assert.equal(enabledRoles(s).includes('securityModel'), security);
  }
  for (const improve of [true,false]) for (const peer of [true,false]) {
    const roles = enabledRoles(resolveSettings(null, { improve,peer }));
    assert.equal(roles.includes('improveModel'), improve);
    assert.equal(roles.includes('peerModel'), improve && peer);
  }
  assert.equal(checkCommands(base).verify, '$aif-verify');
  assert.equal(checkCommands({ ...base, strict: true }).verify, '$aif-verify --strict');
});

test('server restores scoped choices on reload, snapshots the planner and locks planning overrides', async t => {
  const h = createFakePluginHost({ pluginId: 'aif-chat', experimental_hostEntry: true, agentSkillIds: ['aif-chat'],
    experimental_callHostRpc: async () => 'strict' });
  let live = h;
  t.after(() => live.harness.lifecycle.dispose());
  function stub() {
    live.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'thr', projectId: 'project', environmentId: 'env' }));
    live.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'project', hostId: 'host', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
    live.harness.sdk.stub('providers.models', async () => ({ providers: [{ id: 'codex', available: true }], models: ['alpha','beta'].map(model => ({
      id: model, model, isDefault: model === 'alpha', defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] })) }));
  }
  stub();
  await plugin(live.bb);
  const set = (scope: Scope, patch: Profile) => live.harness.behavior.callRpc('setHandoffSettings', { threadId: 'thr', scope, patch });
  const read = () => live.harness.behavior.callRpc('handoffSettings', { threadId: 'thr', scope: 'task' }) as Promise<{ effective: Settings; inheritedVerify: string; issues: string[] }>;
  await set('global', { planMode: 'fast', check: true, reviewLimit: 5 });
  await set('project', { planMode: 'ultra', reviewLimit: 4 });
  await set('task', { check: false, planner: { providerId: 'codex', model: 'beta', reasoningLevel: 'high' } });
  live = await live.harness.lifecycle.reload(plugin);
  stub();
  const view = await read();
  assert.deepEqual([view.effective.planMode,view.effective.check,view.effective.reviewLimit,view.effective.planner?.model,view.inheritedVerify],
    ['ultra',false,4,'beta','strict']);
  assert.deepEqual(view.issues, []);
  const store = new HandoffStore(live.bb.storage.database(), live.bb.log);
  const run = store.start({ projectId: 'project', threadId: 'thr', environmentId: 'env', hostId: 'host', branch: null,
    request: 'Задача', contextRefs: [], constraints: [], messageId: '1', settings: view.effective, limits: view.effective });
  await set('project', { planner: { providerId: 'codex', model: 'alpha', reasoningLevel: 'high' } });
  await set('task', { planMode: 'fast' });
  assert.equal((await read()).effective.planner?.model, view.effective.planner?.model);
  const updated = store.get(run.id);
  store.transition({ runId: run.id, eventId: 'plan', revision: updated.revision, phase: updated.phase, decision: 'planning', basis: 'brief' },
    { phase: 'planning' }, undefined, { checkout: '/project', artifact: '/project/plan.md', exists: false });
  await assert.rejects(set('task', { planMode: 'full' }));
  assert.equal((await read()).effective.planMode, 'fast');
});

test('delegationToHandoffLayer, isGitInherited, and stripSharedRoleOverrides work as pure domain helpers', () => {
  assert.deepEqual(delegationToHandoffLayer(null), {});
  assert.deepEqual(delegationToHandoffLayer(undefined), {});

  const allSelf: DelegationState = {
    choice: { mode: 'self' },
    research: { mode: 'bb', providerId: 'codex', model: 'gpt-5' },
    research2: { mode: 'self' },
    research3: { mode: 'self' },
    verify: { mode: 'self' },
    review: { mode: 'self' },
    configured: true,
    foreign: null,
    error: null,
  };
  assert.deepEqual(delegationToHandoffLayer(allSelf), {});

  const mixed: DelegationState = {
    ...allSelf,
    choice: { mode: 'bb', providerId: 'codex', model: 'gpt-5', reasoning: 'high', tier: 'fast', parallel: 3 },
    verify: { mode: 'bb', providerId: 'claude-code', model: 'sonnet' },
    review: { mode: 'bb', providerId: 'codex', model: 'gpt-5-mini', reasoning: 'medium', tier: 'flex' },
  };
  assert.deepEqual(delegationToHandoffLayer(mixed), {
    coder: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high', serviceTier: 'fast' },
    parallel: 3,
    verifier: { providerId: 'claude-code', model: 'sonnet', reasoningLevel: null },
    reviewer: { providerId: 'codex', model: 'gpt-5-mini', reasoningLevel: 'medium', serviceTier: 'flex' },
  });

  const withoutParallel: DelegationState = {
    ...allSelf,
    choice: { mode: 'bb', providerId: 'codex', model: 'gpt-5' },
  };
  assert.deepEqual(delegationToHandoffLayer(withoutParallel), {
    coder: { providerId: 'codex', model: 'gpt-5', reasoningLevel: null },
    parallel: 1,
  });

  assert.equal(isGitInherited(null), true);
  assert.equal(isGitInherited(undefined), true);
  assert.equal(isGitInherited({}), true);
  assert.equal(isGitInherited({ explore: true, planMode: 'ultra', git: undefined }), true);
  for (const key of GIT_SETTING_KEYS) {
    assert.equal(isGitInherited({ [key]: DEFAULT_PROJECT_GIT[key] } as Profile), false, key);
  }

  const profile: Profile = {
    planner: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high' },
    coder: { providerId: 'codex', model: 'legacy', reasoningLevel: null },
    parallel: 4,
    verifier: { providerId: 'codex', model: 'legacy-v', reasoningLevel: null },
    reviewer: { providerId: 'codex', model: 'legacy-r', reasoningLevel: null },
    git: false,
  };
  const strippedImpl = stripSharedRoleOverrides(profile, ['implement']);
  assert.equal('coder' in strippedImpl, false);
  assert.equal('parallel' in strippedImpl, false);
  assert.ok(strippedImpl.verifier && strippedImpl.reviewer && strippedImpl.planner && strippedImpl.git === false);
  assert.ok(profile.coder && profile.parallel === 4);

  const strippedAll = stripSharedRoleOverrides(profile, ['implement', 'verify', 'review']);
  assert.deepEqual(strippedAll, {
    planner: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high' },
    git: false,
  });
});

test('server inherits project Git and delegation roles, supports inheritKeys, and clears legacy overrides on setDelegation', async t => {
  const projectGit: ProjectGit = {
    git: false,
    baseBranch: 'develop',
    createPlanBranch: true,
    branchPrefix: 'feat/',
    skipPushPrompt: true,
  };
  const delegation: DelegationState = {
    choice: { mode: 'bb', providerId: 'codex', model: 'alpha', reasoning: 'high', tier: 'fast', parallel: 3 },
    research: { mode: 'self' },
    research2: { mode: 'self' },
    research3: { mode: 'self' },
    verify: { mode: 'bb', providerId: 'codex', model: 'beta', reasoning: 'medium' },
    review: { mode: 'bb', providerId: 'codex', model: 'alpha' },
    configured: true,
    foreign: null,
    error: null,
  };
  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async call => {
      if (call.method === 'handoffConfig') return 'strict';
      if (call.method === 'handoffGitConfig') return structuredClone(projectGit);
      if (call.method === 'delegation') return structuredClone(delegation);
      if (call.method === 'setDelegation') {
        const input = call.input as { choice: DelegationChoice; role?: DelegationRole };
        const role = input.role ?? 'implement';
        if (role === 'implement') delegation.choice = input.choice;
        else delegation[role] = input.choice;
        return structuredClone(delegation);
      }
      throw new Error(`unexpected host rpc ${call.method}`);
    },
  });
  t.after(() => h.harness.lifecycle.dispose());
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'thr', projectId: 'project', environmentId: 'env', providerId: 'codex', status: 'idle' }));
  h.harness.sdk.stub('threads.list', async () => []);
  h.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'project', hostId: 'host', path: '/project', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('providers.list', async () => []);
  h.harness.sdk.stub('providers.models', async () => ({
    providers: [{ id: 'codex', available: true }],
    models: ['alpha', 'beta', 'legacy'].map(model => ({
      id: model,
      model,
      isDefault: model === 'alpha',
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
    })),
  }));
  await plugin(h.bb);

  const read = (scope: Scope = 'project') =>
    h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr', scope }) as Promise<{
      effective: Settings;
      overrides: Profile;
      inheritedGit: ProjectGit;
      gitInherited: boolean;
      issues: string[];
    }>;
  const save = (scope: Scope, patch: Profile, inheritKeys?: (keyof Settings)[]) =>
    h.harness.behavior.callRpc('setHandoffSettings', { threadId: 'thr', scope, patch, ...(inheritKeys ? { inheritKeys } : {}) }) as Promise<{
      effective: Settings;
      overrides: Profile;
      inheritedGit: ProjectGit;
      gitInherited: boolean;
    }>;

  const initial = await read('project');
  assert.equal(initial.gitInherited, true);
  assert.deepEqual(initial.inheritedGit, projectGit);
  assert.deepEqual(
    {
      git: initial.effective.git,
      baseBranch: initial.effective.baseBranch,
      createPlanBranch: initial.effective.createPlanBranch,
      branchPrefix: initial.effective.branchPrefix,
      skipPushPrompt: initial.effective.skipPushPrompt,
    },
    projectGit,
  );
  // Global Git overrides must not shadow explicit project .ai-factory/config.yaml defaults on project scope.
  await save('global', { git: true, baseBranch: 'global-only', branchPrefix: 'global/' });
  const withGlobalGit = await read('project');
  assert.equal(withGlobalGit.gitInherited, true);
  assert.equal(withGlobalGit.effective.git, projectGit.git);
  assert.equal(withGlobalGit.effective.baseBranch, projectGit.baseBranch);
  assert.equal(withGlobalGit.effective.branchPrefix, projectGit.branchPrefix);
  assert.deepEqual(initial.effective.coder, { providerId: 'codex', model: 'alpha', reasoningLevel: 'high', serviceTier: 'fast' });
  assert.equal(initial.effective.parallel, 3);
  assert.deepEqual(initial.effective.verifier, { providerId: 'codex', model: 'beta', reasoningLevel: 'medium' });
  assert.deepEqual(initial.effective.reviewer, { providerId: 'codex', model: 'alpha', reasoningLevel: null });
  assert.deepEqual(initial.issues, []);

  const customGit = await save('project', {
    git: true,
    baseBranch: 'release',
    createPlanBranch: false,
    branchPrefix: 'hotfix/',
    skipPushPrompt: false,
  });
  assert.equal(customGit.gitInherited, false);
  assert.equal(customGit.effective.git, true);
  assert.equal(customGit.effective.baseBranch, 'release');
  assert.equal(customGit.effective.branchPrefix, 'hotfix/');
  assert.deepEqual(customGit.inheritedGit, projectGit);

  const restoredGit = await save('project', {}, [...GIT_SETTING_KEYS]);
  assert.equal(restoredGit.gitInherited, true);
  assert.equal(restoredGit.effective.git, false);
  assert.equal(restoredGit.effective.baseBranch, 'develop');
  assert.equal(restoredGit.effective.createPlanBranch, true);
  assert.equal(restoredGit.effective.branchPrefix, 'feat/');
  assert.equal(restoredGit.effective.skipPushPrompt, true);

  await save('project', {
    coder: { providerId: 'codex', model: 'legacy', reasoningLevel: 'high' },
    parallel: 4,
    verifier: { providerId: 'codex', model: 'legacy', reasoningLevel: 'high' },
    reviewer: { providerId: 'codex', model: 'legacy', reasoningLevel: 'high' },
  });
  assert.equal((await read('project')).effective.coder?.model, 'legacy');

  await h.harness.behavior.callRpc('setDelegation', {
    threadId: 'thr',
    role: 'implement',
    choice: { mode: 'bb', providerId: 'codex', model: 'beta', reasoning: 'medium', parallel: 2 },
  });
  const afterImpl = await read('project');
  assert.equal(afterImpl.effective.coder?.model, 'beta');
  assert.equal(afterImpl.effective.coder?.reasoningLevel, 'medium');
  assert.equal(afterImpl.effective.parallel, 2);
  assert.equal('coder' in afterImpl.overrides, false);
  assert.equal('parallel' in afterImpl.overrides, false);
  assert.equal(afterImpl.effective.verifier?.model, 'legacy');

  await h.harness.behavior.callRpc('setDelegation', {
    threadId: 'thr',
    role: 'verify',
    choice: { mode: 'bb', providerId: 'codex', model: 'alpha', reasoning: 'high' },
  });
  const afterVerify = await read('project');
  assert.equal(afterVerify.effective.verifier?.model, 'alpha');
  assert.equal('verifier' in afterVerify.overrides, false);
  assert.equal(afterVerify.effective.reviewer?.model, 'legacy');

  await h.harness.behavior.callRpc('setDelegation', {
    threadId: 'thr',
    role: 'review',
    choice: { mode: 'bb', providerId: 'codex', model: 'beta', reasoning: 'high' },
  });
  const afterReview = await read('project');
  assert.equal(afterReview.effective.reviewer?.model, 'beta');
  assert.equal('reviewer' in afterReview.overrides, false);
});

test('workflow settings panel reloads a saved value and reveals nested role controls', async () => {
  const { JSDOM } = await import('jsdom');
  const { registerHooks } = await import('node:module');
  // The host harness runs under Node. Initialize its query cache before installing the DOM.
  const { loadPluginApp, renderSlot } = await import('@get-bb/plugin-sdk/testing/app');
  const dom = new JSDOM('<html><body></body></html>', { url: 'http://localhost/' });
  for (const key of ['window','document','navigator','HTMLElement','Element','Node','MutationObserver','getComputedStyle'])
    Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const hook = registerHooks({ load: (url, ctx, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, ctx) });
  const { fireEvent, waitFor, within } = await import('@testing-library/react');
  const { snapshot } = await import('./fixtures.ts');
  const app = await loadPluginApp(() => import('../app.tsx'));
  const tab = app.tabs.find(tab => tab.id === 'workflow')!;
  let overrides: Profile = { planner: { providerId: 'codex', model: 'alpha', reasoningLevel: 'high', serviceTier: 'fast' } };
  let mode: 'off' | 'handoff' = 'off';
  let failInheritOnce = false;
  const setCalls: any[] = [];
  const view = () => ({
    effective: resolveSettings(null, DEFAULT_PROJECT_GIT, overrides),
    overrides,
    inheritedVerify: 'strict',
    inheritedGit: DEFAULT_PROJECT_GIT,
    gitInherited: isGitInherited(overrides),
    issues: [],
    started: false,
    locked: false,
  });
  const mount = () => renderSlot(tab as any, { threadId: 'owner', environment: { id: 'env' } }, { rpc: {
    status: () => snapshot(),
    workflowMode: () => ({ mode, scopeLevel: 'project', scopeLabel: 'p', inherited: false, projectMode: mode }),
    delegation: () => ({
      choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
      verify: { mode: 'self' }, review: { mode: 'self' }, configured: true, foreign: null, error: null,
      providers: [{ id: 'codex', name: 'Codex' }], children: [], defaults: null, appliedDefaults: null,
      checkersEnabled: { verify: false, review: false },
    }),
    handoffSettings: view,
    setHandoffSettings: (input: any) => {
      setCalls.push(input);
      if (failInheritOnce && Array.isArray(input.inheritKeys)) {
        failInheritOnce = false;
        throw new Error('Ошибка сброса Git');
      }
      overrides = { ...overrides, ...input.patch };
      if (Array.isArray(input.inheritKeys)) {
        for (const key of input.inheritKeys) delete (overrides as any)[key];
      }
      return view();
    },
  } });
  let slot = mount();
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const collapsedCycle = await slot.findByRole('button', { name: /Параметры цикла/ });
    assert.equal(collapsedCycle.getAttribute('aria-expanded'), 'false');
    fireEvent.click(collapsedCycle);
    assert.ok(await slot.findByRole('button', { name: /^Explore\b/ }));

    slot.lifecycle.unmount();
    mode = 'handoff';
    slot = mount();
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    assert.ok(await slot.findByRole('button', { name: /^Explore\b/ }));
    assert.equal(slot.queryByRole('button', { name: /Параметры цикла/ }), null);
    assert.ok(await slot.findByText('Codex · alpha · high · fast'));

    const hintsBtn = slot.getByRole('button', { name: 'Показать подсказки к настройкам' });
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'false');
    fireEvent.click(hintsBtn);
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'true');
    assert.ok(within(hintsBtn).getByText('Подсказки'));
    assert.ok(slot.getByText('Изучает код и уточняет требования до плана'));
    fireEvent.click(hintsBtn);
    assert.equal(hintsBtn.getAttribute('aria-pressed'), 'false');

    fireEvent.click(slot.getByRole('button', { name: /^Explore\b/ }));
    assert.equal(slot.queryByLabelText(/Прожарка требований \(Grilling\)/), null);
    fireEvent.click(await slot.findByLabelText('Включить этап исследования'));
    assert.ok(slot.getByRole('button', { name: 'Модель исследования' }));
    assert.ok(slot.getByText('Исследователь задаёт уточняющие вопросы до составления плана'));
    fireEvent.click(slot.getByLabelText(/Прожарка требований \(Grilling\)/));

    fireEvent.click(slot.getByRole('button', { name: /^Improve\b/ }));
    fireEvent.click(slot.getByLabelText(/Включить Improve/));
    fireEvent.click(slot.getByLabelText(/Независимая проверка \(\+peer\)/));
    assert.ok(slot.getByRole('button', { name: 'Независимый рецензент плана' }));

    const form = slot.getByRole('form', { name: 'Цикл Handoff' });
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.deepEqual(overrides, { planner: { providerId: 'codex', model: 'alpha', reasoningLevel: 'high', serviceTier: 'fast' }, explore: true, grilling: true, improve: true, peer: true }));
    await waitFor(() => assert.equal(within(form).queryByRole('button', { name: 'Сохранить' }), null));

    fireEvent.click(slot.getByLabelText('Включить этап исследования'));
    assert.ok(within(form).getByRole('button', { name: 'Сохранить' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Отменить' }));
    assert.equal((slot.getByLabelText('Включить этап исследования') as HTMLInputElement).checked, true);
    assert.equal(within(form).queryByRole('button', { name: 'Сохранить' }), null);

    fireEvent.click(slot.getByRole('button', { name: /^Проверки\b/ }));
    assert.ok(slot.getByRole('group', { name: 'Круги Verify' }));
    assert.ok(slot.getByRole('group', { name: 'Круги Review' }));
    assert.ok(slot.getByText('Режим Verify наследуется из проекта · strict'));
    fireEvent.click(slot.getByRole('button', { name: 'Увеличить: Круги Verify' }));

    fireEvent.click(slot.getByRole('button', { name: /^Git\b/ }));
    const gitSource = slot.getByRole('group', { name: 'Источник настроек Git' });
    assert.equal(within(gitSource).getByRole('button', { name: 'Из проекта' }).getAttribute('aria-pressed'), 'true');
    fireEvent.click(within(gitSource).getByRole('button', { name: 'Свои' }));
    fireEvent.click(await slot.findByLabelText(/Включить Git/));
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.deepEqual(overrides, { planner: { providerId: 'codex', model: 'alpha', reasoningLevel: 'high', serviceTier: 'fast' }, explore: true, grilling: true, improve: true, peer: true, verifyLimit: 4, git: false }));

    failInheritOnce = true;
    fireEvent.click(within(gitSource).getByRole('button', { name: 'Из проекта' }));
    await waitFor(() => assert.ok(slot.getByText('Ошибка сброса Git')));
    assert.equal(within(gitSource).getByRole('button', { name: 'Свои' }).getAttribute('aria-pressed'), 'true');
    assert.equal(isGitInherited(overrides), false);

    fireEvent.click(within(gitSource).getByRole('button', { name: 'Из проекта' }));
    await waitFor(() => {
      const inheritCall = setCalls.find(call => Array.isArray(call.inheritKeys));
      assert.ok(inheritCall);
      assert.deepEqual(inheritCall.inheritKeys, [...GIT_SETTING_KEYS]);
    });
    assert.equal(isGitInherited(overrides), true);

    slot.lifecycle.unmount();
    slot = mount();
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    fireEvent.click(await slot.findByRole('button', { name: /^Improve\b/ }));
    assert.equal((await slot.findByLabelText(/Включить Improve/) as HTMLInputElement).checked, true);
    fireEvent.click(slot.getByRole('button', { name: /^Проверки\b/ }));
    assert.ok(slot.getByText('Режим Verify наследуется из проекта · strict'));
  } finally { slot.lifecycle.unmount(); hook.deregister(); dom.window.close(); }
});

test('Handoff settings support mixed BB providers, service tiers and runtime-correct command prefixes', async t => {
  const { checkCommands } = await import('../handoff-settings.ts');
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true,
    experimental_callHostRpc: async () => 'normal' });
  t.after(() => h.harness.lifecycle.dispose());
  await plugin(h.bb);
  const catalogs: Record<string, any> = {
    'claude-code': { providers: [{ id: 'claude-code', available: true }], models: [{ id: 'sonnet', model: 'sonnet', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
    'acp-antigravity': { providers: [{ id: 'acp-antigravity', available: true }], models: [{ id: 'gemini-4', model: 'gemini-4', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
    codex: { providers: [{ id: 'codex', available: true }], models: [{ id: 'gpt-5', model: 'gpt-5', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
  };
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'owner', projectId: 'proj', environmentId: 'env', providerId: 'claude-code', status: 'idle' }));
  h.harness.sdk.stub('environments.get', () => ({ id: 'env', hostId: 'host', projectId: 'proj', path: '/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('providers.models', async ({ providerId }: { providerId: string }) => catalogs[providerId]);
  const saved = await h.harness.behavior.callRpc('setHandoffSettings', { threadId: 'owner', scope: 'project', patch: {
    planner: { providerId: 'claude-code', model: 'sonnet', reasoningLevel: 'high' },
    coder: { providerId: 'acp-antigravity', model: 'gemini-4', reasoningLevel: 'high', serviceTier: 'fast' },
    verifier: { providerId: 'claude-code', model: 'sonnet', reasoningLevel: 'high' },
    reviewer: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'high' },
  } }) as any;
  assert.deepEqual(saved.issues, []);
  assert.equal(saved.effective.planner.providerId, 'claude-code');
  assert.equal(saved.effective.coder.providerId, 'acp-antigravity');
  assert.equal(saved.effective.coder.serviceTier, 'fast');
  assert.deepEqual(checkCommands(saved.effective), { verify: '/aif-verify', review: '$aif-review' });
});

test('empty or partial project config.yaml git overrides do not shadow globalProfile git defaults', async t => {
  let hostGitOverrides: Partial<ProjectGit> = {};
  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async call => {
      if (call.method === 'handoffConfig') return 'normal';
      if (call.method === 'handoffGitConfig') return structuredClone(hostGitOverrides);
      if (call.method === 'delegation') return null;
      throw new Error(`unexpected host rpc ${call.method}`);
    },
  });
  t.after(() => h.harness.lifecycle.dispose());
  h.harness.sdk.stub('threads.get', () => makeThreadResponse({ id: 'thr', projectId: 'proj_g', environmentId: 'env', providerId: 'codex', status: 'idle' }));
  h.harness.sdk.stub('environments.get', () => ({ id: 'env', projectId: 'proj_g', hostId: 'host', path: '/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('providers.models', async () => ({
    providers: [{ id: 'codex', available: true }],
    models: [{ id: 'alpha', model: 'alpha', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
  }));
  await plugin(h.bb);
  await h.harness.behavior.callRpc('setHandoffSettings', {
    threadId: 'thr',
    scope: 'global',
    patch: { baseBranch: 'master', createPlanBranch: true },
  });
  const withoutConfig = await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr', scope: 'project' }) as any;
  assert.equal(withoutConfig.effective.baseBranch, 'master');
  assert.equal(withoutConfig.effective.createPlanBranch, true);
  assert.equal(withoutConfig.inheritedGit.baseBranch, 'master');
  assert.equal(withoutConfig.inheritedGit.createPlanBranch, true);

  hostGitOverrides = { baseBranch: 'develop' };
  const partialConfig = await h.harness.behavior.callRpc('handoffSettings', { threadId: 'thr', scope: 'project' }) as any;
  assert.equal(partialConfig.effective.baseBranch, 'develop');
  assert.equal(partialConfig.effective.createPlanBranch, true);
  assert.equal(partialConfig.inheritedGit.baseBranch, 'develop');
  assert.equal(partialConfig.inheritedGit.createPlanBranch, true);
});

test('two-tier fixer settings default safely, parse legacy profiles, and escalate L1 -> L2 by attempt number', () => {
  const coder = { providerId: 'acp-antigravity', model: 'gemini-fast', reasoningLevel: 'low' };
  const l1 = { providerId: 'claude-code', model: 'claude-sonnet', reasoningLevel: 'medium' };
  const l2 = { providerId: 'claude-code', model: 'claude-opus', reasoningLevel: 'high' };

  const defaults = resolveSettings(coder);
  assert.equal(defaults.fixLimit, 3);
  assert.equal(defaults.fixEscalateAfter, 1);
  assert.equal(defaults.fixerModel, null);
  assert.equal(defaults.fixerStrongModel, null);
  assert.equal(enabledRoles(defaults).includes('fixerModel'), false);
  assert.equal(enabledRoles(defaults).includes('fixerStrongModel'), false);

  // Legacy persisted settings JSON (missing the 4 new fixer keys) must parse cleanly via parseStoredSettings.
  const { fixerModel: _m1, fixerStrongModel: _m2, fixLimit: _fl, fixEscalateAfter: _fe, ...legacyObj } = defaults;
  const parsedLegacy = parseStoredSettings(legacyObj);
  assert.equal(parsedLegacy.fixLimit, 3);
  assert.equal(parsedLegacy.fixEscalateAfter, 1);
  assert.equal(parsedLegacy.fixerModel, null);
  assert.equal(parsedLegacy.fixerStrongModel, null);
  // Partial profileSchema must NOT inject fixer defaults into unrelated patches.
  assert.deepEqual(profileSchema.parse({ planMode: 'fast' }), { planMode: 'fast' });

  // Default L1 (= coder) + explicit L2 with fixEscalateAfter = 1: attempt 1 -> L1 (coder), attempts 2..10 -> L2 (opus).
  const withL2 = resolveSettings(coder, { fixerStrongModel: l2, fixLimit: 10, fixEscalateAfter: 1 });
  assert.equal(enabledRoles(withL2).includes('fixerModel'), false);
  assert.equal(enabledRoles(withL2).includes('fixerStrongModel'), true);
  assert.deepEqual(selectFixModel(withL2, 1), { selection: coder, tier: 'L1', escalated: false });
  assert.deepEqual(selectFixModel(withL2, 2), { selection: l2, tier: 'L2', escalated: true });
  assert.deepEqual(selectFixModel(withL2, 10), { selection: l2, tier: 'L2', escalated: true });

  // Custom L1 + L2 with fixEscalateAfter = 2: attempts 1..2 -> L1, attempts 3+ -> L2.
  const customBoth = resolveSettings(coder, { fixerModel: l1, fixerStrongModel: l2, fixLimit: 6, fixEscalateAfter: 2 });
  assert.equal(enabledRoles(customBoth).includes('fixerModel'), true);
  assert.deepEqual(selectFixModel(customBoth, 1), { selection: l1, tier: 'L1', escalated: false });
  assert.deepEqual(selectFixModel(customBoth, 2), { selection: l1, tier: 'L1', escalated: false });
  assert.deepEqual(selectFixModel(customBoth, 3), { selection: l2, tier: 'L2', escalated: true });

  // fixEscalateAfter = 0 -> immediate L2 on attempt 1.
  const immediateL2 = resolveSettings(coder, { fixerStrongModel: l2, fixEscalateAfter: 0 });
  assert.deepEqual(selectFixModel(immediateL2, 1), { selection: l2, tier: 'L2', escalated: true });

  // No L2 configured -> falls back cleanly to L1/coder without escalation flag.
  assert.deepEqual(selectFixModel(defaults, 2), { selection: coder, tier: 'L1', escalated: false });
});
