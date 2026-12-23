import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin, { cardDirective } from '../src/server.ts';
import { collectSnapshot } from '../src/project/reader.ts';
import { fixture, snapshot, threadRuntime } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { VERSION_TTL } from '../src/project/versions.ts';
import { readinessSteps } from '../src/workflow/readiness.ts';
import { nativePlanInput } from '../src/workflow/basic-workflow.ts';
async function setup() {
  let value = snapshot(); value.actions = workflowActions(value);
  let sends = 0;
  let failSend = false;
  let pending = 0;
  let interactionsFailure = false;
  let output: string | null = null;
  let events: any[] = [];
  let eventsFailure = false;
  let eventsHook = () => {};
  let collections = 0;
  let collectBlock: Promise<void> | null = null;
  let collectFailure = false;
  let collectHook: ((input: any) => ReturnType<typeof snapshot> | Promise<ReturnType<typeof snapshot>>) | null = null;
  let planSupported = true;
  const savedPlans: any[] = [];
  const verifiedPlans: any[] = [];
  let saveFailure = false;
  const hostInputs: any[] = [];
  const hostCalls: { method: string; input: unknown; hostId: string }[] = [];
  let thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') });
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      providers: { list: async () => [{ id: thread.providerId, composerActions: planSupported
        ? [{ kind: 'plan', command: { trigger: '/', name: 'plan', trailingText: ' ' } }] : [] }] as any },
      threads: { get: async () => thread, events: { list: async (args: any) => { assert(Number(args.limit) <= 100); eventsHook(); if (eventsFailure) throw new Error('history unavailable'); return events; } }, output: async () => ({ output }), send: async () => { sends++; if (failSend) throw new Error('lost connection'); return {} as any; }, interactions: { list: async () => { if (interactionsFailure) throw new Error('interactions unavailable'); return Array.from({ length: pending }, () => ({})) as any; } } },
      environments: { get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
    },
    experimental_callHostRpc: async call => {
      const { method, input } = call;
      hostCalls.push({ method, input: structuredClone(input), hostId: call.hostId });
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'savePlan') { if (saveFailure) throw new Error('disk unavailable'); savedPlans.push(structuredClone(input)); return { path: '.bb/aif-helper/plans/saved.md' }; }
      if (method === 'markPlanVerified') { verifiedPlans.push(structuredClone(input)); return { path: (input as any).target, verified: true }; }
      if (method === 'resolveSkillFile') return { path: null };
      if (method === 'inspectMergeTargets') {
        const req = input as { root: string; baseBranch: string };
        return { ok: true, rootTop: req.root, baseWorktreePath: null, error: null };
      }
      if (method === 'mergeToBase') {
        const req = input as { sourceBranch?: string; baseBranch: string };
        return {
          ok: true,
          merged: true,
          pushed: true,
          checkedOutBaseBranch: true,
          sourceBranch: req.sourceBranch ?? 'feature/demo',
          baseBranch: req.baseBranch,
          mergeCommitSha: '1234567890abcdef',
          pushError: null,
          error: null,
        };
      }
      if (method !== 'collect') throw new Error(`Unexpected host RPC method in test stub: ${method}`);
      collections++; hostInputs.push(structuredClone(input));
      if (collectBlock) await collectBlock;
      if (collectFailure) throw new Error('host unavailable');
      return structuredClone(collectHook ? await collectHook(input) : value);
    },
  });
  await plugin(h.bb);
  return { ...h, get value() { return value; }, set value(v) { value = v; }, get sends() { return sends; },
    get collections() { return collections; }, setCollectBlock(block: Promise<void> | null) { collectBlock = block; }, setCollectHook(hook: (input: any) => ReturnType<typeof snapshot> | Promise<ReturnType<typeof snapshot>>) { collectHook = hook; },
    get hostInputs() { return hostInputs; }, get hostCalls() { return hostCalls; }, get savedPlans() { return savedPlans; }, get verifiedPlans() { return verifiedPlans; },
    setSaveFailure(value: boolean) { saveFailure = value; }, setCollectFailure(fails: boolean) { collectFailure = fails; }, setPlanSupported(value: boolean) { planSupported = value; },
    setEvents(rows: any[]) { events = rows; }, setEventsFailure(fails: boolean) { eventsFailure = fails; }, setEventsHook(hook: () => void) { eventsHook = hook; }, setOutput(text: string | null) { output = text; }, setQueued(count: number) { thread = { ...thread, queuedMessageCount: count }; },
    setFailure(v: boolean) { failSend = v; }, setPending(v: number) { pending = v; }, setInteractionsFailure(v: boolean) { interactionsFailure = v; }, setActive(v: boolean) { thread = { ...thread, status: v ? 'active' : 'idle', runtime: threadRuntime(v ? 'active' : 'idle') }; } };
}
function runInput(fingerprint = 'a'.repeat(64)) { return { threadId: 'thr_test', target: '.ai-factory/plans/demo.md', phase: 'plan', fingerprint, actionId: 'improve', requestId: randomUUID() }; }

test('Antigravity reply chips use project skills advertised for the active environment', async () => {
  const h = await setup();
  const f = await fixture();
  try {
    await f.write('.ai-factory.json', { version: '2.21.0', agents: [
      { id: 'claude', skillsDir: '.claude/skills', installedSkills: [] },
      { id: 'codex', skillsDir: '.codex/skills', installedSkills: [] },
    ] });
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({ id: 'thr_test', environmentId: 'env_test', projectId: 'proj_test', providerId: 'acp-antigravity', status: 'idle' }));
    h.harness.sdk.stub('projects.commands', async args => {
      assert.deepEqual(args, { projectId: 'proj_test', environmentId: 'env_test', provider: 'acp-antigravity' });
      return { commands: [
        { name: 'aif-implement', source: 'skill', origin: 'project', description: null, argumentHint: null },
        { name: 'aif-plan', source: 'skill', origin: 'user', description: null, argumentHint: null },
      ] };
    });
    h.setCollectHook(args => collectSnapshot({ ...args, root: f.root }));
    h.setOutput('Запустите `/aif-implement` или `/aif-plan`.');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(view.items.map((i: any) => [i.command, i.available]), [['/aif-implement', true]]);
  } finally { await h.harness.lifecycle.dispose(); await f.cleanup(); }
});

test('preparation visibility is shared within a project and scoped by folder in the personal project', async () => {
  const h = await setup();
  try {
    h.value.preparation = [{ id: 'describe', label: 'Описать проект', optional: false, state: 'missing', paths: ['.ai-factory/DESCRIPTION.md'] }];
    const projectId = (id: string) => id.startsWith('personal') ? 'proj_personal' : id === 'other' ? 'proj_other' : 'proj_test';
    h.harness.sdk.stub('threads.get', async ({ threadId }) => makeThreadResponse({
      id: threadId, projectId: projectId(threadId), environmentId: threadId, status: 'idle',
    }));
    h.harness.sdk.stub('environments.get', async ({ environmentId }) => ({
      id: environmentId, projectId: projectId(environmentId), path: `/${environmentId}`,
      hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' },
    }) as any);
    const status = async (threadId: string) =>
      await h.harness.behavior.callRpc('status', { threadId }) as typeof h.value;
    const setVisibility = (threadId: string, visible: boolean) =>
      h.harness.behavior.callRpc('setPreparationVisibility', { threadId, visible });

    const initial = await status('thr_test');
    assert.equal(initial.preparationVisible, false);
    await setVisibility('thr_test', true);
    assert.equal((await status('same_project')).preparationVisible, true);
    assert.equal((await status('other')).preparationVisible, false);
    assert.equal((await status('thr_test')).fingerprint, initial.fingerprint);
    await setVisibility('same_project', false);
    assert.equal((await status('thr_test')).preparationVisible, false);
    await setVisibility('personal_one', true);
    assert.equal((await status('personal_one')).preparationVisible, true);
    assert.equal((await status('personal_two')).preparationVisible, false);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('completed required preparation steps hide preparation and clear stored visibility', async () => {
  const h = await setup();
  try {
    h.value.preparation = [
      { id: 'install', label: 'Установить AI Factory', optional: false, state: 'found', paths: ['.ai-factory.json'] },
      { id: 'describe', label: 'Описать проект', optional: false, state: 'found', paths: ['.ai-factory/DESCRIPTION.md'] },
      { id: 'architecture', label: 'Описать архитектуру', optional: false, state: 'missing', paths: ['.ai-factory/ARCHITECTURE.md'] },
      { id: 'ci', label: 'Настроить CI', optional: true, state: 'missing', paths: ['.github/workflows/ci.yml'] },
    ];
    const status = (force = false) =>
      h.harness.behavior.callRpc('status', { threadId: 'thr_test', force }) as Promise<typeof h.value>;
    await h.harness.behavior.callRpc('setPreparationVisibility', { threadId: 'thr_test', visible: true });
    assert.equal((await status(true)).preparationVisible, true);
    assert.equal(await h.bb.storage.kv.get<boolean>('preparation-visible:proj_test'), true);

    h.value.preparation = h.value.preparation.map(step => step.id === 'architecture' ? { ...step, state: 'found' } : step);
    assert.equal((await status(true)).preparationVisible, false);
    assert.equal(await h.bb.storage.kv.get<boolean>('preparation-visible:proj_test'), undefined);

    h.value.preparation = h.value.preparation.map(step => step.id === 'architecture' ? { ...step, state: 'missing' } : step);
    assert.equal((await status(true)).preparationVisible, false);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('2.22 commit boundaries also block a generic commit suggestion while coupling retains its explicit opt-in', async () => {
  const h = await setup(); try {
    h.value.versions.installed = '2.22.0'; h.value.worktree.hasUncommitted = true;
    h.value.target!.settings = { commitStrategy: 'single-commit', methodology: 'tdd', tddGranularity: 'task-based' };
    h.setOutput('$aif-commit');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items[0].available, false); assert.match(view.items[0].reason, /aif-implement/);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', { threadId: 'thr_test', sourceKey: view.sourceKey,
      fingerprint: view.fingerprint, commandId: 'aif-commit', requestId: randomUUID() }));
    assert.equal(h.sends, 0);
    h.setOutput('$aif-review +coupling --unsafe');
    const coupling = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(coupling.items[0].command, '$aif-review +coupling --unsafe');
    const couplingResult = await h.harness.behavior.callRpc('runSuggestion', { threadId: 'thr_test', sourceKey: coupling.sourceKey,
      fingerprint: coupling.fingerprint, commandId: 'aif-review', requestId: randomUUID() }) as any;
    assert.equal(couplingResult.sent, false); assert.equal(couplingResult.command, '$aif-review +coupling --unsafe');
    assert.equal(h.sends, 0);
    assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('version probes are cached for a day across force requests and plugin reload, then expire', async () => {
  const h = await setup(); let live = h.harness; let api = h.bb;
  try {
    h.value.upstream = { ...h.value.upstream, version: '2.21.0' };
    const request = { threadId: 'thr_test', phase: 'plan', force: true, checkUpdates: true };
    const first = await live.behavior.callRpc('status', request) as any;
    assert.equal(h.hostInputs[0].checkUpdates, true); assert.equal(h.hostInputs[0].cachedVersions, null);
    await live.behavior.callRpc('status', request);
    assert.equal(h.hostInputs[1].checkUpdates, false); assert(h.hostInputs[1].cachedVersions);
    const next = await live.lifecycle.reload(plugin); live = next.harness; api = next.bb;
    await live.behavior.callRpc('status', request);
    assert.equal(h.hostInputs[2].checkUpdates, false); assert(h.hostInputs[2].cachedVersions);
    api.storage.database().prepare('UPDATE local_versions SET at = ?').run(Date.now() - VERSION_TTL - 1);
    await api.storage.kv.set('upstream:host_test:lee-to/ai-factory:', { ...first.upstream, checkedAt: new Date(Date.now() - VERSION_TTL - 1).toISOString() });
    await live.behavior.callRpc('status', request);
    assert.equal(h.hostInputs[3].checkUpdates, true); assert.equal(h.hostInputs[3].cachedVersions, null);
  } finally { await live.lifecycle.dispose(); }
});

test('a failed remote version attempt still enforces the daily retry interval', async () => {
  const h = await setup(); try {
    h.setCollectFailure(true);
    await assert.rejects(h.harness.behavior.callRpc('status', { threadId: 'thr_test', checkUpdates: true }));
    h.setCollectFailure(false);
    const next = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', checkUpdates: true }) as any;
    assert.equal(h.hostInputs[0].checkUpdates, true); assert.equal(h.hostInputs[1].checkUpdates, false);
    assert(next.upstream.checkedAt); assert(next.upstream.error);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('explicit maintenance invalidates local version samples without bypassing remote limits', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'update-factory' });
    assert(h.hostInputs[1].cachedVersions);
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(h.hostInputs[2].cachedVersions, null);
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: null });
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert.equal(h.hostInputs[3].cachedVersions, null);
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    assert(h.hostInputs[4].cachedVersions); assert(h.hostInputs.every(input => !input.checkUpdates));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('invalid selection exposes a guarded updater RPC without enabling ordinary workflow', async () => {
  const h = await setup(); try {
    h.value = { ...h.value, profile: 'invalid', target: null };
    const value = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan', force: true }) as any;
    assert.deepEqual(value.actions.map((a: any) => a.id), ['update-factory']);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput()));
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'update-factory' });
    assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('cards with different phases share a scan; force and action dispatch still re-read the host', async () => {
  const h = await setup(); try {
    const [plan, verify] = await Promise.all([
      h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: runInput().target, phase: 'plan' }),
      h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: runInput().target, phase: 'verify' }),
    ]) as any[];
    assert.equal(h.collections, 1); assert.equal(plan.phase, 'plan'); assert.equal(verify.phase, 'verify');
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: runInput().target });
    assert.equal(h.collections, 1);
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: runInput().target, force: true });
    assert.equal(h.collections, 2);
    h.value.fingerprint = 'b'.repeat(64);
    const stale = await h.harness.behavior.callRpc('run', runInput());
    assert.deepEqual(stale, { sent: false, stale: true, message: 'Карточка устарела. Проверьте обновлённую задачу и нажмите ещё раз.' });
    assert.equal(h.collections, 3); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('SQLite snapshot is returned after plugin reload while the host revalidates in the background', async () => {
  const h = await setup(); let live = h.harness; let release!: () => void;
  try {
    await live.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    live = (await live.lifecycle.reload(plugin)).harness;
    h.setCollectBlock(new Promise<void>(resolve => { release = resolve; }));
    const saved = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(saved.cache.source, 'saved'); assert.equal(saved.cache.refreshing, true); assert.equal(h.collections, 2);
    h.setCollectBlock(null); release();
  } finally { release?.(); await live.lifecycle.dispose(); }
});

test('a live completed gate blocks unchanged checks across reload and re-enables them after input changes', async () => {
  const h = await setup(); let live = h.harness;
  try {
    h.value.inputsFingerprint = 'c'.repeat(64);
    h.value.checks = [{ id: 'verify', label: 'Verify', state: 'notrun', path: null, detail: 'Missing', required: false }];
    const text = gateText({ affected_files: ['.ai-factory/plans/demo.md'] });
    h.setEvents([{ seq: 31, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text } } }]);
    const historical = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(historical.checks[0].chat.freshness, 'unknown');
    await live.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: text });
    const done = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(done.checks[0].chat.freshness, 'unchanged');
    assert.equal(done.actions.find((a: any) => a.id === 'check-verify').disabledReason, 'unchanged');
    await assert.rejects(live.behavior.callRpc('run', { ...runInput(), actionId: 'check-verify' }));
    h.setOutput('$aif-verify');
    const suggestion = await live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(suggestion.items[0].available, false);
    await assert.rejects(live.behavior.callRpc('runSuggestion', suggestionInput(suggestion, 'aif-verify')));
    live = (await live.lifecycle.reload(plugin)).harness;
    const restored = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(restored.checks[0].chat.freshness, 'unchanged');
    h.value.inputsFingerprint = 'd'.repeat(64); h.value.fingerprint = 'd'.repeat(64);
    await live.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'thr_test' }) });
    const changed = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(changed.checks[0].chat.freshness, 'changed');
    assert.equal(changed.actions.find((a: any) => a.id === 'check-verify').available, true);
    // A duplicate idle announcement cannot rebind an old result to the new inputs.
    await live.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: text });
    await live.behavior.callRpc('run', { ...runInput('d'.repeat(64)), actionId: 'check-verify' });
    assert.equal(h.sends, 1);
  } finally { await live.lifecycle.dispose(); }
});

test('a nonterminal gate remains a historical claim and never establishes a current-input baseline', async () => {
  const h = await setup(); try {
    h.value.inputsFingerprint = 'c'.repeat(64);
    h.value.checks = [{ id: 'verify', label: 'Verify', state: 'notrun', path: null, detail: 'Missing', required: false }];
    const text = gateText({ status: 'pass', suggested_next: null, affected_files: ['.ai-factory/plans/demo.md'] }) + '\nSummary after gate.';
    h.setEvents([{ seq: 31, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text } } }]);
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: text });
    const status = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(status.checks[0].chat.result.status, 'pass'); assert.equal(status.checks[0].chat.freshness, 'unknown');
    assert.equal(status.actions.find((a: any) => a.id === 'check-verify').available, true);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('old results and unavailable input hashes never lock repeat checks', async () => {
  const h = await setup(); try {
    h.value.inputsFingerprint = 'c'.repeat(64);
    h.value.checks = [{ id: 'verify', label: 'Verify', state: 'notrun', path: null, detail: '', required: false }];
    const text = gateText({ affected_files: ['.ai-factory/plans/demo.md'] });
    h.setEvents([{ seq: 7, createdAt: Date.now() - 120000, type: 'item/completed', data: { item: { type: 'agentMessage', text } } }]);
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: text });
    const s = await h.harness.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(s.checks[0].chat.freshness, 'unknown');
    assert.equal(s.actions.find((a: any) => a.id === 'check-verify').available, true);
    h.value.inputsFingerprint = null;
    h.setEvents([{ seq: 8, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text } } }]);
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: text });
    await h.harness.behavior.emitThreadEvent('thread.active', { thread: makeThreadResponse({ id: 'thr_test' }) });
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'check-verify' });
    assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('status restores completed verify from chat, persists across reload and does not invent file evidence', async () => {
  const h = await setup(); let live = h.harness;
  try {
    h.value.checks = [{ id: 'verify', label: 'Verify', state: 'notrun', path: null, detail: 'Missing', required: false }];
    h.setEvents([{ seq: 12, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text: gateText({ affected_files: ['.ai-factory/plans/demo.md'] }) } } }]);
    const first = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(first.checks[0].chat.result.status, 'warn'); assert.equal(first.checks[0].state, 'notrun');
    h.setEvents([]); h.setOutput('Later answer without a gate');
    live = (await live.lifecycle.reload(plugin)).harness;
    const restored = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(restored.checks[0].chat.seq, 12); assert.equal(h.sends, 0);
    h.value = { ...h.value, root: '/different-checkout' };
    live = (await live.lifecycle.reload(plugin)).harness;
    const other = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(other.checks[0].chat, undefined);
  } finally { await live.lifecycle.dispose(); }
});

