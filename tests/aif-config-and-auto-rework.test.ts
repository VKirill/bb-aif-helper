import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { threadRuntime } from './fixtures.ts';
import plugin from '../src/server.ts';
import {
  applyAifConfigYamlPatch,
  DEFAULT_AIF_PROJECT_CONFIG,
  isUntouchedDefaultAifConfigYaml,
  parseAifProjectConfig,
} from '../src/project/aif-config.ts';
import { readAifProjectConfigHost, writeAifProjectConfigHost } from '../src/project/host-aif-config.ts';
import { hwaHostContract } from '../lib/handoff-core/seam/host-contract.ts';
import { hwaHandlers } from '../lib/handoff-core/seam/host-handlers.ts';
import { clearProjectConfigCache } from '../lib/handoff-core/shared/projectConfig.ts';
import {
  computeFixAttemptIndex,
  DEFAULT_HANDOFF_SETTINGS,
  parseStoredProfile,
  resolveEffectiveSettings,
  resolveRoleForStage,
  selectFixModel,
} from '../src/handoff/handoff-settings.ts';
import {
  cancelManualReviewAutoReworkTimer,
  claimManualReviewAutoRework,
  clearManualReviewAutoReworkSchedule,
  listDueManualReviewAutoReworks,
  listManualReviewWaitingTasks,
  projectConfigToHandoffLayer,
  syncManualReviewAutoReworkTimer,
} from '../src/handoff/handoff-server-bridge.ts';

const SAMPLE_CONFIG_YAML = `# AI Factory Configuration
# Top comment preserved!

language:
  # UI comment
  ui: ru
  artifacts: ru
  technical_terms: keep

paths:
  description: .ai-factory/DESCRIPTION.md
  plans: .ai-factory/plans/

workflow:
  explore_mode: regular
  plan_mode: ask
  improve_check: false
  fix_mode: ask
  fix_patch: true
  auto_create_dirs: true
  plan_id_format: slug
  plan_structure: classic
  analyze_updates_architecture: true
  architecture_updates_roadmap: true
  verify_mode: normal

git:
  enabled: true
  base_branch: main
  create_branches: true
  branch_prefix: feature/
  skip_push_after_commit: false

rules:
  base: .ai-factory/rules/base.md
  api: .ai-factory/rules/api.md
`;

