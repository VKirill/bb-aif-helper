import test from 'node:test';
import assert from 'node:assert/strict';
import { EVOLVE_PATCH_THRESHOLD, NEW_THREAD_INELIGIBLE_ACTIONS, canLaunchActionInNewThread, workflowActions, actionPrompt, contextSetupInDetails } from '../src/workflow/workflow.ts';
import { skills as baseSkills, snapshot } from './fixtures.ts';

test('invalid plan/config keeps the installation updater while blocking workflow and setup', () => {
  const actions = workflowActions(snapshot({ profile: 'invalid', target: null }));
  assert.deepEqual(actions.map(a => a.id), ['update-factory']); assert.equal(actions[0].available, true);
  assert.match(actionPrompt(snapshot({ profile: 'invalid' }), actions[0]), /Не запускай реализацию/);
});

test('upstream explore offers plan and direct bug fix; AIFHub does not offer fix without findings', () => {
  const base = snapshot({ target: null, candidates: [], phase: 'explore' });
  assert(workflowActions(base).some(a => a.id === 'fix-new'));
  assert(!workflowActions({ ...base, profile: 'aifhub-openspec' }).some(a => /fix/.test(a.id)));
});
test('unfinished plans always expose execution and repeatable improvement regardless of stale planning phase', () => {
  for (const profile of ['upstream', 'aifhub-classic', 'aifhub-openspec', 'aifhub-ultra'] as const) {
    for (const phase of ['unknown', 'explore', 'plan', 'improve', 'implement'] as const) {
      const s = snapshot({ profile, phase });
      const actions = workflowActions(s);
      assert.equal(actions[0].id, 'implement');
      assert.equal(actions.filter(a => a.id === 'improve').length, 1);
      assert.equal(actions.find(a => a.id === 'improve')?.available, true);
      assert.match(actionPrompt(s, actions[0]), /не подтверждает прохождение improve/);
    }
  }
});

test('uncommitted project files offer one scoped commit first even after archive or with ambiguous plans', () => {
  for (const profile of ['upstream', 'aifhub-classic', 'aifhub-openspec'] as const) {
    const s = snapshot({ profile, phase: 'done', target: null, candidates: [], worktree: { hasUncommitted: true } });
    const actions = workflowActions(s);
    assert.equal(actions[0].id, 'commit'); assert.equal(actions[0].command, '$aif-commit');
    assert.equal(actions.filter(a => a.id === 'commit').length, 1);
    assert.match(actionPrompt(s, actions[0]), /сохрани несвязанные изменения/);
    s.candidates = [{ path: 'one.md', title: 'one', kind: 'full' }, { path: 'two.md', title: 'two', kind: 'full' }];
    assert.equal(workflowActions(s)[0].id, 'commit');
    s.target = snapshot().target; s.target!.tasks[0].done = true;
    assert.equal(workflowActions(s).filter(a => a.id === 'commit').length, 1);
    assert(actionPrompt(s, workflowActions(s)[0]).includes(s.target!.path));
  }
});

test('clean or unknown worktree does not invent a commit offer; unavailable skill and invalid profile stay guarded', () => {
  for (const hasUncommitted of [false, null]) {
    assert(!workflowActions(snapshot({ target: null, candidates: [], worktree: { hasUncommitted } })).some(a => a.id === 'commit'));
  }
  const s = snapshot({ target: null, candidates: [], worktree: { hasUncommitted: true }, skills: [] });
  assert.equal(workflowActions(s).find(a => a.id === 'commit')?.available, false);
  assert(!workflowActions({ ...s, profile: 'invalid' }).some(a => a.id === 'commit'));
});

test('partial progress resumes an unknown-stage plan without declaring an active invocation', () => {
  for (const profile of ['upstream', 'aifhub-classic', 'aifhub-openspec'] as const) {
    const s = snapshot({ profile, phase: 'unknown' });
    s.target!.tasks = [{ id: '1', title: 'Done', done: true }, { id: '2', title: 'Remaining', done: false }];
    const action = workflowActions(s)[0];
    assert.equal(action.id, 'implement'); assert.equal(action.label, 'Продолжить выполнение');
    assert.equal(s.phase, 'unknown');
    assert(contextSetupInDetails(s, 'setup-context'));
    assert(!contextSetupInDetails(s, 'update-factory'));
    assert(!contextSetupInDetails(s, 'update-extensions'));
    s.phase = 'plan';
    assert.equal(workflowActions(s)[0].id, 'implement'); // planning phase must not hide the execution owner
    s.phase = 'fix';
    assert.equal(workflowActions(s)[0].id, 'verify');
  }
});

