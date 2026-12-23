import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { snapshot, threadRuntime, threadScope } from './fixtures.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'MutationObserver', 'getComputedStyle', 'CustomEvent']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) });
Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, value: (id: number) => clearTimeout(id) });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({ load(url, context, next) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context); } });
const { loadPluginApp, renderSlot: baseRenderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const renderSlot: typeof baseRenderSlot = (registration, props, options) => baseRenderSlot(registration, props, {
  ...options, experimental_rpcContract: rpcContract, rpc: { cardVisibility: () => ({ state: 'current' }), ...options?.rpc },
});
const { fireEvent, waitFor, within } = await import('@testing-library/react');
const { rpcContract } = await import('../src/contract.ts');
const app = await loadPluginApp(() => import('../src/app.tsx'));

async function setup() {
  let value = snapshot(); value.actions = workflowActions(value);
  let sends = 0;
  let output: string | null = null;
  let events: any[] = [];
  const spawnCalls: any[] = [];
  let spawnSeq = 0;
  let thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', sectionId: 'sec_test', providerId: 'acp-antigravity', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') } as any);
  let resolvedSkillPath: string | null = null;
  let nativeCommands: any[] = [{ name: 'aif-improve', source: 'skill', origin: 'project', argumentHint: null }];
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      providers: { list: async () => [{ id: (thread as any).providerId, composerActions: [{ kind: 'plan', command: { trigger: '/', name: 'plan', trailingText: ' ' } }] }] as any },
      threads: {
        get: async (args: any) => args?.threadId !== 'thr_test'
          ? makeThreadResponse({ id: args.threadId, projectId: 'proj_test', sectionId: 'sec_test', providerId: 'acp-antigravity', environmentId: 'env_test', status: 'active', runtime: threadRuntime('active') } as any)
          : thread,
        events: { list: async () => events },
        output: async () => ({ output }),
        send: async () => { sends++; return {} as any; },
        list: async () => [],
        interactions: { list: async () => [] as any },
        spawn: async (args: any) => { spawnCalls.push(structuredClone(args)); spawnSeq++; return { id: `thr_new_${spawnSeq}` } as any; },
      },
      projects: { commands: async () => ({ commands: nativeCommands }) as any },
      environments: { get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
    } as any,
    experimental_callHostRpc: async (call: any) => {
      if (call.method === 'watch' || call.method === 'unwatch') return { ok: true as const };
      if (call.method === 'resolveSkillFile') return { path: resolvedSkillPath };
      if (call.method !== 'collect') throw new Error(`Unexpected host RPC method in test stub: ${call.method}`);
      return structuredClone(value);
    },
  });
  await plugin(h.bb);
  return { ...h, get value() { return value; }, set value(v) { value = v; }, get sends() { return sends; }, get spawnCalls() { return spawnCalls; },
    setOutput(text: string | null) { output = text; }, setEvents(rows: any[]) { events = rows; },
    setResolvedSkillPath(p: string | null) { resolvedSkillPath = p; },
    setNativeCommands(cmds: any[]) { nativeCommands = cmds; },
    setActive(v: boolean) { thread = { ...thread, status: v ? 'active' : 'idle', runtime: threadRuntime(v ? 'active' : 'idle') }; } };
}
function runInput(fingerprint = 'a'.repeat(64), actionId = 'improve') {
  return { threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase: 'plan', fingerprint, actionId, requestId: randomUUID(), launchMode: 'new-thread' as const };
}
function suggestionInput(view: any, commandId: string, extra: Record<string, unknown> = {}) {
  return { threadId: 'thr_test', sourceKey: view.sourceKey, fingerprint: view.fingerprint, commandId, requestId: randomUUID(), launchMode: 'new-thread' as const, ...extra };
}
const improveQuestion = 'Для `demo` подготовлен diff уточнения задач.\n**Применить этот diff к `design.md` и `tasks.md`?**\nПлан и код сохранены. После применения доступен `$aif-implement`.';

