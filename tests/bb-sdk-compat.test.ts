import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRegisterThreadRowMetadata,
  extractEnvironmentStatusMeta,
  hasThreadRowMetadataRuntime,
  isReactComponentLike,
  resolveWideBlockComponent,
  selectSidebarThreadIds,
} from '../lib/bb-sdk-compat.ts';

test('isReactComponentLike recognizes functions and React exotic wrappers only', () => {
  const fnComponent = () => null;
  function namedComponent() {
    return null;
  }
  const forwardRefLike = { $$typeof: Symbol.for('react.forward_ref') };
  const memoLike = { $$typeof: Symbol.for('react.memo') };

  assert.equal(isReactComponentLike(fnComponent), true);
  assert.equal(isReactComponentLike(namedComponent), true);
  assert.equal(isReactComponentLike(forwardRefLike), true);
  assert.equal(isReactComponentLike(memoLike), true);

  assert.equal(isReactComponentLike({}), false);
  assert.equal(isReactComponentLike({ render: () => null }), false);
  assert.equal(isReactComponentLike(null), false);
  assert.equal(isReactComponentLike(undefined), false);
  assert.equal(isReactComponentLike('WideBlock'), false);
  assert.equal(isReactComponentLike(42), false);
});

test('resolveWideBlockComponent returns experimental_WideBlock on BB 0.52 and null on BB 0.51 fallback', () => {
  const MockWideBlock = () => null;
  const exoticWideBlock = { $$typeof: Symbol.for('react.forward_ref') };

  assert.equal(
    resolveWideBlockComponent({ experimental_WideBlock: MockWideBlock }),
    MockWideBlock,
  );
  assert.equal(
    resolveWideBlockComponent({ experimental_WideBlock: exoticWideBlock }),
    exoticWideBlock as unknown,
  );

  // BB 0.51 omits experimental_WideBlock or exposes non-component values
  assert.equal(resolveWideBlockComponent({}), null);
  assert.equal(resolveWideBlockComponent({ experimental_WideBlock: undefined }), null);
  assert.equal(resolveWideBlockComponent({ experimental_WideBlock: null }), null);
  assert.equal(resolveWideBlockComponent({ experimental_WideBlock: {} }), null);
  assert.equal(resolveWideBlockComponent({ experimental_WideBlock: 'not-a-component' }), null);
});

test('extractEnvironmentStatusMeta reads trimmed workspaceTag and unavailableLabel and falls back to nulls', () => {
  assert.deepEqual(
    extractEnvironmentStatusMeta({
      id: 'env_1',
      workspaceTag: 'repo/feature-x',
      unavailableLabel: 'Paused',
    }),
    {
      workspaceTag: 'repo/feature-x',
      unavailableLabel: 'Paused',
    },
  );

  assert.deepEqual(
    extractEnvironmentStatusMeta({
      workspaceTag: '  machine:repo/main  ',
      unavailableLabel: '  Offline  ',
    }),
    {
      workspaceTag: 'machine:repo/main',
      unavailableLabel: 'Offline',
    },
  );

  assert.deepEqual(
    extractEnvironmentStatusMeta({
      workspaceTag: '   ',
      unavailableLabel: '\t\n',
    }),
    {
      workspaceTag: null,
      unavailableLabel: null,
    },
  );

  assert.deepEqual(
    extractEnvironmentStatusMeta({
      workspaceTag: 123,
      unavailableLabel: false,
    }),
    {
      workspaceTag: null,
      unavailableLabel: null,
    },
  );

  // BB 0.51 environment shape omits both fields
  assert.deepEqual(
    extractEnvironmentStatusMeta({ id: 'env_legacy', status: 'ready' }),
    {
      workspaceTag: null,
      unavailableLabel: null,
    },
  );

  assert.deepEqual(extractEnvironmentStatusMeta(null), {
    workspaceTag: null,
    unavailableLabel: null,
  });
  assert.deepEqual(extractEnvironmentStatusMeta(undefined), {
    workspaceTag: null,
    unavailableLabel: null,
  });
});

test('canRegisterThreadRowMetadata detects slots, app builder, and BB 0.51 missing/invalid values', () => {
  assert.equal(
    canRegisterThreadRowMetadata({ experimental_threadRowMetadata: () => {} }),
    true,
  );
  assert.equal(
    canRegisterThreadRowMetadata({ slots: { experimental_threadRowMetadata: () => {} } }),
    true,
  );

  // BB 0.51 missing or non-function
  assert.equal(canRegisterThreadRowMetadata({}), false);
  assert.equal(canRegisterThreadRowMetadata({ slots: {} }), false);
  assert.equal(canRegisterThreadRowMetadata({ experimental_threadRowMetadata: 'not-a-fn' }), false);
  assert.equal(canRegisterThreadRowMetadata({ slots: { experimental_threadRowMetadata: 123 } }), false);
  assert.equal(canRegisterThreadRowMetadata({ slots: null }), false);
  assert.equal(canRegisterThreadRowMetadata(null), false);
  assert.equal(canRegisterThreadRowMetadata(undefined), false);
});

test('hasThreadRowMetadataRuntime verifies experimental_useRpcQuery on SDK namespace', () => {
  assert.equal(hasThreadRowMetadataRuntime({ experimental_useRpcQuery: () => null }), true);
  assert.equal(hasThreadRowMetadataRuntime({}), false);
  assert.equal(hasThreadRowMetadataRuntime({ experimental_useRpcQuery: 'not-a-fn' }), false);
  assert.equal(hasThreadRowMetadataRuntime(), true);
});

test('selectSidebarThreadIds preserves top sidebar threads before sorting cache key when >limit', () => {
  const threads = [
    { id: 'z_visible_top_1' },
    { id: 'y_visible_top_2' },
    { id: 'z_visible_top_1' },
    { id: '' },
    { id: null },
    ...Array.from({ length: 205 }, (_, i) => ({ id: `a_older_${String(i).padStart(3, '0')}` })),
  ];
  const ids = selectSidebarThreadIds(threads, 200);
  assert.equal(ids.length, 200);
  // Top visible threads ('z_visible_top_1', 'y_visible_top_2') must be retained, not truncated by alphabetical sort
  assert.equal(ids.includes('z_visible_top_1'), true);
  assert.equal(ids.includes('y_visible_top_2'), true);
  // Offscreen tail items beyond 200 (indices 198..204 -> a_older_198..a_older_204) must be excluded
  assert.equal(ids.includes('a_older_197'), true);
  assert.equal(ids.includes('a_older_198'), false);
  assert.equal(ids.includes('a_older_204'), false);
  // Output itself is sorted for a deterministic RPC cache key
  assert.deepEqual(ids, [...ids].sort());
});
