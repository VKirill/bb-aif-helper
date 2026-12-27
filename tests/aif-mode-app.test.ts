import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { snapshot, threadScope } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { rpcContract } from '../src/contract.ts';
import { DEFAULT_HANDOFF_SETTINGS, DEFAULT_PROJECT_GIT } from '../src/handoff/handoff-settings.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'EventTarget', 'getComputedStyle', 'CustomEvent', 'Event', 'NodeFilter', 'HTMLInputElement']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
const { loadPluginApp, renderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const { act, fireEvent, waitFor, within } = await import('@testing-library/react');
const app = await loadPluginApp(() => import('../src/app.tsx'));

const modeAction = app.composerCustomizations.find(c => c.id === 'aif-mode')!.actions![0];
const modeView = (on: boolean, configured: boolean | null = true, needsActivation?: boolean) =>
  ({ projectId: 'proj_test', on, configured, ...(needsActivation ? { needsActivation: true } : {}) });
const pillMentions = (draft: { mentions: readonly any[] }) =>
  draft.mentions.filter(m => m.kind === 'plugin' && m.provider === 'aif-mode' && m.id === 'aif-mode');

const workflowView = (mode: 'off' | 'aif' | 'handoff', projectId = 'proj_test') => ({
  projectId, mode, scopeKey: `project:${projectId}`, scopeLevel: 'project' as const, scopeLabel: projectId, inherited: false, projectMode: mode,
});
const handoffModeView = (mode: 'off' | 'armed' | 'active' | 'grilling' | 'stopped' = 'off', extra: Record<string, unknown> = {}) => ({
  mode,
  activation: mode === 'off' ? null : 'act_1',
  interview: false,
  research: null,
  reason: null,
  planner: null,
  previous: null,
  localAif: null,
  ...extra,
});
const handoffSettingsView = (patch: Record<string, unknown> = {}) => ({
  effective: { ...DEFAULT_HANDOFF_SETTINGS },
  overrides: {},
  inheritedVerify: 'normal' as const,
  inheritedGit: { ...DEFAULT_PROJECT_GIT },
  gitInherited: true,
  issues: [],
  permissions: { canEditRoles: true, canEditPlanMode: true, canEditCycle: true, lockReason: null },
  ...patch,
});

async function clickMode(slot: any) {
  const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
  await waitFor(() => assert.equal(trigger.disabled, false));
  fireEvent.click(trigger);
  return trigger;
}

test('new-thread composer without a project keeps the mode button disabled', async () => {
  const slot = renderSlot(modeAction, {}, { composer: { scope: { kind: 'new-thread', projectId: null } },
    rpc: { aifMode: () => { throw new Error('aifMode must not be called without a project'); } } });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    assert.equal(button.disabled, true);
    assert.equal(button.title, 'Сначала выберите проект');
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'aifMode').length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('thread without AI Factory opens the workflow tab instead of toggling the mode', async () => {
  const opened: unknown[] = [];
  const slot = renderSlot(modeAction, {}, {
    composer: { scope: threadScope('thr_test') },
    rpc: { aifMode: () => modeView(false, false), setAifMode: () => { throw new Error('setAifMode must not be called'); } },
    experimental_panel: { openTab: (options: any) => { opened.push(options); return true; } },
  });
  try {
    await clickMode(slot);
    await waitFor(() => assert.equal(opened.length, 1));
    assert.deepEqual(opened[0], { tab: { id: 'workflow', context: { kind: 'thread' }, availability: 'fixed' } });
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'setAifMode').length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('thread toggle calls setAifMode and reflects the pressed state', async () => {
  const calls: unknown[] = [];
  const slot = renderSlot(modeAction, {}, {
    composer: { scope: threadScope('thr_test') },
    rpc: { aifMode: () => modeView(false),
      setAifMode: (input: any) => { calls.push(input); return modeView(input.on); } },
  });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.disabled, false));
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    assert.equal(button.getAttribute('data-mode'), 'off');
    fireEvent.click(button);
    await waitFor(() => assert.deepEqual(calls, [{ threadId: 'thr_test', on: true }]));
    await waitFor(() => assert.equal(button.getAttribute('aria-pressed'), 'true'));
    assert.equal(button.getAttribute('data-mode'), 'aif');
  } finally { slot.lifecycle.unmount(); }
});

const pillBanner = app.composerCustomizations.find(c => c.id === 'aif-mode-pill')!.banners![0];
const pillMention = { from: 0, to: 11, label: 'AI Factory', kind: 'plugin' as const, pluginId: 'test-plugin', provider: 'aif-mode', id: 'aif-mode', icon: null };

test('the app never inserts the AI Factory tag by itself; a typed one leaves a command draft', async () => {
  const slot = renderSlot(pillBanner, {}, { composer: { scope: threadScope('thr_test') } });
  try {
    await act(async () => {});
    assert.equal(slot.inspection.composer.draft.text, '');
    assert.equal(slot.inspection.rpcCalls.length, 0, 'the banner reads nothing from the server');
    await slot.behavior.setComposerText('fix @AI Factory');
    assert.equal(slot.inspection.composer.draft.text, 'fix @AI Factory');
  } finally { slot.lifecycle.unmount(); }
  const typed = renderSlot(pillBanner, {}, { composer: { scope: threadScope('thr_test'), text: '@AI Factory', mentions: [pillMention] } });
  try {
    await act(async () => {});
    assert.equal(pillMentions(typed.inspection.composer.draft).length, 1, 'a plain message keeps the typed mention');
    await typed.behavior.setComposerText('/aif-verify @AI Factory');
    await waitFor(() => assert.equal(pillMentions(typed.inspection.composer.draft).length, 0));
    assert.equal(typed.inspection.composer.draft.text, '/aif-verify ');
  } finally { typed.lifecycle.unmount(); }
});

test('touching the mode icon keeps the composer focused and toggles once while working', async () => {
  const prior = { providerId: 'codex', model: 'prior', reasoningLevel: 'high' };
  const editor = document.createElement('textarea');
  document.body.append(editor);
  try {
    // off -> aif via setAifMode; aif -> handoff via enableHandoff (3-state cycle).
    for (const scenario of [
      { viewOn: false, handoff: 'off', method: 'setAifMode', next: () => modeView(true) },
      { viewOn: true, handoff: 'off', method: 'enableHandoff', next: () => handoffModeView('armed') },
    ] as const) {
      const slot = renderSlot(modeAction, {}, {
        composer: { scope: threadScope('owner'), isRunning: true, selection: prior },
        rpc: {
          aifMode: () => modeView(scenario.viewOn),
          handoffMode: () => handoffModeView(scenario.handoff),
          handoffStatus: () => null,
          workflowMode: () => workflowView('off'),
          setAifMode: () => modeView(true),
          enableHandoff: () => handoffModeView('armed'),
        },
      });
      try {
        editor.focus();
        const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
        await waitFor(() => assert.equal(button.disabled, false));
        if (scenario.method === 'enableHandoff') await waitFor(() => assert.match(button.title, /AI Factory включ/));
        const down = new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true });
        Object.defineProperty(down, 'pointerType', { value: 'touch' });
        assert.equal(fireEvent(button, down), false, 'keep focus on the editor during touch');
        assert.equal(slot.inspection.rpcCalls.filter(call => call.method === scenario.method).length, 0);
        fireEvent.click(button);
        await waitFor(() => assert.equal(slot.inspection.rpcCalls.filter(call => call.method === scenario.method).length, 1));
        assert.equal(document.activeElement, editor);
      } finally { slot.lifecycle.unmount(); }
    }
  } finally { editor.remove(); }
});

test('mobile mode selector stays inline inside the composer toolbar with a single button and no floating banner', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({
    matches: query === '(max-width: 767px)', addEventListener() {}, removeEventListener() {},
  }) });
  try {
    const banners = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners!;
    assert.equal(banners.find(b => b.id === 'mobile-modes'), undefined, 'separate floating mobile-modes banner must not exist');
    for (const layout of ['compact', 'expanded'] as const) {
      const options = { composer: { layout, scope: threadScope('owner') },
        rpc: { aifMode: () => modeView(false), workflowMode: () => workflowView('off') } };
      const inline = renderSlot(modeAction, {}, options);
      try {
        const button = within(inline.container).getByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
        await waitFor(() => assert.equal(button.disabled, false));
      } finally { inline.lifecycle.unmount(); }
    }
  } finally {
    if (descriptor) Object.defineProperty(window, 'matchMedia', descriptor);
    else Reflect.deleteProperty(window, 'matchMedia');
  }
});

