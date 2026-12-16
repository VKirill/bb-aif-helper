import { z } from 'zod';
import type { PluginEnvironmentProviderDeclaration } from '@get-bb/plugin-sdk';

/** Environment provider for parallel /aif-implement workers; BB provider ids are global. */
export const WORKTREE_PROVIDER_ID = 'aif-chat-worktree';
/** Built-in BB 0.51 git worktree environment provider id. */
export const BB_BUILTIN_WORKTREE_PROVIDER_ID = 'git-worktree';
export const WORKTREE_PROVIDER_IDS: ReadonlySet<string> = new Set([
  BB_BUILTIN_WORKTREE_PROVIDER_ID,
  WORKTREE_PROVIDER_ID,
]);

export type WorktreeEnvironmentDescriptor = {
  environmentProviderId?: string | null;
  providerId?: string | null;
  isWorktree?: boolean | null;
  environmentIsWorktree?: boolean | null;
  managed?: boolean | null;
  workspaceProvisionType?: string | null;
};

/**
 * Returns true when an environment or thread descriptor uses a known BB worktree provider ID
 * (`git-worktree` or `aif-chat-worktree`).
 */
export function hasWorktreeProviderId(env: WorktreeEnvironmentDescriptor | null | undefined): boolean {
  if (!env) return false;
  const providerId = env.environmentProviderId ?? env.providerId ?? null;
  return typeof providerId === 'string' && WORKTREE_PROVIDER_IDS.has(providerId);
}

/**
 * Classifies an environment or thread descriptor as an isolated git worktree using BB 0.51
 * provider identity (`git-worktree`, `aif-chat-worktree`) and explicit worktree flags,
 * without relying on the deprecated `workspaceProvisionType` field.
 */
export function isWorktreeEnvironment(env: WorktreeEnvironmentDescriptor | null | undefined): boolean {
  if (!env) return false;
  if (env.isWorktree === true || env.environmentIsWorktree === true) return true;
  if (env.workspaceProvisionType === 'managed-worktree') return true;
  return hasWorktreeProviderId(env);
}

/**
 * Distinguishes BB-managed worktree environments from unmanaged user worktrees (fail-closed).
 *
 * BB retires managed worktree environments 5 minutes after their last thread is archived,
 * whereas an unmanaged user worktree (`managed: false` with a non-worktree provider, such as
 * an environment switched via `update_environment_directory` into `.worktrees/...`) is NOT
 * owned or removed by BB on thread archival.
 */
export function isManagedWorktreeEnvironment(env: WorktreeEnvironmentDescriptor | null | undefined): boolean {
  if (!env) return false;
  if (hasWorktreeProviderId(env)) return true;
  if (env.workspaceProvisionType === 'managed-worktree') return true;
  if (!isWorktreeEnvironment(env)) return false;
  return env.managed !== false;
}

/**
 * `basePath` is the coordinator's folder: a project root, a section with its own repository, or a subfolder of a
 * larger repository. `name` is `<plan>-<taskId>`, `ref` the commit the copy starts from (default HEAD); `seed` adds the coordinator's uncommitted work on top.
 */
export const worktreeInputs = z.object({
  // Absolute on the folder's machine, which may be Windows while BB runs elsewhere: `/x`, `C:\x`, `C:/x`, `\\server\share`.
  // The machine checks the path again with its own rules before calling git.
  basePath: z.string().max(4096).regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\])/, 'An absolute path is required'),
  name: z.string().regex(/^(?!\.\.?$)[A-Za-z0-9._-]{1,120}$/),
  ref: z.string().max(200).regex(/^[^-]/, 'A ref may not start with "-"').optional(),
  // Copy the coordinator's uncommitted work into the copy as well (parallel workers): no checkpoint commit needed.
  seed: z.boolean().optional(),
}).strict();
// Same trimmed limits as `hostContract.removeWorktree.input`: a whitespace-only path must fail here, so a valid
// `pathKey` still reaches the host on its own instead of the whole request failing at the RPC boundary.
const resourceSchema = z.object({
  basePath: z.string().trim().min(1).max(4096),
  root: z.string().trim().min(1).max(4096),
});

type Log = { info(message: string): void; warn(message: string): void };
type WorktreeProviderDefinition = PluginEnvironmentProviderDeclaration<{ projectCheckout: true }, typeof worktreeInputs>;
type EnvironmentsApi = {
  register(declaration: WorktreeProviderDefinition): void;
};
type HostCall = {
  call(
    method: 'createWorktree',
    input: z.infer<typeof worktreeInputs> & { pathKey?: string },
    options: { hostId: string; signal?: AbortSignal },
  ): Promise<{ root: string; path: string; sha: string; reused?: boolean }>;
  call(
    method: 'removeWorktree',
    input: { basePath?: string; root?: string; pathKey?: string },
    options: { hostId: string; signal?: AbortSignal },
  ): Promise<{ removed: true }>;
};
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)).slice(0, 500);

/**
 * BB owns the environment row and retires it five minutes after its last thread is archived; this plugin only makes
 * and removes the git copy on the folder's machine. Returns false on a BB without environment providers.
 */
