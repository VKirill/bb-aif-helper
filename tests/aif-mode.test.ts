import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { mentionSearchContext, snapshot, threadRuntime } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';
import { childModel } from '../src/handoff/child-model.ts';
import { aifMentionItems, nextWorkflowModeCycle, normalizeScopePath, resolveCanonicalScope, resolveEffectiveWorkflowMode } from '../src/workflow/aif-mode.ts';
import { preThreadInstallPrompt } from '../src/workflow/basic-workflow.ts';

async function setup() {
  const value = snapshot(); value.actions = workflowActions(value);
  let output: string | null = null;
  let eventRows: any[] = [];
  const thread = makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') });
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      threads: { get: async () => thread,
        events: { list: async (args: any) => {
          let rows = eventRows.filter(r => !args.types || args.types.includes(r.type));
          if (args.afterSeq !== undefined) rows = rows.filter(r => r.seq > Number(args.afterSeq));
          if (args.beforeSeq !== undefined) rows = rows.filter(r => r.seq < Number(args.beforeSeq));
          return [...rows].sort((a, b) => args.order === 'desc' ? b.seq - a.seq : a.seq - b.seq).slice(0, Number(args.limit));
        } },
        output: async () => ({ output }), send: async () => ({}) as any, interactions: { list: async () => [] as any } },
      environments: { get: async () => ({ id: 'env_test', projectId: 'proj_test', path: '/project', hostId: 'host_test', status: 'ready', lifecycle: { phase: 'active' } }) as any },
    },
    experimental_callHostRpc: async () => structuredClone(value),
  });
  await plugin(h.bb);
  return { ...h,
    setOutput(text: string | null) { output = text; }, setEvents(rows: any[]) { eventRows = rows; } };
}
const agentContext = (parentThreadId: string | null = null, projectId = 'proj_test') =>
  makePluginAgentConfigurationContext({ project: { id: projectId }, thread: { parentThreadId } });
const turnRow = (seq: number) => ({ seq, type: 'client/turn/requested', data: { input: [] } });