test('the app never inserts the AI Factory tag into the composer by itself', () => {
  assert.deepEqual(app.composerCustomizations.map(c => c.id).sort(), ['aif-mode', 'aif-mode-pill', 'suggested-commands']);
});

test('turning the mode off removes the pill from the draft', async () => {
  const pillMention = { from: 0, to: 11, label: 'AI Factory', kind: 'plugin' as const, pluginId: 'test-plugin', provider: 'aif-mode', id: 'aif-mode', icon: null };
  const calls: unknown[] = [];
  const slot = renderSlot(modeAction, {}, {
    composer: { scope: threadScope('thr_test'), text: '@AI Factory', mentions: [pillMention] },
    rpc: { aifMode: () => modeView(true),
      setAifMode: (input: any) => { calls.push(input); return modeView(input.on); } },
  });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    fireEvent.click(button);
    await waitFor(() => assert.deepEqual(calls, [{ threadId: 'thr_test', on: false }]));
    await waitFor(() => assert.equal(slot.inspection.composer.text, ''));
    assert.equal(pillMentions(slot.inspection.composer.draft).length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('«В работе» shows the requested model and warns on fallback and mismatch', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const child = (patch: Record<string, unknown>) => ({ id: 'thr_x', title: 'Тред', status: 'idle', providerId: 'codex',
    updatedAt: '2026-11-17T00:00:00Z', execution: null, fallback: null, mismatch: null, ...patch });
  const delegation = () => ({ choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null,
    children: [
      child({ id: 'thr_aif', title: 'AIF · demo · 1', status: 'active',
        execution: { model: 'gpt-6.2-sol', reasoning: 'high' },
        fallback: { from: 'gpt-6.2-sol', to: 'gpt-6.2-mini', reason: 'refusal' },
        mismatch: 'Ожидалась модель codex · gpt-6.2-luna' }),
      child({ id: 'thr_plain', title: 'Прочее', providerId: null }),
    ] });
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const slot = renderSlot(tab as any, { threadId: 'thr_working', environment: { id: 'env_working' } }, { rpc: { status: () => s, delegation } });
  try {
    // The first render of the whole tab in this file; a loaded Windows runner needs over 10 s (PR #3, run 45869464666).
    const aifRow = (await slot.findByText('AIF · demo · 1', {}, { timeout: 30_000 })).closest('li')!;
    within(aifRow).getByText(/gpt-6\.2-sol · high/);
    within(aifRow).getByText(/Подмена: gpt-6\.2-sol → gpt-6\.2-mini \(отказ модели\)/);
    within(aifRow).getByText(/Ожидалась модель codex · gpt-6\.2-luna/);
    // Completed workers stay collapsed until opened.
    assert.equal(slot.queryByText('Прочее'), null);
    fireEvent.click(slot.getByRole('button', { name: /Завершённые задачи/ }));
    const plainRow = (await slot.findByText('Прочее')).closest('li')!;
    within(plainRow).getByText('готово');
    assert.ok(within(plainRow).queryByText(/⚠/) === null, 'element should be absent');
    assert.equal([...slot.container.querySelectorAll('span')].filter(el => el.textContent?.trim().startsWith('⚠')).length, 2);
  } finally { slot.lifecycle.unmount(); }
});

test('the enabled AI Factory mode button uses its own orange fill with a white factory icon', async () => {
  const slot = renderSlot(modeAction, {}, { composer: { scope: threadScope('thr_test') }, rpc: { aifMode: () => modeView(true, true) } });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    assert.equal(button.style.color, 'rgb(255, 255, 255)');
    assert.equal(button.style.background.includes('rgb(234, 88, 12)'), true);
    assert.ok(button.querySelector('svg path'), 'factory icon is drawn inline');
  } finally { slot.lifecycle.unmount(); }
});

test('mid-thread AI Factory activation card submits plan with @AI Factory or attaches mention for text', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const slot1 = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_mid') },
    rpc: {
      aifMode: () => modeView(true, true, true),
      handoffMode: () => handoffModeView('off'),
      handoffStatus: () => null,
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    await slot1.findByText('AI Factory подключён к треду');
    fireEvent.click(slot1.getByRole('button', { name: 'Сделать план (/aif-plan)' }));
    await waitFor(() => assert.equal(slot1.inspection.composer.submits.length, 1));
  } finally { slot1.lifecycle.unmount(); }

  const slot2 = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_mid2'), text: 'почини кэш' },
    rpc: {
      aifMode: () => modeView(true, true, true),
      handoffMode: () => handoffModeView('off'),
      handoffStatus: () => null,
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    await slot2.findByText('AI Factory подключён к треду');
    fireEvent.click(slot2.getByRole('button', { name: 'С текстом' }));
    await waitFor(() => assert.equal(slot2.inspection.composer.draft.text, '@AI Factory почини кэш'));
    assert.equal(pillMentions(slot2.inspection.composer.draft).length, 1);
  } finally { slot2.lifecycle.unmount(); }
});
const priorHandoffSelection = {providerId:'codex',model:'old',reasoningLevel:'low'} as const;

