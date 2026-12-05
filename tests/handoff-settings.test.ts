import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { HandoffStore } from '../handoff-store.ts';
import { profileSchema, resolveSettings, enabledRoles, checkCommands, type Scope, type Profile, type Settings } from '../handoff-settings.ts';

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
  let overrides: Profile = {};
  const view = () => ({ effective: resolveSettings(null, overrides), overrides, inheritedVerify: 'strict', issues: [], started: false, locked: false });
  const mount = () => renderSlot(tab as any, { threadId: 'owner', environment: { id: 'env' } }, { rpc: {
    status: () => snapshot(), handoffSettings: view, setHandoffSettings: (input: any) => { overrides = {...overrides,...input.patch}; return view(); },
  } });
  let slot = mount();
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    assert.equal(slot.queryByLabelText('Прожарка (Grilling)'),null);
    fireEvent.click(await slot.findByLabelText('Включить Explore'));
    assert.ok(slot.getByText('Модель исследования'));
    fireEvent.click(await slot.findByRole('button',{name:'Что такое Grilling?'}));
    assert.ok(slot.getByText(/Исследователь задаёт уточняющие вопросы/));
    fireEvent.click(await slot.findByLabelText('Прожарка (Grilling)'));
    fireEvent.click(await slot.findByLabelText('Включить Improve'));
    fireEvent.click(await slot.findByLabelText('Независимая проверка (+peer)'));
    assert.ok(slot.getByRole('button', { name: 'Независимый рецензент плана' }));
    const form = slot.getByLabelText('Включить Improve').closest('form')!;
    const research = slot.getByLabelText('Включить Explore').closest('form')!;
    fireEvent.click(within(form).getByRole('button',{name:'Сохранить'}));
    await waitFor(() => assert.deepEqual(overrides,{improve:true,peer:true}));
    await waitFor(() => assert.equal(within(form).queryByRole('button',{name:'Сохранить'}),null));
    fireEvent.click(within(research).getByRole('button',{name:'Отменить'}));
    assert.equal((slot.getByLabelText('Включить Explore') as HTMLInputElement).checked,false);
    fireEvent.click(slot.getByLabelText('Включить Explore'));
    fireEvent.click(slot.getByLabelText('Прожарка (Grilling)'));
    fireEvent.click(within(research).getByRole('button',{name:'Сохранить'}));
    await waitFor(() => assert.deepEqual(overrides, { explore:true, grilling:true, improve: true, peer: true }));
    slot.lifecycle.unmount();
    slot = mount();
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    assert.equal((await slot.findByLabelText('Включить Improve') as HTMLInputElement).checked, true);
    assert.ok(slot.getByText('Режим Verify из проекта · strict'));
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