test('run with launchMode new-thread spawns a thread reusing env and seeds selection', async () => {
  const h = await setup(); try {
    const result = await h.harness.behavior.callRpc('run', runInput()) as any;
    assert.equal(result.sent, true); assert.equal(result.spawnedThreadId, 'thr_new_1');
    assert.equal(h.sends, 0); assert.equal(h.spawnCalls.length, 1);
    const spawn = h.spawnCalls[0];
    assert.equal(spawn.projectId, 'proj_test');
    assert.deepEqual(spawn.environment, { type: 'reuse', environmentId: 'env_test' });
    assert.match(spawn.input[0].text, /aif-improve/);
    assert.ok((spawn.input[0].mentions ?? []).some((m: any) => m.resource?.kind === 'command' && m.resource?.name === 'aif-improve'));
    assert.equal(spawn.input[1].visibility, 'agent-only');
    assert.match(spawn.input[1].text, /Origin BB thread: @thread:thr_test/);
    const selection = await h.bb.storage.kv.get<any>('selection:thr_new_1');
    assert.equal(selection.environmentId, 'env_test'); assert.equal(selection.target, '.ai-factory/plans/demo.md');
    assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('new-thread run allows unlocked scout while busy but blocks locked implement and basic-plan', async () => {
  const h = await setup(); try {
    h.setActive(true);
    const scout = await h.harness.behavior.callRpc('run', { ...runInput('a'.repeat(64), 'scout'), researchTask: 'Что пишут про auth?' }) as any;
    assert.equal(scout.sent, true); assert.ok(scout.spawnedThreadId);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput('a'.repeat(64), 'implement')), /уже выполняется в текущем чате/);
    h.setActive(false);
    h.value = snapshot({ configured: false, profile: 'none', phase: 'unknown', target: null, candidates: [], skills: [] });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.ok(view.actions.some((a: any) => a.id === 'basic-plan'));
    await assert.rejects(h.harness.behavior.callRpc('run',
      { threadId: 'thr_test', target: '', phase: 'unknown', fingerprint: view.fingerprint, actionId: 'basic-plan', requestId: randomUUID(), launchMode: 'new-thread' as const }),
      /только в текущем чате/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('implement new-thread records the plan lock on the spawned thread', async () => {
  const h = await setup(); try {
    const first = await h.harness.behavior.callRpc('run', runInput()) as any;
    assert.equal(first.sent, true);
    const second = { ...runInput(), requestId: randomUUID() };
    delete (second as any).launchMode;
    await assert.rejects(h.harness.behavior.callRpc('run', second), /уже выполняется в другом чате/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('runSuggestion new-thread spawns implement with args and consumes draft text for bare fix', async () => {
  const h = await setup(); try {
    h.setOutput('`$aif-implement "@.ai-factory/plans/demo.md"`');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const item = view.items.find((i: any) => i.id === 'aif-implement');
    assert.equal(item?.available, true);
    const launched = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-implement')) as any;
    assert.equal(launched.sent, true); assert.ok(launched.spawnedThreadId); assert.equal(launched.consumedDraft, undefined);
    assert.equal(h.sends, 0); assert.equal(h.spawnCalls.length, 1);
    const selection = await h.bb.storage.kv.get<any>(`selection:${launched.spawnedThreadId}`);
    assert.equal(selection.target, '.ai-factory/plans/demo.md');
    const after = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.ok(!after.items.some((i: any) => i.id === 'aif-implement'));
    h.setOutput('`$aif-fix`');
    const bareView = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(bareView.items.find((i: any) => i.id === 'aif-fix')?.available, true);
    const consumed = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(bareView, 'aif-fix', { draftText: 'fix login crash' })) as any;
    assert.equal(consumed.sent, true); assert.ok(consumed.spawnedThreadId); assert.equal(consumed.consumedDraft, true);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('runSuggestion new-thread leaves consumedDraft empty for standalone aif-commit', async () => {
  const h = await setup(); try {
    h.setOutput('`$aif-commit`');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const item = view.items.find((i: any) => i.id === 'aif-commit');
    assert.equal(item?.available, true);
    const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')) as any;
    assert.equal(result.sent, true); assert.ok(result.spawnedThreadId); assert.equal(result.consumedDraft, undefined);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('runSuggestion new-thread rejects improve-approval and bare topic chips without draft', async () => {
  const h = await setup(); try {
    h.setOutput(improveQuestion);
    h.setEvents([{ seq: 1, type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-improve demo' }] } },
      { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: improveQuestion } } }]);
    const approvalView = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.ok(approvalView.items.some((i: any) => i.id === 'apply-improvements'));
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(approvalView, 'apply-improvements')), /только в текущем чате/);
    h.setEvents([]); h.setOutput('`$aif-fix`');
    const bareView = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(bareView.items.find((i: any) => i.id === 'aif-fix')?.available, true);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(bareView, 'aif-fix')), /тему или аргументы/);
    assert.equal(h.spawnCalls.length, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('runSuggestion new-thread enforces full PLAN_LOCKED_ACTIONS set (improve/verify/commit/done) and records lock on spawnedId', async () => {
  for (const cmdId of ['aif-improve', 'aif-verify', 'aif-commit', 'aif-done'] as const) {
    const h = await setup(); try {
      const phase = cmdId === 'aif-done' ? 'verify' : 'plan';
      if (cmdId === 'aif-done') {
        h.value = snapshot({
          phase: 'verify',
          skills: [...snapshot().skills, 'aif-done'],
          target: { ...snapshot().target!, tasks: [{ id: '1', title: '1. Implement', done: true }] },
        });
        h.value.actions = workflowActions(h.value);
      }
      const argText = cmdId === 'aif-commit' || cmdId === 'aif-done'
        ? `\`$${cmdId}\``
        : `\`$${cmdId} "@.ai-factory/plans/demo.md"\``;
      h.setOutput(argText);
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      assert.equal(view.items.find((i: any) => i.id === cmdId)?.available, true, `${cmdId} should be available`);
      const launched = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, cmdId)) as any;
      assert.equal(launched.sent, true);
      assert.ok(launched.spawnedThreadId);
      // Plan lock is now owned by spawnedThreadId: a concurrent locked action on the same plan must reject.
      const freshStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase, force: true }) as any;
      const lockedActionId = cmdId === 'aif-done' ? 'verify' : 'improve';
      await assert.rejects(
        h.harness.behavior.callRpc('run', { ...runInput(freshStatus.fingerprint, lockedActionId), phase, requestId: randomUUID() }),
        /уже выполняется в другом чате/,
      );
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('new-thread run forwards sectionId/providerId, inherits AI Factory mode override, attaches SKILL.md fallback, and runs install/update side effects', async () => {
  const h = await setup(); try {
    h.setNativeCommands([]);
    h.setResolvedSkillPath('.claude/skills/aif-improve/SKILL.md');
    await h.harness.behavior.callRpc('setAifMode', { threadId: 'thr_test', on: true, remember: false });
    const st = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase: 'plan', force: true }) as any;
    const res = await h.harness.behavior.callRpc('run', runInput(st.fingerprint, 'improve')) as any;
    assert.equal(res.sent, true);
    const spawn = h.spawnCalls[0];
    assert.equal(spawn.sectionId, 'sec_test');
    assert.equal(spawn.providerId, 'acp-antigravity');
    assert.equal(spawn.input[0].mentions.length, 0);
    assert.match(spawn.input[1].text, /Skill contract fallback \(not registered natively for this provider\): read \.claude\/skills\/aif-improve\/SKILL\.md/);
    const spawnedMode = await h.harness.behavior.callRpc('aifMode', { threadId: res.spawnedThreadId }) as any;
    assert.equal(spawnedMode.on, true);

    // Verify update-factory sets updating-versions:<spawned.id>
    h.value = snapshot({
      versions: { globalCli: '2.25.0', globalSource: '/cli/package.json', installed: '2.24.0', sourceVersion: null, sourceWorktreeVersion: null, sourceSha: null, sourceDirty: null },
    });
    h.value.actions = workflowActions(h.value);
    const upStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase: 'plan', force: true }) as any;
    const upRes = await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase: 'plan',
      fingerprint: upStatus.fingerprint, actionId: 'update-factory', requestId: randomUUID(), launchMode: 'new-thread' as const,
    }) as any;
    assert.equal(upRes.sent, true);
    const updatingKv = await h.bb.storage.kv.get<any>(`updating-versions:${upRes.spawnedThreadId}`);
    assert.ok(updatingKv?.key, 'updating-versions:<spawned.id> must be recorded for new-thread update-factory');

    // Verify basic-install records fresh-install marker for the checkout
    h.value = snapshot({ configured: false, profile: 'none', phase: 'unknown', target: null, candidates: [], skills: [] });
    h.value.actions = workflowActions(h.value);
    const installStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '', phase: 'unknown', force: true }) as any;
    const installRes = await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test', target: '', phase: 'unknown',
      fingerprint: installStatus.fingerprint, actionId: 'basic-install', requestId: randomUUID(), launchMode: 'new-thread' as const,
    }) as any;
    assert.equal(installRes.sent, true);
    const freshMarker = await h.bb.storage.kv.get<any>('aif-fresh-install-pending:host_test:/project');
    assert.equal(freshMarker?.explicitInstall, true, 'basic-install in new-thread mode must mark recordFreshInstall(..., true)');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('new-thread locked action on Plan B succeeds while origin chat is busy executing Plan A', async () => {
  const h = await setup(); try {
    const planA = snapshot().target!;
    const planB = { ...planA, id: 'other', title: 'Other Plan', path: '.ai-factory/plans/other.md' };
    h.value = snapshot({ target: planA, candidates: [{ path: planA.path, title: planA.title, kind: 'full' }, { path: planB.path, title: planB.title, kind: 'full' }] });
    h.value.actions = workflowActions(h.value);
    const stA = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: planA.path, phase: 'plan', force: true }) as any;
    // Start implement on Plan A in current chat
    await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test', target: planA.path, phase: 'plan', fingerprint: stA.fingerprint, actionId: 'implement', requestId: randomUUID(),
    });
    h.setActive(true);
    // Switching target to Plan B and launching improve in a new thread must succeed, while Plan A stays blocked
    const stStillA = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: planA.path, phase: 'plan', force: true }) as any;
    await assert.rejects(
      h.harness.behavior.callRpc('run', { ...runInput(stStillA.fingerprint, 'improve'), target: planA.path }),
      /уже выполняется в текущем чате/,
    );
    h.value = snapshot({ target: planB, candidates: [{ path: planA.path, title: planA.title, kind: 'full' }, { path: planB.path, title: planB.title, kind: 'full' }] });
    h.value.actions = workflowActions(h.value);
    const stB = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: planB.path, phase: 'plan', force: true }) as any;
    const launchedB = await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test', target: planB.path, phase: 'plan', fingerprint: stB.fingerprint, actionId: 'improve', requestId: randomUUID(), launchMode: 'new-thread' as const,
    }) as any;
    assert.equal(launchedB.sent, true);
    assert.ok(launchedB.spawnedThreadId);
  } finally { await h.harness.lifecycle.dispose(); }
});

