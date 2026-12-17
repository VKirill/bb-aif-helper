import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import { rpcContract, type HandoffModeView } from '../contract.ts';
import {
  DEFAULT_HANDOFF_SETTINGS,
  DEFAULT_PROJECT_GIT,
  handoffSettingsViewSchema,
  type HandoffSettingsView,
} from '../handoff-settings.ts';
import {
  handoffBlockInfoSchema,
  handoffErrorCategorySchema,
  handoffRunViewSchema,
  type HandoffBlockInfo,
  type HandoffErrorCategory,
  type HandoffRunView,
  type HandoffWorkerChip,
} from '../model.ts';
import {
  formatCheckoutBlockerSummary,
  handoffBlockGuidance,
  localizeHandoffBlockedReason,
} from '../handoff-recovery-view.ts';
import { workflowActions } from '../workflow.ts';
import { snapshot, threadScope } from './fixtures.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of [
  'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node',
  'MutationObserver', 'getComputedStyle', 'CustomEvent', 'Event', 'NodeFilter', 'HTMLInputElement',
]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  configurable: true,
  value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
});
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  configurable: true,
  value: (id: number) => clearTimeout(id),
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});

const { loadPluginApp, renderSlot: baseRenderSlot } = await import('@get-bb/plugin-sdk/testing/app');
const { act, fireEvent, waitFor, within } = await import('@testing-library/react');
const { createElement } = await import('react');
const app = await loadPluginApp(() => import('../app.tsx'));

const runBanner = app.composerCustomizations.find(c => c.id === 'aif-mode')!.banners![0];
const modeAction = app.composerCustomizations.find(c => c.id === 'aif-mode')!.actions![0];
const suggestionBanner = app.composerCustomizations.find(c => c.id === 'suggested-commands')!.banners![0];
const workflowTab = app.tabs.find(t => t.id === 'workflow')!;
const contextItem = app.threadContextItems.find(entry => entry.id === 'workflow')!;

const renderSlot: typeof baseRenderSlot = (registration, props, options) =>
  baseRenderSlot(registration, props, {
    ...options,
    experimental_rpcContract: rpcContract,
    rpc: { cardVisibility: () => ({ state: 'current' }), ...options?.rpc },
  });

function makeMode(patch: Partial<HandoffModeView> = {}): HandoffModeView {
  return {
    mode: 'active',
    activation: 'act_1',
    interview: false,
    research: null,
    reason: null,
    planner: null,
    previous: null,
    localAif: null,
    ...patch,
  };
}

function makeBlock(patch: Partial<HandoffBlockInfo> = {}): HandoffBlockInfo {
  return handoffBlockInfoSchema.parse({
    errorCategory: 'unknown',
    blockedFromStatus: 'implementing',
    failedStage: 'implementer',
    failedRole: 'coder',
    blockedReason: 'Выполнение остановлено для вмешательства пользователя.',
    retryAfter: null,
    retryCount: 1,
    canRetry: true,
    canSwitchModel: true,
    dirtyFiles: [],
    branch: null,
    hungCommand: null,
    gateBlockers: [],
    ...patch,
  });
}

function makeWorker(patch: Partial<HandoffWorkerChip> = {}): HandoffWorkerChip {
  return {
    attemptId: 'att_1',
    stage: 'implementer',
    role: 'coder',
    threadId: 'thr_worker_1',
    state: 'sent',
    modelLabel: 'gpt-5.4',
    taskLabel: null,
    round: 1,
    reason: null,
    ...patch,
  };
}

function makeRun(patch: Partial<HandoffRunView> = {}): HandoffRunView {
  return handoffRunViewSchema.parse({
    id: 'task_audit_1',
    threadId: 'thr_audit',
    projectId: 'proj_test',
    environmentId: 'env_test',
    hostId: 'host_test',
    status: 'implementing',
    revision: 3,
    stopping: false,
    autoMode: true,
    isFix: false,
    plannerMode: 'full',
    planPath: '.ai-factory/plans/feature.md',
    branchName: 'feature/task-1',
    reworkRequested: false,
    runPlanImprove: true,
    runPostVerify: true,
    skipReview: false,
    exploreEnabled: true,
    checklistProgress: { completed: 1, total: 3 },
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    verifyFixAttempt: 0,
    verifyMaxFixAttempts: 2,
    question: null,
    grillingStallKind: null,
    summary: null,
    permittedActions: [],
    block: null,
    manualReview: null,
    recoveryFix: null,
    activeWorkers: [],
    completedSources: [],
    ...patch,
  });
}

