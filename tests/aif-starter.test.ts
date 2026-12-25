import test from 'node:test';
import assert from 'node:assert/strict';
import grillingText from '../lib/grilling-text.json' with { type: 'json' };
import {
  AIF_STARTER_FIRST_TURN_SCOPE,
  AIF_STARTER_MODES,
  AIF_STARTER_RESEARCH_DELEGATION,
  DEFAULT_AIF_STARTER_STATE,
  aifStarterCommandPrefix,
  aifStarterInstructions,
  aifStarterPill,
  isAifModePillId,
  isAifStarterPillId,
  parseAifStarterPillId,
  shouldShowManualAifStarter,
} from '../src/workflow/aif-starter.ts';

test('aifStarterCommandPrefix maps codex providers to dollar and all other or unspecified providers to slash', () => {
  assert.deepEqual(AIF_STARTER_MODES, ['chat', 'explore', 'plan']);
  assert.deepEqual(DEFAULT_AIF_STARTER_STATE, { mode: 'chat', grilling: false });
  assert.equal(aifStarterCommandPrefix('codex'), 'dollar');
  assert.equal(aifStarterCommandPrefix('codex-app'), 'dollar');
  assert.equal(aifStarterCommandPrefix('claude-code'), 'slash');
  assert.equal(aifStarterCommandPrefix('acp-antigravity'), 'slash');
  assert.equal(aifStarterCommandPrefix('antigravity-pool'), 'slash');
  assert.equal(aifStarterCommandPrefix(null), 'slash');
  assert.equal(aifStarterCommandPrefix(undefined), 'slash');
  assert.equal(aifStarterCommandPrefix(''), 'slash');
});

test('aifStarterPill encodes chat/explore/plan + grilling + provider prefix accurately', () => {
  assert.equal(aifStarterPill({ mode: 'chat', grilling: false }, 'claude-code'), null);
  assert.equal(aifStarterPill({ mode: 'chat', grilling: true }, 'codex'), null);

  assert.deepEqual(aifStarterPill({ mode: 'explore', grilling: false }, 'claude-code'), {
    provider: 'aif-mode',
    id: 'start/explore:slash',
    label: 'Explore',
  });
  assert.deepEqual(aifStarterPill({ mode: 'explore', grilling: false }, 'codex'), {
    provider: 'aif-mode',
    id: 'start/explore:dollar',
    label: 'Explore',
  });
  assert.deepEqual(aifStarterPill({ mode: 'explore', grilling: true }, undefined), {
    provider: 'aif-mode',
    id: 'start/explore+grilling:slash',
    label: 'Explore · Прожарка',
  });
  assert.deepEqual(aifStarterPill({ mode: 'explore', grilling: true }, 'codex-app'), {
    provider: 'aif-mode',
    id: 'start/explore+grilling:dollar',
    label: 'Explore · Прожарка',
  });
  assert.deepEqual(aifStarterPill({ mode: 'plan', grilling: false }, 'claude-code'), {
    provider: 'aif-mode',
    id: 'start/plan:slash',
    label: 'План',
  });
  assert.deepEqual(aifStarterPill({ mode: 'plan', grilling: true }, 'codex'), {
    provider: 'aif-mode',
    id: 'start/plan:dollar',
    label: 'План',
  });
});

