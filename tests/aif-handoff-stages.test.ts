import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  claimCoordinatorTaskIfEligible,
  createProject,
  createTask,
  createTaskComment,
  findTaskById,
  handoffTaskExecution,
  listTaskComments,
  setTaskFields,
  updateTaskStatus,
  withTaskAttempt,
} from "../lib/handoff-core/data/index.ts";
import { COORDINATOR_ID, pollAndProcess } from "../lib/handoff-core/agent/coordinator.ts";
import { setActiveStageAbortController } from "../lib/handoff-core/agent/stageAbort.ts";
import { startHeartbeat } from "../lib/handoff-core/agent/subagentQuery.ts";
import { RuntimeExecutionError } from "../lib/handoff-core/runtime/index.ts";
import { ensureAutoQueueTaskCommit } from "../lib/handoff-core/agent/autoQueueCommit.ts";
import { computePermittedActionsForTask } from "../src/handoff/handoff-server-bridge.ts";
import { handleAutoReviewGate } from "../lib/handoff-core/agent/autoReviewHandler.ts";
import {
  computePendingPlanLayers,
  computePlanLayers,
  formatLayerSummary,
} from "../lib/handoff-core/agent/planLayers.ts";
import {
  convertBulletsToCheckboxes,
  countConvertibleBullets,
  hasChecklistItems,
  isPlanAlreadyChecklist,
  normalizeMarkdownFence,
  runPlanChecker,
} from "../lib/handoff-core/agent/subagents/planChecker.ts";
import { runImplementer } from "../lib/handoff-core/agent/subagents/implementer.ts";
import { runVerifier } from "../lib/handoff-core/agent/subagents/verifier.ts";
import { runReviewer } from "../lib/handoff-core/agent/subagents/reviewer.ts";
import {
  createAutoReviewFindingId,
  parseStructuredReviewComments,
} from "../lib/handoff-core/agent/reviewContract.ts";
import { isBranchIsolationError } from "../lib/handoff-core/agent/gitBranch.ts";
import {
  classifyStageError,
  StageManualBlockError,
} from "../lib/handoff-core/agent/stageErrorHandler.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import type { BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import type { ThreadEventRow } from "../lib/handoff-core/seam/call-journal.ts";
import {
  configureHandoffEnv,
  handoffEnvSource,
  resetHandoffEnv,
} from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setHandoffRuntimeSettingsResolver } from "../lib/handoff-core/seam/settings-overlay.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

type ProviderInfo = Awaited<ReturnType<PluginBbSdk["providers"]["list"]>>[number];
type ProviderModelsResponse = Awaited<ReturnType<PluginBbSdk["providers"]["models"]>>;

type MockReply =
  | {
      type: "ok";
      text: string;
      waitBeforeComplete?: Promise<void>;
      onTurn?: (ctx: { kind: "spawn" | "send"; promptText: string }) => void;
    }
  | {
      type: "hang";
      onTurn?: (ctx: { kind: "spawn" | "send"; promptText: string }) => void;
    }
  | { type: "error"; httpStatus?: number; code?: string; message: string };

function makeProvider(id: string): ProviderInfo {
  return {
    id,
    pluginId: id,
    displayName: id,
    available: true,
    capabilities: {
      modelCatalogScope: "workspace",
      permissionModes: ["accept-edits", "auto", "full"],
      supportsFork: false,
      supportsNativeUserQuestion: false,
      supportsServiceTier: false,
      supportsSessionRewind: false,
      supportsThreadArchive: true,
      supportsThreadRename: true,
    },
    completedTurnDisplay: "collapse",
    composerActions: [{ kind: "skills", trigger: "/" }],
    logoUrl: null,
    maintenance: { health: false, installation: false, usage: false },
  };
}

function makeModelsResponse(modelId: string): ProviderModelsResponse {
  return {
    modelLoadError: null,
    permissionCeiling: "full",
    providers: [],
    selectedOnlyModels: [],
    models: [
      {
        id: modelId,
        model: modelId,
        displayName: modelId,
        description: `${modelId} model`,
        isDefault: true,
        defaultReasoningEffort: "medium",
        reasoningDiscovery: "known",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "medium" }],
      },
    ],
  };
}