test('context setup stays prominent before execution and is tucked away during declared execution', () => {
  const s = snapshot();
  assert(!contextSetupInDetails(s, 'setup-context'));
  s.phase = 'implement'; assert(contextSetupInDetails(s, 'setup-context'));
  s.target = null; assert(!contextSetupInDetails(s, 'setup-context'));
});
test('after fix the next owner is verify, not a new implementation run', () => {
  assert.equal(workflowActions(snapshot({ phase: 'fix', profile: 'aifhub-openspec' }))[0].id, 'verify');
});
test('fix plan is executed by fix owner', () => {
  const s = snapshot(); s.target!.kind = 'fix';
  assert.match(workflowActions(s)[0].command, /^\$aif-fix /);
});
test('reported verify pass offers readiness action without asserting done success', () => {
  const s = snapshot({ profile: 'aifhub-openspec', phase: 'verify', checks: [{ id: 'verify', label: 'Verify', state: 'reported-pass', detail: 'not bound', path: 'verify.md', required: true }] });
  s.target!.tasks[0].done = true;
  const a = workflowActions(s)[0];
  assert.equal(a.id, 'done'); assert.match(a.label, /Проверить готовность/);
});
test('legacy ultra never offers ordinary done finalization or bypasses receipt owner', () => {
  const s = snapshot({ profile: 'aifhub-ultra', phase: 'verify' }); s.target!.kind = 'ultra'; s.target!.tasks[0].done = true;
  const actions = workflowActions(s);
  assert.equal(actions[0].id, 'ultra-receipt'); assert(!actions.some(a => a.id === 'done'));
});
test('non-blocking verify notes do not route AIFHub into an unnecessary fix loop', () => {
  const s = snapshot({ profile: 'aifhub-openspec', phase: 'verify', checks: [{ id: 'verify', label: 'Verify', state: 'warn', detail: 'Non-blocking limitation', path: 'verify.md', required: true }] });
  s.target!.tasks[0].done = true;
  assert.equal(workflowActions(s)[0].id, 'done');
  assert(!workflowActions(s).some(a => a.id === 'fix-findings'));
});
test('OpenSpec rules action stays bound to the selected change rather than resolver default', () => {
  const s = snapshot({ profile: 'aifhub-openspec' }); s.target!.kind = 'openspec'; s.target!.id = 'selected-change';
  assert.match(workflowActions(s).find(a => a.id === 'check-rules')!.command, /selected-change/);
});
test('unavailable skills remain disabled and unknown target is not guessed', () => {
  assert(!workflowActions(snapshot({ skills: [] }))[0].available);
  const ambiguous = workflowActions(snapshot({ target: null, candidates: [{ path: 'a', title: 'a', kind: 'full' }, { path: 'b', title: 'b', kind: 'full' }] }))
    .filter(a => a.group === 'next' || a.group === 'check');
  assert.deepEqual(ambiguous.map(a => a.id), ['plan', 'explore']);
});
test('quality and CI actions do not label configuration as a successful check', () => {
  const a = workflowActions(snapshot());
  assert.match(a.find(v => v.id === 'quality')!.command, /audit$/);
  assert.match(a.find(v => v.id === 'ci')!.command, /aif-chat ci$/);
  assert.match(a.find(v => v.id === 'ci-setup')!.command, /aif-ci$/);
});