test('parseAifProjectConfig and applyAifConfigYamlPatch preserve comments and untouched sections', () => {
  const parsed = parseAifProjectConfig(SAMPLE_CONFIG_YAML);
  assert.equal(parsed.error, null);
  assert.equal(parsed.config.language.ui, 'ru');
  assert.equal(parsed.config.workflow.plan_mode, 'ask');
  assert.equal(parsed.config.workflow.fix_patch, true);

  const updatedYaml = applyAifConfigYamlPatch(SAMPLE_CONFIG_YAML, {
    workflow: {
      plan_mode: 'full',
      fix_patch: false,
      verify_mode: 'strict',
      analyze_updates_architecture: false,
    },
    language: {
      artifacts: 'en',
      technical_terms: 'mixed',
    },
    git: {
      skip_push_after_commit: true,
      strict_base_update: true,
    },
  });

  assert.match(updatedYaml, /# Top comment preserved!/);
  assert.match(updatedYaml, /# UI comment/);
  assert.match(updatedYaml, /api: \.ai-factory\/rules\/api\.md/);
  assert.match(updatedYaml, /description: \.ai-factory\/DESCRIPTION\.md/);

  const reparsed = parseAifProjectConfig(updatedYaml);
  assert.equal(reparsed.error, null);
  assert.equal(reparsed.config.workflow.plan_mode, 'full');
  assert.equal(reparsed.config.workflow.fix_patch, false);
  assert.equal(reparsed.config.workflow.verify_mode, 'strict');
  assert.equal(reparsed.config.workflow.analyze_updates_architecture, false);
  assert.equal(reparsed.config.workflow.architecture_updates_roadmap, true);
  assert.equal(reparsed.config.language.ui, 'ru');
  assert.equal(reparsed.config.language.artifacts, 'en');
  assert.equal(reparsed.config.language.technical_terms, 'mixed');
  assert.equal(reparsed.config.git.skip_push_after_commit, true);
  assert.equal(reparsed.config.git.strict_base_update, true);
  assert.equal(reparsed.config.git.base_branch, 'main');
});

test('isUntouchedDefaultAifConfigYaml rejects invalid raw values that normalize to defaults', () => {
  assert.equal(isUntouchedDefaultAifConfigYaml(''), true);
  assert.equal(isUntouchedDefaultAifConfigYaml('git:\n  base_branch: main\n'), true);
  assert.equal(isUntouchedDefaultAifConfigYaml('git:\n  base_branch: bad..branch\n'), false);
  assert.equal(isUntouchedDefaultAifConfigYaml('git:\n  base_branch: develop\n'), false);
  assert.equal(isUntouchedDefaultAifConfigYaml('workflow:\n  verify_mode: bogus\n'), false);
});

test('settings resolve valid YAML aliases and report invalid or excessive aliases', () => {
  const valid = 'mode: &mode ultra\nworkflow:\n  plan_mode: *mode\n';
  const parsed = parseAifProjectConfig(valid);
  assert.equal(parsed.error, null);
  assert.equal(parsed.config.workflow.plan_mode, 'ultra');
  const patched = applyAifConfigYamlPatch(valid, { workflow: { fix_patch: false } });
  assert.match(patched, /plan_mode: \*mode/);
  assert.equal(parseAifProjectConfig(patched).config.workflow.plan_mode, 'ultra');

  for (const invalid of ['workflow: *missing', `mode: &mode ultra\nrefs: [${Array(30).fill('*mode').join(', ')}]`]) {
    const result = parseAifProjectConfig(invalid);
    assert.match(result.error ?? '', /Некорректный YAML/);
    assert.deepEqual(result.config, DEFAULT_AIF_PROJECT_CONFIG);
    assert.throws(() => applyAifConfigYamlPatch(invalid, { git: { enabled: false } }));
  }
});

test('host leaves config with a broken alias intact when settings are saved', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-config-alias-'));
  const configPath = path.join(tmp, '.ai-factory/config.yaml');
  try {
    mkdirSync(path.dirname(configPath));
    const original = 'workflow: *missing\n';
    writeFileSync(configPath, original);
    assert.match((await readAifProjectConfigHost(tmp)).error ?? '', /Некорректный YAML/);
    await assert.rejects(writeAifProjectConfigHost(tmp, { git: { enabled: false } }));
    assert.equal(readFileSync(configPath, 'utf8'), original);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('readAifProjectConfigHost and writeAifProjectConfigHost detect git tracking vs gitignore and write atomically', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-config-host-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    mkdirSync(path.join(tmp, '.ai-factory'), { recursive: true });
    writeFileSync(path.join(tmp, '.ai-factory.json'), JSON.stringify({ version: '2.23.0' }));
    writeFileSync(path.join(tmp, '.ai-factory/config.yaml'), SAMPLE_CONFIG_YAML);
    writeFileSync(path.join(tmp, '.gitignore'), '.ai-factory/config.yaml\n');

    const ignoredRead = await readAifProjectConfigHost(tmp);
    assert.equal(ignoredRead.exists, true);
    assert.equal(ignoredRead.configured, true);
    assert.equal(ignoredRead.trackedInGit, false);
    assert.equal(ignoredRead.gitIgnored, true);

    const written = await writeAifProjectConfigHost(tmp, {
      workflow: { fix_mode: 'plan', improve_check: true },
    });
    assert.equal(written.config.workflow.fix_mode, 'plan');
    assert.equal(written.config.workflow.improve_check, true);
    assert.match(readFileSync(path.join(tmp, '.ai-factory/config.yaml'), 'utf8'), /# Top comment preserved!/);

    // Force-track in git and verify trackedInGit flips to true
    execFileSync('git', ['add', '-f', '.ai-factory/config.yaml'], { cwd: tmp });
    const trackedRead = await readAifProjectConfigHost(tmp);
    assert.equal(trackedRead.trackedInGit, true);
    assert.equal(trackedRead.gitIgnored, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeAifProjectConfigHost with onlyIfUntouchedDefault refuses to overwrite external edit made after readAifProjectConfigHost', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-config-toctou-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    mkdirSync(path.join(tmp, '.ai-factory'), { recursive: true });
    writeFileSync(path.join(tmp, '.ai-factory/config.yaml'), 'git:\n  base_branch: main\n', 'utf8');

    const firstRead = await readAifProjectConfigHost(tmp);
    assert.equal(firstRead.exists, true);
    assert.equal(firstRead.trackedInGit, false);
    assert.equal(firstRead.untouchedDefault, true);
    assert.ok(firstRead.rawSha256);

    // External user edit between read and auto-write
    writeFileSync(path.join(tmp, '.ai-factory/config.yaml'), 'git:\n  base_branch: release\n', 'utf8');

    const autoWrite = await writeAifProjectConfigHost(
      tmp,
      { git: { base_branch: 'develop' } },
      { onlyIfUntouchedDefault: true, expectedRawSha256: firstRead.rawSha256 },
    );
    assert.equal(autoWrite.skippedProtected, true);
    assert.equal(autoWrite.config.git.base_branch, 'release');
    assert.match(readFileSync(path.join(tmp, '.ai-factory/config.yaml'), 'utf8'), /base_branch:\s*release/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('concurrent writeAifProjectConfigHost calls on the same physical file preserve all patched fields', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-config-concurrent-'));
  const repoDir = path.join(tmp, 'workspace');
  const aliasDir = path.join(tmp, 'workspace-link');
  try {
    mkdirSync(path.join(repoDir, '.ai-factory'), { recursive: true });
    writeFileSync(path.join(repoDir, '.ai-factory/config.yaml'), SAMPLE_CONFIG_YAML, 'utf8');
    let secondRoot = repoDir;
    if (process.platform !== 'win32') {
      symlinkSync(repoDir, aliasDir, 'dir');
      secondRoot = aliasDir;
    }

    const [resA, resB] = await Promise.all([
      writeAifProjectConfigHost(repoDir, { git: { base_branch: 'develop' } }),
      writeAifProjectConfigHost(secondRoot, { language: { ui: 'en' } }),
    ]);

    assert.equal(resA.error, null);
    assert.equal(resB.error, null);

    const finalRead = await readAifProjectConfigHost(repoDir);
    assert.equal(finalRead.config.git.base_branch, 'develop');
    assert.equal(finalRead.config.language.ui, 'en');
    assert.equal(finalRead.config.language.artifacts, 'ru');
    assert.match(readFileSync(path.join(repoDir, '.ai-factory/config.yaml'), 'utf8'), /# Top comment preserved!/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('concurrent setAifProjectConfig RPC calls from different threads sharing a workspace serialize on one physical key and keep both changes', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-config-rpc-race-'));
  try {
    mkdirSync(path.join(tmp, '.ai-factory'), { recursive: true });
    writeFileSync(path.join(tmp, '.ai-factory/config.yaml'), SAMPLE_CONFIG_YAML, 'utf8');

    const threadA = makeThreadResponse({
      id: 'thr_cfg_a',
      projectId: 'proj_cfg',
      environmentId: 'env_cfg',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });
    const threadB = makeThreadResponse({
      id: 'thr_cfg_b',
      projectId: 'proj_cfg',
      environmentId: 'env_cfg',
      status: 'idle',
      runtime: threadRuntime('idle'),
    });

    let inFlightWrites = 0;
    let maxConcurrentWrites = 0;
    const h = createFakePluginHost({
      pluginId: 'aif-chat',
      agentSkillIds: ['aif-chat', 'aif-scout'],
      experimental_hostEntry: true,
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => (threadId === 'thr_cfg_a' ? threadA : threadB),
          events: { list: async () => [] },
          output: async () => ({ output: null }),
          send: async () => ({}) as any,
          interactions: { list: async () => [] as any },
        },
        environments: {
          get: async () => ({
            id: 'env_cfg',
            projectId: 'proj_cfg',
            path: tmp,
            hostId: 'host_cfg',
            status: 'ready',
            lifecycle: { phase: 'active' },
          }) as any,
        },
        projects: {
          get: async () => ({
            id: 'proj_cfg',
            name: 'Cfg Project',
            sources: [{ id: 'src_cfg', hostId: 'host_cfg', path: tmp }],
          }) as any,
        },
      },
      experimental_callHostRpc: async ({ method, input }: { method: string; input: any }) => {
        if (method === 'readAifConfig') {
          return readAifProjectConfigHost(input.root);
        }
        if (method === 'writeAifConfig') {
          inFlightWrites += 1;
          maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
          try {
            // Artificial delay exposes any unsynchronized read-modify-write race across different threadIds.
            await new Promise(resolve => setTimeout(resolve, 25));
            return await writeAifProjectConfigHost(input.root, input.patch);
          } finally {
            inFlightWrites -= 1;
          }
        }
        throw new Error(`Unexpected host RPC: ${method}`);
      },
    });

    await plugin(h.bb);
    try {
      const rpc = h.harness.behavior.callRpc.bind(h.harness.behavior);
      await Promise.all([
        rpc('setAifProjectConfig', { threadId: 'thr_cfg_a', patch: { git: { base_branch: 'develop' } } }),
        rpc('setAifProjectConfig', { threadId: 'thr_cfg_b', patch: { language: { ui: 'en' } } }),
      ]);

      assert.equal(maxConcurrentWrites, 1, 'server RPC queue must serialize writes to the same workspace across different threads');
      const finalView = await rpc('aifProjectConfig', { threadId: 'thr_cfg_a' }) as any;
      assert.equal(finalView.config.git.base_branch, 'develop');
      assert.equal(finalView.config.language.ui, 'en');
      const onDisk = await readAifProjectConfigHost(tmp);
      assert.equal(onDisk.config.git.base_branch, 'develop');
      assert.equal(onDisk.config.language.ui, 'en');
    } finally {
      await h.harness.lifecycle.dispose();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeFixAttemptIndex escalates to fixerStrongModel on 2nd auto-rework AND on manual rework after reviewIterationCount resets to 0', () => {
  const settings = {
    ...DEFAULT_HANDOFF_SETTINGS,
    coder: { providerId: 'antigravity-pool', model: 'gemini-4-hydrogen', reasoningLevel: 'high', serviceTier: null },
    fixerModel: { providerId: 'antigravity-pool', model: 'gemini-4-neon', reasoningLevel: 'high', serviceTier: null },
    fixerStrongModel: { providerId: 'pi', model: 'openai-codex/gpt-6.2-astra', reasoningLevel: 'high', serviceTier: null },
    fixEscalateAfter: 1,
  };

  // Initial coding pass (reworkRequested=false) -> coder
  const initial = resolveRoleForStage(settings, 'implementer', 1, { reworkRequested: false });
  assert.equal(initial.role, 'coder');
  assert.equal(initial.selection?.model, 'gemini-4-hydrogen');

  // Auto rework #1 (1 prior completed implementer = initial pass, reviewIterationCount=1) -> L1 fixerModel
  const att1 = computeFixAttemptIndex({
    workflowKind: 'implementer',
    stageIteration: 1,
    reworkRequested: true,
    reviewIterationCount: 1,
    priorFinishedImplementerCalls: 1,
  });
  assert.equal(att1, 1);
  const fix1 = selectFixModel(settings, att1);
  assert.equal(fix1?.tier, 'L1');
  assert.equal(fix1?.selection.model, 'gemini-4-neon');

  // Auto rework #2 (2 prior completed implementer calls) -> L2 fixerStrongModel
  const att2 = computeFixAttemptIndex({
    workflowKind: 'implementer',
    stageIteration: 1,
    reworkRequested: true,
    reviewIterationCount: 2,
    priorFinishedImplementerCalls: 2,
  });
  assert.equal(att2, 2);
  const fix2 = selectFixModel(settings, att2);
  assert.equal(fix2?.tier, 'L2');
  assert.equal(fix2?.escalated, true);
  assert.equal(fix2?.selection.model, 'openai-codex/gpt-6.2-astra');

  // Manual rework after 3 review iterations (reviewIterationCount reset to 0, 3 prior implementer calls!) -> MUST stay L2
  const attManual = computeFixAttemptIndex({
    workflowKind: 'implementer',
    stageIteration: 1,
    reworkRequested: true,
    reviewIterationCount: 0,
    priorFinishedImplementerCalls: 3,
  });
  assert.equal(attManual, 3);
  const fixManual = resolveRoleForStage(settings, 'implementer', attManual, { reworkRequested: true });
  assert.equal(fixManual.role, 'fixerStrongModel');
  assert.equal(fixManual.tier, 'L2');
  assert.equal(fixManual.selection?.model, 'openai-codex/gpt-6.2-astra');
});

test('manual review auto-rework timer stays off by default, arms when enabled, respects cancel, and enforces maxRounds cap', () => {
  const db = new Database(':memory:');
  try {
    const t0 = Date.parse('2026-12-09T02:00:00.000Z');
    const updatedAt1 = '2026-12-09T02:00:00.000Z';

    // Default off (delayMinutes=0) -> never arms
    const off = syncManualReviewAutoReworkTimer(db, {
      taskId: 'task_1',
      parentThreadId: 'thr_1',
      taskUpdatedAt: updatedAt1,
      delayMinutes: 0,
      maxRounds: 1,
      eligible: true,
      nowMs: t0,
    });
    assert.equal(off.autoReworkAt, null);

    // Enabled (5 min) -> schedules at t0 + 5m
    const armed = syncManualReviewAutoReworkTimer(db, {
      taskId: 'task_1',
      parentThreadId: 'thr_1',
      taskUpdatedAt: updatedAt1,
      delayMinutes: 5,
      maxRounds: 1,
      eligible: true,
      nowMs: t0,
    });
    assert.equal(armed.autoReworkAt, '2026-12-09T02:05:00.000Z');
    assert.equal(armed.autoReworkRoundsUsed, 0);
    assert.equal(armed.autoReworkMaxRounds, 1);

    // Not due yet at t0 + 4m
    assert.equal(listDueManualReviewAutoReworks(db, '2026-12-09T02:04:00.000Z').length, 0);

    // Due at t0 + 5m -> claim succeeds once and increments rounds used to 1
    const due = listDueManualReviewAutoReworks(db, '2026-12-09T02:05:01.000Z');
    assert.equal(due.length, 1);
    assert.equal(due[0]?.taskId, 'task_1');
    assert.equal(claimManualReviewAutoRework(db, 'task_1', 1, '2026-12-09T02:05:01.000Z'), true);
    assert.equal(claimManualReviewAutoRework(db, 'task_1', 1, '2026-12-09T02:05:02.000Z'), false);

    // Safety cap reached (1 >= maxRounds 1) -> does NOT re-arm on next pause
    const capped = syncManualReviewAutoReworkTimer(db, {
      taskId: 'task_1',
      parentThreadId: 'thr_1',
      taskUpdatedAt: '2026-12-09T02:15:00.000Z',
      delayMinutes: 5,
      maxRounds: 1,
      eligible: true,
      nowMs: Date.parse('2026-12-09T02:15:00.000Z'),
    });
    assert.equal(capped.autoReworkAt, null);
    assert.equal(capped.autoReworkRoundsUsed, 1);

    // Separate task: user cancels -> stays cancelled for same taskUpdatedAt
    syncManualReviewAutoReworkTimer(db, {
      taskId: 'task_2',
      parentThreadId: 'thr_2',
      taskUpdatedAt: updatedAt1,
      delayMinutes: 5,
      maxRounds: 2,
      eligible: true,
      nowMs: t0,
    });
    cancelManualReviewAutoReworkTimer(db, 'task_2', 'thr_2', updatedAt1);
    const afterCancel = syncManualReviewAutoReworkTimer(db, {
      taskId: 'task_2',
      parentThreadId: 'thr_2',
      taskUpdatedAt: updatedAt1,
      delayMinutes: 5,
      maxRounds: 2,
      eligible: true,
      nowMs: t0 + 60_000,
    });
    assert.equal(afterCancel.autoReworkAt, null);
    assert.equal(afterCancel.autoReworkCancelled, true);

    clearManualReviewAutoReworkSchedule(db, 'task_2');
    assert.equal(DEFAULT_AIF_PROJECT_CONFIG.workflow.verify_mode, 'normal');

    // Verify background scanner listManualReviewWaitingTasks returns only active unpaused manual-review tasks
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        manual_review_required INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO tasks (id, status, manual_review_required, paused, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      'task_wait_1',
      'review',
      1,
      0,
      '2026-12-10T01:00:00.000Z',
    );
    db.prepare('INSERT INTO tasks (id, status, manual_review_required, paused, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      'task_paused',
      'review',
      1,
      1,
      '2026-12-10T01:01:00.000Z',
    );
    db.prepare('INSERT INTO tasks (id, status, manual_review_required, paused, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      'task_other',
      'implementing',
      0,
      0,
      '2026-12-10T01:02:00.000Z',
    );
    assert.deepEqual(listManualReviewWaitingTasks(db), [
      { taskId: 'task_wait_1', updatedAt: '2026-12-10T01:00:00.000Z' },
    ]);
  } finally {
    db.close();
  }
});

test('hwaGetProjectConfig normalizes AI Factory sequential plan_id_format for handoff-core contract', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-hwa-seq-'));
  try {
    mkdirSync(path.join(tmp, '.ai-factory'), { recursive: true });
    writeFileSync(
      path.join(tmp, '.ai-factory/config.yaml'),
      SAMPLE_CONFIG_YAML
        .replace('plan_id_format: slug', 'plan_id_format: sequential')
        .replace('technical_terms: keep', 'technical_terms: mixed'),
      'utf8',
    );
    clearProjectConfigCache(tmp);
    const raw = hwaHandlers.hwaGetProjectConfig({ projectRoot: tmp }, {} as never);
    const parsed = hwaHostContract.hwaGetProjectConfig.output.parse(raw);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.workflow.plan_id_format, 'slug');
      assert.equal(parsed.value.language.technical_terms, 'keep');
    }
  } finally {
    clearProjectConfigCache(tmp);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('projectConfigToHandoffLayer preserves global commit_and_push when skip_push_after_commit is false and caps push when true', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'aif-commit-mode-layer-'));
  try {
    mkdirSync(path.join(tmp, '.ai-factory'), { recursive: true });

    // 1. skip_push_after_commit: false -> global commit_and_push passes through (NOT clobbered to none!)
    writeFileSync(path.join(tmp, '.ai-factory/config.yaml'), SAMPLE_CONFIG_YAML, 'utf8');
    clearProjectConfigCache(tmp);
    const allowPushRes = hwaHostContract.hwaGetProjectConfig.output.parse(
      await hwaHandlers.hwaGetProjectConfig({ projectRoot: tmp }, {} as never),
    );
    assert.equal(allowPushRes.ok, true);
    if (allowPushRes.ok) {
      const layer = projectConfigToHandoffLayer(allowPushRes.value);
      const effFromGlobalPush = resolveEffectiveSettings({
        global: { commitMode: 'commit_and_push' },
        projectConfig: layer,
      });
      assert.equal(effFromGlobalPush.commitMode, 'commit_and_push');

      const effFromGlobalNone = resolveEffectiveSettings({
        global: { commitMode: 'none' },
        projectConfig: layer,
      });
      assert.equal(effFromGlobalNone.commitMode, 'none');
    }

    // 2. skip_push_after_commit: true -> caps global commit_and_push to commit, leaves global none as none, allows explicit project override
    writeFileSync(
      path.join(tmp, '.ai-factory/config.yaml'),
      SAMPLE_CONFIG_YAML.replace('skip_push_after_commit: false', 'skip_push_after_commit: true'),
      'utf8',
    );
    clearProjectConfigCache(tmp);
    const skipPushRes = hwaHostContract.hwaGetProjectConfig.output.parse(
      await hwaHandlers.hwaGetProjectConfig({ projectRoot: tmp }, {} as never),
    );
    assert.equal(skipPushRes.ok, true);
    if (skipPushRes.ok) {
      const layer = projectConfigToHandoffLayer(skipPushRes.value);
      assert.equal(
        resolveEffectiveSettings({ global: { commitMode: 'commit_and_push' }, projectConfig: layer }).commitMode,
        'commit',
      );
      assert.equal(
        resolveEffectiveSettings({ global: { commitMode: 'none' }, projectConfig: layer }).commitMode,
        'none',
      );
      assert.equal(
        resolveEffectiveSettings({
          global: { commitMode: 'commit_and_push' },
          projectConfig: layer,
          project: { commitMode: 'commit_and_push' },
        }).commitMode,
        'commit_and_push',
      );
    }
  } finally {
    clearProjectConfigCache(tmp);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('inactivityTimeoutMinutes defaults to 20, parses stored profiles safely, and merges global -> project -> task layers', () => {
  assert.equal(DEFAULT_HANDOFF_SETTINGS.inactivityTimeoutMinutes, 20);
  assert.equal(resolveEffectiveSettings({}).inactivityTimeoutMinutes, 20);

  // Legacy stored profile lacking inactivityTimeoutMinutes omits the field so effective falls back to 20
  const legacyProfile = parseStoredProfile({
    planMode: 'fast',
    autoMode: true,
    maxReviewIterations: 4,
  });
  assert.equal(Object.hasOwn(legacyProfile, 'inactivityTimeoutMinutes'), false);
  assert.equal(
    resolveEffectiveSettings({ global: legacyProfile }).inactivityTimeoutMinutes,
    20,
  );

  // Boundary & valid values 5..120 are accepted
  assert.equal(parseStoredProfile({ inactivityTimeoutMinutes: 5 }).inactivityTimeoutMinutes, 5);
  assert.equal(parseStoredProfile({ inactivityTimeoutMinutes: 20 }).inactivityTimeoutMinutes, 20);
  assert.equal(parseStoredProfile({ inactivityTimeoutMinutes: 120 }).inactivityTimeoutMinutes, 120);

  // Invalid values are ignored without discarding valid sibling fields
  for (const bad of [4, 121, 15.5, '20']) {
    const parsed = parseStoredProfile({
      planMode: 'fast',
      inactivityTimeoutMinutes: bad,
    });
    assert.equal(parsed.planMode, 'fast');
    assert.equal(
      Object.hasOwn(parsed, 'inactivityTimeoutMinutes'),
      false,
      `Invalid inactivityTimeoutMinutes (${JSON.stringify(bad)}) must be ignored`,
    );
  }

  // 3-layer precedence: global -> project -> task
  assert.equal(
    resolveEffectiveSettings({
      global: { inactivityTimeoutMinutes: 30 },
    }).inactivityTimeoutMinutes,
    30,
  );
  assert.equal(
    resolveEffectiveSettings({
      global: { inactivityTimeoutMinutes: 30 },
      project: { inactivityTimeoutMinutes: 45 },
    }).inactivityTimeoutMinutes,
    45,
  );
  assert.equal(
    resolveEffectiveSettings({
      global: { inactivityTimeoutMinutes: 30 },
      project: { inactivityTimeoutMinutes: 45 },
      task: { inactivityTimeoutMinutes: 15 },
    }).inactivityTimeoutMinutes,
    15,
  );
});