function extractMarker(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string | undefined {
  for (const block of input) {
    if (block.visibility === "agent-only" && typeof block.text === "string") {
      const m = /\[aifh-call:(aifh_[a-z0-9]+)\]/.exec(block.text);
      if (m) return m[1];
    }
  }
  return undefined;
}

function extractVisibleText(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string {
  return input
    .filter((block) => block.visibility !== "agent-only" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function extractAgentOnlyText(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string {
  return input
    .filter((block) => block.visibility === "agent-only" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  runGit(repoDir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".ai-factory/\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  runGit(repoDir, ["add", ".gitignore", "README.md"]);
  runGit(repoDir, ["commit", "-m", "initial commit", "--no-verify"]);
  return repoDir;
}

function setupStageEnv(
  t: test.TestContext,
  replies: MockReply[],
  opts?: {
    gitRepo?: boolean;
    now?: () => number;
    onHwaCall?: (method: string, input: unknown) => unknown | Promise<unknown>;
  },
) {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-stages-"));
  const projectRoot = opts?.gitRepo ? createTempGitRepo(tmpRoot) : tmpRoot;
  const spawnedCalls: Array<{
    threadId: string;
    promptText: string;
    agentOnlyText: string;
    args: Record<string, unknown>;
  }> = [];
  const sendCalls: Array<{
    threadId: string;
    promptText: string;
    agentOnlyText: string;
    args: Record<string, unknown>;
  }> = [];
  const childEvents = new Map<string, ThreadEventRow[]>();
  let seqCounter = 0;

  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  bindProject({
    projectId: "proj-stages",
    hostId: "host-local",
    rootPath: projectRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_stages",
    bbEnvironmentId: "env_stages",
  });

  setHandoffHostClient({
    call: async (method, input) => {
      if (opts?.onHwaCall) {
        const override = await opts.onHwaCall(method, input);
        if (override !== undefined) return override as never;
      }
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });

  const project = createProject({
    name: "Stages Test",
    rootPath: projectRoot,
    planCheckerMaxBudgetUsd: 1,
    implementerMaxBudgetUsd: 5,
    reviewSidecarMaxBudgetUsd: 3,
  });
  assert.ok(project);

  const pushTurnEvents = async (
    threadId: string,
    kind: "spawn" | "send",
    inputBlocks: Array<{ type: string; text?: string; visibility?: string }>,
    requestId: string,
  ) => {
    const promptText = extractVisibleText(inputBlocks);
    const agentOnlyText = extractAgentOnlyText(inputBlocks);
    const marker = extractMarker(inputBlocks);
    const reply = replies.shift() ?? { type: "ok", text: "Done" };
    if (reply.type === "error") {
      const err = Object.assign(new Error(reply.message), {
        status: reply.httpStatus ?? 500,
        code: reply.code ?? "runtime_error",
      });
      throw err;
    }
    reply.onTurn?.({ kind, promptText });
    if (reply.type === "ok" && reply.waitBeforeComplete) {
      await reply.waitBeforeComplete;
    }

    const existing = childEvents.get(threadId) ?? [];
    const baseSeq = existing.length;
    const turnId = `turn_${threadId}_${baseSeq + 1}`;
    const eventTime = (offset: number) => (opts?.now ? opts.now() : 10000 + baseSeq + offset);
    const newEvents: ThreadEventRow[] = [
      {
        id: `ev_${threadId}_${baseSeq + 1}`,
        threadId,
        seq: baseSeq + 1,
        createdAt: eventTime(1),
        scope: { kind: "thread" },
        type: "client/turn/requested",
        data: {
          direction: "outbound",
          requestId,
          initiator: "agent",
          senderThreadId: "thr_parent_stages",
          source: "spawn",
          target: { kind: kind === "spawn" ? "thread-start" : "new-turn" },
          request: { method: kind === "spawn" ? "thread/start" : "turn/start", params: {} },
          execution: {
            model: "gpt-5.4",
            reasoningLevel: "medium",
            serviceTier: "default",
            permissionMode: "auto",
            source: kind === "spawn" ? "client/thread/start" : "client/turn/start",
          },
          input: marker
            ? [{ type: "text", text: `[aifh-call:${marker}]`, mentions: [], visibility: "agent-only" }]
            : [],
        },
      },
      {
        id: `ev_${threadId}_${baseSeq + 2}`,
        threadId,
        seq: baseSeq + 2,
        createdAt: eventTime(2),
        scope: { kind: "turn", turnId },
        type: "turn/input/accepted",
        data: { clientRequestId: requestId, providerThreadId: "prov_stages_1" },
      },
      ...(reply.type === "ok"
        ? ([
            {
              id: `ev_${threadId}_${baseSeq + 3}`,
              threadId,
              seq: baseSeq + 3,
              createdAt: eventTime(3),
              scope: { kind: "turn", turnId },
              type: "item/completed",
              data: {
                providerThreadId: "prov_stages_1",
                item: { type: "agentMessage", id: `item_${threadId}_${baseSeq + 3}`, text: reply.text },
              },
            },
            {
              id: `ev_${threadId}_${baseSeq + 4}`,
              threadId,
              seq: baseSeq + 4,
              createdAt: eventTime(4),
              scope: { kind: "turn", turnId },
              type: "turn/completed",
              data: { status: "completed", providerThreadId: "prov_stages_1" },
            },
          ] satisfies ThreadEventRow[])
        : []),
    ];
    childEvents.set(threadId, [...existing, ...newEvents]);
    return { promptText, agentOnlyText };
  };

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("claude-code")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({
        commands: [
          { name: "aif-implement", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-verify", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-fix", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-review", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-security-checklist", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-commit", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
        ],
      }),
    },
    threads: {
      spawn: async (args) => {
        const idx = ++seqCounter;
        const threadId = `thr_stage_${idx}`;
        const inputBlocks = (args.input ?? []) as Array<{
          type: string;
          text?: string;
          visibility?: string;
        }>;
        const { promptText, agentOnlyText } = await pushTurnEvents(
          threadId,
          "spawn",
          inputBlocks,
          `req_spawn_${idx}`,
        );
        spawnedCalls.push({
          threadId,
          promptText,
          agentOnlyText,
          args: args as unknown as Record<string, unknown>,
        });
        return makeThreadResponse({
          id: threadId,
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: args.environment?.type === "reuse" ? args.environment.environmentId : null,
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async (args) => {
        const inputBlocks = (args.input ?? []) as Array<{
          type: string;
          text?: string;
          visibility?: string;
        }>;
        const { promptText, agentOnlyText } = await pushTurnEvents(
          args.threadId,
          "send",
          inputBlocks,
          `req_send_${sendCalls.length + 1}`,
        );
        sendCalls.push({
          threadId: args.threadId,
          promptText,
          agentOnlyText,
          args: args as unknown as Record<string, unknown>,
        });
        return { accepted: true, turnId: `turn_send_${sendCalls.length}` } as never;
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_stages",
          parentThreadId: "thr_parent_stages",
          environmentId: "env_stages",
          providerId: "claude-code",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? "0");
          return (childEvents.get(threadId) ?? []).filter((e) => e.seq > after);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    ...(opts?.now ? { now: opts.now } : {}),
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_stages",
      parentThreadId: "thr_parent_stages",
      environmentId: "env_stages",
      hostId: "host-local",
      rootPath: projectRoot,
    }),
    resolveStageSelection: () => ({
      providerId: "claude-code",
      model: "gpt-5.4",
    }),
  });

  t.after(() => {
    resetHandoffEnv();
    setBbRuntimeAdapterDeps(null);
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  return { sqlite, tmpRoot, projectRoot, project, spawnedCalls, sendCalls };
}

// ---------------------------------------------------------------------------
// planLayers.ts
// ---------------------------------------------------------------------------

test("planLayers computes dependency fan-out, implicit phase layers, and pending tasks", () => {
  const fanOutPlan = `
### Phase 1: Setup
- [ ] **Task 1: Scaffold package**

### Phase 2: Build
- [ ] **Task 2: Build component** (depends on 1)
- [ ] **Task 3: Add styles** (depends on 1)

### Phase 3: Verify
- [ ] **Task 4: Verify** (depends on 2, 3)
`;
  assert.deepEqual(computePlanLayers(fanOutPlan).layers, [[1], [2, 3], [4]]);

  const implicitPhasePlan = `
### Phase 1
- [ ] **Task 1: one**
- [ ] **Task 2: two**

### Phase 2
- [ ] **Task 3: three**
`;
  assert.deepEqual(computePlanLayers(implicitPhasePlan).layers, [[1, 2], [3]]);

  assert.ok(
    formatLayerSummary([[1], [2, 3], [4]]).includes("Layer 2 (parallel): tasks 2, 3"),
  );

  // Ignores non-checkbox headings and numbered checklists without Task keyword
  assert.deepEqual(
    computePlanLayers("### Task 1: Init\n**Depends on:** nothing\n### Task 2: UI").layers,
    [],
  );
  assert.deepEqual(
    computePendingPlanLayers("## Fix Steps\n1. [ ] Remove html\n2. [x] Remove css").layers,
    [],
  );

  // Heading-prefixed checkbox Task rows & [~] in-progress tasks
  const pendingMixed = `
### Phase 1
#### - [x] Task 1: Done base setup
#### - [~] Task 2: In progress (depends on 1)
#### - [ ] Task 3: Follow-up (depends on 2)
`;
  assert.deepEqual(computePendingPlanLayers(pendingMixed).layers, [[2], [3]]);
});

// ---------------------------------------------------------------------------
// planChecker.ts
// ---------------------------------------------------------------------------

test("planChecker helpers normalize fences and convert plain bullets locally", () => {
  assert.equal(normalizeMarkdownFence("```markdown\n## Plan\n- [ ] A\n```"), "## Plan\n- [ ] A");
  assert.equal(normalizeMarkdownFence("  ## Plan\n- [ ] A  "), "## Plan\n- [ ] A");
  assert.equal(hasChecklistItems("- [ ] Do thing"), true);
  assert.equal(hasChecklistItems("- [x] Done"), true);
  assert.equal(hasChecklistItems("- plain bullet"), false);

  assert.equal(
    countConvertibleBullets("- [ ] Already checkbox\n- Plain bullet item\n- Another plain item\n- ab"),
    2,
  );
  assert.equal(convertBulletsToCheckboxes("  - Indented"), "  - [ ] Indented");
  assert.equal(convertBulletsToCheckboxes("* Another"), "* [ ] Another");
  assert.equal(isPlanAlreadyChecklist("## Plan\n- [ ] A\n- [x] B"), true);
  assert.equal(isPlanAlreadyChecklist("- [ ] A\n- Plain bullet"), false);
  assert.equal(isPlanAlreadyChecklist("## Just a heading"), false);

  // Structured AI Factory plan: Settings, Requirements Reconciliation, indented task sub-bullets,
  // and Commit Plan must NOT be treated as convertible task bullets.
  const structuredPlan = [
    "# Implementation Plan: Demo",
    "",
    "## Settings",
    "- Testing: yes",
    "- Commit strategy: incremental",
    "- Development methodology: implementation-first",
    "",
    "## Tasks",
    "### Phase 1",
    "- [ ] Task 1: Implement core",
    "  - detail bullet one",
    "  - detail bullet two",
    "- [ ] Task 2: Add tests",
    "",
    "## Commit Plan",
    "- **Commit 1** (after tasks 1-2): `feat: demo`",
  ].join("\n");
  assert.equal(countConvertibleBullets(structuredPlan), 0);
  assert.equal(isPlanAlreadyChecklist(structuredPlan), true);
  assert.equal(convertBulletsToCheckboxes(structuredPlan), structuredPlan);

  // Structured AI Factory plan with top-level plain bullets in ## Tasks: only top-level task
  // bullets inside ## Tasks are converted; Settings, sub-bullets, and Commit Plan stay untouched.
  const structuredPlainTasks = structuredPlan.replace("- [ ] Task 1:", "- Task 1:");
  assert.equal(countConvertibleBullets(structuredPlainTasks), 1);
  assert.equal(isPlanAlreadyChecklist(structuredPlainTasks), false);
  const convertedStructured = convertBulletsToCheckboxes(structuredPlainTasks);
  assert.equal(convertedStructured, structuredPlan);
});

test("runPlanChecker normalizes mixed bullets locally without LLM and handles LLM fallback/fenced plans", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    { type: "ok", text: "I cannot help with that request." },
    { type: "ok", text: "```markdown\n## Custom\n- [ ] Step 1\n- [x] Step 2\n```" },
    { type: "ok", text: "## Fix\n- [ ] Patch bug\n- [x] Verify fix" },
  ]);

  // 1. Already checklist -> skips LLM
  const skipTask = await createTask({ projectId: project.id, title: "Skip", description: "D" });
  assert.ok(skipTask);
  setTaskFields(skipTask.id, { plan: "## Plan\n- [ ] Step 1\n- [x] Step 2" });
  await runPlanChecker(skipTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);

  // 2. Mixed bullets -> local normalization without LLM
  const localTask = await createTask({ projectId: project.id, title: "Local", description: "D" });
  assert.ok(localTask);
  setTaskFields(localTask.id, { plan: "## Plan\n- [ ] Checkbox item\n- Plain bullet item" });
  await runPlanChecker(localTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);
  assert.ok(findTaskById(localTask.id)?.plan?.includes("- [ ] Plain bullet item"));

  // 3. LLM returns non-plan -> local fallback converts bullets
  const fallbackTask = await createTask({ projectId: project.id, title: "Fallback", description: "D" });
  assert.ok(fallbackTask);
  setTaskFields(fallbackTask.id, { plan: "- Implement feature A\n- Write tests for A" });
  await runPlanChecker(fallbackTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 1);
  assert.ok(findTaskById(fallbackTask.id)?.plan?.includes("- [ ] Implement feature A"));

  // 4. Fenced markdown + custom planPath
  const customTask = await createTask({
    projectId: project.id,
    title: "CustomPath",
    description: "D",
    planPath: "docs/MY_PLAN.md",
  });
  assert.ok(customTask);
  setTaskFields(customTask.id, { plan: "## Custom\nStep 1 prose.\nStep 2 prose." });
  await runPlanChecker(customTask.id, projectRoot);
  assert.equal(fs.existsSync(path.join(projectRoot, "docs/MY_PLAN.md")), true);

  // 5. Fix task writes FIX_PLAN.md
  const fixTask = await createTask({
    projectId: project.id,
    title: "FixTask",
    description: "D",
    isFix: true,
  });
  assert.ok(fixTask);
  setTaskFields(fixTask.id, { plan: "## Fix\nPatch bug prose.\nVerify fix prose." });
  await runPlanChecker(fixTask.id, projectRoot);
  assert.equal(fs.existsSync(path.join(projectRoot, ".ai-factory/FIX_PLAN.md")), true);
});

// ---------------------------------------------------------------------------
// implementer.ts
// ---------------------------------------------------------------------------

test("runImplementer skips when all tasks are [x], syncs incomplete checklist, and runs REWORK REQUEST in a fresh session", async (t) => {
  const { project, projectRoot, spawnedCalls, sendCalls } = setupStageEnv(t, [
    // Sync task: implementation + checklist sync
    { type: "ok", text: "Implementation done" },
    { type: "ok", text: "## Fix Steps\n- [x] Task 1: Pending step\n- [x] Task 2: Done step" },
    // Standard session resume flow: run 1 (spawn) -> run 2 (send/resume) -> run 3 rework (spawn fresh!)
    { type: "ok", text: "First pass done" },
    { type: "ok", text: "Resumed pass done" },
    { type: "ok", text: "Rework done" },
  ]);

  // 1. All [x] and reworkRequested=false -> no-op
  const noopTask = await createTask({
    projectId: project.id,
    title: "Noop",
    description: "D",
    planPath: ".ai-factory/NOOP_PLAN.md",
  });
  assert.ok(noopTask);
  setTaskFields(noopTask.id, {
    plan: "## Plan\n- [x] Task 1: Done",
    reworkRequested: false,
  });
  await runImplementer(noopTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 0);
  assert.ok(findTaskById(noopTask.id)?.implementationLog?.includes("No pending tasks detected in plan"));

  // 2. Pending [ ] Task -> runs implementation + runChecklistSyncQuery
  const syncTask = await createTask({
    projectId: project.id,
    title: "Sync",
    description: "D",
    planPath: ".ai-factory/SYNC_PLAN.md",
  });
  assert.ok(syncTask);
  setTaskFields(syncTask.id, {
    plan: "## Fix Steps\n- [ ] Task 1: Pending step\n- [x] Task 2: Done step",
    reworkRequested: false,
  });
  await runImplementer(syncTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1]!.promptText.includes("Update only checkbox states"));
  const syncedRow = findTaskById(syncTask.id);
  assert.ok(syncedRow?.implementationLog?.includes("Implementation done"));
  assert.ok(syncedRow?.implementationLog?.includes("Plan checklist auto-synced"));
  assert.ok(syncedRow?.plan?.includes("- [x] Task 1: Pending step"));

  // 3. Session resume vs REWORK REQUEST sessionReusePolicy: 'never'
  const reworkTask = await createTask({
    projectId: project.id,
    title: "Session & Rework",
    description: "D",
    useSubagents: false,
    planPath: ".ai-factory/REWORK_PLAN.md",
  });
  assert.ok(reworkTask);
  // Plain bullet plan (not parsed as Task nodes) so non-rework runs proceed
  setTaskFields(reworkTask.id, {
    plan: "Plan:\n- remove old code\n- update docs",
    reworkRequested: false,
  });

  // First standard run -> spawns thr_stage_3 and persists sessionId
  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.equal(sendCalls.length, 0);
  const storedSessionId = findTaskById(reworkTask.id)?.sessionId;
  assert.equal(storedSessionId, spawnedCalls[2]!.threadId);

  // Second standard run -> resumes existing child thread via threads.send
  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]!.threadId, storedSessionId);

  // Rework run -> must NOT resume stored session (sessionReusePolicy: 'never') -> spawns fresh thread!
  createTaskComment({
    taskId: reworkTask.id,
    author: "agent",
    message: "agent-msg",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  createTaskComment({
    taskId: reworkTask.id,
    author: "human",
    message: "first-human",
    createdAt: "2026-01-01T00:00:01.000Z",
  });
  createTaskComment({
    taskId: reworkTask.id,
    author: "human",
    message: "latest-human-rework",
    createdAt: "2026-01-01T00:00:02.000Z",
  });
  setTaskFields(reworkTask.id, {
    plan: "## Plan\n- [x] Task 1: Done",
    reworkRequested: true,
    useSubagents: true,
    reviewComments: "## Blocking Findings\n- [finding-1] code_review | Fix the retry path",
    autoReviewState: {
      strategy: "closure_first",
      iteration: 2,
      findings: [{ id: "finding-1", source: "code_review", text: "Fix the retry path" }],
    },
  });

  await runImplementer(reworkTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 4);
  assert.equal(sendCalls.length, 1, "REWORK REQUEST must NOT call threads.send/resume");
  const reworkCall = spawnedCalls[3]!;
  assert.ok(reworkCall.promptText.includes("REWORK REQUEST — THIS IS THE PRIMARY TASK"));
  assert.ok(reworkCall.promptText.includes("<<<REWORK_COMMENT"));
  assert.ok(reworkCall.promptText.includes("<<<FULL_REVIEW_COMMENTS"));
  assert.ok(reworkCall.promptText.includes("<<<BLOCKING_FINDINGS_SNAPSHOT"));
  assert.ok(reworkCall.promptText.includes("- [finding-1] code_review | Fix the retry path"));
  assert.ok(reworkCall.promptText.includes("message: latest-human-rework"));
  assert.equal(reworkCall.promptText.includes("message: first-human"), false);
  assert.equal(reworkCall.promptText.includes("message: agent-msg"), false);
  assert.ok(reworkCall.agentOnlyText.includes("REWORK MODE: A previously-completed task has been reopened."));
  assert.equal(findTaskById(reworkTask.id)?.reworkRequested, false);
});

test("runImplementer restores feature branch and detects missing branch or mid-run drift", async (t) => {
  let repoRef = "";
  const { project, projectRoot, spawnedCalls } = setupStageEnv(
    t,
    [
      { type: "ok", text: "Implementation done" },
      {
        type: "ok",
        text: "Drifted",
        onTurn: () => {
          runGit(repoRef, ["checkout", "main"]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRef = projectRoot;

  runGit(projectRoot, ["checkout", "-b", "feature/my-task"]);
  runGit(projectRoot, ["checkout", "main"]);

  // 1. Switches HEAD to task.branchName before running
  const branchTask = await createTask({ projectId: project.id, title: "Branch", description: "D" });
  assert.ok(branchTask);
  setTaskFields(branchTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/my-task",
  });
  await runImplementer(branchTask.id, projectRoot);
  assert.equal(runGit(projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]), "feature/my-task");

  // 2. Throws BranchIsolationError(branch_missing) before spawning LLM
  runGit(projectRoot, ["checkout", "main"]);
  const missingTask = await createTask({ projectId: project.id, title: "MissingBranch", description: "D" });
  assert.ok(missingTask);
  setTaskFields(missingTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/never-existed",
  });
  const countBeforeMissing = spawnedCalls.length;
  await assert.rejects(
    () => runImplementer(missingTask.id, projectRoot),
    (err) => isBranchIsolationError(err) && err.kind === "branch_missing",
  );
  assert.equal(spawnedCalls.length, countBeforeMissing);

  // 3. Throws BranchIsolationError(branch_drift) if subagent switches HEAD mid-run
  const driftTask = await createTask({ projectId: project.id, title: "DriftBranch", description: "D" });
  assert.ok(driftTask);
  setTaskFields(driftTask.id, {
    plan: "## Plan\n- [ ] Do work",
    branchName: "feature/my-task",
  });
  await assert.rejects(
    () => runImplementer(driftTask.id, projectRoot),
    (err) => isBranchIsolationError(err) && err.kind === "branch_drift",
  );
});

test("runImplementer checklist sync refuses to mark tasks requiring a new test as [x] when only existing tests were run", async (t) => {
  let repoRef = "";
  const { project, projectRoot } = setupStageEnv(
    t,
    [
      // Case 1 (RU): implementer only ran existing tests (empty diff), sync agent tries to check [x]
      { type: "ok", text: "Запустил существующие smoke-тесты — все прошли успешно." },
      {
        type: "ok",
        text: "## План\n- [x] Task 1: Добавить smoke-тест для экспорта и запустить существующие",
      },
      // Case 2 (EN, requirement only in task.description): empty diff + sync agent tries to check [x]
      { type: "ok", text: "Existing smoke tests passed (4/4)." },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 3 (Partial plan): Task 1 edits src/export.ts, Task 2 requires new smoke test -> only Task 1 may flip to [x]
      {
        type: "ok",
        text: "Updated src/export.ts and ran existing smoke tests (all passed).",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "src"), { recursive: true });
          fs.writeFileSync(path.join(repoRef, "src", "export.ts"), "export const ok = true;\n", "utf8");
        },
      },
      {
        type: "ok",
        text: "## Plan\n- [x] Task 1: Fix export header in src/export.ts\n- [x] Task 2: Add smoke test for export and run existing smoke tests",
      },
      // Case 4 (Positive control — untracked new smoke test created on disk): [x] allowed
      {
        type: "ok",
        text: "Created tests/export.smoke.test.ts and ran smoke tests.",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(repoRef, "tests", "export.smoke.test.ts"),
            "export const smoke = true;\n",
            "utf8",
          );
        },
      },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 5 (Positive control — committed new test file so working tree is clean): [x] allowed
      {
        type: "ok",
        text: "Committed tests/export-committed.smoke.test.ts and ran smoke tests.",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRef, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(repoRef, "tests", "export-committed.smoke.test.ts"),
            "export const committedSmoke = true;\n",
            "utf8",
          );
          runGit(repoRef, ["add", "tests/export-committed.smoke.test.ts"]);
          runGit(repoRef, ["commit", "-m", "test: add export smoke test", "--no-verify"]);
        },
      },
      { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
      // Case 6 (Positive control — read-only verification task with empty diff): [x] allowed
      { type: "ok", text: "Existing smoke tests passed (4/4)." },
      { type: "ok", text: "## Plan\n- [x] Task 1: Run existing smoke tests for the export endpoint" },
    ],
    { gitRepo: true },
  );
  repoRef = projectRoot;

  // Case 1 (RU)
  const ruTask = await createTask({
    projectId: project.id,
    title: "Smoke-тест для экспорта",
    description: "Добавить smoke-тест для экспорта и запустить существующие",
    planPath: ".ai-factory/PLAN_RU_SMOKE.md",
  });
  assert.ok(ruTask);
  setTaskFields(ruTask.id, {
    plan: "## План\n- [ ] Task 1: Добавить smoke-тест для экспорта и запустить существующие",
  });
  await runImplementer(ruTask.id, projectRoot);
  const ruRow = findTaskById(ruTask.id);
  assert.ok(
    ruRow?.plan?.includes("- [ ] Task 1: Добавить smoke-тест для экспорта и запустить существующие"),
    `Expected Russian test-creation item to remain unchecked, got:\n${ruRow?.plan}`,
  );
  assert.equal(ruRow?.plan?.includes("- [x] Task 1:"), false);
  assert.ok(
    ruRow?.implementationLog?.includes("kept item(s) unchecked without required new test changes"),
  );
  const ruPlanOnDisk = fs.readFileSync(path.join(projectRoot, ".ai-factory/PLAN_RU_SMOKE.md"), "utf8");
  assert.ok(ruPlanOnDisk.includes("- [ ] Task 1:"));

  // Case 2 (EN, requirement only in task.description)
  const enDescTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_EN_DESC.md",
  });
  assert.ok(enDescTask);
  setTaskFields(enDescTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(enDescTask.id, projectRoot);
  const enDescRow = findTaskById(enDescTask.id);
  assert.ok(enDescRow?.plan?.includes("- [ ] Task 1: Export endpoint coverage"));
  assert.equal(enDescRow?.plan?.includes("- [x] Task 1:"), false);

  // Case 3 (Partial plan: code change without test file keeps test task unchecked)
  const partialTask = await createTask({
    projectId: project.id,
    title: "Export fix and smoke test",
    description: "Fix export header and add smoke test for export",
    planPath: ".ai-factory/PLAN_PARTIAL.md",
  });
  assert.ok(partialTask);
  setTaskFields(partialTask.id, {
    plan: "## Plan\n- [ ] Task 1: Fix export header in src/export.ts\n- [ ] Task 2: Add smoke test for export and run existing smoke tests",
  });
  await runImplementer(partialTask.id, projectRoot);
  const partialRow = findTaskById(partialTask.id);
  assert.ok(partialRow?.plan?.includes("- [x] Task 1: Fix export header in src/export.ts"));
  assert.ok(
    partialRow?.plan?.includes(
      "- [ ] Task 2: Add smoke test for export and run existing smoke tests",
    ),
  );

  // Case 4 (Positive control: new untracked smoke test created)
  const createdTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_CREATED.md",
  });
  assert.ok(createdTask);
  setTaskFields(createdTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(createdTask.id, projectRoot);
  const createdRow = findTaskById(createdTask.id);
  assert.ok(createdRow?.plan?.includes("- [x] Task 1: Export endpoint coverage"));

  // Clean untracked files before Case 5
  runGit(projectRoot, ["clean", "-fd", "src", "tests"]);

  // Case 5 (Positive control: committed smoke test, clean worktree)
  const committedTask = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_COMMITTED.md",
  });
  assert.ok(committedTask);
  setTaskFields(committedTask.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(committedTask.id, projectRoot);
  const committedRow = findTaskById(committedTask.id);
  assert.ok(committedRow?.plan?.includes("- [x] Task 1: Export endpoint coverage"));

  // Case 6 (Positive control: pure verification task with empty diff)
  const verifyOnlyTask = await createTask({
    projectId: project.id,
    title: "Export verification",
    description: "Run existing smoke tests for the export endpoint",
    planPath: ".ai-factory/PLAN_VERIFY_ONLY.md",
  });
  assert.ok(verifyOnlyTask);
  setTaskFields(verifyOnlyTask.id, {
    plan: "## Plan\n- [ ] Task 1: Run existing smoke tests for the export endpoint",
  });
  await runImplementer(verifyOnlyTask.id, projectRoot);
  const verifyOnlyRow = findTaskById(verifyOnlyTask.id);
  assert.ok(
    verifyOnlyRow?.plan?.includes("- [x] Task 1: Run existing smoke tests for the export endpoint"),
  );
});