const cardId = '11111111-1111-4111-8111-111111111111';
const cardProps = { attributes: { phase: 'plan', card: cardId }, source: `::aif-chat{phase="plan" card="${cardId}"}`, message: { id: 'msg_1', threadId: 'thr_test', turnId: 'turn_1', projectId: 'proj_test' }, openWorkspaceFile: null };
function cardData() { const s = snapshot(); s.actions = workflowActions(s); return s; }
const rootOf = (slot: any): ParentNode => (slot.container ?? document.body) as ParentNode;
const navCalls = (slot: any): any[] => slot.inspection.navigateCalls as any[];

test('primary action button still runs in the current chat without launchMode', async () => {
  const calls: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], cardProps, { rpc: {
    status: () => cardData(),
    run: (input: any) => { calls.push(input); return { sent: true, message: 'Отправлено' }; },
  } });
  try {
    fireEvent.click(await slot.findByRole('button', { name: 'Выполнить план' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].actionId, 'implement'); assert.equal(calls[0].launchMode, undefined);
    assert.equal(slot.inspection.navigateCalls.length, 0);
  } finally { slot.lifecycle.unmount(); }
});

test('split menu launches in a new thread and navigates with or without split', async () => {
  const calls: any[] = [];
  const slot = renderSlot(app.messageDirectives[0], cardProps, { rpc: {
    status: () => cardData(),
    run: (input: any) => { calls.push(input); return { sent: true, spawnedThreadId: `thr_new_${calls.length}`, message: 'Запущено' }; },
  } });
  try {
    await slot.findByRole('button', { name: 'Выполнить план' });
    const trigger = rootOf(slot).querySelector('[data-action-menu="implement"]') as HTMLButtonElement;
    assert.ok(trigger);
    fireEvent.click(trigger);
    const menu = await slot.findByRole('menu');
    within(menu).getByRole('menuitem', { name: 'В этом чате' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'В новом чате' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].launchMode, 'new-thread');
    assert.equal(navCalls(slot)[0].method, 'toThread');
    assert.equal(navCalls(slot)[0].threadId, 'thr_new_1');
    assert.ok(!navCalls(slot)[0].options?.split);
    fireEvent.click(rootOf(slot).querySelector('[data-action-menu="implement"]') as HTMLButtonElement);
    const reopened = await slot.findByRole('menu');
    fireEvent.click(within(reopened).getByRole('menuitem', { name: 'В новом чате рядом' }));
    await waitFor(() => assert.equal(calls.length, 2));
    assert.equal(navCalls(slot)[1].threadId, 'thr_new_2');
    assert.deepEqual(navCalls(slot)[1].options, { split: true });
  } finally { slot.lifecycle.unmount(); }
});

