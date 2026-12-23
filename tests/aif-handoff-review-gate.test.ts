import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  createProject,
  createTask,
  findTaskById,
  handoffTaskExecution,
  setTaskFields,
} from "../lib/handoff-core/data/index.ts";
import {
  buildStructuredReviewComments,
  createAutoReviewFindingId,
  formatPreviousFindingsForPrompt,
  normalizeFindingText,
  parseStructuredReviewComments,
  parseStructuredSidecarOutput,
} from "../lib/handoff-core/agent/reviewContract.ts";
import { evaluateReviewCommentsForAutoMode } from "../lib/handoff-core/agent/reviewGate.ts";
import { handleAutoReviewGate } from "../lib/handoff-core/agent/autoReviewHandler.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import type { BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import type { ThreadEventRow } from "../lib/handoff-core/seam/call-journal.ts";
import { configureHandoffEnv, resetHandoffEnv } from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import { createTaskComment, listTaskComments } from "../lib/handoff-core/data/index.ts";
import { runReviewer } from "../lib/handoff-core/agent/subagents/reviewer.ts";
import {
  isTaskEligibleForManualReviewAutoRework,
  readLatestAutoReviewGateSummary,
} from "../src/handoff/handoff-server-bridge.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

type ProviderInfo = Awaited<ReturnType<PluginBbSdk["providers"]["list"]>>[number];
type ProviderModelsResponse = Awaited<ReturnType<PluginBbSdk["providers"]["models"]>>;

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