test('Settings tab shows WorkflowModeSection for the current section and lets the user switch or reset to project', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const delegation = () => ({ choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null, children: [] });
  let current = { projectId: 'proj_clients', mode: 'aif', scopeKey: 'folder:proj_clients:h1:/workspace/clients/ett22.ru',
    scopeLevel: 'section', scopeLabel: 'ett22.ru', inherited: false, projectMode: 'off' };
  const calls: unknown[] = [];
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const slot = renderSlot(tab as any, { threadId: 'thr_sec', environment: { id: 'env_sec' } }, {
    rpc: {
      status: () => s,
      delegation,
      workflowMode: () => current,
      setWorkflowMode: (input: any) => {
        calls.push(input);
        current = input.mode === null
          ? { ...current, mode: 'off', inherited: true }
          : { ...current, mode: input.mode, inherited: false };
        return current;
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
      handoffSettings: () => handoffSettingsView(),
    },
  });
  try {
    const settingsBtn = await slot.findByRole('tab', { name: 'Настройки' });
    fireEvent.click(settingsBtn);
    const modeSection = within(await slot.findByRole('region', { name: 'Режим работы' }));
    await modeSection.findByText(/Раздел «ett22\.ru» · ручное ведение задач/);
    const group = await modeSection.findByRole('group', { name: 'Режим работы по умолчанию' });
    const handoffBtn = within(group).getByRole('button', { name: 'Handoff' });
    fireEvent.click(handoffBtn);
    await waitFor(() => assert.deepEqual(calls, [{ threadId: 'thr_sec', mode: 'handoff' }]));
    await waitFor(() => assert.equal(handoffBtn.getAttribute('aria-pressed'), 'true'));
    await modeSection.findByText(/Раздел «ett22\.ru» · активен в этом треде; новые треды стартуют в Handoff/);
    const resetBtn = modeSection.getByRole('button', { name: 'Как в проекте' });
    assert.equal(within(group).queryByRole('button', { name: 'Как в проекте' }), null);
    fireEvent.click(resetBtn);
    await waitFor(() => assert.deepEqual(calls.at(-1), { threadId: 'thr_sec', mode: null }));
    await modeSection.findByText(/Раздел «ett22\.ru» · наследуется от проекта \(Выкл\)/);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('WorkflowModeSection asks confirmation before stopping an active Handoff run when switching to AI Factory', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const delegation = () => ({ choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null, children: [] });
  let currentMode = 'handoff';
  let liveHandoff: 'active' | 'stopped' = 'active';
  const calls: Array<{ method: string; input: any }> = [];
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const slot = renderSlot(tab as any, { threadId: 'thr_active_switch', environment: { id: 'env_sec' } }, {
    rpc: {
      status: () => s,
      delegation,
      handoffMode: () => handoffModeView(liveHandoff),
      workflowMode: () => ({
        projectId: 'proj_clients', mode: currentMode, scopeKey: 'folder:proj_clients:h1:/workspace/clients/ett22.ru',
        scopeLevel: 'section', scopeLabel: 'ett22.ru', inherited: false, projectMode: 'off',
      }),
      stopHandoff: (input: any) => {
        calls.push({ method: 'stopHandoff', input });
        liveHandoff = 'stopped';
        if (input.toAif) currentMode = 'aif';
        return handoffModeView('stopped');
      },
      setWorkflowMode: (input: any) => {
        calls.push({ method: 'setWorkflowMode', input });
        currentMode = input.mode ?? 'off';
        return {
          projectId: 'proj_clients', mode: currentMode, scopeKey: 'folder:proj_clients:h1:/workspace/clients/ett22.ru',
          scopeLevel: 'section', scopeLabel: 'ett22.ru', inherited: false, projectMode: 'off',
        };
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
      handoffSettings: () => handoffSettingsView(),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: 'Настройки' }));
    const modeSection = within(await slot.findByRole('region', { name: 'Режим работы' }));
    const group = await modeSection.findByRole('group', { name: 'Режим работы по умолчанию' });
    fireEvent.click(within(group).getByRole('button', { name: 'AI Factory' }));
    await slot.findByText('Остановить активный Handoff?');
    assert.equal(calls.length, 0, 'must wait for confirmation before stopping active Handoff');
    fireEvent.click(slot.getByRole('button', { name: 'Остановить и переключить' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].method, 'stopHandoff');
    assert.deepEqual(calls[0].input, { threadId: 'thr_active_switch', toAif: true, remember: true });
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('Settings expands HandoffSettingsForm and PlannerRow when mode is handoff and collapses cycle when mode is aif', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const delegation = () => ({ choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null, children: [] });
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const slot = renderSlot(tab as any, { threadId: 'thr_modes', environment: { id: 'env_modes' } }, {
    experimental_rpcContract: rpcContract,
    rpc: {
      status: () => s,
      delegation,
      handoffSettings: () => handoffSettingsView(),
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'handoff', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'handoff',
      }),
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const executors = within(await slot.findByRole('region', { name: 'Исполнители' }));
    await executors.findByRole('button', { name: 'Изменить: Планировщик' });
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    await cycle.findByRole('form', { name: 'Цикл Handoff' });
    await cycle.findByRole('group', { name: 'Уровень плана' });
    await cycle.findByRole('group', { name: 'Управление' });
  } finally { slot.lifecycle.unmount(); }

  const aifSlot = renderSlot(tab as any, { threadId: 'thr_modes_aif', environment: { id: 'env_modes_aif' } }, {
    experimental_rpcContract: rpcContract,
    rpc: {
      status: () => s,
      delegation,
      handoffSettings: () => handoffSettingsView(),
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'aif', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'aif',
      }),
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
    },
  });
  try {
    fireEvent.click(await aifSlot.findByRole('tab', { name: /Настройки/ }));
    const executors = within(await aifSlot.findByRole('region', { name: 'Исполнители' }));
    await executors.findByRole('button', { name: 'Изменить: Код' });
    assert.equal(executors.queryByRole('button', { name: 'Изменить: Планировщик' }), null);
    const cycle = within(await aifSlot.findByRole('region', { name: 'Цикл Handoff' }));
    const toggle = await cycle.findByRole('button', { name: /Параметры цикла/ });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(cycle.queryByRole('form', { name: 'Цикл Handoff' }), null);
  } finally { aifSlot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('handoff mode icon turns off via stopHandoff, then cycles off -> aif via setAifMode', async () => {
  const calls: Array<{ method: string; input: any }> = [];
  let currentMode: 'armed' | 'off' = 'armed';
  let aifOn = false;
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_keep_h'), selection: priorHandoffSelection },
    rpc: {
      aifMode: () => modeView(aifOn),
      handoffMode: () => handoffModeView(currentMode),
      handoffStatus: () => null,
      workflowMode: () => ({ ...workflowView('off'), lastActiveMode: 'handoff' }),
      stopHandoff: (input: any) => {
        calls.push({ method: 'stopHandoff', input });
        currentMode = 'off';
        return handoffModeView('off');
      },
      setAifMode: (input: any) => {
        calls.push({ method: 'setAifMode', input });
        aifOn = input.on;
        return modeView(aifOn);
      },
    },
  });
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].method, 'stopHandoff');
    assert.equal(calls[0].input.threadId, 'thr_keep_h');
    assert.equal(calls[0].input.toAif, false);
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    // Next click in the 3-state cycle (off -> aif) arms AI Factory, not Handoff.
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(calls.length, 2));
    assert.equal(calls[1].method, 'setAifMode');
    assert.deepEqual(calls[1].input, { threadId: 'thr_keep_h', on: true });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'aif'));
  } finally { slot.lifecycle.unmount(); }
});

test('AifActivationCard preserves existing draft text when starting plan and shows submit errors', async () => {
  const { createElement, useLayoutEffect } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  let captured = '';
  function Wrapper() {
    const c = useComposer();
    useLayoutEffect(() => { if (c.text.includes('/aif-plan')) captured = c.text; }, [c.text]);
    return createElement(banner.component, {});
  }
  const slot = renderSlot({ component: Wrapper }, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_act'),
      text: 'Учти мобильную вёрстку',
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => handoffModeView('off'),
      handoffStatus: () => null,
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    const startBtn = await slot.findByRole('button', { name: 'Сделать план (/aif-plan)' });
    fireEvent.click(startBtn);
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    assert.match(captured, /^@AI Factory /);
    assert.match(captured, /\/aif-plan/);
    assert.match(captured, /Учти мобильную вёрстку$/);
  } finally { slot.lifecycle.unmount(); }

  const errSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_act_err'),
      submittingBlockedReason: 'Отправка временно заблокирована',
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => handoffModeView('off'),
      handoffStatus: () => null,
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    fireEvent.click(await errSlot.findByRole('button', { name: 'Сделать план (/aif-plan)' }));
    await errSlot.findByRole('alert');
    assert.match(errSlot.getByRole('alert').textContent!, /Отправка временно заблокирована/);
  } finally { errSlot.lifecycle.unmount(); }
});

test('plugin settingsSection previews exact system instructions, tools and skills for AI Factory, Handoff and Off modes', async () => {
  const section = app.settingsSections.find(s => s.id === 'system-instructions');
  assert.ok(section, 'expected system-instructions settingsSection registration');
  const preview = (enabled: boolean) => ({
    enabled,
    modes: {
      off: { tools: [], skills: [], instructions: '', stageNote: '0 токенов при выключенном режиме.' },
      aif: { tools: ['aif_chat_status'], skills: ['aif-chat', 'aif-scout'], instructions: '## AI Factory mode\nUse aif_chat_status.', stageNote: 'Инструкция для AI Factory.' },
      handoff: { tools: [], skills: [], instructions: '', stageNote: 'Движок Handoff обновляется.' },
    },
  });
  const slot = renderSlot(section, {}, {
    pluginId: 'aif-chat',
    rpc: { systemInstructionsPreview: () => preview(true) },
  });
  try {
    await slot.findByText(/Use aif_chat_status/);
    assert.ok(slot.getByText('Инструменты: aif_chat_status'));
    assert.ok(slot.getByText('Навыки: aif-chat, aif-scout'));
    const group = slot.getByRole('group', { name: 'Режим системной инструкции' });
    fireEvent.click(within(group).getByRole('button', { name: 'Handoff' }));
    await slot.findByText(/Движок Handoff обновляется/);
    assert.ok(slot.getByText('Инструменты: нет'));
    assert.ok(slot.getByText('Навыки: нет'));
    fireEvent.click(within(group).getByRole('button', { name: 'Выкл' }));
    await slot.findByText(/Пусто — ничего не добавляется в системное сообщение/);
    assert.ok(slot.getByText('0 токенов'));
  } finally { slot.lifecycle.unmount(); }

  const disabledSlot = renderSlot(section, {}, {
    pluginId: 'aif-chat',
    rpc: { systemInstructionsPreview: () => preview(false) },
  });
  try {
    await disabledSlot.findByText(/Переключатель «Карточки AI Factory в чате» выключен/);
  } finally { disabledSlot.lifecycle.unmount(); }
});

