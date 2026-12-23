import test from 'node:test';
import assert from 'node:assert/strict';
import { readChatChecks, attachChatChecks, resolveObservedReplyGateCheck, hasBlockingGateForTarget, scopeRowsToActiveCheckout, type HistoryRow as ThreadEventRow } from '../src/checks/check-history.ts';
import { snapshot } from './fixtures.ts';
const target = '.ai-factory/plans/demo.md';
const other = '.ai-factory/plans/other.md';
const plan = (path: string) => ({ path, kind: 'full' });
function reply(seq: number, gate = 'verify', files = [target], status = 'warn'): ThreadEventRow {
  return { seq, createdAt: 1793627900000, type: 'item/completed', data: { item: { type: 'agentMessage', text:
    '```aif-gate-result\n' + JSON.stringify({ schema_version: 1, gate, status, blocking: false, blockers: [], affected_files: files, suggested_next: null }) + '\n```' } } } as ThreadEventRow;
}
function request(seq: number, text: string): ThreadEventRow {
  return { seq, type: 'client/turn/requested', data: { input: [{ type: 'text', text }] } } as ThreadEventRow;
}

test('rules PASS with a null-command explanation is retained in check history', () => {
  const row = reply(10, 'rules', [target], 'pass');
  if (row.type === 'item/completed' && row.data.item.type === 'agentMessage') row.data.item.text = row.data.item.text.replace('"suggested_next":null', '"suggested_next":{"command":null,"reason":"No rule updates required."}');
  const checks = readChatChecks([row], [plan(target)]);
  assert.equal(checks.length, 1); assert.equal(checks[0].result.status, 'pass');
  assert.equal(checks[0].result.suggested_next?.command, null);
});
test('completed verify WARN is restored from history and survives later rules result', () => {
  const records = readChatChecks([reply(4, 'rules'), reply(2), request(1, `$aif-verify "@${target}"`)], [plan(target)]);
  const s = snapshot({ checks: ['verify', 'rules'].map(id => ({ id, label: id, state: 'notrun', detail: 'Missing', path: null, required: false })) });
  attachChatChecks(s, records);
  assert.equal(s.checks[0].chat?.result.status, 'warn');
  assert.equal(s.checks[1].chat?.result.gate, 'rules');
  assert.equal(s.checks[0].state, 'notrun'); // File evidence and action readiness remain independent.
  assert.equal(s.checks[0].chat?.freshness, 'unknown');
});
test('scope requires an exact unique plan, never current selection or path substrings', () => {
  assert.equal(readChatChecks([reply(2, 'verify', ['src/code.ts'])], [plan(target)]).length, 0);
  assert.equal(readChatChecks([request(1, `${target}.bak`), reply(2, 'verify', [])], [plan(target)]).length, 0);
  assert.equal(readChatChecks([request(1, `${target} ${other}`), reply(2, 'verify', [])], [plan(target), plan(other)]).length, 0);
  assert.equal(readChatChecks([request(1, target), reply(2, 'verify', [other])], [plan(target)]).length, 0);
  const s = snapshot({ checks: [{ id: 'verify', label: '', state: 'notrun', detail: '', path: null, required: false }] });
  attachChatChecks(s, readChatChecks([reply(2, 'verify', [other])], [plan(target), plan(other)]));
  assert.equal(s.checks[0].chat, undefined);
});
test('a launch target binds a result lacking the plan in affected files; next request clears scope', () => {
  const rows = [request(1, `$aif-verify\nКонтекст: {"target":"${target}"}`), reply(2, 'verify', ['src/file.ts']), request(3, 'another task'), reply(4, 'rules', [])];
  const records = readChatChecks(rows, [plan(target)]);
  assert.equal(records.length, 1); assert.equal(records[0].seq, 2);
});