test("runImplementer checklist sync also guards test-creation tasks in non-git workspaces", async (t) => {
  const { project, projectRoot } = setupStageEnv(t, [
    { type: "ok", text: "Ran existing smoke tests: all passed." },
    { type: "ok", text: "## Plan\n- [x] Task 1: Export endpoint coverage" },
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Export endpoint coverage",
    description: "Add a new smoke test for the export endpoint, then run existing smoke tests",
    planPath: ".ai-factory/PLAN_NONGIT.md",
  });
  assert.ok(task);
  setTaskFields(task.id, {
    plan: "## Plan\n- [ ] Task 1: Export endpoint coverage",
  });
  await runImplementer(task.id, projectRoot);
  const row = findTaskById(task.id);
  assert.ok(row?.plan?.includes("- [ ] Task 1: Export endpoint coverage"));
  assert.equal(row?.plan?.includes("- [x] Task 1:"), false);
});

// ---------------------------------------------------------------------------
// verifier.ts
// ---------------------------------------------------------------------------

function gateResult(gate: unknown): string {
  return `\n\n\`\`\`aif-gate-result\n${JSON.stringify(gate)}\n\`\`\``;
}

const PASSING_VERIFY = `Verification passed${gateResult({ status: "pass", blocking: false })}`;
const BLOCKING_VERIFY = `Verification failed${gateResult({
  status: "fail",
  blocking: true,
  blockers: ["missing regression test"],
  suggested_next: { command: "/aif-fix", reason: "fix the missing test" },
})}`;

test("runVerifier runs /aif-verify FAIL -> /aif-fix -> /aif-verify PASS remediation loop and blocks on fix failure or limit", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Loop 1: FAIL -> /aif-fix -> PASS
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "ok", text: "Added regression test" },
    { type: "ok", text: PASSING_VERIFY },
    // Loop 2: FAIL -> /aif-fix times out -> StageManualBlockError (never auto-retried)
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "error", httpStatus: 504, code: "timeout", message: "Fixer timed out" },
    // Loop 3: Exceeds maxFixAttempts=1 -> StageManualBlockError
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "ok", text: "Attempted fix 1" },
    { type: "ok", text: BLOCKING_VERIFY },
  ]);

  // 1. Remediation cycle succeeds
  const loopTask = await createTask({
    projectId: project.id,
    title: "Verify Loop",
    description: "D",
    useSubagents: false,
  });
  assert.ok(loopTask);
  setTaskFields(loopTask.id, { reviewComments: "Existing review" });

  await runVerifier(loopTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 3);
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-verify"));
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-fix"));
  assert.ok(spawnedCalls[1]!.promptText.includes("missing regression test"));
  assert.ok(spawnedCalls[2]!.promptText.startsWith("/aif-verify"));
  const loopReview = findTaskById(loopTask.id)?.reviewComments;
  assert.equal(
    loopReview,
    `Existing review\n\n## Verification\n\n${BLOCKING_VERIFY}\n\n## Verify remediation 1\n\nAdded regression test\n\n## Verification\n\n${PASSING_VERIFY}`,
  );

  // 2. Fixer timeout/failure -> StageManualBlockError -> blocked_external with retryAfter=null
  const fixFailTask = await createTask({
    projectId: project.id,
    title: "Fix Timeout",
    description: "D",
    useSubagents: false,
  });
  assert.ok(fixFailTask);
  const fixErr = await runVerifier(fixFailTask.id, projectRoot).catch((e: unknown) => e);
  assert.ok(fixErr instanceof StageManualBlockError);
  assert.ok(fixErr.blockedReason.includes("Automatic retry is disabled"));
  const recovery = classifyStageError({
    taskId: fixFailTask.id,
    stageLabel: "verify",
    sourceStatus: "verify",
    retryCount: 0,
    err: fixErr,
  });
  assert.equal(recovery.kind, "blocked_external");
  if (recovery.kind === "blocked_external") {
    assert.equal(recovery.retryAfter, null);
  }

  // 3. Remediation limit reached -> StageManualBlockError
  configureHandoffEnv({ AGENT_VERIFY_MAX_FIX_ATTEMPTS: "1" });
  const limitTask = await createTask({
    projectId: project.id,
    title: "Verify Limit",
    description: "D",
    useSubagents: false,
  });
  assert.ok(limitTask);
  await assert.rejects(
    () => runVerifier(limitTask.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("Remediation limit (1) reached"),
  );
});