test('newThreadPanelAction exposes AI Factory and Handoff settings before starting a thread', async () => {
  const action = app.newThreadPanelActions.find(a => a.id === 'workflow');
  assert.ok(action, 'expected workflow newThreadPanelAction registration');
  assert.equal(action.title, 'AI Factory');

  const emptySlot = renderSlot(action, { projectId: null, params: null }, { pluginId: 'aif-chat', rpc: {} });
  try {
    await emptySlot.findByText(/Выберите проект в окне нового треда/);
  } finally { emptySlot.lifecycle.unmount(); }

  const calls: { method: string; input: any }[] = [];
  const slot = renderSlot(action, { projectId: 'proj_pre', params: null }, {
    pluginId: 'aif-chat',
    rpc: {
      workflowMode: (input: any) => {
        calls.push({ method: 'workflowMode', input });
        return { projectId: 'proj_pre', mode: 'handoff', scopeKey: 'project:proj_pre', scopeLevel: 'project', scopeLabel: 'SEO Cluster', inherited: false, projectMode: 'handoff' };
      },
      delegation: (input: any) => {
        calls.push({ method: 'delegation', input });
        return { choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
          verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
          configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null, children: [] };
      },
      handoffSettings: (input: any) => {
        calls.push({ method: 'handoffSettings', input });
        return handoffSettingsView();
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
    },
  });
  try {
    await slot.findByText(/Проект «SEO Cluster»/);
    const executors = within(await slot.findByRole('region', { name: 'Исполнители' }));
    await executors.findByRole('button', { name: 'Изменить: Планировщик' });
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    await cycle.findByRole('form', { name: 'Цикл Handoff' });
    await cycle.findByRole('group', { name: 'Уровень плана' });
    assert.ok(calls.some(c => c.method === 'delegation' && c.input.projectId === 'proj_pre' && !c.input.threadId));
    assert.ok(calls.some(c => c.method === 'handoffSettings' && c.input.projectId === 'proj_pre' && !c.input.threadId));
  } finally { slot.lifecycle.unmount(); }
});

test('AifActivationCard.startPlan preserves existing user mentions with rebased spans', async () => {
  const { createElement, useLayoutEffect } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  let capturedDraft: { text: string; mentions: readonly any[] } = { text: '', mentions: [] };
  function Wrapper() {
    const c = useComposer();
    useLayoutEffect(() => { if (c.text.includes('/aif-plan')) capturedDraft = c.draft; }, [c.draft, c.text]);
    return createElement(banner.component, {});
  }
  const userMention = { kind: 'thread' as const, threadId: 'thr_prev', label: 'prev', from: 2, to: 7 };
  const slot = renderSlot({ component: Wrapper }, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_act_mentions'),
      text: '  @prev проверь файл  ',
      mentions: [userMention],
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => handoffModeView('off'),
      handoffStatus: () => null,
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Сделать план (/aif-plan)' }));
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    assert.equal(capturedDraft.mentions.length, 2);
    const preserved = capturedDraft.mentions[1];
    assert.equal(preserved.kind, 'thread');
    assert.equal(preserved.threadId, 'thr_prev');
    assert.equal(capturedDraft.text.slice(preserved.from, preserved.to), '@prev');
  } finally { slot.lifecycle.unmount(); }
});

test('single composer button stays one clean toggle without extra dropdown arrows and reflects project/section mode', async () => {
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_single'), selection: priorHandoffSelection },
    rpc: {
      aifMode: () => modeView(true),
      handoffMode: () => handoffModeView('off'),
      workflowMode: () => workflowView('aif'),
    },
  });
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'aif'));
    assert.equal(slot.queryByRole('button', { name: 'Выбрать режим работы' }), null);
  } finally { slot.lifecycle.unmount(); }
});

test('NewThreadSetupCard offers install for existing unconfigured project and bootstrap+plan for empty section', async () => {
  const { createElement, useLayoutEffect } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];

  // 1) Existing non-empty project without AI Factory when mode is ON.
  let capturedInstall = '';
  let capturedInstallMentions: unknown[] = [];
  function InstallWrapper() {
    const c = useComposer();
    useLayoutEffect(() => {
      if (c.text.includes('ai-factory init')) {
        capturedInstall = c.text;
        capturedInstallMentions = [...c.draft.mentions];
      }
    }, [c.draft.mentions, c.text]);
    return createElement(banner.component, {});
  }
  const existingSlot = renderSlot({ component: InstallWrapper }, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_exist' }, selection: priorHandoffSelection },
    rpc: {
      aifMode: () => ({
        projectId: 'proj_exist', on: true, configured: false,
        workspace: { exists: true, configured: false, isEmpty: false, hasGit: true, hasGitHead: true },
      }),
      workflowMode: () => ({
        projectId: 'proj_exist', mode: 'aif', scopeKey: 'project:proj_exist',
        scopeLevel: 'project', scopeLabel: 'Demo', inherited: false, projectMode: 'aif',
      }),
    },
  });
  try {
    await existingSlot.findByText('AI Factory не установлен в этом проекте');
    fireEvent.click(await existingSlot.findByRole('button', { name: 'Установить AI Factory' }));
    await waitFor(() => assert.equal(existingSlot.inspection.composer.submits.length, 1));
    assert.match(capturedInstall, /^@AI Factory /);
    assert.match(capturedInstall, /ai-factory init --agents claude,antigravity,codex --skills all --symlinks/);
    assert.equal(capturedInstallMentions.length, 1);
    assert.equal((capturedInstallMentions[0] as any).provider, 'aif-mode');
  } finally { existingSlot.lifecycle.unmount(); }

  // 2) Brand-new empty section without files or Git HEAD: requires idea for bootstrap+plan, then submits bootstrap prompt.
  let capturedBootstrap = '';
  function BootstrapWrapper() {
    const c = useComposer();
    useLayoutEffect(() => { if (c.text.includes('DESCRIPTION.md')) capturedBootstrap = c.text; }, [c.text]);
    return createElement(banner.component, {});
  }
  const emptySlot = renderSlot({ component: BootstrapWrapper }, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_empty' }, selection: priorHandoffSelection, text: '' },
    rpc: {
      aifMode: () => ({
        projectId: 'proj_empty', on: true, configured: false,
        workspace: { exists: true, configured: false, isEmpty: true, hasGit: false, hasGitHead: false },
      }),
      workflowMode: () => ({
        projectId: 'proj_empty', mode: 'aif', scopeKey: 'folder:proj_empty:h1:/workspace/new-app',
        scopeLevel: 'section', scopeLabel: 'new-app', inherited: false, projectMode: 'off',
      }),
    },
  });
  try {
    await emptySlot.findByText('Новый пустой раздел · AI Factory не настроен');
    fireEvent.click(await emptySlot.findByRole('button', { name: 'Инициализировать и спланировать' }));
    await emptySlot.findByRole('alert');
    assert.equal(emptySlot.inspection.composer.submits.length, 0);

    await emptySlot.behavior.setComposerText('Сделать Telegram-бота для трекинга задач');
    fireEvent.click(await emptySlot.findByRole('button', { name: 'Инициализировать и спланировать' }));
    await waitFor(() => assert.equal(emptySlot.inspection.composer.submits.length, 1));
    assert.match(capturedBootstrap, /git init/);
    assert.match(capturedBootstrap, /DESCRIPTION\.md/);
    assert.match(capturedBootstrap, /Сделать Telegram-бота для трекинга задач/);
  } finally { emptySlot.lifecycle.unmount(); }

  // 3) Hidden when mode is OFF or when AI Factory is already configured.
  const hiddenSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_off' }, selection: priorHandoffSelection },
    rpc: {
      aifMode: () => ({
        projectId: 'proj_off', on: false, configured: false,
        workspace: { exists: true, configured: false, isEmpty: true, hasGit: false, hasGitHead: false },
      }),
      workflowMode: () => workflowView('off'),
    },
  });
  try {
    await act(async () => {});
    assert.equal(hiddenSlot.queryByRole('region', { name: 'Установка AI Factory' }), null);
  } finally { hiddenSlot.lifecycle.unmount(); }
});