test('an exact OpenSpec change ID scopes the matching gate without guessing from prose', () => {
  const change = 'openspec/changes/demo-change/tasks.md';
  const openSpec = { path: change, kind: 'openspec' };
  const result = reply(2, 'verify', ['src/file.ts']);
  for (const command of ['$aif-verify demo-change', '/aif-verify "demo-change"', "$aif-verify 'demo-change'"]) {
    assert.equal(readChatChecks([request(1, command), result], [openSpec])[0]?.target, change);
  }
  for (const text of ['проверь demo-change', '$aif-verify demo', '$aif-verify demo-change-extra', '$aif-verify demo-change other-change', '$aif-review demo-change']) {
    assert.deepEqual(readChatChecks([request(1, text), result], [openSpec]), []);
  }
  const rows = [request(1, '$aif-verify demo-change'), result];
  assert.deepEqual(readChatChecks(rows, [plan(change)]), []);
  assert.deepEqual(readChatChecks(rows, [openSpec, { ...openSpec, path: `other/${change}` }]), []);
});
test('latest same-gate result wins, malformed and nested tool messages are ignored', () => {
  const nested = reply(5); if (nested.type === 'item/completed') nested.data.item.parentToolCallId = 'tool';
  const invalid = reply(6, 'verify', [target], 'fail'); // invalid fail without blockers
  const s = snapshot({ checks: [{ id: 'verify', label: '', state: 'unknown', detail: '', path: null, required: false }] });
  attachChatChecks(s, readChatChecks([reply(2), reply(3, 'verify', [target], 'pass'), nested, invalid], [plan(target)]));
  assert.equal(s.checks[0].chat?.seq, 3); assert.equal(s.checks[0].chat?.result.status, 'pass');
});

test('R18-06: resolveObservedReplyGateCheck never attributes another plan/markdown file via single-candidate fallback', () => {
  const mkFail = (files: string[]) => ({
    schema_version: 1 as const,
    gate: 'verify' as const,
    status: 'fail' as const,
    blocking: true,
    blockers: [{ id: 'b1', severity: 'error' as const, summary: 'failed' }],
    affected_files: files,
    suggested_next: { command: '/aif-fix', reason: 'fix' },
  });
  for (const wrongFiles of [
    ['.ai-factory/plans/another.md'],
    ['another.md'],
    ['.ai-factory/PLAN.md'],
    ['.ai-factory/FIX_PLAN.md'],
    ['.bb/aif-helper/plans/other.md'],
    ['openspec/changes/other/tasks.md'],
  ]) {
    assert.equal(
      resolveObservedReplyGateCheck([], [plan(target)], mkFail(wrongFiles), 10, { allowSingleCandidateFallback: true }),
      null,
      `Must NOT attribute wrong plan ${wrongFiles.join(', ')} to ${target}`,
    );
    assert.equal(
      readChatChecks([request(1, target), reply(2, 'verify', wrongFiles, 'warn')], [plan(target)]).length,
      wrongFiles[0] === 'another.md' ? 1 : 0,
      `Explicit plan paths (${wrongFiles[0]}) must never inherit preceding launch scope`,
    );
  }
  const codeFallback = resolveObservedReplyGateCheck([], [plan(target)], mkFail(['server.ts']), 10, {
    allowSingleCandidateFallback: true,
  });
  assert.equal(codeFallback?.target, target);
  assert.equal(codeFallback?.seq, 10.5);
});

test('R19-05: explicit request naming another plan blocks single-candidate fallback even with code-only affected_files', () => {
  const mkFail = (files: string[]) => ({
    schema_version: 1 as const,
    gate: 'verify' as const,
    status: 'fail' as const,
    blocking: true,
    blockers: [{ id: 'b1', severity: 'error' as const, summary: 'failed' }],
    affected_files: files,
    suggested_next: { command: '/aif-fix', reason: 'fix' },
  });
  for (const prompt of [
    '/aif-verify "@.ai-factory/plans/another.md"',
    '/aif-verify another.md',
    '$aif-review other-change',
  ]) {
    assert.equal(
      resolveObservedReplyGateCheck([request(1, prompt)], [plan(target)], mkFail(['server.ts']), 10, {
        allowSingleCandidateFallback: true,
      }),
      null,
      `Request "${prompt}" must NOT attribute code-only FAIL to ${target}`,
    );
  }
  const samePlanReq = resolveObservedReplyGateCheck(
    [request(1, `/aif-verify "@${target}"`)],
    [plan(target)],
    mkFail(['server.ts']),
    10,
    { allowSingleCandidateFallback: true },
  );
  assert.equal(samePlanReq?.target, target);
  assert.equal(hasBlockingGateForTarget([{ seq: 10, at: new Date().toISOString(), target, result: mkFail(['server.ts']) }], target), true);
  assert.equal(hasBlockingGateForTarget([{ seq: 10, at: new Date().toISOString(), target: other, result: mkFail(['server.ts']) }], target), false);
});