test('supplementary checks do not become mandatory next actions or prevent the normal completion route', () => {
  for (const profile of ['upstream', 'aifhub-classic', 'aifhub-openspec'] as const) {
    const s = snapshot({ profile, phase: 'verify' });
    s.target!.tasks[0].done = true;
    s.checks = [{ id: 'verify', label: 'Verify', state: 'reported-pass', detail: '', path: 'verify.md', required: true },
      ...['rules', 'security', 'review', 'qa-plan', 'qa', 'quality', 'ci'].map(id => ({ id, label: id, state: 'notrun' as const, detail: '', path: null, required: false }))];
    const actions = workflowActions(s);
    assert.equal(actions[0].id, profile === 'upstream' ? 'verify' : 'done');
    for (const id of ['check-rules', 'check-security', 'check-review', 'qa-prepare', 'qa-run', 'quality', 'ci']) {
      assert.equal(actions.find(a => a.id === id)?.group, 'check');
    }
    s.checks[2].state = 'fail';
    assert.equal(workflowActions(s)[0].id, 'fix-findings'); // optional launch does not erase actual findings
  }
});

test('optional OpenSpec doctor is scoped, read-only and never offered for upstream or legacy ultra', () => {
  const s = snapshot({ profile: 'aifhub-openspec' }); s.target!.kind = 'openspec'; s.target!.id = 'selected-change';
  const doctor = workflowActions(s).find(a => a.id === 'check-mode')!;
  assert.equal(doctor.group, 'check'); assert.equal(doctor.command, '$aif-mode doctor --change "selected-change"');
  assert.match(doctor.reason, /Read-only/); assert(!doctor.command.includes('--fix'));
  for (const profile of ['upstream', 'aifhub-classic', 'aifhub-ultra'] as const) {
    assert(!workflowActions({ ...s, profile }).some(a => a.id === 'check-mode'));
  }
});
test('prompts bind target and scope; Codex and slash runtimes use distinct prefixes', () => {
  const s = snapshot();
  assert.match(actionPrompt(s, workflowActions(s)[0]), /expectedFingerprint/);
  assert.match(workflowActions({ ...s, runtime: 'claude' })[0].command, /^\/aif-implement/);
});
test('update and setup are available without a selected plan and with ambiguous plans', () => {
  const s = snapshot({ target: null, candidates: [] });
  for (const actions of [workflowActions(s), workflowActions({ ...s, candidates: [{ path: 'a', title: 'a', kind: 'full' }, { path: 'b', title: 'b', kind: 'full' }] })]) {
    assert(actions.find(a => a.id === 'update-factory')?.available);
    assert.equal(actions.find(a => a.id === 'setup-context')?.command, '$aif');
  }
});
test('healthy installed AIFHub chooses analyze even when a fast plan delegates upstream', () => {
  const s = snapshot({ profile: 'upstream', skills: ['aif', 'aif-analyze'], extensions: [{ name: 'aifhub-extension', recordedVersion: '1.8.1', installedVersion: '1.8.1', source: 'local', state: 'present', contributions: [] }] });
  const setup = workflowActions(s).find(a => a.id === 'setup-context')!;
  assert.equal(setup.command, '$aif-analyze'); assert(setup.available);
});
test('missing analyze is disabled rather than silently invoking a different setup owner', () => {
  const s = snapshot({ skills: ['aif'], extensions: [{ name: 'aifhub-extension', recordedVersion: '1.8.1', installedVersion: '1.8.1', source: 'local', state: 'present', contributions: [] }] });
  const a = workflowActions(s).find(a => a.id === 'setup-context')!;
  assert.equal(a.command, '$aif-analyze'); assert.equal(a.available, false);
});
test('uninitialized project offers basic flow and installation without manufacturing a runnable aif', () => {
  const s = snapshot({ configured: false, profile: 'none', skills: [], target: null, candidates: [] });
  assert(workflowActions(s).find(a => a.id === 'basic-install')?.available);
  assert(workflowActions(s).find(a => a.id === 'basic-explore')?.available);
  assert(!workflowActions(s).some(a => a.id === 'setup-context'));
});
test('update prompt separates package update from project refresh and preserves linked sources', () => {
  const s = snapshot(); const a = workflowActions(s).find(a => a.id === 'update-factory')!;
  const prompt = actionPrompt(s, a);
  assert.match(prompt, /npm install -g ai-factory@latest/);
  assert.match(prompt, /npm link/); assert.match(prompt, /не используй --force/);
  assert.match(prompt, /после обновления CLI заново выполни ai-factory update/i);
});

