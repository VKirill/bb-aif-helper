import type { ExperimentalHostCallOptions, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { RuntimeExecutionError } from "../runtime/errors.js";
import { BranchIsolationError } from "../shared/gitIsolation.js";
import { logger } from "../shared/logger.js";
import { hostForPath } from "./bindings.js";
import type {
  DirtyFileEntry,
  HwaHostContract,
  HwaMethodName,
  HwaResult,
} from "./host-contract.js";

const log = logger("host-client");

export type HandoffHostClient = Pick<ExperimentalHostClient<HwaHostContract>, "call">;

export interface CallHostOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BranchIsolationMetadata {
  dirtyFiles: DirtyFileEntry[];
  actualBranch: string | null;
}

export type BranchIsolationErrorWithMetadata = BranchIsolationError & BranchIsolationMetadata;

type HwaInput<M extends HwaMethodName> = z.input<HwaHostContract[M]["input"]>;
type HwaEnvelope<M extends HwaMethodName> = z.output<HwaHostContract[M]["output"]>;
export type HwaUnwrappedValue<M extends HwaMethodName> =
  Extract<HwaEnvelope<M>, { ok: true }>["value"];

const HWA_POLICY: Record<HwaMethodName, { timeoutMs: number; retryable: boolean }> = {
  hwaIsGitRepo: { timeoutMs: 30_000, retryable: true },
  hwaGetCurrentBranch: { timeoutMs: 30_000, retryable: true },
  hwaGetHeadCommitSha: { timeoutMs: 30_000, retryable: true },
  hwaCountCommitsBetween: { timeoutMs: 30_000, retryable: true },
  hwaBranchExists: { timeoutMs: 30_000, retryable: true },
  hwaWorkingTreeClean: { timeoutMs: 60_000, retryable: true },
  hwaDescribeDirtyWorkingTree: { timeoutMs: 60_000, retryable: true },
  hwaProjectUsesSharedBranchIsolation: { timeoutMs: 30_000, retryable: true },
  hwaProjectSupportsTaskWorktrees: { timeoutMs: 30_000, retryable: true },
  hwaAssertWorkingTreeClean: { timeoutMs: 60_000, retryable: true },
  hwaAssertCurrentBranch: { timeoutMs: 30_000, retryable: true },
  hwaValidateBranchName: { timeoutMs: 30_000, retryable: true },
  hwaEnsureFeatureBranch: { timeoutMs: 180_000, retryable: false },
  hwaRestorePersistedBranch: { timeoutMs: 120_000, retryable: false },
  hwaEnsureTaskWorktree: { timeoutMs: 180_000, retryable: false },
  hwaBuildTaskWorktreePath: { timeoutMs: 30_000, retryable: true },
  hwaGetProjectConfig: { timeoutMs: 30_000, retryable: true },
  hwaGetCanonicalPlanPath: { timeoutMs: 30_000, retryable: true },
  hwaSyncPlanText: { timeoutMs: 30_000, retryable: true },
  hwaFileExists: { timeoutMs: 30_000, retryable: true },
  hwaReadTextFile: { timeoutMs: 30_000, retryable: true },
  hwaGitStatus: { timeoutMs: 60_000, retryable: true },
  hwaGitChangedFiles: { timeoutMs: 60_000, retryable: true },
  hwaVerifyCommitPushed: { timeoutMs: 60_000, retryable: true },
};

const branchIsolationMetadata = new WeakMap<BranchIsolationError, BranchIsolationMetadata>();

let activeClient: HandoffHostClient | null = null;

/**
 * Bind the BB host RPC client used by `callHost` and all server-side host proxies.
 */
export function setHandoffHostClient(client: HandoffHostClient | null): void {
  activeClient = client;
}

/**
 * Extract structured `dirtyFiles` and `actualBranch` metadata attached to a
 * `BranchIsolationError` reconstructed from a host RPC envelope.
 */
export function getBranchIsolationMetadata(err: unknown): BranchIsolationMetadata | null {
  if (!(err instanceof BranchIsolationError)) return null;
  const stored = branchIsolationMetadata.get(err);
  if (stored) return stored;
  const rec = err as Partial<BranchIsolationMetadata>;
  if (Array.isArray(rec.dirtyFiles) || rec.actualBranch !== undefined) {
    return {
      dirtyFiles: Array.isArray(rec.dirtyFiles) ? rec.dirtyFiles : [],
      actualBranch: rec.actualBranch ?? null,
    };
  }
  return null;
}

function unwrapEnvelope<M extends HwaMethodName>(result: HwaResult<HwaUnwrappedValue<M>>): HwaUnwrappedValue<M> {
  if (result.ok) {
    return result.value;
  }

  const { error } = result;
  if (error.type === "branch_isolation") {
    const branchErr = new BranchIsolationError(
      error.kind,
      error.message,
      error.projectRoot,
      error.branchName,
    ) as BranchIsolationErrorWithMetadata;
    const meta: BranchIsolationMetadata = {
      dirtyFiles: error.dirtyFiles,
      actualBranch: error.actualBranch,
    };
    branchErr.dirtyFiles = meta.dirtyFiles;
    branchErr.actualBranch = meta.actualBranch;
    branchIsolationMetadata.set(branchErr, meta);
    throw branchErr;
  }

  const hostErr = new Error(error.message);
  hostErr.name = error.name || "Error";
  throw hostErr;
}

/**
 * Invoke a `hwa*` method on the BB host bound to `pathForRouting`.
 * Retries read/check methods once on transport failures and maps transport
 * errors to `RuntimeExecutionError(..., "transport")`.
 */
export async function callHost<M extends HwaMethodName>(
  method: M,
  pathForRouting: string,
  input: HwaInput<M>,
  options?: CallHostOptions,
): Promise<HwaUnwrappedValue<M>> {
  if (!activeClient) {
    throw new RuntimeExecutionError(
      `Handoff host client is not bound for ${method}`,
      undefined,
      "transport",
    );
  }

  const binding = hostForPath(pathForRouting);
  if (!binding) {
    throw new RuntimeExecutionError(
      `No host binding found for path: ${pathForRouting}`,
      undefined,
      "transport",
    );
  }

  const policy = HWA_POLICY[method];
  const timeoutMs = options?.timeoutMs ?? policy.timeoutMs;
  const callOptions: ExperimentalHostCallOptions = {
    hostId: binding.hostId,
    timeoutMs,
    ...(options?.signal ? { signal: options.signal } : {}),
  };

  const startedAt = Date.now();
  let retried = false;

  const invokeOnce = async (): Promise<HwaResult<HwaUnwrappedValue<M>>> => {
    const raw = await activeClient!.call(method, input, callOptions);
    return raw as unknown as HwaResult<HwaUnwrappedValue<M>>;
  };

  let envelope: HwaResult<HwaUnwrappedValue<M>>;
  try {
    try {
      envelope = await invokeOnce();
    } catch (firstErr) {
      if (!policy.retryable || options?.signal?.aborted) {
        throw firstErr;
      }
      retried = true;
      envelope = await invokeOnce();
    }
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    log.debug(
      { method, hostId: binding.hostId, elapsedMs, retried, transportError: true },
      "host rpc failed",
    );
    const reason = err instanceof Error ? err.message : String(err);
    throw new RuntimeExecutionError(
      `Host RPC ${method} failed on host ${binding.hostId}: ${reason}`,
      err,
      "transport",
    );
  }

  const elapsedMs = Date.now() - startedAt;
  log.debug({ method, hostId: binding.hostId, elapsedMs, retried }, "host rpc");

  return unwrapEnvelope<M>(envelope);
}
