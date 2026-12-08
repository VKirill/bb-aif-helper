import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { snapshot } from './fixtures.ts';
import { workflowActions } from '../workflow.ts';
import { rpcContract } from '../contract.ts';
import type { PluginComposerApi } from '@get-bb/plugin-sdk/app';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'CustomEvent', 'Event', 'NodeFilter', 'HTMLInputElement']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
const { loadPluginApp, renderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const { act, fireEvent, waitFor, within } = await import('@testing-library/react');
const app = await loadPluginApp(() => import('../app.tsx'));

const modeAction = app.composerCustomizations.find(c => c.id === 'aif-mode')!.actions![0];
const modeView = (on: boolean, configured: boolean | null = true, needsActivation?: boolean) =>
  ({ projectId: 'proj_test', on, configured, ...(needsActivation ? { needsActivation: true } : {}) });
const pillMentions = (draft: { mentions: readonly any[] }) =>
  draft.mentions.filter(m => m.kind === 'plugin' && m.provider === 'aif-mode' && m.id === 'aif-mode');

const workflowView = (mode: 'off' | 'aif' | 'handoff', projectId = 'proj_test') => ({
  projectId, mode, scopeKey: `project:${projectId}`, scopeLevel: 'project' as const, scopeLabel: projectId, inherited: false, projectMode: mode,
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
    composer: { scope: { kind: 'thread', threadId: 'thr_test' } },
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
    composer: { scope: { kind: 'thread', threadId: 'thr_test' } },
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
  const slot = renderSlot(pillBanner, {}, { composer: { scope: { kind: 'thread', threadId: 'thr_test' } } });
  try {
    await act(async () => {});
    assert.equal(slot.inspection.composer.draft.text, '');
    assert.equal(slot.inspection.rpcCalls.length, 0, 'the banner reads nothing from the server');
    await slot.behavior.setComposerText('fix @AI Factory');
    assert.equal(slot.inspection.composer.draft.text, 'fix @AI Factory');
  } finally { slot.lifecycle.unmount(); }
  const typed = renderSlot(pillBanner, {}, { composer: { scope: { kind: 'thread', threadId: 'thr_test' }, text: '@AI Factory', mentions: [pillMention] } });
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
    for (const [pref, method] of [['off', 'setAifMode'], ['handoff', 'enableHandoff']] as const) {
      const slot = renderSlot(modeAction, {}, {
        composer: { scope: { kind: 'thread', threadId: 'owner' }, isRunning: true, selection: prior },
        rpc: {
          aifMode: () => modeView(false),
          workflowMode: () => workflowView(pref),
          setAifMode: () => modeView(true),
          handoffMode: () => ({ mode: 'off' }),
          enableHandoff: () => ({ mode: 'armed' }),
        },
      });
      try {
        editor.focus();
        const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
        await waitFor(() => assert.equal(button.disabled, false));
        if (pref === 'handoff') await waitFor(() => assert.match(button.title, /Handoff/));
        const down = new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true });
        Object.defineProperty(down, 'pointerType', { value: 'touch' });
        assert.equal(fireEvent(button, down), false, 'keep focus on the editor during touch');
        assert.equal(slot.inspection.rpcCalls.filter(call => call.method === method).length, 0);
        fireEvent.click(button);
        await waitFor(() => assert.equal(slot.inspection.rpcCalls.filter(call => call.method === method).length, 1));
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
      const options = { composer: { layout, scope: { kind: 'thread' as const, threadId: 'owner' } },
        rpc: { aifMode: () => modeView(false), handoffMode: () => ({ mode: 'off' }) } };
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
    composer: { scope: { kind: 'thread', threadId: 'thr_test' }, text: '@AI Factory', mentions: [pillMention] },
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
  const slot = renderSlot(modeAction, {}, { composer: { scope: { kind: 'thread', threadId: 'thr_test' } }, rpc: { aifMode: () => modeView(true, true) } });
  try {
    const button = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(button.getAttribute('data-mode'), 'aif'));
    assert.equal(button.style.color, 'rgb(255, 255, 255)');
    assert.equal(button.style.background.includes('rgb(234, 88, 12)'), true);
    assert.ok(button.querySelector('svg path'), 'factory icon is drawn inline');
  } finally { slot.lifecycle.unmount(); }
});

test('opening an active background Run leaves the composer selection and Run alone', async () => {
  const stops: unknown[] = [];
  const selected = { providerId: 'codex', model: 'current', reasoningLevel: 'high' };
  const slot = renderSlot(modeAction, {}, {
    composer: { scope: { kind: 'thread', threadId: 'owner' }, selection: selected },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({ mode: 'active', activation: 'existing', planner: { ...selected, model: 'other' }, previous: selected, reason: null, localAif: null }),
      stopHandoff: input => { stops.push(input); },
    },
  });
  try {
    await waitFor(() => assert.equal(slot.getByRole('button', { name: 'Режим работы AI Factory' }).getAttribute('data-mode'), 'handoff'));
    assert.equal(slot.inspection.composer.selection?.model, 'current');
    assert.deepEqual(stops, []);
  } finally { slot.unmount(); }
});

test('Handoff activation preserves other mentions and attachments; stopping an active run asks confirmation', async () => {
  const prior = { providerId: 'codex' as const, model: 'prior', reasoningLevel: 'high' };
  const planner = { ...prior, model: 'planner' };
  let mode: 'off' | 'armed' | 'active' = 'off';
  const stops: unknown[] = [];
  const read = () => ({ mode, activation: mode === 'off' ? null : 'activation', planner, previous: prior, localAif: null, reason: null });
  const attachment = { type: 'localFile' as const, path: 'input.txt', name: 'input.txt' };
  const pill = { from: 0, to: 11, label:'AI Factory',kind:'plugin' as const,pluginId:'test-plugin',provider:'aif-mode',id:'aif-mode',icon:null };
  const other = { ...pill, from:12,to:17,id:'data',provider:'another',label:'data' };
  const slot = renderSlot(modeAction, {}, {
    composer: { scope: { kind:'thread',threadId:'owner' }, text:'@AI Factory @data', mentions:[pill,other], attachments:[attachment], selection:prior },
    rpc: {
      aifMode: () => modeView(false),
      workflowMode: () => workflowView('handoff'),
      handoffMode: read,
      enableHandoff: () => { mode = 'armed'; return read(); },
      stopHandoff: input => { stops.push(input); mode = 'off'; return read(); },
    },
  });
  const body = within(dom.window.document.body);
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.match(trigger.title, /Handoff/));
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(slot.inspection.composer.draft.text,' @data'));
    assert.equal(slot.inspection.composer.draft.mentions[0].from,1);
    assert.deepEqual(slot.inspection.composer.draft.attachments,[attachment]);
    assert.equal(trigger.getAttribute('data-mode'), 'handoff');
    // Armed (not yet started) stops in one click without dialog.
    fireEvent.click(trigger);
    await waitFor(() => assert.deepEqual(stops, [{ threadId: 'owner', toAif: false, remember: true }]));
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    assert.equal(body.queryByRole('dialog'), null);

    // Active running Handoff asks confirmation before stopping.
    mode = 'active';
    fireEvent.click(trigger); // re-arm/refetch won't be called if we mount active directly:
  } finally { slot.lifecycle.unmount(); }

  mode = 'active';
  const activeStops: unknown[] = [];
  const activeSlot = renderSlot(modeAction, {}, {
    composer: { scope: { kind: 'thread', threadId: 'owner' }, selection: prior },
    rpc: {
      aifMode: () => modeView(false),
      workflowMode: () => workflowView('handoff'),
      handoffMode: read,
      stopHandoff: input => { activeStops.push(input); mode = 'off'; return read(); },
    },
  });
  try {
    const trigger = await activeSlot.findByRole('button', { name: 'Режим работы AI Factory' }) as HTMLButtonElement;
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    fireEvent.click(trigger);
    fireEvent.click(await body.findByRole('button', { name: 'Продолжить Handoff' }));
    assert.deepEqual(activeStops, []);
    fireEvent.click(trigger);
    await body.findByRole('dialog');
    fireEvent.keyDown(dom.window.document, { key: 'Escape' });
    await waitFor(() => assert.equal(body.queryByRole('dialog'), null));
    assert.deepEqual(activeStops, []);
    fireEvent.click(trigger);
    fireEvent.click(await body.findByRole('button', { name: 'Остановить Handoff' }));
    await waitFor(() => assert.deepEqual(activeStops, [{ threadId: 'owner', toAif: false, remember: true }]));
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
  } finally { activeSlot.lifecycle.unmount(); }
});

