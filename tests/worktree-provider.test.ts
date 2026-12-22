import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import {
  BB_BUILTIN_WORKTREE_PROVIDER_ID,
  hasWorktreeProviderId,
  isManagedWorktreeEnvironment,
  isWorktreeEnvironment,
  registerWorktreeProvider,
  WORKTREE_PROVIDER_ID,
} from '../src/workspace/worktree-provider.ts';
import { hostContract } from '../src/contract.ts';

type Host = Parameters<typeof registerWorktreeProvider>[1];
const signal = new AbortController().signal;

function createContext(overrides: Record<string, unknown> = {}) {
  return {
    project: { id: 'proj_1', kind: 'standard', name: 'Demo', gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
    host: {
      id: 'host_1',
      name: 'mac-mini',
      type: 'persistent',
      status: 'connected',
      maxPermissionMode: 'full',
      machineProviderId: null,
      route: null,
      lifecycle: { phase: 'active', message: null, pendingLog: '', suspendedAt: null, teardown: null },
      createdAt: 1,
      updatedAt: 1,
      lastSeenAt: 1,
      lastRejectedProtocolVersion: null,
    },
    projectCheckout: { path: '/repo/plugins/s', ownsPath: false },
    gitRemote: null,
    inputs: { basePath: '/repo/plugins/s', name: 'plan-1', ref: 'abc' },
    environment: { id: 'env_1', name: null, projectId: 'proj_1' },
    attempt: 1,
    pathKey: 'pk_attempt_1',
    report: { step() {}, log() {} },
    signal,
    branchName: async () => 'aif/plan-1',
    setup: async () => {},
    adopt: async () => {},
    ...overrides,
  };
}

function removeContext(overrides: Record<string, unknown> = {}) {
  return {
    environment: null,
    hostId: 'host_1',
    path: null,
    pathKey: 'pk_attempt_1',
    resource: null,
    attempt: 1,
    report: { step() {}, log() {} },
    signal,
    ...overrides,
  };
}

test('the provider registers as apiVersion 2 via createFakePluginHost, forwards pathKey on create/remove, and cleans up with missing or corrupted resource', async () => {
  const calls: Array<{ method: string; input: unknown; hostId: string }> = [];
  const infos: string[] = [];
  const warns: string[] = [];
  const h = createFakePluginHost({ pluginId: 'aif-chat' });
  const log = {
    ...h.bb.log,
    info(message: string) { infos.push(message); h.bb.log.info(message); },
    warn(message: string) { warns.push(message); h.bb.log.warn(message); },
  };
  let createCalls = 0;
  const host = {
    call: async (method: string, input: unknown, options: { hostId: string }) => {
      calls.push({ method, input, hostId: options.hostId });
      if (method === 'createWorktree') {
        createCalls += 1;
        return {
          root: '/h/.bb-aif-helper/worktrees/r/plan-1',
          path: '/h/.bb-aif-helper/worktrees/r/plan-1/plugins/s',
          sha: 'a'.repeat(40),
          ...(createCalls > 1 ? { reused: true } : {}),
        };
      }
      return { removed: true };
    },
  };

  try {
    assert.equal(registerWorktreeProvider({ ...h.bb, log }, host as unknown as Host), true);
    const provider = h.harness.inspection.registrations.environmentProviders.get(WORKTREE_PROVIDER_ID);
    assert(provider, 'environment provider registered and passed validatePluginEnvironmentProviderDeclaration');
    assert.equal(provider.apiVersion, 2);
    assert.equal(provider.id, WORKTREE_PROVIDER_ID);
    assert.deepEqual(provider.requires, { projectCheckout: true, gitCheckout: false, gitRemote: false, projectless: false });
    assert.deepEqual(provider.policy, { pathKeys: 'per-attempt', retireGraceMs: 5 * 60_000 });

    const validateInputs = async (value: unknown) => {
      const result = await provider.inputs!['~standard'].validate(value);
      return !result.issues?.length;
    };
    // The folder's machine may be Windows while BB runs on Linux: its absolute paths pass, relative ones do not.
    for (const basePath of ['/repo', 'C:\\Users\\me\\repo', 'C:/Users/me/repo', 'd:\\repo', '\\\\server\\share\\repo']) {
      assert.equal(await validateInputs({ basePath, name: 'x' }), true, basePath);
    }
    for (const basePath of ['relative', 'C:repo', '\\repo', '\\\\', '']) {
      assert.equal(await validateInputs({ basePath, name: 'x' }), false, basePath);
    }
    assert.equal(await validateInputs({ basePath: '/repo', name: 'x', ref: '--output=y' }), false);
    assert.equal(await validateInputs({ basePath: '/repo', name: '.' }), false);
    assert.equal(await validateInputs({ basePath: '/repo', name: '..' }), false);

    const inputs = { basePath: '/repo/plugins/s', name: 'plan-1', ref: 'abc' };
    const made = await provider.create(createContext({ inputs, pathKey: 'pk_1' }) as never);
    assert.deepEqual(made, {
      status: 'created',
      path: '/h/.bb-aif-helper/worktrees/r/plan-1/plugins/s',
      ownsPath: true,
      resource: { basePath: '/repo/plugins/s', root: '/h/.bb-aif-helper/worktrees/r/plan-1' },
    });
    assert.deepEqual(calls[0], { method: 'createWorktree', input: { ...inputs, pathKey: 'pk_1' }, hostId: 'host_1' });

    const reused = await provider.create(createContext({ inputs, pathKey: 'pk_1', attempt: 2 }) as never);
    assert.equal(reused.status, 'created');
    assert.ok(infos.some(line => line.includes('pathKey=pk_1') && line.includes('reuse=true')), 'reuse outcome is logged');

    // Remove with valid resource + pathKey
    assert.deepEqual(
      await provider.remove(removeContext({ pathKey: 'pk_1', resource: (made as { resource: unknown }).resource }) as never),
      { status: 'removed' },
    );
    assert.deepEqual(calls[2], {
      method: 'removeWorktree',
      input: { basePath: '/repo/plugins/s', root: '/h/.bb-aif-helper/worktrees/r/plan-1', pathKey: 'pk_1' },
      hostId: 'host_1',
    });

    // Remove when resource is null (create interrupted before returning resource): still passes pathKey
    assert.deepEqual(
      await provider.remove(removeContext({ pathKey: 'pk_null_res', resource: null }) as never),
      { status: 'removed' },
    );
    assert.deepEqual(calls[3], {
      method: 'removeWorktree',
      input: { pathKey: 'pk_null_res' },
      hostId: 'host_1',
    });

    // Remove when resource is corrupted: warns and still falls back to pathKey
    assert.deepEqual(
      await provider.remove(removeContext({ pathKey: 'pk_bad_res', resource: { basePath: 123 } }) as never),
      { status: 'removed' },
    );
    assert.deepEqual(calls[4], {
      method: 'removeWorktree',
      input: { pathKey: 'pk_bad_res' },
      hostId: 'host_1',
    });
    assert.ok(warns.some(line => line.includes('pathKey=pk_bad_res') && line.includes('invalid-resource')));
    assert.equal(calls.length, 5);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('create and remove failures log bb.log.warn with pathKey and hostId without swallowing errors', async () => {
  const warns: string[] = [];
  const h = createFakePluginHost({ pluginId: 'aif-chat' });
  const log = {
    ...h.bb.log,
    warn(message: string) { warns.push(message); h.bb.log.warn(message); },
  };
  const host = {
    call: async (method: string) => {
      throw new Error(method === 'createWorktree' ? '/x не в git-репозитории' : 'Не удалось удалить: EACCES');
    },
  } as unknown as Host;

  try {
    assert.equal(registerWorktreeProvider({ ...h.bb, log }, host), true);
    const provider = h.harness.inspection.registrations.environmentProviders.get(WORKTREE_PROVIDER_ID)!;

    const failedCreate = await provider.create(
      createContext({ inputs: { basePath: '/x', name: 'p' }, pathKey: 'pk_fail_create' }) as never,
    );
    assert.deepEqual(failedCreate, { status: 'failed', message: '/x не в git-репозитории' });
    assert.ok(
      warns.some(line => line.includes('worktree create failed') && line.includes('pathKey=pk_fail_create') && line.includes('hostId=host_1') && line.includes('/x не в git-репозитории')),
    );

    const failedRemove = await provider.remove(
      removeContext({ pathKey: 'pk_fail_remove', resource: null }) as never,
    );
    assert.deepEqual(failedRemove, { status: 'failed', message: 'Не удалось удалить: EACCES' });
    assert.ok(
      warns.some(line => line.includes('worktree remove failed') && line.includes('pathKey=pk_fail_remove') && line.includes('hostId=host_1') && line.includes('EACCES')),
    );

    assert.equal(registerWorktreeProvider({ log }, host), false);
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('provider.remove cleans up legacy pre-0.51 { basePath, root } worktree when BB passes pathKey and fails when ownership cannot be confirmed', async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createWorktree, removeWorktree, WORKTREE_READY, worktreesRoot } = await import('../src/workspace/worktree.ts');

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const sandbox = realpathSync(mkdtempSync(path.join(tmpdir(), 'aif-wtp-legacy-')));
  process.env.HOME = process.env.USERPROFILE = path.join(sandbox, 'home');
  const h = createFakePluginHost({ pluginId: 'aif-chat' });

  try {
    const repo = path.join(sandbox, 'repo');
    const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { encoding: 'utf8' }).trim();
    mkdirSync(path.join(repo, 'sec'), { recursive: true });
    writeFileSync(path.join(repo, 'sec', 'file.txt'), 'v1\n');
    sh(repo, 'init', '-q'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'init');
    const basePath = path.join(repo, 'sec');

    const host = {
      call: async (method: string, input: unknown) => {
        if (method === 'createWorktree') return createWorktree(input as Parameters<typeof createWorktree>[0]);
        return removeWorktree(input as Parameters<typeof removeWorktree>[0]);
      },
    } as unknown as Host;
    assert.equal(registerWorktreeProvider(h.bb, host), true);
    const provider = h.harness.inspection.registrations.environmentProviders.get(WORKTREE_PROVIDER_ID)!;

    // Simulate a legacy pre-0.51 worktree: created without pathKey, and without WORKTREE_READY / WORKTREE_OWNER markers
    const legacy = await createWorktree({ basePath, name: 'legacy-provider-wt' });
    const legacyReady = sh(legacy.root, 'rev-parse', '--path-format=absolute', '--git-path', WORKTREE_READY);
    unlinkSync(legacyReady);

    const removed = await provider.remove(
      removeContext({
        pathKey: 'bb-051-legacy-remove-pk',
        resource: { basePath, root: legacy.root },
      }) as never,
    );
    assert.deepEqual(removed, { status: 'removed' });
    assert.equal(existsSync(legacy.root), false);
    assert.equal(sh(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);

    // An unowned folder inside worktreesRoot cannot be confirmed and must fail instead of returning { status: 'removed' }
    const unconfirmedRoot = path.join(worktreesRoot(), 'fake-repo-12345678', 'unconfirmed-wt');
    mkdirSync(unconfirmedRoot, { recursive: true });
    writeFileSync(path.join(unconfirmedRoot, 'keep.txt'), 'precious\n');
    const failed = await provider.remove(
      removeContext({
        pathKey: 'bb-051-unconfirmed-pk',
        resource: { basePath, root: unconfirmedRoot },
      }) as never,
    );
    assert.equal(failed.status, 'failed');
    assert.equal(existsSync(path.join(unconfirmedRoot, 'keep.txt')), true);
  } finally {
    await h.harness.lifecycle.dispose();
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('provider.remove returns failed when hostId is null and pathKey is present without resource, and falls back to pathKey on empty root', async () => {
  const calls: Array<{ method: string; input: unknown; hostId: string }> = [];
  const warns: string[] = [];
  const h = createFakePluginHost({ pluginId: 'aif-chat' });
  const log = {
    ...h.bb.log,
    warn(message: string) { warns.push(message); h.bb.log.warn(message); },
  };
  const host = {
    call: async (method: string, input: unknown, options: { hostId: string }) => {
      calls.push({ method, input, hostId: options.hostId });
      return { removed: true };
    },
  } as unknown as Host;

  try {
    assert.equal(registerWorktreeProvider({ ...h.bb, log }, host), true);
    const provider = h.harness.inspection.registrations.environmentProviders.get(WORKTREE_PROVIDER_ID)!;

    // hostId: null with pathKey and missing resource cannot verify removal -> must return failed for retry
    const unverified = await provider.remove(
      removeContext({ hostId: null, pathKey: 'pk_missing_host', resource: null }) as never,
    );
    assert.deepEqual(unverified, { status: 'failed', message: 'The worktree machine is unknown' });
    assert.ok(warns.some(line => line.includes('pathKey=pk_missing_host') && line.includes('cleanup=failed')));
    assert.equal(calls.length, 0);

    // hostId: null without resource AND without pathKey still returns removed
    const skipped = await provider.remove(
      removeContext({ hostId: null, pathKey: null, resource: null }) as never,
    );
    assert.deepEqual(skipped, { status: 'removed' });

    // Empty root in resource is rejected by resourceSchema and falls back cleanly to pathKey
    const emptyRoot = await provider.remove(
      removeContext({ hostId: 'host_1', pathKey: 'pk_empty_root', resource: { basePath: '/repo', root: '' } }) as never,
    );
    assert.deepEqual(emptyRoot, { status: 'removed' });
    assert.deepEqual(calls, [{ method: 'removeWorktree', input: { pathKey: 'pk_empty_root' }, hostId: 'host_1' }]);
    assert.ok(warns.some(line => line.includes('pathKey=pk_empty_root') && line.includes('invalid-resource')));

    // Whitespace-only root (or basePath) would be rejected by the host contract after trim(): send only the pathKey
    const blankRoot = await provider.remove(
      removeContext({ hostId: 'host_1', pathKey: 'pk_blank_root', resource: { basePath: '/repo', root: '   ' } }) as never,
    );
    assert.deepEqual(blankRoot, { status: 'removed' });
    const blankBase = await provider.remove(
      removeContext({ hostId: 'host_1', pathKey: 'pk_blank_base', resource: { basePath: ' \t ', root: '/r/wt' } }) as never,
    );
    assert.deepEqual(blankBase, { status: 'removed' });
    assert.deepEqual(calls.slice(1), [
      { method: 'removeWorktree', input: { pathKey: 'pk_blank_root' }, hostId: 'host_1' },
      { method: 'removeWorktree', input: { pathKey: 'pk_blank_base' }, hostId: 'host_1' },
    ]);
    for (const call of calls) assert.equal(hostContract.removeWorktree.input.safeParse(call.input).success, true);
    assert.ok(warns.some(line => line.includes('pathKey=pk_blank_root') && line.includes('invalid-resource')));

    // Padded paths are sent trimmed, so the host receives exactly what its contract accepts
    const padded = await provider.remove(
      removeContext({ hostId: 'host_1', pathKey: ' pk_padded ', resource: { basePath: ' /repo ', root: ' /r/wt ' } }) as never,
    );
    assert.deepEqual(padded, { status: 'removed' });
    assert.deepEqual(calls.at(-1), {
      method: 'removeWorktree', input: { basePath: '/repo', root: '/r/wt', pathKey: 'pk_padded' }, hostId: 'host_1',
    });
    calls.length = 1;

    // Whitespace-only pathKey must fail instead of falling back to legacy resource removal
    const blankKey = await provider.remove(
      removeContext({ hostId: 'host_1', pathKey: '   ', resource: { basePath: '/repo', root: '/r/wt' } }) as never,
    );
    assert.equal(blankKey.status, 'failed');
    assert.equal(calls.length, 1);
    assert.ok(warns.some(line => line.includes('reason=empty-pathKey')));
  } finally {
    await h.harness.lifecycle.dispose();
  }
});

test('hasWorktreeProviderId, isWorktreeEnvironment, and isManagedWorktreeEnvironment return false for null, undefined, and empty descriptors', () => {
  for (const descriptor of [null, undefined, {}]) {
    assert.equal(hasWorktreeProviderId(descriptor), false);
    assert.equal(isWorktreeEnvironment(descriptor), false);
    assert.equal(isManagedWorktreeEnvironment(descriptor), false);
  }
});

test('non-worktree checkouts return false for isWorktreeEnvironment and isManagedWorktreeEnvironment', () => {
  const cases = [
    { isWorktree: false, managed: false, environmentProviderId: 'project-checkout' },
    { isWorktree: false, managed: true, environmentProviderId: null },
    { environmentIsWorktree: false, managed: true, providerId: 'project-checkout' },
  ];
  for (const descriptor of cases) {
    assert.equal(hasWorktreeProviderId(descriptor), false);
    assert.equal(isWorktreeEnvironment(descriptor), false);
    assert.equal(isManagedWorktreeEnvironment(descriptor), false);
  }
});

test('unmanaged user worktrees are classified as worktrees but not managed by BB', () => {
  const cases = [
    { isWorktree: true, managed: false, environmentProviderId: null },
    { isWorktree: true, managed: false, environmentProviderId: 'project-checkout' },
    { environmentIsWorktree: true, managed: false, providerId: 'project-checkout' },
    { environmentIsWorktree: true, managed: false, providerId: null },
  ];
  for (const descriptor of cases) {
    assert.equal(isWorktreeEnvironment(descriptor), true);
    assert.equal(hasWorktreeProviderId(descriptor), false);
    assert.equal(isManagedWorktreeEnvironment(descriptor), false);
  }
});

test('managed BB worktrees without a worktree provider ID are classified as managed worktrees', () => {
  const cases = [
    { isWorktree: true, managed: true, environmentProviderId: null },
    { environmentIsWorktree: true, managed: true },
  ];
  for (const descriptor of cases) {
    assert.equal(hasWorktreeProviderId(descriptor), false);
    assert.equal(isWorktreeEnvironment(descriptor), true);
    assert.equal(isManagedWorktreeEnvironment(descriptor), true);
  }
});

test('provider-owned worktrees (git-worktree and aif-chat-worktree) always classify as managed worktrees', () => {
  assert.equal(BB_BUILTIN_WORKTREE_PROVIDER_ID, 'git-worktree');
  assert.equal(WORKTREE_PROVIDER_ID, 'aif-chat-worktree');

  const cases = [
    { environmentProviderId: BB_BUILTIN_WORKTREE_PROVIDER_ID },
    { providerId: BB_BUILTIN_WORKTREE_PROVIDER_ID },
    { environmentProviderId: WORKTREE_PROVIDER_ID },
    { providerId: WORKTREE_PROVIDER_ID },
    { environmentProviderId: BB_BUILTIN_WORKTREE_PROVIDER_ID, managed: false, isWorktree: false },
    { providerId: BB_BUILTIN_WORKTREE_PROVIDER_ID, managed: false, isWorktree: false },
    { environmentProviderId: WORKTREE_PROVIDER_ID, managed: false, isWorktree: false },
    { providerId: WORKTREE_PROVIDER_ID, managed: false, isWorktree: false },
    { environmentProviderId: null, providerId: WORKTREE_PROVIDER_ID, managed: false, environmentIsWorktree: false },
  ];
  for (const descriptor of cases) {
    assert.equal(hasWorktreeProviderId(descriptor), true);
    assert.equal(isWorktreeEnvironment(descriptor), true);
    assert.equal(isManagedWorktreeEnvironment(descriptor), true);
  }
});

test('fail-closed unknown ownership treats worktrees with null or undefined managed flag as managed', () => {
  const cases = [
    { isWorktree: true },
    { isWorktree: true, managed: undefined },
    { isWorktree: true, managed: null },
    { environmentIsWorktree: true, managed: undefined },
    { environmentIsWorktree: true, managed: null },
  ];
  for (const descriptor of cases) {
    assert.equal(hasWorktreeProviderId(descriptor), false);
    assert.equal(isWorktreeEnvironment(descriptor), true);
    assert.equal(isManagedWorktreeEnvironment(descriptor), true);
  }
});
