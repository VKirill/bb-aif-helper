import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { registerWorktreeProvider, WORKTREE_PROVIDER_ID } from '../worktree-provider.ts';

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

    // The folder's machine may be Windows while BB runs on Linux: its absolute paths pass, relative ones do not.
    for (const basePath of ['/repo', 'C:\\Users\\me\\repo', 'C:/Users/me/repo', 'd:\\repo', '\\\\server\\share\\repo']) {
      assert.equal((provider.inputs as { safeParse(v: unknown): { success: boolean } }).safeParse({ basePath, name: 'x' }).success, true, basePath);
    }
    for (const basePath of ['relative', 'C:repo', '\\repo', '\\\\', '']) {
      assert.equal((provider.inputs as { safeParse(v: unknown): { success: boolean } }).safeParse({ basePath, name: 'x' }).success, false, basePath);
    }
    assert.equal((provider.inputs as { safeParse(v: unknown): { success: boolean } }).safeParse({ basePath: '/repo', name: 'x', ref: '--output=y' }).success, false);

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