test('R20-04: command flags (+check, +coupling) never drop own FAIL or misattribute another plan', () => {
  const mkFail = (files: string[]) => ({
    schema_version: 1 as const,
    gate: 'review' as const,
    status: 'fail' as const,
    blocking: true,
    blockers: [{ id: 'b20', severity: 'error' as const, summary: 'failed' }],
    affected_files: files,
    suggested_next: { command: '/aif-fix', reason: 'fix' },
  });
  for (const ownCmd of ['/aif-review', '/aif-review +check', '/aif-review +coupling', '/aif-review +check +coupling']) {
    const res = resolveObservedReplyGateCheck([request(1, ownCmd)], [plan(target)], mkFail(['server.ts']), 10, {
      allowSingleCandidateFallback: true,
    });
    assert.equal(res?.target, target, `Own command "${ownCmd}" must preserve FAIL for ${target}`);
  }
  for (const otherCmd of ['$aif-review other-change', '$aif-review other-change +check', '/aif-review +check other-change', '/aif-review +coupling other-change']) {
    const res = resolveObservedReplyGateCheck([request(1, otherCmd)], [plan(target)], mkFail(['server.ts']), 10, {
      allowSingleCandidateFallback: true,
    });
    assert.equal(res, null, `Foreign command "${otherCmd}" must NOT attribute FAIL to ${target}`);
  }
});

test('R20-05: scopeRowsToActiveCheckout stops pre-switch FAIL from contaminating a moved directory', () => {
  const switchRow = {
    seq: 12,
    type: 'client/turn/requested',
    data: {
      initiator: 'system',
      systemMessageKind: 'environment-directory-updated',
      systemMessageSubject: { kind: 'directory', path: '/project-moved' },
      input: [{ type: 'text', text: 'Directory updated' }],
    },
  } as unknown as ThreadEventRow;
  const rows = [request(10, `/aif-verify "@${target}"`), reply(11, 'verify', [target], 'warn'), switchRow];
  assert.equal(scopeRowsToActiveCheckout(rows, '/project-moved').length, 0);
  assert.equal(readChatChecks(rows, [plan(target)], { activeRoot: '/project-moved' }).length, 0);
  assert.equal(readChatChecks(rows, [plan(target)], { activeRoot: '/project' }).length, 1);
});

test('R21-01..R21-04: unified flag-only command scoping, post-reply request isolation, macOS /private path alias normalization, and stale pre-switch output suppression', () => {
  const mkFail = (files: string[], summary = 'failed') => ({
    schema_version: 1 as const,
    gate: 'review' as const,
    status: 'fail' as const,
    blocking: true,
    blockers: [{ id: 'b21', severity: 'error' as const, summary }],
    affected_files: files,
    suggested_next: { command: '/aif-fix', reason: 'fix' },
  });
  const mkPass = (files: string[]) => ({
    schema_version: 1 as const,
    gate: 'review' as const,
    status: 'pass' as const,
    blocking: false,
    blockers: [],
    affected_files: files,
    suggested_next: { command: '/aif-commit', reason: 'ok' },
  });
  const msg = (seq: number, gateObj: ReturnType<typeof mkFail> | ReturnType<typeof mkPass>): ThreadEventRow =>
    ({
      seq,
      createdAt: 1793627900000,
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    }) as ThreadEventRow;

  // R21-01: `/aif-review +check` without explicit plan path attributes both FAIL and superseding PASS in readChatChecks
  const fail12 = mkFail(['server.ts']);
  const pass14 = mkPass(['server.ts']);
  const parsedFail = readChatChecks([request(11, '/aif-review +check'), msg(12, fail12)], [plan(target)]);
  assert.equal(parsedFail.length, 1);
  assert.equal(parsedFail[0]?.target, target);
  assert.equal(parsedFail[0]?.result.status, 'fail');
  const parsedPass = readChatChecks(
    [request(11, '/aif-review +check'), msg(12, fail12), request(13, '/aif-review +check'), msg(14, pass14)],
    [plan(target)],
  );
  assert.equal(parsedPass.length, 2);
  assert.equal(parsedPass[1]?.result.status, 'pass');

  // R21-02: post-reply request must never re-attribute an earlier reply in either direction
  const ownFailBeforeOtherReq = resolveObservedReplyGateCheck(
    [request(11, `/aif-review "@${target}"`), msg(12, fail12), request(13, '/aif-review "@.ai-factory/plans/another.md"')],
    [plan(target)],
    fail12,
    12,
    { allowSingleCandidateFallback: true },
  );
  assert.equal(ownFailBeforeOtherReq?.target, target, 'R21-02: post-reply foreign request must not drop own FAIL');
  const foreignFailBeforeOwnReq = resolveObservedReplyGateCheck(
    [request(11, '/aif-review "@.ai-factory/plans/another.md"'), msg(12, fail12), request(13, `/aif-review "@${target}"`)],
    [plan(target)],
    fail12,
    12,
    { allowSingleCandidateFallback: true },
  );
  assert.equal(foreignFailBeforeOwnReq, null, 'R21-02: post-reply own request must not attribute foreign FAIL to demo.md');

  // R21-03: /private/tmp vs /tmp (and macOS case alias) must match in scopeRowsToActiveCheckout
  const switchTmp = {
    seq: 14,
    type: 'client/turn/requested',
    data: {
      initiator: 'system',
      systemMessageKind: 'environment-directory-updated',
      systemMessageSubject: { kind: 'directory', path: '/private/tmp/r21-repo' },
      input: [{ type: 'text', text: 'Directory updated' }],
    },
  } as unknown as ThreadEventRow;
  const aliasedRows = [switchTmp, request(15, '/aif-review +check'), msg(16, fail12)];
  assert.equal(scopeRowsToActiveCheckout(aliasedRows, '/tmp/r21-repo').length, 2);
  assert.equal(readChatChecks(aliasedRows, [plan(target)], { activeRoot: '/tmp/r21-repo' }).length, 1);

  // R21-04: stale pre-switch threads.output FAIL must not be attributed to the new directory before any turn runs there
  const switchMoved = {
    seq: 12,
    type: 'client/turn/requested',
    data: {
      initiator: 'system',
      systemMessageKind: 'environment-directory-updated',
      systemMessageSubject: { kind: 'directory', path: '/project-moved' },
      input: [{ type: 'text', text: 'Directory updated' }],
    },
  } as unknown as ThreadEventRow;
  const staleAfterSwitch = resolveObservedReplyGateCheck(
    [request(10, `/aif-review "@${target}"`), msg(11, fail12), switchMoved],
    [plan(target)],
    fail12,
    12,
    { allowSingleCandidateFallback: true, activeRoot: '/project-moved' },
  );
  assert.equal(staleAfterSwitch, null, 'R21-04: stale pre-switch FAIL must never contaminate /project-moved');
});