test("runVerifier honors per-task verifyMaxFixAttempts override from Handoff UI settings (including 0 = no auto-fix)", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    { type: "ok", text: BLOCKING_VERIFY },
  ]);
  t.after(() => setHandoffRuntimeSettingsResolver(null));
  setHandoffRuntimeSettingsResolver({
    resolveVerifyMaxFixAttempts: () => 0,
  });

  const task = await createTask({
    projectId: project.id,
    title: "Zero Fix Limit",
    description: "D",
    useSubagents: false,
  });
  assert.ok(task);

  await assert.rejects(
    () => runVerifier(task.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("Remediation limit (0) reached"),
  );
  assert.equal(spawnedCalls.length, 1, "must not spawn /aif-fix when verifyMaxFixAttempts=0");
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-verify"));
});

test("runVerifier accepts trailing ```json fallback when gate === verify and rejects unrelated json blocks", async (t) => {
  const trailingJsonPass = [
    "All offline tests passed.",
    "",
    "```json",
    JSON.stringify({ gate: "verify", status: "pass", blocking: false, blockers: [] }, null, 2),
    "```",
  ].join("\n");
  const unrelatedJson = [
    "Some report.",
    "",
    "```json",
    JSON.stringify({ status: "pass", blocking: false }, null, 2),
    "```",
  ].join("\n");
  const { project, projectRoot } = setupStageEnv(t, [
    { type: "ok", text: trailingJsonPass },
    { type: "ok", text: unrelatedJson },
  ]);

  const okTask = await createTask({
    projectId: project.id,
    title: "Json Fallback Pass",
    description: "D",
    useSubagents: false,
  });
  assert.ok(okTask);
  await runVerifier(okTask.id, projectRoot);

  const badTask = await createTask({
    projectId: project.id,
    title: "Unrelated Json Rejected",
    description: "D",
    useSubagents: false,
  });
  assert.ok(badTask);
  await assert.rejects(
    () => runVerifier(badTask.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("did not return a valid final aif-gate-result"),
  );
});

test("runVerifier triggers /aif-fix auto-remediation for /aif-implement and $aif-fix suggested_next commands", async (t) => {
  const failWithImplement = [
    "Regression detected.",
    "",
    "```aif-gate-result",
    JSON.stringify({
      gate: "verify",
      status: "fail",
      blocking: true,
      blockers: ["Test regression in auth.py"],
      suggested_next: { command: "/aif-implement", reason: "Fix auth.py regression" },
    }),
    "```",
  ].join("\n");
  const failWithDollarFix = [
    "Second regression.",
    "",
    "```aif-gate-result",
    JSON.stringify({
      gate: "verify",
      status: "fail",
      blocking: true,
      blockers: ["Another issue"],
      suggested_next: { command: "$aif-fix", reason: "Fix now" },
    }),
    "```",
  ].join("\n");
  const passVerify = [
    "All green.",
    "",
    "```aif-gate-result",
    JSON.stringify({ gate: "verify", status: "pass", blocking: false, blockers: [] }),
    "```",
  ].join("\n");

  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    { type: "ok", text: failWithImplement },
    { type: "ok", text: "Fixed auth.py" },
    { type: "ok", text: failWithDollarFix },
    { type: "ok", text: "Fixed second issue" },
    { type: "ok", text: passVerify },
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Remediation Suggested Command Variants",
    description: "D",
    useSubagents: false,
  });
  assert.ok(task);
  await runVerifier(task.id, projectRoot);

  assert.equal(spawnedCalls.length, 5);
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-fix"));
  assert.ok(spawnedCalls[3]!.promptText.startsWith("/aif-fix"));
});

test("runVerifier keeps indented explicit aif-gate-result FAIL authoritative over trailing json PASS and rejects contradictory or bare json with remediation enabled", async (t) => {
  const indentedExplicitFailWithTrailingJsonPass = [
    "Verification failed on explicit gate:",
    "",
    "  ```aif-gate-result",
    `  ${JSON.stringify({
      schema_version: 1,
      gate: "verify",
      status: "fail",
      blocking: true,
      blockers: [{ id: "B1", severity: "error", summary: "explicit failure" }],
      affected_files: [],
    })}`,
    "  ```",
    "",
    "```json",
    JSON.stringify({
      schema_version: 1,
      gate: "verify",
      status: "pass",
      blocking: false,
      blockers: [],
      affected_files: [],
    }),
    "```",
  ].join("\n");

  const contradictoryJsonPass = [
    "Contradictory payload:",
    "",
    "```json",
    JSON.stringify({
      schema_version: 1,
      gate: "verify",
      status: "pass",
      blocking: false,
      blockers: [{ id: "B1", severity: "error", summary: "broken" }],
      affected_files: [],
    }),
    "```",
  ].join("\n");

  const bareJsonPass = [
    "Incomplete payload:",
    "",
    "```json",
    JSON.stringify({ gate: "verify", status: "pass" }),
    "```",
  ].join("\n");

  const { project, projectRoot } = setupStageEnv(t, [
    { type: "ok", text: indentedExplicitFailWithTrailingJsonPass },
    { type: "ok", text: contradictoryJsonPass },
    { type: "ok", text: bareJsonPass },
  ]);

  const t1 = await createTask({
    projectId: project.id,
    title: "Indented Explicit Fail Authoritative",
    description: "D",
    useSubagents: false,
  });
  assert.ok(t1);
  await assert.rejects(
    () => runVerifier(t1.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("Verify stage returned a blocking gate result"),
  );

  const t2 = await createTask({
    projectId: project.id,
    title: "Contradictory Json Rejected",
    description: "D",
    useSubagents: false,
  });
  assert.ok(t2);
  await assert.rejects(
    () => runVerifier(t2.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("did not return a valid final aif-gate-result"),
  );

  const t3 = await createTask({
    projectId: project.id,
    title: "Bare Json Rejected",
    description: "D",
    useSubagents: false,
  });
  assert.ok(t3);
  await assert.rejects(
    () => runVerifier(t3.id, projectRoot),
    (err) =>
      err instanceof StageManualBlockError &&
      err.blockedReason.includes("did not return a valid final aif-gate-result"),
  );
});

// ---------------------------------------------------------------------------
// reviewer.ts
// ---------------------------------------------------------------------------

test("runReviewer preserves existing Verification history and formats structured or legacy review comments", async (t) => {
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Task 1: structured review + structured security with existing Verification history
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- verify advisory remains visible\n\n## Previous Findings\n- none",
    },
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    // Task 1b: rework iteration 2 responses
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    {
      type: "ok",
      text: "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
    },
    // Task 2: unstructured fallback
    { type: "ok", text: "Review OK" },
    { type: "ok", text: "Security OK" },
  ]);

  const verificationHistory = [
    '## Verification\n\nBlocking report\n\n```aif-gate-result\n{"status":"fail","blocking":true}\n```',
    "## Verify remediation 1\n\nAdded missing test",
    '## Verification\n\nVerification passed with advisory\n\n```aif-gate-result\n{"status":"warn","blocking":false}\n```',
  ].join("\n\n");

  const structuredTask = await createTask({
    projectId: project.id,
    title: "Structured Reviewer",
    description: "D",
    useSubagents: false,
  });
  assert.ok(structuredTask);
  setTaskFields(structuredTask.id, {
    implementationLog: "Implemented",
    reviewComments: verificationHistory,
  });

  await runReviewer(structuredTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-review"));
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-security-checklist"));

  const updatedStructured = findTaskById(structuredTask.id);
  assert.ok(updatedStructured?.reviewComments?.includes("## Auto Review Metadata"));
  assert.ok(updatedStructured?.reviewComments?.includes("## Verification"));
  assert.ok(updatedStructured?.reviewComments?.includes("Verification passed with advisory"));
  assert.ok(updatedStructured?.reviewComments?.includes(verificationHistory));
  const parsedStructured = parseStructuredReviewComments(updatedStructured?.reviewComments ?? null);
  assert.ok(parsedStructured, "runReviewer structured output with Verification tail must parse cleanly");
  assert.equal(parsedStructured.strategy, "closure_first");
  assert.equal(parsedStructured.blockingFindings.length, 0);
  assert.equal(parsedStructured.advisories.length, 1);

  // Rework iteration (iteration 2) passes Previous Findings IDs and closure-first rework guidance
  const prevId = createAutoReviewFindingId("code_review", "Fix null dereference");
  const reworkTask = await createTask({
    projectId: project.id,
    title: "Rework Reviewer",
    description: "D",
    useSubagents: false,
  });
  assert.ok(reworkTask);
  setTaskFields(reworkTask.id, {
    implementationLog: "Fixed null dereference",
    reviewIterationCount: 1,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [{ id: prevId, source: "code_review", text: "Fix null dereference" }],
    },
  });
  await runReviewer(reworkTask.id, projectRoot);
  assert.ok(spawnedCalls[2]!.promptText.includes(`[${prevId}] Fix null dereference`));
  assert.ok(spawnedCalls[2]!.promptText.includes("Closure-first rework check (iteration 2)"));

  // Unstructured sidecars fall back to legacy headings while still running both sidecars
  const legacyTask = await createTask({
    projectId: project.id,
    title: "Legacy Reviewer",
    description: "D",
    useSubagents: true,
  });
  assert.ok(legacyTask);
  handoffTaskExecution({
    taskId: legacyTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: legacyTask.ownershipRevision,
    expectedExecutionOwner: "ai",
    expectedStatus: legacyTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  setTaskFields(legacyTask.id, { implementationLog: "Implemented" });

  await runReviewer(legacyTask.id, projectRoot);
  const updatedLegacy = findTaskById(legacyTask.id);
  assert.ok(updatedLegacy?.reviewComments?.includes("## Code Review\n\nReview OK"));
  assert.ok(updatedLegacy?.reviewComments?.includes("## Security Audit\n\nSecurity OK"));
});

test("coordinator preserves autoReviewState across implementing -> review rework and converges via structured closure_first gate", async (t) => {
  assert.equal(handoffEnvSource().AGENT_AUTO_REVIEW_STRATEGY, "closure_first");

  const prevBlocker = {
    id: createAutoReviewFindingId("code_review", "Fix strict CSV raw check"),
    source: "code_review" as const,
    text: "Fix strict CSV raw check",
  };

  const { project, spawnedCalls } = setupStageEnv(t, [
    // 1. implementer rework completes
    { type: "ok", text: "Fixed strict CSV raw check and added regression tests." },
    // 2. code reviewer marks previous blocker resolved and reports no new blockers
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prevBlocker.id}] resolved | Verified raw category and tags before trim`,
      ].join("\n"),
    },
    // 3. security auditor reports no findings
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        "- none",
      ].join("\n"),
    },
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Rework Preserves AutoReviewState",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plan: "# Plan\n- [x] Fix strict CSV raw check",
    reworkRequested: true,
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [prevBlocker],
    },
  });

  await pollAndProcess();
  const afterPoll = findTaskById(task.id);
  assert.ok(afterPoll);
  assert.equal(afterPoll.status, "done");
  assert.equal(afterPoll.autoReviewState, null);
  assert.equal(spawnedCalls.length, 3, "implementer + reviewer + security only (0 fallback review-gate)");
  assert.ok(
    spawnedCalls[1]!.promptText.includes(`[${prevBlocker.id}] ${prevBlocker.text}`),
    "reviewer must receive persisted Previous Findings ID after implementer finishes",
  );
  assert.ok(
    spawnedCalls[1]!.promptText.includes("Closure-first rework check (iteration 2)"),
    "reviewer must receive closure-first rework instruction on iteration 2",
  );
  const comments = listTaskComments(task.id);
  assert.ok(comments.some((c) => c.message.includes("Parser mode: structured")));
  assert.ok(comments.some((c) => c.message.includes("Outcome: success")));
});

test("runReviewer and handleAutoReviewGate honor per-task runSecurityAudit=false and reviewStrategy=full_re_review overrides", async (t) => {
  const prevId = createAutoReviewFindingId("code_review", "Fix edge case A");
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Task 1: runSecurityAudit=false -> only code review sidecar spawns
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        "- none",
      ].join("\n"),
    },
    // Task 2: reviewStrategy=full_re_review override -> new blocker after resolving old one still triggers rework_requested
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- New blocker discovered on full re-review",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prevId}] resolved | Fixed edge case A`,
      ].join("\n"),
    },
  ]);

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });

  // 1. Security audit disabled -> only 1 sidecar call, structured gate still passes cleanly
  const noSecTask = await createTask({
    projectId: project.id,
    title: "Review Without Security Audit",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(noSecTask);
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "closure_first", runSecurityAudit: false }),
  });

  await runReviewer(noSecTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 1, "security audit sidecar must be skipped when runSecurityAudit=false");
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-review"));
  const noSecAfter = findTaskById(noSecTask.id);
  const parsedNoSec = parseStructuredReviewComments(noSecAfter?.reviewComments ?? null);
  assert.ok(parsedNoSec);
  assert.equal(parsedNoSec.strategy, "closure_first");
  assert.equal(parsedNoSec.blockingFindings.length, 0);
  const noSecGate = await handleAutoReviewGate({ taskId: noSecTask.id, projectRoot });
  assert.ok(noSecGate);
  assert.equal(noSecGate.status, "accepted");
  assert.equal(noSecGate.metrics.parserMode, "structured");

  // 2. Per-task reviewStrategy='full_re_review' overrides default closure_first
  const fullReviewTask = await createTask({
    projectId: project.id,
    title: "Full Re-Review Override",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(fullReviewTask);
  setTaskFields(fullReviewTask.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 1,
      findings: [{ id: prevId, source: "code_review", text: "Fix edge case A" }],
    },
  });
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "full_re_review", runSecurityAudit: false }),
  });

  await runReviewer(fullReviewTask.id, projectRoot);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1]!.promptText.includes("Auto-review strategy: full_re_review"));
  assert.equal(
    spawnedCalls[1]!.promptText.includes("Closure-first rework check"),
    false,
    "full_re_review must not inject closure_first rework note",
  );
  const fullReviewGate = await handleAutoReviewGate({ taskId: fullReviewTask.id, projectRoot });
  assert.ok(fullReviewGate);
  assert.equal(fullReviewGate.status, "rework_requested");
  assert.equal(fullReviewGate.metrics.strategy, "full_re_review");
  assert.equal(fullReviewGate.metrics.parserMode, "structured");
});