test('basic-plan and compact icon shortcuts never render the split trigger', async () => {
  const basic = snapshot({ configured: false, profile: 'none', phase: 'unknown', target: null, candidates: [], skills: [] });
  basic.actions = workflowActions(basic);
  assert.ok(basic.actions.some(a => a.id === 'basic-plan'));
  const slot = renderSlot(app.messageDirectives[0], cardProps, { rpc: { status: () => basic } });
  try {
    await slot.findByRole('button', { name: 'Составить план' });
    assert.equal(rootOf(slot).querySelector('[data-action-menu="basic-plan"]'), null);
  } finally { slot.lifecycle.unmount(); }
  const compact = renderSlot({ component: app.threadContextItems[0].card!.component } as any,
    { threadId: 'thr_test', projectId: 'proj_test', environment: null } as any, { rpc: { status: () => cardData() } });
  try {
    await compact.findByRole('group', { name: 'Действия AI Factory' });
    assert.equal(rootOf(compact).querySelector('[data-action-menu]'), null);
  } finally { compact.lifecycle.unmount(); }
});

const banner = app.composerCustomizations.find((c: any) => c.id === 'suggested-commands')!.banners![0];
function chipData(items: any[]) {
  return { sourceKey: 'c'.repeat(64), fingerprint: 'a'.repeat(64), threadState: 'idle', items };
}