test('mode instructions reach only top-level threads of an enabled project and contribute zero tokens when off', async () => {
  const h = await setup();
  try {
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    assert(provider, 'configure provider registered');
    // When mode is OFF, zero system instructions, tools, or skills are loaded.
    assert.deepEqual(provider(agentContext()), { tools: [], skills: [], instructions: '' });
    await h.harness.behavior.callRpc('setAifMode', { projectId: 'proj_test', on: true });
    const enabled = provider(agentContext());
    assert.deepEqual(enabled.tools, ['aif_chat_status']);
    assert.deepEqual(enabled.skills, ['aif-chat', 'aif-scout']);
    assert(enabled.instructions?.includes('## AI Factory mode'));
    assert(enabled.instructions?.includes('/aif-scout'));
    assert(enabled.instructions?.includes('offer `/aif-scout "<topic>"` as a next step'));
    assert.deepEqual(provider(agentContext('thr_parent')), { tools: [], skills: [], instructions: '' });
    assert.deepEqual(provider(agentContext(null, 'proj_other')), { tools: [], skills: [], instructions: '' });
    await h.harness.behavior.setSettings({ enabled: false });
    assert.equal(provider(agentContext()).instructions, '');
    assert.deepEqual(provider(agentContext()).skills, []);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('aifMode and setAifMode require exactly one target and flag mid-thread activation when turning on after prior turns', async () => {
  const h = await setup();
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    await assert.rejects(rpc('aifMode', {}));
    await assert.rejects(rpc('aifMode', { threadId: 'thr_test', projectId: 'proj_test' }));
    await assert.rejects(rpc('setAifMode', { on: true }));
    await assert.rejects(rpc('setAifMode', { threadId: 'thr_test', projectId: 'proj_test', on: true }));
    h.setEvents([turnRow(1)]);
    let view = await rpc('setAifMode', { threadId: 'thr_test', on: true }) as any;
    assert.deepEqual(view, { projectId: 'proj_test', on: true, configured: true, needsActivation: true });
    view = await rpc('setAifMode', { threadId: 'thr_test', on: false }) as any;
    assert.equal(view.on, false);
    assert.equal(view.needsActivation, undefined);
    view = await rpc('aifMode', { projectId: 'proj_test' }) as any;
    assert.deepEqual(view, { projectId: 'proj_test', on: false, configured: null });
    view = await rpc('aifMode', { threadId: 'thr_test' }) as any;
    assert.equal(view.configured, true);
    // Thread-local remember:false does not overwrite project default.
    view = await rpc('setAifMode', { threadId: 'thr_test', on: true, remember: false }) as any;
    assert.equal(view.on, true);
    assert.equal(view.needsActivation, true);
    const projView = await rpc('aifMode', { projectId: 'proj_test' }) as any;
    assert.equal(projView.on, false);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('the aif-mode mention provider finds the pill and resolves mode instructions', async () => {
  const h = await setup();
  try {
    const mention = h.harness.inspection.registrations.mentionProviders.find(p => p.id === 'aif-mode')!;
    assert(mention, 'mention provider registered');
    const search = async (query: string) => await Promise.resolve(mention.search(mentionSearchContext({ query, projectId: 'proj_test', threadId: 'thr_test' })));
    const found = await search('aif');
    assert.equal(found.length, 1); assert.equal(found[0].id, 'aif-mode');
    assert.deepEqual(await search('xyz'), []);
    const resolved = await Promise.resolve(mention.resolve('aif-mode'));
    assert.match(resolved.context, /## AI Factory mode/);
    assert.throws(() => mention.resolve('other'));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('fallback suggestions offer next actions only while the project mode is on', async () => {
  const h = await setup();
  try {
    h.setOutput('');
    let view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert.deepEqual(view.items, []);
    await h.harness.behavior.callRpc('setAifMode', { projectId: 'proj_test', on: true });
    view = await h.harness.behavior.callRpc('suggestions', { threadId: 'thr_test' }) as any;
    assert(view.items.length > 0);
    assert(view.items.every((i: any) => i.reason === 'Следующий шаг' && i.available));
    assert(view.items.some((i: any) => i.id === 'aif-improve'));
    assert(view.items.some((i: any) => i.id === 'aif-implement'));
    assert.equal(view.origin, 'plan', 'plan-derived chips are labelled as plan steps, not reply commands');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('childModel reports the requested model, a later provider fallback and choice mismatches', () => {
  const bb = { mode: 'bb' as const, providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high' };
  const bbVerify = { mode: 'bb' as const, providerId: 'anthropic', model: 'claude-opus-4-5', reasoning: 'medium' };
  const bbReview = { mode: 'bb' as const, providerId: 'openai', model: 'gpt-6.2-pro', reasoning: 'high' };
  const state = { choice: bb, research: { mode: 'self' as const }, research2: bb, research3: { mode: 'self' as const }, verify: bbVerify, review: bbReview };
  const self = { choice: { mode: 'self' as const }, research: { mode: 'self' as const }, research2: { mode: 'self' as const }, research3: { mode: 'self' as const }, verify: { mode: 'self' as const }, review: { mode: 'self' as const } };
  const request = (seq: number, model = 'gpt-6.2-sol', reasoningLevel: string | null = 'high') =>
    ({ seq, type: 'client/turn/requested', data: { execution: { model, ...(reasoningLevel ? { reasoningLevel } : {}) } } });
  const fallback = (seq: number, originalModel = 'gpt-6.2-sol', fallbackModel = 'gpt-6.2-mini') => ({ seq, type: 'provider/modelFallback',
    data: { originalModel, fallbackModel, reason: 'refusal' } });

  assert.deepEqual(childModel([request(1)], { title: 'AIF · demo · 1', providerId: 'codex' }, state),
    { execution: { model: 'gpt-6.2-sol', reasoning: 'high' }, fallback: null, mismatch: null });
  assert.deepEqual(childModel([fallback(2), request(1)], { title: 'AIF · demo · 1', providerId: 'codex' }, state).fallback,
    { from: 'gpt-6.2-sol', to: 'gpt-6.2-mini', reason: 'refusal' });
  assert.equal(childModel([request(2), fallback(1)], { title: 'AIF · demo · 1', providerId: 'codex' }, state).fallback, null);
  const wrong = childModel([request(1, 'gpt-6.2-luna')], { title: 'AIF · demo · 1', providerId: 'codex' }, state);
  assert.equal(wrong.mismatch, 'Ожидалась модель codex · gpt-6.2-sol');
  assert.equal(childModel([request(1)], { title: 'AIF research · plan · 2', providerId: 'codex' }, state).mismatch, null);
  assert.equal(childModel([request(1, 'anything')], { title: 'AIF · demo · 1', providerId: 'codex' }, self).mismatch, null);
  assert.equal(childModel([request(1, 'anything')], { title: 'Обычный тред', providerId: 'codex' }, state).mismatch, null);
  assert.equal(childModel([], { title: 'AIF · demo · 1', providerId: 'codex' }, state).execution, null);

  // Checker child threads: AIF verify · and AIF review ·
  assert.deepEqual(childModel([request(1, 'claude-opus-4-5', 'medium')], { title: 'AIF verify · plan', providerId: 'anthropic' }, state),
    { execution: { model: 'claude-opus-4-5', reasoning: 'medium' }, fallback: null, mismatch: null });
  assert.deepEqual(childModel([request(1, 'gpt-6.2-pro', 'high')], { title: 'AIF review · 3554a6451', providerId: 'openai' }, state),
    { execution: { model: 'gpt-6.2-pro', reasoning: 'high' }, fallback: null, mismatch: null });

  assert.equal(childModel([request(1, 'gpt-6.2-sol')], { title: 'AIF verify · plan', providerId: 'anthropic' }, state).mismatch,
    'Ожидалась модель anthropic · claude-opus-4-5');
  assert.equal(childModel([request(1, 'claude-opus-4-5')], { title: 'AIF verify · plan', providerId: 'codex' }, state).mismatch,
    'Ожидалась модель anthropic · claude-opus-4-5');
  assert.equal(childModel([request(1, 'gpt-6.2-sol')], { title: 'AIF review · 3554a6451', providerId: 'openai' }, state).mismatch,
    'Ожидалась модель openai · gpt-6.2-pro');
  assert.equal(childModel([request(1, 'gpt-6.2-pro')], { title: 'AIF review · 3554a6451', providerId: 'codex' }, state).mismatch,
    'Ожидалась модель openai · gpt-6.2-pro');

  assert.equal(childModel([request(1, 'anything')], { title: 'AIF verify · plan', providerId: 'codex' }, self).mismatch, null);
  assert.equal(childModel([request(1, 'anything')], { title: 'AIF review · 3554a6451', providerId: 'codex' }, self).mismatch, null);

  assert.deepEqual(
    childModel([fallback(2, 'claude-opus-4-5', 'claude-sonnet-4-5'), request(1, 'claude-opus-4-5', 'medium')], { title: 'AIF verify · plan', providerId: 'anthropic' }, state).fallback,
    { from: 'claude-opus-4-5', to: 'claude-sonnet-4-5', reason: 'refusal' });
  assert.deepEqual(
    childModel([fallback(2, 'gpt-6.2-pro', 'gpt-6.2-mini'), request(1, 'gpt-6.2-pro', 'high')], { title: 'AIF review · 3554a6451', providerId: 'openai' }, state).fallback,
    { from: 'gpt-6.2-pro', to: 'gpt-6.2-mini', reason: 'refusal' });
});

test('aif mention search matches term prefixes in both languages and nothing else', () => {
  for (const q of ['', ' AIF ', 'fac', 'фаб', 'реж', 'ai f']) assert.equal(aifMentionItems(q).length, 1, q);
  for (const q of ['xyz', 'aifx', 'plan']) assert.deepEqual(aifMentionItems(q), [], q);
});

test('aif-scout skill ties waiting to the launch method: wait-worker for BB threads, provider mechanism for native subagents, immediate save for sequential runs', async () => {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const skill = await readFile(join(import.meta.dirname, '..', 'skills', 'aif-scout', 'SKILL.md'), 'utf8');
  assert.match(skill, /дочерний BB-тред жди через `bb plugin run aif-chat wait-worker --worker <id> --json`/);
  assert.match(skill, /нативного субагента жди механизмом провайдера/);
  assert.match(skill, /при последовательном выполнении сразу сохраняй результат ветви в `corpus\/<angle-id>\.md`/);
});

test('scope path normalization and canonical resolution separate sections from project roots', () => {
  assert.equal(normalizeScopePath('/private/var/folders/demo/'), '/var/folders/demo');
  assert.equal(normalizeScopePath('C:\\Work\\Clients\\ett22.ru\\'), 'c:/Work/Clients/ett22.ru');

  const sources = [{ hostId: 'h1', path: '/workspace/clients' }];
  const rootScope = resolveCanonicalScope({ projectId: 'proj_c', hostId: 'h1', path: '/workspace/clients/', projectName: 'Клиенты' }, sources);
  assert.equal(rootScope.scopeLevel, 'project');
  assert.equal(rootScope.scopeKey, 'project:proj_c');
  assert.equal(rootScope.scopeLabel, 'Клиенты');

  const secScope = resolveCanonicalScope({ projectId: 'proj_c', hostId: 'h1', path: '/workspace/clients/ett22.ru/' }, sources);
  assert.equal(secScope.scopeLevel, 'section');
  assert.equal(secScope.scopeKey, 'folder:proj_c:h1:/workspace/clients/ett22.ru');
  assert.equal(secScope.scopeLabel, 'ett22.ru');

  const personal = resolveCanonicalScope({ projectId: 'proj_personal', hostId: 'h1', path: '/tmp/scratch' }, []);
  assert.equal(personal.scopeLevel, 'section');
  assert.equal(personal.scopeKey, 'folder:proj_personal:h1:/tmp/scratch');

  const store = new Map<string, 'off' | 'aif' | 'handoff'>([['project:proj_c', 'aif']]);
  const inherited = resolveEffectiveWorkflowMode(secScope, k => store.get(k) ?? null, false);
  assert.deepEqual(inherited, { mode: 'aif', matchedKey: 'project:proj_c', inherited: true, projectMode: 'aif' });
  store.set(secScope.scopeKey, 'handoff');
  const overridden = resolveEffectiveWorkflowMode(secScope, k => store.get(k) ?? null, false);
  assert.deepEqual(overridden, { mode: 'handoff', matchedKey: secScope.scopeKey, inherited: false, projectMode: 'aif' });
});

test('workflowMode remembers per-section modes independently, resolves project-folders folderId, and falls back for worktrees', async () => {
  const value = snapshot(); value.actions = workflowActions(value);
  const envs: Record<string, any> = {
    env_ett: { id: 'env_ett', projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients/ett22.ru', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: null },
    env_aura: { id: 'env_aura', projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients/aura-lab.ru', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: null },
    env_new: { id: 'env_new', projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients/new-site.ru', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: null },
    env_wt: { id: 'env_wt', projectId: 'proj_clients', hostId: 'h1', path: '/tmp/bb-wt/branch-1', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: true, environmentProviderId: 'git-worktree' },
  };
  const threads: Record<string, any> = {
    thr_ett: makeThreadResponse({ id: 'thr_ett', projectId: 'proj_clients', environmentId: 'env_ett', status: 'idle', runtime: threadRuntime('idle') }),
    thr_aura: makeThreadResponse({ id: 'thr_aura', projectId: 'proj_clients', environmentId: 'env_aura', status: 'idle', runtime: threadRuntime('idle') }),
    thr_new: makeThreadResponse({ id: 'thr_new', projectId: 'proj_clients', environmentId: 'env_new', status: 'idle', runtime: threadRuntime('idle') }),
    thr_wt: makeThreadResponse({ id: 'thr_wt', projectId: 'proj_clients', environmentId: 'env_wt', status: 'idle', runtime: threadRuntime('idle') }),
  };
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      threads: { get: async ({ threadId }: { threadId: string }) => threads[threadId], events: { list: async () => [] }, output: async () => ({ output: null }), interactions: { list: async () => [] } },
      environments: { get: async ({ environmentId }: { environmentId: string }) => envs[environmentId] },
      projects: { get: async () => ({ id: 'proj_clients', kind: 'standard', name: 'Клиенты', gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
        sources: [{ id: 's1', projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }) },
      plugins: { callRpc: async ({ pluginId, method }: any) => {
        if (pluginId === 'project-folders' && method === 'list') {
          return { folders: [{ id: 'fld_ett', projectId: 'proj_clients', hostId: 'h1', path: '/workspace/clients/ett22.ru', name: 'ETT22' }] };
        }
        throw new Error('unexpected rpc');
      } },
    },
    experimental_callHostRpc: async () => structuredClone(value),
  });
  await plugin(h.bb);
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;

    // Set Handoff on ett22.ru and AI Factory on aura-lab.ru.
    const ettMode = await rpc('setWorkflowMode', { threadId: 'thr_ett', mode: 'handoff' }) as any;
    assert.equal(ettMode.mode, 'handoff');
    assert.equal(ettMode.scopeLevel, 'section');
    assert.equal(ettMode.scopeLabel, 'ett22.ru');
    assert.equal(ettMode.inherited, false);

    const auraMode = await rpc('setAifMode', { threadId: 'thr_aura', on: true }) as any;
    assert.equal(auraMode.on, true);

    // Sibling section new-site.ru stays off until project default changes.
    assert.equal((await rpc('workflowMode', { threadId: 'thr_new' }) as any).mode, 'off');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_new' }) as any).inherited, true);

    // Querying by project-folders folderId hits the exact same ett22.ru section record.
    const byFolder = await rpc('workflowMode', { projectId: 'proj_clients', folderId: 'fld_ett' }) as any;
    assert.equal(byFolder.mode, 'handoff');
    assert.equal(byFolder.scopeKey, ettMode.scopeKey);
    assert.equal(byFolder.scopeLabel, 'ETT22');

    // bb.agents.configure injects AI Factory instructions ONLY for aura-lab.ru.
    const cfg = (path: string, envId = 'env_cfg') => provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_clients' }, host: { id: 'h1' }, environment: { id: envId, path }, thread: { parentThreadId: null },
    })).instructions ?? '';
    assert.match(cfg('/workspace/clients/aura-lab.ru', 'env_aura'), /## AI Factory mode/);
    assert.doesNotMatch(cfg('/workspace/clients/ett22.ru', 'env_ett'), /## AI Factory mode/);
    assert.doesNotMatch(cfg('/workspace/clients/new-site.ru', 'env_new'), /## AI Factory mode/);

    // Set project-level default to 'aif': new-site.ru and worktree inherit 'aif', ett22.ru keeps 'handoff'.
    await rpc('setWorkflowMode', { projectId: 'proj_clients', mode: 'aif' });
    assert.equal((await rpc('workflowMode', { threadId: 'thr_new' }) as any).mode, 'aif');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_wt' }) as any).mode, 'aif');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_wt' }) as any).scopeLevel, 'project');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_ett' }) as any).mode, 'handoff');
    assert.match(cfg('/tmp/bb-wt/branch-1', 'env_wt'), /## AI Factory mode/);

    // Reset ett22.ru back to project inheritance.
    const reset = await rpc('setWorkflowMode', { threadId: 'thr_ett', mode: null }) as any;
    assert.equal(reset.mode, 'aif');
    assert.equal(reset.inherited, true);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('zero-token OFF mode grants aif_chat_status and plugin skills after an explicit panel run, and setWorkflowMode clears thread overrides', async () => {
  const h = await setup();
  try {
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    const ctxFor = (id: string) => makePluginAgentConfigurationContext({ project: { id: 'proj_test' }, thread: { id, parentThreadId: null } });
    assert.deepEqual(provider(ctxFor('thr_test')), { tools: [], skills: [], instructions: '' });
    await h.harness.behavior.callRpc('setAifMode', { threadId: 'thr_test', on: true, remember: false });
    assert.ok(provider(ctxFor('thr_test')).instructions?.includes('## AI Factory mode'));
    await h.harness.behavior.callRpc('setWorkflowMode', { threadId: 'thr_test', mode: 'off' });
    assert.deepEqual(provider(ctxFor('thr_test')), { tools: [], skills: [], instructions: '' });

    const s = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '', phase: 'unknown' }) as any;
    await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test',
      target: s.target?.path ?? '',
      phase: 'unknown',
      actionId: 'scout',
      fingerprint: s.fingerprint,
      requestId: '11111111-1111-4111-8111-111111111111',
      researchTask: 'test scout topic',
    });
    const afterPanel = provider(ctxFor('thr_test'));
    assert.deepEqual(afterPanel.tools, ['aif_chat_status']);
    assert.ok(afterPanel.skills?.includes('aif-scout'));
    assert.equal(afterPanel.instructions, '');
    assert.deepEqual(provider(ctxFor('thr_other_off')), { tools: [], skills: [], instructions: '' });
  } finally { await h.harness.lifecycle.dispose(); }
});

test('systemInstructionsPreview returns exact tools, skills and instructions matching bb.agents.configure and reflects enabled setting', async () => {
  const h = await setup();
  try {
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    await h.harness.behavior.callRpc('setAifMode', { projectId: 'proj_test', on: true });
    const liveAif = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      thread: { id: 'thr_preview', parentThreadId: null },
      provider: { id: 'claude-code', model: 'claude-opus', capabilities: { supportsNativeUserQuestion: true } },
    }));
    const liveNonNativeAif = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      thread: { id: 'thr_preview', parentThreadId: null },
      provider: { id: 'antigravity-pool', model: 'gemini-4-neon', capabilities: { supportsNativeUserQuestion: false } },
    }));
    const preview = await h.harness.behavior.callRpc('systemInstructionsPreview', {}) as any;
    assert.equal(preview.enabled, true);
    assert.deepEqual(preview.modes.off.tools, []);
    assert.deepEqual(preview.modes.off.skills, []);
    assert.equal(preview.modes.off.instructions, '');
    assert.deepEqual(preview.modes.aif.tools, liveAif.tools);
    assert.deepEqual(preview.modes.aif.skills, liveAif.skills);
    assert.equal(preview.modes.aif.instructions, liveAif.instructions);
    assert.match(liveNonNativeAif.instructions ?? '', /bb-bridge:AskUserQuestion/);
    assert.equal(liveAif.instructions?.includes('bb-bridge:AskUserQuestion'), false);
    assert.match(preThreadInstallPrompt({ providerId: 'antigravity-pool' }), /--agents claude,antigravity --skills all --symlinks/);
    assert.match(preThreadInstallPrompt({ providerId: 'codex' }), /--agents claude,antigravity,codex --skills all --symlinks/);
    assert.deepEqual(preview.modes.handoff.tools, ['handoff_start']);
    assert.deepEqual(preview.modes.handoff.skills, []);
    assert.match(preview.modes.handoff.instructions, /Handoff/);
    assert.match(preview.modes.handoff.stageNote, /AskUserQuestion/);

    await h.harness.behavior.setSettings({ enabled: false });
    const disabledPreview = await h.harness.behavior.callRpc('systemInstructionsPreview', {}) as any;
    assert.equal(disabledPreview.enabled, false);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('delegation works with projectId scope before any thread exists', async () => {
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      projects: { get: async () => ({ id: 'proj_pre', kind: 'standard', name: 'Pre', gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
        sources: [{ id: 's1', projectId: 'proj_pre', hostId: 'h1', path: '/workspace/pre', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }) },
      providers: {
        list: async () => [{ id: 'codex', displayName: 'Codex', available: true }],
        models: async () => ({ providers: [{ id: 'codex', available: true }], models: [{ model: 'gpt-6.2-sol', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }),
      },
    },
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'delegation') return { choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify: { mode: 'self' }, review: { mode: 'self' }, configured: true, foreign: null, error: null };
      throw new Error(method);
    },
  });
  await plugin(h.bb);
  try {
    const del = await h.harness.behavior.callRpc('delegation', { projectId: 'proj_pre' }) as any;
    assert.equal(del.configured, true);
    assert.deepEqual(del.children, []);
    assert.deepEqual(del.providers, [{ id: 'codex', name: 'Codex' }]);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('section-level AI Factory mode applies on the very first turn via message.dispatch sectionId, and manual @AI Factory grants aif_chat_status in Off mode', async () => {
  const { makeMessageDispatchHookContext } = await import('@get-bb/plugin-sdk/testing');
  const h = await setup();
  try {
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    const hook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    // Project is OFF, but section sec_aif has workflow mode 'aif'.
    h.bb.storage.database().prepare('INSERT OR REPLACE INTO workflow_modes(scope_key,project_id,mode,updated_at) VALUES (?,?,?,?)')
      .run('section:proj_test:sec_aif', 'proj_test', 'aif', Date.now());

    // First turn arrives via message.dispatch BEFORE any aifMode/workflowMode UI RPC for this thread.
    assert.equal((await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_sec_first', sectionId: 'sec_aif', status: 'pending' },
      project: { id: 'proj_test' },
      environment: { id: 'env_sec_wt', isWorktree: true, environmentProviderId: 'git-worktree', path: '/workspace/proj' },
      initiator: 'user',
      input: { text: 'начни работу', blocks: [{ type: 'text', text: 'начни работу', mentions: [] }] },
    }))).action, 'proceed');
    const secCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      thread: { id: 'thr_sec_first', parentThreadId: null },
      environment: { id: 'env_sec_wt', path: '/workspace/proj' },
    }));
    assert.deepEqual(secCfg.tools, ['aif_chat_status']);
    assert.deepEqual(secCfg.skills, ['aif-chat', 'aif-scout']);
    assert.match(secCfg.instructions ?? '', /AI Factory mode/);

    // Manual @AI Factory mention in an Off thread grants aif_chat_status + plugin skills.
    const aifResource = { kind: 'plugin' as const, pluginId: 'aif-chat', itemId: 'aif-mode:aif-mode', label: 'AI Factory' };
    assert.equal((await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_manual_off', sectionId: null, status: 'pending' },
      project: { id: 'proj_test' },
      initiator: 'user',
      input: { text: '@AI Factory проверь план', blocks: [{ type: 'text', text: '@AI Factory проверь план', mentions: [{ start: 0, end: 11, resource: aifResource }] }] },
    }))).action, 'proceed');
    const manualCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      thread: { id: 'thr_manual_off', parentThreadId: null },
    }));
    assert.deepEqual(manualCfg.tools, ['aif_chat_status']);
    assert.deepEqual(manualCfg.skills, ['aif-chat', 'aif-scout']);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('setWorkflowMode in an open thread flags mid-thread AI Factory activation after Off -> AI Factory and preserves lastActiveMode across Off', async () => {
  const planner = { providerId: 'codex', model: 'plan', reasoningLevel: 'high' };
  const thread = makeThreadResponse({ id: 'thr_sync', projectId: 'proj_sync', environmentId: 'env_sync', providerId: 'codex', status: 'idle', runtime: threadRuntime('idle') });
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method }) => {
      if (method === 'status') return structuredClone(snapshot);
      throw new Error(method);
    },
  });
  h.harness.sdk.stub('threads.get', () => thread);
  h.harness.sdk.stub('threads.list', () => [thread]);
  h.harness.sdk.stub('threads.interactions.list', () => []);
  h.harness.sdk.stub('threads.defaultExecutionOptions', () => planner);
  h.harness.sdk.stub('threads.events.list', ({ types }: { types?: string[] }) =>
    types?.includes('client/turn/requested') ? [{ seq: 1, type: 'client/turn/requested', data: { initiator: 'user', input: [] } }] : []);
  h.harness.sdk.stub('threads.stop', () => ({ ok: true }));
  h.harness.sdk.stub('threads.update', () => thread);
  h.harness.sdk.stub('environments.get', () => ({ id: 'env_sync', projectId: 'proj_sync', hostId: 'h1', path: '/workspace/proj', status: 'ready', lifecycle: { phase: 'active' } }));
  h.harness.sdk.stub('projects.get', () => ({ id: 'proj_sync', kind: 'standard', name: 'Proj Sync', gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
    sources: [{ id: 's1', projectId: 'proj_sync', hostId: 'h1', path: '/workspace/proj', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }));
  h.harness.sdk.stub('providers.models', async () => ({ providers: [{ id: 'codex', available: true }], models: [{ model: 'plan', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] }));
  await plugin(h.bb);
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);

    // Off -> AI Factory in Settings flags needsActivation so the orange activation card appears.
    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'off' });
    let aif = await rpc('aifMode', { threadId: 'thr_sync' }) as any;
    assert.equal(aif.on, false);
    assert.equal(aif.needsActivation, undefined);

    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'aif' });
    aif = await rpc('aifMode', { threadId: 'thr_sync' }) as any;
    assert.equal(aif.on, true);
    assert.equal(aif.needsActivation, true);

    // Switching Settings to Handoff clears AI Factory activation card, immediately arms Handoff on this thread,
    // and preserves lastActiveMode='handoff' across Off.
    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'handoff' });
    aif = await rpc('aifMode', { threadId: 'thr_sync' }) as any;
    assert.equal(aif.on, false);
    assert.equal(aif.needsActivation, undefined);
    const armedHandoff = await rpc('handoffMode', { threadId: 'thr_sync' }) as any;
    assert.equal(armedHandoff.mode, 'armed');
    assert.ok(armedHandoff.activation, 'setWorkflowMode(handoff) in an open thread must arm Handoff immediately');

    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'off' });
    const afterOff = await rpc('workflowMode', { threadId: 'thr_sync' }) as any;
    assert.equal(afterOff.mode, 'off');
    assert.equal(afterOff.lastActiveMode, 'handoff');
    const disarmedAfterOff = await rpc('handoffMode', { threadId: 'thr_sync' }) as any;
    assert.equal(disarmedAfterOff.mode, 'stopped');
    assert.equal(
      await rpc('handoffStatus', { threadId: 'thr_sync' }),
      null,
      'disarming an armed thread without a Handoff run must not produce a stopped Handoff card',
    );

    // Enabling Handoff directly and stopping it via stopHandoff without starting a run must also keep handoffStatus null.
    await rpc('enableHandoff', { threadId: 'thr_sync', previous: null });
    assert.equal((await rpc('handoffMode', { threadId: 'thr_sync' }) as any).mode, 'armed');
    await rpc('stopHandoff', { threadId: 'thr_sync', toAif: false });
    assert.equal((await rpc('handoffMode', { threadId: 'thr_sync' }) as any).mode, 'stopped');
    assert.equal(
      await rpc('handoffStatus', { threadId: 'thr_sync' }),
      null,
      'stopHandoff on an armed thread without a run must return null handoffStatus',
    );

    // Switching Handoff (armed) -> AI Factory disarms Handoff and re-flags needsActivation.
    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'handoff' });
    assert.equal((await rpc('handoffMode', { threadId: 'thr_sync' }) as any).mode, 'armed');
    await rpc('setWorkflowMode', { threadId: 'thr_sync', mode: 'aif' });
    aif = await rpc('aifMode', { threadId: 'thr_sync' }) as any;
    assert.equal(aif.on, true);
    assert.equal(aif.needsActivation, true);
    assert.equal((await rpc('handoffMode', { threadId: 'thr_sync' }) as any).mode, 'stopped');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('new-thread aifMode probes workspace within project sources and refuses probing paths outside project sources', async () => {
  const probedRoots: string[] = [];
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }: any) => {
      if (method === 'probeWorkspace') {
        probedRoots.push(input.root);
        return {
          exists: true,
          configured: input.root.endsWith('/ready'),
          isEmpty: input.root.endsWith('/empty'),
          hasGit: !input.root.endsWith('/empty'),
          hasGitHead: input.root.endsWith('/ready'),
        };
      }
      if (method === 'delegation') {
        return { configured: true, choice: { mode: 'self' }, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify: { mode: 'self' }, review: { mode: 'self' }, parallel: 1, foreign: null, error: null };
      }
      return structuredClone(snapshot);
    },
  });
  h.harness.sdk.stub('projects.get', () => ({
    id: 'proj_probe', kind: 'standard', name: 'Products', gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
    sources: [{ id: 's1', projectId: 'proj_probe', hostId: 'h1', path: '/workspace/products', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }));
  h.harness.sdk.stub('providers.list', async () => []);
  await plugin(h.bb);
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);

    // Allowed child section inside project source: probed cleanly.
    const emptyView = await rpc('aifMode', { projectId: 'proj_probe', hostId: 'h1', path: '/workspace/products/empty' }) as any;
    assert.equal(emptyView.configured, false);
    assert.deepEqual(emptyView.workspace, { exists: true, configured: false, isEmpty: true, hasGit: false, hasGitHead: false });

    const readyView = await rpc('aifMode', { projectId: 'proj_probe', hostId: 'h1', path: '/workspace/products/ready' }) as any;
    assert.equal(readyView.configured, true);
    assert.deepEqual(readyView.workspace, { exists: true, configured: true, isEmpty: false, hasGit: true, hasGitHead: true });

    // Path outside project sources: never sent to host probeWorkspace.
    const outsideView = await rpc('aifMode', { projectId: 'proj_probe', hostId: 'h1', path: '/etc/secret' }) as any;
    assert.equal(outsideView.configured, null);
    assert.equal(outsideView.workspace, undefined);
    assert.deepEqual(probedRoots, ['/workspace/products/empty', '/workspace/products/ready']);

    // resolveTarget (used by delegation) also accepts child section paths and rejects outside paths.
    const childDelegation = await rpc('delegation', { projectId: 'proj_probe', hostId: 'h1', path: '/workspace/products/seo/semantika-web' }) as any;
    assert.ok(childDelegation);
    await assert.rejects(
      rpc('delegation', { projectId: 'proj_probe', hostId: 'h1', path: '/etc/secret' }),
      /не принадлежат проекту/,
    );
  } finally { await h.harness.lifecycle.dispose(); }
});

