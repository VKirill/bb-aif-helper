import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { experimental_scanPublicSdkOnly } from '@get-bb/plugin-sdk/testing';

test('production code and tests use only the public SDK and declared libraries', () => {
  const result = experimental_scanPublicSdkOnly(fileURLToPath(new URL('../', import.meta.url)), {
    allow: [
      /^react(?:-dom)?(?:\/.*)?$/,
      /^yaml$/,
      /^commonmark$/,
      /^drizzle-orm(?:\/.*)?$/,
      /^better-sqlite3$/,
      /^typescript$/,
      /^jsdom$/,
      /^@testing-library\/react$/,
      /^@radix-ui\//,
      /^class-variance-authority$/,
      /^clsx$/,
      /^tailwind-merge$/,
      /^sonner$/,
      /^@\//,
      /^@aif\//,
    ],
  });
  // The scanner walks the checkout, including installed agent skills and local tooling.
  // Also exclude the unreachable upstream dynamic module loader in vendored runtime/registry.ts.
  assert.deepEqual(result.violations.filter((v) => {
    const normalizedFile = v.file.replaceAll('\\', '/');
    return !/^\.(claude|ai-factory|gitnexus)\//.test(normalizedFile)
      && !/^\.codex\/skills\//.test(normalizedFile)
      && !(normalizedFile === 'lib/handoff-core/runtime/registry.ts' && v.reason === 'dynamic-specifier' && v.specifier === 'moduleSpecifier');
  }), []);
  assert.deepEqual(result.privateDependencies, []);
});