test('mid-thread AI Factory activation card submits plan with @AI Factory or attaches mention for text', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const slot1 = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_mid' } },
    rpc: { aifMode: () => modeView(true, true, true), handoffMode: () => ({ mode: 'off', activation: null, planner: null, previous: null, reason: null, localAif: null }) },
  });
  try {
    await slot1.findByText('AI Factory подключён к треду');
    fireEvent.click(slot1.getByRole('button', { name: 'Сделать план (/aif-plan)' }));
    await waitFor(() => assert.equal(slot1.inspection.composer.submits.length, 1));
  } finally { slot1.lifecycle.unmount(); }

  const slot2 = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_mid2' }, text: 'почини кэш' },
    rpc: { aifMode: () => modeView(true, true, true), handoffMode: () => ({ mode: 'off', activation: null, planner: null, previous: null, reason: null, localAif: null }) },
  });
  try {
    await slot2.findByText('AI Factory подключён к треду');
    fireEvent.click(slot2.getByRole('button', { name: 'С текстом' }));
    await waitFor(() => assert.equal(slot2.inspection.composer.draft.text, '@AI Factory почини кэш'));
    assert.equal(pillMentions(slot2.inspection.composer.draft).length, 1);
  } finally { slot2.lifecycle.unmount(); }
});
test('a restored Handoff banner preserves other mentions and attachments without inserting a @Handoff pill',async()=>{
  const banner=app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  const attachment={type:'localFile' as const,path:'diagram.png',name:'diagram.png'};
  const other={kind:'thread' as const,threadId:'earlier',label:'earlier',from:0,to:8};
  const slot=renderSlot(banner,{}, {composer:{scope:{kind:'thread',threadId:'owner'},text:'@earlier вариант',mentions:[other],attachments:[attachment]},
    rpc:{handoffMode:()=>({mode:'active',activation:'saved'}),handoffStatus:()=>({phase:'grilling'}),handoffAttempts:()=>[],handoffOutcome:()=>null}});
  try{
    await slot.findByRole('region', { name: 'Run Handoff' });
    const snapshot=slot.inspection.composer.draft;
    assert.equal(snapshot.text,'@earlier вариант');
    assert.deepEqual(snapshot.mentions,[other]);
    assert.deepEqual(snapshot.attachments,[attachment]);
  }finally{slot.lifecycle.unmount();}
});
test('an inactive Handoff hides the banner after stopping or approving a run',async()=>{
  const banner=app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  for(const phase of ['stopped','verified']){
    let read=false;
    const slot=renderSlot(banner,{}, {composer:{scope:{kind:'thread',threadId:'owner'}},rpc:{
      handoffMode:()=>({mode:'off',previous:null,activation:null,planner:null,reason:null,localAif:null}),
      handoffStatus:()=>{read=true;return {id:'old',phase,revision:1};},
    }});
    try{
      await waitFor(()=>assert.ok(read));
      assert.equal(slot.queryByRole('region',{name:'Run Handoff'}),null);
    }finally{slot.lifecycle.unmount();}
  }
});
test('completed Handoff card shows local result, sessions and explicit owner actions',async()=>{
  const banner=app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  const calls:unknown[]=[];
  const slot=renderSlot(banner,{}, {composer:{scope:{kind:'thread',threadId:'owner'}},rpc:{
    handoffMode:()=>({mode:'off',previous:null,activation:null,planner:null,reason:null,localAif:null}),
    handoffStatus:()=>({id:'run',phase:'done',revision:42,candidate:'candidate',planVersion:'v',reason:'Review принят'}),
    handoffAttempts:()=>[],handoffOutcome:()=>({manual:false,summary:'Review принят · Коммит not_required',sources:[{role:'review',threadId:'review-2'}]}),
    outcomeAction:input=>{calls.push(input);return {};},
  }});
  try{
    await slot.findByText(/Коммит not_required/);
    assert.equal(slot.queryAllByText(/Review принят/).length, 1);
    const reviewBtn = await slot.findByRole('button', { name: 'Ревью' });
    assert.match(reviewBtn.getAttribute('title') ?? '', /review-2/);
    const metadata=slot.getByText(/ID запуска/).closest('details')!;
    assert.equal(metadata.open,false);
    const changes=await slot.findByRole('button',{name:'Запросить изменения'}) as HTMLButtonElement;
    assert.equal(changes.disabled,true);
    fireEvent.change(await slot.findByRole('textbox',{name:'Описание исправления'}),{target:{value:'Повторить проверку'}});
    fireEvent.click(changes);
    await waitFor(()=>assert.deepEqual(calls,[{threadId:'owner',runId:'run',revision:42,action:'request_changes',comment:'Повторить проверку'}]));
    assert.ok(await slot.findByRole('button',{name:'Подтвердить результат'}));
  }finally{slot.lifecycle.unmount();}
});