test('a repeated verify by OpenSpec change ID replaces the previous blocking result in the card', async () => {
  const h = await setup();
  try {
    const path = 'openspec/changes/demo-change/tasks.md';
    const candidate = { path, title: 'demo-change', kind: 'openspec' as const };
    h.value.profile = 'aifhub-openspec';
    h.value.candidates = [candidate];
    h.value.target = { ...h.value.target!, ...candidate, id: 'demo-change' };
    h.value.checks = [{ id: 'verify', label: 'Verify', state: 'notrun', path: null, detail: '', required: true }];
    const completed = (seq: number, text: string) => ({ seq, createdAt: Date.now(), type: 'item/completed', data: { item: { type: 'agentMessage', text } } });
    const failed = completed(11, gateText({ status: 'fail', blocking: true, affected_files: [path],
      blockers: [{ id: 'example', severity: 'error', summary: 'An earlier failure' }], suggested_next: null }));
    h.setEvents([failed]);
    const read = (force = false) => h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: path, phase: 'verify', force }) as Promise<typeof h.value>;
    assert.equal((await read(true)).checks[0].chat?.result.blocking, true);

    const warning = gateText({ suggested_next: null });
    h.setEvents([completed(14, warning), { seq: 13, type: 'client/turn/requested', data: { input: [{ type: 'text', text: '$aif-verify demo-change' }] } }, failed]);
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_test' }), lastAssistantText: warning });
    const check = (await read()).checks[0];
    assert.equal(check.chat?.seq, 14);
    assert.equal(check.chat?.result.status, 'warn');
    assert.equal(check.chat?.result.blocking, false);
    assert.equal(check.state, 'notrun');
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('native status tool returns one directive and never dispatches a model', async () => {
  const h = await setup(); try {
    const result = await h.harness.behavior.callAgentTool('aif_chat_status', { phase: 'plan' }, { threadId: 'thr_test', projectId: 'proj_test' } as any);
    assert.match(JSON.stringify(result), /previewDirective/); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('only the latest issued card is current per thread, persists across reload and performs no project reads', async () => {
  const h = await setup(); let live = h.harness;
  const show = async () => {
    const result = await live.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'explore']);
    assert.equal(result.exitCode, 0);
    return result.stdout!.match(/card="([^"]+)"/)![1];
  };
  try {
    const first = await show();
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: first }) as any).state, 'current');
    // A suppressed output does not supersede the existing card.
    h.setPending(1);
    assert.equal((await live.behavior.runCli(['show', '--thread', 'thr_test'])).stdout, '');
    h.setPending(0);
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: first }) as any).state, 'current');
    const latest = await show(); assert.notEqual(first, latest);
    const scans = h.collections;
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: first }) as any).state, 'superseded');
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_other', cardId: latest }) as any).state, 'hidden');
    live = (await live.lifecycle.reload(plugin)).harness;
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: latest }) as any).state, 'current');
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: first }) as any).state, 'superseded');
    assert.equal(h.collections, scans); assert.equal(h.sends, 0);
    await live.behavior.emitThreadEvent('thread.deleted', { thread: makeThreadResponse({ id: 'thr_test' }) });
    assert.equal((await live.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: latest }) as any).state, 'hidden');
  } finally { await live.lifecycle.dispose(); }
});
test('button sends exactly to selected thread with current plan and no permission/model override', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('run', runInput()); assert.equal(h.sends, 1);
    const calls = h.harness.inspection.sdk.callsTo('threads.send');
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0]), /thr_test/); assert.match(JSON.stringify(calls[0]), /aif-improve/);
    const sent = calls[0][0] as any;
    assert.deepEqual(sent.input.filter((part: any) => part.visibility !== 'agent-only').map((part: any) => part.text), ['$aif-improve "@.ai-factory/plans/demo.md"']);
    const hidden = sent.input.find((part: any) => part.visibility === 'agent-only');
    assert.match(hidden.text, /expectedFingerprint/); assert.match(hidden.text, /Не расширяй scope/);
    assert(!JSON.stringify(calls[0]).includes('permissionMode')); assert(!JSON.stringify(calls[0]).includes('model'));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('basic exploration and installation are click-only scoped prompts without invoking missing skills', async () => {
  for (const actionId of ['basic-explore', 'basic-install']) {
    const h = await setup(); try {
      h.value = snapshot({ configured: false, profile: 'none', phase: 'unknown', target: null, candidates: [], skills: [] });
      const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
      assert.equal(h.sends, 0);
      const input = { ...runInput(view.fingerprint), phase: 'unknown', target: '', actionId,
        ...(actionId === 'basic-explore' ? { researchTask: 'Почему форма отклоняет завтрашнюю дату?' } : {}) };
      h.setPending(1); await assert.rejects(h.harness.behavior.callRpc('run', input)); h.setPending(0);
      h.setActive(true); await assert.rejects(h.harness.behavior.callRpc('run', input)); h.setActive(false);
      await h.harness.behavior.callRpc('run', input);
      const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
      assert(sent.input[0].text.startsWith('BB AIF Helper:'));
      assert.equal(sent.input[1].visibility, 'agent-only');
      if (actionId === 'basic-explore') {
        assert.match(sent.input[0].text, /Задача для исследования:\nПочему форма отклоняет завтрашнюю дату\?/);
        assert.match(sent.input[1].text, /Исследуй текущую задачу/); assert(!sent.input[1].text.includes('npm install'));
      } else assert.match(sent.input[1].text, /ai-factory init --agents codex-app/);
      assert.equal(h.sends, 1);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('a stale stored basic selection is cleared, does not choose a different plan and stays cleared after reload/show', async () => {
  const h = await setup(); let live = h.harness;
  try {
    const deleted = '.bb/aif-helper/plans/deleted.md';
    const other = { path: '.bb/aif-helper/plans/other.md', id: 'other', title: 'Other', kind: 'basic' as const, tasks: [{ id: '1', title: 'Work', done: false }] };
    const base = snapshot({ configured: false, profile: 'none', target: other, candidates: [{ ...other }], skills: [], phase: 'unknown' });
    h.setCollectHook(input => input.target ? snapshot({ ...base, target: null, selectionReset: true, diagnostics: ['Ранее выбранный план не найден; выбор сброшен.'] }) : base);
    await h.bb.storage.kv.set('selection:thr_test', { environmentId: 'env_test', target: deleted, phase: 'explore' });
    await h.bb.storage.kv.set('chat-plan:thr_test', { environmentId: 'env_test', root: '/project', seq: 1, hash: 'a'.repeat(64), title: 'Old task', text: '# Old task' });
    const recovered = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(recovered.profile, 'none'); assert.equal(recovered.selectionReset, true); assert.equal(recovered.target, null);
    assert.equal(recovered.chatPlan, undefined);
    assert(recovered.actions.some((a: any) => a.id === 'basic-explore')); assert(recovered.actions.some((a: any) => a.id === 'basic-plan'));
    assert.equal(h.hostInputs[0].target, deleted); assert.equal(h.hostInputs[1].target, '');
    assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, '');
    const shown = await live.behavior.runCli(['show', '--thread', 'thr_test', '--target', deleted, '--phase', 'explore']);
    assert.equal(shown.exitCode, 0); assert(!shown.stdout.includes(deleted));
    assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, '');
    live = (await live.lifecycle.reload(plugin)).harness;
    const persisted = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(persisted.profile, 'none'); assert.equal(persisted.target, null);
    assert.equal(h.sends, 0); assert.equal(h.savedPlans.length, 0);
  } finally { await live.lifecycle.dispose(); }
});

test('an archived native selection clears persistently, enables sync and retains the missing commit skill guard', async () => {
  const h = await setup(); let live = h.harness;
  try {
    const archived = 'openspec/changes/archive/2026-11-14-demo/tasks.md';
    const other = { path: 'openspec/changes/other/tasks.md', id: 'other', title: 'Other', kind: 'openspec' as const, tasks: [{ id: '1', title: 'Other work', done: false }] };
    const base = snapshot({ configured: true, profile: 'aifhub-openspec', target: other, candidates: [{ ...other }], skills: ['aif-mode'], phase: 'done' });
    h.setCollectHook(input => input.target ? snapshot({ ...base, target: null, selectionReset: true, diagnostics: ['Выбранный change найден в архиве; выбор сброшен.'] }) : base);
    await h.bb.storage.kv.set('selection:thr_test', { environmentId: 'env_test', target: archived, phase: 'done' });
    h.setOutput('Далее: `$aif-mode sync`, затем `$aif-commit`.');
    const view = await live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items[0].command, '$aif-mode sync'); assert.equal(view.items[0].available, true);
    assert(!view.items.some((item: any) => item.id === 'aif-commit'));
    const selected = await h.bb.storage.kv.get<any>('selection:thr_test');
    assert.equal(selected.target, ''); assert.equal(selected.newTask, true);
    const shown = await live.behavior.runCli(['show', '--thread', 'thr_test', '--target', archived, '--phase', 'done']);
    assert.equal(shown.exitCode, 0); assert(!shown.stdout.includes(archived));
    live = (await live.lifecycle.reload(plugin)).harness;
    const status = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(status.profile, 'aifhub-openspec'); assert.equal(status.target, null); assert.equal(status.phase, 'done');
    const fresh = await live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    await assert.rejects(live.behavior.callRpc('runSuggestion', suggestionInput(fresh, 'aif-commit')));
    assert.equal(h.sends, 0);
    const synced = await live.behavior.callRpc('runSuggestion', suggestionInput(fresh, 'aif-mode')) as any;
    assert.equal(synced.sent, false); assert.equal(synced.command, '$aif-mode sync');
    assert.equal(h.sends, 0);
    assert.equal(live.inspection.sdk.callsTo('threads.send').length, 0);
  } finally { await live.lifecycle.dispose(); }
});

test('deleted AI Factory plans clear selection via status while non-plan and invalid targets stay invalid', async () => {
  const f = await fixture();
  const h = await setup();
  const live = h.harness;
  try {
    await f.write('.ai-factory/plans/other.md', '# Other\n## Tasks\n- [ ] Work\n');
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_test', projectId: 'proj_test', path: f.root, hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' },
    }) as any);
    h.setCollectHook(input => collectSnapshot(input));

    for (const deletedTarget of ['.ai-factory/FIX_PLAN.md', '.ai-factory/PLAN.md', '.ai-factory/plans/deleted.md']) {
      await h.bb.storage.kv.set('selection:thr_test', { environmentId: 'env_test', target: deletedTarget, phase: 'plan' });
      const recovered = await live.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
      assert.equal(recovered.profile, 'upstream', deletedTarget);
      assert.equal(recovered.selectionReset, true, deletedTarget);
      assert.equal(recovered.target, null, deletedTarget);
      assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, '', deletedTarget);
    }

    await f.write('README.md', '# Readme\n');
    for (const invalidTarget of ['README.md', '../secret.md']) {
      const invalid = await live.behavior.callRpc('status', { threadId: 'thr_test', target: invalidTarget, force: true }) as any;
      assert.equal(invalid.profile, 'invalid', invalidTarget);
      assert(!invalid.selectionReset, invalidTarget);
    }

    const toolJson = (res: any) => JSON.parse(typeof res === 'string' ? res : res.content[0].text);

    // Scout/research reports passed to aif_chat_status reset selection cleanly without invalidating the project.
    await f.write('.ai-factory/scout/seo-2026/report.md', '# Scout report\n');
    const scoutTool = toolJson(await live.behavior.callAgentTool('aif_chat_status', {
      target: '.ai-factory/scout/seo-2026/report.md', phase: 'explore',
    }, { threadId: 'thr_test', projectId: 'proj_test' } as any));
    assert.equal(scoutTool.profile, 'upstream');
    assert.equal(scoutTool.target, null);
    assert(scoutTool.previewDirective.includes('::aif-chat{'));
    assert(!scoutTool.previewDirective.includes('scout'));
    assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, '');

    // Arbitrary non-plan targets passed to aif_chat_status never poison thread selection or emit a broken card.
    const badTool = toolJson(await live.behavior.callAgentTool('aif_chat_status', {
      target: 'README.md', phase: 'explore',
    }, { threadId: 'thr_test', projectId: 'proj_test' } as any));
    assert.equal(badTool.profile, 'invalid');
    assert.equal(badTool.previewDirective, '');
    assert(badTool.diagnostics.some((d: string) => d.includes('target')));
    assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, '');

    // resetSelection RPC clears a previously saved broken selection.
    await h.bb.storage.kv.set('selection:thr_test', { environmentId: 'env_test', target: 'README.md', phase: 'explore' });
    const resetResult = await live.behavior.callRpc('resetSelection', { threadId: 'thr_test' }) as any;
    assert.deepEqual(resetResult, { reset: true });
    assert.equal(await h.bb.storage.kv.get<any>('selection:thr_test'), undefined);
  } finally {
    await live.lifecycle.dispose();
    await f.cleanup();
  }
});

test('mark-verified writes only the selected completed basic plan and never starts an agent', async () => {
  const h = await setup(); try {
    const target = { path: '.bb/aif-helper/plans/demo.md', title: 'Demo', id: 'demo', kind: 'basic' as const,
      verification: { contentHash: 'a'.repeat(64), verified: false }, tasks: [{ id: '1', title: 'Work', done: false }] };
    h.value = snapshot({ configured: false, profile: 'none', target, candidates: [{ ...target }], skills: [] });
    const args = ['mark-verified', '--thread', 'thr_test', '--target', target.path, '--json'];
    assert.equal((await h.harness.behavior.runCli(args)).exitCode, 1); assert.equal(h.verifiedPlans.length, 0);
    h.value.target!.tasks[0].done = true; h.setPending(1);
    assert.equal((await h.harness.behavior.runCli(args)).exitCode, 1); assert.equal(h.verifiedPlans.length, 0);
    h.setPending(0); h.setActive(true);
    const result = await h.harness.behavior.runCli(args);
    assert.equal(result.exitCode, 0); assert.equal(JSON.parse(result.stdout).verified, true);
    assert.deepEqual(h.verifiedPlans[0], { root: '/project', target: target.path, expectedHash: 'a'.repeat(64) });
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

for (const wrapped of [true, false]) test(`a ${wrapped ? 'wrapped' : 'standalone'} plan is saved only after generation, selects the file and supersedes an earlier inline form`, async () => {
  const h = await setup(); try {
    h.value = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [], phase: 'unknown' });
    const text = '# Ready\n## Tasks\n- [ ] 1. Fix input\n## Проверки\nOffline only.';
    const rows = [{ seq: 1, type: 'client/turn/requested', data: { input: [nativePlanInput('Составить план')] } },
      { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: (wrapped ? '<proposed_plan>\n' : '') + '````aif-plan\n' + text + '\n````' + (wrapped ? '\n</proposed_plan>' : '') } } }];
    h.setEvents(rows); h.setActive(true);
    const oldId = '11111111-1111-4111-8111-111111111111';
    await h.bb.storage.kv.set('inline-card:thr_test', { cardId: oldId, environmentId: 'env_test' });
    const early = await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'plan']);
    assert.equal(early.stdout, ''); assert.equal(h.savedPlans.length, 0);
    assert.equal(await h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text }), null);
    h.setActive(false);
    assert.equal(await h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text: text + 'changed' }), null);
    const saved = await h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text }) as any;
    assert.equal(saved.path, '.bb/aif-helper/plans/saved.md'); assert.equal(h.savedPlans.length, 1);
    assert.equal(h.savedPlans[0].text, text); assert.equal(h.sends, 0);
    assert.deepEqual(await h.harness.behavior.callRpc('cardVisibility', { threadId: 'thr_test', cardId: oldId }), { state: 'superseded' });
    assert.equal((await h.bb.storage.kv.get<any>('selection:thr_test'))!.target, saved.path);
    await h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text });
    assert.equal(h.savedPlans.length, 1);
    const retry = await h.harness.behavior.runCli(['save-plan', '--thread', 'thr_test', '--json']);
    assert.equal(retry.exitCode, 0); assert.equal(JSON.parse(retry.stdout).path, saved.path);
    assert.equal(h.savedPlans.length, 1); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('saving failures keep the proposal intact and retryable without execution', async () => {
  const h = await setup(); try {
    h.value = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
    const text = '# Ready\n## Tasks\n- [ ] Work';
    h.setEvents([{ seq: 1, type: 'client/turn/requested', data: { input: [nativePlanInput('Составить план')] } },
      { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: '<proposed_plan>\n' + text + '\n</proposed_plan>' } } }]);
    h.setSaveFailure(true);
    await assert.rejects(h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text }));
    assert.equal(await h.bb.storage.kv.get('plan-document:thr_test'), undefined); assert.equal(h.sends, 0);
    h.setSaveFailure(false);
    assert(await h.harness.behavior.callRpc('planDocument', { threadId: 'thr_test', text }));
    assert.equal(h.savedPlans.length, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a builtin Plan proposal enables normal execution, binds its contents and preserves accepted context after reload', async () => {
  const h = await setup(); let live = h.harness;
  try {
    h.value = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [], phase: 'unknown' });
    const text = '<proposed_plan>\n# Chat task\n1. Fix input.\n2. Test offline.\nNo push.\n</proposed_plan>\n::aif-chat{phase="plan"}';
    const rows = [{ seq: 1, type: 'client/turn/requested', data: { input: [nativePlanInput('Составить план')] } },
      { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text } } }];
    h.setEvents(rows);
    const view = await live.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan' }) as any;
    assert.equal(view.chatPlan.title, 'Chat task'); assert.equal(view.chatPlan.accepted, false); assert.equal(h.sends, 0);
    assert.equal(view.actions.find((a: any) => a.id === 'basic-implement').label, 'Выполнить предложенный план');
    const input = { ...runInput(view.fingerprint), target: '', phase: 'plan', actionId: 'basic-implement' };
    h.setActive(true); await assert.rejects(live.behavior.callRpc('run', input)); h.setActive(false);
    const result = await live.behavior.callRpc('run', input) as any;
    assert.equal(result.newTask, true);
    const sent = live.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.equal(sent.input[0].text, 'BB AIF Helper: Выполнить предложенный план');
    assert.deepEqual(sent.input[0].mentions, []); assert(!sent.input[0].text.startsWith('/plan'));
    assert.match(sent.input[1].text, /No push/); assert.match(sent.input[1].text, /SHA-256/);
    assert.equal(h.sends, 1);
    h.setEvents([...rows, { seq: 3, type: 'client/turn/requested', data: { input: sent.input } }]);
    live = (await live.lifecycle.reload(plugin)).harness;
    const follow = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(follow.chatPlan.accepted, true); assert.equal(follow.phase, 'implement');
    assert(follow.actions.some((a: any) => a.id === 'basic-verify'));
    assert.equal(follow.target, null); assert.equal(follow.checks.length, 0);
    const done = await live.behavior.callRpc('status', { threadId: 'thr_test', phase: 'done' }) as any;
    assert(done.actions.some((a: any) => a.id === 'basic-explore'));
    await live.behavior.callRpc('run', { ...runInput(done.fingerprint), target: '', phase: 'done', actionId: 'basic-explore', researchTask: 'Next task' });
    const nextTask = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(nextTask.chatPlan, undefined); assert.equal(nextTask.phase, 'explore');
  } finally { await live.lifecycle.dispose(); }
});