test('both update actions order core, project, extensions and verification and stop on a core failure', () => {
  const s = snapshot({ profile: 'invalid', extensions: [{ name: 'aifhub-extension', recordedVersion: '1.7.1', installedVersion: '1.7.1', source: 'local', state: 'present', contributions: [] }] });
  const actions = workflowActions(s);
  assert.deepEqual(actions.map(a => a.id), ['update-factory', 'update-extensions']);
  assert.equal(actions[1].command, 'ai-factory extension update');
  for (const action of actions) {
    const prompt = actionPrompt(s, action);
    const stages = ['1. AI Factory CLI.', '2. Установка проекта.', '3. Расширения после AI Factory.', '4. Проверка результата.'].map(stage => prompt.indexOf(stage));
    assert(stages.every((index, i) => index >= 0 && (!i || index > stages[i - 1])));
    assert.match(prompt, /Если обновление CLI или базовой установки не удалось\/не подтверждено, остановись/);
    assert.match(prompt, /выполни ai-factory extension update —/);
    assert.match(prompt, /ai-factory extension list/);
    assert.match(prompt, /extension.json/); assert.match(prompt, /SKILL.md/);
    assert.match(prompt, /skipped\/failed/); assert.match(prompt, /не запускай init или обновление расширений/);
  }
  assert(!workflowActions(snapshot()).some(a => a.id === 'update-extensions'));
});
test('setup action does not pass the selected plan as an aif argument', () => {
  const s = snapshot(); const a = workflowActions(s).find(a => a.id === 'setup-context')!;
  assert.equal(a.command, '$aif'); assert(!actionPrompt(s, a).includes(s.target!.path));
});

test('readiness setup actions exist without a selected plan and follow installed skills', () => {
  const actions = workflowActions(snapshot({ target: null, candidates: [] }));
  const quality = actions.find(a => a.id === 'quality-setup')!, architecture = actions.find(a => a.id === 'setup-architecture')!;
  assert.equal(quality.group, 'setup'); assert.equal(quality.available, true); assert.equal(quality.command, '$aif-quality-setup setup');
  assert.equal(architecture.available, false); assert.match(architecture.reason, /Сначала установите aif-architecture/);
  assert(actions.some(a => a.id === 'ci-setup'));
  for (const id of ['setup-roadmap', 'setup-rules', 'setup-docs', 'setup-build', 'setup-docker']) assert(!actions.some(a => a.id === id), id);
  const prompt = actionPrompt(snapshot(), { ...architecture, available: true });
  assert.match(prompt, /^\$aif-architecture/); assert.match(prompt, /Не выполняй план/);
});

test('archive-plan is offered only for finished full/ultra plans with a clean tracked tree', () => {
  const doneTasks = [{ id: '1', title: '1. Implement', done: true }];
  const doneTarget = (kind: 'fast' | 'full' | 'fix' | 'ultra') => ({
    path: '.ai-factory/plans/demo.md', title: 'Demo', id: 'demo', kind, tasks: doneTasks });
  const doneSnapshot = (patch: Record<string, unknown> = {}) => snapshot({
    phase: 'verify', checks: [], worktree: { hasUncommitted: false },
    skills: [...baseSkills, 'aif-archive'],
    target: doneTarget('full'),
    ...patch,
  });
  for (const kind of ['full', 'ultra'] as const) {
    const action = workflowActions(doneSnapshot({ target: doneTarget(kind) })).find(a => a.id === 'archive-plan');
    assert(action, `archive-plan offered for ${kind}`);
    assert.equal(action.group, 'next');
    assert.match(action.command, /aif-archive/);
    assert.match(action.command, /demo/);
    assert.equal(action.available, true);
  }
  assert(workflowActions(doneSnapshot({ worktree: { hasUncommitted: true, hasTrackedUncommitted: false } }))
    .some(a => a.id === 'archive-plan'), 'stray untracked files keep the archive offer');
  assert(!workflowActions(doneSnapshot({ worktree: { hasUncommitted: true, hasTrackedUncommitted: true } }))
    .some(a => a.id === 'archive-plan'), 'tracked changes block the archive offer');
  assert(!workflowActions(doneSnapshot({ checks: [{ id: 'verify', label: 'Verify', state: 'fail' as const,
    detail: 'broken', path: 'verify.md', required: true }] })).some(a => a.id === 'archive-plan'), 'a FAIL check blocks the archive offer');
  for (const kind of ['fast', 'fix'] as const) {
    assert(!workflowActions(doneSnapshot({ target: doneTarget(kind) })).some(a => a.id === 'archive-plan'),
      `archive-plan not offered for ${kind}`);
  }
  assert(!workflowActions(doneSnapshot({ skills: [...baseSkills] })).some(a => a.id === 'archive-plan'),
    'archive-plan needs the aif-archive skill');
});