test('armed Handoff offers Explore for this thread only when menu research is off',async()=>{
  const banner = app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  const research = {offered:true,environmentId:'env',explore:false,grilling:false,exploreModel:null};
  const mode = () => ({mode:'armed',activation:'token',previous:null,planner:null,reason:null,localAif:null,research});
  const mount = () => renderSlot(banner,{}, {composer:{scope:{kind:'thread',threadId:'owner'}},rpc:{
    handoffMode:mode,handoffStatus:()=>null,setThreadResearch:(input:any)=>{
      assert.equal(input.threadId,'owner'); assert.equal(input.activation,'token');
      Object.assign(research,input.patch); return mode();
    },
  }});
  let slot=mount();
  try {
    assert.ok(await slot.findByText('Отправьте задачу для планирования.'));
    assert.equal(slot.queryByText('Модель исследования'),null);
    fireEvent.click(await slot.findByLabelText('Исследование для этого треда'));
    assert.equal(slot.queryByText('Модель исследования'),null,'composer card uses the bottom composer picker instead of duplicating it');
    assert.ok(await slot.findByLabelText('Прожарка (Grilling)'));
    slot.lifecycle.unmount(); research.offered=false; slot=mount();
    assert.ok(await slot.findByText('Отправьте задачу для исследования.'));
    assert.ok(slot.getByText('Handoff · Explore'));
    slot.lifecycle.unmount(); research.grilling=true; slot=mount();
    assert.ok(await slot.findByText('Handoff · Explore + Grilling'));
    assert.equal(slot.queryByLabelText('Исследование для этого треда'),null);
  } finally { slot.lifecycle.unmount(); }
});

test('new-thread Handoff stays empty when draft has no text, binds per-composer draft mention on text, and cancels cleanly', async () => {
  const previous = {providerId:'codex',model:'old',reasoningLevel:'low'} as const;
  const draft = {id:'12345678-0000-4000-8000-000000000001',projectId:'proj-empty-check',selected:previous,previous,
    offered:false,research:{explore:true,grilling:true,exploreModel:previous}};
  const prepareCalls: unknown[] = [];
  const cancelCalls: unknown[] = [];
  const emptySlot = renderSlot(modeAction,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj-empty-check'},text:'',selection:previous},
    rpc:{aifMode:()=>modeView(false),workflowMode:()=>workflowView('handoff','proj-empty-check'),
      prepareHandoffDraft:(input:any)=>{prepareCalls.push(input); return draft;},
      cancelHandoffDraft:(input:any)=>{cancelCalls.push(input); return {ok:true};},
      handoffDraft:()=>draft}});
  try {
    const trigger = await emptySlot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'handoff'));
    assert.equal(emptySlot.inspection.composer.draft.mentions.length,0,'empty composer must stay clean with 0 pills');
    assert.equal((prepareCalls[0] as {system?:boolean}).system,undefined);
    fireEvent.click(trigger);
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'off'));
  } finally { emptySlot.lifecycle.unmount(); }

  const draftWithText = { ...draft, projectId: 'proj-with-text' };
  const slot = renderSlot(modeAction,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj-with-text'},text:'Моя задача',selection:previous},
    rpc:{aifMode:()=>modeView(false),workflowMode:()=>workflowView('handoff','proj-with-text'),
      prepareHandoffDraft:(input:any)=>{prepareCalls.push(input); return draftWithText;},
      cancelHandoffDraft:(input:any)=>{cancelCalls.push(input); return {ok:true};},
      handoffDraft:()=>draftWithText}});
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'handoff',slot.container.textContent+' '+JSON.stringify(slot.inspection.composer.draft)));
    await waitFor(()=>assert.deepEqual(
      slot.inspection.composer.draft.mentions.map(m => m.kind === 'plugin' ? m.id : ''),
      ['draft/' + draftWithText.id],
    ));
    fireEvent.click(trigger);
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'off'));
    assert.equal(slot.inspection.composer.draft.text.trim(),'Моя задача');
    assert.equal(slot.inspection.composer.draft.mentions.length,0);
    assert.deepEqual(cancelCalls.at(-1),{projectId:'proj-with-text',id:draftWithText.id});
  } finally { slot.lifecycle.unmount(); }
});

test('an active direct-planning Run uses its Russian stage label', async () => {
  const banner = app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  const slot = renderSlot(banner,{}, {composer:{scope:{kind:'thread',threadId:'owner'}},rpc:{
    handoffMode:()=>({mode:'active',activation:'token',previous:null,planner:null,reason:null,localAif:null,
      research:{offered:true,environmentId:'env',explore:false,grilling:false,exploreModel:null}}),
    handoffStatus:()=>({id:'run',phase:'planning',revision:1}),handoffAttempts:()=>[],handoffOutcome:()=>null,
  }});
  try { assert.ok(await slot.findByText('Handoff · Планирование')); }
  finally { slot.lifecycle.unmount(); }
});


const priorHandoffSelection = {providerId:'codex',model:'old',reasoningLevel:'low'} as const;
const initialHandoffDraft = {id:'12345678-0000-4000-8000-000000000001',projectId:'proj',previous:priorHandoffSelection,
  selected:{...priorHandoffSelection,model:'plan'},offered:true,research:{explore:false,grilling:false,exploreModel:null}};

test('cancelled Handoff ignores a late research update from the other composer slot', async () => {
  const {createElement,Fragment} = await import('react');
  const banner = app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  const pair = {component:()=>createElement(Fragment,null,createElement(modeAction.component,{}),createElement(banner.component,{}))};
  let release!: () => void;
  const delayed = new Promise<void>(resolve=>{release = resolve;});
  const draftForCancel = { ...initialHandoffDraft, projectId: 'proj-cancel' };
  const slot = renderSlot(pair,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj-cancel'},text:'task',selection:priorHandoffSelection},rpc:{
    aifMode:()=>modeView(false),workflowMode:()=>workflowView('handoff','proj-cancel'),handoffDraft:()=>draftForCancel,prepareHandoffDraft:async ({research}:any)=>{
      if (!research) return draftForCancel;
      await delayed;
      return {...draftForCancel,id:'12345678-0000-4000-8000-000000000002',selected:{...priorHandoffSelection,model:'explore'}};
    },
  }});
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'handoff'));
    fireEvent.click(await slot.findByLabelText('Исследование для этого треда'));
    await waitFor(()=>assert.equal(slot.inspection.rpcCalls.filter(call=>call.method==='prepareHandoffDraft').length,2));
    fireEvent.click(trigger);
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'off'));
    await act(async()=>release());
    assert.equal(trigger.getAttribute('data-mode'),'off');
    assert.equal(slot.inspection.composer.draft.text.trim(),'task');
    assert.equal(slot.inspection.composer.selection?.model,'old');
  } finally { slot.lifecycle.unmount(); }
});

test('quick Handoff cancellation turns off immediately and preserves the user composer model', async () => {
  let release!: () => void;
  const delayed = new Promise<void>(resolve=>{release = resolve;});
  const draftForQuick = { ...initialHandoffDraft, projectId: 'proj-quick' };
  const slot = renderSlot(modeAction,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj-quick'},text:'task',selection:priorHandoffSelection},rpc:{
    aifMode:()=>modeView(false),workflowMode:()=>workflowView('handoff','proj-quick'),prepareHandoffDraft:()=>draftForQuick,handoffDraft:async ()=>{
      await delayed;
      return draftForQuick;
    },
  }});
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'handoff'));
    assert.equal(slot.inspection.composer.selection?.model,'old');
    fireEvent.click(trigger);
    await waitFor(()=>assert.equal(trigger.getAttribute('data-mode'),'off'));
    assert.equal(slot.inspection.composer.selection?.model,'old');
    assert.equal(slot.inspection.composer.selection?.reasoningLevel,'low');
    await act(async()=>release());
  } finally { slot.lifecycle.unmount(); }
});