test("search_then_close runs full_re_review on rounds 1..N-1 and switches to closure_first on final round N", async (t) => {
  const prev1 = createAutoReviewFindingId("code_review", "Bug from round 1");
  const prev2 = createAutoReviewFindingId("code_review", "Bug from round 2");
  const { project, projectRoot, spawnedCalls } = setupStageEnv(t, [
    // Round 2 of 3 (2 < 3 -> full_re_review): old bug resolved, new bug discovered -> triggers rework_requested
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- Bug from round 2",
        "",
        "## Advisories",
        "- none",
        "",
        "## Previous Findings",
        `- [${prev1}] resolved | Fixed round 1 bug`,
      ].join("\n"),
    },
    // Round 3 of 3 (3 >= 3 -> closure_first): round 2 bug resolved, no new blockers -> accepted -> done
    {
      type: "ok",
      text: [
        "## Blocking Findings",
        "- none",
        "",
        "## Advisories",
        "- Minor edge-case hardening",
        "",
        "## Previous Findings",
        `- [${prev2}] resolved | Fixed round 2 bug`,
      ].join("\n"),
    },
  ]);

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });

  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "search_then_close", runSecurityAudit: false }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Search Then Close Task",
    description: "Desc",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
  });
  assert.ok(task);

  // Round 2 of 3: full_re_review active
  setTaskFields(task.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 1,
      findings: [{ id: prev1, source: "code_review", text: "Bug from round 1" }],
    },
  });
  await runReviewer(task.id, projectRoot);
  assert.ok(spawnedCalls[0]!.promptText.includes("Auto-review strategy: full_re_review"));
  const round2Gate = await handleAutoReviewGate({ taskId: task.id, projectRoot });
  assert.ok(round2Gate);
  assert.equal(round2Gate.status, "rework_requested");
  assert.equal(round2Gate.metrics.strategy, "full_re_review");
  assert.equal(round2Gate.metrics.parserMode, "structured");

  // Round 3 of 3: automatically switches to closure_first
  setTaskFields(task.id, {
    reviewIterationCount: 2,
    maxReviewIterations: 3,
    autoReviewState: round2Gate.autoReviewState,
  });
  await runReviewer(task.id, projectRoot);
  assert.ok(spawnedCalls[1]!.promptText.includes("Auto-review strategy: closure_first"));
  assert.ok(spawnedCalls[1]!.promptText.includes("Closure-first rework check (iteration 3)"));
  const round3Gate = await handleAutoReviewGate({ taskId: task.id, projectRoot });
  assert.ok(round3Gate);
  assert.equal(round3Gate.status, "accepted");
  assert.equal(round3Gate.metrics.strategy, "closure_first");
  assert.equal(round3Gate.metrics.parserMode, "structured");
});

test("coordinator rework_requested with auto-queue commit gate disabled keeps autoQueueCommitStatus null through done", async (t) => {
  const findingId = createAutoReviewFindingId("code_review", "Fix missing validation in handler.ts");
  const { project } = setupStageEnv(
    t,
    [
      // 1. Round 1 code review finds a blocking bug -> rework_requested
      {
        type: "ok",
        text: [
          "## Blocking Findings",
          "- Fix missing validation in handler.ts",
          "",
          "## Advisories",
          "- none",
          "",
          "## Previous Findings",
          "- none",
        ].join("\n"),
      },
      // 2. Round 2 implementer rework
      {
        type: "ok",
        text: "Fixed validation in handler.ts",
      },
      // 3. Round 2 code review resolves finding -> accepted -> done
      {
        type: "ok",
        text: [
          "## Blocking Findings",
          "- none",
          "",
          "## Advisories",
          "- none",
          "",
          "## Previous Findings",
          `- [${findingId}] resolved | Verified validation fix`,
        ].join("\n"),
      },
    ],
  );

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "closure_first", runSecurityAudit: false }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Rework must not leave stale pending commit",
    description: "Verify coordinator rework_requested -> done commit status",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    maxReviewIterations: 3,
  });
  assert.ok(task);
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "review", {
    plan: "# Plan\n- [x] Implement handler",
  });

  // First poll: review finds blocker -> rework_requested -> implementing (and auto-runs round 2 -> done or stops at implementing)
  await pollAndProcess();
  let current = findTaskById(task.id)!;
  if (current.status === "implementing") {
    assert.equal(current.autoQueueCommitStatus, null, "rework_requested must not set pending when commit gate is disabled");
    await pollAndProcess();
    current = findTaskById(task.id)!;
  }
  assert.equal(current.status, "done");
  assert.equal(current.autoQueueCommitStatus, null, "done task after rework must not carry stale pending commit status");
  const actions = computePermittedActionsForTask(current);
  assert.ok(actions.includes("approve_done"), `expected approve_done in ${actions.join(",")}`);
  assert.ok(actions.includes("request_changes"));
});

test("coordinator runs auto-commit and git push before done when UI commitMode is commit_and_push even with auto-queue disabled", async (t) => {
  let repoRoot = "";
  let taskIdForTurn = "";
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "aif-handoff-bare-push-"));
  t.after(() => fs.rmSync(bareDir, { recursive: true, force: true }));
  runGit(bareDir, ["init", "--bare"]);

  const { project, spawnedCalls } = setupStageEnv(
    t,
    [
      // 1. Implementer creates a local commit and marks plan [x] during implementation (leaving clean working tree, advanced HEAD!)
      {
        type: "ok",
        text: "Implemented feature and committed locally",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRoot, ".ai-factory"), { recursive: true });
          fs.writeFileSync(path.join(repoRoot, ".ai-factory", "PLAN.md"), "# Plan\n- [x] Add feature\n", "utf8");
          setTaskFields(taskIdForTurn, { plan: "# Plan\n- [x] Add feature" });
          fs.writeFileSync(path.join(repoRoot, "feature.ts"), "export const ok = true;\n", "utf8");
          runGit(repoRoot, ["add", "feature.ts"]);
          runGit(repoRoot, ["commit", "--no-verify", "-m", "feat: add feature"]);
        },
      },
      // 2. Reviewer passes with 0 blockers
      {
        type: "ok",
        text: [
          "## Blocking Findings",
          "- none",
          "",
          "## Advisories",
          "- none",
          "",
          "## Previous Findings",
          "- none",
        ].join("\n"),
      },
      // 3. Auto-commit gate runs push-only prompt and pushes the branch to the local bare origin
      {
        type: "ok",
        text: "Pushed branch to origin",
        onTurn: () => {
          const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
          runGit(repoRoot, ["push", "-u", "origin", branch]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRoot = project.rootPath;
  runGit(repoRoot, ["remote", "add", "origin", bareDir]);

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveReviewSettings: () => ({ reviewStrategy: "closure_first", runSecurityAudit: false }),
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "main",
      branch_prefix: "feature/",
      create_branches: false,
      skip_push_after_commit: false,
      commitMode: "commit_and_push",
    }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "UI Auto Commit And Push",
    description: "Auto commit and push before done",
    autoMode: true,
    skipReview: false,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  taskIdForTurn = task.id;
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan\n- [ ] Add feature",
  });

  await pollAndProcess();
  let current = findTaskById(task.id)!;
  if (current.status === "review") {
    await pollAndProcess();
    current = findTaskById(task.id)!;
  }

  assert.equal(spawnedCalls.length, 3, "all 3 turns (implementer, reviewer, push-only commit) must execute");
  assert.match(spawnedCalls[1]?.promptText ?? "", /review/i, "second turn must be the reviewer stage");
  assert.equal(current.status, "done");
  assert.equal(current.autoQueueCommitStatus, "committed");
  const localHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const remoteHead = runGit(bareDir, ["rev-parse", `refs/heads/${branch}`]);
  assert.equal(current.commitSha, localHead);
  assert.equal(remoteHead, localHead, "bare origin must contain the verified pushed commit");
  const lastSpawnPrompt = spawnedCalls[spawnedCalls.length - 1]?.promptText ?? "";
  assert.match(lastSpawnPrompt, /git push/, "commit_and_push must run git push even when coder already committed locally");
});

