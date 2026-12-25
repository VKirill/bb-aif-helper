import { resetEnvCache } from "../shared/env.js";

export type HandoffEnvOverrides = Record<string, string | number | boolean | undefined>;

/**
 * Invariant environment values required for running `handoff-core` safely
 * inside BB. Callers cannot override these flags via `configureHandoffEnv`.
 */
const PINNED_ENV: Readonly<Record<string, string>> = {
  AIF_AGENT_ATTEMPT_RECOVERY_ENABLED: "true",
  AIF_AGENT_VERIFY_REMEDIATION_ENABLED: "true",
  AIF_GITHUB_ENABLED: "false",
  AIF_GITHUB_SYNC_ENABLED: "false",
  AIF_GITHUB_PUBLISH_ENABLED: "false",
  AIF_GITHUB_PROJECT_CLONE_ENABLED: "false",
  AIF_GITHUB_ISSUE_PR_ENABLED: "false",
  PARTICIPANTS_MODE_ENABLED: "false",
  AGENT_QUERY_AUDIT_ENABLED: "false",
  AIF_AGENT_ISOLATED_PROJECT_ADMISSION_ENABLED: "false",
  AIF_TASK_WORKTREES_ENABLED: "false",
  AGENT_WAKE_ENABLED: "false",
  AIF_RUNTIME_CODEX_NATIVE_SUBAGENTS_ENABLED: "false",
  AIF_RUNTIME_ANTIGRAVITY_ENABLED: "false",
  AIF_ENABLE_CODEX_LOGIN_PROXY: "false",
};

const DEFAULT_CONFIGURABLE_ENV: Readonly<Record<string, string>> = {
  POLL_INTERVAL_MS: "5000",
  AGENT_STAGE_RUN_TIMEOUT_MS: String(60 * 60 * 1000),
  AGENT_INACTIVITY_TIMEOUT_MS: String(20 * 60 * 1000),
  AGENT_COMMAND_SILENCE_TIMEOUT_MS: String(60 * 60 * 1000),
  AGENT_FIRST_ACTIVITY_TIMEOUT_MS: String(180 * 1000),
  AGENT_VERIFY_MAX_FIX_ATTEMPTS: "2",
  AGENT_AUTO_REVIEW_STRATEGY: "closure_first",
  AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED: "true",
  COORDINATOR_MAX_CONCURRENT_TASKS: "24",
  COORDINATOR_MAX_CONCURRENT_PROJECTS: "10",
  LOG_LEVEL: "debug",
};

let envOverrides: Record<string, string | undefined> = {};

/**
 * Return the isolated environment map parsed by `shared/env.ts` (`getEnv()`).
 * Avoids leaking host/BB `process.env` variables such as `PORT` or `DATABASE_URL`.
 */
export function handoffEnvSource(): Record<string, string | undefined> {
  return {
    ...DEFAULT_CONFIGURABLE_ENV,
    ...envOverrides,
    ...PINNED_ENV,
  };
}

/**
 * Apply configurable environment overrides (e.g. plugin settings or tests)
 * while keeping BB safety invariants pinned, and clear the cached `getEnv()`.
 */
export function configureHandoffEnv(overrides: HandoffEnvOverrides): void {
  const next: Record<string, string | undefined> = { ...envOverrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (key in PINNED_ENV) continue;
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = String(value);
    }
  }
  envOverrides = next;
  resetEnvCache();
}

/**
 * Clear any custom `configureHandoffEnv` overrides and drop the cached `getEnv()`.
 */
export function resetHandoffEnv(): void {
  envOverrides = {};
  resetEnvCache();
}