test('new Handoff protects its pending route and applies it after BB restores a refused submission', async () => {
  const {createElement,Fragment} = await import('react');
  const {useComposer} = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c=>c.id==='aif-mode')!.banners![0];
  let composer: PluginComposerApi;
  let submitting = false;
  const pair = {component:()=>{
    const handle = useComposer();
    if (composer !== handle) {
      composer = handle;
      Object.defineProperty(composer,'isSubmitting',{configurable:true,get:()=>submitting});
    }
    return createElement(Fragment,null,createElement(modeAction.component,{}),createElement(banner.component,{}));
  }};
  let finishInitial!: () => void;
  let finishResearch!: () => void;
  const initial = new Promise<void>(resolve=>{finishInitial = resolve;});
  const researchUpdate = new Promise<void>(resolve=>{finishResearch = resolve;});
  const draftRefused = { ...initialHandoffDraft, projectId: 'proj-refused' };
  const next = {...draftRefused,id:'12345678-0000-4000-8000-000000000002',
    research:{...draftRefused.research,explore:true},selected:{...priorHandoffSelection,model:'explore'}};
  const slot = renderSlot(pair,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj-refused'},text:'task',selection:priorHandoffSelection},rpc:{
    aifMode:()=>modeView(false),workflowMode:()=>workflowView('handoff','proj-refused'),handoffDraft:({id}:any)=>id===next.id ? next : draftRefused,
    prepareHandoffDraft:async ({research}:any)=>{await (research ? researchUpdate : initial); return research ? next : draftRefused;},
  }});
  const markerIds = () => slot.inspection.composer.draft.mentions.map(m=>m.kind==='plugin' ? m.id : '');
  try {
    await waitFor(()=>assert.equal(slot.inspection.rpcCalls.filter(c=>c.method==='prepareHandoffDraft').length,1));
    await waitFor(()=>assert.ok(markerIds().some(id=>id.startsWith('preparing/'))));
    await act(async()=>finishInitial());
    await waitFor(()=>assert.deepEqual(markerIds(),['draft/'+draftRefused.id]));
    fireEvent.click(await slot.findByLabelText('Исследование для этого треда'));
    await waitFor(()=>assert.equal(slot.inspection.rpcCalls.filter(c=>c.method==='prepareHandoffDraft').length,2));
    await waitFor(()=>assert.ok(markerIds().some(id=>id.startsWith('preparing/'))));
    const original = slot.inspection.composer.draft;
    await act(async()=>{submitting = true; composer.replace({text:'',mentions:[]});});
    await act(async()=>finishResearch());
    assert.equal(slot.queryByText('Handoff · Explore'),null);
    await act(async()=>{submitting = false; composer.replace(original);});
    await slot.findByText('Handoff · Explore');
    assert.equal(slot.inspection.composer.selection?.model,'old');
    await waitFor(()=>assert.deepEqual(markerIds(),['draft/'+next.id]));
    assert.match(slot.inspection.composer.draft.text,/@Handofftask$/);
  } finally { slot.lifecycle.unmount(); }
});

test('a restored draft drops an abandoned Handoff preparation marker', async () => {
  const text = 'task @Подготовка Handoff';
  const pending = {kind:'plugin' as const,pluginId:'aif-chat',provider:'handoff',id:'preparing/previous-tab',
    label:'Подготовка Handoff',from:5,to:text.length};
  const slot = renderSlot(modeAction,{}, {pluginId:'aif-chat',composer:{scope:{kind:'new-thread',projectId:'proj'},
    text,mentions:[pending],selection:priorHandoffSelection},rpc:{aifMode:()=>modeView(false)}});
  try {
    await waitFor(()=>assert.equal(slot.inspection.composer.draft.mentions.length,0));
    assert.equal(slot.inspection.composer.draft.text.trim(),'task');
    assert.equal(slot.inspection.composer.selection?.model,'old');
  } finally { slot.lifecycle.unmount(); }
});