function setupReviewGateRuntimeEnv(
  t: test.TestContext,
  responses: Array<string>,
) {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-review-gate-"));
  const spawnedCalls: Array<Record<string, unknown>> = [];
  const sendCalls: Array<Record<string, unknown>> = [];
  const childEvents = new Map<string, ThreadEventRow[]>();
  let seqCounter = 0;

  setHandoffLogSink({ debug() {}, info() {}, warn() {}, error() {} });
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  bindProject({
    projectId: "proj-review-gate",
    hostId: "host-local",
    rootPath: tmpRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_rg",
    bbEnvironmentId: "env_rg",
  });

  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });

  const project = createProject({
    name: "Review Gate Test",
    rootPath: tmpRoot,
  });
  assert.ok(project);

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({
        commands: [
          { name: "aif-review", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
          { name: "aif-security-checklist", argumentHint: null, description: null, origin: "project", source: "skill", submitOnSelect: false },
        ],
      }),
    },
    threads: {
      spawn: async (args) => {
        spawnedCalls.push(args as unknown as Record<string, unknown>);
        const idx = ++seqCounter;
        const threadId = `thr_rg_${idx}`;
        const replyText = responses.shift() ?? "SUCCESS";
        const marker = extractMarker(
          (args.input ?? []) as Array<{ type: string; text?: string; visibility?: string }>,
        );
        childEvents.set(threadId, [
          {
            id: `ev_${idx}_1`,
            threadId,
            seq: 1,
            createdAt: 10001,
            scope: { kind: "thread" },
            type: "client/turn/requested",
            data: {
              direction: "outbound",
              requestId: `req_${idx}`,
              initiator: "agent",
              senderThreadId: "thr_parent_rg",
              source: "spawn",
              target: { kind: "thread-start" },
              request: { method: "thread/start", params: {} },
              execution: {
                model: "gpt-5.4",
                reasoningLevel: "medium",
                serviceTier: "default",
                permissionMode: "auto",
                source: "client/thread/start",
              },
              input: marker
                ? [{ type: "text", text: `[aifh-call:${marker}]`, mentions: [], visibility: "agent-only" }]
                : [],
            },
          },
          {
            id: `ev_${idx}_2`,
            threadId,
            seq: 2,
            createdAt: 10002,
            scope: { kind: "turn", turnId: `turn_${idx}` },
            type: "turn/input/accepted",
            data: { clientRequestId: `req_${idx}`, providerThreadId: "prov_rg_1" },
          },
          {
            id: `ev_${idx}_3`,
            threadId,
            seq: 3,
            createdAt: 10003,
            scope: { kind: "turn", turnId: `turn_${idx}` },
            type: "item/completed",
            data: {
              providerThreadId: "prov_rg_1",
              item: { type: "agentMessage", id: `item_${idx}`, text: replyText },
            },
          },
          {
            id: `ev_${idx}_4`,
            threadId,
            seq: 4,
            createdAt: 10004,
            scope: { kind: "turn", turnId: `turn_${idx}` },
            type: "turn/completed",
            data: { status: "completed", providerThreadId: "prov_rg_1" },
          },
        ]);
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
        sendCalls.push(args as unknown as Record<string, unknown>);
        throw new Error("unexpected send in review-gate test");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_rg",
          parentThreadId: "thr_parent_rg",
          environmentId: "env_rg",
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
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_rg",
      parentThreadId: "thr_parent_rg",
      environmentId: "env_rg",
      hostId: "host-local",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({
      providerId: "codex",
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

  return { sqlite, tmpRoot, project, spawnedCalls, sendCalls };
}

// ---------------------------------------------------------------------------
// reviewContract.ts
// ---------------------------------------------------------------------------

test("reviewContract creates stable finding ids and formats previous findings", () => {
  const first = createAutoReviewFindingId("code_review", "Missing   null check");
  const second = createAutoReviewFindingId("code_review", "Missing null check");
  assert.equal(first, second);
  assert.equal(normalizeFindingText("  Missing   null check "), "Missing null check");

  assert.equal(formatPreviousFindingsForPrompt([]), "- none");
  const formatted = formatPreviousFindingsForPrompt(
    [
      { id: "f1", source: "code_review", text: "Fix A" },
      { id: "f2", source: "security_audit", text: "Fix B" },
    ],
    "security_audit",
  );
  assert.equal(formatted, "- [f2] Fix B");
});

test("reviewContract parses structured sidecar output and preserves previous finding source", () => {
  const previousFindings = [
    {
      id: "persisted-1",
      source: "review_gate" as const,
      text: "Tighten regression coverage for retry path",
    },
  ];

  const parsed = parseStructuredSidecarOutput(
    [
      "## Blocking Findings",
      "- Add null guard before accessing runtime metadata",
      "",
      "## Advisories",
      "- none",
      "",
      "## Previous Findings",
      "- [persisted-1] still_blocking | Retry path still lacks regression coverage",
    ].join("\n"),
    "code_review",
    previousFindings,
  );

  assert.ok(parsed);
  assert.deepEqual(parsed.previousFindings, [
    {
      id: "persisted-1",
      source: "review_gate",
      status: "still_blocking",
      note: "Retry path still lacks regression coverage",
      text: "Retry path still lacks regression coverage",
    },
  ]);
  assert.equal(parsed.blockingFindings.length, 1);
  assert.equal(parsed.advisories.length, 0);

  // Missing previous finding ID or missing section returns null
  assert.equal(
    parseStructuredSidecarOutput(
      "## Blocking Findings\n- none\n\n## Advisories\n- none\n\n## Previous Findings\n- none",
      "code_review",
      previousFindings,
    ),
    null,
  );
  assert.equal(
    parseStructuredSidecarOutput("## Blocking Findings\n- none", "code_review"),
    null,
  );
});

test("reviewContract round-trips buildStructuredReviewComments and parseStructuredReviewComments", () => {
  const previousId = createAutoReviewFindingId(
    "code_review",
    "Ensure manual handoff badge is rendered on done tasks",
  );

  const reviewComments = buildStructuredReviewComments({
    strategy: "closure_first",
    iteration: 2,
    codeReview: {
      previousFindings: [
        {
          id: previousId,
          source: "code_review",
          status: "still_blocking",
          note: "Badge is still missing on the kanban card",
          text: "Badge is still missing on the kanban card",
        },
      ],
      blockingFindings: [
        {
          id: createAutoReviewFindingId("code_review", "Add manual review banner to detail view"),
          source: "code_review",
          text: "Add manual review banner to detail view",
        },
      ],
      advisories: [],
    },
    securityAudit: {
      previousFindings: [],
      blockingFindings: [],
      advisories: [
        {
          source: "security_audit",
          text: "Consider masking internal file paths in human-facing comments",
        },
      ],
    },
    rawCodeReview: "structured code review",
    rawSecurityAudit: "structured security audit",
  });

  const parsed = parseStructuredReviewComments(reviewComments);
  assert.ok(parsed);
  assert.equal(parsed.strategy, "closure_first");
  assert.equal(parsed.iteration, 2);
  assert.deepEqual(parsed.previousFindings, [
    {
      id: previousId,
      source: "code_review",
      status: "still_blocking",
      note: "Badge is still missing on the kanban card",
      text: "Badge is still missing on the kanban card",
    },
  ]);
  assert.ok(parsed.blockingFindings.map((f) => f.id).includes(previousId));
  assert.deepEqual(parsed.advisories, [
    {
      source: "security_audit",
      text: "Consider masking internal file paths in human-facing comments",
    },
  ]);

  assert.equal(parseStructuredReviewComments(null), null);
  assert.equal(parseStructuredReviewComments("   "), null);
  assert.equal(
    parseStructuredReviewComments(
      "## Auto Review Metadata\n- Strategy: bogus\n- Review Iteration: 1\n## Previous Findings\n- none\n## Blocking Findings\n- none\n## Advisories\n- none",
    ),
    null,
  );
});

// ---------------------------------------------------------------------------
// reviewGate.ts
// ---------------------------------------------------------------------------

test("evaluateReviewCommentsForAutoMode accepts structured review with no blockers without spawning LLM", async (t) => {
  const { project, spawnedCalls } = setupReviewGateRuntimeEnv(t, []);

  const result = await evaluateReviewCommentsForAutoMode({
    taskId: "rg-no-task-needed",
    projectRoot: project.rootPath,
    strategy: "full_re_review",
    iteration: 1,
    previousFindings: [],
    reviewComments: [
      "## Auto Review Metadata",
      "- Strategy: full_re_review",
      "- Review Iteration: 1",
      "",
      "## Previous Findings",
      "- none",
      "",
      "## Blocking Findings",
      "- none",
      "",
      "## Advisories",
      "- code_review | Looks good",
    ].join("\n"),
  });

  assert.equal(result.status, "success");
  assert.equal(result.autoReviewState, null);
  assert.equal(result.fixesMarkdown, "- none");
  assert.deepEqual(result.blockingFindings, []);
  assert.equal(result.metrics.parserMode, "structured");
  assert.equal(result.metrics.totalBlockingCount, 0);
  assert.equal(spawnedCalls.length, 0);
});

test("evaluateReviewCommentsForAutoMode compares closure_first vs full_re_review for new blockers after rework", async (t) => {
  setupReviewGateRuntimeEnv(t, []);
  const previousId = "prev-1";
  const newId = createAutoReviewFindingId("code_review", "Add manual review badge to done tasks");
  const baseComments = (strategy: "closure_first" | "full_re_review") =>
    [
      "## Auto Review Metadata",
      `- Strategy: ${strategy}`,
      "- Review Iteration: 2",
      "",
      "## Previous Findings",
      `- [${previousId}] code_review | resolved | Banner is now shown in detail view`,
      "",
      "## Blocking Findings",
      `- [${newId}] code_review | Add manual review badge to done tasks`,
      "",
      "## Advisories",
      "- none",
    ].join("\n");

  const closureResult = await evaluateReviewCommentsForAutoMode({
    taskId: "rg-closure",
    projectRoot: "/tmp/rg",
    strategy: "closure_first",
    iteration: 2,
    previousFindings: [
      { id: previousId, source: "code_review", text: "Keep rework banner visible" },
    ],
    reviewComments: baseComments("closure_first"),
  });

  assert.equal(closureResult.status, "manual_review_required");
  if (closureResult.status === "manual_review_required") {
    assert.equal(closureResult.handoffReason, "new_blockers_after_rework");
    assert.equal(closureResult.metrics.stillBlockingCount, 0);
    assert.equal(closureResult.metrics.newBlockingCount, 1);
  }

  const fullReReviewResult = await evaluateReviewCommentsForAutoMode({
    taskId: "rg-full",
    projectRoot: "/tmp/rg",
    strategy: "full_re_review",
    iteration: 2,
    previousFindings: [
      { id: previousId, source: "code_review", text: "Keep rework banner visible" },
    ],
    reviewComments: baseComments("full_re_review"),
  });

  assert.equal(fullReReviewResult.status, "request_changes");
  assert.equal(fullReReviewResult.metrics.strategy, "full_re_review");
  assert.equal(fullReReviewResult.autoReviewState?.findings.length, 1);
});

test("evaluateReviewCommentsForAutoMode legacy fallback handles bullets, SUCCESS, empty response, and malformed rework", async (t) => {
  const { project, spawnedCalls, sendCalls } = setupReviewGateRuntimeEnv(t, [
    "- Fix missing error handling in api.ts\n- Add input validation",
    "SUCCESS",
    "- New blocker discovered during fallback",
    "   ",
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Fallback Task",
    description: "Desc",
  });
  assert.ok(task);
  setTaskFields(task.id, { sessionId: "prior-session-should-not-resume" });

  // 1. First-pass malformed -> bullets -> request_changes in fresh session
  const firstPass = await evaluateReviewCommentsForAutoMode({
    taskId: task.id,
    projectRoot: project.rootPath,
    strategy: "full_re_review",
    iteration: 1,
    previousFindings: [],
    reviewComments: "## Code Review\n\nNeed fixes.",
  });
  assert.equal(firstPass.status, "request_changes");
  assert.equal(firstPass.metrics.parserMode, "fallback");
  assert.equal(firstPass.metrics.newBlockingCount, 2);
  assert.equal(firstPass.autoReviewState?.findings[0]?.source, "review_gate");
  assert.equal(spawnedCalls.length, 1);
  assert.equal(sendCalls.length, 0);

  // 2. First-pass malformed -> SUCCESS -> success
  const passFallback = await evaluateReviewCommentsForAutoMode({
    taskId: task.id,
    projectRoot: project.rootPath,
    strategy: "full_re_review",
    iteration: 1,
    previousFindings: [],
    reviewComments: "legacy unparsed review",
  });
  assert.equal(passFallback.status, "success");
  assert.equal(passFallback.metrics.parserMode, "fallback");
  assert.equal(passFallback.autoReviewState, null);

  // 3. Rework malformed -> manual_review_required (malformed_review_output_fallback)
  const reworkMalformed = await evaluateReviewCommentsForAutoMode({
    taskId: task.id,
    projectRoot: project.rootPath,
    strategy: "closure_first",
    iteration: 2,
    previousFindings: [
      { id: "persisted-1", source: "code_review", text: "Ensure request_changes clears manual flag" },
    ],
    reviewComments: "legacy malformed review text",
  });
  assert.equal(reworkMalformed.status, "manual_review_required");
  if (reworkMalformed.status === "manual_review_required") {
    assert.equal(reworkMalformed.handoffReason, "malformed_review_output_fallback");
    assert.equal(reworkMalformed.metrics.parserMode, "fallback");
    assert.equal(reworkMalformed.metrics.previousBlockingCount, 1);
    assert.equal(reworkMalformed.metrics.stillBlockingCount, 1);
    assert.equal(reworkMalformed.autoReviewState.findings.length, 2);
  }

  // 4. Empty fallback output throws
  await assert.rejects(
    () =>
      evaluateReviewCommentsForAutoMode({
        taskId: task.id,
        projectRoot: project.rootPath,
        strategy: "full_re_review",
        iteration: 1,
        previousFindings: [],
        reviewComments: "legacy malformed review text",
      }),
    /Review auto-check returned empty response/,
  );
});

// ---------------------------------------------------------------------------
// autoReviewHandler.ts
// ---------------------------------------------------------------------------

test("handleAutoReviewGate returns null when autoMode is false or task is human-owned", async (t) => {
  const { project } = setupReviewGateRuntimeEnv(t, []);

  const manualTask = await createTask({
    projectId: project.id,
    title: "Manual Task",
    description: "Desc",
    autoMode: false,
  });
  assert.ok(manualTask);
  assert.equal(
    await handleAutoReviewGate({ taskId: manualTask.id, projectRoot: project.rootPath }),
    null,
  );

  const humanTask = await createTask({
    projectId: project.id,
    title: "Human Owned",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(humanTask);
  handoffTaskExecution({
    taskId: humanTask.id,
    executionOwner: "human",
    expectedOwnershipRevision: humanTask.ownershipRevision,
    expectedExecutionOwner: "ai",
    expectedStatus: humanTask.status,
    actor: { kind: "system", id: "test", displayNameSnapshot: "Test" },
    reason: "test",
  });
  assert.equal(
    await handleAutoReviewGate({ taskId: humanTask.id, projectRoot: project.rootPath }),
    null,
  );
});

test("handleAutoReviewGate handles accepted, rework_requested, and manual_review_required (max_iterations + new_blockers_after_rework + malformed fallback)", async (t) => {
  const { project } = setupReviewGateRuntimeEnv(t, ["- Fallback blocker"]);

  // 1. accepted (leads coordinator to transition review -> done)
  const acceptedTask = await createTask({
    projectId: project.id,
    title: "Accepted",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(acceptedTask);
  setTaskFields(acceptedTask.id, {
    reviewIterationCount: 0,
    maxReviewIterations: 3,
    reviewComments: [
      "## Auto Review Metadata",
      "- Strategy: full_re_review",
      "- Review Iteration: 1",
      "",
      "## Previous Findings",
      "- none",
      "",
      "## Blocking Findings",
      "- none",
      "",
      "## Advisories",
      "- code_review | Clean",
    ].join("\n"),
  });

  const acceptedOutcome = await handleAutoReviewGate({
    taskId: acceptedTask.id,
    projectRoot: project.rootPath,
  });
  assert.ok(acceptedOutcome);
  assert.equal(acceptedOutcome.status, "accepted");
  assert.equal(acceptedOutcome.currentIteration, 1);
  assert.equal(acceptedOutcome.autoReviewState, null);
  const acceptedComments = listTaskComments(acceptedTask.id);
  assert.equal(acceptedComments.length, 1);
  assert.ok(acceptedComments[0]!.message.includes("Outcome: success"));
  assert.ok(acceptedComments[0]!.message.includes("Parser mode: structured"));
  const updatedAccepted = findTaskById(acceptedTask.id);
  assert.ok(updatedAccepted?.agentActivityLog?.includes("auto review gate started"));
  assert.ok(updatedAccepted?.agentActivityLog?.includes("coordinator auto review gate accepted"));

  // 2. rework_requested (leads coordinator to transition review -> implementing)
  const blockerId = createAutoReviewFindingId("code_review", "Fix missing null guard");
  const reworkTask = await createTask({
    projectId: project.id,
    title: "Rework",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(reworkTask);
  setTaskFields(reworkTask.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 4,
    reviewComments: [
      "## Auto Review Metadata",
      "- Strategy: full_re_review",
      "- Review Iteration: 2",
      "",
      "## Previous Findings",
      "- none",
      "",
      "## Blocking Findings",
      `- [${blockerId}] code_review | Fix missing null guard`,
      "",
      "## Advisories",
      "- none",
    ].join("\n"),
  });

  const reworkOutcome = await handleAutoReviewGate({
    taskId: reworkTask.id,
    projectRoot: project.rootPath,
  });
  assert.ok(reworkOutcome);
  assert.equal(reworkOutcome.status, "rework_requested");
  assert.equal(reworkOutcome.currentIteration, 2);
  assert.equal(reworkOutcome.autoReviewState.findings[0]?.id, blockerId);
  assert.ok(listTaskComments(reworkTask.id)[0]!.message.includes("Outcome: request_changes"));

  // 3. manual_review_required due to max_iterations
  const maxIterTask = await createTask({
    projectId: project.id,
    title: "MaxIter",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(maxIterTask);
  setTaskFields(maxIterTask.id, {
    reviewIterationCount: 2,
    maxReviewIterations: 3,
    reviewComments: [
      "## Auto Review Metadata",
      "- Strategy: full_re_review",
      "- Review Iteration: 3",
      "",
      "## Previous Findings",
      "- none",
      "",
      "## Blocking Findings",
      `- [${blockerId}] code_review | Fix missing null guard`,
      "",
      "## Advisories",
      "- none",
    ].join("\n"),
  });

  const maxIterOutcome = await handleAutoReviewGate({
    taskId: maxIterTask.id,
    projectRoot: project.rootPath,
  });
  assert.ok(maxIterOutcome);
  assert.equal(maxIterOutcome.status, "manual_review_required");
  if (maxIterOutcome.status === "manual_review_required") {
    assert.equal(maxIterOutcome.handoffReason, "max_iterations");
    assert.equal(maxIterOutcome.currentIteration, 3);
  }
  assert.ok(listTaskComments(maxIterTask.id)[0]!.message.includes("Handoff reason: max_iterations"));

  // 4. manual_review_required due to new_blockers_after_rework in closure_first
  configureHandoffEnv({ AGENT_AUTO_REVIEW_STRATEGY: "closure_first" });
  const closureTask = await createTask({
    projectId: project.id,
    title: "Closure",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(closureTask);
  const newBlockerId = createAutoReviewFindingId("code_review", "New blocker after rework");
  setTaskFields(closureTask.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 4,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [{ id: "prev-1", source: "code_review", text: "Old blocker" }],
    },
    reviewComments: [
      "## Auto Review Metadata",
      "- Strategy: closure_first",
      "- Review Iteration: 2",
      "",
      "## Previous Findings",
      "- [prev-1] code_review | resolved | Fixed",
      "",
      "## Blocking Findings",
      `- [${newBlockerId}] code_review | New blocker after rework`,
      "",
      "## Advisories",
      "- none",
    ].join("\n"),
  });

  const closureOutcome = await handleAutoReviewGate({
    taskId: closureTask.id,
    projectRoot: project.rootPath,
  });
  assert.ok(closureOutcome);
  assert.equal(closureOutcome.status, "manual_review_required");
  if (closureOutcome.status === "manual_review_required") {
    assert.equal(closureOutcome.handoffReason, "new_blockers_after_rework");
  }
  assert.ok(
    listTaskComments(closureTask.id)[0]!.message.includes(
      "Handoff reason: new_blockers_after_rework",
    ),
  );

  // 5. manual_review_required due to malformed_review_output_fallback
  const malformedTask = await createTask({
    projectId: project.id,
    title: "Malformed",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(malformedTask);
  setTaskFields(malformedTask.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 4,
    autoReviewState: {
      strategy: "closure_first",
      iteration: 1,
      findings: [{ id: "prev-2", source: "code_review", text: "Old blocker" }],
    },
    reviewComments: "unstructured malformed review text",
  });

  const malformedOutcome = await handleAutoReviewGate({
    taskId: malformedTask.id,
    projectRoot: project.rootPath,
  });
  assert.ok(malformedOutcome);
  assert.equal(malformedOutcome.status, "manual_review_required");
  if (malformedOutcome.status === "manual_review_required") {
    assert.equal(malformedOutcome.handoffReason, "malformed_review_output_fallback");
  }
  assert.ok(
    listTaskComments(malformedTask.id)[0]!.message.includes(
      "Handoff reason: malformed_review_output_fallback",
    ),
  );
});

test("parseStructuredReviewComments ignores nested headings inside Raw Code Review, Raw Security Audit, and Verification", async (t) => {
  const { project } = setupReviewGateRuntimeEnv(t, []);
  const task = await createTask({
    projectId: project.id,
    title: "Structured Roundtrip With Raw Headings",
    description: "Desc",
    autoMode: true,
  });
  assert.ok(task);

  const rawCodeReview = [
    "## Blocking Findings",
    "- Export allows invalid XML characters",
    "",
    "## Advisories",
    "- Consider caching parsed rows",
    "",
    "## Previous Findings",
    "- none",
  ].join("\n");
  const rawSecurityAudit = [
    "## Blocking Findings",
    "- CSV import replaces invalid UTF-8 bytes silently",
    "",
    "## Advisories",
    "- none",
    "",
    "## Previous Findings",
    "- none",
  ].join("\n");

  const parsedCode = parseStructuredSidecarOutput(rawCodeReview, "code_review");
  const parsedSec = parseStructuredSidecarOutput(rawSecurityAudit, "security_audit");
  assert.ok(parsedCode);
  assert.ok(parsedSec);

  const combined =
    buildStructuredReviewComments({
      strategy: "closure_first",
      iteration: 1,
      codeReview: parsedCode,
      securityAudit: parsedSec,
      rawCodeReview,
      rawSecurityAudit,
    }) + "\n\n## Verification\n\n## Blocking Findings\n- Verification noise";

  const parsed = parseStructuredReviewComments(combined);
  assert.ok(parsed, "canonical sections must parse even when raw sidecar blocks repeat ## headings");
  assert.equal(parsed.strategy, "closure_first");
  assert.equal(parsed.iteration, 1);
  assert.equal(parsed.blockingFindings.length, 2);
  assert.equal(parsed.advisories.length, 1);
  assert.deepEqual(parsed.previousFindings, []);

  // Structured parsing succeeds without spawning a fallback review-gate call.
  const gate = await evaluateReviewCommentsForAutoMode({
    taskId: task.id,
    projectRoot: project.rootPath,
    reviewComments: combined,
    strategy: "closure_first",
    iteration: 1,
    previousFindings: [],
  });
  assert.equal(gate.status, "request_changes");
  assert.equal(gate.metrics.parserMode, "structured");
  assert.equal(gate.blockingFindings.length, 2);
});

test("parseStructuredSidecarOutput tolerates trailing summary prose, wrapped bullet lines, and horizontal separators without weakening mixed-none validation", () => {
  const securityWithTrailingProse = [
    "## Blocking Findings",
    "- none",
    "",
    "## Advisories",
    "- Consider restricting permissions on deploy logs",
    "  Verified: log folder currently inherits 0755 from runtime root.",
    "- Rotate backup encryption passphrase quarterly",
    "",
    "## Previous Findings",
    "- none",
    "",
    "Итог проверки безопасности: секреты не захардкожены, SQL-инъекций и обхода прав не обнаружено.",
    "Проверены scripts/deploy.sh и docker-compose.yml.",
  ].join("\n");

  const parsed = parseStructuredSidecarOutput(securityWithTrailingProse, "security_audit", []);
  assert.ok(parsed, "trailing summary prose after `- none` in Previous Findings must not break structured parsing");
  assert.deepEqual(parsed.blockingFindings, []);
  assert.equal(parsed.advisories.length, 2);
  assert.ok(parsed.advisories[0]!.text.includes("Verified: log folder currently inherits 0755"));
  assert.deepEqual(parsed.previousFindings, []);

  const withSubheadingSummary = [
    "## Blocking Findings",
    "- none",
    "",
    "## Advisories",
    "- none",
    "",
    "## Previous Findings",
    "- [8ffdd6aad92b] resolved | Active image tag rollback now restores only started services",
    "",
    "### Summary",
    "- All checks passed cleanly",
  ].join("\n");
  const parsedWithSubheading = parseStructuredSidecarOutput(
    withSubheadingSummary,
    "code_review",
    [{ id: "8ffdd6aad92b", source: "code_review", text: "Old tag rollback bug" }],
  );
  assert.ok(parsedWithSubheading);
  assert.equal(parsedWithSubheading.previousFindings[0]?.status, "resolved");

  // Mixed `- none` + real bullet in Blocking Findings must still fail closed
  const invalidMixedNone = [
    "## Blocking Findings",
    "- none",
    "- Secret leaked in env",
    "",
    "## Advisories",
    "- none",
    "",
    "## Previous Findings",
    "- none",
  ].join("\n");
  assert.equal(parseStructuredSidecarOutput(invalidMixedNone, "security_audit", []), null);
});

test("runReviewer independently salvages unstructured zero-history Security output via Review Gate SUCCESS without losing resolved Code Review findings", async (t) => {
  const structuredCodeReview = [
    "## Blocking Findings",
    "- none",
    "",
    "## Advisories",
    "- none",
    "",
    "## Previous Findings",
    "- [8ffdd6aad92b] resolved | Rollback tag cleanup fixed in commit f0fbe4002a",
  ].join("\n");
  const freeformSecurityOutput =
    "Проверил изменения в scripts/deploy.sh: утечек секретов, инъекций и опасных прав доступа нет.";
  // 1st spawn = /aif-review, 2nd spawn = /aif-security-checklist, 3rd spawn = Review Gate salvage -> SUCCESS
  const { sqlite, project, spawnedCalls } = setupReviewGateRuntimeEnv(t, [
    structuredCodeReview,
    freeformSecurityOutput,
    "SUCCESS",
  ]);

  const task = await createTask({
    projectId: project.id,
    title: "Round 6 Convergence",
    description: "Verify independent sidecar salvage",
    autoMode: true,
    useSubagents: false,
  });
  assert.ok(task);
  sqlite.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
  setTaskFields(task.id, {
    reviewIterationCount: 1,
    maxReviewIterations: 3,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 1,
      findings: [
        {
          id: "8ffdd6aad92b",
          source: "code_review",
          text: "Rollback tag cleanup deletes sha12 tags for unstarted services",
        },
      ],
    },
  });

  await runReviewer(task.id, project.rootPath);
  assert.equal(spawnedCalls.length, 3, "only the unstructured security sidecar should trigger 1 salvage call");

  const outcome = await handleAutoReviewGate({
    taskId: task.id,
    projectRoot: project.rootPath,
  });
  assert.ok(outcome);
  assert.equal(outcome.status, "accepted", "task must converge to accepted instead of malformed_review_output_fallback");
  assert.equal(outcome.metrics.parserMode, "structured");
  assert.equal(outcome.metrics.totalBlockingCount, 0);
});

test("isTaskEligibleForManualReviewAutoRework blocks auto-rework on malformed_review_output_fallback and zero-blocker summaries", async (t) => {
  const { sqlite, project } = setupReviewGateRuntimeEnv(t, []);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS aifh_thread_bridge_state (
      parent_thread_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      stop_requested INTEGER NOT NULL DEFAULT 0
    );
  `);
  sqlite
    .prepare("INSERT INTO aifh_thread_bridge_state (parent_thread_id, state, stop_requested) VALUES ('thr_parent_rg', 'active', 0)")
    .run();

  const task = await createTask({
    projectId: project.id,
    title: "Malformed Fallback Eligibility",
    description: "Do not auto-rework parser fallback",
    autoMode: true,
  });
  assert.ok(task);
  const handoff = handoffTaskExecution({
    taskId: task.id,
    executionOwner: "human",
    expectedOwnershipRevision: task.ownershipRevision,
    expectedExecutionOwner: "ai",
    actor: { kind: "system", id: "coordinator", displayNameSnapshot: "Coordinator" },
    reason: "manual_review_required",
  });
  assert.equal(handoff.ok, true);
  sqlite.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
  setTaskFields(task.id, {
    manualReviewRequired: true,
    paused: false,
    autoReviewState: {
      strategy: "full_re_review",
      iteration: 2,
      findings: [{ id: "8ffdd6aad92b", source: "code_review", text: "Resurrected prior finding" }],
    },
  });

  createTaskComment({
    taskId: task.id,
    author: "agent",
    message: [
      "## Auto Review Gate Summary",
      "- Outcome: manual_review_required",
      "- Strategy: full_re_review",
      "- Parser mode: fallback",
      "- Review iteration: 2/3",
      "- Total blocking findings: 1",
      "- Handoff reason: malformed_review_output_fallback",
      "",
      "## Blocking Findings",
      "- [8ffdd6aad92b] (code_review) Resurrected prior finding",
    ].join("\n"),
  });

  const summary = readLatestAutoReviewGateSummary(sqlite, task.id);
  assert.deepEqual(summary, {
    handoffReason: "malformed_review_output_fallback",
    totalBlockingFindings: 1,
  });

  const refreshed = findTaskById(task.id);
  assert.equal(
    isTaskEligibleForManualReviewAutoRework(sqlite, refreshed, "thr_parent_rg", "active"),
    false,
    "malformed_review_output_fallback must NEVER arm automatic rework",
  );

  // Real max_iterations summary with >= 1 blocking finding IS eligible
  createTaskComment({
    taskId: task.id,
    author: "agent",
    message: [
      "## Auto Review Gate Summary",
      "- Outcome: manual_review_required",
      "- Strategy: closure_first",
      "- Parser mode: structured",
      "- Review iteration: 3/3",
      "- Total blocking findings: 1",
      "- Handoff reason: max_iterations",
      "",
      "## Blocking Findings",
      "- [8ffdd6aad92b] (code_review) Genuine unresolved finding",
    ].join("\n"),
  });
  assert.equal(
    isTaskEligibleForManualReviewAutoRework(sqlite, findTaskById(task.id), "thr_parent_rg", "active"),
    true,
    "max_iterations with real open findings remains eligible for auto-rework",
  );
});
