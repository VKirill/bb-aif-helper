import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompactCompletedPreview,
  buildHandoffTimelineRows,
  buildReviewGatePills,
  formatElapsedDuration,
  parseFindingPresentation,
  resolveWorkerModelDisplay,
} from '../lib/handoff-timeline.ts';
import { handoffRunViewSchema, type HandoffRunView, type HandoffWorkerChip } from '../src/model.ts';

function chip(patch: Partial<HandoffWorkerChip> = {}): HandoffWorkerChip {
  return {
    attemptId: 'att_1',
    stage: 'implementer',
    role: 'coder',
    threadId: 'thr_1',
    state: 'completed',
    modelLabel: 'antigravity-pool · gemini-4-neon',
    providerId: 'antigravity-pool',
    modelId: 'gemini-4-neon',
    taskLabel: null,
    round: 1,
    reason: null,
    ...patch,
  };
}

function makeRun(patch: Partial<HandoffRunView> = {}): HandoffRunView {
  return handoffRunViewSchema.parse({
    id: 'task_1',
    threadId: 'thr_run',
    projectId: 'proj_1',
    environmentId: 'env_1',
    hostId: 'host_1',
    status: 'implementing',
    revision: 2,
    stopping: false,
    autoMode: true,
    isFix: false,
    plannerMode: 'full',
    planPath: '.ai-factory/plans/feature.md',
    branchName: 'feat/demo',
    baseBranch: 'main',
    reworkRequested: false,
    runPlanImprove: true,
    runPostVerify: true,
    skipReview: false,
    exploreEnabled: true,
    checklistProgress: { completed: 14, total: 16 },
    reviewIterationCount: 1,
    maxReviewIterations: 2,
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

test('resolveWorkerModelDisplay returns native providerIcon and clean model name without reasoning levels', () => {
  const a = resolveWorkerModelDisplay({
    providerId: 'antigravity-pool',
    modelId: 'gemini-4-neon?reasoning=high',
    modelLabel: 'antigravity-pool · gemini-4-neon?reasoning=high',
  });
  assert.ok(a);
  assert.equal(a.providerId, 'antigravity-pool');
  assert.equal(a.modelLabel, 'Gemini 4 Neon');
  assert.equal(a.modelLabel.includes('high'), false);

  const b = resolveWorkerModelDisplay({
    modelLabel: 'gpt-5.4 (xhigh)',
  });
  assert.ok(b);
  assert.equal(b.providerId, 'codex');
  assert.equal(b.modelLabel, 'GPT-5.4');

  const c = resolveWorkerModelDisplay({
    modelLabel: 'claude-opus-5-5 · high',
  });
  assert.ok(c);
  assert.equal(c.providerId, 'claude-code');
  assert.equal(c.modelLabel, 'Claude Opus 5.5');
});

test('formatElapsedDuration formats seconds, minutes+seconds, and hours+minutes', () => {
  assert.equal(formatElapsedDuration(10_000, 52_000), '42с');
  assert.equal(formatElapsedDuration(0, 1000), null);
  assert.equal(formatElapsedDuration(100_000, 100_000 + (16 * 60 + 21) * 1000), '16м 21с');
  assert.equal(formatElapsedDuration(100_000, 100_000 + (65 * 60 + 3) * 1000), '1ч 05м');
});

test('parseFindingPresentation extracts title, body, and right-aligned file chip', () => {
  const fromExplicit = parseFindingPresentation(
    'Задача 16 не завершена. Домен .ru делегирован, но на RU edge нет TLS-сертификата.',
    'docs/deployment.md',
  );
  assert.equal(fromExplicit.title, 'Задача 16 не завершена');
  assert.equal(fromExplicit.fileChip, 'docs/deployment.md');
  assert.match(fromExplicit.body ?? '', /TLS-сертификата/);

  const fromInlinePath = parseFindingPresentation(
    '**Нет ограничения частоты запросов на /api/leads**\nПубличная форма в api/leads/route.ts принимает POST без rate-limit.',
  );
  assert.equal(fromInlinePath.title, 'Нет ограничения частоты запросов на /api/leads');
  assert.equal(fromInlinePath.fileChip, 'api/leads/route.ts');
  assert.match(fromInlinePath.body ?? '', /rate-limit/);
});

test('buildHandoffTimelineRows combines planner+checker, groups completed coders, shows parallel active and upcoming stages', () => {
  const run = makeRun({
    completedSources: [
      chip({ attemptId: 'g1', stage: 'grilling', role: 'exploreModel', providerId: 'claude-code', modelId: 'claude-opus-5-5' }),
      chip({ attemptId: 'p1', stage: 'planner', role: 'planner', providerId: 'claude-code', modelId: 'claude-opus-5-5' }),
      chip({ attemptId: 'pc1', stage: 'plan-checker', role: 'planner', providerId: 'claude-code', modelId: 'claude-opus-5-5' }),
      chip({ attemptId: 'c1', stage: 'coder-worker', taskLabel: '1' }),
      chip({ attemptId: 'c2', stage: 'coder-worker', taskLabel: '2' }),
      chip({ attemptId: 'c3', stage: 'coder-worker', taskLabel: '3' }),
    ],
    activeWorkers: [
      chip({ attemptId: 'c14', stage: 'coder-worker', state: 'sent', taskLabel: '14' }),
      chip({ attemptId: 'c15', stage: 'coder-worker', state: 'sent', taskLabel: '15', providerId: 'codex', modelId: 'gpt-5.4' }),
    ],
  });

  const preview = buildCompactCompletedPreview(run.completedSources);
  assert.equal(preview, 'Исследование → План → Кодер #1–3');

  const rows = buildHandoffTimelineRows(run);
  assert.equal(rows[0]?.kind, 'stage');
  assert.equal(rows[0]?.title, 'Исследование');
  assert.equal(rows[1]?.kind, 'stage');
  assert.equal(rows[1]?.title, 'Планировщик + проверка плана');
  assert.equal(rows[2]?.kind, 'coder-group');
  if (rows[2]?.kind === 'coder-group') {
    assert.equal(rows[2].title, 'Кодер · задачи #1–3');
    assert.equal(rows[2].branches.length, 3);
  }
  assert.equal(rows[3]?.kind, 'active-group');
  if (rows[3]?.kind === 'active-group') {
    assert.equal(rows[3].title, 'Кодер · #14 и #15');
    assert.match(rows[3].subtitle, /параллельно \(2 потока\)/);
  }
  assert.equal(rows[4]?.kind, 'upcoming');
  if (rows[4]?.kind === 'upcoming') {
    assert.equal(rows[4].title, 'Верификация → Ревью → Безопасность');
  }
});

test('buildReviewGatePills produces verify, review, and security pills with thread links', () => {
  const run = makeRun({
    status: 'review',
    completedSources: [
      chip({ attemptId: 'v1', stage: 'verifier', threadId: 'thr_v1', state: 'completed' }),
      chip({ attemptId: 'r1', stage: 'reviewer', threadId: 'thr_r1', state: 'completed' }),
      chip({ attemptId: 's1', stage: 'security-sidecar', threadId: 'thr_s1', state: 'completed' }),
    ],
    manualReview: {
      required: true,
      handoffReason: 'max_iterations',
      iteration: 2,
      maxIterations: 2,
      blockingFindings: [
        { id: 'R-1', source: 'code_review', text: 'Missing rate limit in api/leads/route.ts' },
        { id: 'R-2', source: 'code_review', text: 'Duplicate db pool in services/ingest.service.ts' },
      ],
    },
  });

  const pills = buildReviewGatePills(run);
  assert.equal(pills.length, 3);
  assert.deepEqual(pills[0], { id: 'verify', label: 'Верификация · PASS', tone: 'pass', threadId: 'thr_v1' });
  assert.deepEqual(pills[1], { id: 'review', label: 'Ревью кода · 2 замечания', tone: 'warn', threadId: 'thr_r1' });
  assert.deepEqual(pills[2], { id: 'security', label: 'Безопасность · PASS', tone: 'pass', threadId: 'thr_s1' });
});