function makeSettingsView(patch: Partial<HandoffSettingsView> = {}): HandoffSettingsView {
  return handoffSettingsViewSchema.parse({
    effective: { ...DEFAULT_HANDOFF_SETTINGS },
    overrides: {},
    inheritedVerify: 'normal',
    inheritedGit: { ...DEFAULT_PROJECT_GIT },
    gitInherited: true,
    issues: [],
    permissions: {
      canEditRoles: true,
      canEditPlanMode: true,
      canEditCycle: true,
      lockReason: null,
    },
    ...patch,
  });
}

function defaultPanelRpc(overrides: Record<string, (...args: any[]) => any> = {}) {
  return {
    status: () => {
      const s = snapshot();
      s.actions = workflowActions(s);
      return s;
    },
    delegation: () => ({
      choice: { mode: 'self' },
      research: { mode: 'self' },
      research2: { mode: 'self' },
      research3: { mode: 'self' },
      verify: { mode: 'self' },
      review: { mode: 'self' },
      checkersEnabled: { verify: true, review: true },
      configured: true,
      foreign: null,
      error: null,
      providers: [],
      children: [],
      defaults: null,
      handoffDefaults: null,
      appliedDefaults: null,
    }),
    workflowMode: () => ({
      projectId: 'proj_test',
      mode: 'aif',
      scopeKey: 'project:proj_test',
      scopeLevel: 'project',
      scopeLabel: 'demo',
      inherited: false,
      projectMode: 'aif',
    }),
    handoffMode: () => makeMode({ mode: 'off' }),
    handoffCheckoutBlockers: () => ({ hostId: 'host_test', rootPath: '/project', blockers: [] }),
    handoffSettings: () => makeSettingsView(),
    chipScoring: () => ({
      connection: null,
      enabled: false,
      suggestFromContext: false,
      source: 'manual',
      catalogName: null,
      catalogAvailable: false,
      catalogNames: [],
      manualKeySet: false,
      lastError: null,
      lastScoredAt: null,
      lastRequestAt: null,
    }),
    ...overrides,
  };
}