test('AI Factory card shows Запустить в Handoff for pending .md plans, Проверить в Handoff for completed plans, and hides it for ultra bundles', async () => {
  const pendingSnap = snapshot({
    target: {
      path: '.ai-factory/plans/feature-demo.md',
      title: 'Feature Demo',
      id: 'feature-demo',
      kind: 'full',
      tasks: [
        { id: '1', title: 'Setup', done: true },
        { id: '2', title: 'Implement', done: false },
      ],
    },
  });
  pendingSnap.actions = workflowActions(pendingSnap);
  const launchCalls: any[] = [];
  const directive = app.messageDirectives[0]!;
  const pendingSlot = renderSlot(directive as any, {
    message: { id: 'm1', threadId: 'thr_card_pending', turnId: 't1', projectId: 'proj_test' },
    attributes: { card: '11111111-1111-4111-8111-111111111111', target: '.ai-factory/plans/feature-demo.md', phase: 'implement' },
    source: '::aif-chat{phase="implement" card="11111111-1111-4111-8111-111111111111"}',
    openWorkspaceFile: null,
  }, {
    rpc: {
      cardVisibility: () => ({ state: 'current' }),
      status: () => pendingSnap,
      handoffLaunchPlan: (input: any) => {
        launchCalls.push(input);
        return { threadId: 'thr_new_hoff', taskId: 'task_1', status: 'plan_ready' };
      },
    },
  });
  try {
    const btn = await pendingSlot.findByRole('button', { name: 'Запустить в Handoff' });
    fireEvent.click(btn);
    await waitFor(() => assert.equal(launchCalls.length, 1));
    assert.deepEqual(launchCalls[0], {
      threadId: 'thr_card_pending',
      planPath: '.ai-factory/plans/feature-demo.md',
      planTitle: 'Feature Demo',
      planKind: 'full',
      verifyOnly: false,
    });
  } finally { pendingSlot.lifecycle.unmount(); }

  const doneSnap = snapshot({
    target: {
      path: '.ai-factory/plans/feature-demo.md',
      title: 'Feature Demo',
      id: 'feature-demo',
      kind: 'full',
      tasks: [
        { id: '1', title: 'Setup', done: true },
        { id: '2', title: 'Implement', done: true },
      ],
    },
  });
  doneSnap.actions = workflowActions(doneSnap);
  const doneSlot = renderSlot(directive as any, {
    message: { id: 'm2', threadId: 'thr_card_done', turnId: 't2', projectId: 'proj_test' },
    attributes: { card: '22222222-2222-4222-8222-222222222222', target: '.ai-factory/plans/feature-demo.md', phase: 'done' },
    source: '::aif-chat{phase="done" card="22222222-2222-4222-8222-222222222222"}',
    openWorkspaceFile: null,
  }, {
    rpc: {
      cardVisibility: () => ({ state: 'current' }),
      status: () => doneSnap,
      handoffLaunchPlan: (input: any) => {
        launchCalls.push(input);
        return { threadId: 'thr_new_hoff_verify', taskId: 'task_2', status: 'plan_ready' };
      },
    },
  });
  try {
    const btn = await doneSlot.findByRole('button', { name: 'Проверить в Handoff' });
    fireEvent.click(btn);
    await waitFor(() => assert.equal(launchCalls.length, 2));
    assert.equal(launchCalls[1].verifyOnly, true);
  } finally { doneSlot.lifecycle.unmount(); }

  const ultraSnap = snapshot({
    target: {
      path: '.ai-factory/plans/ultra-bundle/index.md',
      title: 'Ultra Bundle',
      id: 'ultra-bundle',
      kind: 'ultra',
      tasks: [{ id: '1', title: 'Phase 1', done: false }],
    },
  });
  ultraSnap.actions = workflowActions(ultraSnap);
  const ultraSlot = renderSlot(directive as any, {
    message: { id: 'm3', threadId: 'thr_card_ultra', turnId: 't3', projectId: 'proj_test' },
    attributes: { card: '33333333-3333-4333-8333-333333333333', target: '.ai-factory/plans/ultra-bundle/index.md', phase: 'implement' },
    source: '::aif-chat{phase="implement" card="33333333-3333-4333-8333-333333333333"}',
    openWorkspaceFile: null,
  }, {
    rpc: { cardVisibility: () => ({ state: 'current' }), status: () => ultraSnap },
  });
  try {
    await ultraSlot.findByText(/Задачи плана/);
    assert.equal(ultraSlot.queryByRole('button', { name: 'Запустить в Handoff' }), null);
    assert.equal(ultraSlot.queryByRole('button', { name: 'Проверить в Handoff' }), null);
  } finally { ultraSlot.lifecycle.unmount(); }

  const busySnap = snapshot({
    threadState: 'active',
    target: {
      path: '.ai-factory/plans/feature-demo.md',
      title: 'Feature Demo',
      id: 'feature-demo',
      kind: 'full',
      tasks: [{ id: '1', title: 'Implement', done: false }],
    },
  });
  busySnap.actions = workflowActions(busySnap);
  const busySlot = renderSlot(directive as any, {
    message: { id: 'm4', threadId: 'thr_card_busy', turnId: 't4', projectId: 'proj_test' },
    attributes: { card: '44444444-4444-4444-8444-444444444444', target: '.ai-factory/plans/feature-demo.md', phase: 'implement' },
    source: '::aif-chat{phase="implement" card="44444444-4444-4444-8444-444444444444"}',
    openWorkspaceFile: null,
  }, {
    rpc: { cardVisibility: () => ({ state: 'current' }), status: () => busySnap },
  });
  try {
    const busyBtn = await busySlot.findByRole('button', { name: 'Запустить в Handoff' }) as HTMLButtonElement;
    assert.equal(busyBtn.disabled, true, 'must disable Handoff launch while source thread is mutating the checkout');
  } finally { busySlot.lifecycle.unmount(); }
});

test('composer mode button cycles off -> aif -> handoff -> off on a thread with matching icons and tooltips', async () => {
  const calls: Array<{ method: string; input: any }> = [];
  let aifOn = false;
  let handoff: 'off' | 'armed' = 'off';
  const rpc = {
    aifMode: () => modeView(aifOn),
    handoffMode: () => handoffModeView(handoff),
    handoffStatus: () => null,
    workflowMode: () => workflowView('off'),
    setAifMode: (input: any) => { calls.push({ method: 'setAifMode', input }); aifOn = input.on; return modeView(aifOn); },
    enableHandoff: (input: any) => { calls.push({ method: 'enableHandoff', input }); handoff = 'armed'; return handoffModeView('armed'); },
    stopHandoff: (input: any) => { calls.push({ method: 'stopHandoff', input }); handoff = 'off'; return handoffModeView('off'); },
  };
  const offSlot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_cycle_off'), selection: priorHandoffSelection },
    rpc,
  });
  try {
    const button = await offSlot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.disabled, false));
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'off'));
    assert.match(button.title, /Режим выключен/);
    assert.equal(button.style.background, '');
    assert.ok(button.innerHTML.includes('M3 21V11'), 'off state renders the neutral FactoryIcon');
    fireEvent.click(button);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].method, 'setAifMode');
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    assert.match(button.title, /AI Factory включ/);
    assert.ok(button.style.background.includes('234, 88, 12'), 'aif state uses the orange fill');
    assert.ok(button.innerHTML.includes('M3 21V11'), 'aif state keeps the FactoryIcon');
  } finally { offSlot.lifecycle.unmount(); }

  aifOn = true; handoff = 'off'; calls.length = 0;
  const aifSlot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_cycle_aif'), selection: priorHandoffSelection },
    rpc,
  });
  try {
    const button = await aifSlot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    fireEvent.click(button);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].method, 'enableHandoff');
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
    assert.match(button.title, /Handoff включ/);
    assert.ok(button.style.background.includes('139, 45, 139'), 'handoff state uses the purple fill');
    assert.ok(button.innerHTML.includes('translate(24 0)'), 'handoff state renders the HandoffIcon');
  } finally { aifSlot.lifecycle.unmount(); }

  aifOn = false; handoff = 'armed'; calls.length = 0;
  const handoffSlot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_cycle_handoff'), selection: priorHandoffSelection },
    rpc,
  });
  try {
    const button = await handoffSlot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
    assert.match(button.title, /Handoff включ/);
    fireEvent.click(button);
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].method, 'stopHandoff');
    assert.equal(calls[0].input.toAif, false);
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'off'));
    assert.match(button.title, /Режим выключен/);
    assert.ok(button.innerHTML.includes('M3 21V11'), 'returning to off restores the neutral FactoryIcon');
  } finally { handoffSlot.lifecycle.unmount(); }
});