test('suggestion chip split menu spawns a new thread, clears consumed draft and navigates', async () => {
  const calls: any[] = [];
  const slot = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'fix login crash' }, rpc: {
    suggestions: () => chipData([{ id: 'aif-verify', command: '/aif-verify', available: true, reason: 'Проверить' }]),
    runSuggestion: (input: any) => { calls.push(input);
      return { sent: true, spawnedThreadId: 'thr_new_9', consumedDraft: true, message: 'Запущено в новом чате' }; },
  } });
  try {
    const trigger = await slot.findByRole('button', { name: 'Открыть меню запуска' });
    fireEvent.click(trigger);
    const menu = await slot.findByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'В новом чате' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].launchMode, 'new-thread'); assert.equal(calls[0].draftText, 'fix login crash');
    await waitFor(() => assert.equal(slot.inspection.composer.text, ''));
    assert.equal(navCalls(slot)[0].method, 'toThread');
    assert.equal(navCalls(slot)[0].threadId, 'thr_new_9');
  } finally { slot.lifecycle.unmount(); }
});

test('suggestion split trigger hides for improve-approval and bare topic chips with empty draft', async () => {
  const approval = { id: 'apply-improvements', label: 'Применить всё', kind: 'improve-approval', command: 'Применить diff', available: true, reason: 'Подтверждение' };
  const first = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test'), text: 'Мой черновик' }, rpc: {
    suggestions: () => ({ ...chipData([]), threadState: 'awaiting_input', items: [approval] }),
  } });
  try {
    await first.findByRole('button', { name: 'Применить всё' });
    assert.equal(rootOf(first).querySelector('[data-suggestion-menu]'), null);
  } finally { first.lifecycle.unmount(); }
  const second = renderSlot(banner, {}, { composer: { scope: threadScope('thr_test') }, rpc: {
    suggestions: () => chipData([{ id: 'aif-fix', command: '/aif-fix', available: true, reason: 'Исправить' }]),
  } });
  try {
    await second.findByRole('button', { name: '/aif-fix' });
    assert.equal(rootOf(second).querySelector('[data-suggestion-menu]'), null);
  } finally { second.lifecycle.unmount(); }
});

