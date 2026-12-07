import test from 'node:test';
import assert from 'node:assert/strict';
import { handoffRecoveryGuidance } from '../lib/handoff-recovery.ts';

test('Verify/Review findings mentioning model, branch, provider, or 429 keep Task rework instead of infrastructure hijack', () => {
  const verifyReason = 'Verify несоответствия по Task 3: модель ответа возвращает 429 при переключении ветки провайдера. Укажите Task N.';
  const guidance = handoffRecoveryGuidance(verifyReason, 'verify', '3', { isRecovery: false });
  assert.ok(guidance.options.some(o => o.id === 'fix-task'), 'must offer Task rework option');
  assert.ok(!guidance.options.some(o => o.id === 'retry-after-quota' || o.id === 'fix-git-agent' || o.id === 'fixed-model'));
});

test('destructive revert/stash recovery options are explicitly marked destructive while commit stays non-destructive', () => {
  const g = handoffRecoveryGuidance('Перед группой нужно разобрать изменения: src/app.ts', 'implementing', '1', { isRecovery: true });
  const revert = g.options.find(o => o.id === 'revert-dirty');
  const stash = g.options.find(o => o.id === 'stash-dirty');
  const commit = g.options.find(o => o.id === 'commit-dirty');
  assert.equal(revert?.destructive, true);
  assert.equal(stash?.destructive, true);
  assert.equal(commit?.destructive, undefined);
});