test('new-thread composer auto-arms Handoff from remembered section mode and does not re-arm after manual off', async () => {
  const env = { type: 'provider' as const, environmentProviderId: 'project-checkout', machine: { type: 'existing' as const, hostId: 'h1' }, inputs: { path: '/workspace/clients/ett22.ru' } };
  const sectionSelection = { ...priorHandoffSelection, environment: env };
  const sectionDraft = { ...initialHandoffDraft, projectId: 'proj_clients' };
  const savedModes: unknown[] = [];
  const workflowInputs: unknown[] = [];
  let currentWorkflowMode: 'off' | 'aif' | 'handoff' = 'handoff';
  let lastActiveMode: 'aif' | 'handoff' | undefined = 'handoff';
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'new-thread', projectId: 'proj_clients' }, selection: sectionSelection },
    rpc: {
      aifMode: () => ({ projectId: 'proj_clients', on: false, configured: null }),
      workflowMode: (input: any) => {
        workflowInputs.push(input);
        return { projectId: 'proj_clients', mode: currentWorkflowMode, scopeKey: 'folder:proj_clients:h1:/workspace/clients/ett22.ru',
          scopeLevel: 'section', scopeLabel: 'ett22.ru', inherited: false, projectMode: 'off', ...(lastActiveMode ? { lastActiveMode } : {}) };
      },
      setWorkflowMode: (input: any) => {
        savedModes.push(input);
        currentWorkflowMode = input.mode ?? 'off';
        if (currentWorkflowMode !== 'off') lastActiveMode = currentWorkflowMode;
        return { projectId: 'proj_clients', mode: currentWorkflowMode, scopeKey: 'folder:proj_clients:h1:/workspace/clients/ett22.ru',
          scopeLevel: 'section', scopeLabel: 'ett22.ru', inherited: false, projectMode: 'off', ...(lastActiveMode ? { lastActiveMode } : {}) };
      },
      prepareHandoffDraft: () => sectionDraft,
      handoffDraft: () => sectionDraft,
    },
  });
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    assert.deepEqual(workflowInputs[0], { projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients/ett22.ru' });
    assert.equal(slot.inspection.composer.selection?.model, 'old', 'Handoff must keep the user bottom composer model intact');
    assert.equal(savedModes.length, 0, 'auto-arming must not rewrite remembered mode');

    // Manual click turns Handoff off, syncs Settings mode to 'off', restores prior model, and never re-arms in a loop.
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    await waitFor(() => assert.equal(savedModes.length, 1));
    assert.equal((savedModes[0] as any).mode, 'off');
    assert.equal(slot.inspection.composer.selection?.model, 'old');
    await act(async () => {});
    assert.equal(trigger.getAttribute('data-mode'), 'off');
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'prepareHandoffDraft').length, 1);

    // Clicking the icon again re-arms Handoff immediately because lastActiveMode stayed 'handoff' and syncs Settings back to 'handoff'.
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    await waitFor(() => assert.equal(savedModes.length, 2));
    assert.equal((savedModes[1] as any).mode, 'handoff');
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'prepareHandoffDraft').length, 2);
  } finally { slot.lifecycle.unmount(); }
});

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
      handoffSettings: () => ({
        effective: {
          planMode: 'full', control: 'manual', explore: false, grilling: false, exploreModel: null,
          planner: null, improve: false, improveModel: null, improveLimit: 2, peer: false, peerModel: null,
          coder: null, parallel: 1, verifier: null, reviewer: null, verifyLimit: 2, reviewLimit: 2,
      fixerModel: null, fixerStrongModel: null, fixLimit: 3, fixEscalateAfter: 1,
          strict: false, check: false, checkModel: null, coupling: false, tests: false, testsModel: null,
          security: false, securityModel: null, git: true, baseBranch: 'main', branchPrefix: 'feature/',
          createPlanBranch: false, skipPushPrompt: false,
        },
        offerResearch: false, overrides: {}, inheritedVerify: 'normal',
        inheritedGit: { git: true, baseBranch: 'main', createPlanBranch: false, branchPrefix: 'feature/', skipPushPrompt: false },
        gitInherited: true, issues: [], locked: false, started: false,
      }),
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
    await modeSection.findByText(/Раздел «ett22\.ru» · новые треды стартуют в Handoff/);
    const resetBtn = modeSection.getByRole('button', { name: 'Как в проекте' });
    assert.equal(within(group).queryByRole('button', { name: 'Как в проекте' }), null);
    fireEvent.click(resetBtn);
    await waitFor(() => assert.deepEqual(calls.at(-1), { threadId: 'thr_sec', mode: null }));
    await modeSection.findByText(/Раздел «ett22\.ru» · наследуется от проекта \(Выкл\)/);
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('Settings shows Планировщик and expanded Цикл Handoff when mode is handoff, and collapses both when mode is aif', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const delegation = () => ({ choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
    verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
    configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }], defaults: null, appliedDefaults: null, children: [] });
  const handoffSettings = () => ({
    effective: {
      planMode: 'full', control: 'automatic', explore: false, grilling: false, exploreModel: null,
      planner: { providerId: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'high' },
      improve: false, improveModel: null, improveLimit: 2, peer: false, peerModel: null,
      coder: null, parallel: 1, verifier: null, reviewer: null, verifyLimit: 2, reviewLimit: 2,
      fixerModel: null, fixerStrongModel: null, fixLimit: 3, fixEscalateAfter: 1,
      strict: false, check: false, checkModel: null, coupling: false, tests: false, testsModel: null,
      security: false, securityModel: null, git: true, baseBranch: 'main', branchPrefix: 'feature/',
      createPlanBranch: false, skipPushPrompt: false,
    },
    offerResearch: false, overrides: {}, inheritedVerify: 'normal',
    inheritedGit: { git: true, baseBranch: 'main', createPlanBranch: false, branchPrefix: 'feature/', skipPushPrompt: false },
    gitInherited: true, issues: [], locked: false, started: false,
  });
  let currentMode: 'handoff' | 'aif' = 'handoff';
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const slot = renderSlot(tab as any, { threadId: 'thr_modes', environment: { id: 'env_modes' } }, {
    experimental_rpcContract: rpcContract,
    rpc: {
      status: () => s,
      delegation,
      handoffSettings,
      workflowMode: () => ({
        projectId: 'proj_test', mode: currentMode, scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: currentMode,
      }),
      setWorkflowMode: (input: any) => {
        currentMode = input.mode ?? 'off';
        return {
          projectId: 'proj_test', mode: currentMode, scopeKey: 'project:proj_test',
          scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: currentMode,
        };
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: /Настройки/ }));
    const executors = within(await slot.findByRole('region', { name: 'Исполнители' }));
    await executors.findByRole('button', { name: 'Изменить: Планировщик' });
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    await cycle.findByRole('group', { name: 'Уровень плана' });
    await cycle.findByRole('group', { name: 'Управление' });
    assert.equal(cycle.queryByRole('button', { name: /Параметры цикла/ }), null);
  } finally { slot.lifecycle.unmount(); }
  currentMode = 'aif';
  const aifSlot = renderSlot(tab as any, { threadId: 'thr_modes_aif', environment: { id: 'env_modes_aif' } }, {
    experimental_rpcContract: rpcContract,
    rpc: {
      status: () => s,
      delegation,
      handoffSettings,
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
    const collapseBtn = await cycle.findByRole('button', { name: /Параметры цикла/ });
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(cycle.queryByRole('group', { name: 'Уровень плана' }), null);

    fireEvent.click(collapseBtn);
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
    await cycle.findByRole('group', { name: 'Уровень плана' });
  } finally { aifSlot.lifecycle.unmount(); window.sessionStorage.clear(); }
});

test('single ON/OFF icon turns armed thread Handoff off with remember:true so Settings syncs to off and next click re-arms Handoff', async () => {
  const stopCalls: unknown[] = [];
  const enableCalls: unknown[] = [];
  let wfMode: 'off' | 'handoff' = 'handoff';
  let hMode: { mode: string; activation: string | null; reason: null; planner: null; previous: null; localAif: null } = { mode: 'armed', activation: 'act_1', reason: null, planner: null, previous: null, localAif: null };
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_keep_h' }, selection: priorHandoffSelection },
    rpc: {
      aifMode: () => modeView(false),
      workflowMode: () => ({ ...workflowView(wfMode), lastActiveMode: 'handoff' }),
      handoffMode: () => hMode,
      stopHandoff: (input: any) => {
        stopCalls.push(input);
        wfMode = 'off';
        hMode = { ...hMode, mode: 'off', activation: null };
        return hMode;
      },
      enableHandoff: (input: any) => {
        enableCalls.push(input);
        wfMode = 'handoff';
        hMode = { ...hMode, mode: 'armed', activation: 'act_2' };
        return hMode;
      },
    },
  });
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(stopCalls.length, 1));
    assert.deepEqual(stopCalls[0], { threadId: 'thr_keep_h', toAif: false, remember: true });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    fireEvent.click(trigger);
    await waitFor(() => assert.equal(enableCalls.length, 1));
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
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
      scope: { kind: 'thread', threadId: 'thr_act' },
      text: 'Учти мобильную вёрстку',
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => ({ mode: 'off', activation: null, reason: null, planner: null, previous: null, localAif: null }),
      handoffStatus: () => null,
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
      scope: { kind: 'thread', threadId: 'thr_act_err' },
      submittingBlockedReason: 'Отправка временно заблокирована',
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => ({ mode: 'off', activation: null, reason: null, planner: null, previous: null, localAif: null }),
      handoffStatus: () => null,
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
      handoff: { tools: ['handoff_start'], skills: [], instructions: 'Вызови handoff_start на первом сообщении.', stageNote: 'Инструкция для Handoff.' },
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
    await slot.findByText(/Вызови handoff_start на первом сообщении/);
    assert.ok(slot.getByText('Инструменты: handoff_start'));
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
        return {
          effective: {
            planMode: 'full', control: 'automatic', explore: true, grilling: true, exploreModel: null,
            planner: { providerId: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'high' },
            improve: false, improveModel: null, improveLimit: 2, peer: false, peerModel: null,
            coder: null, parallel: 1, verifier: null, reviewer: null, verifyLimit: 2, reviewLimit: 2,
      fixerModel: null, fixerStrongModel: null, fixLimit: 3, fixEscalateAfter: 1,
            strict: false, check: false, checkModel: null, coupling: false, tests: false, testsModel: null,
            security: false, securityModel: null, git: true, baseBranch: 'main', branchPrefix: 'feature/',
            createPlanBranch: false, skipPushPrompt: false,
          },
          offerResearch: false, overrides: {}, inheritedVerify: 'normal',
          inheritedGit: { git: true, baseBranch: 'main', createPlanBranch: false, branchPrefix: 'feature/', skipPushPrompt: false },
          gitInherited: true, issues: [], locked: false, started: false,
        };
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
    },
  });
  try {
    await slot.findByText(/Проект «SEO Cluster»/);
    const executors = within(await slot.findByRole('region', { name: 'Исполнители' }));
    await executors.findByRole('button', { name: 'Изменить: Планировщик' });
    const cycle = within(await slot.findByRole('region', { name: 'Цикл Handoff' }));
    const scopeSelect = cycle.getByLabelText('Уровень настроек') as HTMLSelectElement;
    assert.deepEqual([...scopeSelect.options].map(o => o.value), ['global', 'project']);
    assert.ok(calls.some(c => c.method === 'delegation' && c.input.projectId === 'proj_pre' && !c.input.threadId));
    assert.ok(calls.some(c => c.method === 'handoffSettings' && c.input.projectId === 'proj_pre' && !c.input.threadId));
  } finally { slot.lifecycle.unmount(); }
});