test("commit_and_push blocks on missing or rejecting remote, preserves local commit for push-only retry, and succeeds once bare remote accepts push", async (t) => {
  let repoRoot = "";
  let taskIdForTurn = "";
  const rejectingBare = fs.mkdtempSync(path.join(os.tmpdir(), "aif-handoff-bare-reject-"));
  const acceptingBare = fs.mkdtempSync(path.join(os.tmpdir(), "aif-handoff-bare-accept-"));
  const divergedClone = fs.mkdtempSync(path.join(os.tmpdir(), "aif-handoff-diverged-"));
  t.after(() => {
    fs.rmSync(rejectingBare, { recursive: true, force: true });
    fs.rmSync(acceptingBare, { recursive: true, force: true });
    fs.rmSync(divergedClone, { recursive: true, force: true });
  });
  runGit(rejectingBare, ["init", "--bare"]);
  runGit(acceptingBare, ["init", "--bare"]);

  const { project, spawnedCalls } = setupStageEnv(
    t,
    [
      // 1. Implementer commits locally on a repo with NO configured remote
      {
        type: "ok",
        text: "Implemented locally",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRoot, ".ai-factory"), { recursive: true });
          fs.writeFileSync(path.join(repoRoot, ".ai-factory", "PLAN.md"), "# Plan\n- [x] Ship feature\n", "utf8");
          setTaskFields(taskIdForTurn, { plan: "# Plan\n- [x] Ship feature" });
          fs.writeFileSync(path.join(repoRoot, "ship.ts"), "export const shipped = 1;\n", "utf8");
          runGit(repoRoot, ["add", "ship.ts"]);
          runGit(repoRoot, ["commit", "--no-verify", "-m", "feat: ship"]);
        },
      },
      // 2. Push-only attempt 1: agent completes turn reporting missing push destination
      {
        type: "ok",
        text: "git push failed. No configured push destination.",
      },
      // 3. Push-only retry 2: remote rejects non-fast-forward push (agent finishes turn without updating remote)
      {
        type: "ok",
        text: "git push rejected (non-fast-forward)",
        onTurn: () => {
          const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
          let rejected = false;
          try {
            runGit(repoRoot, ["push", "origin", branch]);
          } catch {
            rejected = true;
          }
          assert.equal(rejected, true, "diverged bare remote must reject non-fast-forward push");
        },
      },
      // 4. Push-only retry 3: accepting bare remote succeeds without creating any new commit
      {
        type: "ok",
        text: "Pushed branch to origin",
        onTurn: () => {
          const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
          runGit(repoRoot, ["push", "-u", "origin", branch]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRoot = project.rootPath;

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "main",
      branch_prefix: "feature/",
      create_branches: false,
      skip_push_after_commit: false,
      commitMode: "commit_and_push",
    }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Verify Push Before Done",
    description: "Push verification and push-only retry",
    autoMode: true,
    skipReview: true,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  taskIdForTurn = task.id;
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan\n- [ ] Ship feature",
  });

  // Attempt 1: missing remote -> must block, never reach done, and preserve local commitSha
  await pollAndProcess();
  const localHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const branch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const afterMissingRemote = findTaskById(task.id)!;
  assert.equal(afterMissingRemote.status, "blocked_external");
  assert.equal(afterMissingRemote.autoQueueCommitStatus, "failed");
  assert.equal(afterMissingRemote.commitSha, localHead, "local commitSha must be preserved for push-only retry");
  assert.match(afterMissingRemote.autoQueueCommitError ?? "", /No configured git push remote/i);

  // Prepare rejecting bare remote with an unrelated commit on the same branch name
  runGit(divergedClone, ["init"]);
  runGit(divergedClone, ["config", "user.email", "test@example.com"]);
  runGit(divergedClone, ["config", "user.name", "Test"]);
  runGit(divergedClone, ["checkout", "-B", branch]);
  fs.writeFileSync(path.join(divergedClone, "remote-only.txt"), "conflict\n", "utf8");
  runGit(divergedClone, ["add", "remote-only.txt"]);
  runGit(divergedClone, ["commit", "--no-verify", "-m", "remote diverged commit"]);
  runGit(divergedClone, ["remote", "add", "origin", rejectingBare]);
  runGit(divergedClone, ["push", "origin", branch]);
  runGit(repoRoot, ["remote", "add", "origin", rejectingBare]);

  // Attempt 2: push-only retry against rejecting remote -> still blocked, local commitSha preserved
  await assert.rejects(
    () => ensureAutoQueueTaskCommit({ taskId: task.id, projectRoot: repoRoot }),
    StageManualBlockError,
  );
  const afterRejectedRemote = findTaskById(task.id)!;
  assert.equal(afterRejectedRemote.autoQueueCommitStatus, "failed");
  assert.equal(afterRejectedRemote.commitSha, localHead);
  assert.equal(runGit(repoRoot, ["rev-parse", "HEAD"]), localHead, "push-only retry must not create another commit");
  assert.match(spawnedCalls[2]?.promptText ?? "", /already committed/, "retry must use push-only prompt");

  // Attempt 3: switch origin to clean bare remote -> push-only retry succeeds and verifies remote SHA
  runGit(repoRoot, ["remote", "set-url", "origin", acceptingBare]);
  const outcome = await ensureAutoQueueTaskCommit({ taskId: task.id, projectRoot: repoRoot });
  assert.deepEqual(outcome, { status: "committed", commitSha: localHead });
  const afterAccepted = findTaskById(task.id)!;
  assert.equal(afterAccepted.autoQueueCommitStatus, "committed");
  assert.equal(afterAccepted.commitSha, localHead);
  assert.equal(runGit(acceptingBare, ["rev-parse", `refs/heads/${branch}`]), localHead);
  assert.equal(runGit(repoRoot, ["rev-parse", "HEAD"]), localHead);
  assert.match(spawnedCalls[3]?.promptText ?? "", /already committed/, "retry must stay push-only");
});

test("commit_and_push verifies same-named remote branch when local branch tracks a differently-named upstream", async (t) => {
  let repoRoot = "";
  let taskIdForTurn = "";
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "aif-handoff-bare-mismatched-upstream-"));
  t.after(() => fs.rmSync(bareDir, { recursive: true, force: true }));
  runGit(bareDir, ["init", "--bare"]);

  const { project, spawnedCalls } = setupStageEnv(
    t,
    [
      // 1. Implementer commits locally on `feature/foo` (which tracks `origin/develop`)
      {
        type: "ok",
        text: "Implemented locally on feature/foo",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRoot, ".ai-factory"), { recursive: true });
          fs.writeFileSync(path.join(repoRoot, ".ai-factory", "PLAN.md"), "# Plan\n- [x] Ship gitflow branch\n", "utf8");
          setTaskFields(taskIdForTurn, { plan: "# Plan\n- [x] Ship gitflow branch" });
          fs.writeFileSync(path.join(repoRoot, "gitflow.ts"), "export const gitflow = true;\n", "utf8");
          runGit(repoRoot, ["add", "gitflow.ts"]);
          runGit(repoRoot, ["commit", "--no-verify", "-m", "feat: gitflow commit"]);
        },
      },
      // 2. Push-only commit turn pushes by branch name without rewriting upstream config
      {
        type: "ok",
        text: "Pushed feature/foo to origin",
        onTurn: () => {
          runGit(repoRoot, ["push", "origin", "feature/foo"]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRoot = project.rootPath;
  runGit(repoRoot, ["remote", "add", "origin", bareDir]);
  runGit(repoRoot, ["push", "origin", "HEAD:refs/heads/develop"]);
  runGit(repoRoot, ["fetch", "origin"]);
  runGit(repoRoot, ["checkout", "-b", "feature/foo", "--track", "origin/develop"]);
  assert.equal(runGit(repoRoot, ["config", "--get", "branch.feature/foo.merge"]), "refs/heads/develop");

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "develop",
      branch_prefix: "feature/",
      create_branches: false,
      skip_push_after_commit: false,
      commitMode: "commit_and_push",
    }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Mismatched Upstream Branch Push",
    description: "Verify push when branch tracks differently-named upstream",
    autoMode: true,
    skipReview: true,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  taskIdForTurn = task.id;
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plannerMode: "fast",
    branchName: "feature/foo",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan\n- [ ] Ship gitflow branch",
  });

  await pollAndProcess();
  const current = findTaskById(task.id)!;
  const localHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  assert.equal(spawnedCalls.length, 2);
  assert.equal(current.status, "done", "pushing to refs/heads/feature/foo must pass verification even when tracking origin/develop");
  assert.equal(current.autoQueueCommitStatus, "committed");
  assert.equal(current.commitSha, localHead);
  assert.equal(runGit(bareDir, ["rev-parse", "refs/heads/feature/foo"]), localHead);
  // Upstream config remained unchanged (`origin/develop`), still at older base commit
  assert.equal(runGit(repoRoot, ["config", "--get", "branch.feature/foo.merge"]), "refs/heads/develop");
  assert.notEqual(runGit(bareDir, ["rev-parse", "refs/heads/develop"]), localHead);

  // Verify direct host handler also accepts upstream-configured ref as fallback when pushed there directly
  const verifySameName = await hwaHandlers.hwaVerifyCommitPushed(
    { projectRoot: repoRoot, expectedSha: localHead, branchName: "feature/foo" },
    {} as never,
  );
  assert.equal(verifySameName.ok, true);
  if (verifySameName.ok) {
    assert.equal(verifySameName.value.pushed, true);
    assert.equal(verifySameName.value.remoteBranch, "refs/heads/feature/foo");
  }

  runGit(repoRoot, ["push", "origin", ":refs/heads/feature/foo"]);
  const verifyMissing = await hwaHandlers.hwaVerifyCommitPushed(
    { projectRoot: repoRoot, expectedSha: localHead, branchName: "feature/foo" },
    {} as never,
  );
  assert.equal(verifyMissing.ok, true);
  if (verifyMissing.ok) {
    assert.equal(verifyMissing.value.pushed, false);
    assert.match(verifyMissing.value.reason ?? "", /refs\/heads\/feature\/foo/);
  }

  runGit(repoRoot, ["push", "origin", "HEAD:refs/heads/develop"]);
  const verifyUpstreamFallback = await hwaHandlers.hwaVerifyCommitPushed(
    { projectRoot: repoRoot, expectedSha: localHead, branchName: "feature/foo" },
    {} as never,
  );
  assert.equal(verifyUpstreamFallback.ok, true);
  if (verifyUpstreamFallback.ok) {
    assert.equal(verifyUpstreamFallback.value.pushed, true);
    assert.equal(verifyUpstreamFallback.value.remoteBranch, "refs/heads/develop");
  }
});