test('explicit @AI Factory mention on a new thread in Handoff mode grants aif_chat_status, skills, and AI Factory instructions', async () => {
  const { makeMessageDispatchHookContext } = await import('@get-bb/plugin-sdk/testing');
  const h = await setup();
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    const hook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    await rpc('setWorkflowMode', { projectId: 'proj_test', mode: 'handoff' });

    const aifResource = { kind: 'plugin' as const, pluginId: 'aif-chat', itemId: 'aif-mode:aif-mode', label: 'AI Factory' };
    assert.equal((await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_setup_handoff', sectionId: null, status: 'pending' },
      project: { id: 'proj_test' },
      initiator: 'user',
      input: { text: '@AI Factory Установи AI Factory', blocks: [{ type: 'text', text: '@AI Factory Установи AI Factory', mentions: [{ start: 0, end: 11, resource: aifResource }] }] },
    }))).action, 'proceed');

    const cfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      thread: { id: 'thr_setup_handoff', parentThreadId: null },
    }));
    assert.deepEqual(cfg.tools, ['aif_chat_status']);
    assert.deepEqual(cfg.skills, ['aif-chat', 'aif-scout']);
    assert.match(cfg.instructions ?? '', /aif_chat_status/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('handoffLaunchPlan spawns a new top-level Handoff thread adopting an existing plan, skips planning, and guards duplicate checkout runs', async () => {
  const { makeMessageDispatchHookContext } = await import('@get-bb/plugin-sdk/testing');
  const sourceThread = makeThreadResponse({
    id: 'thr_plan_src',
    projectId: 'proj_launch',
    sectionId: 'sec_demo',
    environmentId: 'env_launch',
    providerId: 'antigravity-pool',
    status: 'idle',
    runtime: threadRuntime('idle'),
  });
  const spawnedArgs: any[] = [];
  let spawnCounter = 0;
  let dispatchHook!: (ctx: any) => unknown;

  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    experimental_callHostRpc: async ({ method, input }: any) => {
      if (method === 'hwaReadTextFile') {
        assert.equal(input.targetPath, '.ai-factory/plans/feature-demo.md');
        return { ok: true, value: '# Feature Demo\n\n- [ ] Task 1: Build demo\n- [x] Task 2: Setup\n' };
      }
      if (method === 'hwaGetProjectConfig') {
        return {
          ok: true,
          value: {
            paths: {
              plan: '.ai-factory/PLAN.md',
              plans: '.ai-factory/plans/',
              fix_plan: '.ai-factory/FIX_PLAN.md',
              roadmap: '.ai-factory/ROADMAP.md',
              description: '.ai-factory/DESCRIPTION.md',
              architecture: '.ai-factory/ARCHITECTURE.md',
              docs: 'docs/',
              research: '.ai-factory/RESEARCH.md',
              rules_file: '.ai-factory/RULES.md',
              security: '.ai-factory/SECURITY.md',
              references: '.ai-factory/references/',
              patches: '.ai-factory/patches/',
              evolutions: '.ai-factory/evolutions/',
              evolution: '.ai-factory/evolution/',
              specs: '.ai-factory/specs/',
              rules: '.ai-factory/rules/',
              qa: '.ai-factory/qa/',
            },
            git: { enabled: true, base_branch: 'main', create_branches: true, branch_prefix: 'feature/', skip_push_after_commit: false, strict_base_update: false },
            language: { ui: 'ru', artifacts: 'ru', technical_terms: 'keep' },
            workflow: { auto_create_dirs: true, plan_id_format: 'slug', analyze_updates_architecture: true, architecture_updates_roadmap: true, verify_mode: 'normal' },
            task_defaults: { autoMode: null, plannerMode: null, skipReview: null, useSubagents: null, planTests: null, maxReviewIterations: null },
          },
        };
      }
      if (method === 'hwaGetCurrentBranch') {
        return { ok: true, value: 'feature/demo' };
      }
      if (method === 'hwaGitStatus') {
        return { ok: true, value: { isRepo: true, branch: 'feature/demo', headSha: 'abc123', dirtyFiles: [] } };
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    },
  });

  h.harness.sdk.stub('threads.get', ({ threadId }: { threadId: string }) =>
    threadId === 'thr_plan_src'
      ? sourceThread
      : makeThreadResponse({ id: threadId, projectId: 'proj_launch', sectionId: 'sec_demo', environmentId: 'env_launch', providerId: 'antigravity-pool', status: 'idle', runtime: threadRuntime('idle') }),
  );
  h.harness.sdk.stub('threads.list', () => [sourceThread]);
  const sentOriginMessages: any[] = [];
  h.harness.sdk.stub('threads.send', async (args: any) => {
    sentOriginMessages.push(args);
    return { messageId: 'msg_imported' };
  });
  h.harness.sdk.stub('threads.events.list', ({ threadId }: any) => (
    threadId === 'thr_plan_src'
      ? [
          { seq: 2, type: 'item/completed', data: { item: { type: 'agentMessage', text: 'Согласовали использовать строгий парсер без регрессий.' } } },
          { seq: 1, type: 'client/turn/requested', data: { input: [{ type: 'text', text: 'Нужно сделать аккуратно и покрыть тестами.' }] } },
        ]
      : []
  ));
  h.harness.sdk.stub('threads.interactions.list', () => []);
  h.harness.sdk.stub('environments.get', () => ({
    id: 'env_launch',
    projectId: 'proj_launch',
    hostId: 'h1',
    path: '/workspace/demo',
    status: 'ready',
    lifecycle: { phase: 'active' },
  }));
  h.harness.sdk.stub('projects.get', async () => ({
    id: 'proj_launch',
    kind: 'standard',
    name: 'Launch Demo',
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    sources: [{ id: 's1', projectId: 'proj_launch', hostId: 'h1', path: '/workspace/demo', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
  }));
  let failNextSpawn = false;
  let onSpawnAfterDispatch: ((newId: string) => Promise<void>) | null = null;
  h.harness.sdk.stub('threads.spawn', async (args: any) => {
    spawnedArgs.push(args);
    spawnCounter += 1;
    const newId = failNextSpawn ? 'thr_hoff_aborted' : `thr_hoff_${spawnCounter}`;
    await dispatchHook(makeMessageDispatchHookContext({
      thread: { id: newId, sectionId: args.sectionId ?? null, providerId: args.providerId ?? 'antigravity-pool', status: 'pending' },
      project: { id: args.projectId },
      initiator: 'user',
      input: { text: args.input[0].text, blocks: args.input },
    }));
    if (onSpawnAfterDispatch) await onSpawnAfterDispatch(newId);
    if (failNextSpawn) {
      failNextSpawn = false;
      throw new Error('simulated spawn failure');
    }
    return makeThreadResponse({ id: newId, projectId: args.projectId, sectionId: args.sectionId ?? null, environmentId: 'env_launch', providerId: 'antigravity-pool', status: 'idle', runtime: threadRuntime('idle') });
  });

  await plugin(h.bb);
  dispatchHook = h.harness.inspection.registrations.hooks['message.dispatch']!;
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;

    // Reject path traversal and non-.md paths
    await assert.rejects(
      rpc('handoffLaunchPlan', { threadId: 'thr_plan_src', planPath: '../secret.md' }),
      /относительный путь/,
    );
    await assert.rejects(
      rpc('handoffLaunchPlan', { threadId: 'thr_plan_src', planPath: '.ai-factory/plans/ultra-dir' }),
      /относительный путь/,
    );

    const res = await rpc('handoffLaunchPlan', {
      threadId: 'thr_plan_src',
      planPath: '.ai-factory/plans/feature-demo.md',
      planTitle: 'Feature Demo',
      planKind: 'full',
      verifyOnly: false,
    }) as any;

    assert.equal(res.threadId, 'thr_hoff_1');
    assert.ok(res.taskId);
    assert.equal(res.status, 'plan_ready');
    assert.equal(spawnedArgs.length, 1);
    assert.equal(spawnedArgs[0].sectionId, 'sec_demo');
    assert.equal(spawnedArgs[0].title, 'HOFF · Feature Demo');
    assert.equal(spawnedArgs[0].parentThreadId, undefined);
    assert.deepEqual(spawnedArgs[0].environment, { type: 'reuse', environmentId: 'env_launch' });

    // Parent thread already gets background-coordinator instructions immediately after dispatch
    const cfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_launch' },
      thread: { id: 'thr_hoff_1', parentThreadId: null },
    }));
    assert.match(cfg.instructions ?? '', /Координатор ведёт задачу в фоне/);
    assert.deepEqual(cfg.tools, ['handoff_start']);

    // Handoff status on the new thread reflects adopted plan_ready task with preserved branch & originThreadId
    const status = await rpc('handoffStatus', { threadId: 'thr_hoff_1' }) as any;
    assert.equal(status.id, res.taskId);
    assert.equal(status.status, 'plan_ready');
    assert.equal(status.branchName, 'feature/demo');
    assert.equal(status.planPath, '.ai-factory/plans/feature-demo.md');
    assert.equal(status.originThreadId, 'thr_plan_src');

    // Origin discussion context was attached as an agent-only block on spawn
    assert.equal(spawnedArgs[0].input.length, 2);
    assert.equal(spawnedArgs[0].input[1].visibility, 'agent-only');
    assert.match(spawnedArgs[0].input[1].text, /@thread:thr_plan_src/);
    assert.match(spawnedArgs[0].input[1].text, /Согласовали использовать строгий парсер/);

    // Origin thread gets live linked status via handoffOriginLink and silent <aif-linked-handoff> context in agents.configure
    const originLink = await rpc('handoffOriginLink', { threadId: 'thr_plan_src' }) as any;
    assert.equal(originLink.handoffThreadId, 'thr_hoff_1');
    assert.equal(originLink.originThreadId, 'thr_plan_src');
    assert.equal(originLink.planTitle, 'Feature Demo');
    assert.equal(originLink.status, 'plan_ready');
    assert.deepEqual(originLink.checklistProgress, { completed: 1, total: 2 });
    assert.equal(originLink.importedAt, null);

    const originCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_launch' },
      thread: { id: 'thr_plan_src', parentThreadId: null },
    }));
    assert.match(originCfg.instructions ?? '', /<aif-linked-handoff>/);
    assert.match(originCfg.instructions ?? '', /@thread:thr_hoff_1/);

    // Importing summary sends a visible Markdown digest + agent-only note into the origin thread and marks importedAt
    const imported = await rpc('handoffImportSummary', {
      threadId: 'thr_plan_src',
      handoffThreadId: 'thr_hoff_1',
    }) as any;
    assert.equal(imported.ok, true);
    assert.equal(imported.sent, true);
    assert.equal(sentOriginMessages.length, 1);
    assert.equal(sentOriginMessages[0].threadId, 'thr_plan_src');
    assert.match(sentOriginMessages[0].input[0].text, /@thread:thr_hoff_1/);
    assert.equal(sentOriginMessages[0].input[1].visibility, 'agent-only');
    const originLinkAfterImport = await rpc('handoffOriginLink', { threadId: 'thr_plan_src' }) as any;
    assert.ok(originLinkAfterImport.importedAt);

    // Second launch on the same checkout while Handoff is active must be rejected
    await assert.rejects(
      rpc('handoffLaunchPlan', {
        threadId: 'thr_plan_src',
        planPath: '.ai-factory/plans/feature-demo.md',
        planTitle: 'Feature Demo',
        planKind: 'full',
      }),
      /уже запущен активный цикл Handoff/,
    );

    // Stop the first run with toAif=true, then launch with verifyOnly=true -> lands directly in 'verify'
    await rpc('stopHandoff', { threadId: 'thr_hoff_1', toAif: true, remember: true });
    const verifyRes = await rpc('handoffLaunchPlan', {
      threadId: 'thr_plan_src',
      planPath: '.ai-factory/plans/feature-demo.md',
      planTitle: 'Feature Demo Done',
      planKind: 'full',
      verifyOnly: true,
    }) as any;
    assert.equal(verifyRes.threadId, 'thr_hoff_2');
    assert.equal(verifyRes.status, 'verify');
    const verifyStatus = await rpc('handoffStatus', { threadId: 'thr_hoff_2' }) as any;
    assert.equal(verifyStatus.status, 'verify');

    // If threads.spawn fails after message.dispatch runs, NO zombie task may be left behind
    await rpc('stopHandoff', { threadId: 'thr_hoff_2', toAif: true, remember: true });
    let cfgDuringDispatch: ReturnType<typeof provider> | null = null;
    failNextSpawn = true;
    onSpawnAfterDispatch = async (id) => {
      // During spawn (before launchFromPlan runs), agents.configure already applies Handoff instructions
      cfgDuringDispatch = provider(makePluginAgentConfigurationContext({
        project: { id: 'proj_launch' },
        thread: { id, parentThreadId: null },
      }));
      // And no task is created yet while dispatch is in flight
      const preStatus = await rpc('handoffStatus', { threadId: id });
      assert.equal(preStatus, null, 'message.dispatch must not create a Handoff task before threads.spawn commits');
    };
    try {
      await assert.rejects(
        rpc('handoffLaunchPlan', {
          threadId: 'thr_plan_src',
          planPath: '.ai-factory/plans/feature-demo.md',
          planTitle: 'Aborted Launch',
          planKind: 'full',
        }),
        /simulated spawn failure/,
      );
      onSpawnAfterDispatch = null;
      assert.match((cfgDuringDispatch as any)?.instructions ?? '', /Координатор ведёт задачу в фоне/);
      assert.deepEqual((cfgDuringDispatch as any)?.tools, ['handoff_start']);
      // No active task left on the checkout -> subsequent launch succeeds cleanly
      const retryRes = await rpc('handoffLaunchPlan', {
        threadId: 'thr_plan_src',
        planPath: '.ai-factory/plans/feature-demo.md',
        planTitle: 'Retry After Abort',
        planKind: 'full',
      }) as any;
      assert.equal(retryRes.threadId, 'thr_hoff_4');
      assert.equal(retryRes.status, 'plan_ready');
    } finally {
      failNextSpawn = false;
      onSpawnAfterDispatch = null;
    }
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('mention providers abort immediately on experimental_signal.aborted', async () => {
  const h = await setup();
  try {
    const aifMention = h.harness.inspection.registrations.mentionProviders.find(p => p.id === 'aif-mode')!;
    const handoffMention = h.harness.inspection.registrations.mentionProviders.find(p => p.id === 'handoff')!;
    const ac = new AbortController();
    ac.abort(new Error('superseded keystroke'));

    const aifItems = await Promise.resolve(aifMention.search({
      query: '',
      threadId: 'thr_test',
      scope: { kind: 'thread', threadId: 'thr_test', projectId: 'proj_test', environmentId: null },
      limit: 10,
      experimental_signal: ac.signal,
    } as any));
    const handoffItems = await Promise.resolve(handoffMention.search({
      query: '',
      threadId: 'thr_test',
      scope: { kind: 'thread', threadId: 'thr_test', projectId: 'proj_test', environmentId: null },
      limit: 10,
      experimental_signal: ac.signal,
    } as any));

    assert.deepEqual(aifItems, []);
    assert.deepEqual(handoffItems, []);
    assert.ok(h.harness.inspection.logEntries.some(e => e.level === 'debug' && e.message.includes('mention search aborted provider=aif-mode')));
    assert.ok(h.harness.inspection.logEntries.some(e => e.level === 'debug' && e.message.includes('mention search aborted provider=handoff')));
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('worktree classification detects git-worktree, aif-chat-worktree, and environmentIntent without workspaceProvisionType', async () => {
  const envs: Record<string, any> = {
    env_main: { id: 'env_main', projectId: 'proj_wt', hostId: 'h1', path: '/workspace/proj/main', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: null },
    env_builtin_wt: { id: 'env_builtin_wt', projectId: 'proj_wt', hostId: 'h1', path: '/workspace/proj/main/.worktrees/wt-1', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: 'git-worktree' },
    env_plugin_wt: { id: 'env_plugin_wt', projectId: 'proj_wt', hostId: 'h1', path: '/workspace/proj/main/.aif/wt-2', status: 'ready', lifecycle: { phase: 'active' }, isWorktree: false, environmentProviderId: 'aif-chat-worktree' },
  };
  const threads: Record<string, any> = {
    thr_main: makeThreadResponse({ id: 'thr_main', projectId: 'proj_wt', environmentId: 'env_main', status: 'idle', runtime: threadRuntime('idle') }),
    thr_builtin_wt: makeThreadResponse({ id: 'thr_builtin_wt', projectId: 'proj_wt', environmentId: 'env_builtin_wt', status: 'idle', runtime: threadRuntime('idle') }),
    thr_plugin_wt: makeThreadResponse({ id: 'thr_plugin_wt', projectId: 'proj_wt', environmentId: 'env_plugin_wt', status: 'idle', runtime: threadRuntime('idle') }),
  };
  const value = snapshot(); value.actions = workflowActions(value);
  const h = createFakePluginHost({
    pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      threads: { get: async ({ threadId }: { threadId: string }) => threads[threadId], events: { list: async () => [] }, output: async () => ({ output: null }), interactions: { list: async () => [] } },
      environments: { get: async ({ environmentId }: { environmentId: string }) => envs[environmentId] },
      projects: { get: async () => ({ id: 'proj_wt', kind: 'standard', name: 'WT Test', gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
        sources: [{ id: 's1', projectId: 'proj_wt', hostId: 'h1', path: '/workspace/proj', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }) },
    },
    experimental_callHostRpc: async () => structuredClone(value),
  });
  await plugin(h.bb);
  try {
    const { makeMessageDispatchHookContext } = await import('@get-bb/plugin-sdk/testing');
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;
    const hook = h.harness.inspection.registrations.hooks['message.dispatch']!;

    // Project is off, main section is 'aif': worktrees recognized via environmentProviderId do NOT inherit main section's 'aif'.
    await rpc('setWorkflowMode', { threadId: 'thr_main', mode: 'aif' });
    assert.equal((await rpc('workflowMode', { threadId: 'thr_builtin_wt' }) as any).scopeLevel, 'project');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_builtin_wt' }) as any).mode, 'off');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_plugin_wt' }) as any).scopeLevel, 'project');
    assert.equal((await rpc('workflowMode', { threadId: 'thr_plugin_wt' }) as any).mode, 'off');

    // Now simulate message.dispatch arriving with environment: null and environmentIntent.kind === 'provider'
    // pointing to a worktree provider, while a subpath would otherwise match main section if misclassified.
    await rpc('setWorkflowMode', { projectId: 'proj_wt', mode: 'aif' });
    await rpc('setWorkflowMode', { threadId: 'thr_main', mode: 'off' });
    await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_intent_wt', sectionId: null, status: 'pending' },
      project: { id: 'proj_wt' },
      environment: null,
      environmentIntent: { kind: 'provider', environmentProviderId: 'aif-chat-worktree', machine: { type: 'existing', hostId: 'h1' }, inputs: {} },
      initiator: 'user',
      input: { text: 'go', blocks: [{ type: 'text', text: 'go', mentions: [] }] },
    }));
    const wtCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_wt' },
      host: { id: 'h1' },
      thread: { id: 'thr_intent_wt', parentThreadId: null },
      // Notice path starts under thr_main's path (/workspace/proj/main) and workspaceProvisionType is null!
      environment: { id: 'env_unseen', path: '/workspace/proj/main/.worktrees/wt-3', workspaceProvisionType: null },
    }));
    assert.match(wtCfg.instructions ?? '', /## AI Factory mode/);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('aifMode probes out-of-root project-folders sections via sections_list, supports multi-device paths, and rejects unrelated paths', async () => {
  const probed: { hostId: string; root: string }[] = [];
  const h = createFakePluginHost({
    pluginId: 'aif-chat',
    agentSkillIds: ['aif-chat', 'aif-scout'],
    experimental_hostEntry: true,
    sdk: {
      projects: {
        get: async () => ({
          id: 'proj_biz',
          kind: 'standard',
          name: 'ИП Вечкасов К.',
          gitRemoteUrl: null,
          createdAt: 1,
          updatedAt: 1,
          sources: [{
            id: 's1',
            projectId: 'proj_biz',
            hostId: 'h1',
            path: '/workspace/business/ip-vechkasov',
            type: 'local_path',
            isDefault: true,
            createdAt: 1,
            updatedAt: 1,
          }],
        }),
      },
      providers: { list: async () => [] },
      plugins: {
        callRpc: async ({ pluginId, method, input }: any) => {
          if (pluginId === 'project-folders' && method === 'sections_list') {
            assert.deepEqual(input, { projectId: 'proj_biz' });
            return {
              sections: [
                {
                  id: 'fld_site',
                  projectId: 'proj_biz',
                  parentId: null,
                  name: 'vechkasov.ru',
                  hostId: 'h1',
                  path: '/workspace/business/vechkasov.ru',
                  kind: 'folder',
                  paths: [
                    { hostId: 'h1', path: '/workspace/business/vechkasov.ru' },
                    { hostId: 'h2', path: '/alt/vechkasov.ru' },
                  ],
                },
                {
                  id: 'grp_brand',
                  projectId: 'proj_biz',
                  parentId: null,
                  name: 'Личный бренд',
                  hostId: 'h1',
                  path: '@group/grp_brand',
                  kind: 'group',
                },
              ],
            };
          }
          throw new Error(`unexpected rpc ${pluginId}.${method}`);
        },
      },
    },
    experimental_callHostRpc: async ({ method, input, hostId }: any) => {
      if (method === 'probeWorkspace') {
        probed.push({ hostId, root: input.root });
        return { exists: true, configured: false, isEmpty: false, hasGit: true, hasGitHead: true };
      }
      if (method === 'delegation') {
        return {
          choice: { mode: 'self' },
          research: { mode: 'self' },
          research2: { mode: 'self' },
          research3: { mode: 'self' },
          verify: { mode: 'self' },
          review: { mode: 'self' },
          configured: false,
          foreign: null,
          error: null,
        };
      }
      throw new Error(`unexpected host rpc ${method}`);
    },
  });
  await plugin(h.bb);
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);

    // 1. Out-of-root section passed via project-checkout path is validated against project-folders and probed.
    const mode = await rpc('setAifMode', {
      projectId: 'proj_biz',
      hostId: 'h1',
      path: '/workspace/business/vechkasov.ru',
      on: true,
    }) as any;
    assert.equal(mode.on, true);
    assert.equal(mode.configured, false);
    assert.deepEqual(mode.workspace, { exists: true, configured: false, isEmpty: false, hasGit: true, hasGitHead: true });
    assert.deepEqual(probed, [{ hostId: 'h1', root: '/workspace/business/vechkasov.ru' }]);

    const wf = await rpc('workflowMode', {
      projectId: 'proj_biz',
      hostId: 'h1',
      path: '/workspace/business/vechkasov.ru',
    }) as any;
    assert.equal(wf.scopeLevel, 'section');
    assert.equal(wf.scopeLabel, 'vechkasov.ru');

    // Delegation RPC for that out-of-root section also succeeds instead of throwing.
    const del = await rpc('delegation', {
      projectId: 'proj_biz',
      hostId: 'h1',
      path: '/workspace/business/vechkasov.ru',
    }) as any;
    assert.equal(del.configured, false);

    // 2. Multi-device section lookup via folderId + hostId uses the matching device copy.
    const altMode = await rpc('aifMode', {
      projectId: 'proj_biz',
      hostId: 'h2',
      folderId: 'fld_site',
    }) as any;
    assert.equal(altMode.configured, false);
    assert.deepEqual(probed[probed.length - 1], { hostId: 'h2', root: '/alt/vechkasov.ru' });

    // 3. Arbitrary unrelated path outside both project.sources and project-folders is NOT probed.
    const probedBefore = probed.length;
    const rogue = await rpc('aifMode', {
      projectId: 'proj_biz',
      hostId: 'h1',
      path: '/workspace/unrelated/secret',
    }) as any;
    assert.equal(rogue.configured, null);
    assert.equal(rogue.workspace, undefined);
    assert.equal(probed.length, probedBefore);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('nextWorkflowModeCycle walks off to aif to handoff and back to off', () => {
  assert.equal(nextWorkflowModeCycle('off'), 'aif');
  assert.equal(nextWorkflowModeCycle('aif'), 'handoff');
  assert.equal(nextWorkflowModeCycle('aif', { canHandoff: true }), 'handoff');
  assert.equal(nextWorkflowModeCycle('aif', { canHandoff: false }), 'off');
  assert.equal(nextWorkflowModeCycle('handoff'), 'off');
});