test('HandoffRunCard shows compact grilling hint instead of raw multi-line interview prose', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const rawProse = '## Вопросы исследования\n1. Какие функции нужны?\n2. Нужна ли история вычислений?';
  const grillingSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_grill_card' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_1', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: true, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_1', threadId: 'thr_grill_card', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'grilling', revision: 2, active: true, stopping: false, request: 'сделай калькулятор',
        question: rawProse, reason: null, taskId: null, planVersion: null, candidate: null,
        verifyRound: 0, verifyLimit: 2, reviewRound: 0, reviewLimit: 2,
      }),
      handoffOutcome: () => null,
      handoffAttempts: () => [],
    },
  });
  try {
    await grillingSlot.findByText('Ответьте на вопросы исследования выше, чтобы перейти к планированию.');
    assert.equal(grillingSlot.queryByText(/Какие функции нужны/), null);
  } finally { grillingSlot.lifecycle.unmount(); }
});

test('new-thread composer syncs Handoff auto-arming when workflowMode changes for the same scope', async () => {
  let mode: 'off' | 'handoff' = 'off';
  const draftSync = { ...initialHandoffDraft, projectId: 'proj_sync' };
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    experimental_rpcContract: rpcContract,
    composer: { scope: { kind: 'new-thread', projectId: 'proj_sync' }, selection: priorHandoffSelection },
    rpc: {
      aifMode: () => ({ projectId: 'proj_sync', on: false, configured: true }),
      workflowMode: () => ({
        projectId: 'proj_sync', mode, scopeKey: 'project:proj_sync',
        scopeLevel: 'project', scopeLabel: 'Sync', inherited: false, projectMode: mode,
      }),
      prepareHandoffDraft: () => draftSync,
      handoffDraft: () => draftSync,
      cancelHandoffDraft: () => ({ ok: true }),
    },
  });
  try {
    const trigger = await slot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    mode = 'handoff';
    await slot.behavior.experimental_invalidateRpc(['project:proj_sync']);
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'handoff'));
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'prepareHandoffDraft').length, 1);

    mode = 'off';
    await slot.behavior.experimental_invalidateRpc(['project:proj_sync']);
    await waitFor(() => assert.equal(trigger.getAttribute('data-mode'), 'off'));
    assert.equal(slot.inspection.rpcCalls.filter(c => c.method === 'cancelHandoffDraft').length, 1);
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
      scope: { kind: 'thread', threadId: 'thr_act_mentions' },
      text: '  @prev проверь файл  ',
      mentions: [userMention],
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: true, configured: true, needsActivation: true }),
      handoffMode: () => ({ mode: 'off', activation: null, reason: null, planner: null, previous: null, localAif: null }),
      handoffStatus: () => null,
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

test('HandoffRunCard starts collapsed to a compact 1-line strip on mobile and expands on toggle', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({
    matches: query === '(max-width: 767px)', addEventListener() {}, removeEventListener() {},
  }) });
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const slot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_mobile_card' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_m', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: false, grilling: false, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_m', threadId: 'thr_mobile_card', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'planning', revision: 2, active: true, stopping: false, request: 'сделай',
        question: null, reason: 'Command failed: git rev-parse HEAD', taskId: null, planVersion: null, candidate: null,
        verifyRound: 0, verifyLimit: 2, reviewRound: 0, reviewLimit: 2,
      }),
      handoffOutcome: () => ({ manual: true, summary: null, sources: [] }),
      handoffAttempts: () => [],
    },
  });
  try {
    await slot.findByText('Handoff · Планирование');
    assert.ok(slot.getByText('Нужно решение'));
    assert.equal(slot.queryByText(/Command failed: git rev-parse HEAD/), null, 'body stays collapsed by default on mobile');
    const toggle = slot.getByRole('button', { name: 'Развернуть панель Handoff' });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    fireEvent.click(toggle);
    await slot.findByText(/Command failed: git rev-parse HEAD/);
    assert.equal(slot.getByRole('button', { name: 'Свернуть панель Handoff' }).getAttribute('aria-expanded'), 'true');
  } finally {
    slot.lifecycle.unmount();
    if (descriptor) Object.defineProperty(window, 'matchMedia', descriptor);
    else Reflect.deleteProperty(window, 'matchMedia');
  }
});

test('HandoffRunCard shows clear pipeline stepper, live background badge, Russian activity hint and clickable worker chip', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const slot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_live_progress' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_p', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_p', threadId: 'thr_live_progress', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'planning', revision: 4, active: true, stopping: false, request: 'реализуй фичу',
        question: null, reason: null, taskId: null, planVersion: null, candidate: null,
        verifyRound: 0, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({ manual: false, summary: null, sources: [] }),
      handoffAttempts: () => [{
        id: 'att-1', role: 'planner', taskId: null, round: 1, state: 'sent', reason: null,
        threadId: 'thr_6iux5babuc', requestId: 'req-1', turnId: 'turn-1', sessionId: 'sess-1',
        requested: JSON.stringify({ providerId: 'claude-code', model: 'claude-opus-5-5', reasoningLevel: 'high' }),
        effective: null, reportedModel: null, fallback: null,
      }],
    },
  });
  try {
    await slot.findByText('Handoff · Планирование');
    assert.ok(slot.getByText('Работает в фоне'));
    assert.ok(slot.getByText(/Планировщик составляет план в фоне/));
    const stepper = slot.getByRole('list', { name: 'Этапы Handoff' });
    assert.ok(within(stepper).getByText('Исследование'));
    assert.equal(within(stepper).getByText('План').closest('li')?.getAttribute('aria-current'), 'step');
    const workerBtn = slot.getByRole('button', { name: /Планировщик · claude-opus-5-5/ });
    assert.equal(workerBtn.getAttribute('title'), 'Открыть фоновый тред thr_6iux5babuc');
  } finally { slot.lifecycle.unmount(); }
});