export function registerWorktreeProvider(
  bb: { log: Log; experimental_environments?: EnvironmentsApi },
  host: HostCall,
): boolean {
  const environments = bb.experimental_environments;
  if (typeof environments?.register !== 'function') {
    bb.log.info('aif-chat: this BB has no environment providers; parallel workers use the one-worker flow');
    return false;
  }
  const definition: WorktreeProviderDefinition = {
    apiVersion: 2,
    id: WORKTREE_PROVIDER_ID,
    displayName: 'AI Factory worktree',
    description: 'A git copy of this folder for one parallel /aif-implement worker. The folder may be a section inside a larger repository.',
    icon: 'FolderGit',
    // Offered only where the project's folder is; the folder itself need not be the repository root.
    requires: { projectCheckout: true },
    inputs: worktreeInputs,
    policy: { pathKeys: 'per-attempt', retireGraceMs: 5 * 60_000 },
    async create(context) {
      const { name } = context.inputs;
      const hostId = context.host.id;
      const pathKey = context.pathKey;
      try {
        context.report.step('Creating the worktree');
        const made = await host.call(
          'createWorktree',
          { ...context.inputs, pathKey },
          { hostId, signal: context.signal },
        );
        const reuse = Boolean(made.reused);
        bb.log.info(
          `aif-chat: worktree ready name=${name} pathKey=${pathKey} hostId=${hostId} reuse=${reuse} sha=${made.sha.slice(0, 12)} path=${made.path}`,
        );
        return {
          status: 'created',
          path: made.path,
          ownsPath: true,
          resource: { basePath: context.inputs.basePath, root: made.root },
        };
      } catch (cause) {
        if (context.signal.aborted) {
          bb.log.warn(
            `aif-chat: worktree create aborted name=${name} pathKey=${pathKey} hostId=${hostId} reuse=false reason=${message(cause)}`,
          );
          throw cause;
        }
        bb.log.warn(
          `aif-chat: worktree create failed name=${name} pathKey=${pathKey} hostId=${hostId} reuse=false reason=${message(cause)}`,
        );
        return { status: 'failed', message: message(cause) };
      }
    },
    async remove(context) {
      const resource = resourceSchema.safeParse(context.resource);
      const rawPathKey = context.pathKey;
      if (typeof rawPathKey === 'string' && (!rawPathKey.trim() || rawPathKey.trim().length > 500)) {
        bb.log.warn(
          `aif-chat: worktree remove failed pathKey=empty hostId=${context.hostId ?? 'null'} cleanup=failed reason=empty-pathKey`,
        );
        return { status: 'failed', message: 'Недопустимый pathKey копии' };
      }
      const pathKey = typeof rawPathKey === 'string' ? rawPathKey.trim() : undefined;
      const hostId = context.hostId;
      const rootLabel = resource.success ? resource.data.root : (context.path ?? 'none');
      if (!resource.success && context.resource !== null && context.resource !== undefined) {
        bb.log.warn(
          `aif-chat: worktree remove corrupted resource pathKey=${pathKey ?? 'none'} hostId=${hostId ?? 'null'} cleanup=fallback-to-pathKey reason=invalid-resource`,
        );
      }
      if (!resource.success && !pathKey) {
        bb.log.info(
          `aif-chat: worktree remove skipped pathKey=none hostId=${hostId ?? 'null'} cleanup=skipped reason=missing-resource-and-pathKey`,
        );
        return { status: 'removed' };
      }
      if (hostId === null) {
        bb.log.warn(
          `aif-chat: worktree remove failed pathKey=${pathKey ?? 'none'} hostId=null root=${rootLabel} cleanup=failed reason=missing-hostId`,
        );
        return { status: 'failed', message: 'The worktree machine is unknown' };
      }
      const cleanupMode = resource.success ? 'by-resource' : 'by-path-key';
      try {
        await host.call(
          'removeWorktree',
          {
            ...(resource.success ? resource.data : {}),
            ...(pathKey ? { pathKey } : {}),
          },
          { hostId, signal: context.signal },
        );
        bb.log.info(
          `aif-chat: worktree removed pathKey=${pathKey ?? 'none'} hostId=${hostId} root=${rootLabel} cleanup=${cleanupMode}`,
        );
        return { status: 'removed' };
      } catch (cause) {
        if (context.signal.aborted) {
          bb.log.warn(
            `aif-chat: worktree remove aborted pathKey=${pathKey ?? 'none'} hostId=${hostId} root=${rootLabel} cleanup=aborted reason=${message(cause)}`,
          );
          throw cause;
        }
        bb.log.warn(
          `aif-chat: worktree remove failed pathKey=${pathKey ?? 'none'} hostId=${hostId} root=${rootLabel} cleanup=failed reason=${message(cause)}`,
        );
        return { status: 'failed', message: message(cause) };
      }
    },
  };
  try {
    environments.register(definition);
  } catch (cause) {
    bb.log.warn(`aif-chat: environment provider ${WORKTREE_PROVIDER_ID} did not register: ${message(cause)}`);
    return false;
  }
  return true;
}