test("commitMode=commit rejects dirty-tree commit turn that discards edits without moving HEAD, while still reconciling initially clean commits", async (t) => {
  let repoRoot = "";
  let taskIdForTurn = "";
  const { project } = setupStageEnv(
    t,
    [
      // 1. Implementer makes commit #1, then writes a second tracked edit leaving a dirty tree
      {
        type: "ok",
        text: "Committed first edit and wrote second edit",
        onTurn: () => {
          fs.mkdirSync(path.join(repoRoot, ".ai-factory"), { recursive: true });
          fs.writeFileSync(path.join(repoRoot, ".ai-factory", "PLAN.md"), "# Plan\n- [x] Edit file\n", "utf8");
          setTaskFields(taskIdForTurn, { plan: "# Plan\n- [x] Edit file" });
          fs.writeFileSync(path.join(repoRoot, "tracked.ts"), "export const v = 1;\n", "utf8");
          runGit(repoRoot, ["add", "tracked.ts"]);
          runGit(repoRoot, ["commit", "--no-verify", "-m", "feat: first edit"]);
          fs.writeFileSync(path.join(repoRoot, "tracked.ts"), "export const v = 2;\n", "utf8");
        },
      },
      // 2. Commit turn discards the pending edit instead of committing it (tree becomes clean, HEAD unchanged!)
      {
        type: "ok",
        text: "Restored tracked.ts without committing",
        onTurn: () => {
          runGit(repoRoot, ["checkout", "--", "tracked.ts"]);
        },
      },
    ],
    { gitRepo: true },
  );
  repoRoot = project.rootPath;

  t.after(() => {
    setHandoffRuntimeSettingsResolver(null);
  });
  setHandoffRuntimeSettingsResolver({
    resolveGitOverride: () => ({
      enabled: true,
      base_branch: "main",
      branch_prefix: "feature/",
      create_branches: false,
      skip_push_after_commit: true,
      commitMode: "commit",
    }),
  });

  const task = await createTask({
    projectId: project.id,
    title: "Reject Discarded Dirty Edits",
    description: "Ensure earlier commit cannot mask discarded edits",
    autoMode: true,
    skipReview: true,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(task);
  taskIdForTurn = task.id;
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan\n- [ ] Edit file",
  });

  await pollAndProcess();
  const blocked = findTaskById(task.id)!;
  assert.equal(blocked.status, "blocked_external", "discarding pending diff without advancing HEAD must stop the queue");
  assert.equal(blocked.autoQueueCommitStatus, "failed");
  assert.equal(blocked.commitSha, null);
  assert.match(blocked.autoQueueCommitError ?? "", /did not create exactly one commit/i);

  // Initially clean path still reconciles an already-created commit ahead of baseSha
  const cleanTask = await createTask({
    projectId: project.id,
    title: "Reconcile Initially Clean Commit",
    description: "Clean tree ahead of baseSha reconciles to committed",
    autoMode: true,
    skipReview: true,
    useSubagents: false,
    runPostVerify: false,
  });
  assert.ok(cleanTask);
  handoffTaskExecution({
    taskId: cleanTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: cleanTask.ownershipRevision,
    expectedExecutionOwner: cleanTask.executionOwner,
    expectedStatus: cleanTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  const baseBeforeCleanCommit = runGit(repoRoot, ["rev-parse", "HEAD~1"]);
  const currentCleanHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  setTaskFields(cleanTask.id, {
    autoQueueCommitStatus: "pending",
    autoQueueCommitBaseSha: baseBeforeCleanCommit,
  });
  const cleanOutcome = await ensureAutoQueueTaskCommit({ taskId: cleanTask.id, projectRoot: repoRoot });
  assert.deepEqual(cleanOutcome, { status: "committed", commitSha: currentCleanHead });
});

test("overlapping poll cycles run independent sections/projects concurrently without waiting on each other", async (t) => {
  let markSectionAInFlight!: () => void;
  const sectionAInFlight = new Promise<void>((resolve) => {
    markSectionAInFlight = resolve;
  });
  let releaseSectionA!: () => void;
  const holdSectionA = new Promise<void>((resolve) => {
    releaseSectionA = resolve;
  });

  const { project: sectionA } = setupStageEnv(t, [
    {
      type: "ok",
      text: "Section A implemented",
      waitBeforeComplete: holdSectionA,
      onTurn: () => {
        markSectionAInFlight();
      },
    },
    {
      type: "ok",
      text: "Section B implemented",
    },
  ]);

  const sectionBRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-section-b-"));
  t.after(() => {
    fs.rmSync(sectionBRoot, { recursive: true, force: true });
  });
  const sectionB = createProject({
    name: "Clients · Section B",
    rootPath: sectionBRoot,
  })!;
  bindProject({
    projectId: sectionB.id,
    hostId: "host-local",
    rootPath: sectionBRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_stages",
    bbEnvironmentId: "env_section_b",
  });

  const taskA = (await createTask({
    projectId: sectionA.id,
    title: "Client A rollout",
    description: "Long stage in section A",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: taskA.id,
    executionOwner: "ai",
    expectedOwnershipRevision: taskA.ownershipRevision,
    expectedExecutionOwner: taskA.executionOwner,
    expectedStatus: taskA.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  fs.mkdirSync(path.join(sectionA.rootPath, ".ai-factory"), { recursive: true });
  fs.writeFileSync(path.join(sectionA.rootPath, ".ai-factory", "PLAN.md"), "# Plan A\n- [x] Done A\n", "utf8");
  updateTaskStatus(taskA.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan A\n- [ ] Do A",
  });

  // Start Cycle 1 for Section A (stays in flight inside threads.spawn)
  const cycle1 = pollAndProcess();
  await sectionAInFlight;

  // While Section A is blocked in flight, resume/launch Section B in the same BB project
  const taskB = (await createTask({
    projectId: sectionB.id,
    title: "Client B rollout",
    description: "Parallel stage in section B",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: taskB.id,
    executionOwner: "ai",
    expectedOwnershipRevision: taskB.ownershipRevision,
    expectedExecutionOwner: taskB.executionOwner,
    expectedStatus: taskB.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  fs.mkdirSync(path.join(sectionBRoot, ".ai-factory"), { recursive: true });
  fs.writeFileSync(path.join(sectionBRoot, ".ai-factory", "PLAN.md"), "# Plan B\n- [x] Done B\n", "utf8");
  updateTaskStatus(taskB.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Plan B\n- [ ] Do B",
  });

  // Cycle 2 MUST run Section B immediately to `done` while Section A is still active!
  await pollAndProcess();
  assert.equal(
    findTaskById(taskB.id)?.status,
    "done",
    "Section B must complete in parallel without waiting for Section A",
  );
  assert.equal(findTaskById(taskA.id)?.status, "implementing");

  releaseSectionA();
  await cycle1;
  assert.equal(findTaskById(taskA.id)?.status, "done");
});

test("inactivity_timeout syncs checklist before pausing, and revert counter resets on progress while 2 zero-progress reverts block", async (t) => {
  let repoRoot = "";
  let throwRevertTimeoutOnAssertBranch = false;
  const { project } = setupStageEnv(
    t,
    [
      // Part 1: inactivity_timeout while hanging after checking off Step 1 on disk
      {
        type: "hang",
        onTurn: () => {
          fs.writeFileSync(
            path.join(repoRoot, ".ai-factory", "INACTIVITY.md"),
            "# Inactivity Plan\n- [x] Step 1\n- [ ] Step 2\n",
            "utf8",
          );
        },
      },
      // Part 2: 3 consecutive revert-classified stage timeouts WITH checklist progress -> counter resets each time
      {
        type: "ok",
        text: "Completed Step 1",
        onTurn: () => {
          fs.writeFileSync(
            path.join(repoRoot, ".ai-factory", "PLAN.md"),
            "# Long Plan\n- [x] Step 1\n- [ ] Step 2\n- [ ] Step 3\n",
            "utf8",
          );
        },
      },
      {
        type: "ok",
        text: "Completed Step 2",
        onTurn: () => {
          fs.writeFileSync(
            path.join(repoRoot, ".ai-factory", "PLAN.md"),
            "# Long Plan\n- [x] Step 1\n- [x] Step 2\n- [ ] Step 3\n",
            "utf8",
          );
        },
      },
      {
        type: "ok",
        text: "Completed Step 3",
        onTurn: () => {
          fs.writeFileSync(
            path.join(repoRoot, ".ai-factory", "PLAN.md"),
            "# Long Plan\n- [x] Step 1\n- [x] Step 2\n- [x] Step 3\n",
            "utf8",
          );
        },
      },
      // 4th poll completes cleanly -> done!
      {
        type: "ok",
        text: "All 3 steps complete",
      },
      // Part 3: Stuck task with ZERO progress across 2 revert-classified stage timeouts -> blocked_external
      { type: "ok", text: "No progress 1" },
      { type: "ok", text: "No progress 2" },
    ],
    {
      gitRepo: true,
      onHwaCall: (method) => {
        if (method === "hwaAssertCurrentBranch" && throwRevertTimeoutOnAssertBranch) {
          return {
            ok: false,
            error: {
              type: "error",
              name: "Error",
              message: "Legacy stage timed out",
            },
          };
        }
        return undefined;
      },
    },
  );
  repoRoot = project.rootPath;
  configureHandoffEnv({ AGENT_INACTIVITY_TIMEOUT_MS: 80 });

  fs.mkdirSync(path.join(repoRoot, ".ai-factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".ai-factory", "INACTIVITY.md"),
    "# Inactivity Plan\n- [ ] Step 1\n- [ ] Step 2\n",
    "utf8",
  );

  // 1. inactivity_timeout syncs newly checked PLAN.md checkboxes before pausing (blocked_external)
  const inactivityTask = (await createTask({
    projectId: project.id,
    title: "Inactivity checklist sync",
    description: "Checks Step 1 then hangs past AGENT_INACTIVITY_TIMEOUT_MS",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: inactivityTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: inactivityTask.ownershipRevision,
    expectedExecutionOwner: inactivityTask.executionOwner,
    expectedStatus: inactivityTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(inactivityTask.id, "implementing", {
    plannerMode: "fast",
    planPath: ".ai-factory/INACTIVITY.md",
    plan: "# Inactivity Plan\n- [ ] Step 1\n- [ ] Step 2\n",
  });

  await pollAndProcess();
  const pausedAfterInactivity = findTaskById(inactivityTask.id);
  assert.equal(pausedAfterInactivity?.status, "blocked_external");
  assert.match(
    pausedAfterInactivity?.plan ?? "",
    /- \[x\] Step 1/,
    "inactivity_timeout must sync newly completed PLAN.md checkboxes before pausing",
  );

  // 2. Revert counter resets when checklist items advance across 3 consecutive timeouts
  fs.writeFileSync(
    path.join(repoRoot, ".ai-factory", "PLAN.md"),
    "# Long Plan\n- [ ] Step 1\n- [ ] Step 2\n- [ ] Step 3\n",
    "utf8",
  );

  const progressingTask = (await createTask({
    projectId: project.id,
    title: "Multi-hour progressing migration",
    description: "Makes real checklist progress each round",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: progressingTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: progressingTask.ownershipRevision,
    expectedExecutionOwner: progressingTask.executionOwner,
    expectedStatus: progressingTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(progressingTask.id, "implementing", {
    plannerMode: "fast",
    branchName: "main",
    planPath: ".ai-factory/PLAN.md",
    plan: "# Long Plan\n- [ ] Step 1\n- [ ] Step 2\n- [ ] Step 3\n",
  });

  throwRevertTimeoutOnAssertBranch = true;
  await pollAndProcess();
  assert.equal(findTaskById(progressingTask.id)?.status, "implementing");
  assert.match(findTaskById(progressingTask.id)?.plan ?? "", /- \[x\] Step 1/);

  await pollAndProcess();
  assert.equal(
    findTaskById(progressingTask.id)?.status,
    "implementing",
    "2nd timeout WITH checklist progress must NOT escalate to blocked_external",
  );
  assert.match(findTaskById(progressingTask.id)?.plan ?? "", /- \[x\] Step 2/);

  await pollAndProcess();
  assert.equal(
    findTaskById(progressingTask.id)?.status,
    "implementing",
    "3rd timeout WITH checklist progress must NOT escalate to blocked_external",
  );
  assert.match(findTaskById(progressingTask.id)?.plan ?? "", /- \[x\] Step 3/);

  // 4th poll completes cleanly -> done!
  throwRevertTimeoutOnAssertBranch = false;
  await pollAndProcess();
  assert.equal(findTaskById(progressingTask.id)?.status, "done");

  // 3. Contrast: a genuinely stuck task with ZERO progress across 2 reverts MUST escalate to blocked_external
  fs.writeFileSync(
    path.join(repoRoot, ".ai-factory", "STUCK.md"),
    "# Stuck Plan\n- [ ] Unfinished\n",
    "utf8",
  );
  const stuckTask = (await createTask({
    projectId: project.id,
    title: "Stuck loop task",
    description: "Zero progress",
    autoMode: true,
    useSubagents: false,
    runPostVerify: false,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: stuckTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: stuckTask.ownershipRevision,
    expectedExecutionOwner: stuckTask.executionOwner,
    expectedStatus: stuckTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(stuckTask.id, "implementing", {
    plannerMode: "fast",
    branchName: "main",
    planPath: ".ai-factory/STUCK.md",
    plan: "# Stuck Plan\n- [ ] Unfinished\n",
  });

  throwRevertTimeoutOnAssertBranch = true;
  await pollAndProcess();
  assert.equal(findTaskById(stuckTask.id)?.status, "implementing");
  await pollAndProcess();
  assert.equal(
    findTaskById(stuckTask.id)?.status,
    "blocked_external",
    "2 consecutive timeouts with zero progress must still escalate to blocked_external",
  );
});

test("multi-round Verify -> Fix -> Verify exceeding 60 virtual minutes succeeds with fresh inactivity clocks and still blocks past verifyMaxFixAttempts", async (t) => {
  const MIN = 60 * 1000;
  let nowMs = Date.parse("2026-12-25T00:00:00.000Z");
  const startMs = nowMs;

  const { project, spawnedCalls } = setupStageEnv(
    t,
    [
      // Task 1: Verify #1 (18m) -> Fix #1 (18m) -> Verify #2 (18m) -> Fix #2 (18m) -> Verify #3 (15m) = 87m total
      {
        type: "ok",
        text: BLOCKING_VERIFY,
        onTurn: () => {
          nowMs += 18 * MIN;
        },
      },
      {
        type: "ok",
        text: "Fix round 1 complete",
        onTurn: () => {
          nowMs += 18 * MIN;
        },
      },
      {
        type: "ok",
        text: BLOCKING_VERIFY,
        onTurn: () => {
          nowMs += 18 * MIN;
        },
      },
      {
        type: "ok",
        text: "Fix round 2 complete",
        onTurn: () => {
          nowMs += 18 * MIN;
        },
      },
      {
        type: "ok",
        text: PASSING_VERIFY,
        onTurn: () => {
          nowMs += 15 * MIN;
        },
      },
      // Task 2: exceeds verifyMaxFixAttempts=1 -> StageManualBlockError -> blocked_external
      { type: "ok", text: BLOCKING_VERIFY },
      { type: "ok", text: "Fix attempt 1" },
      { type: "ok", text: BLOCKING_VERIFY },
    ],
    { now: () => nowMs },
  );

  t.after(() => setHandoffRuntimeSettingsResolver(null));
  configureHandoffEnv({
    AGENT_INACTIVITY_TIMEOUT_MS: 20 * MIN,
    AGENT_VERIFY_MAX_FIX_ATTEMPTS: 2,
  });

  const longVerifyTask = (await createTask({
    projectId: project.id,
    title: "87-minute verify remediation loop",
    description: "Exceeds 60m cumulative runtime with <20m per sub-attempt",
    autoMode: true,
    useSubagents: false,
    runPostVerify: true,
    skipReview: true,
  }))!;
  handoffTaskExecution({
    taskId: longVerifyTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: longVerifyTask.ownershipRevision,
    expectedExecutionOwner: longVerifyTask.executionOwner,
    expectedStatus: longVerifyTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(longVerifyTask.id, "verify", {
    plannerMode: "fast",
  });

  await pollAndProcess();
  assert.equal(nowMs - startMs, 87 * MIN, "total virtual duration must be 87 minutes (>60m)");
  assert.equal(
    findTaskById(longVerifyTask.id)?.status,
    "done",
    "87-minute Verify -> Fix -> Verify loop must complete without any 60m outer cutoff",
  );
  assert.equal(spawnedCalls.length, 5);
  assert.ok(spawnedCalls[0]!.promptText.startsWith("/aif-verify"));
  assert.ok(spawnedCalls[1]!.promptText.startsWith("/aif-fix"));
  assert.ok(spawnedCalls[2]!.promptText.startsWith("/aif-verify"));
  assert.ok(spawnedCalls[3]!.promptText.startsWith("/aif-fix"));
  assert.ok(spawnedCalls[4]!.promptText.startsWith("/aif-verify"));

  // Exceeding verifyMaxFixAttempts still blocks cleanly via StageManualBlockError
  setHandoffRuntimeSettingsResolver({
    resolveVerifyMaxFixAttempts: () => 1,
  });
  const limitTask = (await createTask({
    projectId: project.id,
    title: "Exceeds verifyMaxFixAttempts",
    description: "Should block after 1 fix attempt",
    autoMode: true,
    useSubagents: false,
    runPostVerify: true,
    skipReview: false,
  }))!;
  handoffTaskExecution({
    taskId: limitTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: limitTask.ownershipRevision,
    expectedExecutionOwner: limitTask.executionOwner,
    expectedStatus: limitTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(limitTask.id, "verify", {
    plannerMode: "fast",
  });

  await pollAndProcess();
  const blockedLimitTask = findTaskById(limitTask.id);
  assert.equal(blockedLimitTask?.status, "blocked_external");
  assert.equal(blockedLimitTask?.retryAfter, null);
  assert.match(blockedLimitTask?.blockedReason ?? "", /Remediation limit \(1\) reached/);
});

test("partial-remediation guard distinguishes inactivity_timeout in aif-fix/Verify#2 from Verify#1 and owner_stop", async (t) => {
  let ownerStopController: AbortController | null = null;
  const { project, projectRoot } = setupStageEnv(t, [
    // Case 1: inactivity_timeout interrupts aif-fix -> StageManualBlockError ("Verify remediation failed")
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "hang" },
    // Case 2: inactivity_timeout interrupts Verify #2 (fixAttempts > 0) -> StageManualBlockError ("Verification failed after remediation")
    { type: "ok", text: BLOCKING_VERIFY },
    { type: "ok", text: "Applied partial fix" },
    { type: "hang" },
    // Case 3: inactivity_timeout interrupts Verify #1 (fixAttempts === 0, read-only) -> typed timeout (NOT StageManualBlockError)
    { type: "hang" },
    // Case 4: manual owner_stop (bb_stopped) aborts aif-fix -> NOT misclassified as StageManualBlockError
    { type: "ok", text: BLOCKING_VERIFY },
    {
      type: "hang",
      onTurn: () => {
        setTimeout(() => {
          ownerStopController?.abort(new Error("owner_stop"));
        }, 10);
      },
    },
  ]);

  configureHandoffEnv({ AGENT_INACTIVITY_TIMEOUT_MS: 80 });

  // Case 1: inactivity_timeout in aif-fix -> StageManualBlockError -> blocked_external with retryAfter=null
  const fixTimeoutTask = (await createTask({
    projectId: project.id,
    title: "Fix inactivity timeout",
    description: "D",
    autoMode: true,
    useSubagents: false,
    runPostVerify: true,
  }))!;
  handoffTaskExecution({
    taskId: fixTimeoutTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: fixTimeoutTask.ownershipRevision,
    expectedExecutionOwner: fixTimeoutTask.executionOwner,
    expectedStatus: fixTimeoutTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(fixTimeoutTask.id, "verify", { plannerMode: "fast" });

  await pollAndProcess();
  const afterFixTimeout = findTaskById(fixTimeoutTask.id);
  assert.equal(afterFixTimeout?.status, "blocked_external");
  assert.equal(afterFixTimeout?.retryAfter, null);
  assert.match(afterFixTimeout?.blockedReason ?? "", /Verify remediation failed/);

  // Case 2: inactivity_timeout in Verify #2 (fixAttempts > 0) -> StageManualBlockError -> blocked_external with retryAfter=null
  const verify2TimeoutTask = (await createTask({
    projectId: project.id,
    title: "Verify #2 inactivity timeout",
    description: "D",
    autoMode: true,
    useSubagents: false,
    runPostVerify: true,
  }))!;
  handoffTaskExecution({
    taskId: verify2TimeoutTask.id,
    executionOwner: "ai",
    expectedOwnershipRevision: verify2TimeoutTask.ownershipRevision,
    expectedExecutionOwner: verify2TimeoutTask.executionOwner,
    expectedStatus: verify2TimeoutTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(verify2TimeoutTask.id, "verify", { plannerMode: "fast" });

  await pollAndProcess();
  const afterVerify2Timeout = findTaskById(verify2TimeoutTask.id);
  assert.equal(afterVerify2Timeout?.status, "blocked_external");
  assert.equal(afterVerify2Timeout?.retryAfter, null);
  assert.match(afterVerify2Timeout?.blockedReason ?? "", /Verification failed after remediation/);

  // Case 3: inactivity_timeout in Verify #1 (fixAttempts === 0) -> typed timeout, NOT StageManualBlockError
  const verify1TimeoutTask = (await createTask({
    projectId: project.id,
    title: "Verify #1 inactivity timeout",
    description: "D",
    useSubagents: false,
  }))!;
  const verify1Err = await runVerifier(verify1TimeoutTask.id, projectRoot).catch((e: unknown) => e);
  assert.equal(
    verify1Err instanceof StageManualBlockError,
    false,
    "Verify #1 timeout before any fix ran must NOT raise StageManualBlockError",
  );
  assert.ok(verify1Err instanceof RuntimeExecutionError);
  assert.equal(verify1Err.category, "timeout");
  assert.equal(verify1Err.adapterCode, "bb_inactivity_timeout");
  assert.doesNotMatch(verify1Err.message, /Verify remediation failed|Verification failed after remediation/);

  // Case 4: manual owner_stop (bb_stopped) aborts aif-fix -> NOT misclassified as StageManualBlockError
  configureHandoffEnv({ AGENT_INACTIVITY_TIMEOUT_MS: 60_000 });
  const ownerStopTask = (await createTask({
    projectId: project.id,
    title: "Owner stop during aif-fix",
    description: "D",
    useSubagents: false,
  }))!;
  ownerStopController = new AbortController();
  setActiveStageAbortController(ownerStopTask.id, ownerStopController);
  try {
    const stopErr = await runVerifier(ownerStopTask.id, projectRoot).catch((e: unknown) => e);
    assert.equal(
      stopErr instanceof StageManualBlockError,
      false,
      "Manual owner_stop during aif-fix must NOT be misclassified as Verify remediation failed",
    );
    assert.ok(stopErr instanceof RuntimeExecutionError);
    assert.equal(stopErr.adapterCode, "bb_stopped");
  } finally {
    setActiveStageAbortController(ownerStopTask.id, null);
    ownerStopController = null;
  }
});

test("stage heartbeat keeps tasks.lockedUntil and tasks.lastHeartbeatAt fresh across multi-hour execution", async (t) => {
  const MIN = 60 * 1000;
  const { project } = setupStageEnv(t, []);
  const task = (await createTask({
    projectId: project.id,
    title: "Multi-hour heartbeat renewal",
    description: "Verifies lockedUntil and lastHeartbeatAt stay fresh",
    autoMode: true,
    useSubagents: false,
  }))!;
  handoffTaskExecution({
    taskId: task.id,
    executionOwner: "ai",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: task.executionOwner,
    expectedStatus: task.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  updateTaskStatus(task.id, "implementing", { plannerMode: "fast" });

  const t0 = Date.parse("2026-12-25T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
  t.after(() => t.mock.timers.reset());

  configureHandoffEnv({ AGENT_INACTIVITY_TIMEOUT_MS: 20 * MIN });
  const claimed = claimCoordinatorTaskIfEligible({
    taskId: task.id,
    expectedProjectId: project.id,
    expectedStatus: "implementing",
    coordinatorId: COORDINATOR_ID,
    lockDurationMs: 25 * MIN,
  });
  assert.ok(claimed && claimed.stageAttemptId, "task must be claimed by coordinator");

  const initialRow = findTaskById(task.id)!;
  const initialLockedUntilMs = Date.parse(initialRow.lockedUntil!);
  assert.equal(initialLockedUntilMs, t0 + 25 * MIN);

  const heartbeat = withTaskAttempt(
    {
      taskId: task.id,
      attemptId: claimed.stageAttemptId,
      coordinatorId: COORDINATOR_ID,
      ownershipRevision: claimed.ownershipRevision,
    },
    () => startHeartbeat(task.id),
  );
  try {
    // Advance 40 minutes (past the initial 25m lock!) and trigger a heartbeat tick
    t.mock.timers.setTime(t0 + 40 * MIN);
    t.mock.timers.tick(30_000);

    const at40m = findTaskById(task.id)!;
    const now40m = Date.now();
    assert.equal(Date.parse(at40m.lastHeartbeatAt!), now40m);
    assert.equal(
      Date.parse(at40m.lockedUntil!),
      now40m + 25 * MIN,
      "lockedUntil must renew to now + max(inactivityTimeoutMs, 15m) + 5m",
    );
    assert.ok(Date.parse(at40m.lockedUntil!) > initialLockedUntilMs);

    // Raise AGENT_INACTIVITY_TIMEOUT_MS to 45m and advance to T+95m -> lock renews to now + 50m
    configureHandoffEnv({ AGENT_INACTIVITY_TIMEOUT_MS: 45 * MIN });
    t.mock.timers.setTime(t0 + 95 * MIN);
    t.mock.timers.tick(30_000);

    const at95m = findTaskById(task.id)!;
    const now95m = Date.now();
    assert.equal(Date.parse(at95m.lastHeartbeatAt!), now95m);
    assert.equal(
      Date.parse(at95m.lockedUntil!),
      now95m + 50 * MIN,
      "lockedUntil must track live AGENT_INACTIVITY_TIMEOUT_MS + 5m across multi-hour execution",
    );
  } finally {
    clearInterval(heartbeat);
  }
});