test('handoff mention provider resolves draft context accurately for direct, silent Explore, and Explore + Grilling without new-thread wording', async () => {
  const h = await setup();
  try {
    h.harness.sdk.stub('projects.get', async () => ({
      id: 'proj_test',
      kind: 'standard',
      name: 'Test Project',
      gitRemoteUrl: null,
      createdAt: 1,
      updatedAt: 1,
      sources: [{ id: 's1', projectId: 'proj_test', hostId: 'host_test', path: '/project', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }],
    }) as any);
    h.harness.sdk.stub('projects.defaultExecutionOptions', async () => ({
      providerId: 'claude-code',
      model: 'claude-opus-5-5',
      reasoningLevel: 'high',
      serviceTier: 'default',
    }) as any);
    h.harness.sdk.stub('providers.list', async () => ([{
      id: 'claude-code',
      displayName: 'Claude Code',
      installed: true,
      authenticated: true,
      capabilities: { supportsNativeUserQuestion: true },
    }]) as any);
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const handoffMention = h.harness.inspection.registrations.mentionProviders.find(p => p.id === 'handoff')!;
    assert(handoffMention, 'handoff mention provider registered');

    const draft = await rpc('prepareHandoffDraft', {
      projectId: 'proj_test',
      environmentId: 'env_test',
      previous: null,
      research: { explore: false, grilling: false },
    }) as any;
    const directResolved = await Promise.resolve(handoffMention.resolve(`draft/${draft.id}`));
    assert.doesNotMatch(directResolved.context, /черновик нового треда/);
    assert.match(directResolved.context, /Координатор ведёт задачу в фоне/);

    const silentDraft = await rpc('prepareHandoffDraft', {
      projectId: 'proj_test',
      environmentId: 'env_test',
      previous: null,
      research: { explore: true, grilling: false },
    }) as any;
    const silentResolved = await Promise.resolve(handoffMention.resolve(`draft/${silentDraft.id}`));
    assert.doesNotMatch(silentResolved.context, /черновик нового треда/);
    assert.match(silentResolved.context, /без опроса владельца/);
    assert.match(silentResolved.context, /```handoff-brief/);

    const grillDraft = await rpc('prepareHandoffDraft', {
      projectId: 'proj_test',
      environmentId: 'env_test',
      previous: null,
      research: { explore: true, grilling: true },
    }) as any;
    const grillResolved = await Promise.resolve(handoffMention.resolve(`draft/${grillDraft.id}`));
    assert.doesNotMatch(grillResolved.context, /черновик нового треда/);
    assert.match(grillResolved.context, /Explore \+ Прожарка/);
    assert.match(grillResolved.context, /не предлагай открывать новый тред/);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('manual AI Factory starter arms one-shot Turn 1 instructions via setAifStarter + message.dispatch + agents.configure without composer pills, clears on thread.idle, yields to explicit /aif commands, and keeps legacy pill resolve compatible', async () => {
  const { makeMessageDispatchHookContext } = await import('@get-bb/plugin-sdk/testing');
  const { default: bundledGrillingText } = await import('../lib/grilling-text.json', { with: { type: 'json' } });
  const h = await setup();
  try {
    const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
    const mention = h.harness.inspection.registrations.mentionProviders.find(p => p.id === 'aif-mode')!;
    const hook = h.harness.inspection.registrations.hooks['message.dispatch']!;
    const provider = h.harness.inspection.registrations.agentConfigurationProvider!;

    // 1) @ search never lists internal starter IDs, while legacy start/* mention IDs remain backward-compatible.
    for (const q of ['', 'aif', 'start', 'explore', 'plan', 'прожарка']) {
      const rows = await Promise.resolve(mention.search(mentionSearchContext({ query: q, projectId: 'proj_test', threadId: 'thr_test' })));
      assert.equal(rows.some(r => r.id.startsWith('start/')), false, `starter IDs must not appear in @ search for "${q}"`);
    }
    const legacyGrillDollar = await Promise.resolve(mention.resolve('start/explore+grilling:dollar'));
    assert.match(legacyGrillDollar.context, /\$aif-explore --grilling\b/);
    assert.ok(legacyGrillDollar.context.includes(bundledGrillingText.trim()));
    assert.throws(() => mention.resolve('start/invalid'), /Неизвестное упоминание AI Factory/);

    // 2) Pill-free server-armed starter: setAifStarter -> Turn 1 pending dispatch -> agents.configure injects Turn 1 directive -> thread.idle clears it for Turn 2+ and consumes one-shot state.
    await rpc('setAifMode', { projectId: 'proj_test', on: true });
    const armed = await rpc('setAifStarter', { projectId: 'proj_test', mode: 'explore', grilling: true });
    assert.deepEqual(armed, { mode: 'explore', grilling: true });

    const turn1Decision = await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_starter_1', sectionId: null, status: 'pending', providerId: 'codex' },
      project: { id: 'proj_test' },
      requestedExecution: { providerId: 'codex', model: 'gpt-6.3-astra', reasoningLevel: null, serviceTier: null, permissionMode: null },
      initiator: 'user',
      input: {
        text: 'ускорить загрузку без пилюли',
        blocks: [{ type: 'text', text: 'ускорить загрузку без пилюли', mentions: [] }],
      },
    }));
    assert.equal(turn1Decision.action, 'proceed');

    const turn1Cfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      provider: { id: 'codex' },
      thread: { id: 'thr_starter_1', parentThreadId: null },
    }));
    assert.match(turn1Cfg.instructions ?? '', /## AI Factory mode/);
    assert.match(turn1Cfg.instructions ?? '', /## First-Message Starter \(Turn 1 ONLY\)/);
    assert.match(turn1Cfg.instructions ?? '', /\$aif-explore --grilling\b/);
    assert.ok((turn1Cfg.instructions ?? '').includes(bundledGrillingText.trim()), 'real lib/grilling-text.json must be embedded on Turn 1');

    // Settling Turn 1 (thread.idle) clears the starter block for Turn 2+ reconstructions.
    await h.harness.behavior.emitThreadEvent('thread.idle', {
      thread: makeThreadResponse({ id: 'thr_starter_1', projectId: 'proj_test', status: 'idle', runtime: threadRuntime('idle') }),
      lastAssistantText: 'Готово',
    } as any);
    const turn2Cfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      provider: { id: 'codex' },
      thread: { id: 'thr_starter_1', parentThreadId: null },
    }));
    assert.match(turn2Cfg.instructions ?? '', /## AI Factory mode/);
    assert.doesNotMatch(turn2Cfg.instructions ?? '', /First-Message Starter/);
    assert.doesNotMatch(turn2Cfg.instructions ?? '', /--grilling/);

    // One-shot consumption: a second new thread without re-arming runs as ordinary AI Factory chat.
    await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_starter_2', sectionId: null, status: 'pending', providerId: 'claude-code' },
      project: { id: 'proj_test' },
      initiator: 'user',
      input: { text: 'обычный вопрос', blocks: [{ type: 'text', text: 'обычный вопрос', mentions: [] }] },
    }));
    const secondNewThreadCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      provider: { id: 'claude-code' },
      thread: { id: 'thr_starter_2', parentThreadId: null },
    }));
    assert.doesNotMatch(secondNewThreadCfg.instructions ?? '', /First-Message Starter/);

    // 3) Explicit typed /aif-fix overrides armed Plan while still consuming the armed one-shot selection.
    await rpc('setAifStarter', { projectId: 'proj_test', mode: 'plan', grilling: true });
    await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_starter_cmd', sectionId: null, status: 'pending', providerId: 'claude-code' },
      project: { id: 'proj_test' },
      initiator: 'user',
      input: { text: '/aif-fix починить баг', blocks: [{ type: 'text', text: '/aif-fix починить баг', mentions: [] }] },
    }));
    const cmdOverrideCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      provider: { id: 'claude-code' },
      thread: { id: 'thr_starter_cmd', parentThreadId: null },
    }));
    assert.doesNotMatch(cmdOverrideCfg.instructions ?? '', /First-Message Starter/);
    assert.doesNotMatch(cmdOverrideCfg.instructions ?? '', /\/aif-plan\b.*feature request/);

    // 4) Turning AI Factory mode off disarms any armed starter so turning it back on starts clean.
    await rpc('setAifStarter', { projectId: 'proj_test', mode: 'explore', grilling: false });
    await rpc('setAifMode', { projectId: 'proj_test', on: false });
    await rpc('setAifMode', { projectId: 'proj_test', on: true });
    await hook(makeMessageDispatchHookContext({
      thread: { id: 'thr_starter_after_off', sectionId: null, status: 'pending', providerId: 'claude-code' },
      project: { id: 'proj_test' },
      initiator: 'user',
      input: { text: 'после выключения режима', blocks: [{ type: 'text', text: 'после выключения режима', mentions: [] }] },
    }));
    const afterOffCfg = provider(makePluginAgentConfigurationContext({
      project: { id: 'proj_test' },
      provider: { id: 'claude-code' },
      thread: { id: 'thr_starter_after_off', parentThreadId: null },
    }));
    assert.doesNotMatch(afterOffCfg.instructions ?? '', /First-Message Starter/);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});