test('paused HandoffRunCard triggers agent auto-fix on Recommended dirty-file click, shows live running status, and keeps fill_comment for Verify Task N', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const fixCalls: unknown[] = [];
  const slot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_dirty_pause' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_d', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_d', threadId: 'thr_dirty_pause', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'planning', revision: 7, active: true, stopping: false, request: 'фича',
        question: null, reason: 'Перед группой нужно разобрать изменения: AGENTS.md', taskId: null, planVersion: 'v1', candidate: null,
        verifyRound: 0, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({ manual: true, summary: null, sources: [] }),
      handoffAttempts: () => [],
      handoffRecoveryFix: (input: unknown) => { fixCalls.push(input); return { threadId: 'thr_fix_1' }; },
    },
  });
  try {
    await slot.findByText(/В папке есть незакоммиченные правки \(AGENTS\.md\)/);
    const group = slot.getByRole('group', { name: 'Варианты продолжения' });
    const recommendedBtn = within(group).getByRole('button', { name: /Закоммитить AGENTS\.md.*Рекомендуемый/ });
    const input = slot.getByRole('textbox', { name: 'Описание исправления' }) as HTMLInputElement;
    assert.equal(input.placeholder, 'Или введите свой комментарий, если разобрали вручную');

    fireEvent.click(recommendedBtn);
    await waitFor(() => assert.equal(fixCalls.length, 1));
    const call = fixCalls[0] as any;
    assert.equal(call.threadId, 'thr_dirty_pause');
    assert.equal(call.runId, 'run_d');
    assert.equal(call.revision, 7);
    assert.equal(call.label, 'Закоммитить AGENTS.md');
    assert.match(call.instruction, /git add -- "AGENTS\.md"/);
  } finally { slot.lifecycle.unmount(); }

  // When a recovery fix is actively running, HandoffRunCard shows the live badge and link to the repair thread.
  const runningSlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_fix_running' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_f', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_f', threadId: 'thr_fix_running', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'planning', revision: 7, active: true, stopping: false, request: 'фича',
        question: null, reason: 'Перед группой нужно разобрать изменения: AGENTS.md', taskId: null, planVersion: 'v1', candidate: null,
        verifyRound: 0, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({
        manual: true, summary: null, sources: [],
        recoveryFix: { threadId: 'thr_fix_1', label: 'Закоммитить AGENTS.md', state: 'running', error: null },
      }),
      handoffAttempts: () => [],
    },
  });
  try {
    await runningSlot.findByText('Исправляет в фоне');
    assert.ok(runningSlot.getByText(/Агент выполняет: Закоммитить AGENTS\.md/));
    assert.ok(runningSlot.getByRole('button', { name: /Открыть тред/ }));
    assert.equal(runningSlot.queryByRole('textbox', { name: 'Описание исправления' }), null);
  } finally { runningSlot.lifecycle.unmount(); }

  // When paused in Verify due to format/evidence journal error, HandoffRunCard offers 1-click "Перезапустить Verify" (Рекомендуемый) -> outcomeAction('reverify').
  const outcomeCalls: unknown[] = [];
  const verifySlot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_verify_pause' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_v', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_v', threadId: 'thr_verify_pause', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'verify', revision: 12, active: true, stopping: false, request: 'фича',
        question: null, reason: 'Нет подтверждения чтения всех документов Run.', taskId: '21', planVersion: 'v1', candidate: 'c1',
        verifyRound: 3, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({ manual: true, summary: null, sources: [] }),
      handoffAttempts: () => [],
      outcomeAction: (input: unknown) => { outcomeCalls.push(input); return { id: 'run_v', phase: 'verify', revision: 13 }; },
    },
  });
  try {
    await verifySlot.findByText(/не прошёл проверку формата или журнала команд BB/);
    const group = verifySlot.getByRole('group', { name: 'Варианты продолжения' });
    const reverifyBtn = within(group).getByRole('button', { name: /Перезапустить Verify.*Рекомендуемый/ });
    fireEvent.click(reverifyBtn);
    await waitFor(() => assert.equal(outcomeCalls.length, 1));
    assert.deepEqual(outcomeCalls[0], {
      threadId: 'thr_verify_pause',
      runId: 'run_v',
      revision: 12,
      action: 'reverify',
      comment: 'Повторный запуск Verify с актуальными правилами проверки.',
    });
  } finally { verifySlot.lifecycle.unmount(); }
});

test('HandoffRunCard renders worker reports with Russian labels, sequence arrows, task tooltips, and unified disclosure style', async () => {
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const slot = renderSlot(banner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_owner_reports' } },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_r', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_r', threadId: 'thr_owner_reports', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'verify', revision: 10, active: true, stopping: false, request: 'фича',
        question: null, reason: null, taskId: '2', planVersion: 'v1', candidate: 'c1',
        verifyRound: 2, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({
        manual: false,
        summary: null,
        sources: [
          { role: 'planner', threadId: 'thr_plan_abc' },
          { role: 'coder', threadId: 'thr_code_1', taskId: '1', taskTitle: 'Схема базы' },
          { role: 'task_check', threadId: 'thr_code_1', taskId: '1', taskTitle: 'Схема базы' },
          { role: 'verify', threadId: 'thr_ver_1', round: 1 },
          { role: 'verify', threadId: 'thr_ver_2', round: 2 },
        ],
      }),
      handoffAttempts: () => [],
    },
  });
  try {
    await slot.findByText('Отчёты исполнителей · 5');
    const list = slot.getByRole('list', { name: 'Хронология исполнителей' });
    const buttons = within(list).getAllByRole('button');
    assert.deepEqual(
      buttons.map(btn => btn.textContent?.trim()),
      ['Планировщик', 'Задача 1 · Код', 'Задача 1 · Проверка', 'Проверка #1', 'Проверка #2'],
    );
    // No raw thread IDs leak into visible button labels; full task title and threadId live in tooltip.
    for (const btn of buttons) {
      assert.doesNotMatch(btn.textContent ?? '', /thr_/);
    }
    assert.match(buttons[1].getAttribute('title') ?? '', /Задача 1: Схема базы.*thr_code_1/);
    const arrows = list.querySelectorAll('span[aria-hidden="true"]');
    assert.equal(Array.from(arrows).filter(el => el.textContent === '→').length, 4);
  } finally { slot.lifecycle.unmount(); }
});