test('composer mode button cycles off -> aif -> handoff -> off in 3 clicks on new-thread', async () => {
  const draftId = '11111111-1111-4111-8111-111111111111';
  const selection = { providerId: 'codex', model: 'm', reasoningLevel: 'high', environment: { type: 'reuse' as const, environmentId: 'env_cycle' } };
  const selected = { providerId: 'codex', model: 'm', reasoningLevel: 'high', serviceTier: null };
  const mkDraft = (projectId: string) => ({ id: draftId, projectId, research: { explore: true, grilling: true, exploreModel: null }, offered: false, previous: null, selected });
  let wfMode: 'off' | 'aif' | 'handoff' = 'off';
  let draft: any = null;
  const calls: Array<{ method: string; input?: unknown }> = [];
  const projectId = 'proj_cycle_new';
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId }, selection },
    rpc: {
      aifMode: () => modeView(wfMode === 'aif'),
      workflowMode: () => workflowView(wfMode, projectId),
      handoffDraft: () => draft,
      prepareHandoffDraft: () => { calls.push({ method: 'prepareHandoffDraft' }); draft = mkDraft(projectId); return draft; },
      cancelHandoffDraft: () => { calls.push({ method: 'cancelHandoffDraft' }); draft = null; return { ok: true }; },
      setAifMode: (input: any) => { calls.push({ method: 'setAifMode', input }); wfMode = input.on ? 'aif' : 'off'; return modeView(wfMode === 'aif'); },
      setWorkflowMode: (input: any) => { calls.push({ method: 'setWorkflowMode', input }); wfMode = input.mode ?? 'off'; return workflowView(wfMode, projectId); },
    },
  });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.disabled, false));
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'off'));
    assert.match(button.title, /Режим выключен/);
    fireEvent.click(button);
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    assert.match(button.title, /AI Factory включ/);
    assert.ok(button.style.background.includes('234, 88, 12'));
    fireEvent.click(button);
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
    assert.match(button.title, /Handoff включ/);
    assert.ok(button.style.background.includes('139, 45, 139'));
    assert.ok(button.innerHTML.includes('translate(24 0)'));
    fireEvent.click(button);
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'off'));
    assert.match(button.title, /Режим выключен/);
    assert.ok(button.innerHTML.includes('M3 21V11'), 'returning to off restores the neutral FactoryIcon');
    assert.ok(calls.some(c => c.method === 'prepareHandoffDraft'));
    assert.ok(calls.some(c => c.method === 'cancelHandoffDraft'));
  } finally { slot.lifecycle.unmount(); }

  // Armed Handoff draft with AI Factory off returns straight to off.
  const hoffProjectId = 'proj_cycle_new_hoff';
  const hoffDraft = mkDraft(hoffProjectId);
  const hoffCalls: Array<{ method: string; input: any }> = [];
  const hoffSlot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: { kind: 'new-thread', projectId: hoffProjectId },
      selection,
      text: '@Handoff plan work',
      mentions: [{ kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: `draft/${draftId}`, label: 'Handoff', from: 0, to: 8 }],
    },
    rpc: {
      aifMode: () => modeView(false),
      workflowMode: () => workflowView('off', hoffProjectId),
      handoffDraft: () => hoffDraft,
      cancelHandoffDraft: (input: any) => { hoffCalls.push({ method: 'cancelHandoffDraft', input }); return { ok: true }; },
      setAifMode: (input: any) => { hoffCalls.push({ method: 'setAifMode', input }); return modeView(input.on); },
      setWorkflowMode: (input: any) => { hoffCalls.push({ method: 'setWorkflowMode', input }); return workflowView('off', hoffProjectId); },
    },
  });
  try {
    const hoffButton = await hoffSlot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(hoffButton.getAttribute('data-mode'), 'handoff'));
    assert.match(hoffButton.title, /Handoff включ/);
    fireEvent.click(hoffButton);
    await waitFor(() => assert.ok(hoffCalls.some(c => c.method === 'cancelHandoffDraft')));
    await waitFor(() => assert.equal(hoffButton.getAttribute('data-mode'), 'off'));
    assert.match(hoffButton.title, /Режим выключен/);
    assert.ok(hoffButton.innerHTML.includes('M3 21V11'), 'returning to off restores the neutral FactoryIcon');
  } finally { hoffSlot.lifecycle.unmount(); }
});

test('active or grilling Handoff still asks for confirmation when switching the composer mode off', async () => {
  for (const mode of ['active', 'grilling'] as const) {
    const calls: Array<{ method: string; input: any }> = [];
    const slot = renderSlot(modeAction, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope(`thr_confirm_${mode}`), selection: priorHandoffSelection },
      rpc: {
        aifMode: () => modeView(true),
        handoffMode: () => handoffModeView(mode),
        handoffStatus: () => null,
        workflowMode: () => workflowView('off'),
        stopHandoff: (input: any) => { calls.push({ method: 'stopHandoff', input }); return handoffModeView('off'); },
      },
    });
    try {
      const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
      await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
      fireEvent.click(button);
      const dialogTitle = await slot.findByText('Остановить активный Handoff?');
      assert.ok(dialogTitle);
      assert.equal(calls.length, 0, 'no RPC before the user confirms');
      fireEvent.click(await slot.findByRole('button', { name: 'Остановить Handoff' }));
      await waitFor(() => assert.equal(calls.length, 1));
      assert.equal(calls[0].input.toAif, false);
    } finally { slot.lifecycle.unmount(); }
  }
});

test('right-click on the composer mode button suppresses the native context menu', async () => {
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_ctx'), selection: priorHandoffSelection },
    rpc: { aifMode: () => modeView(false), handoffMode: () => handoffModeView('off'), workflowMode: () => workflowView('off') },
  });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.disabled, false));
    assert.equal(fireEvent.contextMenu(button), false, 'contextmenu default must be prevented (no native Select All)');
  } finally { slot.lifecycle.unmount(); }
});

test('new-thread Handoff auto-arms only with a concrete environment and a configured AI Factory', async () => {
  const mkDraft = (projectId: string) => ({
    id: '22222222-2222-4222-8222-222222222222', projectId,
    research: { explore: true, grilling: true, exploreModel: null }, offered: false, previous: null,
    selected: { providerId: 'codex', model: 'm', reasoningLevel: 'high', serviceTier: null },
  });
  const concreteSelection = { providerId: 'codex', model: 'm', reasoningLevel: 'high', environment: { type: 'reuse' as const, environmentId: 'env_auto' } };
  const bareSelection = { providerId: 'codex', model: 'm', reasoningLevel: 'high' };
  const renderAuto = (projectId: string, selection: any, configured: boolean, aifOn = false) => {
    let draft: any = null;
    const prepares: unknown[] = [];
    const slot = renderSlot(modeAction, {}, {
      pluginId: 'aif-chat',
      composer: { scope: { kind: 'new-thread', projectId }, selection },
      rpc: {
        aifMode: () => ({ projectId, on: aifOn, configured }),
        workflowMode: () => workflowView('handoff', projectId),
        handoffDraft: () => draft,
        prepareHandoffDraft: () => { prepares.push(1); draft = mkDraft(projectId); return draft; },
        cancelHandoffDraft: () => { draft = null; return { ok: true }; },
        setAifMode: (input: any) => ({ projectId, on: input.on, configured }),
        setWorkflowMode: () => workflowView('handoff', projectId),
      },
    });
    return { slot, prepares };
  };

  // 1) No concrete environmentId/folderId/path: must NOT auto-arm even when workflowMode says handoff.
  {
    const { slot, prepares } = renderAuto('proj_auto_bare', bareSelection, true, true);
    try {
      const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
      await waitFor(() => assert.equal(button.disabled, false));
      await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
      assert.equal(prepares.length, 0, 'no draft preparation without a concrete environment');
      assert.equal(button.getAttribute('data-mode'), 'aif');
    } finally { slot.lifecycle.unmount(); }
  }

  // 2) Unconfigured AI Factory: must NOT auto-arm even with a concrete environment.
  {
    const { slot, prepares } = renderAuto('proj_auto_unconf', concreteSelection, false, false);
    try {
      const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
      await waitFor(() => assert.equal(button.disabled, false));
      await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'off'));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
      assert.equal(prepares.length, 0, 'no draft preparation while AI Factory is not configured');
      assert.equal(button.getAttribute('data-mode'), 'off');
    } finally { slot.lifecycle.unmount(); }
  }

  // 3) Concrete environment + configured AI Factory: DOES auto-arm Handoff.
  {
    const { slot, prepares } = renderAuto('proj_auto_ok', concreteSelection, true, false);
    try {
      const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
      await waitFor(() => assert.equal(button.disabled, false));
      await waitFor(() => assert.equal(prepares.length, 1, 'auto-arm prepares exactly one Handoff draft'));
      await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
      assert.match(button.title, /Handoff включ/);
    } finally { slot.lifecycle.unmount(); }
  }
});

test('NewThreadSetupCard stays hidden when workflowMode handoff is not armed', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const projectId = 'proj_setup_quiet';
  const slot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: { kind: 'new-thread', projectId },
      selection: { providerId: 'codex', model: 'm', reasoningLevel: 'high', environment: { type: 'reuse', environmentId: 'env_quiet' } },
    },
    rpc: {
      aifMode: () => ({
        projectId, on: false, configured: true,
        workspace: { exists: true, configured: true, isEmpty: false, hasGit: true, hasGitHead: true },
      }),
      workflowMode: () => workflowView('handoff', projectId),
      handoffDraft: () => null,
      cancelHandoffDraft: () => ({ ok: true }),
    },
  });
  try {
    await act(async () => {});
    assert.equal(slot.queryByRole('region', { name: 'Установка AI Factory' }), null);
    assert.equal(slot.queryByRole('button', { name: 'Установить AI Factory' }), null);
    assert.equal(slot.queryByRole('button', { name: 'Инициализировать и спланировать' }), null);
  } finally { slot.lifecycle.unmount(); }
});

