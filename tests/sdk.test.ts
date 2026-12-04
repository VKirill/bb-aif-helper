import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { experimental_scanPublicSdkOnly } from '@get-bb/plugin-sdk/testing';

test('production code and tests use only the public SDK and declared libraries', () => {
  const result = experimental_scanPublicSdkOnly(fileURLToPath(new URL('../', import.meta.url)), {
    allow: [/^react(?:-dom)?(?:\/.*)?$/, /^yaml$/, /^commonmark$/, /^jsdom$/, /^@testing-library\/react$/, /^@radix-ui\//, /^class-variance-authority$/, /^clsx$/, /^tailwind-merge$/, /^sonner$/, /^@\//],
  });
  // The scanner walks the checkout, including installed agent skills and local tooling.
  assert.deepEqual(result.violations.filter((v) =>
    !/^\.(claude|ai-factory|gitnexus)\//.test(v.file) && !/^\.codex[\\/]skills[\\/]/.test(v.file)), []);
  assert.deepEqual(result.privateDependencies, []);
});