test('single composer button stays one clean toggle without extra dropdown arrows and reflects project/section mode', async () => {
  const slot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: { scope: { kind: 'thread', threadId: 'thr_single' }, selection: priorHandoffSelection },
    rpc: {
      aifMode: () => modeView(true),
      workflowMode: () => workflowView('aif'),
      handoffMode: () => ({ mode: 'off', activation: null, reason: null, planner: null, previous: null, localAif: null }),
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
    assert.match(capturedInstall, /ai-factory init --agents codex --skills all/);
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

test('HandoffRunCard shows 1-click quick-action buttons when grilling finishes without question/handoff-brief and preserves composer draft', async () => {
  const { createElement, useLayoutEffect } = await import('react');
  const { useComposer } = await import('@get-bb/plugin-sdk/app');
  const banner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
  const seenPrompts: string[] = [];
  function CaptureWrapper() {
    const c = useComposer();
    useLayoutEffect(() => {
      if (c.text && c.text !== 'мой черновик') seenPrompts.push(c.text);
    }, [c.text]);
    return createElement(banner.component, {});
  }
  const slot = renderSlot({ component: CaptureWrapper }, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: { kind: 'thread', threadId: 'thr_grill_stall' },
      text: 'мой черновик',
    },
    rpc: {
      aifMode: () => modeView(false),
      handoffMode: () => ({
        mode: 'active', activation: 'act_g', reason: null, planner: null, previous: null, localAif: null,
        research: { explore: true, grilling: true, exploreModel: null, offered: false, environmentId: 'env_1' },
      }),
      handoffStatus: () => ({
        id: 'run_g', threadId: 'thr_grill_stall', projectId: 'proj_test', environmentId: 'env_1', hostId: 'h1',
        phase: 'grilling', revision: 2, active: true, stopping: false, request: 'фича',
        question: null,
        reason: 'Интервью завершилось без вопроса и итогового блока handoff-brief. Отправьте «Продолжи интервью» в этом чате.',
        taskId: null, planVersion: null, candidate: null,
        verifyRound: 0, verifyLimit: 3, reviewRound: 0, reviewLimit: 3,
      }),
      handoffOutcome: () => ({ manual: false, summary: null, sources: [] }),
      handoffAttempts: () => [],
    },
  });
  try {
    const group = await slot.findByRole('group', { name: 'Быстрые ответы для интервью' });
    const finishBtn = within(group).getByRole('button', { name: /Завершить интервью и к плану.*Рекомендуемый/ });
    const continueBtn = within(group).getByRole('button', { name: 'Продолжить интервью' });
    assert.ok(finishBtn);
    assert.ok(continueBtn);

    fireEvent.click(continueBtn);
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 1));
    assert.equal(seenPrompts[0], 'Продолжи интервью');
    assert.equal(slot.inspection.composer.draft.text, 'мой черновик');

    fireEvent.click(finishBtn);
    await waitFor(() => assert.equal(slot.inspection.composer.submits.length, 2));
    assert.match(seenPrompts[1] ?? '', /handoff-brief/);
    assert.equal(slot.inspection.composer.draft.text, 'мой черновик');
  } finally { slot.lifecycle.unmount(); }
});

test('HandoffSettings exposes Исправления section with unlimited +/- steppers and L1/L2 fixer role rows', async () => {
  const s = snapshot(); s.actions = workflowActions(s);
  const tab = app.tabs.find(t => t.id === 'workflow')!;
  const savedPatches: Array<{ scope: string; patch: Record<string, unknown> }> = [];
  let effective = {
    explore: false, grilling: false, exploreModel: null,
    coder: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'medium' },
    planner: { providerId: 'codex', model: 'gpt-5', reasoningLevel: 'medium' },
    improveModel: null, reviewer: null, verifier: null,
    peerModel: null, checkModel: null, testsModel: null, securityModel: null,
    fixerModel: null as { providerId: string; model: string; reasoningLevel: string | null } | null,
    fixerStrongModel: null as { providerId: string; model: string; reasoningLevel: string | null } | null,
    improve: false, peer: false, strict: false, check: false, coupling: false, tests: false, security: false,
    improveLimit: 3, verifyLimit: 3, reviewLimit: 3, fixLimit: 3, fixEscalateAfter: 1,
    parallel: 1 as const, planMode: 'full' as const, control: 'automatic' as const,
    git: true, baseBranch: 'main', branchPrefix: 'feature/', createPlanBranch: false, skipPushPrompt: false,
  };
  const slot = renderSlot(tab as any, { threadId: 'thr_fix_ui', environment: { id: 'env_1' } }, {
    pluginId: 'aif-chat',
    rpc: {
      status: () => s,
      workflowMode: () => ({
        projectId: 'proj_test', mode: 'handoff', scopeKey: 'project:proj_test',
        scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'handoff',
      }),
      delegation: () => ({
        choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' },
        verify: { mode: 'self' }, review: { mode: 'self' }, checkersEnabled: { verify: true, review: true },
        configured: true, foreign: null, error: null, providers: [{ id: 'codex', name: 'Codex' }],
        defaults: null, appliedDefaults: null, children: [],
      }),
      handoffSettings: () => ({
        effective,
        offerResearch: false,
        overrides: {},
        inheritedVerify: 'normal',
        inheritedGit: { git: true, baseBranch: 'main', branchPrefix: 'feature/', createPlanBranch: false, skipPushPrompt: false },
        gitInherited: true,
        issues: [],
        locked: false,
        started: false,
      }),
      setHandoffSettings: (raw: unknown) => {
        const input = raw as { scope: string; patch: Record<string, unknown> };
        savedPatches.push(input);
        effective = { ...effective, ...input.patch };
        return { ok: true };
      },
      chipScoring: () => ({ connection: null, enabled: false, suggestFromContext: false, source: 'manual', catalogName: null, catalogAvailable: false, catalogNames: [], manualKeySet: false, lastError: null, lastScoredAt: null, lastRequestAt: null }),
      systemInstructionsPreview: () => ({ enabled: true, modes: { off: { tools: [], skills: [], text: '' }, aif: { tools: [], skills: [], text: '' }, handoff: { tools: [], skills: [], text: '' } } }),
    },
  });
  try {
    fireEvent.click(await slot.findByRole('tab', { name: 'Настройки' }));
    const fixDisclosure = await slot.findByRole('button', { name: /Исправления/ });
    fireEvent.click(fixDisclosure);

    // Stepper "Повторы исправлений" can be incremented freely (e.g. 3 -> 4).
    const incLimit = await slot.findByRole('button', { name: 'Увеличить: Повторы исправлений' });
    fireEvent.click(incLimit);

    // Stepper "Попыток L1 до L2" can be incremented (1 -> 2).
    const incEscalate = await slot.findByRole('button', { name: 'Увеличить: Попыток L1 до L2' });
    fireEvent.click(incEscalate);

    // L1 defaults to "Как Кодер", L2 defaults to "Не задан (использует L1 / Кодер)".
    assert.ok(slot.getByRole('button', { name: 'Фиксер 1-го уровня (L1)' }));
    assert.ok(slot.getByText('Как Кодер'));
    assert.ok(slot.getByRole('button', { name: 'Фиксер 2-го уровня (L2)' }));
    assert.ok(slot.getByText('Не задан (использует L1 / Кодер)'));

    // Save persists the edited fixer limits cleanly.
    fireEvent.click(await slot.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() => assert.equal(savedPatches.length, 1));
    assert.deepEqual(savedPatches[0].patch, { fixLimit: 4, fixEscalateAfter: 2 });
  } finally { slot.lifecycle.unmount(); window.sessionStorage.clear(); }
});