test('NewAifStarterCard renders only in manual new-thread AIF mode and excludes thread, Off, Handoff draft, and NewThreadSetupCard', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const mkRpc = (on: boolean, configured: boolean | null) => ({
    aifMode: () => ({ projectId: 'proj_starter_vis', on, configured }),
    workflowMode: () => workflowView(on ? 'aif' : 'off', 'proj_starter_vis'),
    handoffDraft: () => null,
    cancelHandoffDraft: () => ({ ok: true }),
  });

  // 1) Visible on new-thread with configured: true and configured: null
  for (const configured of [true, null] as const) {
    const slot = renderSlot(banner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: { kind: 'new-thread', projectId: 'proj_starter_vis' } },
      rpc: mkRpc(true, configured),
    });
    try {
      const region = await slot.findByRole('region', { name: 'Старт AI Factory' });
      within(region).getByText('AI Factory · Старт');
      within(region).getByRole('button', { name: 'Обычный чат' });
      within(region).getByRole('button', { name: 'Explore' });
      within(region).getByRole('button', { name: 'План' });
      assert.equal(within(region).queryByLabelText('Прожарка (Grilling)'), null);
    } finally {
      slot.lifecycle.unmount();
    }
  }

  // 2) Hidden on existing thread scope
  const threadSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_existing') },
    rpc: { ...mkRpc(true, true), handoffMode: () => handoffModeView('off'), handoffStatus: () => null },
  });
  try {
    await act(async () => {});
    assert.equal(threadSlot.queryByRole('region', { name: 'Старт AI Factory' }), null);
  } finally {
    threadSlot.lifecycle.unmount();
  }

  // 3) Hidden when mode is Off
  const offSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_starter_vis' } },
    rpc: mkRpc(false, true),
  });
  try {
    await act(async () => {});
    assert.equal(offSlot.queryByRole('region', { name: 'Старт AI Factory' }), null);
  } finally {
    offSlot.lifecycle.unmount();
  }

  // 4) Hidden when configured === false (NewThreadSetupCard takes precedence)
  const setupSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_starter_vis' } },
    rpc: mkRpc(true, false),
  });
  try {
    await setupSlot.findByRole('region', { name: 'Установка AI Factory' });
    assert.equal(setupSlot.queryByRole('region', { name: 'Старт AI Factory' }), null);
  } finally {
    setupSlot.lifecycle.unmount();
  }

  // 5) Hidden when Handoff draft is active (NewHandoffCard takes precedence)
  const draftId = '33333333-3333-4333-8333-333333333333';
  const handoffSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: { kind: 'new-thread', projectId: 'proj_starter_vis' },
      text: '@Handoff задача',
      mentions: [{ from: 0, to: 8, kind: 'plugin', pluginId: 'aif-chat', provider: 'handoff', id: `draft/${draftId}`, label: 'Handoff' }],
    },
    rpc: {
      ...mkRpc(true, true),
      handoffDraft: () => ({
        id: draftId,
        projectId: 'proj_starter_vis',
        research: { explore: true, grilling: false, exploreModel: null },
        offered: true,
        previous: null,
        selected: { providerId: 'codex', model: 'm', reasoningLevel: 'high', serviceTier: null },
      }),
      handoffSettings: () => handoffSettingsView(),
    },
  });
  try {
    await handoffSlot.findByRole('region', { name: 'Run Handoff' });
    assert.equal(handoffSlot.queryByRole('region', { name: 'Старт AI Factory' }), null);
  } finally {
    handoffSlot.lifecycle.unmount();
  }
});