test('desktop menu renders 3 items with subtitles while compact mobile drawer hides side-by-side split option', async () => {
  const desktopSlot = renderSlot(app.messageDirectives[0], cardProps, { rpc: { status: () => cardData() } });
  try {
    await desktopSlot.findByRole('button', { name: 'Выполнить план' });
    fireEvent.click(rootOf(desktopSlot).querySelector('[data-action-menu="implement"]') as HTMLButtonElement);
    const desktopMenu = await desktopSlot.findByRole('menu');
    assert.equal(within(desktopMenu).getAllByRole('menuitem').length, 3);
    within(desktopMenu).getByText('Продолжит текущий разговор');
    within(desktopMenu).getByText('Заменит текущий экран');
    within(desktopMenu).getByText('Откроет второй колонкой');
  } finally { desktopSlot.lifecycle.unmount(); }

  const prevMatchMedia = window.matchMedia;
  (window as any).matchMedia = (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
  const calls: any[] = [];
  const mobileSlot = renderSlot(app.messageDirectives[0], cardProps, { rpc: {
    status: () => cardData(),
    run: (input: any) => { calls.push(input); return { sent: true, spawnedThreadId: 'thr_mobile_1', message: 'Запущено' }; },
  } });
  try {
    await mobileSlot.findByRole('button', { name: 'Выполнить план' });
    fireEvent.click(rootOf(mobileSlot).querySelector('[data-action-menu="implement"]') as HTMLButtonElement);
    const drawer = document.body.querySelector('[data-persistent-drawer-content]') as HTMLElement;
    assert.ok(drawer, 'compact viewport must render bottom drawer');
    within(drawer).getByText('Куда отправить команду');
    const mobileMenu = within(drawer).getByRole('menu');
    const items = within(mobileMenu).getAllByRole('menuitem');
    assert.equal(items.length, 2, 'mobile drawer must show only 2 items without side-by-side split');
    assert.equal(within(mobileMenu).queryByRole('menuitem', { name: 'В новом чате рядом' }), null);
    within(mobileMenu).getByText('Чистый чат в этом же разделе');
    fireEvent.click(within(mobileMenu).getByRole('menuitem', { name: 'В новом чате' }));
    await waitFor(() => assert.equal(calls.length, 1));
    assert.equal(calls[0].launchMode, 'new-thread');
    assert.equal(navCalls(mobileSlot)[0].threadId, 'thr_mobile_1');
    assert.ok(!navCalls(mobileSlot)[0].options?.split);
  } finally {
    mobileSlot.lifecycle.unmount();
    (window as any).matchMedia = prevMatchMedia;
  }
});

test('LaunchMenu aligns horizontally to full split button or chip left edge and opens upward for suggestion chips', async () => {
  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 820 });

  const cardSlot = renderSlot(app.messageDirectives[0], cardProps, { rpc: { status: () => cardData() } });
  try {
    await cardSlot.findByRole('button', { name: 'Выполнить план' });
    const chevron = rootOf(cardSlot).querySelector('[data-action-menu="implement"]') as HTMLButtonElement;
    const splitGroup = chevron.parentElement as HTMLElement;
    splitGroup.getBoundingClientRect = () =>
      ({ left: 112, right: 300, top: 260, bottom: 292, width: 188, height: 32, x: 112, y: 260, toJSON: () => ({}) }) as DOMRect;
    chevron.getBoundingClientRect = () =>
      ({ left: 272, right: 300, top: 260, bottom: 292, width: 28, height: 32, x: 272, y: 260, toJSON: () => ({}) }) as DOMRect;

    fireEvent.click(chevron);
    const menu = await cardSlot.findByRole('menu');
    assert.equal(menu.getAttribute('data-placement'), 'below');
    assert.equal(menu.style.left, '112px', 'card split menu must align with split-button left edge, not chevron left edge');
    assert.equal(menu.style.top, '296px');
  } finally {
    cardSlot.lifecycle.unmount();
  }

  const chipSlot = renderSlot(banner, {}, {
    composer: { scope: threadScope('thr_test') },
    rpc: {
      suggestions: () => chipData([{ id: 'aif-commit', command: '/aif-commit', available: true, reason: 'Коммит' }]),
    },
  });
  try {
    const moreBtn = await chipSlot.findByRole('button', { name: 'Открыть меню запуска' });
    const chipBox = moreBtn.closest('.aif-suggestion') as HTMLElement;
    chipBox.getBoundingClientRect = () =>
      ({ left: 48, right: 230, top: 610, bottom: 638, width: 182, height: 28, x: 48, y: 610, toJSON: () => ({}) }) as DOMRect;
    moreBtn.getBoundingClientRect = () =>
      ({ left: 184, right: 206, top: 610, bottom: 638, width: 22, height: 28, x: 184, y: 610, toJSON: () => ({}) }) as DOMRect;

    fireEvent.click(moreBtn);
    const chipMenu = await chipSlot.findByRole('menu');
    assert.equal(chipMenu.getAttribute('data-placement'), 'above', 'suggestion chip menu must open upward above composer');
    assert.equal(chipMenu.style.left, '48px', 'chip menu must align with whole chip left edge, not chevron left edge');
    assert.equal(chipMenu.style.bottom, '214px', 'bottom edge of upward menu must sit 4px above chip top (820 - 610 + 4)');
  } finally {
    chipSlot.lifecycle.unmount();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight });
  }
});