test('roadmap-next is a deduplicated next action only without a selected plan and open milestones', () => {
  const withNext = [...baseSkills, 'aif-roadmap-next'];
  const open = { unprocessedPatches: 0, totalPatches: 0, openRoadmapMilestones: 2 };
  const none = { unprocessedPatches: 0, totalPatches: 0, openRoadmapMilestones: 0 };
  const offered = workflowActions(snapshot({ target: null, candidates: [], skills: withNext, maintenance: open }))
    .filter(a => a.id === 'roadmap-next');
  assert.equal(offered.length, 1, 'roadmap-next is deduplicated');
  assert.equal(offered[0].group, 'next');
  assert.equal(offered[0].available, true);
  const withoutMilestones = workflowActions(snapshot({ target: null, candidates: [], skills: withNext, maintenance: none }))
    .filter(a => a.id === 'roadmap-next');
  assert.equal(withoutMilestones.length, 1);
  assert.equal(withoutMilestones[0].group, 'setup');
  const withPlan = workflowActions(snapshot({ skills: withNext, maintenance: open }))
    .filter(a => a.id === 'roadmap-next');
  assert.equal(withPlan.length, 1, 'a selected plan keeps only the setup roadmap-next');
  assert.equal(withPlan[0].group, 'setup');
});

test('evolve-skills stays in setup and flags accumulated unprocessed patches', () => {
  assert.equal(EVOLVE_PATCH_THRESHOLD, 5);
  const withEvolve = [...baseSkills, 'aif-evolve'];
  const enriched = workflowActions(snapshot({ target: null, candidates: [], skills: withEvolve,
    maintenance: { unprocessedPatches: 7, totalPatches: 9, openRoadmapMilestones: 0 } }))
    .find(a => a.id === 'evolve-skills')!;
  assert.equal(enriched.group, 'setup');
  assert.equal(enriched.available, true);
  assert.match(enriched.reason, /7/);
  const boundary = workflowActions(snapshot({ target: null, candidates: [], skills: withEvolve,
    maintenance: { unprocessedPatches: EVOLVE_PATCH_THRESHOLD, totalPatches: 5, openRoadmapMilestones: 0 } }))
    .find(a => a.id === 'evolve-skills')!;
  assert.match(boundary.reason, /5/);
  const quiet = workflowActions(snapshot({ target: null, candidates: [], skills: withEvolve,
    maintenance: { unprocessedPatches: 2, totalPatches: 2, openRoadmapMilestones: 0 } }))
    .find(a => a.id === 'evolve-skills')!;
  assert.equal(quiet.group, 'setup');
  assert.equal(quiet.available, true);
  assert.equal(quiet.reason, 'Перенести накопленные уроки из патчей в правила навыков');
});

test('action prompts for archive-plan and roadmap-next name owners without leaking the selected plan', () => {
  const doneTasks = [{ id: '1', title: '1. Implement', done: true }];
  const s = snapshot({ phase: 'verify', checks: [], worktree: { hasUncommitted: false },
    skills: [...baseSkills, 'aif-archive', 'aif-roadmap-next'],
    target: { path: '.ai-factory/plans/demo.md', title: 'Demo', id: 'demo', kind: 'full', tasks: doneTasks } });
  const archive = workflowActions(s).find(a => a.id === 'archive-plan')!;
  const archivePrompt = actionPrompt(s, archive);
  assert.match(archivePrompt, /\/aif-archive/);
  assert.match(archivePrompt, /aif_chat_status/);
  assert.match(archivePrompt, /demo/);
  const setupNext = workflowActions(s).find(a => a.id === 'roadmap-next')!;
  assert.equal(setupNext.group, 'setup');
  const setupPrompt = actionPrompt(s, setupNext);
  assert(!setupPrompt.includes(s.target!.path), 'roadmap-next prompt keeps the selected plan path out');
  assert.match(setupPrompt, /не является аргументом/);
  const s2 = snapshot({ target: null, candidates: [], skills: [...baseSkills, 'aif-roadmap-next'],
    maintenance: { unprocessedPatches: 0, totalPatches: 0, openRoadmapMilestones: 2 } });
  const nextAction = workflowActions(s2).find(a => a.id === 'roadmap-next')!;
  assert.equal(nextAction.group, 'next');
  const nextPrompt = actionPrompt(s2, nextAction);
  assert.match(nextPrompt, /ROADMAP/);
  assert.match(nextPrompt, /aif_chat_status/);
  assert.match(nextPrompt, /Не подставляй текущий выбранный план/);
});