test('a proposed chat plan cannot dispatch after a new user request or a changed version', async () => {
  for (const changed of [false, true]) {
    const h = await setup(); try {
      h.value = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
      const request = { seq: 1, type: 'client/turn/requested', data: { input: [nativePlanInput('Составить план')] } };
      const reply = { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: '<proposed_plan>\n# Work\n1. Test.\n</proposed_plan>' } } };
      h.setEvents([request, reply]);
      const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan' }) as any;
      h.setEvents(changed ? [request, { ...reply, seq: 3 }] : [request, reply, { ...request, seq: 3 }]);
      const result = await h.harness.behavior.callRpc('run', { ...runInput(view.fingerprint), target: '', phase: 'plan', actionId: 'basic-implement' }) as { stale?: true };
      assert.equal(result.stale, true);
      assert.equal(h.sends, 0); assert.equal(await h.bb.storage.kv.get('chat-plan:thr_test'), undefined);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('a new exploration releases the completed basic plan only after dispatch and survives reload', async () => {
  const h = await setup(); let live = h.harness;
  try {
    const target = { path: '.bb/aif-helper/plans/finished.md', title: 'Finished', id: 'finished', kind: 'basic' as const,
      tasks: [{ id: '1', title: 'Done', done: true }] };
    h.value = snapshot({ configured: false, profile: 'none', target, candidates: [{ ...target }], skills: [], phase: 'unknown' });
    const view = await live.behavior.callRpc('status', { threadId: 'thr_test', target: target.path, phase: 'done' }) as any;
    assert(view.actions.some((a: any) => a.label === 'Исследовать новую задачу')); assert.equal(h.sends, 0);
    const request = { ...runInput(view.fingerprint), target: target.path, phase: 'done', actionId: 'basic-explore', researchTask: 'Исследовать #16' };
    h.setActive(true); await assert.rejects(live.behavior.callRpc('run', request)); h.setActive(false);
    assert.equal(await h.bb.storage.kv.get('selection:thr_test'), undefined);
    const result = await live.behavior.callRpc('run', request) as any;
    assert.equal(result.newTask, true); assert.equal(h.sends, 1);
    const sent = live.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.match(sent.input[0].text, /Исследовать #16/); assert(!sent.input[1].text.includes(target.path));
    assert.match(sent.input[1].text, /"target":null/);
    const follow = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(follow.target, null); assert.equal(follow.phase, 'explore'); assert.equal(follow.candidates[0].path, target.path);
    assert(follow.actions.some((a: any) => a.id === 'basic-plan')); assert.equal(h.value.target!.tasks[0].done, true);
    live = (await live.lifecycle.reload(plugin)).harness;
    const restored = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(restored.target, null); assert.equal(restored.phase, 'explore'); assert.equal(restored.fingerprint, follow.fingerprint);
    const selected = await live.behavior.callRpc('status', { threadId: 'thr_test', target: target.path }) as any;
    assert.equal(selected.target.path, target.path);
  } finally { await live.lifecycle.dispose(); }
});

test('basic planning enters native Plan with a builtin pill and refinement uses the same mode', async () => {
  for (const refine of [false, true]) {
    const h = await setup(); try {
      const target = refine ? { path: '.bb-aif-helper/plans/demo.md', title: 'Demo', id: 'demo', kind: 'basic' as const, tasks: [{ id: '1', title: 'Work', done: false }] } : null;
      h.value = snapshot({ configured: false, profile: 'none', skills: [], target, candidates: target ? [{ ...target }] : [], phase: 'unknown' });
      const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
      const request = { ...runInput(view.fingerprint), phase: 'unknown', target: target?.path ?? '', actionId: 'basic-plan' };
      await h.harness.behavior.callRpc('run', request);
      const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
      assert.equal(sent.input[0].text, '/plan ' + (refine ? 'Уточнить план' : 'Составить план'));
      assert.deepEqual(sent.input[0].mentions, [{ start: 0, end: 5, resource: {
        kind: 'command', trigger: '/', name: 'plan', source: 'command', origin: 'builtin', label: 'plan', argumentHint: null,
      } }]);
      assert.match(sent.input[1].text, /штатном режиме Plan/);
      assert(!sent.input[1].text.includes('Иначе создай новый')); assert(!sent.input[1].text.includes('aif_chat_status'));
      assert.equal(h.harness.inspection.sdk.callsTo('threads.update').length, 0);
      assert.equal(sent.permissionMode, undefined); assert.equal(h.sends, 1);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('an unsupported Plan provider never falls back to file-writing and leaves dispatch retryable', async () => {
  const h = await setup(); try {
    h.value = snapshot({ configured: false, profile: 'none', skills: [], target: null, candidates: [], phase: 'unknown' });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    const request = { ...runInput(view.fingerprint), phase: 'unknown', target: '', actionId: 'basic-plan' };
    h.setPlanSupported(false);
    await assert.rejects(h.harness.behavior.callRpc('run', request), /не объявляет штатный режим Plan/);
    assert.equal(h.sends, 0);
    assert.equal(await h.bb.storage.kv.get('deliveries:thr_test'), undefined);
    h.setPlanSupported(true); await h.harness.behavior.callRpc('run', request);
    assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('basic exploration requires a bounded description and sends it literally with the read-only prompt', async () => {
  const h = await setup(); try {
    h.value = snapshot({ configured: false, profile: 'none', target: null, candidates: [], skills: [] });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'unknown' }) as any;
    const input = { ...runInput(view.fingerprint), target: '', phase: 'unknown', actionId: 'basic-explore' };
    await assert.rejects(h.harness.behavior.callRpc('run', input), /Опишите/);
    for (const researchTask of ['', ' \n ', 'x'.repeat(4001)]) {
      await assert.rejects(h.harness.behavior.callRpc('run', { ...input, researchTask }));
    }
    await assert.rejects(h.harness.behavior.callRpc('run', { ...input, actionId: 'basic-plan', researchTask: 'Задача' }), /только для кнопки/);
    assert.equal(h.sends, 0);
    const task = 'Исследовать #213\nПроверить `before_or_equal:today` и форму.';
    await h.harness.behavior.callRpc('run', { ...input, researchTask: `  ${task}\n ` });
    const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.equal(sent.input[0].text, `BB AIF Helper: Исследовать задачу\n\nЗадача для исследования:\n${task}`);
    assert.equal(sent.input[0].visibility, undefined);
    assert.equal(sent.input[1].visibility, 'agent-only');
    assert.match(sent.input[1].text, /не меняй код, конфигурацию и планы/);
    assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('basic advancement obeys the last gate and cannot execute without its selected plan', async () => {
  const h = await setup(); try {
    const plan = { path: '.bb-aif-helper/plans/demo.md', title: 'Demo', id: 'demo', kind: 'basic' as const, tasks: [{ id: '1', title: 'Work', done: false }] };
    h.value = snapshot({ configured: false, profile: 'none', phase: 'unknown', skills: [], target: plan, candidates: [{ ...plan }], worktree: { hasUncommitted: true } });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const input = { ...runInput(view.fingerprint), phase: 'unknown', target: plan.path };
    h.setOutput(gateText({ status: 'fail', blocking: true, blockers: [{ id: '1', severity: 'error', summary: 'Blocked.' }], suggested_next: null }));
    for (const actionId of ['basic-implement', 'basic-commit']) {
      await assert.rejects(h.harness.behavior.callRpc('run', { ...input, actionId }));
    }
    h.setOutput(null); h.value.target = null; h.value.candidates = [];
    await assert.rejects(h.harness.behavior.callRpc('run', { ...input, actionId: 'basic-implement' }));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('successful installation releases only the basic UI selection and activates the installed workflow', async () => {
  const h = await setup(); try {
    const plan = { path: '.bb-aif-helper/plans/demo.md', title: 'Demo', id: 'demo', kind: 'basic' as const, tasks: [{ id: '1', title: 'Work', done: false }] };
    h.value = snapshot({ configured: false, profile: 'none', phase: 'unknown', skills: [], target: plan, candidates: [{ ...plan }] });
    await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--target', plan.path]);
    assert(await h.bb.storage.kv.get('selection:thr_test'));
    h.value = snapshot({ phase: 'unknown', target: null, candidates: [] });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(view.profile, 'upstream'); assert(!view.actions.some((a: any) => a.id.startsWith('basic-')));
    assert.equal(await h.bb.storage.kv.get('selection:thr_test'), undefined);
    assert.equal(h.hostInputs.at(-1).target, ''); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('commit after archive rechecks files, active work and the last gate before sending a scoped request', async () => {
  const h = await setup(); try {
    h.value = snapshot({ profile: 'aifhub-openspec', phase: 'done', target: null, candidates: [], worktree: { hasUncommitted: true } });
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'done', force: true }) as any;
    assert.equal(view.actions[0].id, 'commit'); assert.equal(h.sends, 0);
    const input = { ...runInput(view.fingerprint), target: '', phase: 'done', actionId: 'commit' };
    h.setActive(true); await assert.rejects(h.harness.behavior.callRpc('run', input));
    h.setActive(false); h.setPending(1); await assert.rejects(h.harness.behavior.callRpc('run', input)); h.setPending(0);
    h.setOutput(gateText({ status: 'fail', blocking: true, blockers: [{ id: 'security', severity: 'error', summary: 'Blocked.' }],
      suggested_next: { command: '/aif-fix', reason: 'Fix first.' } }));
    await assert.rejects(h.harness.behavior.callRpc('run', input)); assert.equal(h.sends, 0);
    h.setOutput('Sync completed.');
    h.value.worktree.hasUncommitted = false;
    await assert.rejects(h.harness.behavior.callRpc('run', input)); assert.equal(h.sends, 0);
    h.value.worktree.hasUncommitted = true;
    await h.harness.behavior.callRpc('run', input);
    const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.equal(sent.input[0].text, '$aif-commit');
    assert.match(sent.input[1].text, /сохрани несвязанные изменения/); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('stale card returns a normal result without dispatch or delivery state', async () => {
  const h = await setup(); try {
    const result = await h.harness.behavior.callRpc('run', runInput('b'.repeat(64))) as { sent: boolean; stale?: true };
    assert.equal(result.sent, false); assert.equal(result.stale, true); assert.equal(h.sends, 0);
    assert.equal(await h.bb.storage.kv.get('deliveries:thr_test'), undefined);
    const retry = await h.harness.behavior.callRpc('run', runInput()) as { sent: boolean };
    assert.equal(retry.sent, true); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
// Confirmed mechanism: show() (server.ts:219) saves the agent-declared phase into
// the thread selection — aif_chat_status reaches it through the same show()
// (server.ts:358); status() resolves a request phase of 'unknown' from that
// selection (server.ts:149) and mixes the phase into the fingerprint
// (server.ts:205), so a card rendered before the agent's show keeps a fingerprint
// that no longer matches and run/runSuggestion must resolve { sent: false,
// stale: true } instead of throwing an RPC handler error.
test('stale card and suggestion clicks resolve as stale without dispatch', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan');
    const card = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '', phase: 'unknown' }) as any;
    const sug = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal((await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'plan'])).exitCode, 0);
    const ran = await h.harness.behavior.callRpc('run', { ...runInput(card.fingerprint), target: '', phase: 'unknown' }) as any;
    assert.equal(ran.sent, false); assert.equal(ran.stale, true);
    const picked = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(sug)) as any;
    assert.equal(picked.sent, false); assert.equal(picked.stale, true);
    assert.equal(h.sends, 0);
    assert.equal(await h.bb.storage.kv.get('deliveries:thr_test'), undefined);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('active work or pending questions prevent a second workflow launch', async () => {
  const h = await setup(); try {
    h.setActive(true); await assert.rejects(h.harness.behavior.callRpc('run', runInput()));
    h.setActive(false); h.setPending(2);
    const status = await h.harness.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(status.threadState, 'awaiting_input'); assert.equal(status.pendingQuestions, 2);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput())); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('plain exploration confirmation suppresses a new card and blocks both dispatch paths until the next user turn', async () => {
  const h = await setup(); try {
    const text = 'Предлагаю исследовать ограничения формы и сервера. Подтверждаете такой объём?\nПосле исследования — $aif-plan.';
    h.setOutput(text);
    const question = { seq: 10, type: 'item/completed', data: { item: { type: 'agentMessage', text } } };
    h.setEvents([question]);
    const value = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'explore' }) as any;
    assert.equal(value.pendingConfirmation, true); assert.equal(value.pendingQuestions, 0); assert.equal(value.threadState, 'awaiting_input');
    const show = await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'explore', '--json']);
    assert.equal(JSON.parse(show.stdout!).previewDirective, '');
    await assert.rejects(h.harness.behavior.callRpc('run', runInput()), /подтверждения/);
    const suggestion = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(suggestion.threadState, 'awaiting_input');
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', { threadId: 'thr_test', sourceKey: suggestion.sourceKey,
      fingerprint: suggestion.fingerprint, commandId: 'aif-plan', requestId: randomUUID() }), /подтверждения/);
    assert.equal(h.sends, 0);
    // Clearing the wait does not approve or execute anything by itself.
    h.setEvents([{ seq: 11, type: 'client/turn/requested', data: { input: [{ type: 'text', text: 'Нет, изменим объём.' }] } }, question]);
    const answered = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'explore' }) as any;
    assert.equal(answered.pendingConfirmation, false); assert.equal(answered.threadState, 'idle'); assert.equal(h.sends, 0);
    const shown = await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'explore']);
    assert.match(shown.stdout!, /^::aif-chat/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('confirmation is checked during dispatch even when a card was loaded before the question', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test' });
    h.setEvents([{ seq: 5, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Жду подтверждения.' } } }]);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput()), /подтверждения/);
    h.setEventsFailure(true);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput()), /проверить ожидание подтверждения/);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a confirmation appearing during the rest of the fresh status read still prevents dispatch', async () => {
  const h = await setup(); try {
    let reads = 0;
    h.setEventsHook(() => {
      if (++reads === 2) h.setEvents([{ seq: 8, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Подтверждаете такой объём?' } } }]);
    });
    await assert.rejects(h.harness.behavior.callRpc('run', runInput()), /подтверждения/);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('concurrent duplicate clicks and request replay do not dispatch twice', async () => {
  const h = await setup(); try {
    const input = runInput();
    await Promise.all([h.harness.behavior.callRpc('run', input), h.harness.behavior.callRpc('run', input)]);
    assert.equal(h.sends, 1);
    await assert.rejects(h.harness.behavior.callRpc('run', runInput())); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('uncertain send is persisted and not retried with another request id', async () => {
  const h = await setup(); try {
    h.setFailure(true); await assert.rejects(h.harness.behavior.callRpc('run', runInput()));
    h.setFailure(false); await assert.rejects(h.harness.behavior.callRpc('run', runInput())); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('foreign action ids and malformed input cannot execute a command', async () => {
  const h = await setup(); try {
    await assert.rejects(h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'shell-rm' }));
    await assert.rejects(h.harness.behavior.callRpc('run', { ...runInput(), command: 'arbitrary' })); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('CLI show returns directive, rejects unknown options, and performs no writes to project', async () => {
  const h = await setup(); try {
    const result = await h.harness.behavior.runCli(['show', '--thread', 'thr_test', '--phase', 'plan']);
    assert.equal(result.exitCode, 0); assert.match(result.stdout ?? '', /^::aif-chat\{/); assert.equal(h.sends, 0);
    assert.equal((await h.harness.behavior.runCli(['status', '--thread', 'thr_test', '--execute'])).exitCode, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('directive attributes are quoted rather than interpreted as markup', () => {
  assert.match(cardDirective({ target: 'a"b.md', phase: 'plan' }), /target="a\\"b.md"/);
});
test('disabled plugin rejects status before touching host data', async () => {
  const h = await setup(); try {
    await h.harness.behavior.setSettings({ enabled: false });
    await assert.rejects(h.harness.behavior.callRpc('status', { threadId: 'thr_test' }));
    assert.equal(h.harness.experimental_hostRpcCalls.length, 0); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('update button sends a maintenance request to the current thread without running an updater in the plugin', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'update-factory' });
    assert.equal(h.sends, 1);
    const calls = h.harness.inspection.sdk.callsTo('threads.send');
    assert.match(JSON.stringify(calls[0]), /npm install -g ai-factory@latest/);
    assert.match(JSON.stringify(calls[0]), /thr_test/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('extension update dispatch uses the supported command and includes ordered core prerequisites privately', async () => {
  const h = await setup(); try {
    h.value.extensions = [{ name: 'aifhub-extension', recordedVersion: '1.7.1', installedVersion: '1.7.1', source: 'local', state: 'present', contributions: [] }];
    h.value.profile = 'invalid';
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'update-extensions' });
    const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.equal(sent.input[0].text, 'ai-factory extension update');
    assert.equal(sent.input[1].visibility, 'agent-only');
    assert.match(sent.input[1].text, /npm install -g ai-factory@latest/);
    assert.match(sent.input[1].text, /3\. Расширения после AI Factory/);
    assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

function suggestionInput(view: any, commandId = 'aif-plan') {
  return { threadId: 'thr_test', sourceKey: view.sourceKey, fingerprint: view.fingerprint, commandId, requestId: randomUUID() };
}

const improveQuestion = 'Для `demo` подготовлен diff уточнения задач.\n**Применить этот diff к `design.md` и `tasks.md`?**\nПлан и код сохранены. После применения доступен `$aif-implement`.';

test('OpenSpec without a SessionBrief returns JSON-safe status and suggestions without an undefined field', async () => {
  const h = await setup(); try {
    h.value = snapshot({ profile: 'aifhub-openspec', target: { path: 'openspec/changes/demo/tasks.md', id: 'demo', title: 'Demo', kind: 'openspec',
      tasks: [{ id: '1', title: 'Work', done: false }] } });
    const status = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan' }) as any;
    assert.equal(Object.hasOwn(status, 'sessionBrief'), false);
    assert.equal(status.pendingConfirmation, false);
    h.setOutput('$aif-improve demo');
    const suggestions = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(suggestions.items[0].available, true); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a stale SessionBrief survives reload and offers scoped CLI recovery without allowing implementation', async () => {
  const h = await setup(); let live = h.harness;
  try {
    h.value.profile = 'aifhub-openspec'; h.value.target!.kind = 'openspec';
    h.value.extensions = [{ name: 'aifhub-extension', installedVersion: '1.8.1', recordedVersion: '1.8.1', source: 'local', state: 'present', contributions: [], commands: ['aifhub-session-brief'] }];
    const stale = 'Задача заблокирована: **SessionBrief: stale**.\n`/aif-mode sync --change demo`\n`ai-factory aifhub-session-brief compile --change demo --json`\nПовторный `$aif-implement`.';
    h.setOutput(stale);
    h.setEvents([{ seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: stale } } }]);
    const status = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(status.sessionBrief.status, 'stale');
    assert.equal(status.actions.find((a: any) => a.id === 'implement').available, false);
    await assert.rejects(live.behavior.callRpc('run', { ...runInput(status.fingerprint), phase: 'unknown', actionId: 'implement' }), /SessionBrief/);
    const view = await live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items.find((a: any) => a.id === 'aif-mode').command, '$aif-mode sync --change demo');
    assert.equal(view.items.find((a: any) => a.id === 'aif-implement').available, false);
    const compile = view.items.find((a: any) => a.id === 'aif-session-brief');
    assert.equal(compile.available, true); assert(!compile.command.startsWith('$'));
    await live.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-session-brief'));
    const sent = live.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.deepEqual(sent.input, [{ type: 'text', text: 'ai-factory aifhub-session-brief compile --change demo --json', mentions: [] }]);
    h.setOutput('Команда завершилась с кодом 0.'); h.setEvents([]);
    live = (await live.lifecycle.reload(plugin)).harness;
    const persisted = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(persisted.sessionBrief.status, 'stale');
    h.setEvents([{ seq: 3, type: 'client/turn/requested', data: { input: [{ type: 'text', text: 'ai-factory aifhub-session-brief status --change demo --json' }] } },
      { seq: 4, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'SessionBrief demo пересобран; повторная проверка подтвердила valid, без stale/blocker причин.' } } }]);
    const restored = await live.behavior.callRpc('status', { threadId: 'thr_test' }) as any;
    assert.equal(restored.sessionBrief.status, 'valid');
    assert.equal(restored.actions.find((a: any) => a.id === 'implement').available, true);
    assert.equal(h.sends, 1);
  } finally { await live.lifecycle.dispose(); }
});

test('valid SessionBrief with stale generated rules offers the exact scoped sync before implementation', async () => {
  const h = await setup();
  const live = h.harness;
  try {
    h.value.profile = 'aifhub-openspec';
    h.value.target!.kind = 'openspec';
    h.value.extensions = [{ name: 'aifhub-extension', installedVersion: '1.8.1', recordedVersion: '1.8.1',
      source: 'local', state: 'present', contributions: [], commands: ['aifhub-mode'] }];
    const command = 'ai-factory aifhub-mode sync --change demo --json';
    const text = 'SessionBrief: valid. Проверка отметила правила change и merged как `stale-generated-rules`.\n'
      + 'Следующий шаг — отдельная синхронизация правил.\n```powershell\n' + command + '\n```\n'
      + 'После синхронизации повторить `$aif-implement demo`.';
    const report = { seq: 10, type: 'item/completed', data: { item: { type: 'agentMessage', text } } };
    h.setEvents([report]);
    h.setOutput(text);
    const read = () => live.behavior.callRpc('status', { threadId: 'thr_test', phase: 'implement' }) as Promise<typeof h.value>;
    const current = await read();
    assert.equal(current.sessionBrief?.status, 'valid');
    assert.equal(current.actions[0].id, 'rules-sync');
    assert.equal(current.actions[0].command, command);
    assert.equal(current.actions[0].available, true);
    assert.equal(current.actions.find(a => a.id === 'implement')?.available, false);
    const view = await live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items.find((a: any) => a.id === 'aif-implement').available, false);
    await assert.rejects(live.behavior.callRpc('run', { ...runInput(current.fingerprint), phase: 'implement', actionId: 'implement' }), /синхронизируйте правила/);
    assert.equal(h.sends, 0);
    await live.behavior.callRpc('run', { ...runInput(current.fingerprint), phase: 'implement', actionId: 'rules-sync' });
    const sent = (live.inspection.sdk.callsTo('threads.send')[0][0] as any).input;
    assert.deepEqual(sent.filter((item: any) => item.visibility !== 'agent-only'), [{ type: 'text', text: command, mentions: [] }]);
    assert.match(sent[1].text, /только для выбранного change/);
    h.setEvents([{ seq: 12, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Правила change demo синхронизированы.' } } }, report]);
    const synced = await read();
    assert(!synced.actions.some(a => a.id === 'rules-sync'));
    assert.equal(synced.actions.find(a => a.id === 'implement')?.available, true);
    assert.equal(h.sends, 1);
  } finally { await live.lifecycle.dispose(); }
});

test('SessionBrief CLI suggestions reject a different change and missing extension command', async () => {
  const h = await setup(); try {
    h.value.profile = 'aifhub-openspec'; h.value.target!.kind = 'openspec';
    h.setOutput('`ai-factory aifhub-session-brief compile --change other --json`');
    const other = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(other.items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(other, 'aif-session-brief')));
    h.setOutput('`ai-factory aifhub-session-brief compile --change demo --json`');
    const missing = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(missing.items[0].available, false); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('gate writer is offered before verify and dispatches the exact CLI once without claiming evidence', async () => {
  for (const from of ['<rules-output.md>', '".bb/chats/rules output.md"']) {
    const h = await setup(); try {
      h.value.profile = 'aifhub-openspec'; h.value.target!.kind = 'openspec';
      h.value.extensions = [{ name: 'aifhub-extension', installedVersion: '1.8.1', recordedVersion: '1.8.1', state: 'present', source: 'local', contributions: [], commands: ['aifhub-write-gate-evidence'] }];
      h.value.skills.push('aif-verify');
      const command = 'ai-factory aifhub-write-gate-evidence --change demo --gate rules --from ' + from;
      h.setOutput('Сохраните результат writer, затем `$aif-verify demo`:\n```text\n' + command + '\n```');
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      assert.deepEqual(view.items.map((i: any) => i.id), ['aif-gate-evidence', 'aif-verify']);
      const writer = view.items[0];
      assert.equal(writer.available, true); assert.equal(writer.command, command);
      assert.equal(writer.label.includes('уточнить файл'), from.startsWith('<')); assert.equal(h.sends, 0);
      const input = suggestionInput(view, 'aif-gate-evidence');
      await Promise.all([h.harness.behavior.callRpc('runSuggestion', input), h.harness.behavior.callRpc('runSuggestion', input)]);
      assert.equal(h.sends, 1);
      assert.deepEqual((h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any).input,
        [{ type: 'text', text: command, mentions: [] }]);
      assert.deepEqual((await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any).items.map((i: any) => i.id), ['aif-verify']);
      assert(h.value.checks.every(c => c.state !== 'reported-pass'));
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('gate writer requires the installed command, exact selected change and a current idle request', async () => {
  const h = await setup(); try {
    h.value.profile = 'aifhub-openspec'; h.value.target!.kind = 'openspec';
    const command = 'ai-factory aifhub-write-gate-evidence --change demo --gate rules --from out.md';
    h.setOutput('`' + command + '`');
    const read = () => h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as Promise<any>;
    const missing = await read(); assert.equal(missing.items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(missing, 'aif-gate-evidence')));
    h.value.extensions = [{ name: 'aifhub-extension', installedVersion: '1.8.1', recordedVersion: '1.8.1', state: 'present', source: 'local', contributions: [], commands: ['aifhub-write-gate-evidence'] }];
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    h.setOutput('`' + command.replace('--change demo', '--change other') + '`');
    const other = await read(); assert.equal(other.items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(other, 'aif-gate-evidence')));
    h.setOutput('`' + command + '`'); const ready = await read(); assert.equal(ready.items[0].available, true);
    h.setActive(true);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(ready, 'aif-gate-evidence')));
    h.setActive(false); h.setOutput('Новый ответ без команды.');
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', suggestionInput(ready, 'aif-gate-evidence')) as { stale?: true }).stale, true);
    h.setOutput('`$aif-gate-evidence`'); assert.equal((await read()).items[0].available, false);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

function improveEvents(seq = 1, text = improveQuestion, launch = '/aif-improve demo') {
  return [{ seq, type: 'client/turn/requested', data: { input: [{ type: 'text', text: launch }] } },
    { seq: seq + 1, type: 'item/completed', data: { item: { type: 'agentMessage', text } } }];
}

test('improve apply-all is explicit confirmation of one proposal, not a rerun or implementation', async () => {
  const h = await setup(); try {
    h.setOutput(improveQuestion); h.setEvents(improveEvents());
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const approval = view.items.find((item: any) => item.id === 'apply-improvements');
    assert.equal(approval.label, 'Применить всё'); assert.equal(approval.available, true);
    assert.equal(view.threadState, 'awaiting_input'); assert.equal(h.sends, 0);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-implement')), /подтверждения/);
    const input = suggestionInput(view, 'apply-improvements');
    await Promise.all([h.harness.behavior.callRpc('runSuggestion', input), h.harness.behavior.callRpc('runSuggestion', input)]);
    assert.equal(h.sends, 1);
    const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.deepEqual(sent.input, [{ type: 'text', text: approval.command, mentions: [] }]);
    assert.match(sent.input[0].text, /выполнение плана не запускать/);
    const after = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert(!after.items.some((item: any) => item.id === 'apply-improvements'));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('apply-all rejects changed files, answered questions and identical text from a later improve turn', async () => {
  const h = await setup(); try {
    h.setOutput(improveQuestion); h.setEvents(improveEvents());
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const input = suggestionInput(view, 'apply-improvements');
    h.value.fingerprint = 'b'.repeat(64);
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', input) as { stale?: true }).stale, true);
    h.value.fingerprint = 'a'.repeat(64);
    h.setEvents(improveEvents(10));
    const newer = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.notEqual(newer.sourceKey, view.sourceKey);
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', input) as { stale?: true }).stale, true);
    h.setEvents([...improveEvents(10), { seq: 12, type: 'client/turn/requested', data: { input: [{ type: 'text', text: 'Не применять' }] } }]);
    const answered = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert(!answered.items.some((item: any) => item.id === 'apply-improvements')); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('apply-all preserves native questions, busy, missing skill and unknown-history guards', async () => {
  const h = await setup(); try {
    h.setOutput(improveQuestion); h.setEvents(improveEvents());
    const read = () => h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as Promise<any>;
    const first = await read();
    h.setPending(1);
    assert.equal((await read()).items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(first, 'apply-improvements')));
    h.setPending(0); h.setActive(true); assert.equal((await read()).items[0].available, false);
    h.setActive(false); h.setQueued(1); assert.equal((await read()).items[0].available, false);
    h.setQueued(0); h.value.skills = h.value.skills.filter(skill => skill !== 'aif-improve');
    const missing = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(missing, 'apply-improvements')));
    h.setEventsFailure(true); assert(!(await read()).items.some((item: any) => item.id === 'apply-improvements'));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('no commands in the last answer means no suggestions or host scans', async () => {
  const h = await setup(); try {
    h.setOutput('Completed.');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(view.items, []); assert.equal(h.harness.experimental_hostRpcCalls.length, 0); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('two last-answer commands are suggested; individual dismissal survives reload and resets for a new answer', async () => {
  const h = await setup(); let live = h.harness; try {
    h.value = { ...h.value, skills: [...h.value.skills, 'aif-architecture', 'aif-roadmap'] };
    h.setOutput('Далее `$aif-architecture`, затем `$aif-roadmap`.');
    const read = () => live.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as Promise<any>;
    const before = await read(); assert.deepEqual(before.items.map((i: any) => i.command), ['$aif-architecture', '$aif-roadmap']);
    assert(before.items.every((i: any) => i.available));
    const dismiss = { threadId: 'thr_test', sourceKey: before.sourceKey, commandId: 'aif-architecture' };
    await h.harness.behavior.callRpc('dismissSuggestion', dismiss);
    await h.harness.behavior.callRpc('dismissSuggestion', dismiss); // idempotent, no dispatch
    live = (await live.lifecycle.reload(plugin)).harness;
    assert.deepEqual((await read()).items.map((i: any) => i.id), ['aif-roadmap']); assert.equal(h.sends, 0);
    h.setOutput('Новый ответ: `$aif-architecture`, затем `$aif-roadmap`.');
    assert.equal((await read()).items.length, 2);
  } finally { await live.lifecycle.dispose(); }
});
test('suggestion check returns the command and dispatch data without sending or hiding the chip', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan full #177; unrelated shell text; $aif-explore');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const input = suggestionInput(view);
    const results = await Promise.all([h.harness.behavior.callRpc('runSuggestion', input), h.harness.behavior.callRpc('runSuggestion', input)]) as any[];
    for (const result of results) {
      assert.equal(result.sent, false); assert.equal(result.command, '$aif-plan full #177');
      assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-plan');
      assert.equal(result.data.sourceKey, view.sourceKey); assert.equal(result.data.fingerprint, view.fingerprint);
      assert.equal(result.data.gate, null);
    }
    assert.equal(h.sends, 0);
    assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
    assert.equal(await h.bb.storage.kv.get('deliveries:thr_test'), undefined);
    const after = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(after.items.map((i: any) => i.id), ['aif-plan', 'aif-explore']);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('Markdown invocation arguments reach the composer verbatim with no delimiters or hidden prompt', async () => {
  for (const runtime of ['codex-app', 'claude']) {
    const h = await setup(); try {
      h.value.runtime = runtime;
      h.setOutput('Далее `/aif-plan full "@.ai-factory/plans/my plan.md" #177`, затем `/aif-review`.');
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      const command = (runtime === 'claude' ? '/' : '$') + 'aif-plan full "@.ai-factory/plans/my plan.md" #177';
      assert.equal(view.items[0].command, command);
      const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)) as any;
      assert.equal(result.sent, false); assert.equal(result.command, command);
      assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-plan');
      assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('a scoped fenced recommendation is offered and drafts only its command after the fix reply', async () => {
  for (const runtime of ['codex-app', 'claude']) {
    const h = await setup(); try {
      h.value.runtime = runtime;
      const command = (runtime === 'claude' ? '/' : '$') + 'aif-implement 71-schedule-templates';
      h.setOutput('Прогресс остаётся 10/15. Теперь можно вернуться к задаче 3.3:\n\n```text\n' + command + '\n```\n\n::aif-chat{phase="fix"}');
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      assert.deepEqual(view.items.map((item: any) => item.command), [command]);
      assert.equal(view.items[0].available, true); assert.equal(h.sends, 0);
      const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-implement')) as any;
      assert.equal(result.sent, false); assert.equal(result.command, command);
      assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-implement');
      assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
      assert.deepEqual((await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any).items.map((item: any) => item.command), [command]);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('prefix-free code recommendations become runtime-correct suggestions without extra prompt text', async () => {
  for (const runtime of ['codex-app', 'claude']) {
    const h = await setup(); try {
      h.value.runtime = runtime;
      h.setOutput('Задача заблокирована. Следующий шаг — `aif-fix 71-schedule-templates`. Коммит и push не выполнялись.\n\n::aif-chat{phase="implement"}');
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      const command = (runtime === 'claude' ? '/' : '$') + 'aif-fix 71-schedule-templates';
      assert.deepEqual(view.items.map((item: any) => item.command), [command]);
      assert.equal(view.items[0].available, true); assert.equal(h.sends, 0);
      const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-fix')) as any;
      assert.equal(result.sent, false); assert.equal(result.command, command);
      assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-fix');
      assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
      assert.deepEqual((await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any).items.map((item: any) => item.command), [command]);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('slash finalization commands become runtime-correct suggestions and keep the sync subcommand', async () => {
  for (const runtime of ['codex-app', 'claude']) {
    const h = await setup(); try {
      h.value.runtime = runtime;
      h.setOutput('Следующие отдельные шаги: `/aif-mode sync`, затем `/aif-commit`. Commit, push и deploy не выполнялись.');
      const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      const prefix = runtime === 'codex-app' ? '$' : '/';
      assert.deepEqual(view.items.map((i: any) => i.command), [prefix + 'aif-mode sync', prefix + 'aif-commit']);
      assert(view.items.every((i: any) => i.available)); assert.equal(h.sends, 0);
      const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-mode')) as any;
      assert.equal(result.sent, false); assert.equal(result.command, prefix + 'aif-mode sync');
      assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-mode');
      assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
      const after = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      assert.deepEqual(after.items.map((i: any) => i.id), ['aif-mode', 'aif-commit']);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('a blocking gate also blocks a slash prose commit while keeping fix available', async () => {
  const h = await setup(); try {
    h.setOutput('/aif-commit\n' + gateText({ status: 'fail', blocking: true,
      blockers: [{ id: 'verify-1', severity: 'error', summary: 'Incomplete implementation.' }],
      suggested_next: { command: '/aif-fix', reason: 'Resolve findings.' } }));
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items.find((i: any) => i.id === 'aif-commit').available, false);
    assert.equal(view.items.find((i: any) => i.id === 'aif-fix').available, true);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('stale answers, changed files, hidden suggestions and missing skills cannot dispatch', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    h.setOutput('$aif-explore');
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)) as { stale?: true }).stale, true);
    h.setOutput('$aif-plan'); h.value = { ...h.value, fingerprint: 'b'.repeat(64) };
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)) as { stale?: true }).stale, true);
    const fresh = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    await h.harness.behavior.callRpc('dismissSuggestion', { threadId: 'thr_test', sourceKey: fresh.sourceKey, commandId: 'aif-plan' });
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(fresh)));
    h.setOutput('Next $aif-missing');
    const missing = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(missing.items, []);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(missing, 'aif-missing'))); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('busy, pending and queued work block suggestion sends while dismissal stays available', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan $aif-explore');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    h.setActive(true); await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)));
    await h.harness.behavior.callRpc('dismissSuggestion', { threadId: 'thr_test', sourceKey: view.sourceKey, commandId: 'aif-explore' });
    h.setActive(false); h.setPending(1); await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)));
    h.setPending(0); h.setQueued(1); await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('an uncertain workflow send blocks suggestion checks and workflow retries', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    h.setFailure(true); await assert.rejects(h.harness.behavior.callRpc('run', runInput()));
    h.setFailure(false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)));
    await assert.rejects(h.harness.behavior.callRpc('run', runInput())); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('a last answer changing during project inspection cannot dispatch an old command', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-plan');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    let reads = 0;
    h.harness.sdk.stub('threads.output', async () => ({ output: ++reads === 1 ? '$aif-plan' : '$aif-explore' }));
    assert.equal((await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view)) as { stale?: true }).stale, true);
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

const gateText = (patch: object = {}) => '```aif-gate-result\n' + JSON.stringify({ schema_version: 1, gate: 'verify', status: 'warn', blocking: false, blockers: [], affected_files: ['src/demo.ts'], suggested_next: { command: '/aif-commit', reason: 'Only non-blocking warnings remain.' }, ...patch }) + '\n```';

test('security dollar fix is offered without invalidating FAIL or enabling a commit bypass', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-commit\n' + gateText({ gate: 'security', status: 'fail', blocking: true,
      blockers: [{ id: 'security-dev-dependency-advisories', severity: 'error', file: 'package-lock.json', summary: 'Development dependency advisories remain.' }],
      suggested_next: { command: '$aif-fix', reason: 'Address advisories separately.' } }));
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gateError, null); assert.equal(view.gate.blocking, true);
    assert.equal(view.items.find((i: any) => i.id === 'aif-fix').available, true);
    assert.equal(view.items.find((i: any) => i.id === 'aif-commit').available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-fix')) as any;
    assert.equal(result.sent, false); assert.equal(result.command, '$aif-fix Address advisories separately.');
    assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.gate.gate, 'security');
    assert.equal(result.data.gate.blockers[0].summary, 'Development dependency advisories remain.');
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('rules PASS with explanation and no command is accepted by suggestions RPC without dispatch', async () => {
  const h = await setup(); try {
    h.setOutput(gateText({ gate: 'rules', status: 'pass', suggested_next: { command: null, reason: 'No explicit rule violations or rule updates required.' } }));
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gateError, null); assert.equal(view.gate.status, 'pass');
    assert.equal(view.gate.suggested_next.command, null); assert.deepEqual(view.items, []); assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('structured gate next step becomes a runtime-correct suggestion carrying the gate as data', async () => {
  const h = await setup(); try {
    h.setOutput(gateText());
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gate.status, 'warn'); assert.equal(view.gate.blocking, false); assert.equal(view.gateError, null);
    assert.equal(view.items[0].command, '$aif-commit'); assert.match(view.items[0].reason, /non-blocking/);
    const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')) as any;
    assert.equal(result.sent, false); assert.equal(result.command, '$aif-commit');
    assert.equal(result.data.source, 'aif-chat'); assert.equal(result.data.commandId, 'aif-commit');
    assert.deepEqual(result.data.gate.affected_files, ['src/demo.ts']);
    assert.match(result.data.gate.suggested_next.reason, /non-blocking warnings/);
    assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('review string blockers survive RPC and block commit while the explicit fix remains runnable', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-commit\n' + gateText({ gate: 'review', status: 'fail', blocking: true,
      blockers: ['R1: TypeScript worker drops effective read_only restrictions from claim responses.',
        'R2: Deleted review target with preserved head is accepted by worker policy guard.'],
      suggested_next: { command: '$aif-fix', reason: 'Fix R1 and R2.' } }));
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gateError, null); assert.equal(view.gate.blocking, true);
    assert.deepEqual(view.gate.blockers.map((b: any) => [b.id, b.severity]), [['R1', 'error'], ['R2', 'error']]);
    assert.equal(view.items.find((i: any) => i.id === 'aif-fix').available, true);
    assert.equal(view.items.find((i: any) => i.id === 'aif-commit').available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    assert.equal(h.sends, 0);
    const fixed = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-fix')) as any;
    assert.equal(fixed.sent, false); assert.equal(fixed.command, '$aif-fix Fix R1 and R2.');
    assert.equal(fixed.data.gate.blocking, true);
    assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
    assert.equal((await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any).gate.blockers.length, 2);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('blocking gate disables prose commit and carries the actual problems to the fix owner as data', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-commit\n' + gateText({ status: 'fail', blocking: true, blockers: [{ id: 'verify-1', severity: 'error', summary: 'Required implementation is missing.', file: 'src/demo.ts' }], suggested_next: { command: '/aif-fix', reason: 'Fix the blocking finding.' } }));
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items.find((i: any) => i.id === 'aif-commit').available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    assert.equal(h.sends, 0);
    const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-fix')) as any;
    assert.equal(result.sent, false); assert.equal(result.command, '$aif-fix Fix the blocking finding.');
    assert.equal(result.data.gate.blocking, true);
    assert.equal(result.data.gate.blockers[0].summary, 'Required implementation is missing.');
    const after = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(after.gate.blockers.length, 1); // hiding a command never removes gate findings
  } finally { await h.harness.lifecycle.dispose(); }
});
test('valid nonterminal FAIL exposes a format warning and fix while keeping advancement blocked', async () => {
  const h = await setup(); try {
    h.setOutput('$aif-commit\n' + gateText({ gate: 'review', status: 'fail', blocking: true,
      blockers: [{ id: 'windows-project-path-prefix', severity: 'error', summary: 'Windows path-prefix check fails.' },
        { id: 'worker-failure-aborts-run-burns-attempts', severity: 'error', summary: 'Sibling attempts are consumed.' }],
      suggested_next: { command: '$aif-fix', reason: 'Fix both blockers.' } }) + '\nИтог: две блокирующие находки. `$aif-archive`');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gateError, null); assert(view.gateWarning); assert.equal(view.gate.blockers.length, 2);
    assert.equal(view.items.find((i: any) => i.id === 'aif-fix').available, true);
    assert.equal(view.items.find((i: any) => i.id === 'aif-commit').available, false);
    assert(!view.items.some((i: any) => i.id === 'aif-archive'));
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    assert.equal(h.sends, 0);
    const fixed = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-fix')) as any;
    assert.equal(fixed.sent, false); assert.equal(fixed.command, '$aif-fix Fix both blockers.');
    assert.equal(fixed.data.gate.blocking, true);
    assert.equal(h.sends, 0); assert.equal(h.harness.inspection.sdk.callsTo('threads.send').length, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('nonterminal PASS cannot advance through suggestions or workflow, and trailing commands are ignored', async () => {
  const h = await setup(); try {
    h.value.target!.tasks = h.value.target!.tasks.map(task => ({ ...task, done: true }));
    h.value.actions = workflowActions(h.value);
    h.setOutput('$aif-commit\n' + gateText({ status: 'pass', suggested_next: null }) + '\nActually, /aif-implement');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.gateError, null); assert(view.gateWarning); assert.equal(view.gate.status, 'pass');
    assert.equal(view.items.length, 1); assert.equal(view.items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-commit')));
    await assert.rejects(h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'commit' }));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('gate-only results remain visible without commands; invalid gate blocks a prose bypass', async () => {
  const h = await setup(); try {
    h.setOutput(gateText({ suggested_next: null }));
    const only = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(only.items.length, 0); assert.equal(only.gate.status, 'warn');
    for (const invalid of ['```aif-gate-result\ninvalid\n```',
      gateText({ blockers: [{ id: 'warning', severity: 'warning', summary: 'Advisory note' }] })]) {
      h.setOutput('$aif-commit\n' + invalid);
      const bad = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
      assert(bad.gateError); assert.equal(bad.items[0].available, false);
      await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(bad, 'aif-commit')));
    }
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('slash runtimes retain slash invocation for a structured gate suggestion', async () => {
  const h = await setup(); try {
    h.value = { ...h.value, runtime: 'claude' }; h.setOutput(gateText());
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(view.items[0].command, '/aif-commit');
  } finally { await h.harness.lifecycle.dispose(); }
});
test('uninstalled reply commands are hidden while a gate next step stays visible but unavailable', async () => {
  const h = await setup(); try {
    h.setOutput('Сначала /aif-plan, затем /aif-composer-mode.');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(view.items.map((i: any) => i.id), ['aif-plan']);
    h.setOutput(gateText({ suggested_next: { command: '/aif-rules', reason: 'Check the rules gate.' } }));
    const gated = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.equal(gated.items.length, 1);
    assert.equal(gated.items[0].id, 'aif-rules');
    assert.equal(gated.items[0].available, false);
    await assert.rejects(h.harness.behavior.callRpc('runSuggestion', suggestionInput(gated, 'aif-rules')));
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('plugin-shipped /aif-scout <topic> yields an available chip without being in snapshot.skills', async () => {
  const h = await setup(); try {
    assert(!h.value.skills.includes('aif-scout'));
    h.setOutput('Следующий шаг: /aif-scout ограничения stdio.');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const item = view.items.find((i: any) => i.id === 'aif-scout');
    assert(item, 'aif-scout chip offered');
    assert.equal(item.available, true);
    assert.equal(item.command, '$aif-scout ограничения stdio');
    const result = await h.harness.behavior.callRpc('runSuggestion', suggestionInput(view, 'aif-scout')) as any;
    assert.equal(result.sent, false);
    assert.equal(result.command, '$aif-scout ограничения stdio');
    assert.equal(h.sends, 0);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('a broken project AI Factory config keeps the plugin-shipped scout chip available', async () => {
  const h = await setup(); try {
    h.value = { ...h.value, profile: 'invalid', skills: [] };
    h.setOutput('Следующий шаг: /aif-scout "Node.js compatibility on Windows"');
    const view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    const item = view.items.find((i: any) => i.id === 'aif-scout');
    assert(item, 'aif-scout chip offered');
    assert.equal(item.available, true, item.reason);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('run with actionId scout dispatches /aif-scout or $aif-scout with the user question and requires researchTask', async () => {
  const h = await setup(); try {
    await assert.rejects(h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'scout' }), /Опишите вопрос или тему для внешней разведки/);
    const res = await h.harness.behavior.callRpc('run', {
      ...runInput(),
      actionId: 'scout',
      researchTask: 'Что думают разработчики про SQLite в продакшене?',
    }) as any;
    assert.equal(res.sent, true);
    assert.equal(h.sends, 1);
    const sent = h.harness.inspection.sdk.callsTo('threads.send')[0][0] as any;
    assert.equal(sent.input[0].text, '$aif-scout "Что думают разработчики про SQLite в продакшене?"');
    assert.match(sent.input[1].text, /Вопрос для внешней разведки:/);
  } finally { await h.harness.lifecycle.dispose(); }
});
test('a blocking last-answer gate also stops advancing from a workflow card without blocking re-verification', async () => {
  const h = await setup(); try {
    h.value = { ...h.value, target: { ...h.value.target!, tasks: h.value.target!.tasks.map(t => ({ ...t, done: true })) } };
    h.value.actions = workflowActions(h.value);
    h.setOutput(gateText({ status: 'fail', blocking: true, blockers: [{ id: 'x', severity: 'error', summary: 'Must fix first.' }], suggested_next: { command: '/aif-fix', reason: 'Fix first.' } }));
    await assert.rejects(h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'commit' }));
    assert.equal(h.sends, 0);
    await h.harness.behavior.callRpc('run', { ...runInput(), actionId: 'check-verify' }); assert.equal(h.sends, 1);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a child thread going idle invalidates its own and its parent thread tags', async () => {
  const h = await setup(); try {
    await h.harness.behavior.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'thr_child', parentThreadId: 'thr_test' }), lastAssistantText: null });
    const tags = h.harness.inspection.experimental_rpcInvalidations.flatMap(entry => entry ?? []);
    assert.ok(tags.includes('thread:thr_child'));
    assert.ok(tags.includes('thread:thr_test'));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('readiness skip marks persist per project, overlay status and reject non-skippable steps', async () => {
  const h = await setup();
  try {
    const value = h.value; value.readiness = readinessSteps({ configured: true, contextSkill: true, files: {}, paths: {} }); h.value = value;
    const ci = async () => ((await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true })) as any).readiness.find((r: any) => r.id === 'ci').state;
    assert.equal(await ci(), 'todo');
    assert.deepEqual(await h.harness.behavior.callRpc('setReadinessSkip', { threadId: 'thr_test', stepId: 'ci', skipped: true }), { ok: true });
    assert.equal(await ci(), 'skipped');
    assert.deepEqual(await h.bb.storage.kv.get('readiness-skip:host_test:/project'), ['ci']);
    await h.harness.behavior.callRpc('setReadinessSkip', { threadId: 'thr_test', stepId: 'ci', skipped: false });
    assert.equal(await ci(), 'todo');
    await assert.rejects(h.harness.behavior.callRpc('setReadinessSkip', { threadId: 'thr_test', stepId: 'context', skipped: true }));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('documentation counts as done only after /aif-docs was launched from the readiness block', async () => {
  const h = await setup();
  try {
    const value = snapshot({ phase: 'unknown', target: null, skills: [...snapshot().skills, 'aif-docs'] });
    value.readiness = readinessSteps({ configured: true, contextSkill: true, files: { 'docs/notes.md': true }, paths: {} }); h.value = value;
    const docs = (view: any) => view.readiness.find((r: any) => r.id === 'docs').state;
    const view = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(docs(view), 'todo', 'an existing docs/ folder is not proof of /aif-docs');
    await h.harness.behavior.callRpc('run', { ...runInput(view.fingerprint), phase: 'unknown', target: '', actionId: 'docs-setup' });
    assert.deepEqual(await h.bb.storage.kv.get('readiness-ran:host_test:/project'), ['docs']);
    assert.equal(docs(await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true })), 'done');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('setAifMode invalidates the project tag and the thread tag when a thread is given', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('setAifMode', { projectId: 'proj_test', on: true });
    let tags = h.harness.inspection.experimental_rpcInvalidations.flatMap(entry => entry ?? []);
    assert.ok(tags.includes('project:proj_test'));
    await h.harness.behavior.callRpc('setAifMode', { threadId: 'thr_test', on: false });
    tags = h.harness.inspection.experimental_rpcInvalidations.flatMap(entry => entry ?? []);
    assert.ok(tags.includes('project:proj_test'));
    assert.ok(tags.includes('thread:thr_test'));
  } finally { await h.harness.lifecycle.dispose(); }
});

const tick = () => new Promise(resolve => setTimeout(resolve, 10));
const hostCallsOf = <T extends { method: string }>(calls: T[], method: string) => calls.filter(call => call.method === method);

test('watched status reads share one host watch per root and unwatch when the last read ends', async () => {
  const h = await setup(); try {
    const stopA = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_test' } });
    const stopB = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_test', phase: 'verify' } });
    await tick();
    const watches = hostCallsOf(h.hostCalls, 'watch');
    assert.equal(watches.length, 1);
    assert.deepEqual(watches[0].input, { root: '/project' });
    assert.equal(watches[0].hostId, 'host_test');
    stopA();
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'unwatch').length, 0);
    stopB();
    await tick();
    const unwatches = hostCallsOf(h.hostCalls, 'unwatch');
    assert.equal(unwatches.length, 1);
    assert.deepEqual(unwatches[0].input, { root: '/project' });
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a filesChanged host signal invalidates watching threads and the next status re-collects', async () => {
  const h = await setup(); try {
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan' });
    await tick();
    const collected = h.collections;
    const invalidations = h.harness.inspection.experimental_rpcInvalidations.length;
    await h.harness.behavior.experimental_emitHostSignal('host_test', 'filesChanged', { root: '/project' });
    await tick();
    assert.ok(h.harness.inspection.experimental_rpcInvalidations.slice(invalidations).some(entry => entry?.includes('thread:thr_test')));
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'plan' });
    await tick();
    assert(h.collections > collected);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('watchLost retries the host watch once, then warns and stays unwatched', async () => {
  const h = await setup(); try {
    const stop = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_test' } });
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'watch').length, 1);
    await h.harness.behavior.experimental_emitHostSignal('host_test', 'watchLost', { root: '/project', reason: 'fsnotify died' });
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'watch').length, 2);
    await h.harness.behavior.experimental_emitHostSignal('host_test', 'watchLost', { root: '/project', reason: 'still dead' });
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'watch').length, 2);
    assert.ok(h.harness.inspection.logEntries.some(entry => entry.level === 'warn' && entry.message.includes('watch lost')));
    stop();
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a watch loss long after a successful retry gets its own retry', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const h = await setup(); try {
    const stop = h.harness.behavior.experimental_watchRpc('status', { input: { threadId: 'thr_test' } });
    await tick();
    await h.harness.behavior.experimental_emitHostSignal('host_test', 'watchLost', { root: '/project', reason: 'fsnotify died' });
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'watch').length, 2);
    now += 10 * 60_000;
    await h.harness.behavior.experimental_emitHostSignal('host_test', 'watchLost', { root: '/project', reason: 'died again later' });
    await tick();
    assert.equal(hostCallsOf(h.hostCalls, 'watch').length, 3);
    stop();
  } finally { await h.harness.lifecycle.dispose(); }
});

test('plugin startup migrates cleanly on databases created by the PR #5 strict_runs migration sequence', async () => {
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat'], experimental_hostEntry: true });
  try {
    const db = h.bb.storage.database();
    h.bb.storage.migrate(db, [
      'CREATE TABLE IF NOT EXISTS status_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS local_versions (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS project_modes (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
      'CREATE TABLE strict_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, base_root TEXT NOT NULL, base_sha TEXT NOT NULL, current_package TEXT)',
      'CREATE TABLE strict_run_plan_packages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), value TEXT NOT NULL)',
      'CREATE TABLE strict_run_reviews (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
      'CREATE TABLE strict_run_acceptances (id TEXT PRIMARY KEY, package_id TEXT NOT NULL UNIQUE REFERENCES strict_run_plan_packages(id), review_id TEXT NOT NULL UNIQUE REFERENCES strict_run_reviews(id), value TEXT NOT NULL)',
      'CREATE TABLE strict_run_progress (package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), task_id TEXT NOT NULL, PRIMARY KEY (package_id, task_id))',
      'CREATE TABLE strict_run_change_requests (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
      'ALTER TABLE strict_runs ADD COLUMN host_id TEXT',
      'ALTER TABLE strict_runs ADD COLUMN block_reason TEXT',
      'CREATE TABLE strict_run_baselines (acceptance_id TEXT NOT NULL REFERENCES strict_run_acceptances(id), task_id TEXT NOT NULL, probe TEXT NOT NULL, baseline TEXT NOT NULL, PRIMARY KEY (acceptance_id, task_id))',
      'CREATE TABLE strict_run_leases (key TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), attempt INTEGER NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, reason TEXT, UNIQUE(run_id, attempt))',
      "CREATE UNIQUE INDEX strict_run_active_lease ON strict_run_leases (run_id) WHERE state <> 'revoked'",
    ]);
    await plugin(h.bb);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_modes'").get());
  } finally { await h.harness.lifecycle.dispose(); }
});

test('P1-C2: readBrief enforces root containment', async () => {
  const { readBrief } = await import('../src/workspace/parallel-git.ts');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const outsideDir = await mkdtemp(join(homedir(), '.aif-test-outside-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  await writeFile(outsideFile, 'secret brief');
  try {
    await assert.rejects(readBrief({ path: outsideFile, root: '/project' }), /внутри проекта/);
  } finally {
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test('threads.list paginates past 100 children via offset and logs a warning at the max page cap', async () => {
  const totalChildren = 125;
  let mockChildrenCount = totalChildren;
  const listCalls: Array<{ limit?: number; offset?: number }> = [];
  const makeChild = (i: number) => ({
    ...makeThreadResponse({
      id: `thr_child_${i}`,
      parentThreadId: 'thr_parent',
      projectId: 'proj_test',
      environmentId: `env_child_${i}`,
      status: 'idle',
      title: `Child ${i}`,
      runtime: threadRuntime('idle'),
    }),
    environmentIsWorktree: i === totalChildren - 1,
  }) as any;

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat'],
    experimental_hostEntry: true,
    sdk: {
      threads: {
        get: async ({ threadId }) => makeThreadResponse({
          id: threadId,
          projectId: 'proj_test',
          environmentId: 'env_test',
          status: 'idle',
          runtime: threadRuntime('idle'),
        }),
        list: async (args) => {
          listCalls.push({ limit: args?.limit, offset: args?.offset });
          const offset = args?.offset ?? 0;
          const limit = args?.limit ?? 100;
          const remaining = Math.max(0, mockChildrenCount - offset);
          const count = Math.min(limit, remaining);
          return Array.from({ length: count }, (_, idx) => makeChild(offset + idx));
        },
        events: { list: async () => [] },
        output: async () => ({ output: null }),
        interactions: { list: async () => [] },
      },
      environments: {
        get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any,
      },
      providers: { list: async () => [] },
    },
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'delegation') {
        return {
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: true,
          foreign: null,
          error: null,
        };
      }
      if (method === 'watch' || method === 'unwatch') return { ok: true as const };
      if (method === 'collect') return structuredClone(snapshot());
      throw new Error(`Unexpected host call: ${method}`);
    },
  });
  await plugin(h.bb);
  try {
    const view = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_parent' }) as any;
    assert.equal(view.children.length, 125);
    assert.equal(view.children[124].id, 'thr_child_124');
    assert.equal(view.children[124].worktree, true);
    assert.deepEqual(listCalls, [
      { limit: 100, offset: 0 },
      { limit: 100, offset: 100 },
    ]);

    // When child count reaches >= 20 * 100 pages, stops safely at cap and emits bb.log.warn
    listCalls.length = 0;
    mockChildrenCount = 2500;
    const cappedView = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_parent' }) as any;
    assert.equal(cappedView.children.length, 2000);
    assert.equal(listCalls.length, 20);
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('threads.list pagination limit reached label=delegationView'),
    ));

    // When page 2 fails, page 1 children are preserved with a warning instead of returning an empty list
    mockChildrenCount = totalChildren;
    h.harness.sdk.stub('threads.list', async (args: { limit?: number; offset?: number }) => {
      const offset = args?.offset ?? 0;
      if (offset > 0) throw new Error('transient page 2 error');
      return Array.from({ length: 100 }, (_, idx) => makeChild(idx));
    });
    const partialView = await h.harness.behavior.callRpc('delegation', { threadId: 'thr_parent' }) as any;
    assert.equal(partialView.children.length, 100);
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('threads.list failed on page 1'),
    ));
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('mergeToBase blocks on FAIL gate, stale fingerprint, busy thread, and uses authoritative snapshot branches', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/ready',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.actions = workflowActions(h.value);

    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');
    const getLiveFp = async () => ((await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true })) as any).fingerprint as string;

    // 1. Blocking FAIL gate in latest thread output must refuse merge without calling host
    const fp1 = await getLiveFp();
    h.setOutput(
      '```aif-gate-result\n' +
      JSON.stringify({
        schema_version: 1,
        gate: 'review',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b1', severity: 'error', summary: 'Fix blocker first' }],
        affected_files: ['server.ts'],
        suggested_next: { command: '/aif-fix', reason: 'Fix blocker' },
      }) +
      '\n```',
    );
    const failGateRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: fp1,
      push: true,
    }) as any;
    assert.equal(failGateRes.ok, false);
    assert.equal(failGateRes.merged, false);
    assert.match(failGateRes.error ?? '', /gate/i);
    assert.equal(mergeCalls().length, 0);

    // 2. Clear output (and reset Step 1's durably persisted FAIL), then verify snapshot.checks blocking FAIL still refuses
    h.setOutput('');
    h.bb.storage.database().prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
    const step1CheckoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    await h.bb.storage.kv.delete(`chat-checks-checkout:thr_test:${step1CheckoutHash}`);
    await h.bb.storage.kv.delete(`chat-checks:thr_test:env_test:${step1CheckoutHash}`);
    h.value.checks = [{
      id: 'verify',
      label: 'Verify',
      state: 'fail',
      detail: 'failed',
      path: null,
      required: true,
      chat: {
        seq: 10,
        at: new Date().toISOString(),
        target: '.ai-factory/plans/demo.md',
        result: {
          schema_version: 1,
          gate: 'verify',
          status: 'fail',
          blocking: true,
          blockers: [{ id: 'v1', severity: 'error', summary: 'Verify failed' }],
          affected_files: ['server.ts'],
          suggested_next: { command: '/aif-fix', reason: 'Fix verify' },
        },
        freshness: 'unchanged',
      },
    }];
    const fp2 = await getLiveFp();
    const failCheckRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: fp2,
      push: true,
    }) as any;
    assert.equal(failCheckRes.ok, false);
    assert.match(failCheckRes.error ?? '', /FAIL/);
    assert.equal(mergeCalls().length, 0);

    // 3. Clear checks, make thread active (busy) -> must refuse without calling host
    h.value.checks = [];
    const fp3 = await getLiveFp();
    h.setActive(true);
    const busyRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: fp3,
      push: true,
    }) as any;
    assert.equal(busyRes.ok, false);
    assert.match(busyRes.error ?? '', /выполняется/);
    assert.equal(mergeCalls().length, 0);

    // 4. Thread idle, but mismatched client sourceBranch / stale fingerprint -> must refuse
    h.setActive(false);
    const liveStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const staleBranchRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/wrong-branch',
      baseBranch: 'main',
      fingerprint: liveStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(staleBranchRes.ok, false);
    assert.match(staleBranchRes.error ?? '', /Ветки в карточке устарели/);
    assert.equal(mergeCalls().length, 0);

    const staleFpRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: 'stale-fingerprint',
      push: true,
    } as any) as any;
    assert.equal(staleFpRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 5. Fresh valid state -> calls host with authoritative branches
    const okRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: liveStatus.fingerprint,
      push: true,
    } as any) as any;
    assert.equal(okRes.ok, true, okRes.error ?? undefined);
    assert.equal(okRes.merged, true);
    assert.equal(mergeCalls().length, 1);
    assert.equal((mergeCalls()[0].input as any).sourceBranch, 'feature/ready');
    assert.equal((mergeCalls()[0].input as any).baseBranch, 'main');
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('mergeToBase fails closed on target switching, missing fingerprint, incomplete plan, unavailable check history, and unavailable pendingQuestions', async () => {
  const h = await setup();
  try {
    const baseWorktree = {
      ...h.value.worktree,
      branch: 'feature/ready',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    const makeFailSnap = () => {
      const s = snapshot();
      s.phase = 'done';
      s.target!.path = '.ai-factory/plans/demo.md';
      s.target!.tasks = s.target!.tasks.map(t => ({ ...t, done: true }));
      s.worktree = { ...baseWorktree };
      s.checks = [{
        id: 'verify',
        label: 'Verify',
        state: 'fail',
        detail: 'failed',
        path: null,
        required: true,
        chat: {
          seq: 10,
          at: new Date().toISOString(),
          target: '.ai-factory/plans/demo.md',
          result: {
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: [{ id: 'v1', severity: 'error', summary: 'Verify failed' }],
            affected_files: ['server.ts'],
            suggested_next: { command: '/aif-fix', reason: 'Fix verify' },
          },
          freshness: 'unchanged',
        },
      }];
      s.actions = workflowActions(s);
      return s;
    };
    const makeCleanSnap = (planPath: string, tasksDone: boolean) => {
      const s = snapshot();
      s.phase = tasksDone ? 'done' : 'implement';
      s.target!.path = planPath;
      s.target!.tasks = [
        { id: '1', title: 'Task 1', done: true },
        { id: '2', title: 'Task 2', done: tasksDone },
      ];
      s.worktree = { ...baseWorktree };
      s.checks = [];
      s.actions = workflowActions(s);
      return s;
    };

    const mergeCalls = () => h.hostCalls.filter(c => c.method === 'mergeToBase');

    // 1. Server-selected plan has FAIL; caller tries to switch target to another clean plan without FAIL
    let activeSnap = makeFailSnap();
    h.setCollectHook(input => input.target === '.ai-factory/plans/other.md'
      ? makeCleanSnap('.ai-factory/plans/other.md', true)
      : activeSnap);
    h.setOutput('Обычный ответ без gate-блока.');
    const switchedTargetRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      target: '.ai-factory/plans/other.md',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      push: true,
    }) as any;
    assert.equal(switchedTargetRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 2. Clean completed plan, but missing fingerprint on non-Handoff mergeToBase -> must reject
    activeSnap = makeCleanSnap('.ai-factory/plans/demo.md', true);
    const noFpRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      push: true,
    }) as any;
    assert.equal(noFpRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 3. Incomplete plan (tasks not all done) -> must reject even with matching fingerprint
    activeSnap = makeCleanSnap('.ai-factory/plans/demo.md', false);
    const incompleteStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const incompleteRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: incompleteStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(incompleteRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 4. Clean completed plan, pendingConfirmation succeeds on 1st events.list, but chatChecks fails on 2nd events.list -> must fail closed
    activeSnap = makeCleanSnap('.ai-factory/plans/demo.md', true);
    const cleanStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let eventsCalls = 0;
    h.setEventsHook(() => {
      eventsCalls += 1;
      if (eventsCalls >= 2) throw new Error('chat gate history unavailable');
    });
    const historyErrRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: cleanStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(historyErrRes.ok, false);
    assert.match(historyErrRes.error ?? '', /историю gate/i);
    assert.equal(mergeCalls().length, 0);
    h.setEventsHook(() => {});

    // 5. Clean completed plan, but interactions.list fails (pendingQuestions === null) -> must fail closed
    h.setInteractionsFailure(true);
    const questionsErrRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: cleanStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(questionsErrRes.ok, false);
    assert.match(questionsErrRes.error ?? '', /открытые вопросы/i);
    assert.equal(mergeCalls().length, 0);
    h.setInteractionsFailure(false);

    // 6. No selected plan (`target: null`) + client passes `phase: 'done'` -> MUST still refuse merge
    const ambiguousSnap = snapshot();
    ambiguousSnap.target = null;
    ambiguousSnap.phase = 'unknown';
    ambiguousSnap.candidates = [
      { path: '.ai-factory/plans/a.md', title: 'Plan A', kind: 'full' },
      { path: '.ai-factory/plans/b.md', title: 'Plan B', kind: 'full' },
    ];
    ambiguousSnap.worktree = { ...baseWorktree };
    ambiguousSnap.checks = [];
    ambiguousSnap.actions = workflowActions(ambiguousSnap);
    activeSnap = ambiguousSnap;
    const ambigStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', phase: 'done', force: true }) as any;
    const ambigMergeRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      phase: 'done',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: ambigStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(ambigMergeRes.ok, false);
    assert.equal(mergeCalls().length, 0);

    // 7. Basic plan with empty `checks: []` but a FAIL gate recorded in chat history -> MUST refuse merge
    const basicSnap = snapshot();
    basicSnap.configured = false;
    basicSnap.profile = 'none';
    basicSnap.phase = 'done';
    basicSnap.target = {
      path: '.bb/aif-helper/plans/basic.md',
      title: 'Basic Plan',
      id: 'basic',
      kind: 'basic',
      tasks: [{ id: '1', title: 'Task 1', done: true }],
    };
    basicSnap.candidates = [{ path: '.bb/aif-helper/plans/basic.md', title: 'Basic Plan', kind: 'basic' }];
    basicSnap.checks = [];
    basicSnap.worktree = { ...baseWorktree };
    basicSnap.actions = workflowActions(basicSnap);
    activeSnap = basicSnap;
    h.setEvents([
      {
        seq: 1,
        type: 'client/turn/requested',
        createdAt: Date.now() - 5000,
        data: { input: [{ type: 'text', text: '/aif-review .bb/aif-helper/plans/basic.md' }] },
      },
      {
        seq: 2,
        type: 'item/completed',
        createdAt: Date.now() - 4000,
        data: {
          item: {
            type: 'agentMessage',
            text: '```aif-gate-result\n' + JSON.stringify({
              schema_version: 1,
              gate: 'review',
              status: 'fail',
              blocking: true,
              blockers: [{ id: 'basic-fail', severity: 'error', summary: 'Blocked basic plan' }],
              affected_files: ['.bb/aif-helper/plans/basic.md'],
              suggested_next: { command: '/aif-fix', reason: 'Fix basic blocker' },
            }) + '\n```',
          },
        },
      },
      {
        seq: 3,
        type: 'item/completed',
        createdAt: Date.now() - 1000,
        data: { item: { type: 'agentMessage', text: 'Обычное сообщение после gate.' } },
      },
    ]);
    h.setOutput('Обычное сообщение после gate.');
    const basicStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const basicMergeRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      target: '.bb/aif-helper/plans/basic.md',
      sourceBranch: 'feature/ready',
      baseBranch: 'main',
      fingerprint: basicStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(basicMergeRes.ok, false);
    assert.equal(mergeCalls().length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('mergeToBase uses current environment checkout after stopped Handoff without a task when thread moves to a new checkout', async () => {
  const h = await setup();
  try {
    let envPath = '/old-checkout';
    let envId = 'env_old';
    h.harness.sdk.stub('threads.get', async () =>
      makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: envId, status: 'idle', runtime: threadRuntime('idle') }));
    h.harness.sdk.stub('environments.get', async () => ({
      id: envId,
      projectId: 'proj_test',
      path: envPath,
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);

    // 1. Enable and stop Handoff in /old-checkout without creating a task (leaves bridgeView.rootPath = /old-checkout)
    await h.harness.behavior.callRpc('enableHandoff', { threadId: 'thr_test', previous: null });
    await h.harness.behavior.callRpc('stopHandoff', { threadId: 'thr_test', toAif: false });

    // 2. Move thread to /new-checkout with a completed plan ready to merge
    envPath = '/new-checkout';
    envId = 'env_new';
    h.value.root = '/new-checkout';
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/new-checkout',
      baseBranch: 'main',
      aheadOfBase: 1,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const freshStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const res = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/new-checkout',
      baseBranch: 'main',
      fingerprint: freshStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(res.ok, true, res.error ?? undefined);
    const mergeCalls = h.hostCalls.filter(c => c.method === 'mergeToBase');
    assert.equal(mergeCalls.length, 1);
    assert.equal((mergeCalls[0].input as any).root, '/new-checkout');
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('mergeToBase rejects non-Handoff merge when snapshot baseBranch is unknown (null) instead of falling back to main', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/unknown-base',
      baseBranch: null,
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const freshStatus = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const res = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      fingerprint: freshStatus.fingerprint,
      push: true,
    }) as any;
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /базовую ветку/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-7 regressions: mergeToBase blocks late FAIL gate arriving during inspectMergeTargets and late checkout move during locked collect', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/late-gate',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    // 1. Late FAIL gate arrives right when inspectMergeTargets runs (after initial output check, before lock acquisition)
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let injectedFail = false;
    h.setCollectHook(input => {
      if (!injectedFail && input.target === h.value.target!.path) {
        injectedFail = true;
        h.setOutput('```aif-gate-result\n{"schema_version":1,"gate":"review","status":"fail","blocking":true,"blockers":[{"id":"b1","severity":"error","summary":"late fail"}]}\n```');
      }
      return h.value;
    });
    const lateGateRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/late-gate',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(injectedFail, true);
    assert.equal(lateGateRes.ok, false);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. Thread moves to `/unrelated` DURING the locked `collect` call -> final context check inside lock MUST reject
    h.setOutput('Готово.');
    let envPath = '/project';
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_test',
      projectId: 'proj_test',
      path: envPath,
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    let movedDuringCollect = false;
    h.setCollectHook(input => {
      if (!movedDuringCollect && input.target === h.value.target!.path) {
        movedDuringCollect = true;
        envPath = '/unrelated';
      }
      return h.value;
    });
    const movedRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/late-gate',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(movedDuringCollect, true);
    assert.equal(movedRes.ok, false);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-8 regressions: mergeToBase blocks stale parallel history, late pendingQuestions/pendingConfirmation, and locked fingerprint/ahead drift', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r8-guards',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    // 1. Blocker 3: locked collect returns drifted fingerprint / inputsFingerprint / aheadOfBase -> MUST reject
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.setCollectHook(input => {
      if (input.target === h.value.target!.path) {
        return {
          ...h.value,
          fingerprint: 'd'.repeat(64),
          inputsFingerprint: 'e'.repeat(64),
          worktree: { ...h.value.worktree, aheadOfBase: 3 },
        };
      }
      return h.value;
    });
    const driftRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(driftRes.ok, false);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. Blocker 2a: pendingQuestions = 1 appears during locked collect -> MUST reject
    let interactions: unknown[] = [];
    h.harness.sdk.stub('threads.interactions.list', async () => interactions as any);
    h.setCollectHook(input => {
      if (input.target === h.value.target!.path) {
        interactions = [{ id: 'q_late' }];
      }
      return h.value;
    });
    const qRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(qRes.ok, false);
    assert.match(qRes.error ?? '', /вопросы/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 3. Blocker 2b: pendingConfirmation = true appears during locked collect -> MUST reject
    interactions = [];
    let eventRows: any[] = [];
    h.harness.sdk.stub('threads.events.list', async () => eventRows);
    h.setCollectHook(input => {
      if (input.target === h.value.target!.path) {
        eventRows = [{
          seq: 99,
          type: 'item/completed',
          data: {
            item: {
              type: 'agentMessage',
              text: 'Подтвердите действие? Ответьте «да» или «нет».',
            },
          },
        }];
      }
      return h.value;
    });
    const confRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(confRes.ok, false);
    assert.match(confRes.error ?? '', /подтверждения/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 4. Blocker 1: parallel delayed history read must NOT hide a new FAIL gate written before locked collect finishes
    eventRows = [];
    let staleBgPromise: Promise<unknown> | null = null;
    let holdNextChatChecksList = false;
    let staleReadStarted!: () => void;
    const staleReadStartedPromise = new Promise<void>(r => { staleReadStarted = r; });
    let releaseStaleRead!: () => void;
    const staleReadHold = new Promise<void>(r => { releaseStaleRead = r; });
    h.harness.sdk.stub('threads.events.list', async () => {
      if (holdNextChatChecksList) {
        holdNextChatChecksList = false;
        staleReadStarted();
        await staleReadHold;
        return [];
      }
      return eventRows;
    });
    let triggeredStaleBg = false;
    h.setCollectHook(async input => {
      if (!triggeredStaleBg && input.target === h.value.target!.path) {
        triggeredStaleBg = true;
        // Start a parallel status() whose chatChecks load begins BEFORE the late FAIL gate is added
        let bgListCount = 0;
        h.harness.sdk.stub('threads.events.list', async () => {
          bgListCount += 1;
          if (bgListCount === 2) {
            // 2nd events.list call in bg status is chatChecks -> hold it so mergeToBase sees an in-flight historyLoad
            staleReadStarted();
            await staleReadHold;
            return [];
          }
          return eventRows;
        });
        staleBgPromise = h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
        await staleReadStartedPromise;
        // Now inject the late FAIL gate and release the stale read shortly after mergeToBase calls chatChecks(..., true)
        eventRows = [{
          seq: 120,
          createdAt: Date.now(),
          type: 'item/completed',
          data: {
            item: {
              type: 'agentMessage',
              text: `\`\`\`aif-gate-result\n{"schema_version":1,"gate":"verify","status":"fail","blocking":true,"blockers":[{"id":"late1","severity":"error","summary":"late history fail"}],"affected_files":[${JSON.stringify(h.value.target!.path)}],"suggested_next":{"command":"/aif-fix","reason":"fix"}}\n\`\`\``,
            },
          },
        }];
        setTimeout(releaseStaleRead, 25);
      }
      return h.value;
    });
    const lateHistRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    await staleBgPromise;
    assert.equal(triggeredStaleBg, true);
    assert.equal(lateHistRes.ok, false);
    assert.match(lateHistRes.error ?? '', /FAIL|ошибкой/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 5. Round-9 Blocker 1: late verify FAIL appears ONLY on the final events.list read (after chatChecks(fresh:true) returned []) -> MUST still block mergeToBase
    const clearPassEvent = {
      seq: 150,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: `\`\`\`aif-gate-result\n{"schema_version":1,"gate":"verify","status":"pass","blocking":false,"blockers":[],"affected_files":[${JSON.stringify(h.value.target!.path)}],"suggested_next":{"command":"/aif-commit","reason":"ok"}}\n\`\`\``,
        },
      },
    };
    eventRows = [clearPassEvent];
    let finalEventReadCalls = 0;
    let inLockedPhase = false;
    h.setCollectHook(input => {
      if (input.target === h.value.target!.path) {
        inLockedPhase = true;
      }
      return h.value;
    });
    h.harness.sdk.stub('threads.events.list', async () => {
      if (!inLockedPhase) return [clearPassEvent];
      finalEventReadCalls += 1;
      // 1st locked events.list call is chatChecks(..., true) -> returns PASS; 2nd call is finalEventRows -> returns late FAIL
      if (finalEventReadCalls === 1) return [clearPassEvent];
      return [clearPassEvent, {
        seq: 205,
        createdAt: Date.now(),
        type: 'item/completed',
        data: {
          item: {
            type: 'agentMessage',
            text: `\`\`\`aif-gate-result\n{"schema_version":1,"gate":"verify","status":"fail","blocking":true,"blockers":[{"id":"final_fail","severity":"error","summary":"late fail on final read"}],"affected_files":[${JSON.stringify(h.value.target!.path)}],"suggested_next":{"command":"/aif-fix","reason":"fix"}}\n\`\`\``,
          },
        },
      }];
    });
    const finalFailRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(finalEventReadCalls >= 2, true);
    assert.equal(finalFailRes.ok, false);
    assert.match(finalFailRes.error ?? '', /FAIL|ошибкой/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 6. Round-10 Blocker 1: Late FAIL after 99 intermediate events (across the 100-event page boundary) still links to preceding plan request and blocks mergeToBase
    const planReq = {
      seq: 300,
      createdAt: Date.now(),
      type: 'client/turn/requested',
      data: { input: [{ type: 'text', text: `/aif-verify ${h.value.target!.path}`, mentions: [] }] },
    };
    const fillers = Array.from({ length: 99 }, (_, i) => ({
      seq: 301 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `step ${i}` } },
    }));
    const boundaryFail = {
      seq: 400,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: '```aif-gate-result\n{"schema_version":1,"gate":"verify","status":"fail","blocking":true,"blockers":[{"id":"b100","severity":"error","summary":"boundary fail"}],"affected_files":["server.ts"],"suggested_next":{"command":"/aif-fix","reason":"fix"}}\n```',
        },
      },
    };
    const allBoundaryEvents = [planReq, ...fillers, boundaryFail];
    let boundaryLocked = false;
    let boundaryReads = 0;
    h.setCollectHook(input => {
      if (input.target === h.value.target!.path) boundaryLocked = true;
      return h.value;
    });
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const clearPass = {
        seq: 250,
        createdAt: Date.now(),
        type: 'item/completed',
        data: {
          item: {
            type: 'agentMessage',
            text: `\`\`\`aif-gate-result\n{"schema_version":1,"gate":"verify","status":"pass","blocking":false,"blockers":[],"affected_files":[${JSON.stringify(h.value.target!.path)}],"suggested_next":{"command":"/aif-commit","reason":"ok"}}\n\`\`\``,
          },
        },
      };
      if (!boundaryLocked) return [clearPass];
      boundaryReads += 1;
      if (boundaryReads === 1) return [clearPass];
      const beforeSeq = args?.beforeSeq !== undefined ? Number(args.beforeSeq) : Number.POSITIVE_INFINITY;
      const limit = Number(args?.limit ?? 100);
      return [clearPass, ...allBoundaryEvents]
        .filter(ev => ev.seq < beforeSeq)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit);
    });
    const boundaryRes = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r8-guards',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: true,
    }) as any;
    assert.equal(boundaryRes.ok, false, 'late FAIL separated by 99 events from plan request must still block mergeToBase');
    assert.match(boundaryRes.error ?? '', /FAIL|ошибкой/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-14 regressions: legacy KV discovery without seen-env index, corrupted seen-envs preserved, and 200-cap never evicts active FAIL', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r14-guards',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    // 1. R14-B1: Legacy env_legacy_1 FAIL exists in KV even though thread opens directly on env_3 (never saw env_legacy_1)
    let activeEnvId = 'env_3';
    h.harness.sdk.stub('threads.get', async (args: any) =>
      makeThreadResponse({
        id: args?.threadId ?? 'thr_test',
        projectId: 'proj_test',
        environmentId: activeEnvId,
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
    h.harness.sdk.stub('environments.get', async (args: any) => ({
      id: args?.environmentId ?? activeEnvId,
      projectId: 'proj_test',
      path: '/project',
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);

    const legacyHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const legacyKey = `chat-checks:thr_test:env_legacy_1:${legacyHash}`;
    const planPath = h.value.target!.path;
    await h.bb.storage.kv.set(legacyKey, [{
      seq: 1,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b_legacy', severity: 'error', summary: 'legacy env FAIL' }],
        affected_files: [planPath],
        suggested_next: { command: '/aif-fix', reason: 'fix' },
      },
    }]);
    h.setEvents([]);

    const sLegacy = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const legacyMerge = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r14-guards',
      baseBranch: 'main',
      fingerprint: sLegacy.fingerprint,
      push: false,
    }) as any;
    assert.equal(legacyMerge.ok, false, 'legacy KV FAIL must be discovered via kv.list() without seen-envs index');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. R14-B1b: Corrupted thread-seen-envs must NOT be overwritten by context() and must fail closed
    await h.bb.storage.kv.delete(legacyKey);
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    await h.bb.storage.kv.delete(`chat-checks-checkout:thr_test:${checkoutHash}`);
    await h.bb.storage.kv.delete(`chat-checks:thr_test:env_3:${legacyHash}`);
    await h.bb.storage.kv.set('thread-seen-envs:thr_test', { corrupted: true });
    const sCorrupt = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const seenAfterContext = await h.bb.storage.kv.get<unknown>('thread-seen-envs:thr_test');
    assert.deepEqual(seenAfterContext, { corrupted: true }, 'persistSeenThreadEnvironment must never silently overwrite corrupted metadata');
    const corruptMerge = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r14-guards',
      baseBranch: 'main',
      fingerprint: sCorrupt.fingerprint,
      push: false,
    }) as any;
    assert.equal(corruptMerge.ok, false, 'corrupted thread-seen-envs must fail closed on mergeToBase');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    await h.bb.storage.kv.delete('thread-seen-envs:thr_test');

    // 3. R14-B3: 200+ distinct non-blocking checks must NEVER evict an active blocking FAIL for the selected plan
    const fillerChecks = Array.from({ length: 205 }, (_, i) => ({
      seq: 10 + i,
      at: new Date().toISOString(),
      target: `.ai-factory/plans/other-${i}.md`,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [`.ai-factory/plans/other-${i}.md`],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }));
    const earlyFail = {
      seq: 2,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b_cap', severity: 'error', summary: 'active FAIL must survive 200-cap' }],
        affected_files: [planPath],
        suggested_next: { command: '/aif-fix', reason: 'fix' },
      },
    };
    await h.bb.storage.kv.set(`chat-checks-checkout:thr_test:${checkoutHash}`, [earlyFail, ...fillerChecks]);
    h.setEvents(
      Array.from({ length: 605 }, (_, i) => ({
        seq: 300 + i,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
      })),
    );
    const sCap = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const capMerge = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r14-guards',
      baseBranch: 'main',
      fingerprint: sCap.fingerprint,
      push: false,
    }) as any;
    assert.equal(capMerge.ok, false, 'active FAIL must never be evicted by 200+ other check records');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-15 regressions: >256KB KV overflow preserves FAIL via SQLite + byte-budgeted KV, explicit null KV fails closed, and 200+ checks never resurrect superseded legacy FAIL', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r15-guards',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    const planPath = h.value.target!.path;
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const env1Key = `chat-checks:thr_test:env_1:${checkoutHash}`;
    const db = h.bb.storage.database();

    // 1. R15-03: Explicit null in thread-seen-envs is preserved (not overwritten) and fails closed
    await h.bb.storage.kv.set('thread-seen-envs:thr_test', null);
    const sNullSeen = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(await h.bb.storage.kv.get<unknown>('thread-seen-envs:thr_test'), null, 'R15-03: null thread-seen-envs must not be overwritten');
    const mNullSeen = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r15-guards',
      baseBranch: 'main',
      fingerprint: sNullSeen.fingerprint,
      push: false,
    }) as any;
    assert.equal(mNullSeen.ok, false, 'R15-03: null thread-seen-envs must fail closed');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    await h.bb.storage.kv.delete('thread-seen-envs:thr_test');

    // Explicit null in checkout history key also fails closed
    await h.bb.storage.kv.set(checkoutKey, null);
    const sNullHist = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mNullHist = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r15-guards',
      baseBranch: 'main',
      fingerprint: sNullHist.fingerprint,
      push: false,
    }) as any;
    assert.equal(mNullHist.ok, false, 'R15-03: null chat-checks history must fail closed');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    await h.bb.storage.kv.delete(checkoutKey);

    // 2. R15-02 (W16-01 schema-valid >256KB overflow): ~258KB valid existing history + schema-valid new FAIL exceeds 256KB KV cap,
    // yet SQLite + byte-budgeted KV mirror persist the FAIL and survive 605 neutral events
    const validFilePad = 'x'.repeat(600);
    const nearCapRecords = Array.from({ length: 95 }, (_, i) => ({
      seq: 10 + i,
      at: new Date().toISOString(),
      target: `.ai-factory/plans/big-${i}.md`,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [
          `src/big-${i}-a-${validFilePad}.ts`,
          `src/big-${i}-b-${validFilePad}.ts`,
          `src/big-${i}-c-${validFilePad}.ts`,
          `src/big-${i}-d-${validFilePad}.ts`,
        ],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }));
    const nearCapBytes = Buffer.byteLength(JSON.stringify(nearCapRecords), 'utf8');
    assert.equal(nearCapBytes > 245_000 && nearCapBytes < 262_144, true, `expected ~258KB fixture, got ${nearCapBytes}`);
    await h.bb.storage.kv.set(checkoutKey, nearCapRecords);
    const validFailBlockers = Array.from({ length: 10 }, (_, j) => ({
      id: `b_big_${j}`,
      severity: 'error',
      summary: `FAIL over 256KB cap #${j} ${'y'.repeat(1200)}`,
    }));
    h.setEvents([{
      seq: 500,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: `\`\`\`aif-gate-result\n${JSON.stringify({
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: validFailBlockers,
            affected_files: [planPath],
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          })}\n\`\`\``,
        },
      },
    }]);
    const sOverCap = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mOverCap1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r15-guards',
      baseBranch: 'main',
      fingerprint: sOverCap.fingerprint,
      push: false,
    }) as any;
    assert.equal(mOverCap1.ok, false, 'R15-02: first merge after >256KB FAIL must block');
    assert.match(mOverCap1.error ?? '', /FAIL/i, 'R15-02: must block due to real FAIL, not corrupted schema');
    const sqlCountAfterOverCap = (db.prepare('SELECT COUNT(*) AS c FROM aif_chat_check_history WHERE thread_id = ?').get('thr_test') as { c: number }).c;
    assert.equal(sqlCountAfterOverCap >= 96, true, `R15-02: SQLite must persist all 96 schema-valid records, got ${sqlCountAfterOverCap}`);
    // Push FAIL out of 600-event window
    h.setEvents(Array.from({ length: 605 }, (_, i) => ({
      seq: 501 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const sOverCap2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mOverCap2 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r15-guards',
      baseBranch: 'main',
      fingerprint: sOverCap2.fingerprint,
      push: false,
    }) as any;
    assert.equal(mOverCap2.ok, false, 'R15-02: FAIL over 256KB KV cap must survive 605 neutral events');
    assert.match(mOverCap2.error ?? '', /FAIL/i);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 3. R15-04: Legacy env_1 FAIL #1 superseded by PASS #2 + 205 newer non-blocking checks + 605 neutral events must NOT resurrect FAIL #1
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(`chat-checks:thr_test:env_test:${checkoutHash}`);
    await h.bb.storage.kv.set(env1Key, [{
      seq: 1,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'fail',
        blocking: true,
        blockers: [{ id: 'b_old', severity: 'error', summary: 'old legacy FAIL #1' }],
        affected_files: [planPath],
        suggested_next: { command: '/aif-fix', reason: 'fix' },
      },
    }]);
    const newerPasses = Array.from({ length: 205 }, (_, i) => ({
      seq: 10 + i,
      at: new Date().toISOString(),
      target: `.ai-factory/plans/other-${i}.md`,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [`.ai-factory/plans/other-${i}.md`],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }));
    await h.bb.storage.kv.set(checkoutKey, [
      {
        seq: 2,
        at: new Date().toISOString(),
        target: planPath,
        result: {
          schema_version: 1,
          gate: 'verify',
          status: 'pass',
          blocking: false,
          blockers: [],
          affected_files: [planPath],
          suggested_next: { command: '/aif-commit', reason: 'ok' },
        },
      },
      ...newerPasses,
    ]);
    h.setEvents(Array.from({ length: 605 }, (_, i) => ({
      seq: 1200 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral-r15-04 ${i}` } },
    })));
    const sResurrect = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mResurrect = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r15-guards',
      baseBranch: 'main',
      fingerprint: sResurrect.fingerprint,
      push: false,
    }) as any;
    assert.equal(mResurrect.ok, true, 'R15-04: superseding PASS #2 must not be evicted by 205 newer checks and must not resurrect legacy FAIL #1');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-16 regressions (AI Factory): final context() concurrent FAIL blocks merge, threads.output FAIL persists across 605 events, and concurrent direct KV FAIL is preserved', async () => {
  const h = await setup();
  try {
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r16-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    const planPath = h.value.target!.path;
    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const envKey = `chat-checks:thr_test:env_test:${checkoutHash}`;
    const db = h.bb.storage.database();

    // 1. R16-01: Concurrent status() saves FAIL #11 during AI Factory's final context() -> MUST block mergeToBase
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [planPath],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    h.setEvents([]);
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let threadsGetCalls = 0;
    let injectedDuringFinalCtx = false;
    h.harness.sdk.stub('threads.get', async () => {
      threadsGetCalls += 1;
      // Inject FAIL #11 directly into SQLite + KV on the final context() call inside the lock
      if (!injectedDuringFinalCtx && threadsGetCalls >= 4) {
        injectedDuringFinalCtx = true;
        const fail11 = {
          seq: 11,
          at: new Date().toISOString(),
          target: planPath,
          result: {
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: [{ id: 'b11', severity: 'error', summary: 'FAIL #11 during final context' }],
            affected_files: [planPath],
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          },
        };
        await h.bb.storage.kv.set(checkoutKey, [fail11]);
        await h.bb.storage.kv.set(envKey, [fail11]);
      }
      return makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });
    const mR1601 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r16-aif',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: false,
    }) as any;
    assert.equal(injectedDuringFinalCtx, true);
    assert.equal(mR1601.ok, false, 'R16-01: FAIL #11 saved during final context() must block AI Factory mergeToBase');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. R16-03 (AI Factory): FAIL observed ONLY via threads.output is durably persisted before early reject and survives 605 neutral events
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_test',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(envKey);
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [planPath],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outputCalls = 0;
    h.harness.sdk.stub('threads.output', async () => {
      outputCalls += 1;
      if (outputCalls === 1) return { output: 'Готово.' } as any;
      if (outputCalls === 2) {
        return {
          output: `\`\`\`aif-gate-result\n${JSON.stringify({
            schema_version: 1,
            gate: 'verify',
            status: 'fail',
            blocking: true,
            blockers: [{ id: 'b_out', severity: 'error', summary: 'FAIL observed in threads.output' }],
            affected_files: [planPath],
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          })}\n\`\`\``,
        } as any;
      }
      return { output: 'Обычный текст.' } as any;
    });
    const mR1603First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r16-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    }) as any;
    assert.equal(mR1603First.ok, false, 'R16-03: first merge must reject on threads.output FAIL');
    h.setEvents(Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const s2After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mR1603Second = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r16-aif',
      baseBranch: 'main',
      fingerprint: s2After.fingerprint,
      push: false,
    }) as any;
    assert.equal(mR1603Second.ok, false, 'R16-03: FAIL observed in threads.output must persist across 605 neutral events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-17 regressions (AI Factory): first threads.output FAIL persisted, no-op KV write preserves concurrent direct KV FAIL, post-history context/active/question mutation blocked, and wrong-plan FAIL / half-step seq', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    const otherPlanPath = '.ai-factory/plans/another.md';
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [
      { path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() },
      { path: otherPlanPath, kind: 'full', title: 'Another Plan', updatedAt: new Date().toISOString() },
    ] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r17-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const envKey = `chat-checks:thr_test:env_test:${checkoutHash}`;
    const db = h.bb.storage.database();

    // 1. R17-01: FAIL on the VERY FIRST threads.output (before locks!) MUST be persisted and survive 605 neutral events
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [planPath],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    h.setEvents([]);
    const sFirst = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.setOutput(`\`\`\`aif-gate-result\n${JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b_first_out', severity: 'error', summary: 'FAIL on first threads.output' }],
      affected_files: [planPath],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    })}\n\`\`\``);
    const mFirstOut1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sFirst.fingerprint,
      push: false,
    }) as any;
    assert.equal(mFirstOut1.ok, false, 'R17-01: first threads.output FAIL must reject');
    h.setOutput('Готово.');
    h.setEvents(Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const sFirstAfter = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mFirstOut2 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sFirstAfter.fingerprint,
      push: false,
    }) as any;
    assert.equal(mFirstOut2.ok, false, 'R17-01: FAIL from first threads.output must survive 605 neutral events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. R17-05: Real PASS #11 supersedes synthetic half-step FAIL #10.5 AND FAIL targeting another.md MUST NOT poison demo.md
    db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
    await h.bb.storage.kv.delete(checkoutKey);
    await h.bb.storage.kv.delete(envKey);
    await h.bb.storage.kv.set(checkoutKey, [{
      seq: 10,
      at: new Date().toISOString(),
      target: planPath,
      result: {
        schema_version: 1,
        gate: 'verify',
        status: 'pass',
        blocking: false,
        blockers: [],
        affected_files: [planPath],
        suggested_next: { command: '/aif-commit', reason: 'ok' },
      },
    }]);
    h.setEvents([]);
    h.setOutput('Готово.');
    const sR1705 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    // Emit FAIL via threads.output targeting ANOTHER plan (another.md) -> must NOT write FAIL for selected planPath!
    h.setOutput(`\`\`\`aif-gate-result\n${JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b_other', severity: 'error', summary: 'FAIL for another plan' }],
      affected_files: [otherPlanPath],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    })}\n\`\`\``);
    const mOtherPlan = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sR1705.fingerprint,
      push: false,
    }) as any;
    assert.equal(mOtherPlan.ok, false);
    const demoSqlRow = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number; record_json: string } | undefined;
    assert.equal(demoSqlRow ? JSON.parse(demoSqlRow.record_json).result.status : 'pass', 'pass', 'R17-05: FAIL for another.md must NOT overwrite selected plan with FAIL');
    // Now emit FAIL for selected planPath via threads.output (seq = 10.5), then supersede it with real PASS at seq = 11!
    h.setOutput(`\`\`\`aif-gate-result\n${JSON.stringify({
      schema_version: 1,
      gate: 'verify',
      status: 'fail',
      blocking: true,
      blockers: [{ id: 'b_sel', severity: 'error', summary: 'FAIL for selected plan' }],
      affected_files: [planPath],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    })}\n\`\`\``);
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sR1705.fingerprint,
      push: false,
    });
    const synthRow = db.prepare(`SELECT seq FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number };
    assert.equal(synthRow.seq, 10.5, 'R17-05: observed threads.output FAIL must use half-step seq 10.5, not 11');
    h.setOutput('Готово.');
    h.setEvents([{
      seq: 11,
      createdAt: Date.now(),
      type: 'item/completed',
      data: {
        item: {
          type: 'agentMessage',
          text: `\`\`\`aif-gate-result\n${JSON.stringify({
            schema_version: 1,
            gate: 'verify',
            status: 'pass',
            blocking: false,
            blockers: [],
            affected_files: [planPath],
            suggested_next: { command: '/aif-commit', reason: 'ok' },
          })}\n\`\`\``,
        },
      },
    }]);
    const sAfterPass11 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const mPass11 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sAfterPass11.fingerprint,
      push: false,
    }) as any;
    assert.equal(mPass11.ok, true, 'R17-05: real PASS #11 must supersede synthetic FAIL #10.5');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);

    // 3. R17-03 (AI Factory): Thread moving to /project-moved during final history read MUST block mergeToBase
    let envPath = '/project';
    let eventsReads = 0;
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_test',
      projectId: 'proj_test',
      path: envPath,
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.events.list', async () => {
      eventsReads += 1;
      if (eventsReads >= 4) {
        envPath = '/project-moved';
      }
      return [];
    });
    const mMoved = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r17-aif',
      baseBranch: 'main',
      fingerprint: sAfterPass11.fingerprint,
      push: false,
    }) as any;
    assert.equal(mMoved.ok, false, 'R17-03: checkout move during final history read must block AI Factory mergeToBase');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-18 regressions (AI Factory): R18-01 pre-events epoch, R18-02 delayed kv.list & interactions tail, R18-03 non-noop SQLite-only persist, R18-04 identical FAIL, R18-05 kv.list error, R18-06 single-candidate wrong plan, R18-07 concurrent PASS #11', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() }] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r18-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);
    h.setOutput('Готово.');

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const envKey = `chat-checks:thr_test:env_test:${checkoutHash}`;
    const db = h.bb.storage.database();
    const mkGate = (gate: 'verify' | 'review', status: 'pass' | 'fail', files = [planPath], summary = 'fail') => ({
      schema_version: 1 as const,
      gate,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `b_${gate}_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });
    let currentEvents: any[] = [];
    const setR18Events = (rows: any[]) => {
      currentEvents = rows;
      h.harness.sdk.stub('threads.events.list', async () => currentEvents as any);
    };
    const resetState = async () => {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
      await h.bb.storage.kv.delete(checkoutKey);
      await h.bb.storage.kv.delete(envKey);
      h.setOutput('Готово.');
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      setR18Events([]);
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: 'env_test',
        projectId: 'proj_test',
        path: '/project',
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    };

    // R18-01: thread.active -> FAIL #11 -> thread.idle DURING the 5th (final) events.list MUST reject merge
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let evReads = 0;
    let injectedR1801 = false;
    h.harness.sdk.stub('threads.events.list', async () => {
      evReads += 1;
      if (!injectedR1801 && evReads === 5) {
        injectedR1801 = true;
        await h.harness.behavior.emitThreadEvent('thread.active', {
          thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'active', runtime: threadRuntime('active') }),
        });
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
      }
      return [];
    });
    const m1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: false,
    }) as any;
    assert.equal(injectedR1801, true);
    assert.equal(m1.ok, false, 'R18-01: active->idle transition during final events.list must block merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-02: Delayed kv.list with queuedMessageCount mutation & delayed pass-1 interactions.list with KV FAIL #11 MUST block
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let queuedCount = 0;
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_test',
      status: 'idle',
      queuedMessageCount: queuedCount,
      runtime: threadRuntime('idle'),
    }));
    const origKvList = h.bb.storage.kv.list.bind(h.bb.storage.kv);
    let kvListCount = 0;
    (h.bb.storage.kv as any).list = async (prefix: string) => {
      kvListCount += 1;
      const res = await origKvList(prefix);
      if (kvListCount >= 5) {
        await new Promise(resolve => setImmediate(resolve));
        queuedCount = 1;
      }
      return res;
    };
    const m2a = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    }) as any;
    (h.bb.storage.kv as any).list = origKvList;
    assert.equal(m2a.ok, false, 'R18-02a: queuedMessageCount appearing during final kv.list must block merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-02b: Delayed pass-1 interactions.list writes FAIL #11 to KV -> pass-2 readAllSavedChatChecks catches it
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s2b = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let interCalls = 0;
    h.harness.sdk.stub('threads.interactions.list', async () => {
      interCalls += 1;
      if (interCalls === 3) {
        await new Promise(resolve => setImmediate(resolve));
        const fail11 = { seq: 11, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'fail', [planPath], 'late-kv-fail') };
        await h.bb.storage.kv.set(checkoutKey, [fail11]);
        await h.bb.storage.kv.set(envKey, [fail11]);
      }
      return [] as any;
    });
    const m2b = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s2b.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2b.ok, false, 'R18-02b: FAIL #11 written to KV during pass-1 interactions.list must block merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-03: Non-noop persist (adds review PASS #9 alongside verify PASS #10) must NEVER clobber concurrent checkoutKey FAIL #11
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s3 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    setR18Events([mkEvent(9, mkGate('review', 'pass'))]);
    const origKvGet = h.bb.storage.kv.get.bind(h.bb.storage.kv);
    let injectedR1803 = false;
    (h.bb.storage.kv as any).get = async (key: string) => {
      const val = await origKvGet(key);
      if (!injectedR1803 && key === checkoutKey) {
        injectedR1803 = true;
        await h.bb.storage.kv.set(checkoutKey, [{ seq: 11, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'fail', [planPath], 'r18-03-fail') }]);
      }
      return val;
    };
    const m3 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s3.fingerprint,
      push: false,
    }) as any;
    (h.bb.storage.kv as any).get = origKvGet;
    assert.equal(injectedR1803, true);
    assert.equal(m3.ok, false, 'R18-03: concurrent checkoutKey FAIL #11 must survive non-noop persist');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-04: Identical FAIL text after PASS #10 and new request #11 must be persisted and survive 605 neutral events
    await resetState();
    const identicalFail = mkGate('verify', 'fail', [planPath], 'identical-fail');
    setR18Events([
      mkEvent(9, identicalFail),
      mkEvent(10, mkGate('verify', 'pass')),
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-verify "@${planPath}"` }] } },
    ]);
    const s4 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(identicalFail)}\n\`\`\`` }) as any);
    const m4First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s4.fingerprint,
      push: false,
    }) as any;
    assert.equal(m4First.ok, false, 'R18-04: identical FAIL in threads.output must reject');
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    setR18Events(Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const s4After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m4Second = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s4After.fingerprint,
      push: false,
    }) as any;
    assert.equal(m4Second.ok, false, 'R18-04: identical FAIL must persist across 605 neutral events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-05: Transient kv.list error right after threads.output FAIL must STILL persist FAIL to SQLite
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s5 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let r1805OutCalled = false;
    h.harness.sdk.stub('threads.output', async () => {
      r1805OutCalled = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', [planPath], 'kv-list-fail'))}\n\`\`\`` } as any;
    });
    let failKvListOnce = true;
    (h.bb.storage.kv as any).list = async (prefix: string) => {
      if (r1805OutCalled && failKvListOnce && prefix.startsWith('chat-checks:')) {
        failKvListOnce = false;
        throw new Error('transient kv.list error');
      }
      return origKvList(prefix);
    };
    const m5First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s5.fingerprint,
      push: false,
    }) as any;
    (h.bb.storage.kv as any).list = origKvList;
    assert.equal(r1805OutCalled, true);
    assert.equal(m5First.ok, false, 'R18-05: first merge rejects on observed FAIL');
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    setR18Events(Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const s5After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m5Second = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s5After.fingerprint,
      push: false,
    }) as any;
    assert.equal(m5Second.ok, false, 'R18-05: SQLite must persist observed FAIL despite transient kv.list error');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R18-06: Single-candidate mode must NOT persist FAIL for another.md or .ai-factory/PLAN.md against demo.md
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s6 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', ['another.md'], 'other-plan'))}\n\`\`\`` }) as any);
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s6.fingerprint,
      push: false,
    });
    const row6 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(row6.seq, 10, 'R18-06: another.md FAIL must NOT overwrite demo.md PASS #10');
    assert.equal(JSON.parse(row6.record_json).result.status, 'pass');

    // R18-07: Concurrent real PASS #11 arriving during observed FAIL persistence must NOT be overtaken by 11.5
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s7 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outputObserved = false;
    h.harness.sdk.stub('threads.output', async () => {
      outputObserved = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', [planPath], 'stale-fail'))}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async () => {
      if (outputObserved) {
        return [mkEvent(11, mkGate('verify', 'pass'))] as any;
      }
      return [];
    });
    const m7First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s7.fingerprint,
      push: false,
    }) as any;
    assert.equal(m7First.ok, false);
    const row7 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(row7.seq, 11, 'R18-07: concurrent PASS #11 must stay at seq 11 (observed FAIL gets 10.5, never 11.5)');
    assert.equal(JSON.parse(row7.record_json).result.status, 'pass');
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    const s7After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m7Pass11 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r18-aif',
      baseBranch: 'main',
      fingerprint: s7After.fingerprint,
      push: false,
    }) as any;
    assert.equal(m7Pass11.ok, true, 'R18-07: retry with PASS #11 must succeed without requiring PASS #12');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-19 regressions (AI Factory): R19-01 final environments.get mutations & events, R19-02 505-thread epoch eviction protection, R19-03 SQLite error preserves parsed FAIL #11, R19-04 checkout-scoped unpersisted FAIL, R19-05 other-plan request isolation', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() }] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r19-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const envKey = `chat-checks:thr_test:env_test:${checkoutHash}`;
    const db = h.bb.storage.database();
    const mkGate = (gate: 'verify' | 'review', status: 'pass' | 'fail', files = [planPath], summary = 'fail') => ({
      schema_version: 1 as const,
      gate,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `b19_${gate}_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });
    let currentEvents: any[] = [];
    const setR19Events = (rows: any[]) => {
      currentEvents = rows;
      h.harness.sdk.stub('threads.events.list', async () => currentEvents as any);
    };
    const resetState = async () => {
      db.exec('DROP TRIGGER IF EXISTS block_r19_check_writes');
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
      await h.bb.storage.kv.delete(checkoutKey);
      await h.bb.storage.kv.delete(envKey);
      h.value.root = '/project';
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      setR19Events([]);
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: 'env_test',
        projectId: 'proj_test',
        path: '/project',
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    };

    // R19-01: Mutations during the final environments.get (queuedMessageCount, bg agent, open question, new FAIL #11 in events) MUST block merge
    for (const kind of ['queued', 'bg', 'question', 'fail_event'] as const) {
      await resetState();
      await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
      const s = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
      let envCalls = 0;
      let queued = 0;
      let bg = 0;
      let qs: any[] = [];
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        queuedMessageCount: queued,
        activeBackgroundAgentCount: bg,
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('threads.interactions.list', async () => qs);
      h.harness.sdk.stub('environments.get', async () => {
        envCalls += 1;
        // Inject during the final environments.get inside verifyFinalMergeTail
        if (envCalls === 7) {
          if (kind === 'queued') queued = 1;
          if (kind === 'bg') bg = 1;
          if (kind === 'question') qs = [{ id: 'q_r19' }];
          if (kind === 'fail_event') currentEvents = [mkEvent(11, mkGate('verify', 'fail', [planPath], 'r19-01-event'))];
        }
        return {
          id: 'env_test',
          projectId: 'proj_test',
          path: '/project',
          hostId: 'host_test',
          status: 'ready',
          lifecycle: { phase: 'active' },
        } as any;
      });
      const m = await h.harness.behavior.callRpc('mergeToBase', {
        threadId: 'thr_test',
        sourceBranch: 'feature/r19-aif',
        baseBranch: 'main',
        fingerprint: s.fingerprint,
        push: false,
      }) as any;
      assert.equal(m.ok, false, `R19-01 (${kind}): mutation during final environments.get must block merge`);
      assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    }

    // R19-02: 505 other-thread events after active->idle during final events.list must NEVER evict active merge's epoch
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let evReads2 = 0;
    h.harness.sdk.stub('threads.events.list', async () => {
      evReads2 += 1;
      if (evReads2 === 5) {
        await h.harness.behavior.emitThreadEvent('thread.active', {
          thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'active', runtime: threadRuntime('active') }),
        });
        await h.harness.behavior.emitThreadEvent('thread.idle', {
          thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
          lastAssistantText: '',
        });
        for (let i = 0; i < 505; i++) {
          await h.harness.behavior.emitThreadEvent('thread.active', {
            thread: makeThreadResponse({ id: `thr_other_${i}`, projectId: 'proj_test', environmentId: 'env_test', status: 'active', runtime: threadRuntime('active') }),
          });
        }
      }
      return [];
    });
    const m2 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r19-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2.ok, false, 'R19-02: 505 other-thread events must NOT evict active merge epoch');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R19-03 + R19-04: SQLite write failure on parsed FAIL #11 preserves FAIL in checkout-scoped unpersistedBlockingGates,
    // does NOT poison /project-moved, and still blocks /project after 605 neutral events
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    const s3 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const fail11Gate = mkGate('verify', 'fail', [planPath], 'r19-03-parsed-fail');
    let fail11OutCalled = false;
    h.harness.sdk.stub('threads.output', async () => {
      fail11OutCalled = true;
      // Install a temporary SQLite trigger that rejects INSERT/UPDATE right when persistObservedBlockingGate runs
      db.exec(`
        CREATE TRIGGER block_r19_check_writes BEFORE INSERT ON aif_chat_check_history
        BEGIN SELECT RAISE(ABORT, 'simulated sqlite write failure'); END;
      `);
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(fail11Gate)}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async () => (fail11OutCalled ? [mkEvent(11, fail11Gate)] : []) as any);
    const m3First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r19-aif',
      baseBranch: 'main',
      fingerprint: s3.fingerprint,
      push: false,
    }) as any;
    db.exec('DROP TRIGGER IF EXISTS block_r19_check_writes');
    assert.equal(fail11OutCalled, true);
    assert.equal(m3First.ok, false, 'R19-03: first merge rejects on observed parsed FAIL #11');

    // Switch checkout to /project-moved and run status() -> must NOT receive /project's unpersisted FAIL #11
    h.value.root = '/project-moved';
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_moved',
      projectId: 'proj_test',
      path: '/project-moved',
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_moved',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    setR19Events([]);
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const movedRow = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND root_key = '/project-moved'`).get();
    assert.equal(movedRow, undefined, 'R19-04: /project-moved must NOT receive /project unpersisted FAIL');

    // Switch back to /project with 605 neutral events -> /project MUST still be blocked by preserved FAIL #11
    h.value.root = '/project';
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_test',
      projectId: 'proj_test',
      path: '/project',
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_test',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    setR19Events(Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    })));
    const s3Back = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m3Back = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r19-aif',
      baseBranch: 'main',
      fingerprint: s3Back.fingerprint,
      push: false,
    }) as any;
    assert.equal(m3Back.ok, false, 'R19-03/R19-04: /project must stay blocked after returning from /project-moved');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R19-05: Explicit request for another.md + affected_files=['server.ts'] must NOT poison demo.md
    await resetState();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('verify', 'pass') }]);
    setR19Events([
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-verify "@.ai-factory/plans/another.md"' }] } },
    ]);
    const s5 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('verify', 'fail', ['server.ts'], 'other-req'))}\n\`\`\`` }) as any);
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r19-aif',
      baseBranch: 'main',
      fingerprint: s5.fingerprint,
      push: false,
    });
    const row5 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(row5.seq, 10, 'R19-05: explicit another.md request with server.ts FAIL must NOT poison demo.md');
    assert.equal(JSON.parse(row5.record_json).result.status, 'pass');
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-20 regressions (AI Factory): R20-01 turn.failed payload.threadId, R20-02 busy+FAIL persistence, R20-05 env-dir-updated history isolation, R20-06 preOutputEvents fallback on events.list error', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() }] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r20-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const db = h.bb.storage.database();
    const mkGate = (status: 'pass' | 'fail', files = [planPath], summary = 'fail') => ({
      schema_version: 1 as const,
      gate: 'verify' as const,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `b20_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });
    let currentEvents: any[] = [];
    const reset = async () => {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
      await h.bb.storage.kv.delete(checkoutKey);
      h.value.root = '/project';
      currentEvents = [];
      h.harness.sdk.stub('threads.events.list', async () => currentEvents as any);
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: 'env_test',
        projectId: 'proj_test',
        path: '/project',
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
    };

    // R20-01: Standalone SDK turn.failed ({ threadId, requestId, turnId }) during final environments.get MUST block merge
    await reset();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let envCalls1 = 0;
    h.harness.sdk.stub('environments.get', async () => {
      envCalls1 += 1;
      if (envCalls1 === 7) {
        await h.harness.behavior.emitThreadEvent('turn.failed', {
          threadId: 'thr_test',
          requestId: 'req_fail_20',
          turnId: 'turn_20',
          error: { message: 'boom', code: 'unknown' },
        } as any);
      }
      return {
        id: 'env_test',
        projectId: 'proj_test',
        path: '/project',
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      } as any;
    });
    const m1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r20-aif',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: false,
    }) as any;
    assert.equal(m1.ok, false, 'R20-01: standalone turn.failed (payload.threadId) must block merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R20-02: Simultaneous queuedMessageCount + FAIL #11 during final environments.get MUST persist FAIL #11 across 605 neutral events
    await reset();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let queued2 = 0;
    let envCalls2 = 0;
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_test',
      status: 'idle',
      queuedMessageCount: queued2,
      runtime: threadRuntime('idle'),
    }));
    h.harness.sdk.stub('environments.get', async () => {
      envCalls2 += 1;
      if (envCalls2 === 7) {
        queued2 = 1;
        currentEvents = [mkEvent(11, mkGate('fail', [planPath], 'r20-02-busy-fail'))];
      }
      return {
        id: 'env_test',
        projectId: 'proj_test',
        path: '/project',
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      } as any;
    });
    const m2First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r20-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2First.ok, false);
    queued2 = 0;
    currentEvents = Array.from({ length: 605 }, (_, i) => ({
      seq: 20 + i,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `neutral ${i}` } },
    }));
    const s2After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m2Second = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r20-aif',
      baseBranch: 'main',
      fingerprint: s2After.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2Second.ok, false, 'R20-02: FAIL #11 arriving with busy queue must persist across 605 neutral events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // R20-05: Replay after environment-directory-updated to /project-moved MUST NOT copy /project's FAIL #11 into /project-moved
    await reset();
    currentEvents = [
      mkEvent(11, mkGate('fail', [planPath], 'r20-05-old-dir-fail')),
      {
        seq: 12,
        createdAt: Date.now(),
        type: 'client/turn/requested',
        data: {
          initiator: 'system',
          systemMessageKind: 'environment-directory-updated',
          systemMessageSubject: { kind: 'directory', path: '/project-moved' },
          input: [{ type: 'text', text: 'Directory updated' }],
        },
      },
    ];
    h.value.root = '/project-moved';
    h.harness.sdk.stub('environments.get', async () => ({
      id: 'env_moved',
      projectId: 'proj_test',
      path: '/project-moved',
      hostId: 'host_test',
      status: 'ready',
      lifecycle: { phase: 'active' },
    }) as any);
    h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
      id: 'thr_test',
      projectId: 'proj_test',
      environmentId: 'env_moved',
      status: 'idle',
      runtime: threadRuntime('idle'),
    }));
    await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true });
    const movedRow = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND root_key = '/project-moved'`).get();
    assert.equal(movedRow, undefined, 'R20-05: pre-switch FAIL #11 must NOT contaminate /project-moved');

    // R20-06: Transient events.list failure during persistObservedBlockingGate falls back to real preOutputEvents (not [])
    await reset();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass') }]);
    currentEvents = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-verify "@.ai-factory/plans/another.md"' }] } },
    ];
    const s6 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outRead6 = false;
    h.harness.sdk.stub('threads.output', async () => {
      outRead6 = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('fail', ['server.ts'], 'r20-06-foreign'))}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async () => {
      if (outRead6) throw new Error('transient events.list error');
      return currentEvents as any;
    });
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r20-aif',
      baseBranch: 'main',
      fingerprint: s6.fingerprint,
      push: false,
    });
    const row6 = db.prepare(`SELECT seq, record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { seq: number; record_json: string };
    assert.equal(row6.seq, 10, 'R20-06: preOutputEvents must prevent another.md FAIL from poisoning demo.md when re-read fails');
    assert.equal(JSON.parse(row6.record_json).result.status, 'pass');
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-21 regressions (AI Factory): R21-01 /aif-review +check FAIL/PASS in history, R21-02 post-output request isolation, R21-03 /private/tmp alias, R21-04 stale output after env switch', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() }] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r21-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const checkoutHash = createHash('sha256').update(JSON.stringify(['host_test', '/project'])).digest('hex');
    const checkoutKey = `chat-checks-checkout:thr_test:${checkoutHash}`;
    const db = h.bb.storage.database();
    const mkGate = (status: 'pass' | 'fail', files = ['server.ts'], summary = 'r21') => ({
      schema_version: 1 as const,
      gate: 'review' as const,
      status,
      blocking: status === 'fail',
      blockers: status === 'fail' ? [{ id: `b21_${summary}`, severity: 'error' as const, summary }] : [],
      affected_files: files,
      suggested_next: { command: status === 'fail' ? '/aif-fix' : '/aif-commit', reason: summary },
    });
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });
    let currentEvents: any[] = [];
    const reset = async (root = '/project', envId = 'env_test') => {
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
      await h.bb.storage.kv.delete(checkoutKey);
      h.value.root = root;
      currentEvents = [];
      h.harness.sdk.stub('threads.events.list', async () => currentEvents as any);
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: envId,
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: envId,
        projectId: 'proj_test',
        path: root,
        hostId: 'host_test',
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
    };

    // R21-01: `/aif-review +check` + FAIL #12 with affected_files=['server.ts'] blocks merge; PASS #14 unblocks
    await reset();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass', [planPath], 'init') }]);
    currentEvents = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
      mkEvent(12, mkGate('fail', ['server.ts'], 'own-flag-fail')),
    ];
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r21-aif',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: false,
    }) as any;
    assert.equal(m1.ok, false, 'R21-01: /aif-review +check FAIL with server.ts must block merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // Superseding `/aif-review +check` + PASS #14 must unblock merge
    currentEvents = [
      ...currentEvents,
      { seq: 13, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
      mkEvent(14, mkGate('pass', ['server.ts'], 'own-flag-pass')),
    ];
    const s1Pass = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m1Pass = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r21-aif',
      baseBranch: 'main',
      fingerprint: s1Pass.fingerprint,
      push: false,
    }) as any;
    assert.equal(m1Pass.ok, true, 'R21-01: superseding /aif-review +check PASS #14 must unblock merge');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);

    // R21-02: Post-output request for another.md must NOT drop own FAIL observed via threads.output
    await reset();
    await h.bb.storage.kv.set(checkoutKey, [{ seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass', [planPath], 'init') }]);
    const ownFail = mkGate('fail', ['server.ts'], 'r21-02-own');
    currentEvents = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
    ];
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outRead2 = false;
    h.harness.sdk.stub('threads.output', async () => {
      outRead2 = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(ownFail)}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async () => {
      if (outRead2) {
        return [
          ...currentEvents,
          { seq: 13, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review "@.ai-factory/plans/another.md"' }] } },
        ] as any;
      }
      return currentEvents as any;
    });
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r21-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    });
    const row2 = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath) as { record_json: string };
    assert.equal(JSON.parse(row2.record_json).result.status, 'fail', 'R21-02: post-output request for another.md must NOT drop own FAIL');

    // R21-04: Stale threads.output FAIL after environment-directory-updated must NOT be persisted into /project-moved
    await reset('/project-moved', 'env_moved');
    currentEvents = [
      mkEvent(11, mkGate('fail', [planPath], 'stale-prev-dir')),
      {
        seq: 12,
        createdAt: Date.now(),
        type: 'client/turn/requested',
        data: {
          initiator: 'system',
          systemMessageKind: 'environment-directory-updated',
          systemMessageSubject: { kind: 'directory', path: '/project-moved' },
          input: [{ type: 'text', text: 'Directory updated' }],
        },
      },
    ];
    const s4 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(mkGate('fail', [planPath], 'stale-prev-dir'))}\n\`\`\`` }) as any);
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r21-aif',
      baseBranch: 'main',
      fingerprint: s4.fingerprint,
      push: false,
    });
    const movedSqlRow = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND root_key = '/project-moved'`).get();
    assert.equal(movedSqlRow, undefined, 'R21-04: stale pre-switch threads.output FAIL must NOT poison /project-moved SQLite');
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('round-22 regressions (AI Factory): R22-01 empty-text thread.idle sync, R22-02 ambiguous/short-name requests, R22-03 identical FAIL, R22-04 600-event eviction & zero ceiling, R22-05 simulated Linux server with macOS checkout', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    const planShortName = planPath.slice(planPath.lastIndexOf('/') + 1);
    h.value.phase = 'done';
    h.value.target!.tasks = h.value.target!.tasks.map(t => ({ ...t, done: true }));
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Selected Plan', updatedAt: new Date().toISOString() }] as any;
    h.value.worktree = {
      ...h.value.worktree,
      branch: 'feature/r22-aif',
      baseBranch: 'main',
      aheadOfBase: 2,
      hasTrackedUncommitted: false,
    };
    h.value.checks = [];
    h.value.actions = workflowActions(h.value);

    const db = h.bb.storage.database();
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const checkoutKeyFor = (root: string) =>
      `chat-checks-checkout:thr_test:${createHash('sha256').update(JSON.stringify(['host_test', normalizeWorkspaceDir(root)])).digest('hex')}`;
    const mkGate = (status: 'pass' | 'fail', files: string[], summary = 'r22') =>
      status === 'fail'
        ? {
            schema_version: 1 as const,
            gate: 'review' as const,
            status: 'fail' as const,
            blocking: true,
            blockers: [{ id: `b22_${summary}`, severity: 'error' as const, summary }],
            affected_files: files,
            suggested_next: { command: '/aif-fix', reason: 'fix' },
          }
        : {
            schema_version: 1 as const,
            gate: 'review' as const,
            status: 'pass' as const,
            blocking: false,
            blockers: [],
            affected_files: files,
            suggested_next: { command: '/aif-commit', reason: 'ok' },
          };
    const mkEvent = (seq: number, gateObj: ReturnType<typeof mkGate>) => ({
      seq,
      createdAt: Date.now(),
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    });
    const neutralEvents = (startSeq: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        seq: startSeq + i,
        createdAt: Date.now(),
        type: 'item/completed',
        data: { item: { type: 'agentMessage', text: `neutral ${startSeq + i}` } },
      }));

    let currentEvents: any[] = [];
    let activeRoot = '/project';
    let activeEnvId = 'env_test';
    let activeHostOs: any = null;
    const reset = async (root = '/project', envId = 'env_test', hostOs: any = null) => {
      activeRoot = root;
      activeEnvId = envId;
      activeHostOs = hostOs;
      h.value.root = root;
      h.hostCalls.length = 0;
      db.prepare('DELETE FROM aif_chat_check_history WHERE thread_id = ?').run('thr_test');
      for (const key of await h.bb.storage.kv.list('chat-checks')) {
        await h.bb.storage.kv.delete(key);
      }
      currentEvents = [];
      h.harness.sdk.stub('threads.get', async () => makeThreadResponse({
        id: 'thr_test',
        projectId: 'proj_test',
        environmentId: activeEnvId,
        status: 'idle',
        runtime: threadRuntime('idle'),
      }));
      h.harness.sdk.stub('environments.get', async () => ({
        id: activeEnvId,
        hostId: 'host_test',
        projectId: 'proj_test',
        path: activeRoot,
        status: 'ready',
        lifecycle: { phase: 'active' },
      }) as any);
      h.harness.sdk.stub('hosts.get', async () => ({
        id: 'host_test',
        os: activeHostOs,
      }) as any);
      h.harness.sdk.stub('threads.events.list', async (args: any) => {
        const sortedDesc = [...currentEvents].sort((a, b) => b.seq - a.seq);
        const before = args?.beforeSeq ? Number(args.beforeSeq) : Infinity;
        return sortedDesc.filter(r => r.seq < before).slice(0, Number(args?.limit ?? 100)) as any;
      });
      h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
      h.harness.sdk.stub('threads.interactions.list', async () => [] as any);
    };

    // 1. R22-01: thread.idle with empty lastAssistantText must persist FAIL #12 before 605 neutral events evict it
    await reset('/project', 'env_test');
    await h.bb.storage.kv.set(checkoutKeyFor('/project'), [
      { seq: 10, at: new Date().toISOString(), target: planPath, result: mkGate('pass', [planPath], 'init') },
    ]);
    currentEvents = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
      mkEvent(12, mkGate('fail', ['server.ts'], 'r22-01-idle-empty')),
    ];
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: '',
    });
    currentEvents = neutralEvents(100, 605);
    const s1 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m1 = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s1.fingerprint,
      push: false,
    }) as any;
    assert.equal(m1.ok, false, 'R22-01: empty-text thread.idle must persist FAIL #12 before 605 neutral events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 2. R22-02: two-plan ambiguous prompt must NOT clear FAIL #12, while `/aif-review <shortName>` MUST clear it
    await reset('/project', 'env_test');
    currentEvents = [
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
      mkEvent(12, mkGate('fail', ['server.ts'], 'r22-02-fail')),
      { seq: 13, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}" "@.ai-factory/plans/another.md"` }] } },
      mkEvent(14, mkGate('pass', ['server.ts'], 'r22-02-ambig-pass')),
    ];
    const s2 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m2Blocked = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s2.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2Blocked.ok, false, 'R22-02: ambiguous multi-plan PASS #14 must NOT clear FAIL #12');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    currentEvents = [
      ...currentEvents,
      { seq: 15, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review ${planShortName}` }] } },
      mkEvent(16, mkGate('pass', ['server.ts'], 'r22-02-short-pass')),
    ];
    const s2Pass = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m2Pass = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s2Pass.fingerprint,
      push: false,
    }) as any;
    assert.equal(m2Pass.ok, true, `R22-02: unambiguous /aif-review ${planShortName} PASS #16 must clear FAIL #12`);
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 1);

    // 3. R22-03: identical FAIL from threads.output after foreign FAIL #8 + own PASS #10 + own req #11 persists and blocks after 605 events
    await reset('/project', 'env_test');
    const identicalFail = mkGate('fail', ['server.ts'], 'same-json-fail');
    currentEvents = [
      { seq: 7, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review "@.ai-factory/plans/another.md"' }] } },
      mkEvent(8, identicalFail),
      { seq: 9, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
      mkEvent(10, mkGate('pass', ['server.ts'], 'own-pass-10')),
      { seq: 11, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
    ];
    const s3 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    h.harness.sdk.stub('threads.output', async () => ({ output: `\`\`\`aif-gate-result\n${JSON.stringify(identicalFail)}\n\`\`\`` }) as any);
    const m3First = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s3.fingerprint,
      push: false,
    }) as any;
    assert.equal(m3First.ok, false);
    h.harness.sdk.stub('threads.output', async () => ({ output: 'Готово.' }) as any);
    currentEvents = neutralEvents(100, 605);
    const s3After = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    const m3After = await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s3After.fingerprint,
      push: false,
    }) as any;
    assert.equal(m3After.ok, false, 'R22-03: own FAIL identical to old foreign FAIL #8 must persist and stay blocking after 605 events');
    assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);

    // 4. R22-04: 600 intermediate events + post-output request must NOT evict originating request or contaminate /project-moved
    await reset('/project', 'env_test');
    const r2204Fail = mkGate('fail', ['server.ts'], 'r22-04-eviction');
    currentEvents = [
      { seq: 10, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review "@.ai-factory/plans/another.md"' }] } },
    ];
    const s4a = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outRead4a = false;
    h.harness.sdk.stub('threads.output', async () => {
      outRead4a = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(r2204Fail)}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const list = outRead4a
        ? [
            ...neutralEvents(11, 599),
            { seq: 610, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
          ]
        : currentEvents;
      const sortedDesc = [...list].sort((a, b) => b.seq - a.seq);
      const before = args?.beforeSeq ? Number(args.beforeSeq) : Infinity;
      return sortedDesc.filter(r => r.seq < before).slice(0, Number(args?.limit ?? 100)) as any;
    });
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s4a.fingerprint,
      push: false,
    });
    const row4a = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND target_key = ?`).get(planPath);
    assert.equal(row4a, undefined, 'R22-04: 599 events + post-output own request must NOT attribute foreign FAIL to demo.md');

    await reset('/project-moved', 'env_moved');
    currentEvents = [
      { seq: 10, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
      mkEvent(11, r2204Fail),
      {
        seq: 12,
        createdAt: Date.now(),
        type: 'client/turn/requested',
        data: {
          initiator: 'system',
          systemMessageKind: 'environment-directory-updated',
          systemMessageSubject: { kind: 'directory', path: '/project-moved' },
          input: [{ type: 'text', text: 'Directory updated' }],
        },
      },
    ];
    const s4b = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    let outRead4b = false;
    h.harness.sdk.stub('threads.output', async () => {
      outRead4b = true;
      return { output: `\`\`\`aif-gate-result\n${JSON.stringify(r2204Fail)}\n\`\`\`` } as any;
    });
    h.harness.sdk.stub('threads.events.list', async (args: any) => {
      const list = outRead4b
        ? [
            ...currentEvents,
            { seq: 13, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: `/aif-review "@${planPath}"` }] } },
          ]
        : currentEvents;
      const sortedDesc = [...list].sort((a, b) => b.seq - a.seq);
      const before = args?.beforeSeq ? Number(args.beforeSeq) : Infinity;
      return sortedDesc.filter(r => r.seq < before).slice(0, Number(args?.limit ?? 100)) as any;
    });
    await h.harness.behavior.callRpc('mergeToBase', {
      threadId: 'thr_test',
      sourceBranch: 'feature/r22-aif',
      baseBranch: 'main',
      fingerprint: s4b.fingerprint,
      push: false,
    });
    const row4b = db.prepare(`SELECT record_json FROM aif_chat_check_history WHERE thread_id = 'thr_test' AND root_key = '/project-moved'`).get();
    assert.equal(row4b, undefined, 'R22-04: post-output request #13 after directory switch must NOT contaminate /project-moved');

    // 5. R22-05: simulated Linux server with macOS checkout `/Users/Me/Project` vs `/users/me/project` must still block FAIL #15
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      await reset('/users/me/project', 'env_mac', { family: 'macos', id: null, idLike: [], name: 'macOS', version: null });
      currentEvents = [
        {
          seq: 13,
          createdAt: Date.now(),
          type: 'client/turn/requested',
          data: {
            initiator: 'system',
            systemMessageKind: 'environment-directory-updated',
            systemMessageSubject: { kind: 'directory', path: '/Users/Me/Project' },
            input: [{ type: 'text', text: 'Directory updated' }],
          },
        },
        { seq: 14, createdAt: Date.now(), type: 'client/turn/requested', data: { input: [{ type: 'text', text: '/aif-review +check' }] } },
        mkEvent(15, mkGate('fail', ['server.ts'], 'r22-05-mac-case')),
      ];
      const s5 = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
      const m5 = await h.harness.behavior.callRpc('mergeToBase', {
        threadId: 'thr_test',
        sourceBranch: 'feature/r22-aif',
        baseBranch: 'main',
        fingerprint: s5.fingerprint,
        push: false,
      }) as any;
      assert.equal(m5.ok, false, 'R22-05: Linux server must still catch FAIL #15 on macOS case-aliased checkout');
      assert.equal(h.hostCalls.filter(c => c.method === 'mergeToBase').length, 0);
    } finally {
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    }
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('active child workers mark status busy and block duplicate run/handoff; cross-chat plan lock blocks launching same plan in another thread and clears on idle', async () => {
  const h = await setup();
  try {
    const planPath = h.value.target!.path;
    h.value.phase = 'implement';
    h.value.candidates = [{ path: planPath, kind: 'full', title: 'Services Site' }] as any;
    h.value.actions = workflowActions(h.value);

    // 1. Active child worker under thr_test makes status report activeChildren and rejects run & handoffLaunchPlan
    let childStatus: 'active' | 'idle' = 'active';
    h.harness.sdk.stub('threads.list', async (args: any) => {
      if (args?.parentThreadId === 'thr_test' && childStatus === 'active') {
        return [
          makeThreadResponse({
            id: 'thr_child_5',
            projectId: 'proj_test',
            environmentId: 'env_child_5',
            parentThreadId: 'thr_test',
            title: 'AIF · services-site · 5',
            status: 'active',
            runtime: threadRuntime('active'),
          }),
        ] as any;
      }
      return [] as any;
    });
    const stBusy = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: planPath, phase: 'implement', force: true }) as any;
    assert.equal(stBusy.activeChildren?.length, 1);
    assert.equal(stBusy.activeChildren?.[0]?.title, 'AIF · services-site · 5');
    await assert.rejects(
      () => h.harness.behavior.callRpc('run', {
        threadId: 'thr_test',
        target: planPath,
        phase: 'implement',
        fingerprint: stBusy.fingerprint,
        actionId: 'implement',
        requestId: '11111111-1111-4111-8111-111111111111',
      }),
      /ещё работает дочерний агент/,
    );
    await assert.rejects(
      () => h.harness.behavior.callRpc('handoffLaunchPlan', {
        threadId: 'thr_test',
        planPath,
      }),
      /ещё работает дочерний агент/,
    );

    // 2. Cross-chat plan lock: thr_other_parent owns active worker on same plan/checkout -> thr_test sees planActiveElsewhere and is blocked
    childStatus = 'idle';
    const { recordActivePlanWorker } = await import('../src/handoff/handoff-server-bridge.ts');
    const { normalizeWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
    const db = h.bb.storage.database();
    recordActivePlanWorker(db, {
      workerThreadId: 'thr_other_worker',
      parentThreadId: 'thr_other_parent',
      hostId: 'host_test',
      rootKey: normalizeWorkspaceDir('/project'),
      planPath,
      workerTitle: 'AIF · services-site · 5',
    });
    let otherWorkerStatus: 'active' | 'idle' = 'active';
    h.harness.sdk.stub('threads.get', async (args: any) => {
      if (args?.threadId === 'thr_other_worker') {
        return makeThreadResponse({
          id: 'thr_other_worker',
          projectId: 'proj_test',
          environmentId: 'env_other',
          parentThreadId: 'thr_other_parent',
          title: 'AIF · services-site · 5',
          status: otherWorkerStatus,
          runtime: threadRuntime(otherWorkerStatus),
        });
      }
      return makeThreadResponse({
        id: args?.threadId ?? 'thr_test',
        projectId: 'proj_test',
        environmentId: 'env_test',
        status: 'idle',
        runtime: threadRuntime('idle'),
      });
    });

    const stLocked = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: planPath, phase: 'implement', force: true }) as any;
    assert.equal(stLocked.activeChildren, undefined);
    assert.equal(stLocked.planActiveElsewhere?.threadId, 'thr_other_parent');
    assert.equal(stLocked.candidates?.[0]?.activeElsewhere?.threadId, 'thr_other_parent');
    await assert.rejects(
      () => h.harness.behavior.callRpc('run', {
        threadId: 'thr_test',
        target: planPath,
        phase: 'implement',
        fingerprint: stLocked.fingerprint,
        actionId: 'implement',
        requestId: '22222222-2222-4222-8222-222222222222',
      }),
      /план уже выполняется в другом чате/,
    );
    await assert.rejects(
      () => h.harness.behavior.callRpc('handoffLaunchPlan', {
        threadId: 'thr_test',
        planPath,
      }),
      { message: `План «${planPath}» уже выполняется в другом чате (AIF · services-site · 5). Дождитесь завершения или откройте тот чат.` },
    );

    // 3. Once thr_other_worker finishes (idle), stale lock auto-clears and thr_test is unlocked
    otherWorkerStatus = 'idle';
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({
        id: 'thr_other_worker',
        projectId: 'proj_test',
        environmentId: 'env_other',
        parentThreadId: 'thr_other_parent',
        status: 'idle',
        runtime: threadRuntime('idle'),
      }),
      lastAssistantText: 'Done',
    });
    const stUnlocked = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', force: true }) as any;
    assert.equal(stUnlocked.planActiveElsewhere, undefined);
    assert.equal(stUnlocked.candidates?.[0]?.activeElsewhere, undefined);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});
