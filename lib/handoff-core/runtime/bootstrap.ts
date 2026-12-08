import { registerBbRuntimeAdapter } from "../seam/runtime-bootstrap.js";
import {
  createRuntimeRegistry,
  type RuntimeRegistry,
  type RuntimeRegistryLogger,
} from "./registry.js";
import type { RuntimeUsageSink } from "./usageSink.js";

export interface BootstrapRuntimeRegistryOptions {
  logger?: RuntimeRegistryLogger;
  runtimeModules?: string[];
  /**
   * Sink that receives usage events for every LLM call that flows through the
   * registry. Host processes (api, agent) pass a DB-backed sink from
   * `@aif/data` so every run is persisted to `usage_events`. When omitted,
   * usage is silently dropped — only suitable for tests and CLI tools.
   */
  usageSink?: RuntimeUsageSink;
  modelEffortDiscoveryEnabled?: boolean;
}

/**
 * Create a RuntimeRegistry pre-loaded with the BB runtime adapter.
 */
export async function bootstrapRuntimeRegistry(
  options: BootstrapRuntimeRegistryOptions = {},
): Promise<RuntimeRegistry> {
  const registry = createRuntimeRegistry({
    builtInAdapters: [],
    logger: options.logger,
    usageSink: options.usageSink,
    modelEffortDiscoveryEnabled: options.modelEffortDiscoveryEnabled,
  });

  await registerBbRuntimeAdapter(registry, options);

  return registry;
}