test('handoff-recovery-view.ts is 100% pure domain and contains ZERO regex literals or RegExp constructors', () => {
  const recoveryViewPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'handoff-recovery-view.ts');
  const sourceText = fs.readFileSync(recoveryViewPath, 'utf8');
  const sf = ts.createSourceFile('handoff-recovery-view.ts', sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      violations.push(`RegularExpressionLiteral: ${node.getText(sf)}`);
    }
    if (ts.isIdentifier(node) && node.text === 'RegExp') {
      violations.push(`RegExp identifier at pos ${node.getStart(sf)}`);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith('node:') || spec === 'fs' || spec === 'child_process' || spec.startsWith('@get-bb/plugin-sdk')) {
        violations.push(`Forbidden non-domain import: ${spec}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.deepEqual(violations, []);

  // Verify whitespace collapsing works cleanly without regex
  const blockerSummary = formatCheckoutBlockerSummary({
    taskId: 'task_ws',
    parentThreadId: 'thr_owner',
    title: '  Multi   line\n\tblocker   title  ',
    status: 'implementing',
    paused: false,
    commitStatus: null,
    reasons: ['pipeline'],
    parentState: 'live',
    updatedAt: '2026-12-17T00:00:00.000Z',
    worktreePath: null,
    bridgeState: 'active',
    intakeState: 'active',
    revision: '1',
    canRelease: true,
  });
  assert.ok(blockerSummary.startsWith('«Multi line blocker title»'));
});

test('C2-01: localizeHandoffBlockedReason & handoffBlockGuidance translate upstream English boilerplate to Russian and preserve custom strings', () => {
  const englishCases: Array<{
    category: HandoffErrorCategory;
    reason: string;
    expectedSubstring: string;
  }> = [
    {
      category: 'verify_remediation_failed',
      reason: 'Verify remediation failed. The working tree may contain partial changes; inspect it before retrying. Automatic retry is disabled.',
      expectedSubstring: 'Автоисправление не устранило проблему',
    },
    {
      category: 'verify_remediation_failed',
      reason: 'Verification failed after remediation. The working tree may contain changes; inspect it before retrying.',
      expectedSubstring: 'Повторная верификация после автоисправления не прошла',
    },
    {
      category: 'verify_remediation_failed',
      reason: 'Verify stage timed out. The working tree may contain partial remediation changes; inspect it before retrying.',
      expectedSubstring: 'Превышено время ожидания на этапе Verify',
    },
    {
      category: 'verify_invalid_gate',
      reason: 'Verify stage did not return a valid final aif-gate-result. Review the Verification section before retrying.',
      expectedSubstring: 'Верификатор завершился без итогового блока aif-gate-result',
    },
    {
      category: 'verify_blocking_gate',
      reason: 'Verify stage returned a blocking gate result. Remediation limit reached (2/2). Review the Verification section for details.',
      expectedSubstring: 'Лимит попыток автоисправления исчерпан',
    },
    {
      category: 'verify_blocking_gate',
      reason: 'Verify stage returned a blocking gate result. Review the Verification section for details.',
      expectedSubstring: 'Верификация завершилась с блокирующими замечаниями',
    },
    {
      category: 'rate_limit',
      reason: 'Coordinator pre-start runtime gate: time limit still blocked (hint=sdk_event)',
      expectedSubstring: 'Запуск отложен из-за лимита квоты выбранной модели',
    },
    {
      category: 'rate_limit',
      reason: 'Runtime usage limit reached. Task auto-paused until the retry window.',
      expectedSubstring: 'Достигнут лимит использования модели',
    },
    {
      category: 'auth',
      reason: 'Runtime authentication failed. Check the configured runtime profile.',
      expectedSubstring: 'Ошибка авторизации у провайдера модели',
    },
    {
      category: 'permission',
      reason: 'Runtime permissions blocked this task. Check the configured runtime profile or approval mode.',
      expectedSubstring: 'ограничением прав доступа провайдера',
    },
    {
      category: 'spawn_rejected',
      reason: 'Runtime capability check failed. Check the configured runtime profile for this stage.',
      expectedSubstring: 'не поддерживает требуемый режим',
    },
    {
      category: 'model_not_found',
      reason: 'Configured model was not found for the selected runtime. Manual action required before retry.',
      expectedSubstring: 'Выбранная модель не найдена у провайдера',
    },
    {
      category: 'context_length',
      reason: 'Request exceeded the model context limit. Manual action required before retry.',
      expectedSubstring: 'превысил допустимый размер контекста модели',
    },
    {
      category: 'content_filter',
      reason: 'Request blocked by provider content policy. Manual action required before retry.',
      expectedSubstring: 'фильтром безопасности провайдера',
    },
    {
      category: 'timeout',
      reason: 'Runtime request timed out. Task will retry automatically.',
      expectedSubstring: 'Время ожидания ответа от модели истекло',
    },
    {
      category: 'stream',
      reason: 'Runtime stream failed. Task will retry automatically.',
      expectedSubstring: 'Поток ответа модели оборвался',
    },
    {
      category: 'transport',
      reason: 'Provider temporarily unavailable. Manual action required before retry.',
      expectedSubstring: 'Провайдер модели временно недоступен',
    },
    {
      category: 'transport',
      reason: 'Runtime request failed. Task will retry automatically.',
      expectedSubstring: 'Провайдер модели временно недоступен',
    },
    {
      category: 'worker_stalled',
      reason: 'Watchdog: task stale in implementing for 45m',
      expectedSubstring: 'Этап превысил допустимое время без ответа',
    },
    {
      category: 'branch_drift',
      reason: 'Auto-queue commit changed the task branch. Restore the task branch and retry.',
      expectedSubstring: 'Во время автокоммита сменилась рабочая ветка',
    },
    {
      category: 'dirty_worktree',
      reason: 'Auto-queue commit left uncommitted changes. Inspect the work tree and retry.',
      expectedSubstring: 'После автокоммита в рабочей папке остались незаписанные изменения',
    },
    {
      category: 'unknown',
      reason: 'Auto-queue commit runtime failed before a clean commit was verified.',
      expectedSubstring: 'Не удалось автоматически создать чистый коммит',
    },
    {
      category: 'unknown',
      reason: 'Auto-queue commit did not create exactly one commit. Inspect agent logs and retry.',
      expectedSubstring: 'Не удалось автоматически создать чистый коммит',
    },
    {
      category: 'unknown',
      reason: 'Auto-queue commit failed: task 123 not found.',
      expectedSubstring: 'Не удалось автоматически создать чистый коммит',
    },
    {
      category: 'dirty_worktree',
      reason: 'Branch isolation failure (dirty_worktree): working tree has modifications',
      expectedSubstring: 'незакоммиченные изменения',
    },
    {
      category: 'base_branch_unavailable',
      reason: 'Branch isolation failure (base_branch_unavailable): origin/main missing',
      expectedSubstring: 'Базовая ветка недоступна',
    },
    {
      category: 'base_update_failed',
      reason: 'Branch isolation failure (base_update_failed): ff-only failed',
      expectedSubstring: 'обновить базовую ветку',
    },
    {
      category: 'git_checkout_or_create_failed',
      reason: 'Branch isolation failure (checkout_failed): lock exists',
      expectedSubstring: 'создать или переключить рабочую ветку Git',
    },
    {
      category: 'git_repo_invalid',
      reason: 'Branch isolation failure (git_repo_invalid): not a git repository',
      expectedSubstring: 'корректным репозиторием Git',
    },
    {
      category: 'plan_missing_or_invalid',
      reason: 'Planner completed without producing a non-empty plan file.',
      expectedSubstring: 'файл плана пуст или не был создан',
    },
    {
      category: 'plan_missing_or_invalid',
      reason: 'No plan was generated by the planning stage.',
      expectedSubstring: 'файл плана пуст или не был создан',
    },
  ];

  for (const tc of englishCases) {
    const block = makeBlock({ errorCategory: tc.category, blockedReason: tc.reason });
    const localized = localizeHandoffBlockedReason(tc.reason, tc.category, block);
    assert.ok(
      localized.includes(tc.expectedSubstring),
      `expected "${localized}" to include "${tc.expectedSubstring}" for "${tc.reason}"`,
    );
    assert.equal(localized.includes('Automatic retry is disabled'), false);
    const guidance = handoffBlockGuidance(block);
    assert.ok(guidance.summary.includes(tc.expectedSubstring));
  }

  // branch_drift with block.branch omits redundant English "Branch isolation failure (...)" tail
  const driftEnglish = handoffBlockGuidance(
    makeBlock({
      errorCategory: 'branch_drift',
      branch: { expected: 'feature/task-7', actual: 'main' },
      blockedReason: 'Branch isolation failure (branch_drift): expected feature/task-7, got main',
    }),
  );
  assert.equal(driftEnglish.summary, 'Ожидалась ветка «feature/task-7», текущая — «main».');
  assert.equal(driftEnglish.summary.includes('Branch isolation failure'), false);

  // branch_drift with custom Russian or test string appends it verbatim
  const driftCustom = handoffBlockGuidance(
    makeBlock({
      errorCategory: 'branch_drift',
      branch: { expected: 'feature/task-7', actual: 'main' },
      blockedReason: 'Текущая ветка не совпадает.',
    }),
  );
  assert.equal(driftCustom.summary, 'Ожидалась ветка «feature/task-7», текущая — «main». Текущая ветка не совпадает.');

  // Custom strings and worker_stalled hungCommand pass through untouched
  for (const custom of ['Reason for timeout', 'pre-commit hook rejected', 'Собственная причина блокировки']) {
    const block = makeBlock({ errorCategory: 'unknown', blockedReason: custom });
    assert.equal(handoffBlockGuidance(block).summary, custom);
  }
  const stalled = handoffBlockGuidance(
    makeBlock({
      errorCategory: 'worker_stalled',
      blockedReason: 'Watchdog: task stale in verify for 30m',
      hungCommand: 'pytest -q',
    }),
  );
  assert.ok(stalled.summary.includes('Этап превысил допустимое время без ответа'));
  assert.ok(stalled.summary.includes('Зависшая команда: pytest -q'));
});

test('C4-01: all single-line commentPlaceholder strings fit <= 28 chars and Input carries iOS-safe truncation classes', async () => {
  for (const category of handoffErrorCategorySchema.options) {
    const guidance = handoffBlockGuidance(makeBlock({ errorCategory: category }));
    if (guidance.commentPlaceholder !== null) {
      assert.ok(
        guidance.commentPlaceholder.length <= 28,
        `${category} placeholder "${guidance.commentPlaceholder}" exceeds 28 chars (${guidance.commentPlaceholder.length})`,
      );
    }
  }

  for (const scenario of [
    {
      label: 'Комментарий к плану',
      run: makeRun({ status: 'plan_ready', autoMode: false, permittedActions: ['start_implementation', 'fast_fix'] }),
    },
    {
      label: 'Комментарий к ревью',
      run: makeRun({
        status: 'review',
        permittedActions: ['request_review_changes'],
        manualReview: { required: true, handoffReason: 'max_iterations', iteration: 2, maxIterations: 2, blockingFindings: [] },
      }),
    },
    {
      label: 'Комментарий к результату',
      run: makeRun({ status: 'done', permittedActions: ['approve_done', 'request_changes'] }),
    },
    {
      label: 'Комментарий к восстановлению',
      run: makeRun({
        status: 'blocked_external',
        permittedActions: ['retry_from_blocked'],
        block: makeBlock({ errorCategory: 'verify_remediation_failed', blockedReason: 'Verify remediation failed.' }),
      }),
    },
  ]) {
    const slot = renderSlot(runBanner, {}, {
      pluginId: 'aif-chat',
      composer: { scope: threadScope('thr_placeholder') },
      rpc: {
        aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
        handoffMode: () => makeMode(),
        handoffStatus: () => scenario.run,
        handoffOriginLink: () => null,
        handoffSettings: () => makeSettingsView(),
      },
    });
    try {
      const input = (await slot.findByLabelText(scenario.label)) as HTMLInputElement;
      assert.ok(input.placeholder.length > 0 && input.placeholder.length <= 28, `${scenario.label}: "${input.placeholder}"`);
      assert.ok(input.className.includes('placeholder:text-xs'));
      assert.ok(input.className.includes('placeholder:truncate'));
      assert.ok(input.className.includes('text-ellipsis'));
      assert.ok(input.className.includes('max-md:pointer-coarse:text-base'));
    } finally {
      slot.lifecycle.unmount();
    }
  }
});

test('C4-02: WorkflowCard allows new-thread split menu and Handoff launch when idle with pendingConfirmation, blocks on checkoutBlockers, and renders evolveBanner split menu', async () => {
  const runCalls: any[] = [];
  const handoffLaunchCalls: any[] = [];
  const waitingSnapshot = snapshot({
    threadState: 'idle',
    pendingConfirmation: true,
    pendingQuestions: 1,
    maintenance: { unprocessedPatches: 6, totalPatches: 8, openRoadmapMilestones: 0 },
  });
  waitingSnapshot.skills = [...waitingSnapshot.skills, 'aif-evolve'];
  waitingSnapshot.actions = workflowActions(waitingSnapshot);

  let checkoutBlockers: any[] = [];
  const slot = renderSlot(workflowTab as any, { threadId: 'thr_idle_confirm', environment: { id: 'env_test' } }, {
    rpc: defaultPanelRpc({
      status: () => waitingSnapshot,
      handoffCheckoutBlockers: () => ({ hostId: 'host_test', rootPath: '/project', blockers: checkoutBlockers }),
      run: (input: any) => {
        runCalls.push(input);
        return { sent: true, spawnedThreadId: `thr_spawn_${runCalls.length}`, message: 'Запущено' };
      },
      handoffLaunchPlan: (input: any) => {
        handoffLaunchCalls.push(input);
        return { threadId: 'thr_handoff_new', taskId: 'task_new' };
      },
    }),
  });
  try {
    const mainImplementBtn = (await slot.findByRole('button', { name: 'Выполнить план' })) as HTMLButtonElement;
    assert.equal(mainImplementBtn.disabled, true, 'in-chat execution must stay disabled while pendingConfirmation/pendingQuestions');

    // Split chevron must be enabled so user can launch in a new thread!
    const splitChevron = slot.container.querySelector('[data-action-menu="implement"]') as HTMLButtonElement;
    assert.ok(splitChevron);
    assert.equal(splitChevron.disabled, false, 'split chevron must stay enabled when thread is idle awaiting user reply');
    fireEvent.click(splitChevron);
    const menu = await slot.findByRole('menu');
    assert.equal((within(menu).getByRole('menuitem', { name: 'В этом чате' }) as HTMLButtonElement).disabled, true);
    const newThreadItem = within(menu).getByRole('menuitem', { name: 'В новом чате' }) as HTMLButtonElement;
    assert.equal(newThreadItem.disabled, false);
    fireEvent.click(newThreadItem);
    await waitFor(() => assert.equal(runCalls.length, 1));
    assert.equal(runCalls[0].actionId, 'implement');
    assert.equal(runCalls[0].launchMode, 'new-thread');

    // Evolve banner also exposes SplitActionButton for new-thread launch
    const evolveMain = slot.getByRole('button', { name: /Обучить навыки · 6 патчей/ }) as HTMLButtonElement;
    assert.equal(evolveMain.getAttribute('data-aif-evolve-banner'), 'true');
    assert.equal(evolveMain.disabled, true);
    const evolveChevron = slot.container.querySelector('[data-action-menu="evolve-skills"]') as HTMLButtonElement;
    assert.ok(evolveChevron, 'evolveBanner must render SplitActionButton');
    assert.equal(evolveChevron.disabled, false);

    // Handoff launch button is enabled when idle with pendingConfirmation and no checkout blockers
    const handoffBtn = slot.getByRole('button', { name: 'Запустить в Handoff' }) as HTMLButtonElement;
    assert.equal(handoffBtn.disabled, false);
    fireEvent.click(handoffBtn);
    await waitFor(() => assert.equal(handoffLaunchCalls.length, 1));

    // Once checkoutBlockers are non-empty, both Запустить в Handoff and plan-locked new-thread launch disable
    checkoutBlockers = [{
      taskId: 'task_busy',
      parentThreadId: 'thr_other',
      title: 'Active Handoff',
      status: 'implementing',
      paused: false,
      commitStatus: null,
      reasons: ['pipeline'],
      parentState: 'live',
      updatedAt: '2026-12-17T00:00:00.000Z',
      worktreePath: null,
      bridgeState: 'active',
      intakeState: 'active',
      revision: '1',
      canRelease: true,
    }];
    await slot.behavior.experimental_invalidateRpc(['thread:thr_idle_confirm']);
    await waitFor(() => {
      assert.equal((slot.getByRole('button', { name: 'Запустить в Handoff' }) as HTMLButtonElement).disabled, true);
      assert.equal((slot.container.querySelector('[data-action-menu="implement"]') as HTMLButtonElement).disabled, true);
    });
  } finally {
    slot.lifecycle.unmount();
    window.sessionStorage.clear();
  }
});

test('C4-03: SuggestionBar disables new-thread split trigger on plan-locked chips when threadState is active while keeping unlocked chips enabled', async () => {
  const activeSuggestions = {
    sourceKey: 'c'.repeat(64),
    fingerprint: 'a'.repeat(64),
    threadState: 'active',
    origin: 'reply' as const,
    gateError: null,
    gate: {
      schema_version: 1,
      gate: 'verify',
      status: 'fail' as const,
      blocking: true,
      blockers: [{ id: 'B1', severity: 'error' as const, summary: 'Fail', file: null }],
      affected_files: [],
      suggested_next: { command: '/aif-fix', reason: 'Fix verify' },
    },
    items: [
      { id: 'aif-implement', command: '/aif-implement "@.ai-factory/plans/demo.md"', available: true, reason: 'Locked plan' },
      { id: 'aif-fix', command: '/aif-fix Fix verify', available: true, reason: 'Locked gate fix' },
      { id: 'aif-architecture', command: '/aif-architecture', available: true, reason: 'Unlocked command' },
    ],
  };

  const slot = renderSlot(suggestionBanner, {}, {
    composer: { scope: threadScope('thr_chip_active') },
    rpc: { suggestions: () => activeSuggestions },
  });
  try {
    await slot.findByRole('button', { name: '/aif-architecture' });
    const implMore = slot.container.querySelector('[data-suggestion-menu="aif-implement"]') as HTMLButtonElement;
    const fixMore = slot.container.querySelector('[data-suggestion-menu="aif-fix"]') as HTMLButtonElement;
    const archMore = slot.container.querySelector('[data-suggestion-menu="aif-architecture"]') as HTMLButtonElement;
    assert.ok(implMore && fixMore && archMore);
    assert.equal(implMore.disabled, true, 'plan-locked aif-implement split menu must be disabled while thread is active');
    assert.equal(fixMore.disabled, true, 'gate-backed aif-fix split menu must be disabled while thread is active');
    assert.equal(archMore.disabled, false, 'unlocked aif-architecture split menu must remain available for new-thread launch');
  } finally {
    slot.lifecycle.unmount();
  }
});

test('C4-04, C4-06, C4-08, C4-09, C4-10: mobile compact HandoffRunCard header, timeline model cap, role picker empty-model guard, and merge running guard', async () => {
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

  const activeRun = makeRun({
    status: 'implementing',
    activeWorkers: [
      makeWorker({ attemptId: 'a1', threadId: 'thr_w1', modelLabel: 'claude-opus-4-6' }),
      makeWorker({ attemptId: 'a2', threadId: 'thr_w2', modelLabel: 'gpt-5.4' }),
      makeWorker({ attemptId: 'a3', threadId: 'thr_w3', modelLabel: 'gemini-4-neon' }),
    ],
  });

  const mobileSlot = renderSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_mobile_390') },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
      handoffMode: () => makeMode({ mode: 'active' }),
      handoffStatus: () => activeRun,
      handoffOriginLink: () => null,
    },
  });
  try {
    const stopBtn = await mobileSlot.findByRole('button', { name: 'Остановить Handoff' });
    assert.equal(stopBtn.textContent, '', 'compact mobile header Stop button hides visible "Стоп" label while keeping aria-label');
    const titleStrong = mobileSlot.getByText('Handoff · Реализация');
    assert.ok(titleStrong.parentElement?.className.includes('min-w-[5.5rem]'));
    const pillText = mobileSlot.getByText('В фоне: 3');
    assert.ok(pillText.parentElement?.className.includes('max-w-[9rem]'));

    // Expand card on compact viewport, verify Progress shrink-0 and timeline +1 model cap
    fireEvent.click(mobileSlot.getByRole('button', { name: 'Развернуть панель Handoff' }));
    const progress = await mobileSlot.findByRole('progressbar', { name: 'Прогресс Handoff' });
    assert.ok(progress.className.includes('shrink-0'));
    fireEvent.click(mobileSlot.getByRole('button', { name: /Пройденные шаги · 0/ }));
    const timeline = await mobileSlot.findByRole('list', { name: 'Хронология исполнителей' });
    assert.ok(within(timeline).getByText('+1'), 'active-group timeline row caps models to 2 and shows +1 badge');
  } finally {
    mobileSlot.lifecycle.unmount();
    (window as any).matchMedia = prevMatchMedia;
  }

  // C4-09a: "Сохранить модель и повторить" disables when picked model is empty
  const notFoundRun = makeRun({
    status: 'blocked_external',
    permittedActions: ['retry_from_blocked'],
    block: makeBlock({
      errorCategory: 'model_not_found',
      blockedFromStatus: 'review',
      failedStage: 'reviewer',
      failedRole: 'reviewer',
      canSwitchModel: true,
    }),
  });
  const modelSlot = renderSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_empty_model') },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
      handoffMode: () => makeMode({ mode: 'active' }),
      handoffStatus: () => notFoundRun,
      handoffOriginLink: () => null,
      handoffSettings: () => makeSettingsView(),
    },
  });
  try {
    const picker = within(await modelSlot.findByTestId('bb-provider-model-picker'));
    fireEvent.change(picker.getByLabelText('Provider ID'), { target: { value: 'codex' } });
    fireEvent.change(picker.getByLabelText('Model'), { target: { value: '   ' } });
    fireEvent.click(picker.getByRole('button', { name: 'Apply execution selection' }));
    const saveRetryBtn = modelSlot.getByRole('button', { name: 'Сохранить модель и повторить' }) as HTMLButtonElement;
    assert.equal(saveRetryBtn.disabled, true, 'must disable save+retry when picked model string is blank');
  } finally {
    modelSlot.lifecycle.unmount();
  }

  // C4-09b: Handoff "Слить в main" disables while composer isRunning is true
  const verifiedMergeRun = makeRun({
    status: 'verified',
    branchName: 'feature/x',
    baseBranch: 'main',
    aheadOfBase: 2,
    summary: 'Ready',
  });
  const busyMergeSlot = renderSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_merge_busy'), isRunning: true },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
      handoffMode: () => makeMode({ mode: 'active' }),
      handoffStatus: () => verifiedMergeRun,
      handoffOriginLink: () => null,
    },
  });
  try {
    const mergeBtn = (await busyMergeSlot.findByRole('button', { name: 'Слить в main' })) as HTMLButtonElement;
    assert.equal(mergeBtn.disabled, true, 'merge button must be disabled while composer isRunning');
  } finally {
    busyMergeSlot.lifecycle.unmount();
  }
});

test('C4-05 & C4-11..13: switching threads/tasks resets AifModeAction confirm dialog, AifActivationCard dismiss, HandoffRunCard task comments, WorkflowCard view/errors, and ContextBannerAction errors', async () => {
  // 1) AifModeAction confirm dialog must reset when composer scope switches from thr_a to thr_b
  const modeSlot = renderSlot(modeAction, {}, {
    pluginId: 'aif-chat',
    composer: {
      scope: threadScope('thr_a'),
      selection: { providerId: 'codex', model: 'gpt-5.4', reasoningLevel: 'high' },
    },
    rpc: {
      aifMode: () => ({ projectId: 'proj_test', on: false, configured: true }),
      handoffMode: (input: any) => makeMode({ mode: input.threadId === 'thr_a' ? 'active' : 'off' }),
      handoffStatus: (input: any) => (input.threadId === 'thr_a' ? makeRun({ threadId: 'thr_a', status: 'implementing' }) : null),
      workflowMode: () => ({ projectId: 'proj_test', mode: 'handoff', scopeKey: 'project:proj_test', scopeLevel: 'project', scopeLabel: 'demo', inherited: false, projectMode: 'handoff' }),
    },
  });
  try {
    const trigger = await modeSlot.findByRole('button', { name: 'Режим работы AI Factory' });
    await waitFor(() => assert.equal((trigger as HTMLButtonElement).disabled, false));
    fireEvent.click(trigger);
    await within(document.body).findByText('Остановить активный Handoff?');

    await modeSlot.behavior.setComposerScope(threadScope('thr_b'));
    await waitFor(() => {
      assert.equal(within(document.body).queryByText('Остановить активный Handoff?'), null, 'confirm dialog must unmount on thread switch');
    });
  } finally {
    modeSlot.lifecycle.unmount();
  }

  // 2) AifActivationCard dismissal on thr_a must not hide activation card on thr_b, and HandoffRunCard task switch resets comments
  let currentTaskId = 'task_1';
  const composerBannerSlot = renderSlot(runBanner, {}, {
    pluginId: 'aif-chat',
    composer: { scope: threadScope('thr_task_switch') },
    rpc: {
      aifMode: (input: any) => ({
        projectId: 'proj_test',
        on: input.threadId !== 'thr_task_switch',
        configured: true,
        needsActivation: input.threadId !== 'thr_task_switch',
      }),
      handoffMode: (input: any) => makeMode({ mode: input.threadId === 'thr_task_switch' ? 'active' : 'off' }),
      handoffStatus: (input: any) =>
        input.threadId === 'thr_task_switch'
          ? makeRun({
              id: currentTaskId,
              threadId: 'thr_task_switch',
              status: 'plan_ready',
              autoMode: false,
              permittedActions: ['start_implementation', 'fast_fix'],
            })
          : null,
      handoffOriginLink: () => null,
    },
  });
  try {
    const planInput = (await composerBannerSlot.findByLabelText('Комментарий к плану')) as HTMLInputElement;
    fireEvent.change(planInput, { target: { value: 'Черновик для первой задачи' } });
    assert.equal(planInput.value, 'Черновик для первой задачи');

    // New task starts in the SAME thread -> task-scoped comment resets
    currentTaskId = 'task_2';
    await composerBannerSlot.behavior.experimental_invalidateRpc(['thread:thr_task_switch']);
    await waitFor(() => {
      assert.equal((composerBannerSlot.getByLabelText('Комментарий к плану') as HTMLInputElement).value, '');
    });

    // Switch to thr_act_1 -> dismiss AifActivationCard -> switch to thr_act_2 -> card reappears
    await composerBannerSlot.behavior.setComposerScope(threadScope('thr_act_1'));
    await composerBannerSlot.findByText('AI Factory подключён к треду');
    fireEvent.click(composerBannerSlot.getByRole('button', { name: 'Скрыть карточку активации' }));
    assert.equal(composerBannerSlot.queryByText('AI Factory подключён к треду'), null);

    await composerBannerSlot.behavior.setComposerScope(threadScope('thr_act_2'));
    await composerBannerSlot.findByText('AI Factory подключён к треду');
  } finally {
    composerBannerSlot.lifecycle.unmount();
  }

  // 3) WorkflowCard resets error on plan <select> change and re-syncs view from sessionStorage on threadId change
  window.sessionStorage.setItem('aif-view:thr_settings_saved', 'settings');
  const planA = snapshot().target!;
  const planB = { ...planA, id: 'other', title: 'Other Plan', path: '.ai-factory/plans/other.md' };
  const multiPlanSnap = snapshot({
    target: planA,
    candidates: [
      { path: planA.path, title: planA.title, kind: 'full' },
      { path: planB.path, title: planB.title, kind: 'full' },
    ],
  });
  multiPlanSnap.actions = workflowActions(multiPlanSnap);

  const wfSlot = renderSlot(workflowTab as any, { threadId: 'thr_nav_default', environment: { id: 'env_test' } }, {
    rpc: defaultPanelRpc({
      status: () => multiPlanSnap,
      run: () => { throw new Error('Ошибка запуска плана A'); },
    }),
  });
  try {
    fireEvent.click(await wfSlot.findByRole('button', { name: 'Выполнить план' }));
    await wfSlot.findByText('Ошибка запуска плана A');

    // Switching plan in <select> clears actionError immediately
    fireEvent.change(wfSlot.getByRole('combobox', { name: 'Выбранный план или change' }), { target: { value: planB.path } });
    await waitFor(() => assert.equal(wfSlot.queryByText('Ошибка запуска плана A'), null));

    // Rerendering WorkflowPanel for thr_settings_saved restores stored 'settings' view
    wfSlot.rerender(createElement(workflowTab.component as any, { threadId: 'thr_settings_saved', environment: { id: 'env_test' } }));
    const settingsTab = await wfSlot.findByRole('tab', { name: /Настройки/ });
    await waitFor(() => assert.equal(settingsTab.getAttribute('aria-selected'), 'true'));
  } finally {
    wfSlot.lifecycle.unmount();
    window.sessionStorage.clear();
  }

  // 4) ContextBannerAction clears error when threadId prop changes
  const bannerProps = {
    threadId: 'thr_ctx_1',
    projectId: 'proj_test',
    environment: null,
    segments: [{ key: 'aif-chat/workflow', pluginId: 'aif-chat' }],
    isExpanded: false,
    onToggle: () => {},
    toggleRef: () => {},
    collapseRef: () => {},
  };
  const ctxSlot = renderSlot({ component: contextItem.banner!.action! }, bannerProps, {
    rpc: {
      status: () => {
        const s = snapshot();
        s.actions = workflowActions(s);
        return s;
      },
      run: () => { throw new Error('boom'); },
    },
  });
  try {
    fireEvent.click(await ctxSlot.findByRole('button', { name: 'Выполнить план' }));
    await ctxSlot.findByRole('alert');
    await act(async () => {
      ctxSlot.rerender(createElement(contextItem.banner!.action!, { ...bannerProps, threadId: 'thr_ctx_2' }));
    });
    assert.equal(ctxSlot.queryByRole('alert'), null, 'ContextBannerAction must clear error alert on threadId change');
  } finally {
    ctxSlot.lifecycle.unmount();
  }
});