test('parseAifStarterPillId, isAifStarterPillId, and isAifModePillId enforce strict allowlist', () => {
  assert.deepEqual(parseAifStarterPillId('start/explore:slash'), {
    mode: 'explore',
    grilling: false,
    prefix: 'slash',
  });
  assert.deepEqual(parseAifStarterPillId('start/explore:dollar'), {
    mode: 'explore',
    grilling: false,
    prefix: 'dollar',
  });
  assert.deepEqual(parseAifStarterPillId('start/explore+grilling:slash'), {
    mode: 'explore',
    grilling: true,
    prefix: 'slash',
  });
  assert.deepEqual(parseAifStarterPillId('start/explore+grilling:dollar'), {
    mode: 'explore',
    grilling: true,
    prefix: 'dollar',
  });
  assert.deepEqual(parseAifStarterPillId('start/plan:slash'), {
    mode: 'plan',
    grilling: false,
    prefix: 'slash',
  });
  assert.deepEqual(parseAifStarterPillId('start/plan:dollar'), {
    mode: 'plan',
    grilling: false,
    prefix: 'dollar',
  });

  for (const invalid of [
    undefined,
    '',
    'aif-mode',
    'start/chat:slash',
    'start/plan+grilling:slash',
    'start/explore:other',
    'start/invalid',
    '__proto__',
    'constructor',
    'toString',
  ]) {
    assert.equal(parseAifStarterPillId(invalid), null, `must reject ${String(invalid)}`);
    assert.equal(isAifStarterPillId(invalid), false, `isAifStarterPillId must reject ${String(invalid)}`);
  }

  assert.equal(isAifModePillId('aif-mode'), true);
  assert.equal(isAifModePillId('start/explore:slash'), true);
  assert.equal(isAifModePillId('start/explore+grilling:dollar'), true);
  assert.equal(isAifModePillId('start/plan:slash'), true);
  assert.equal(isAifModePillId('start/invalid'), false);
  assert.equal(isAifModePillId('__proto__'), false);
  assert.equal(isAifModePillId(undefined), false);
});

test('shouldShowManualAifStarter requires new-thread scope, active manual AIF mode, no Handoff draft, and configured !== false', () => {
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'new-thread', aifOn: true, handoffOn: false, configured: true }),
    true,
  );
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'new-thread', aifOn: true, handoffOn: false, configured: null }),
    true,
  );
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'thread', aifOn: true, handoffOn: false, configured: true }),
    false,
  );
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'new-thread', aifOn: false, handoffOn: false, configured: true }),
    false,
  );
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'new-thread', aifOn: true, handoffOn: true, configured: true }),
    false,
  );
  assert.equal(
    shouldShowManualAifStarter({ scopeKind: 'new-thread', aifOn: true, handoffOn: false, configured: false }),
    false,
  );
});

test('aifStarterInstructions builds Explore, Explore + Grilling, and Plan instructions with research delegation and without hardcoded models or --parallel', () => {
  const exploreSlash = aifStarterInstructions({ mode: 'explore', grilling: false, prefix: 'slash' }, grillingText);
  assert.match(exploreSlash, /\/aif-explore\b/);
  assert.doesNotMatch(exploreSlash, /--grilling/);
  assert.ok(exploreSlash.includes(AIF_STARTER_RESEARCH_DELEGATION));
  assert.match(exploreSlash, /\.ai-factory\/skill-context\/global-skill-context\.md/);
  assert.match(exploreSlash, /\.claude\/skills\/aif-explore\/SKILL\.md/);
  assert.ok(!exploreSlash.includes('Дополнение aif-ext-grilling'));

  const exploreGrillDollar = aifStarterInstructions(
    { mode: 'explore', grilling: true, prefix: 'dollar' },
    grillingText,
  );
  assert.match(exploreGrillDollar, /\$aif-explore --grilling\b/);
  assert.ok(exploreGrillDollar.includes(AIF_STARTER_RESEARCH_DELEGATION));
  assert.ok(exploreGrillDollar.includes(grillingText.trim()));

  const planSlash = aifStarterInstructions({ mode: 'plan', grilling: false, prefix: 'slash' });
  assert.match(planSlash, /\/aif-plan\b/);
  assert.doesNotMatch(planSlash, /--parallel/);
  assert.ok(planSlash.includes(AIF_STARTER_RESEARCH_DELEGATION));
  assert.match(planSlash, /\.claude\/skills\/aif-plan\/SKILL\.md/);

  const planDollar = aifStarterInstructions({ mode: 'plan', grilling: false, prefix: 'dollar' });
  assert.match(planDollar, /\$aif-plan\b/);
  assert.doesNotMatch(planDollar, /--parallel/);

  for (const text of [exploreSlash, exploreGrillDollar, planSlash, planDollar]) {
    assert.ok(text.includes(AIF_STARTER_FIRST_TURN_SCOPE), 'first-turn-only scope header must be present');
    assert.doesNotMatch(text, /\b(claude-opus|claude-sonnet|gpt-4|gpt-5|gpt-6|gemini-\d)\b/i);
  }
});