test('uncommitted files never preempt fix-verify, blocking chat FAIL findings, or unfinished plan execution', () => {
  const doneTasks = [{ id: '1', title: '1. Implement', done: true }];
  const blockingChat = {
    seq: 12,
    at: '2026-12-12T19:05:00.000Z',
    target: '.ai-factory/plans/demo.md',
    freshness: 'unknown' as const,
    result: {
      schema_version: 1 as const,
      gate: 'verify' as const,
      status: 'fail' as const,
      blocking: true,
      blockers: [{ id: 'b1', severity: 'error' as const, summary: 'failed check' }],
      affected_files: ['src/app.tsx'],
      suggested_next: { command: '/aif-fix', reason: 'fix' },
    },
  };
  const chatFailChecks = [{
    id: 'verify', label: 'Соответствие плану', state: 'notrun' as const, detail: '', path: null, required: true, chat: blockingChat,
  }];

  // 1. After fix with uncommitted edits and blocking verify FAIL, primary next action MUST be verify (`Проверить исправление`)
  const afterFix = snapshot({
    phase: 'fix',
    worktree: { hasUncommitted: true },
    checks: chatFailChecks,
    target: { path: '.ai-factory/plans/demo.md', title: 'Demo', id: 'demo', kind: 'full', tasks: doneTasks },
  });
  const afterFixNext = workflowActions(afterFix).filter(a => a.group === 'next');
  assert.equal(afterFixNext[0]?.id, 'verify');
  assert.equal(afterFixNext[0]?.label, 'Проверить исправление');
  assert(!afterFixNext.some(a => a.id === 'commit'), 'blocking FAIL must not offer commit as next action');

  // 2. Blocking chat FAIL on verify/done phase with uncommitted edits must prioritize fix-findings + verify, not commit
  for (const phase of ['verify', 'done'] as const) {
    const blocked = snapshot({
      phase,
      worktree: { hasUncommitted: true },
      checks: chatFailChecks,
      target: { path: '.ai-factory/plans/demo.md', title: 'Demo', id: 'demo', kind: 'full', tasks: doneTasks },
    });
    const next = workflowActions(blocked).filter(a => a.group === 'next');
    assert.equal(next[0]?.id, 'fix-findings');
    assert.equal(next[1]?.id, 'verify');
    assert(!next.some(a => a.id === 'commit'));
  }

  // 3. Unfinished plan with uncommitted edits keeps implement first and commit secondary
  const inProgress = snapshot({
    phase: 'implement',
    worktree: { hasUncommitted: true },
  });
  const inProgressNext = workflowActions(inProgress).filter(a => a.group === 'next');
  assert.equal(inProgressNext[0]?.id, 'implement');
  assert(inProgressNext.some(a => a.id === 'commit'));
});

test('new-thread eligibility allows available plan/project/check/maintenance actions but never basic-plan', () => {
  for (const id of ['implement', 'improve', 'verify', 'commit', 'archive-plan', 'roadmap-next', 'evolve-skills', 'scout', 'basic-explore', 'check-review', 'update-factory']) {
    assert.equal(canLaunchActionInNewThread({ id, available: true }), true, id);
  }
  assert.equal(canLaunchActionInNewThread({ id: 'implement', available: false }), false);
  assert.equal(canLaunchActionInNewThread({ id: 'basic-plan', available: true }), false);
  assert.deepEqual([...NEW_THREAD_INELIGIBLE_ACTIONS], ['basic-plan']);
});
