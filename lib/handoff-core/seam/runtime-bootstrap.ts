import type { BootstrapRuntimeRegistryOptions } from "../runtime/bootstrap.js";
import type { RuntimeRegistry } from "../runtime/registry.js";
import {
  createBbRuntimeAdapter,
  type BbRuntimeAdapterDeps,
} from "./bb-runtime-adapter.js";
import { writeHandoffLog } from "./log-sink.js";

const LOG_PREFIX = "[handoff:runtime]";

export const DEFAULT_BB_RUNTIME_IDS = [
  "bb-runtime",
  "claude",
  "claude-code",
  "codex",
  "pi",
  "antigravity-pool",
  "opencode",
  "openrouter",
] as const;

export interface RegisterBbRuntimeAdapterOptions extends BootstrapRuntimeRegistryOptions {
  deps?: BbRuntimeAdapterDeps | null;
  runtimeIds?: readonly string[];
}

let boundDeps: BbRuntimeAdapterDeps | null = null;

/**
 * Bind the BB SDK / SQLite / selection dependencies used by `BbRuntimeAdapter`
 * whenever `subagentQuery.ts` bootstraps its `RuntimeRegistry`.
 */
export function setBbRuntimeAdapterDeps(deps: BbRuntimeAdapterDeps | null): void {
  boundDeps = deps;
}

export function getBbRuntimeAdapterDeps(): BbRuntimeAdapterDeps | null {
  return boundDeps;
}

/**
 * Register `BbRuntimeAdapter` into a `RuntimeRegistry` for `bb-runtime` and all
 * supported provider/runtime IDs (including dynamic `acp-*` providers when discoverable).
 */
export async function registerBbRuntimeAdapter(
  registry: RuntimeRegistry,
  options: RegisterBbRuntimeAdapterOptions = {},
): Promise<void> {
  const resolveDeps = (): BbRuntimeAdapterDeps | null =>
    options.deps !== undefined ? options.deps : boundDeps;
  const activeDeps = resolveDeps();

  const runtimeIds = new Set<string>(DEFAULT_BB_RUNTIME_IDS);
  if (options.runtimeIds) {
    for (const id of options.runtimeIds) {
      const normalized = id.trim().toLowerCase();
      if (normalized) runtimeIds.add(normalized);
    }
  }

  if (activeDeps) {
    try {
      const providers = await activeDeps.sdk.providers.list();
      for (const provider of providers) {
        const normalized = provider.id.trim().toLowerCase();
        if (normalized) runtimeIds.add(normalized);
      }
    } catch (err) {
      writeHandoffLog("debug", LOG_PREFIX, "Could not enumerate dynamic BB providers during bootstrap", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const runtimeId of runtimeIds) {
    const providerId = runtimeId === "bb-runtime" ? "bb" : runtimeId;
    const adapter = createBbRuntimeAdapter(resolveDeps, {
      runtimeId,
      providerId,
    });
    registry.registerRuntime(adapter, { source: "builtin", replace: true });
  }

  if (options.runtimeModules?.length) {
    for (const moduleSpecifier of options.runtimeModules) {
      await registry.registerRuntimeModule(moduleSpecifier);
    }
  }

  writeHandoffLog("info", LOG_PREFIX, "Registered BbRuntimeAdapter in RuntimeRegistry", {
    runtimeCount: runtimeIds.size,
    bound: Boolean(activeDeps),
  });
}
