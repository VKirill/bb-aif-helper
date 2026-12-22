import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../src/server.ts';
import { contextBlock, researchBlock } from '../src/handoff/delegation.ts';
import { snapshot, threadRuntime } from './fixtures.ts';
import { workflowActions } from '../src/workflow/workflow.ts';

// The coordinator works on Windows here: every value reaches BB and the folder's machine as data, never through a shell.
const ROOT = 'C:\\Users\\Dev User\\репо';
async function setup() {
  let choice: any = { mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high', tier: 'fast', parallel: 2 };  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  let verify: any = { mode: 'self' };  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  let review: any = { mode: 'self' };  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  let briefText = 'Do task 2.';
  const calls: { method: string; input: any; hostId: string }[] = [];  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  const spawns: any[] = [];  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  const sends: any[] = [];  // guardian: allow — loose mock of the BB SDK and host RPC in this test
  let keepRunning = false;
  const value = snapshot({ root: ROOT });
  value.actions = workflowActions(value);
  const threads: Record<string, any> = {
    thr_test: makeThreadResponse({ id: 'thr_test', projectId: 'proj_test', environmentId: 'env_test', status: 'idle', runtime: threadRuntime('idle') }),
    thr_worker: { ...makeThreadResponse({ id: 'thr_worker', projectId: 'proj_test', environmentId: 'env_worker', status: 'idle', runtime: threadRuntime('idle') }), parentThreadId: 'thr_test' },
    thr_other: { ...makeThreadResponse({ id: 'thr_other', projectId: 'proj_test', environmentId: 'env_worker', status: 'idle', runtime: threadRuntime('idle') }), parentThreadId: 'thr_x' },
  };
  const envs: Record<string, any> = {
    env_test: { id: 'env_test', projectId: 'proj_test', path: ROOT, hostId: 'host_win', status: 'ready', lifecycle: { phase: 'active' } },
    env_worker: { id: 'env_worker', projectId: 'proj_test', path: 'C:\\Users\\Dev User\\.bb-aif-helper\\worktrees\\r-1\\demo-2-x', hostId: 'host_win', environmentProviderId: 'aif-chat-worktree', status: 'ready', lifecycle: { phase: 'active' } },
  };
  const h = createFakePluginHost({ pluginId: 'aif-chat', agentSkillIds: ['aif-chat', 'aif-scout'], experimental_hostEntry: true,
    sdk: {
      // Each spawn gets its own id, readable afterwards, as BB answers; most tests archive it at once, so the limit never bites.
      threads: { get: async ({ threadId }: any) => { if (!threads[threadId]) throw new Error('not found'); return threads[threadId]; }, // list filters as BB does: children of a parent, spawned by a plugin, archived ones left out on request.
        list: async (a: any = {}) => Object.values(threads).filter(t => (!a.parentThreadId || t.parentThreadId === a.parentThreadId) && (!a.originPluginId || t.originPluginId === a.originPluginId) && (a.archived !== false || !t.archivedAt)),
        spawn: async (args: any) => {
          spawns.push(args);
          const id = spawns.length === 1 ? 'thr_new' : `thr_new${spawns.length}`;
          const environmentId = args.environment?.type === 'reuse' ? args.environment.environmentId : `env_copy${spawns.length}`;
          threads[id] = { ...threads.thr_test, id, title: args.title, parentThreadId: 'thr_test', originPluginId: 'aif-chat', environmentId, archivedAt: keepRunning ? null : 'archived' };
          return threads[id];
        },
        // thr_worker finished one turn: started at seq 1, completed at seq 2.
        events: { list: async ({ afterSeq = '0', types, order, limit }: any) => { let rows = [{ seq: 1, type: 'turn/started', createdAt: 0 }, { seq: 2, type: 'turn/completed', createdAt: 0, data: { status: 'completed' } }].filter(e => e.seq > Number(afterSeq) && (!types || types.includes(e.type))); if (order === 'desc') rows = rows.reverse(); return limit ? rows.slice(0, Number(limit)) : rows; },
          wait: async () => null },
        wait: async () => ({}), output: async () => ({ output: 'Done: src/b.ts' }),
        send: async (args: any) => { sends.push(args); return {} as any; },
        interactions: { list: async () => [] as any },
        queuedMessages: { list: async () => [] } } as any,  // guardian: allow — loose mock of the BB SDK and host RPC in this test
      environments: { get: async ({ environmentId }: any) => envs[environmentId] } as any,  // guardian: allow — loose mock of the BB SDK and host RPC in this test
      providers: { list: async () => [] },
    },
    experimental_callHostRpc: async call => {
      calls.push({ method: call.method, input: call.input, hostId: call.hostId });
      if (call.method === 'collect') return structuredClone(value);
      if (call.method === 'delegation') return { choice, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify, review, configured: true, foreign: null, error: null } as any;  // guardian: allow — loose mock of the BB SDK and host RPC in this test
      if (call.method === 'setDelegation') {
        const input = call.input as { choice: any; role?: string };
        if (input.role === 'verify') verify = input.choice;
        else if (input.role === 'review') review = input.choice;
        else if (!input.role || input.role === 'implement') choice = input.choice;
        return { choice, research: { mode: 'self' }, research2: { mode: 'self' }, research3: { mode: 'self' }, verify, review, configured: true, foreign: null, error: null } as any;
      }
      if (call.method === 'readBrief') return { text: briefText };
      if (call.method === 'headCommit') return { sha: 'c'.repeat(40) };
      if (call.method === 'bringBack') return { applied: true, files: ['src/b.ts'] };
      throw new Error(`unexpected host rpc ${call.method}`);
    },
  });
  await plugin(h.bb);
  return {
    h, calls, spawns, sends, threads,
    setChoice: (c: any) => { choice = c; },
    setVerify: (c: any) => { verify = c; },
    setReview: (c: any) => { review = c; },
    setBriefText: (t: string) => { briefText = t; },
    keepWorkers: () => { keepRunning = true; },
  };
}

test('spawn-worker starts the owner model on a fresh copy seeded with the coordinator\'s work, as a child of the chat', async () => {
  const { h, spawns } = await setup();
  try {
    const result = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--task', '2', '--brief', 'C:\\Temp\\brief 2.md', '--json']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout!).id, 'thr_new');
    const [args] = spawns;
    assert.equal(args.environment.type, 'provider');
    assert.equal(args.environment.environmentProviderId, 'aif-chat-worktree');
    assert.equal(args.environment.inputs.basePath, ROOT, 'a Windows path with a space and Cyrillic arrives as is');
    assert.equal(args.environment.inputs.ref, 'c'.repeat(40));
    assert.equal(args.environment.inputs.seed, true, 'the copy gets the uncommitted work of earlier tasks');
    assert.match(args.prompt, /Change files only: do not run git commands that change the index/);
    assert.match(args.environment.inputs.name, /^demo-2-[0-9a-f]{8}$/);
    assert.deepEqual(args.environment.machine, { type: 'existing', hostId: 'host_win' });
    assert.deepEqual([args.providerId, args.model, args.reasoningLevel, args.serviceTier], ['codex', 'gpt-6.2-sol', 'high', 'fast']);
    // BB drops a provider or model without a provenance source and falls back to the provider default (Lane Pilot workers ran on Flash).
    assert.deepEqual(args.executionInputSources, { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit' });
    assert.deepEqual([args.parentThreadId, args.lifecycleOwnerThreadId, args.parentNotifications], ['thr_test', 'thr_test', 'off']);
    assert.match(args.prompt, /^Do task 2\.[\s\S]*Do not commit\.$/);
    // A retry gets its own copy name.
    await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--task', '2', '--brief', 'C:\\Temp\\brief 2.md']);
    assert.notEqual(spawns[1].environment.inputs.name, args.environment.inputs.name);
    // A nested task id, as the plan card reads `Task 1.2`, is accepted; anything else is refused before a spawn.
    const nested = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--task', '1.2', '--brief', 'C:\\Temp\\brief 2.md']);
    assert.equal(nested.exitCode, 0, nested.stderr);
    assert.match(spawns[2].environment.inputs.name, /^demo-1\.2-[0-9a-f]{8}$/);
    assert.equal(spawns[2].title, 'AIF · demo · 1.2');
    // Models write the id as `task-3`, `Task 3` or `#3`: the number is what counts.
    for (const [i, loose] of ['task-3', 'Task 3', '#3', ' TASK_3 '].entries()) {
      const ok = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--task', loose, '--brief', 'C:\\Temp\\brief 2.md']);
      assert.equal(ok.exitCode, 0, loose);
      assert.equal(spawns[3 + i].title, 'AIF · demo · 3', loose);
    }
    for (const bad of ['1.', '.2', '1..2', '1 2', 'a', 'task', 'task-', 'task-a', '-3', '_3', '--3', 'task--3', 'task -3', '#-3']) {
      const refused = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--task', bad, '--brief', 'C:\\Temp\\brief 2.md']);
      assert.notEqual(refused.exitCode, 0, bad);
    }
    assert.equal(spawns.length, 7);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('bring-back takes only a worker of this chat, in an AI Factory copy on the same machine', async () => {
  const { h, calls } = await setup();
  try {
    const ok = await h.harness.behavior.runCli(['bring-back', '--thread', 'thr_test', '--worker', 'thr_worker', '--json']);
    assert.equal(ok.exitCode, 0, ok.stderr);
    assert.deepEqual(calls.find(c => c.method === 'bringBack')!.input, { root: ROOT, copy: 'C:\\Users\\Dev User\\.bb-aif-helper\\worktrees\\r-1\\demo-2-x' });
    const foreign = await h.harness.behavior.runCli(['bring-back', '--thread', 'thr_test', '--worker', 'thr_other']);
    assert.equal(foreign.exitCode, 1);
    assert.match(foreign.stderr ?? '', /не исполнитель этого чата/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a coordinator with the old block calling groups or checkpoint gets an error and falls back to one worker', async () => {
  const { h, calls } = await setup();
  try {
    const result = await h.harness.behavior.runCli(['groups', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--max', '2', '--json']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(JSON.parse(result.stdout!).error, /groups удалена/);
    const old = await h.harness.behavior.runCli(['checkpoint', '--thread', 'thr_test', '--target', '.ai-factory/plans/demo.md', '--group', '1', '--json']);
    assert.match(JSON.parse(old.stdout!).error, /checkpoint удалена/);
    assert.equal(calls.length, 0, 'nothing is read or changed on the machine');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('wait-worker answers for a child of this chat only, with the cursor for the next call', async () => {
  const { h } = await setup();
  try {
    const result = await h.harness.behavior.runCli(['wait-worker', '--thread', 'thr_test', '--worker', 'thr_worker', '--json']);
    assert.equal(result.exitCode, 0, result.stderr);
    const answer = JSON.parse(result.stdout!);
    assert.deepEqual([answer.state, answer.seq, answer.resumed, answer.output], ['idle', 2, true, 'Done: src/b.ts']);
    const foreign = await h.harness.behavior.runCli(['wait-worker', '--thread', 'thr_test', '--worker', 'thr_other', '--json']);
    assert.match(`${foreign.stdout ?? ''}${foreign.stderr ?? ''}`, /не исполнитель этого чата/);
    for (const bad of ['-1', '1.5', 'x']) {
      const refused = await h.harness.behavior.runCli(['wait-worker', '--thread', 'thr_test', '--worker', 'thr_worker', '--after', bad, '--json']);
      assert.match(`${refused.stdout ?? ''}${refused.stderr ?? ''}`, /--after/, bad);
    }
  } finally { await h.harness.lifecycle.dispose(); }
});

test('a worker never inherits the coordinator\'s service tier: no tier in the Code role means default', async () => {
  const { h, spawns, setChoice } = await setup();
  try {
    setChoice({ mode: 'bb', providerId: 'acp-antigravity', model: 'gemini-4-hydrogen', reasoning: 'high', parallel: 4 });
    const result = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(spawns[0].serviceTier, 'default');
    assert.equal(spawns[0].executionInputSources.serviceTier, 'explicit');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('spawn-worker reads the setting at each launch: parallel off or the limit reached refuses, even for two launches at once', async () => {
  const { h, spawns, threads, setChoice, keepWorkers } = await setup();
  keepWorkers();
  const spawn = (task: string) => h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', task, '--brief', 'C:\\Temp\\brief.md', '--json']);
  try {
    setChoice({ mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol' });
    const off = await Promise.all([spawn('1'), spawn('2')]);
    assert.deepEqual(off.map(r => r.exitCode), [1, 1]);
    assert.match(off[0].stderr ?? '', /Параллельный режим выключен/);
    assert.equal(spawns.length, 0, 'no worker starts after the owner turned parallel off');

    setChoice({ mode: 'bb', providerId: 'codex', model: 'gpt-6.2-sol', parallel: 2 });
    const three = await Promise.all([spawn('1'), spawn('2'), spawn('3')]);
    assert.deepEqual(three.map(r => r.exitCode), [0, 0, 1], 'launched at once, the third waits for a slot');
    assert.match(three[2].stderr ?? '', /Уже запущено исполнителей: 2 из 2/);
    // A worker renamed by hand still holds its slot; other children of the chat (one-worker flow, research) hold none.
    threads.thr_new.title = 'Fix test fixtures';
    assert.equal((await spawn('3')).exitCode, 1);
    // Archiving a finished worker frees its slot; a deleted one does too.
    threads.thr_new.archivedAt = '2026-11-26T00:00:00Z';
    assert.equal((await spawn('3')).exitCode, 0);
    delete threads.thr_new2;
    assert.equal((await spawn('4')).exitCode, 0);
    assert.equal(spawns.length, 4);
    // A worker restored from the archive takes its slot back.
    threads.thr_new.archivedAt = null;
    assert.match((await spawn('5')).stderr ?? '', /Уже запущено исполнителей: 3 из 2/);
    // A worker an older plugin version started, with nothing recorded about it here, counts too.
    for (const id of ['thr_new', 'thr_new3', 'thr_new4']) delete threads[id];
    threads.thr_old = { ...threads.thr_test, id: 'thr_old', parentThreadId: 'thr_test', originPluginId: 'aif-chat', environmentId: 'env_old', archivedAt: null };
    assert.equal((await spawn('5')).exitCode, 0);
    assert.equal((await spawn('6')).exitCode, 1, 'the old worker and the new one fill the two slots');
  } finally { await h.harness.lifecycle.dispose(); }
});

// Every way a worker starts — spawn-worker on the server, the one-worker command and the research lines of the blocks —
// launches the same provider, model, reasoning and tier: a fix in one path alone (188c9e6) shows up here.
test('spawn-worker and the commands in the blocks start a worker with the same provider, model, reasoning and tier', async () => {
  const flags = (text: string) => [...text.matchAll(/--provider '([^']*)' --model '([^']*)'(?: --reasoning-level '([^']*)')? --service-tier '([^']*)'/g)]
    .map(m => ({ providerId: m[1], model: m[2], reasoningLevel: m[3] ?? null, serviceTier: m[4] }));
  const choices = [
    { mode: 'bb' as const, providerId: 'codex', model: 'gpt-6.2-sol', reasoning: 'high', tier: 'fast' },
    { mode: 'bb' as const, providerId: 'codex', model: 'gpt-6.2-sol', tier: 'default' },
    { mode: 'bb' as const, providerId: 'acp-antigravity', model: 'gemini-4-carbon' },
  ];
  for (const choice of choices) {
    const { h, spawns, setChoice } = await setup();
    try {
      setChoice({ ...choice, parallel: 2 });
      const r = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\brief.md', '--json']);
      assert.equal(r.exitCode, 0, r.stderr);
      const server = { providerId: spawns[0].providerId, model: spawns[0].model, reasoningLevel: spawns[0].reasoningLevel ?? null, serviceTier: spawns[0].serviceTier };
      const oneWorker = flags(contextBlock({ ...choice, parallel: 2 }));
      const research = flags(researchBlock({ research: choice, research2: { mode: 'self' }, research3: { mode: 'self' } })!);
      assert.ok(oneWorker.length > 0 && research.length > 0, 'both blocks carry a spawn command');
      for (const f of [...oneWorker, ...research]) assert.deepEqual(f, server, `${choice.providerId}/${choice.model} tier=${choice.tier ?? '—'}`);
    } finally { await h.harness.lifecycle.dispose(); }
  }
});

test('spawn-checker spawns verify and review subthreads reusing the workspace with explicit model settings', async () => {
  const { h, spawns, setVerify, setReview, setBriefText } = await setup();
  try {
    setVerify({ mode: 'bb', providerId: 'anthropic', model: 'claude-opus-4-5', reasoning: 'medium', tier: 'fast' });
    setReview({ mode: 'bb', providerId: 'openai', model: 'gpt-6.2-pro' });
    setBriefText('Verify plan demo.md carefully.');

    const vRes = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'verify', '--target', 'demo\n\tplan', '--brief', 'C:\\Temp\\verify.md', '--json']);
    assert.equal(vRes.exitCode, 0, vRes.stderr);
    const vData = JSON.parse(vRes.stdout!);
    assert.deepEqual(vData, { delegated: true, id: 'thr_new', role: 'verify', title: 'AIF verify · demo plan' });

    const [vSpawn] = spawns;
    assert.deepEqual(vSpawn.environment, { type: 'reuse', environmentId: 'env_test' });
    assert.deepEqual([vSpawn.providerId, vSpawn.model, vSpawn.reasoningLevel, vSpawn.serviceTier], ['anthropic', 'claude-opus-4-5', 'medium', 'fast']);
    assert.deepEqual(vSpawn.executionInputSources, { providerId: 'explicit', model: 'explicit', reasoningLevel: 'explicit', serviceTier: 'explicit' });
    assert.deepEqual([vSpawn.parentThreadId, vSpawn.lifecycleOwnerThreadId, vSpawn.parentNotifications], ['thr_test', 'thr_test', 'off']);
    assert.ok(vSpawn.prompt.startsWith('Verify plan demo.md carefully.'));
    assert.match(vSpawn.prompt, /delegated read-only verify worker in the shared workspace/);
    assert.match(vSpawn.prompt, /do NOT call spawn-checker or spawn child threads to delegate again/);
    assert.match(vSpawn.prompt, /Execute the full \/aif-verify check directly/);

    setBriefText('Review commit 3554a6451.');
    const rRes = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--target', '3554a6451', '--brief', 'C:\\Temp\\review.md', '--json']);
    assert.equal(rRes.exitCode, 0, rRes.stderr);
    const rData = JSON.parse(rRes.stdout!);
    assert.deepEqual(rData, { delegated: true, id: 'thr_new2', role: 'review', title: 'AIF review · 3554a6451' });

    const rSpawn = spawns[1];
    assert.deepEqual(rSpawn.environment, { type: 'reuse', environmentId: 'env_test' });
    assert.deepEqual([rSpawn.providerId, rSpawn.model, rSpawn.serviceTier], ['openai', 'gpt-6.2-pro', 'default']);
    assert.equal('reasoningLevel' in rSpawn, false);
    assert.deepEqual(rSpawn.executionInputSources, { providerId: 'explicit', model: 'explicit', serviceTier: 'explicit' });
    assert.match(rSpawn.prompt, /delegated read-only review worker in the shared workspace/);
    assert.match(rSpawn.prompt, /Execute the full \/aif-review check directly/);

    // Default target labels when --target is omitted.
    const defVerify = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'verify', '--brief', 'C:\\Temp\\v2.md', '--json']);
    assert.equal(JSON.parse(defVerify.stdout!).title, 'AIF verify · plan');
    const defReview = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--brief', 'C:\\Temp\\r2.md', '--json']);
    assert.equal(JSON.parse(defReview.stdout!).title, 'AIF review · changes');
  } finally { await h.harness.lifecycle.dispose(); }
});

test('spawn-checker returns delegated: false for mode self and validates --role and --brief', async () => {
  const { h, spawns } = await setup();
  try {
    const selfRes = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'verify', '--brief', 'C:\\Temp\\v.md', '--json']);
    assert.equal(selfRes.exitCode, 0, selfRes.stderr);
    assert.deepEqual(JSON.parse(selfRes.stdout!), {
      delegated: false,
      role: 'verify',
      reason: 'Делегирование роли не настроено: выполните проверку в этом чате.',
    });
    assert.equal(spawns.length, 0);

    const badRole = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'implement', '--brief', 'C:\\Temp\\v.md']);
    assert.equal(badRole.exitCode, 1);
    assert.match(badRole.stderr ?? '', /Укажите роль проверки: --role verify или --role review/);

    const missingRole = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--brief', 'C:\\Temp\\v.md']);
    assert.equal(missingRole.exitCode, 1);
    assert.match(missingRole.stderr ?? '', /Укажите роль проверки: --role verify или --role review/);

    const missingBrief = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review']);
    assert.equal(missingBrief.exitCode, 1);
    assert.match(missingBrief.stderr ?? '', /Укажите файл задания: --brief <файл>/);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('setCheckerEnabled pauses and resumes checker delegation without erasing saved BB model; setDelegation re-enables', async () => {
  const { h, spawns, setReview } = await setup();
  try {
    const reviewModel = { mode: 'bb', providerId: 'openai', model: 'gpt-6.2-pro', reasoning: 'high' };
    setReview(reviewModel);

    const paused = await h.harness.behavior.callRpc('setCheckerEnabled', { threadId: 'thr_test', role: 'review', enabled: false }) as any;
    assert.deepEqual(paused.checkersEnabled, { verify: true, review: false });
    assert.deepEqual(paused.review, reviewModel);

    const skipped = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--brief', 'C:\\Temp\\r.md', '--json']);
    assert.equal(skipped.exitCode, 0, skipped.stderr);
    assert.deepEqual(JSON.parse(skipped.stdout!), {
      delegated: false,
      role: 'review',
      reason: 'Делегирование роли временно выключено переключателем: выполните проверку в этом чате.',
    });
    assert.equal(spawns.length, 0);

    const resumed = await h.harness.behavior.callRpc('setCheckerEnabled', { threadId: 'thr_test', role: 'review', enabled: true }) as any;
    assert.deepEqual(resumed.checkersEnabled, { verify: true, review: true });

    const ok = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--brief', 'C:\\Temp\\r.md', '--json']);
    assert.equal(ok.exitCode, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout!).delegated, true);
    assert.equal(spawns.length, 1);

    // Pausing again, then saving a BB model via setDelegation auto-enables that role while preserving the other toggle.
    await h.harness.behavior.callRpc('setCheckerEnabled', { threadId: 'thr_test', role: 'verify', enabled: false });
    await h.harness.behavior.callRpc('setCheckerEnabled', { threadId: 'thr_test', role: 'review', enabled: false });
    const saved = await h.harness.behavior.callRpc('setDelegation', {
      threadId: 'thr_test',
      role: 'review',
      choice: { mode: 'bb', providerId: 'anthropic', model: 'claude-sonnet-4-5' },
    }) as any;
    assert.deepEqual(saved.checkersEnabled, { verify: false, review: true });

    const afterSave = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--brief', 'C:\\Temp\\r.md', '--json']);
    assert.equal(afterSave.exitCode, 0, afterSave.stderr);
    assert.equal(JSON.parse(afterSave.stdout!).delegated, true);
    assert.equal(spawns.length, 2);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('unarchived checker subthreads reusing environmentId do not consume spawn-worker parallel slots', async () => {
  const { h, spawns, setVerify, setReview, keepWorkers } = await setup();
  keepWorkers();
  try {
    setVerify({ mode: 'bb', providerId: 'anthropic', model: 'claude-opus-4-5' });
    setReview({ mode: 'bb', providerId: 'openai', model: 'gpt-6.2-pro' });

    // Spawn two unarchived checker subthreads in thr_test's own environment.
    assert.equal((await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'verify', '--brief', 'C:\\Temp\\v.md'])).exitCode, 0);
    assert.equal((await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'review', '--brief', 'C:\\Temp\\r.md'])).exitCode, 0);

    // Both parallel worker slots (parallel: 2) must still be available.
    const w1 = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\w1.md', '--json']);
    const w2 = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '2', '--brief', 'C:\\Temp\\w2.md', '--json']);
    const w3 = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '3', '--brief', 'C:\\Temp\\w3.md', '--json']);
    assert.deepEqual([w1.exitCode, w2.exitCode, w3.exitCode], [0, 0, 1]);
    assert.match(w3.stderr ?? '', /Уже запущено исполнителей: 2 из 2/);
    assert.equal(spawns.length, 4);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('panel run for check-review appends direct-execution note in agent-only context when review toggle is OFF', async () => {
  const { h, sends, setReview } = await setup();
  try {
    setReview({ mode: 'bb', providerId: 'openai', model: 'gpt-6.2-pro' });
    const snap = await h.harness.behavior.callRpc('status', { threadId: 'thr_test', target: '', phase: 'unknown' }) as any;

    await h.harness.behavior.callRpc('setCheckerEnabled', { threadId: 'thr_test', role: 'review', enabled: false });
    await h.harness.behavior.callRpc('run', {
      threadId: 'thr_test',
      target: '',
      phase: 'unknown',
      fingerprint: snap.fingerprint,
      actionId: 'check-review',
      requestId: randomUUID(),
    });
    assert.equal(sends.length, 1);
    assert.equal(sends[0].input[1].visibility, 'agent-only');
    assert.match(sends[0].input[1].text, /Делегирование этой проверки временно выключено переключателем в панели — выполни команду напрямую в текущем чате без вызова spawn-checker\./);
  } finally { await h.harness.lifecycle.dispose(); }
});

test('spawn-worker refuses to launch when threads.list fails on a later page', async () => {
  const { h, spawns, threads } = await setup();
  try {
    h.harness.sdk.stub('threads.list', async (args: { limit?: number; offset?: number }) => {
      if ((args?.offset ?? 0) > 0) throw new Error('transient page 2 error');
      return Array.from({ length: args?.limit ?? 100 }, (_, idx) => ({
        ...threads.thr_test,
        id: `thr_nonworker_${idx}`,
        parentThreadId: 'thr_test',
        originPluginId: 'aif-chat',
        environmentId: 'env_test',
      }));
    });
    const res = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr ?? '', /Не удалось подтвердить число запущенных исполнителей:.*transient page 2 error/);
    assert.equal(spawns.length, 0);
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('threads.list failed on page 1') && e.message.includes('label=spawn-worker'),
    ));
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('incomplete thread list') && e.message.includes('threadId=thr_test') && e.message.includes('transient page 2 error'),
    ));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('spawn-worker refuses to launch when threads.list reaches the pagination page cap', async () => {
  const { h, spawns, threads } = await setup();
  let listCalls = 0;
  try {
    h.harness.sdk.stub('threads.list', async (args: { limit?: number; offset?: number }) => {
      listCalls += 1;
      const offset = args?.offset ?? 0;
      const limit = args?.limit ?? 100;
      return Array.from({ length: limit }, (_, idx) => ({
        ...threads.thr_test,
        id: `thr_nonworker_${offset + idx}`,
        parentThreadId: 'thr_test',
        originPluginId: 'aif-chat',
        environmentId: 'env_test',
      }));
    });
    const res = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr ?? '', /Не удалось подтвердить число запущенных исполнителей:.*достигнут предел страниц/);
    assert.equal(spawns.length, 0);
    assert.equal(listCalls, 20);
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('threads.list pagination limit reached label=spawn-worker'),
    ));
    assert.ok(h.harness.inspection.logEntries.some(
      e => e.level === 'warn' && e.message.includes('incomplete thread list') && e.message.includes('threadId=thr_test'),
    ));
  } finally { await h.harness.lifecycle.dispose(); }
});

test('server-side lock blocks spawn-worker inside Handoff fixers/reworks while allowing pass-1 base implementer, and short-circuits spawn-checker inside Handoff checkers', async () => {
  const { h, spawns, setChoice, setVerify } = await setup();
  try {
    setChoice({ mode: 'bb', providerId: 'antigravity-pool', model: 'gemini-4-hydrogen', reasoning: 'high', parallel: 2 });
    setVerify({ mode: 'bb', providerId: 'claude-code', model: 'claude-opus-5-5', reasoning: 'high' });

    const db = h.bb.storage.database();
    const now = '2026-12-10T01:00:00.000Z';

    // 1. Pass-1 base implementer matching .ai-factory.json (0 prior finished implementer calls) -> ALLOWED
    db.prepare(`
      INSERT INTO aifh_runtime_calls (
        call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration,
        bb_thread_id, environment_id, provider_id, model, marker, cursor_seq, state, stop_requested, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)
    `).run(
      'call_base_1',
      'task_lock_1',
      'att_1',
      'implementer',
      'main',
      1,
      'thr_test',
      'env_test',
      'antigravity-pool',
      'gemini-4-hydrogen',
      'm_base_1',
      'running',
      now,
      now,
    );

    const pass1 = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '1', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(pass1.exitCode, 0, pass1.stderr);
    assert.equal(spawns.length, 1);

    // 2. Fixer L2 (different model from .ai-factory.json) -> HARD BLOCKED
    db.prepare(`
      UPDATE aifh_runtime_calls
      SET provider_id = 'claude-code', model = 'claude-opus-5-5', created_at = '2026-12-10T01:01:00.000Z'
      WHERE call_id = 'call_base_1'
    `).run();

    const blockedFixer = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '2', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(blockedFixer.exitCode, 1);
    assert.match(blockedFixer.stderr ?? '', /фиксер или доработка Handoff/);
    assert.equal(spawns.length, 1, 'blocked fixer must not spawn any child worker');

    // 3. Rework pass on same base model (prior finished implementer call exists) -> HARD BLOCKED
    db.prepare(`
      INSERT INTO aifh_runtime_calls (
        call_id, task_id, stage_attempt_id, workflow_kind, logical_slot, iteration,
        bb_thread_id, environment_id, provider_id, model, marker, cursor_seq, state, stop_requested, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?)
    `).run(
      'call_prev_done',
      'task_lock_1',
      'att_0',
      'implementer',
      'main',
      1,
      'thr_prev',
      'env_test',
      'antigravity-pool',
      'gemini-4-hydrogen',
      'm_prev',
      'completed',
      '2026-12-10T00:50:00.000Z',
      '2026-12-10T00:55:00.000Z',
    );
    db.prepare(`
      UPDATE aifh_runtime_calls
      SET provider_id = 'antigravity-pool', model = 'gemini-4-hydrogen'
      WHERE call_id = 'call_base_1'
    `).run();

    const blockedRework = await h.harness.behavior.runCli(['spawn-worker', '--thread', 'thr_test', '--target', 'demo', '--task', '3', '--brief', 'C:\\Temp\\brief.md', '--json']);
    assert.equal(blockedRework.exitCode, 1);
    assert.match(blockedRework.stderr ?? '', /фиксер или доработка Handoff/);
    assert.equal(spawns.length, 1);

    // 4. Handoff verifier calling spawn-checker -> short-circuits cleanly with delegated: false
    db.prepare(`
      UPDATE aifh_runtime_calls
      SET workflow_kind = 'verifier', provider_id = 'claude-code', model = 'claude-opus-5-5'
      WHERE call_id = 'call_base_1'
    `).run();

    const checkerRes = await h.harness.behavior.runCli(['spawn-checker', '--thread', 'thr_test', '--role', 'verify', '--target', 'demo', '--brief', 'C:\\Temp\\verify.md', '--json']);
    assert.equal(checkerRes.exitCode, 0, checkerRes.stderr);
    const checkerJson = JSON.parse(checkerRes.stdout!);
    assert.equal(checkerJson.delegated, false);
    assert.match(checkerJson.reason, /координатором Handoff как проверяющий/);
    assert.equal(spawns.length, 1, 'short-circuited checker must not spawn a nested checker thread');
  } finally { await h.harness.lifecycle.dispose(); }
});
