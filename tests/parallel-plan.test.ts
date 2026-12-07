import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanTasksWithDetails, groupPlanTasks } from '../parallel-plan.ts';

test('deploy task classification uses word boundaries and does not misclassify Release notes or Pushdown', () => {
  const plan = [
    '# Plan',
    '## Tasks',
    '- [ ] Task 1: Release notes page and changelog UI. Files: `docs/notes.md`. Depends on none.',
    '- [ ] Task 2: Pushdown automaton parser. Files: `src/parser.ts`. Depends on none.',
    '- [ ] Task 3: Deploy service to production. Files: `deploy.yml`. Depends on 1, 2.',
    '- [ ] Task 4: Выкатка релиза. Files: `scripts/ship.sh`. Depends on 3.',
  ].join('\n');
  const tasks = parsePlanTasksWithDetails(plan);
  assert.deepEqual(tasks.map(t => ({ id: t.id, kind: t.kind })), [
    { id: 1, kind: 'code' },
    { id: 2, kind: 'code' },
    { id: 3, kind: 'deploy' },
    { id: 4, kind: 'deploy' },
  ]);
  const grouped = groupPlanTasks(tasks, 4);
  assert.ok(!('error' in grouped));
  assert.deepEqual(grouped.groups[0], [1, 2]);
  assert.deepEqual(grouped.coordinatorOnly, [3, 4]);
});