test('NewAifStarterCard arms starter mode via setAifStarter RPC while keeping composer draft 100% pill-free, cleans legacy starter pills, yields to explicit commands, resets on submit, and disarms on scope/mode/unmount transitions', async () => {
  const { createElement } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const pillStripper = app.composerCustomizations.find(c => c.id === 'aif-mode-pill')!.banners![0];

  let liveComposer!: ReturnType<typeof useComposer>;
  function CombinedHarness() {
    liveComposer = useComposer();
    return createElement(
      'div',
      null,
      createElement(modeAction.component, {}),
      createElement(banner.component, {}),
      createElement(pillStripper.component, {}),
    );
  }

  let aifOn = true;
  let wfMode: 'off' | 'aif' | 'handoff' = 'aif';
  let currentDraft: any = null;
  const starterCalls: Array<{ projectId?: string; mode: string; grilling: boolean }> = [];
  const starterMentions = (draft: { mentions: readonly any[] }) =>
    draft.mentions.filter(m => m.kind === 'plugin' && m.provider === 'aif-mode' && String(m.id).startsWith('start/'));

  // 1) Draft stays completely free of @Explore / @План pills across Explore -> Grilling -> Plan -> Chat; foreign mentions never shift; explicit command shows override hint; successful submit resets to Chat; legacy starter pills get stripped cleanly.
  const foreignThread = { kind: 'thread' as const, threadId: 'thr_prev', label: 'prev', from: 9, to: 14 };
  const slot = renderSlot({ component: CombinedHarness }, {}, {
    pluginId: 'aif-chat',
    experimental_rpcContract: rpcContract,
    composer: {
      scope: { kind: 'new-thread', projectId: 'proj_starter_1' },
      selection: { providerId: 'claude-code', model: 'claude-opus-5-5' },
      text: '@Explore в',
      mentions: [{ kind: 'plugin', pluginId: 'aif-chat', provider: 'aif-mode', id: 'start/explore:slash', label: 'Explore', from: 0, to: 8 }],
    },
    rpc: {
      aifMode: ({ projectId }: any) => ({ projectId: projectId ?? 'proj_starter_1', on: aifOn, configured: true }),
      setAifMode: ({ projectId, on }: any) => {
        aifOn = Boolean(on);
        wfMode = aifOn ? 'aif' : 'off';
        return { projectId: projectId ?? 'proj_starter_1', on: aifOn, configured: true };
      },
      setAifStarter: (input: any) => {
        starterCalls.push({ projectId: input.projectId, mode: input.mode, grilling: Boolean(input.grilling) });
        return { mode: input.mode, grilling: input.mode === 'explore' ? Boolean(input.grilling) : false };
      },
      workflowMode: ({ projectId }: any) => workflowView(wfMode, projectId ?? 'proj_starter_1'),
      setWorkflowMode: ({ projectId, mode }: any) => {
        wfMode = mode ?? 'off';
        aifOn = wfMode === 'aif';
        return workflowView(wfMode, projectId ?? 'proj_starter_1');
      },
      handoffDraft: () => currentDraft,
      prepareHandoffDraft: ({ projectId }: any) => {
        currentDraft = {
          id: '44444444-4444-4444-8444-444444444444',
          projectId: projectId ?? 'proj_starter_1',
          research: { explore: true, grilling: false, exploreModel: null },
          offered: true,
          previous: null,
          selected: { providerId: 'claude-code', model: 'claude-opus-5-5', reasoningLevel: null, serviceTier: null },
        };
        return currentDraft;
      },
      cancelHandoffDraft: () => {
        currentDraft = null;
        return { ok: true };
      },
      handoffSettings: () => handoffSettingsView(),
    },
  });
  try {
    const region = await slot.findByRole('region', { name: 'Старт AI Factory' });
    // Leftover legacy @Explore pill from a persisted draft is automatically cleaned up on mount!
    await waitFor(() => assert.equal(slot.inspection.composer.draft.text, 'в'));
    assert.equal(starterMentions(slot.inspection.composer.draft).length, 0);

    fireEvent.click(within(region).getByRole('button', { name: 'Explore' }));
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'explore', grilling: false }),
    );
    assert.equal(slot.inspection.composer.draft.text, 'в', 'draft text stays 100% pill-free when Explore is selected');
    assert.equal(starterMentions(slot.inspection.composer.draft).length, 0);

    // Grilling checkbox & info toggle appear only in Explore
    const grillingCheckbox = within(region).getByLabelText('Прожарка (Grilling)') as HTMLInputElement;
    assert.equal(grillingCheckbox.checked, false);
    const helpBtn = within(region).getByRole('button', { name: 'Что такое Grilling?' });
    fireEvent.click(helpBtn);
    within(region).getByText(/короткое интервью по спорным решениям/);

    // Seed text + foreign mention -> NO @Explore pill inserted; foreign mention stays untouched at 9..14
    await act(async () => {
      liveComposer.replace({ text: 'ускорить @prev', mentions: [foreignThread] });
    });
    assert.equal(slot.inspection.composer.draft.text, 'ускорить @prev');
    assert.equal(starterMentions(slot.inspection.composer.draft).length, 0);
    const untouchedForeign = slot.inspection.composer.draft.mentions.find((m: any) => m.kind === 'thread')!;
    assert.equal(untouchedForeign.from, 9);
    assert.equal(untouchedForeign.to, 14);

    // Enable Grilling -> sends setAifStarter(explore, grilling: true) without touching draft
    fireEvent.click(grillingCheckbox);
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'explore', grilling: true }),
    );
    assert.equal(slot.inspection.composer.draft.text, 'ускорить @prev');
    assert.equal(starterMentions(slot.inspection.composer.draft).length, 0);

    // Switch to Plan -> Grilling checkbox hides and setAifStarter(plan, grilling: false) is sent without touching draft
    fireEvent.click(within(region).getByRole('button', { name: 'План' }));
    assert.equal(within(region).queryByLabelText('Прожарка (Grilling)'), null);
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'plan', grilling: false }),
    );
    assert.equal(slot.inspection.composer.draft.text, 'ускорить @prev');

    // Switch back to Chat -> disarms starter via setAifStarter(chat, grilling: false)
    fireEvent.click(within(region).getByRole('button', { name: 'Обычный чат' }));
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'chat', grilling: false }),
    );
    assert.equal(slot.inspection.composer.draft.text, 'ускорить @prev');

    // Explicit typed /aif-explore shows priority hint while Plan is armed
    fireEvent.click(within(region).getByRole('button', { name: 'План' }));
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'plan', grilling: false }),
    );
    await slot.behavior.setComposerText('/aif-explore проверить логи');
    assert.equal(starterMentions(slot.inspection.composer.draft).length, 0);
    within(region).getByText(/Явная команда в поле ввода имеет приоритет/);

    // Plain text again -> successful submit resets card to Обычный чат without racing a redundant disarm call
    await slot.behavior.setComposerText('собрать план кэширования');
    const callsBeforeSubmit = starterCalls.length;
    await act(async () => {
      await liveComposer.submit();
    });
    await waitFor(() =>
      assert.equal(within(region).getByRole('button', { name: 'Обычный чат' }).getAttribute('aria-pressed'), 'true'),
    );
    assert.equal(starterCalls.length, callsBeforeSubmit, 'server message.dispatch consumes armed starter without client disarm race');

    // Switching mode aif -> handoff -> off -> aif hides starter card, disarms server starter, and resets state to Обычный чат
    await slot.behavior.setComposerText('новая задача');
    fireEvent.click(within(region).getByRole('button', { name: 'Explore' }));
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'explore', grilling: false }),
    );
    assert.equal(slot.inspection.composer.draft.text, 'новая задача');
    const modeBtn = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    fireEvent.click(modeBtn); // aif -> handoff
    await slot.findByRole('region', { name: 'Run Handoff' });
    assert.equal(slot.queryByRole('region', { name: 'Старт AI Factory' }), null);
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'chat', grilling: false }),
    );

    fireEvent.click(modeBtn); // handoff -> off
    await waitFor(() => assert.equal(modeBtn.getAttribute('data-mode'), 'off'));
    assert.equal(slot.queryByRole('region', { name: 'Старт AI Factory' }), null);

    fireEvent.click(modeBtn); // off -> aif
    const reopened = await slot.findByRole('region', { name: 'Старт AI Factory' });
    assert.equal(within(reopened).getByRole('button', { name: 'Обычный чат' }).getAttribute('aria-pressed'), 'true');

    // Switching project scope disarms previous project and resets starter state to Обычный чат
    fireEvent.click(within(reopened).getByRole('button', { name: 'Explore' }));
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'explore', grilling: false }),
    );
    await slot.behavior.setComposerScope({ kind: 'new-thread', projectId: 'proj_starter_2' });
    const nextProjRegion = await slot.findByRole('region', { name: 'Старт AI Factory' });
    await waitFor(() =>
      assert.equal(within(nextProjRegion).getByRole('button', { name: 'Обычный чат' }).getAttribute('aria-pressed'), 'true'),
    );
    await waitFor(() =>
      assert.deepEqual(starterCalls[starterCalls.length - 1], { projectId: 'proj_starter_1', mode: 'chat', grilling: false }),
    );
  } finally {
    slot.lifecycle.unmount();
  }

  // 2) Codex provider ($ prefix in hint), failed send preserving selection, and unmount without submit disarming cleanly
  const codexCalls: Array<{ projectId?: string; mode: string; grilling: boolean }> = [];
  const codexSlot = renderSlot({ component: CombinedHarness }, {}, {
    pluginId: 'aif-chat',
    experimental_rpcContract: rpcContract,
    composer: {
      scope: { kind: 'new-thread', projectId: 'proj_codex_att' },
      attachmentCount: 1,
      selection: { providerId: 'codex', model: 'gpt-6.3-astra' },
      submittingBlockedReason: 'Network offline',
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_codex_att', on: true, configured: true }),
      setAifStarter: (input: any) => {
        codexCalls.push({ projectId: input.projectId, mode: input.mode, grilling: Boolean(input.grilling) });
        return { mode: input.mode, grilling: input.mode === 'explore' ? Boolean(input.grilling) : false };
      },
      workflowMode: () => workflowView('aif', 'proj_codex_att'),
      handoffDraft: () => null,
      cancelHandoffDraft: () => ({ ok: true }),
    },
  });
  try {
    const region = await codexSlot.findByRole('region', { name: 'Старт AI Factory' });
    fireEvent.click(within(region).getByRole('button', { name: 'Explore' }));
    await waitFor(() =>
      assert.deepEqual(codexCalls[codexCalls.length - 1], { projectId: 'proj_codex_att', mode: 'explore', grilling: false }),
    );
    assert.equal(codexSlot.inspection.composer.draft.text, '');
    within(region).getByText(/\$aif-explore с разведчиками/);

    fireEvent.click(within(region).getByLabelText('Прожарка (Grilling)'));
    await waitFor(() =>
      assert.deepEqual(codexCalls[codexCalls.length - 1], { projectId: 'proj_codex_att', mode: 'explore', grilling: true }),
    );

    // Failed submit must preserve Explore + Grilling selection without disarming
    await assert.rejects(async () => {
      await act(async () => {
        await liveComposer.submit();
      });
    }, /Network offline/);
    assert.equal(within(region).getByRole('button', { name: 'Explore' }).getAttribute('aria-pressed'), 'true');
    assert.equal((within(region).getByLabelText('Прожарка (Grilling)') as HTMLInputElement).checked, true);
  } finally {
    codexSlot.lifecycle.unmount();
  }
  await waitFor(() =>
    assert.deepEqual(codexCalls[codexCalls.length - 1], { projectId: 'proj_codex_att', mode: 'chat', grilling: false }),
  );
});

test('new-thread Handoff toggle survives composer re-renders while prepareHandoffDraft is in flight', async () => {
  const draftId = '22222222-2222-4222-8222-222222222222';
  const projectId = 'proj_rerender_inflight';
  const selection = { providerId: 'acp-antigravity', model: 'gemini-4-neon', reasoningLevel: 'high', environment: { type: 'reuse' as const, environmentId: 'env_rerender' } };
  const selected = { providerId: 'acp-antigravity', model: 'gemini-4-neon', reasoningLevel: 'high', serviceTier: null };
  let wfMode: 'off' | 'aif' | 'handoff' = 'aif';
  let resolveDraft!: (v: unknown) => void;
  let draftInFlight = false;

  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId }, selection },
    rpc: {
      aifMode: () => modeView(wfMode === 'aif'),
      workflowMode: () => workflowView(wfMode, projectId),
      handoffDraft: () => null,
      prepareHandoffDraft: () => {
        draftInFlight = true;
        return new Promise(resolve => { resolveDraft = resolve; });
      },
      setWorkflowMode: (input: any) => { wfMode = input.mode ?? 'off'; return workflowView(wfMode, projectId); },
    },
  });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    fireEvent.click(button);
    await waitFor(() => assert.equal(draftInFlight, true));

    // Simulate BB returning a fresh composer object while prepareHandoffDraft is still in flight
    // (e.g. from setInputLock(true) or draft/selection state update).
    await slot.behavior.setComposerText('draft');

    await act(async () => {
      resolveDraft({
        id: draftId,
        projectId,
        research: { explore: true, grilling: true, exploreModel: null },
        offered: false,
        previous: selected,
        selected,
      });
    });

    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'handoff'));
  } finally { slot.lifecycle.unmount(); }
});