test('R22-02..R22-05: ambiguous multi-plan prompts, short plan filename, identical historical reply, zero ceiling, and host-aware path casing', async () => {
  const { normalizeWorkspaceDir, sameWorkspaceDir } = await import('../src/workspace/workspace-path.ts');
  const mkFail = (files: string[], summary = 'identical-fail') => ({
    schema_version: 1 as const,
    gate: 'review' as const,
    status: 'fail' as const,
    blocking: true,
    blockers: [{ id: 'b22', severity: 'error' as const, summary }],
    affected_files: files,
    suggested_next: { command: '/aif-fix', reason: 'fix' },
  });
  const mkPass = (files: string[]) => ({
    schema_version: 1 as const,
    gate: 'review' as const,
    status: 'pass' as const,
    blocking: false,
    blockers: [],
    affected_files: files,
    suggested_next: { command: '/aif-commit', reason: 'ok' },
  });
  const msg = (seq: number, gateObj: ReturnType<typeof mkFail> | ReturnType<typeof mkPass>): ThreadEventRow =>
    ({
      seq,
      createdAt: 1793627900000,
      type: 'item/completed',
      data: { item: { type: 'agentMessage', text: `\`\`\`aif-gate-result\n${JSON.stringify(gateObj)}\n\`\`\`` } },
    }) as ThreadEventRow;

  const failX = mkFail(['server.ts']);
  const passX = mkPass(['server.ts']);

  // R22-02: multi-plan command with only 1 candidate present must NOT clear FAIL #12
  const multiPlanRows = [
    request(11, `/aif-review "@${target}"`),
    msg(12, failX),
    request(13, `/aif-review "@${target}" "@.ai-factory/plans/another.md"`),
    msg(14, passX),
  ];
  const parsedMulti = readChatChecks(multiPlanRows, [plan(target)]);
  assert.equal(parsedMulti.length, 1, 'R22-02: ambiguous two-plan prompt must NOT bind PASS #14 to demo.md');
  assert.equal(parsedMulti[0]?.seq, 12);
  assert.equal(hasBlockingGateForTarget(parsedMulti, target), true);
  assert.equal(
    resolveObservedReplyGateCheck(
      [request(13, `/aif-review "@${target}" "@.ai-factory/plans/another.md"`)],
      [plan(target)],
      failX,
      13,
      { allowSingleCandidateFallback: true },
    ),
    null,
    'R22-02: resolveObservedReplyGateCheck must also reject ambiguous two-plan prompt',
  );

  // R22-02: unambiguous short filename `/aif-review demo.md` must work identically in both readChatChecks and resolveObservedReplyGateCheck
  const shortNameRows = [
    request(11, `/aif-review "@${target}"`),
    msg(12, failX),
    request(13, '/aif-review demo.md'),
    msg(14, passX),
  ];
  const parsedShort = readChatChecks(shortNameRows, [plan(target)]);
  assert.equal(parsedShort.length, 2, 'R22-02: unambiguous short filename /aif-review demo.md must bind PASS #14');
  assert.equal(hasBlockingGateForTarget(parsedShort, target), false);
  const observedShort = resolveObservedReplyGateCheck([request(13, '/aif-review demo.md')], [plan(target)], failX, 13, {
    allowSingleCandidateFallback: false,
  });
  assert.equal(observedShort?.target, target);
  // Ambiguous short name when 2 candidates share basename `demo.md` must NOT bind
  assert.deepEqual(
    readChatChecks([request(13, '/aif-review demo.md'), msg(14, passX)], [plan(target), plan('.bb/aif-helper/plans/demo.md')]),
    [],
  );

  // R22-03: identical historical FAIL #8 must NOT hijack attribution of new turn #11 after PASS #10
  const r2203OwnRows = [
    request(7, '/aif-review "@.ai-factory/plans/another.md"'),
    msg(8, failX),
    request(9, `/aif-review "@${target}"`),
    msg(10, passX),
    request(11, `/aif-review "@${target}"`),
  ];
  const r2203Own = resolveObservedReplyGateCheck(r2203OwnRows, [plan(target)], failX, 11, {
    allowSingleCandidateFallback: true,
    maxPreOutputRequestSeq: 11,
  });
  assert.equal(r2203Own?.target, target, 'R22-03: new own FAIL identical to old foreign FAIL #8 must NOT be dropped');

  const r2203ForeignRows = [
    request(7, `/aif-review "@${target}"`),
    msg(8, failX),
    request(9, `/aif-review "@${target}"`),
    msg(10, passX),
    request(11, '/aif-review "@.ai-factory/plans/another.md"'),
  ];
  const r2203Foreign = resolveObservedReplyGateCheck(r2203ForeignRows, [plan(target)], failX, 11, {
    allowSingleCandidateFallback: true,
    maxPreOutputRequestSeq: 11,
  });
  assert.equal(r2203Foreign, null, 'R22-03: new foreign FAIL identical to old own FAIL #8 must NOT poison demo.md');

  // R22-04: explicit zero `maxPreOutputRequestSeq: 0` must NOT become Infinity after env switch
  const switchMoved = {
    seq: 12,
    type: 'client/turn/requested',
    data: {
      initiator: 'system',
      systemMessageKind: 'environment-directory-updated',
      systemMessageSubject: { kind: 'directory', path: '/project-moved' },
      input: [{ type: 'text', text: 'Directory updated' }],
    },
  } as unknown as ThreadEventRow;
  const zeroCeilingAfterSwitch = resolveObservedReplyGateCheck(
    [request(10, `/aif-review "@${target}"`), msg(11, failX), switchMoved, request(13, `/aif-review "@${target}"`)],
    [plan(target)],
    failX,
    12,
    { allowSingleCandidateFallback: true, activeRoot: '/project-moved', maxPreOutputRequestSeq: 0 },
  );
  assert.equal(
    zeroCeilingAfterSwitch,
    null,
    'R22-04: post-output request #13 must NOT allow stale pre-switch FAIL to contaminate /project-moved when maxPreOutputRequestSeq === 0',
  );

  // R22-05: macOS `/Users/...` path hints work even under simulated Linux server platform, and explicit host caseInsensitive overrides
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    assert.equal(normalizeWorkspaceDir('/Users/Me/Project'), normalizeWorkspaceDir('/users/me/project'));
    assert.equal(sameWorkspaceDir('/Users/Me/Project', '/users/me/project'), true);
    assert.equal(sameWorkspaceDir('/opt/MyRepo', '/opt/myrepo', true), true);
    assert.equal(sameWorkspaceDir('/home/Me/Project', '/home/me/project', false), false);
    const switchUsers = {
      seq: 14,
      type: 'client/turn/requested',
      data: {
        initiator: 'system',
        systemMessageKind: 'environment-directory-updated',
        systemMessageSubject: { kind: 'directory', path: '/Users/Me/Project' },
        input: [{ type: 'text', text: 'Directory updated' }],
      },
    } as unknown as ThreadEventRow;
    const macRows = [switchUsers, request(15, '/aif-review +check'), msg(16, failX)];
    assert.equal(readChatChecks(macRows, [plan(target)], { activeRoot: '/users/me/project' }).length, 1);
  } finally {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
  }
});
