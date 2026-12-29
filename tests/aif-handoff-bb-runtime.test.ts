import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
  createFakePluginHost,
  makeQueueEntry,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_BbHttpError, type PluginBbSdk } from "@get-bb/plugin-sdk";
import { stopOk, threadRuntime } from "./fixtures.ts";
import { COORDINATOR_ID } from "../lib/handoff-core/agent/coordinator.ts";
import {
  claimCoordinatorTaskIfEligible,
  createProject,
  createTask,
  findTaskById,
  releaseTaskClaim,
  updateTaskStatus,
} from "../lib/handoff-core/data/index.ts";
import { setActiveStageAbortController } from "../lib/handoff-core/agent/stageAbort.ts";
import {
  buildHandoffLinkedRunView,
  computePermittedActionsForTask,
  ensureHandoffServerTables,
} from "../src/handoff/handoff-server-bridge.ts";
import { bootstrapRuntimeRegistry } from "../lib/handoff-core/runtime/bootstrap.ts";
import { RuntimeExecutionError } from "../lib/handoff-core/runtime/errors.ts";
import type { RuntimeRegistryLogger } from "../lib/handoff-core/runtime/registry.ts";
import { RuntimeTransport, UsageSource } from "../lib/handoff-core/runtime/types.ts";
import {
  createBbRuntimeAdapter,
  formatHandoffChildTitle,
  mapBbFailureToRuntimeError,
  type BbRuntimeSdk,
} from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import {
  createInitialCallReducerState,
  createRuntimeCall,
  getRuntimeCallById,
  isSuccessfulEnvDirectoryUpdateToolCall,
  listThreadIntakesByParent,
  reduceCallEvents,
  updateRuntimeCall,
  type ThreadEventRow,
} from "../lib/handoff-core/seam/call-journal.ts";
import {
  archiveFinishedHandoffChildren,
  readSdkErrorDetails,
  type ChildArchiverSdk,
} from "../lib/handoff-core/seam/child-archiver.ts";
import { startHandoffCore } from "../lib/handoff-core/seam/engine.ts";
import { configureHandoffEnv, handoffEnvSource, resetHandoffEnv } from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import {
  createHandoffThreadBridge,
  extractHandoffBrief,
  type ThreadBridgeSdk,
} from "../lib/handoff-core/seam/thread-bridge.ts";
import { getDb, unbindDb } from "../lib/handoff-core/shared/db.ts";
import { tasks } from "../lib/handoff-core/shared/schema.ts";
import { resolveSkillFile } from "../src/project/reader.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

type ProviderInfo = Awaited<ReturnType<PluginBbSdk["providers"]["list"]>>[number];
type ProviderModelsResponse = Awaited<ReturnType<PluginBbSdk["providers"]["models"]>>;
type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;

const SILENT_REGISTRY_LOGGER: RuntimeRegistryLogger = {
  debug() {},
  warn() {},
  error() {},
};

function queryMockEvents(
  allEvents: readonly ThreadEventRow[],
  args: {
    afterSeq?: string | number;
    order?: "asc" | "desc";
    limit?: string | number;
    types?: readonly string[];
  },
): ThreadEventRow[] {
  let rows = [...allEvents];
  if (args.types && args.types.length > 0) {
    const allowed = new Set(args.types);
    rows = rows.filter((e) => allowed.has(e.type));
  }
  if (args.afterSeq !== undefined) {
    const after = Number(args.afterSeq);
    rows = rows.filter((e) => e.seq > after);
  }
  rows.sort((a, b) => (args.order === "desc" ? b.seq - a.seq : a.seq - b.seq));
  if (args.limit !== undefined) {
    rows = rows.slice(0, Number(args.limit));
  }
  return rows;
}

function makeProvider(
  id: string,
  overrides: Omit<Partial<ProviderInfo>, "capabilities"> & {
    capabilities?: Partial<ProviderInfo["capabilities"]>;
  } = {},
): ProviderInfo {
  const { capabilities: capOverrides, ...rest } = overrides;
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
      ...(capOverrides ?? {}),
    },
    completedTurnDisplay: "collapse",
    composerActions: rest.composerActions ?? [{ kind: "skills", trigger: "/" }],
    logoUrl: null,
    maintenance: { health: false, installation: false, usage: false },
    ...rest,
  };
}

function makeModelsResponse(
  modelId: string,
  opts?: {
    reasoningEfforts?: string[];
    serviceTiers?: string[];
  },
): ProviderModelsResponse {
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
        defaultReasoningEffort: opts?.reasoningEfforts?.[0] ?? "medium",
        reasoningDiscovery: opts?.reasoningEfforts ? "known" : "unknown",
        supportedReasoningEfforts: (opts?.reasoningEfforts ?? ["medium"]).map((r) => ({
          reasoningEffort: r,
          description: r,
        })),
        ...(opts?.serviceTiers
          ? {
              supportedServiceTiers: opts.serviceTiers.map((t) => ({ id: t, label: t })),
            }
          : {}),
      },
    ],
  };
}

function extractMarkerFromSpawnInput(
  input: Array<{ type: string; text?: string; visibility?: string }>,
): string | null {
  for (const block of input) {
    if (block.visibility === "agent-only" && typeof block.text === "string") {
      const m = /\[aifh-call:(aifh_[a-z0-9]+)\]/.exec(block.text);
      if (m) return m[1]!;
    }
  }
  return null;
}

function evRequested(
  threadId: string,
  seq: number,
  opts: {
    requestId: string;
    marker?: string;
    text?: string;
    retryOfRequestId?: string;
    initiator?: "user" | "agent" | "system";
    source?: "spawn" | "tell";
    systemMessageKind?: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"]["systemMessageKind"];
    systemMessageSubject?: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"]["systemMessageSubject"];
    senderThreadId?: string | null;
    execution?: {
      model: string;
      reasoningLevel: string;
      serviceTier: string;
      permissionMode: "accept-edits" | "auto" | "full";
      source: "client/thread/start" | "client/turn/start";
    };
  },
): ThreadEventRow {
  const input: Extract<ThreadEventRow, { type: "client/turn/requested" }>["data"]["input"] = [];
  if (opts.text !== undefined) {
    input.push({ type: "text", text: opts.text, mentions: [] });
  }
  if (opts.marker) {
    input.push({
      type: "text",
      text: `[aifh-call:${opts.marker}]`,
      mentions: [],
      visibility: "agent-only",
    });
  }
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "thread" },
    type: "client/turn/requested",
    data: {
      direction: "outbound",
      requestId: opts.requestId,
      ...(opts.retryOfRequestId ? { retryOfRequestId: opts.retryOfRequestId } : {}),
      initiator: opts.initiator ?? "agent",
      senderThreadId: opts.senderThreadId === undefined ? "thr_parent" : opts.senderThreadId,
      source: opts.source ?? "spawn",
      ...(opts.systemMessageKind !== undefined ? { systemMessageKind: opts.systemMessageKind } : {}),
      ...(opts.systemMessageSubject !== undefined ? { systemMessageSubject: opts.systemMessageSubject } : {}),
      target: { kind: "thread-start" },
      request: { method: "thread/start", params: {} },
      execution: opts.execution ?? {
        model: "gpt-5.4",
        reasoningLevel: "medium",
        serviceTier: "default",
        permissionMode: "auto",
        source: "client/thread/start",
      },
      input,
    },
  };
}

function evRejected(
  threadId: string,
  seq: number,
  requestId: string,
  reason: string,
  message: string,
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "thread" },
    type: "client/turn/rejected",
    data: { requestId, reason, message },
  };
}

function evAccepted(
  threadId: string,
  seq: number,
  clientRequestId: string,
  turnId: string,
  providerThreadId = "prov_thr_1",
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "turn", turnId },
    type: "turn/input/accepted",
    data: { clientRequestId, providerThreadId },
  };
}

function evTurnStarted(
  threadId: string,
  seq: number,
  turnId: string,
  providerThreadId = "prov_thr_1",
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "turn", turnId },
    type: "turn/started",
    data: { providerThreadId },
  };
}

function evAgentMessage(
  threadId: string,
  seq: number,
  turnId: string,
  text: string,
  opts?: { parentToolCallId?: string; providerThreadId?: string },
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "turn", turnId },
    type: "item/completed",
    data: {
      providerThreadId: opts?.providerThreadId ?? "prov_thr_1",
      item: {
        type: "agentMessage",
        id: `item_${seq}`,
        text,
        ...(opts?.parentToolCallId ? { parentToolCallId: opts.parentToolCallId } : {}),
      },
    },
  };
}

function evToolCallCompleted(
  threadId: string,
  seq: number,
  turnId: string,
  opts: {
    id?: string;
    tool: string;
    server?: string;
    arguments?: Record<string, unknown>;
    result?: unknown;
    status?: "completed" | "failed" | "interrupted" | "pending";
    error?: string;
    parentToolCallId?: string;
    providerThreadId?: string;
  },
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "turn", turnId },
    type: "item/completed",
    data: {
      providerThreadId: opts.providerThreadId ?? "prov_thr_1",
      item: {
        type: "toolCall",
        id: opts.id ?? `tool_${seq}`,
        tool: opts.tool,
        ...(opts.server !== undefined ? { server: opts.server } : {}),
        ...(opts.arguments !== undefined ? { arguments: opts.arguments } : {}),
        ...(opts.result !== undefined ? { result: opts.result } : {}),
        status: opts.status ?? "completed",
        ...(opts.error !== undefined ? { error: opts.error } : {}),
        ...(opts.parentToolCallId !== undefined ? { parentToolCallId: opts.parentToolCallId } : {}),
      },
    },
  };
}

function evTurnCompleted(
  threadId: string,
  seq: number,
  turnId: string,
  status: "completed" | "failed" | "interrupted",
  errorMessage?: string,
  providerThreadId = "prov_thr_1",
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: { kind: "turn", turnId },
    type: "turn/completed",
    data: {
      status,
      providerThreadId,
      ...(errorMessage ? { error: { message: errorMessage } } : {}),
    },
  };
}

function evProviderError(
  threadId: string,
  seq: number,
  turnId: string | null,
  opts: {
    category: NonNullable<Extract<ThreadEventRow, { type: "provider/error" }>["data"]["errorInfo"]>["category"];
    httpStatusCode?: number | null;
    providerCode?: string | null;
    message: string;
    willRetry?: boolean;
  },
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt: 10_000 + seq,
    scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
    type: "provider/error",
    data: {
      providerThreadId: "prov_thr_1",
      message: opts.message,
      ...(opts.willRetry !== undefined ? { willRetry: opts.willRetry } : {}),
      errorInfo: {
        category: opts.category,
        httpStatusCode: opts.httpStatusCode ?? null,
        providerCode: opts.providerCode ?? null,
      },
    },
  };
}

function setupTestEnv(t: test.TestContext) {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-bb-runtime-"));
  const capturedLogs: Array<{ level: string; line: string }> = [];

  setHandoffLogSink({
    debug: (line) => capturedLogs.push({ level: "debug", line }),
    info: (line) => capturedLogs.push({ level: "info", line }),
    warn: (line) => capturedLogs.push({ level: "warn", line }),
    error: (line) => capturedLogs.push({ level: "error", line }),
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({
    name: "Test Project",
    rootPath: tmpRoot,
  });
  assert.ok(project);
  bindProject({
    projectId: project.id,
    hostId: "host_1",
    rootPath: tmpRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_1",
    bbEnvironmentId: "env_1",
  });

  setHandoffHostClient({
    call: async (method, input) => {
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });

  t.after(() => {
    setBbRuntimeAdapterDeps(null);
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    resetHandoffEnv();
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  return { sqlite, tmpRoot, capturedLogs };
}

// ===========================================================================
// BLOCK 1: Providers (codex, claude-code, pi, antigravity-pool, acp-*)
// ===========================================================================

test("Block 1a: registers codex, claude-code, pi, antigravity-pool & dynamic acp-*; resolves native skills vs resolveSkillFile fallback and sets executionInputSources", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  const providers: ProviderInfo[] = [
    makeProvider("codex", {
      composerActions: [{ kind: "skills", trigger: "$" }],
      capabilities: { supportsServiceTier: true, supportsNativeUserQuestion: false },
      serviceTiers: [{ id: "standard", label: "Standard" }],
    }),
    makeProvider("claude-code", {
      composerActions: [{ kind: "skills", trigger: "/" }],
      capabilities: { supportsNativeUserQuestion: true },
    }),
    makeProvider("pi", { composerActions: [] }),
    makeProvider("antigravity-pool", { composerActions: [] }),
    makeProvider("acp-kimi", { composerActions: [] }),
  ];

  const modelsByProvider: Record<string, ProviderModelsResponse> = {
    codex: makeModelsResponse("gpt-5.4", { reasoningEfforts: ["low", "medium", "high"], serviceTiers: ["standard"] }),
    "claude-code": makeModelsResponse("claude-sonnet-4-6", { reasoningEfforts: ["medium", "high"] }),
    pi: makeModelsResponse("pi-default"),
    "antigravity-pool": makeModelsResponse("gemini-3-pro", { reasoningEfforts: ["low", "medium"] }),
    "acp-kimi": makeModelsResponse("kimi-k2"),
  };

  const spawnedCalls: Array<Parameters<BbRuntimeSdk["threads"]["spawn"]>[0]> = [];
  const resolveSkillFileCalls: Array<{ hostId: string; root: string; skill: string }> = [];
  const childEvents = new Map<string, ThreadEventRow[]>();

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => providers,
      models: async (args) => modelsByProvider[args?.providerId ?? "codex"]!,
    },
    projects: {
      commands: async (args) => {
        if (args.provider === "codex" || args.provider === "claude-code") {
          return {
            commands: [
              {
                name: "aif-plan",
                source: "skill",
                origin: "project",
                description: "Plan task",
                argumentHint: null,
                submitOnSelect: false,
              },
            ],
          };
        }
        return { commands: [] };
      },
    },
    threads: {
      spawn: async (args) => {
        const idx = spawnedCalls.length + 1;
        const threadId = `thr_child_${args.providerId}_${idx}`;
        spawnedCalls.push(structuredClone(args));
        const marker = extractMarkerFromSpawnInput(
          args.input as Array<{ type: string; text?: string; visibility?: string }>,
        );
        childEvents.set(threadId, [
          evRequested(threadId, 1, {
            requestId: `req_${idx}`,
            marker: marker ?? undefined,
            execution: {
              model: args.model ?? "gpt-5.4",
              reasoningLevel: args.reasoningLevel ?? "medium",
              serviceTier: args.serviceTier ?? "default",
              permissionMode: "auto",
              source: "client/thread/start",
            },
          }),
          evAccepted(threadId, 2, `req_${idx}`, `turn_${idx}`),
          evAgentMessage(threadId, 3, `turn_${idx}`, `Result from ${args.providerId}`),
          evTurnCompleted(threadId, 4, `turn_${idx}`, "completed"),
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
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_1",
          environmentId: "env_1",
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

  let activeSelection: {
    providerId: string;
    model: string;
    reasoningLevel?: string;
    serviceTier?: string;
  } = { providerId: "codex", model: "gpt-5.4", reasoningLevel: "high", serviceTier: "standard" };

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_1",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => activeSelection,
    resolveSkillFile: async (input) => {
      resolveSkillFileCalls.push(input);
      return {
        path: ".ai-factory/skills/aif-plan/SKILL.md",
        content: "# Skill fallback instructions for aif-plan",
      };
    },
  });

  const registry = await bootstrapRuntimeRegistry({ logger: SILENT_REGISTRY_LOGGER });
  assert.ok(registry.hasRuntime("codex"));
  assert.ok(registry.hasRuntime("claude-code"));
  assert.ok(registry.hasRuntime("pi"));
  assert.ok(registry.hasRuntime("antigravity-pool"));
  assert.ok(registry.hasRuntime("acp-kimi"), "dynamic acp-* provider must be registered");

  // 1. Codex: native $aif-plan mention, no resolveSkillFile, executionInputSources explicit
  const codexRes = await registry.resolveRuntime("codex").run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectId: "bb_proj_1",
    projectRoot: tmpRoot,
    workflowKind: "planner",
    prompt: "/aif-plan build auth",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_p1" },
  });
  assert.equal(codexRes.outputText, "Result from codex");
  assert.equal(resolveSkillFileCalls.length, 0);
  const codexSpawn = spawnedCalls.at(-1)!;
  assert.deepEqual(codexSpawn.executionInputSources, {
    providerId: "explicit",
    model: "explicit",
    reasoningLevel: "explicit",
    serviceTier: "explicit",
    permissionMode: "explicit",
  });
  const codexVisible = (codexSpawn.input ?? [])[0] as { type: string; text: string; mentions: Array<Record<string, unknown>> };
  assert.ok(codexVisible.text.startsWith("$aif-plan "));
  assert.equal(codexVisible.mentions.length, 1);
  assert.equal((codexVisible.mentions[0]!.resource as { trigger: string }).trigger, "$");

  // 2. Claude Code: native /aif-plan mention
  activeSelection = { providerId: "claude-code", model: "claude-sonnet-4-6", reasoningLevel: "medium" };
  const claudeRes = await registry.resolveRuntime("claude-code").run({
    runtimeId: "claude-code",
    providerId: "claude-code",
    transport: RuntimeTransport.SDK,
    projectId: "bb_proj_1",
    projectRoot: tmpRoot,
    workflowKind: "planner",
    prompt: "/aif-plan build auth",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_p2" },
  });
  assert.equal(claudeRes.outputText, "Result from claude-code");
  assert.equal(resolveSkillFileCalls.length, 0);
  const claudeVisible = (spawnedCalls.at(-1)!.input ?? [])[0] as { text: string; mentions: Array<Record<string, unknown>> };
  assert.ok(claudeVisible.text.startsWith("/aif-plan "));
  assert.equal(claudeVisible.mentions.length, 1);

  // 3. pi, antigravity-pool, acp-kimi: not in projects.commands -> resolveSkillFile fallback in agent-only
  for (const [providerId, model] of [
    ["pi", "pi-default"],
    ["antigravity-pool", "gemini-3-pro"],
    ["acp-kimi", "kimi-k2"],
  ] as const) {
    activeSelection = { providerId, model };
    const res = await registry.resolveRuntime(providerId).run({
      runtimeId: providerId,
      providerId,
      transport: RuntimeTransport.SDK,
      projectId: "bb_proj_1",
      projectRoot: tmpRoot,
      workflowKind: "planner",
      prompt: "/aif-plan build auth",
      usageContext: { source: UsageSource.SUBAGENT, taskId: `task_${providerId}` },
    });
    assert.equal(res.outputText, `Result from ${providerId}`);
    const spawn = spawnedCalls.at(-1)!;
    assert.equal(spawn.providerId, providerId);
    assert.equal(spawn.executionInputSources?.providerId, "explicit");
    assert.equal(spawn.executionInputSources?.model, "explicit");
    const visible = (spawn.input ?? [])[0] as { mentions: unknown[] };
    assert.equal(visible.mentions.length, 0);
    const agentOnly = (spawn.input ?? [])[1] as { visibility?: string; text: string };
    assert.equal(agentOnly.visibility, "agent-only");
    assert.ok(agentOnly.text.includes("Skill contract fallback (aif-plan from .ai-factory/skills/aif-plan/SKILL.md"));
    assert.ok(agentOnly.text.includes("# Skill fallback instructions for aif-plan"));
    assert.ok(!agentOnly.text.includes("bb-bridge:AskUserQuestion"), "child worker must never receive AskUserQuestion hint");
  }
  assert.equal(resolveSkillFileCalls.length, 3);
});

test("Block 1b: rejects unsupported reasoningLevel, serviceTier, or missing provider BEFORE spawn (never falls back to codex)", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  let spawnCalls = 0;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [
        makeProvider("antigravity-pool", {
          capabilities: { supportsServiceTier: false },
        }),
      ],
      models: async () =>
        makeModelsResponse("gemini-3-pro", {
          reasoningEfforts: ["low", "medium"],
          serviceTiers: ["standard"],
        }),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async () => {
        spawnCalls += 1;
        throw new Error("spawn must never be called on pre-dispatch validation failure");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async () => makeThreadResponse({ id: "thr_x" }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  let selection: { providerId: string; model?: string; reasoningLevel?: string; serviceTier?: string } = {
    providerId: "antigravity-pool",
    model: "gemini-3-pro",
    reasoningLevel: "xhigh",
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_1",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => selection,
  });

  // 1. Unsupported reasoningLevel
  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "antigravity-pool",
        providerId: "antigravity-pool",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "planner",
        prompt: "Plan work",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "t_err_1" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError && err.adapterCode === "bb_unsupported_reasoning_level",
  );
  assert.equal(spawnCalls, 0);

  // 2. Unsupported serviceTier
  selection = {
    providerId: "antigravity-pool",
    model: "gemini-3-pro",
    serviceTier: "flex",
  };
  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "antigravity-pool",
        providerId: "antigravity-pool",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "planner",
        prompt: "Plan work",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "t_err_2" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError && err.adapterCode === "bb_unsupported_service_tier",
  );
  assert.equal(spawnCalls, 0);

  // 3. Unregistered acp-* provider -> no fallback to codex
  selection = {
    providerId: "acp-missing",
    model: "missing-model",
  };
  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "acp-missing",
        providerId: "acp-missing",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "planner",
        prompt: "Plan work",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "t_err_3" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError &&
      err.category === "model_not_found" &&
      err.adapterCode === "bb_provider_not_found",
  );
  assert.equal(spawnCalls, 0);

  // 4. Missing skill in both projects.commands and resolveSkillFile
  selection = {
    providerId: "antigravity-pool",
    model: "gemini-3-pro",
  };
  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "antigravity-pool",
        providerId: "antigravity-pool",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "planner",
        prompt: "/aif-plan missing skill",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "t_err_4" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError && err.adapterCode === "bb_skill_not_found",
  );
  assert.equal(spawnCalls, 0);
});

test("Block 1c: threadBridge.instructions emits bb-bridge:AskUserQuestion ONLY in parent pre-task explore when supportsNativeUserQuestion === false", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const fake = createFakePluginHost({
    pluginId: "aif-chat",
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            environmentId: "env_1",
            providerId: "codex",
            status: "idle",
          }),
        list: async () => [],
        stop: async () => ({ ok: true as const }),
        events: { list: async () => [] },
        queuedMessages: { list: async () => [] },
      },
      environments: {
        get: async () =>
          ({
            id: "env_1",
            projectId: "bb_proj_1",
            hostId: "host_1",
            path: tmpRoot,
            status: "ready",
            lifecycle: { phase: "active" },
          }) as never,
      },
    },
  });
  t.after(() => fake.harness.lifecycle.dispose());

  const bridge = createHandoffThreadBridge({
    sqlite,
    sdk: fake.bb.sdk as unknown as ThreadBridgeSdk,
  });

  await bridge.enable({
    threadId: "thr_parent_ask",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
    providerId: "codex",
  });

  const nonNative = bridge.instructions("thr_parent_ask", {
    providerId: "codex",
    supportsNativeUserQuestion: false,
    nativeGrilling: false,
  });
  assert.ok(nonNative.includes("bb-bridge:AskUserQuestion"));
  assert.ok(nonNative.includes("$aif-explore --grilling"));

  const native = bridge.instructions("thr_parent_ask", {
    providerId: "claude-code",
    supportsNativeUserQuestion: true,
    nativeGrilling: true,
  });
  assert.ok(!native.includes("bb-bridge:AskUserQuestion"));
  assert.ok(native.includes("/aif-explore --grilling"));

  // Once task is created (explore: false), no bb-bridge:AskUserQuestion even if supportsNativeUserQuestion === false
  await bridge.enable({
    threadId: "thr_parent_direct",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
    providerId: "codex",
  });
  const direct = bridge.instructions("thr_parent_direct", {
    providerId: "codex",
    supportsNativeUserQuestion: false,
  });
  assert.ok(!direct.includes("bb-bridge:AskUserQuestion"));
});

// ===========================================================================
// BLOCK 2: provider-retry (rejected A -> retry B; failed T1 -> queued retry -> B/T2)
// ===========================================================================

test("Block 2a: provider-retry requested A -> rejected A -> requested B(retryOf=A) -> accepted B/T2 -> completed T2 in reducer, BbRuntimeAdapter, and parent ensureIntake", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // 1. Pure reducer verification
  const marker = "aifh_retry_case_1";
  const childEvents: ThreadEventRow[] = [
    evRequested("thr_c1", 1, { requestId: "req_A", marker, text: "Run task" }),
    evRejected("thr_c1", 2, "req_A", "rate_limit", "429 temporary"),
    evRequested("thr_c1", 3, {
      requestId: "req_B",
      retryOfRequestId: "req_A",
      text: "Run task",
    }),
    evAccepted("thr_c1", 4, "req_B", "turn_2"),
    evTurnStarted("thr_c1", 5, "turn_2"),
    evAgentMessage("thr_c1", 6, "turn_2", "Completed via B/T2"),
    evTurnCompleted("thr_c1", 7, "turn_2", "completed"),
  ];
  const reduced = reduceCallEvents(createInitialCallReducerState({ marker }), childEvents);
  assert.equal(reduced.rootRequestId, "req_A");
  assert.equal(reduced.requestGraph.req_B, "req_A");
  assert.deepEqual(reduced.rejectedRequestIds, ["req_A"]);
  assert.equal(reduced.finalResultTurnId, "turn_2");
  assert.equal(reduced.finalResultText, "Completed via B/T2");

  // 2. End-to-end BbRuntimeAdapter verification (event pages delivered incrementally)
  let spawnCount = 0;
  let pollStep = 0;
  const adapterSdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        spawnCount += 1;
        return makeThreadResponse({
          id: "thr_child_retry_1",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("send must not be called");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_retry",
          environmentId: "env_1",
          status: pollStep < 2 ? "error" : "idle",
          runtime: threadRuntime(pollStep < 2 ? "error" : "idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollStep += 1;
          const after = Number(afterSeq ?? "0");
          const callRow = sqlite
            .prepare("SELECT marker FROM aifh_runtime_calls WHERE bb_thread_id = ?")
            .get(threadId) as { marker: string } | undefined;
          const m = callRow?.marker ?? "";
          if (pollStep === 1) {
            return [
              evRequested(threadId, 1, { requestId: "req_A", marker: m, text: "Run task" }),
              evRejected(threadId, 2, "req_A", "rate_limit", "429 temporary"),
            ].filter((e) => e.seq > after);
          }
          return [
            evRequested(threadId, 1, { requestId: "req_A", marker: m, text: "Run task" }),
            evRejected(threadId, 2, "req_A", "rate_limit", "429 temporary"),
            evRequested(threadId, 3, {
              requestId: "req_B",
              retryOfRequestId: "req_A",
              text: "Run task",
            }),
            evAccepted(threadId, 4, "req_B", "turn_2"),
            evAgentMessage(threadId, 5, "turn_2", "Adapter result T2"),
            evTurnCompleted(threadId, 6, "turn_2", "completed"),
          ].filter((e) => e.seq > after);
        },
      },
      queuedMessages: {
        list: async () =>
          pollStep <= 1
            ? [
                makeQueueEntry({
                  id: "q_retry_1",
                  threadId: "thr_child_retry_1",
                  state: "waiting",
                  payload: {
                    kind: "retry",
                    attempt: 1,
                    reason: "rate-limit",
                    retryOfTurnRequestId: "req_A",
                  },
                }),
              ]
            : [],
      },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk: adapterSdk,
    sqlite,
    pollIntervalMs: 5,
    retryDecisionGraceMs: 50,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_retry",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  const adapterRes = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "planner",
    prompt: "Run task",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_retry_a" },
  });
  assert.equal(adapterRes.outputText, "Adapter result T2");
  assert.equal(spawnCount, 1);

  // 3. Parent thread ensureIntake: requested A (user) -> rejected A -> requested B(retryOf=A) -> accepted B/T2
  const parentEvents: ThreadEventRow[] = [];

  const bridgeSdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: "env_1",
          providerId: "codex",
          status: "idle",
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: {
        list: async (args) => queryMockEvents(parentEvents, args),
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async () =>
        ({
          id: "env_1",
          projectId: "bb_proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          lifecycle: { phase: "active" },
        }) as never,
    },
  };

  const bridge = createHandoffThreadBridge({ sqlite, sdk: bridgeSdk });
  await bridge.enable({
    threadId: "thr_parent_intake",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });

  parentEvents.push(
    evRequested("thr_parent_intake", 1, {
      requestId: "req_user_A",
      initiator: "user",
      senderThreadId: null,
      text: "Implement OAuth login",
    }),
    evRejected("thr_parent_intake", 2, "req_user_A", "overloaded", "Try again"),
    evRequested("thr_parent_intake", 3, {
      requestId: "req_retry_B",
      retryOfRequestId: "req_user_A",
      initiator: "system",
      senderThreadId: null,
      text: "Implement OAuth login",
    }),
    evAccepted("thr_parent_intake", 4, "req_retry_B", "turn_parent_2"),
  );

  const view1 = await bridge.ensureIntake("thr_parent_intake");
  assert.equal(view1.mode, "active");
  assert.equal(view1.rootRequestId, "req_user_A", "intake must be keyed by root request A, not retry B");
  assert.ok(view1.taskId);
  assert.equal(findTaskById(view1.taskId)?.status, "planning");

  // Re-running ensureIntake must remain idempotent (only 1 intake / 1 task)
  const view2 = await bridge.ensureIntake("thr_parent_intake");
  assert.equal(view2.taskId, view1.taskId);
  assert.equal(listThreadIntakesByParent(sqlite, "thr_parent_intake").length, 1);
});

test("Block 2b: provider-retry accepted A/T1 -> failed T1 -> queued retry -> B(retryOf=A) -> accepted B/T2 -> completed T2", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  let spawnCount = 0;
  let phase = 0;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("claude-code")],
      models: async () => makeModelsResponse("claude-sonnet-4-6"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    plugins: {
      callRpc: async <TOutput>({ method }: { method: string }): Promise<TOutput> => {
        if (method === "decision.get") {
          return { requestId: "req_A", willRetry: true, sendAt: Date.now() + 20 } as TOutput;
        }
        return {} as TOutput;
      },
    },
    threads: {
      spawn: async (args) => {
        spawnCount += 1;
        return makeThreadResponse({
          id: "thr_child_t1_t2",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_2b",
          environmentId: "env_1",
          status: phase < 2 ? "error" : "idle",
          runtime: threadRuntime(phase < 2 ? "error" : "idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          phase += 1;
          const after = Number(afterSeq ?? "0");
          const callRow = sqlite
            .prepare("SELECT marker FROM aifh_runtime_calls WHERE bb_thread_id = ?")
            .get(threadId) as { marker: string } | undefined;
          const m = callRow?.marker ?? "";

          const baseEvents: ThreadEventRow[] = [
            evRequested(threadId, 1, {
              requestId: "req_A",
              marker: m,
              text: "Original prompt",
              execution: {
                model: "claude-sonnet-4-6",
                reasoningLevel: "medium",
                serviceTier: "default",
                permissionMode: "auto",
                source: "client/thread/start",
              },
            }),
            evAccepted(threadId, 2, "req_A", "turn_1"),
            evTurnStarted(threadId, 3, "turn_1"),
            evAgentMessage(threadId, 4, "turn_1", "Partial broken T1 output"),
            evProviderError(threadId, 5, "turn_1", {
              category: "overloaded",
              httpStatusCode: 529,
              message: "Overloaded",
              willRetry: true,
            }),
            evTurnCompleted(threadId, 6, "turn_1", "failed", "Overloaded"),
          ];

          if (phase >= 3) {
            baseEvents.push(
              evRequested(threadId, 7, {
                requestId: "req_B",
                retryOfRequestId: "req_A",
                text: "Retried prompt with updated context",
                execution: {
                  model: "claude-sonnet-4-6",
                  reasoningLevel: "medium",
                  serviceTier: "default",
                  permissionMode: "auto",
                  source: "client/thread/start",
                },
              }),
              evAccepted(threadId, 8, "req_B", "turn_2"),
              evTurnStarted(threadId, 9, "turn_2"),
              evAgentMessage(threadId, 10, "turn_2", "Clean T2 output"),
              evTurnCompleted(threadId, 11, "turn_2", "completed"),
            );
          }

          return baseEvents.filter((e) => e.seq > after);
        },
      },
      queuedMessages: {
        list: async () =>
          phase < 3
            ? [
                makeQueueEntry({
                  id: "q_retry_t1",
                  threadId: "thr_child_t1_t2",
                  state: "waiting",
                  payload: {
                    kind: "retry",
                    attempt: 1,
                    reason: "overloaded",
                    retryOfTurnRequestId: "req_A",
                  },
                }),
              ]
            : [],
      },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    retryDecisionWaitMs: 5_000,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_2b",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-sonnet-4-6" }),
  });

  const res = await adapter.run({
    runtimeId: "claude-code",
    providerId: "claude-code",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement feature",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_2b" },
  });

  assert.equal(spawnCount, 1);
  assert.equal(res.outputText, "Clean T2 output");
});

// ===========================================================================
// BLOCK 3: Confirmable Stop (HTTP 500, waiting-for-host, eventual settle)
// ===========================================================================

test("Block 3: Stop keeps stop_pending/stopping on HTTP 500 and on status=idle + displayStatus=waiting-for-host, then settles when both become idle", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // Part A: BbRuntimeAdapter confirmStopProtocol on HTTP 500
  let stopBehavior: "500" | "waiting-for-host" | "idle" = "500";
  const abortController = new AbortController();

  const adapterSdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        setTimeout(() => abortController.abort(new Error("owner_stop")), 15);
        return makeThreadResponse({
          id: "thr_stop_1",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime(stopBehavior === "waiting-for-host" ? "waiting-for-host" : "idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => {
        if (stopBehavior === "500") {
          const err = new Error("Internal Server Error") as Error & { status: number };
          err.status = 500;
          throw err;
        }
        return stopOk("stopping", "in-progress");
      },
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk: adapterSdk,
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 40,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Long running task",
        execution: { abortController },
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_1" },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stop_pending",
  );

  const callRow500 = sqlite
    .prepare("SELECT call_id FROM aifh_runtime_calls WHERE bb_thread_id = ?")
    .get("thr_stop_1") as { call_id: string };
  assert.equal(getRuntimeCallById(sqlite, callRow500.call_id)?.state, "stop_pending");

  // Part B: waiting-for-host keeps barrier in BbRuntimeAdapter even when threads.stop returns 200
  stopBehavior = "waiting-for-host";
  const abortController2 = new AbortController();
  const adapter2 = createBbRuntimeAdapter({
    sdk: {
      ...adapterSdk,
      threads: {
        ...adapterSdk.threads,
        spawn: async (args) => {
          setTimeout(() => abortController2.abort(new Error("owner_stop")), 15);
          return makeThreadResponse({
            id: "thr_stop_2",
            projectId: args.projectId,
            parentThreadId: args.parentThreadId ?? null,
            environmentId: "env_1",
            providerId: args.providerId,
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
      },
    },
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 40,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop_2",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  await assert.rejects(
    () =>
      adapter2.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "verifier",
        prompt: "Verify task",
        execution: { abortController: abortController2 },
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_2" },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stop_pending",
  );

  // Part C: threadBridge.stop & engine.reconcileNow() end-to-end
  let bridgeStopState: "500" | "waiting-for-host" | "idle" = "500";
  const bridgeParentEvents: ThreadEventRow[] = [];
  const engineSdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: adapterSdk.providers,
    projects: adapterSdk.projects,
    threads: {
      spawn: adapterSdk.threads.spawn,
      send: adapterSdk.threads.send,
      archive: async () => ({ archivedCount: 1, threadIds: [] } as never),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_bridge_stop",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime(bridgeStopState === "waiting-for-host" ? "waiting-for-host" : "idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => {
        if (bridgeStopState === "500") {
          const err = new Error("500 from server") as Error & { status: number };
          err.status = 500;
          throw err;
        }
        return stopOk("stopping", "in-progress");
      },
      events: {
        list: async (args) => {
          if (args.threadId !== "thr_parent_bridge_stop") return [];
          return queryMockEvents(bridgeParentEvents, args);
        },
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async () =>
        ({
          id: "env_1",
          projectId: "bb_proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          lifecycle: { phase: "active" },
        }) as never,
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk: engineSdk,
    autoStart: false,
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await engine.stop();
  });

  await engine.threadBridge.enable({
    threadId: "thr_parent_bridge_stop",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });
  bridgeParentEvents.push(
    evRequested("thr_parent_bridge_stop", 1, {
      requestId: "req_owner_stop",
      initiator: "user",
      senderThreadId: null,
      text: "Implement module",
    }),
    evAccepted("thr_parent_bridge_stop", 2, "req_owner_stop", "turn_owner_stop"),
  );
  const activeView = await engine.threadBridge.ensureIntake("thr_parent_bridge_stop");
  assert.ok(activeView.taskId);

  const runningCall = createRuntimeCall(sqlite, {
    taskId: activeView.taskId,
    stageAttemptId: "attempt_stop_1",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_child_bridge_stop",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_bridge_stop",
    state: "running",
  });

  // 1. Stop with HTTP 500 -> stays stopping / stop_pending
  const view500 = await engine.threadBridge.stop("thr_parent_bridge_stop");
  assert.equal(view500.mode, "stopping");
  assert.equal(getRuntimeCallById(sqlite, runningCall.callId)?.state, "stop_pending");
  assert.equal(findTaskById(activeView.taskId)?.paused, true);

  // 2. Stop with status=idle + displayStatus=waiting-for-host -> STILL stopping / stop_pending
  bridgeStopState = "waiting-for-host";
  const viewWaiting = await engine.threadBridge.stop("thr_parent_bridge_stop");
  assert.equal(viewWaiting.mode, "stopping");
  assert.equal(getRuntimeCallById(sqlite, runningCall.callId)?.state, "stop_pending");

  const pendingSummary = await engine.reconcileNow();
  assert.ok(pendingSummary.pendingStops >= 1);
  assert.equal(getRuntimeCallById(sqlite, runningCall.callId)?.state, "stop_pending");
  assert.equal(engine.threadBridge.view("thr_parent_bridge_stop").mode, "stopping");

  // 3. Both status and displayStatus become idle -> reconcileNow completes stop to stopped/cancelled
  bridgeStopState = "idle";
  const reconcileSummary = await engine.reconcileNow();
  assert.equal(reconcileSummary.confirmedStops, 3);
  assert.equal(reconcileSummary.pendingStops, 0);
  assert.equal(getRuntimeCallById(sqlite, runningCall.callId)?.state, "cancelled");
  assert.equal(engine.threadBridge.view("thr_parent_bridge_stop").mode, "stopped");
});

// ===========================================================================
// BLOCK 4: Crash-recovery (reconcileInFlightCalls without duplicate spawn)
// ===========================================================================

test("Block 4: crash-recovery reconciles running and dispatch_unknown calls before pollAndProcess with 0 duplicate threads.spawn", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  let spawnCalls = 0;

  // Create initial task & bridge records before simulated crash
  const bootstrapEvents = new Map<string, ThreadEventRow[]>();
  const bootstrapBridge = createHandoffThreadBridge({
    sqlite,
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            environmentId: "env_1",
            status: "idle",
          }),
        list: async () => [],
        stop: async () => stopOk(),
        events: {
          list: async (args) => queryMockEvents(bootstrapEvents.get(args.threadId) ?? [], args),
        },
        queuedMessages: { list: async () => [] },
      },
      environments: {
        get: async () =>
          ({
            id: "env_1",
            projectId: "bb_proj_1",
            hostId: "host_1",
            path: tmpRoot,
            status: "ready",
            lifecycle: { phase: "active" },
          }) as never,
      },
    },
  });

  await bootstrapBridge.enable({
    threadId: "thr_parent_cr1",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });
  bootstrapEvents.set("thr_parent_cr1", [
    evRequested("thr_parent_cr1", 1, {
      requestId: "req_thr_parent_cr1",
      initiator: "user",
      senderThreadId: null,
      text: "Task for thr_parent_cr1",
    }),
    evAccepted("thr_parent_cr1", 2, "req_thr_parent_cr1", "turn_thr_parent_cr1"),
  ]);
  const intake1 = await bootstrapBridge.ensureIntake("thr_parent_cr1");
  assert.ok(intake1.taskId);

  await bootstrapBridge.enable({
    threadId: "thr_parent_cr2",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });
  bootstrapEvents.set("thr_parent_cr2", [
    evRequested("thr_parent_cr2", 1, {
      requestId: "req_thr_parent_cr2",
      initiator: "user",
      senderThreadId: null,
      text: "Task for thr_parent_cr2",
    }),
    evAccepted("thr_parent_cr2", 2, "req_thr_parent_cr2", "turn_thr_parent_cr2"),
  ]);
  const intake2 = await bootstrapBridge.ensureIntake("thr_parent_cr2");
  assert.ok(intake2.taskId);

  // Simulate two unfinished calls across a process crash:
  // 1) `running` call with bound bbThreadId that is still active
  createRuntimeCall(sqlite, {
    callId: "call_crash_running",
    taskId: intake1.taskId,
    stageAttemptId: "attempt_cr_1",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_child_alive_1",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_cr_running",
    state: "running",
  });

  // 2) `dispatch_unknown` call where spawn succeeded before crash and child has marker event
  createRuntimeCall(sqlite, {
    callId: "call_crash_unknown",
    taskId: intake2.taskId,
    stageAttemptId: "attempt_cr_2",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: null,
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_cr_unknown_marker",
    state: "dispatch_unknown",
  });

  // Restarted coordinator engine
  const restartedSdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        spawnCalls += 1;
        throw new Error("crash recovery must NOT spawn duplicate child threads");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      archive: async () => ({ archivedCount: 0, threadIds: [] } as never),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: threadId === "thr_child_alive_1" ? "thr_parent_cr1" : "thr_parent_cr2",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      list: async (args) => {
        if (args?.parentThreadId === "thr_parent_cr2" && args.archived === false) {
          return [
            makeThreadResponse({
              id: "thr_child_recovered_2",
              projectId: "bb_proj_1",
              parentThreadId: "thr_parent_cr2",
              environmentId: "env_1",
              status: "active",
              runtime: threadRuntime("active"),
            }),
          ] as unknown as Awaited<ReturnType<BbRuntimeSdk["threads"]["list"]>>;
        }
        return [];
      },
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? "0");
          if (threadId === "thr_child_recovered_2") {
            return [
              evRequested(threadId, 1, {
                requestId: "req_cr_2",
                marker: "aifh_cr_unknown_marker",
                text: "Plan task 2",
              }),
            ].filter((e) => e.seq > after);
          }
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk: restartedSdk,
    autoStart: false,
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(summary.checked, 2);
  assert.equal(summary.reboundDispatchUnknown, 1);
  assert.equal(summary.heldBarriers, 2);

  const reboundCall = getRuntimeCallById(sqlite, "call_crash_unknown")!;
  assert.equal(reboundCall.bbThreadId, "thr_child_recovered_2");
  assert.equal(reboundCall.state, "running");

  const lockedTask1 = findTaskById(intake1.taskId)!;
  const lockedTask2 = findTaskById(intake2.taskId)!;
  assert.equal(lockedTask1.lockedBy, COORDINATOR_ID);
  assert.equal(lockedTask2.lockedBy, COORDINATOR_ID);

  // Full coordinator poll tick must NOT spawn any duplicate worker
  await engine.pollOnce();
  assert.equal(spawnCalls, 0);

  // 3) Orphaned `running` call that completed while coordinator was offline -> settled without respawn
  await bootstrapBridge.enable({
    threadId: "thr_parent_cr3",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });
  bootstrapEvents.set("thr_parent_cr3", [
    evRequested("thr_parent_cr3", 1, {
      requestId: "req_thr_parent_cr3",
      initiator: "user",
      senderThreadId: null,
      text: "Task for thr_parent_cr3",
    }),
    evAccepted("thr_parent_cr3", 2, "req_thr_parent_cr3", "turn_thr_parent_cr3"),
  ]);
  const intake3 = await bootstrapBridge.ensureIntake("thr_parent_cr3");
  assert.ok(intake3.taskId);

  createRuntimeCall(sqlite, {
    callId: "call_crash_completed_offline",
    taskId: intake3.taskId,
    stageAttemptId: "attempt_cr_3",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_child_finished_offline",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_cr_offline_done",
    state: "running",
  });

  const originalGet = restartedSdk.threads.get;
  const originalEventsList = restartedSdk.threads.events.list;
  restartedSdk.threads.get = async (args) => {
    if (args.threadId === "thr_child_finished_offline") {
      return makeThreadResponse({
        id: "thr_child_finished_offline",
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_cr3",
        environmentId: "env_1",
        status: "idle",
        runtime: threadRuntime("idle"),
      });
    }
    return originalGet(args);
  };
  restartedSdk.threads.events.list = async (args) => {
    if (args.threadId === "thr_child_finished_offline") {
      return queryMockEvents(
        [
          evRequested("thr_child_finished_offline", 1, {
            requestId: "req_off_1",
            marker: "aifh_cr_offline_done",
            text: "Plan offline",
          }),
          evAccepted("thr_child_finished_offline", 2, "req_off_1", "turn_off_1"),
          evAgentMessage("thr_child_finished_offline", 3, "turn_off_1", "Offline finished plan"),
          evTurnCompleted("thr_child_finished_offline", 4, "turn_off_1", "completed"),
        ],
        args,
      );
    }
    return originalEventsList(args);
  };

  const settledSummary = await engine.reconcileNow();
  assert.equal(settledSummary.settledOrphaned, 1);
  const settledCall = getRuntimeCallById(sqlite, "call_crash_completed_offline")!;
  assert.equal(settledCall.state, "completed");
  assert.equal(settledCall.resultText, "Offline finished plan");
  assert.equal(spawnCalls, 0);
});

// ===========================================================================
// BLOCK 5: accept_existing_plan (valid plan vs broken/missing/empty/escaping)
// ===========================================================================

test("Block 5a: accept_existing_plan moves valid plan backlog -> plan_ready without starting planner (autoMode=false waits in plan_ready)", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  fs.mkdirSync(path.join(tmpRoot, ".ai-factory", "plans"), { recursive: true });
  const planContent = "# Implementation Plan\n\n- [ ] Step 1: Add endpoint\n";
  fs.writeFileSync(path.join(tmpRoot, ".ai-factory", "plans", "feature.md"), planContent, "utf8");

  let spawnCalls = 0;
  const adoptEvents: ThreadEventRow[] = [];
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        spawnCalls += 1;
        throw new Error("planner must not spawn for accept_existing_plan");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      archive: async () => ({ archivedCount: 0, threadIds: [] } as never),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: "env_1",
          status: "idle",
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async (args) => queryMockEvents(adoptEvents, args),
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async () =>
        ({
          id: "env_1",
          projectId: "bb_proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          lifecycle: { phase: "active" },
        }) as never,
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await engine.stop();
  });

  await engine.threadBridge.enable({
    threadId: "thr_adopt_ok",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    autoMode: false,
  });

  adoptEvents.push(
    evRequested("thr_adopt_ok", 1, {
      requestId: "req_adopt_1",
      initiator: "user",
      senderThreadId: null,
      text: "/aif-implement .ai-factory/plans/feature.md",
    }),
    evAccepted("thr_adopt_ok", 2, "req_adopt_1", "turn_adopt_1"),
  );

  const view = await engine.threadBridge.ensureIntake("thr_adopt_ok");
  assert.equal(view.mode, "active");
  assert.equal(view.route, "adopt");
  assert.equal(view.errorText, null);
  assert.ok(view.taskId);

  const task = findTaskById(view.taskId)!;
  assert.equal(task.status, "plan_ready");
  assert.equal(task.planPath, ".ai-factory/plans/feature.md");
  assert.equal(task.plan, planContent);

  // Even after pollOnce(), autoMode=false stays in plan_ready waiting for owner
  await engine.pollOnce();
  assert.equal(findTaskById(view.taskId)?.status, "plan_ready");
  assert.equal(spawnCalls, 0);
});

test("Block 5b: accept_existing_plan rejects missing, empty, escaping, and incomplete paths with intake errorText, 0 tasks, and 0 planner spawns", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  fs.mkdirSync(path.join(tmpRoot, ".ai-factory", "plans"), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, ".ai-factory", "plans", "empty.md"), "   \n\t ", "utf8");

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-outside-"));
  const outsideFile = path.join(outsideDir, "secret.md");
  fs.writeFileSync(outsideFile, "# Outside plan\n", "utf8");
  t.after(() => {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const cases = [
    { threadId: "thr_bad_missing", text: "/aif-implement .ai-factory/plans/missing.md" },
    { threadId: "thr_bad_empty", text: "/aif-implement .ai-factory/plans/empty.md" },
    { threadId: "thr_bad_escape_rel", text: "/aif-implement ../outside.md" },
    { threadId: "thr_bad_escape_abs", text: `/aif-implement ${outsideFile}` },
    { threadId: "thr_bad_no_arg", text: "/aif-implement" },
  ];

  let spawnCalls = 0;
  for (const tc of cases) {
    const tcEvents: ThreadEventRow[] = [];
    const sdk: ThreadBridgeSdk = {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            environmentId: "env_1",
            status: "idle",
          }),
        list: async () => [],
        stop: async () => stopOk(),
        events: {
          list: async (args) => queryMockEvents(tcEvents, args),
        },
        queuedMessages: { list: async () => [] },
      },
      environments: {
        get: async () =>
          ({
            id: "env_1",
            projectId: "bb_proj_1",
            hostId: "host_1",
            path: tmpRoot,
            status: "ready",
            lifecycle: { phase: "active" },
          }) as never,
      },
    };

    const bridge = createHandoffThreadBridge({ sqlite, sdk });
    await bridge.enable({
      threadId: tc.threadId,
      projectId: "bb_proj_1",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
      autoMode: true,
    });

    tcEvents.push(
      evRequested(tc.threadId, 1, {
        requestId: `req_${tc.threadId}`,
        initiator: "user",
        senderThreadId: null,
        text: tc.text,
      }),
      evAccepted(tc.threadId, 2, `req_${tc.threadId}`, `turn_${tc.threadId}`),
    );

    const view = await bridge.ensureIntake(tc.threadId);
    assert.equal(view.mode, "error", `case ${tc.threadId} must transition to error mode`);
    assert.ok(view.errorText && view.errorText.length > 0, `case ${tc.threadId} must record errorText`);
    assert.equal(view.taskId, null, `case ${tc.threadId} must NOT create a task`);

    const intakes = listThreadIntakesByParent(sqlite, tc.threadId);
    assert.equal(intakes.length, 1);
    assert.ok(intakes[0]!.errorText && intakes[0]!.errorText.length > 0);
  }

  const taskCount = (sqlite.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }).cnt;
  assert.equal(taskCount, 0);
  assert.equal(spawnCalls, 0);
});

// ===========================================================================
// BLOCK 6: child-archiver
// ===========================================================================

test("Block 6: child-archiver skips active, waiting-for-host, and mismatched-env threads, and archives completed leaf exactly once", async (t) => {
  const { sqlite } = setupTestEnv(t);

  // 1. Active child thread -> skipped / pending, archived_at === null
  createRuntimeCall(sqlite, {
    callId: "call_arch_active",
    taskId: "task_arch_1",
    stageAttemptId: "att_1",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_arch_active",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m1",
    state: "completed",
  });

  // 2. waiting-for-host child thread -> not settled, archived_at === null
  createRuntimeCall(sqlite, {
    callId: "call_arch_wfh",
    taskId: "task_arch_1",
    stageAttemptId: "att_2",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_arch_wfh",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m2",
    state: "completed",
  });

  // 3. Mismatched environmentId child thread -> skipped, archived_at === null
  createRuntimeCall(sqlite, {
    callId: "call_arch_env_mismatch",
    taskId: "task_arch_1",
    stageAttemptId: "att_3",
    workflowKind: "verifier",
    logicalSlot: "verifier",
    iteration: 1,
    bbThreadId: "thr_arch_env_mismatch",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m3",
    state: "completed",
  });

  // 4. Settled leaf child thread -> archived exactly once
  createRuntimeCall(sqlite, {
    callId: "call_arch_leaf",
    taskId: "task_arch_1",
    stageAttemptId: "att_4",
    workflowKind: "reviewer",
    logicalSlot: "reviewer",
    iteration: 1,
    bbThreadId: "thr_arch_leaf",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m4",
    state: "completed",
  });

  const archiveCalls: string[] = [];
  const threadMap: Record<string, ThreadResponse> = {
    thr_arch_active: makeThreadResponse({
      id: "thr_arch_active",
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_arch",
      environmentId: "env_1",
      status: "active",
      runtime: threadRuntime("active"),
    }),
    thr_arch_wfh: makeThreadResponse({
      id: "thr_arch_wfh",
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_arch",
      environmentId: "env_1",
      status: "idle",
      runtime: threadRuntime("waiting-for-host"),
    }),
    thr_arch_env_mismatch: makeThreadResponse({
      id: "thr_arch_env_mismatch",
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_arch",
      environmentId: "env_OTHER",
      status: "idle",
      runtime: threadRuntime("idle"),
    }),
    thr_arch_leaf: makeThreadResponse({
      id: "thr_arch_leaf",
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_arch",
      environmentId: "env_1",
      status: "idle",
      runtime: threadRuntime("idle"),
    }),
  };

  const sdk: ChildArchiverSdk = {
    threads: {
      get: async ({ threadId }) => threadMap[threadId]!,
      archive: async ({ threadId }) => {
        archiveCalls.push(threadId);
        return { archivedCount: 1, threadIds: [threadId] } as never;
      },
      queuedMessages: { list: async () => [] },
      interactions: { list: async () => [] },
    },
  };

  const first = await archiveFinishedHandoffChildren({
    sqlite,
    sdk,
    getParentThreadId: () => "thr_parent_arch",
    getTaskEnvironmentId: () => "env_1",
  });

  assert.equal(first.checked, 4);
  assert.equal(first.archived, 1);
  assert.deepEqual(archiveCalls, ["thr_arch_leaf"]);

  assert.equal(getRuntimeCallById(sqlite, "call_arch_active")?.archivedAt, null);
  assert.equal(getRuntimeCallById(sqlite, "call_arch_wfh")?.archivedAt, null);
  assert.equal(getRuntimeCallById(sqlite, "call_arch_env_mismatch")?.archivedAt, null);
  assert.ok(getRuntimeCallById(sqlite, "call_arch_leaf")?.archivedAt !== null);

  // Second run must NEVER re-archive thr_arch_leaf
  const second = await archiveFinishedHandoffChildren({
    sqlite,
    sdk,
    getParentThreadId: () => "thr_parent_arch",
    getTaskEnvironmentId: () => "env_1",
  });
  assert.equal(second.archived, 0);
  assert.deepEqual(archiveCalls, ["thr_arch_leaf"]);
});

// ===========================================================================
// BLOCK 7: Error mapping (RuntimeExecutionError categories + metadata)
// ===========================================================================

test("Block 7: maps BB failures to RuntimeExecutionError with exact categories and metadata", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const nowMs = 1_700_000_000_000;
  const resetsAtMs = nowMs + 120_000;

  // 1. rate_limit with resetAt & retryAfterSeconds
  const rateLimit = mapBbFailureToRuntimeError(
    {
      op: "provider_error",
      providerCategory: "rate-limit",
      httpStatus: 429,
      providerCode: "rate_limit_exceeded",
      message: "Too many requests",
      rateLimits: {
        kind: "subscription-window",
        providerId: "codex",
        status: "blocked",
        overageStatus: null,
        overageReason: null,
        reachedReason: "window_exhausted",
        windows: [
          {
            label: "5h",
            providerKey: "five_hour",
            status: "blocked",
            resetsAtMs,
          },
        ],
      },
    },
    { providerId: "codex", runtimeId: "codex", nowMs },
  );
  assert.ok(rateLimit.error instanceof RuntimeExecutionError);
  assert.equal(rateLimit.error.category, "rate_limit");
  assert.equal(rateLimit.error.httpStatus, 429);
  assert.equal(rateLimit.error.resetAt, new Date(resetsAtMs).toISOString());
  assert.equal(rateLimit.error.retryAfterSeconds, 120);
  assert.equal(rateLimit.blockInfo.category, "rate_limit");

  // 2. auth (401 & bare 403)
  assert.equal(
    mapBbFailureToRuntimeError({ op: "spawn", httpStatus: 401, message: "Unauthorized" }).error.category,
    "auth",
  );
  assert.equal(
    mapBbFailureToRuntimeError({ op: "spawn", httpStatus: 403, message: "Forbidden" }).error.category,
    "auth",
  );

  // 3. timeout (408 & 504)
  assert.equal(
    mapBbFailureToRuntimeError({ op: "send", httpStatus: 408, message: "Request timeout" }).error.category,
    "timeout",
  );
  assert.equal(
    mapBbFailureToRuntimeError({ op: "send", httpStatus: 504, message: "Gateway timeout" }).error.category,
    "timeout",
  );

  // 4. model_not_found
  assert.equal(
    mapBbFailureToRuntimeError({
      op: "providers_models",
      httpStatus: 404,
      providerCode: "model_not_found",
      message: "Model missing",
    }).error.category,
    "model_not_found",
  );

  // 5. context_length
  assert.equal(
    mapBbFailureToRuntimeError({
      op: "provider_error",
      providerCategory: "context-window-exceeded",
      httpStatus: 413,
      message: "Context limit",
    }).error.category,
    "context_length",
  );

  // 6. transport (500 / connection-failed / thread deleted 404)
  assert.equal(
    mapBbFailureToRuntimeError({
      op: "provider_error",
      providerCategory: "connection-failed",
      httpStatus: 503,
      message: "Connection lost",
    }).error.category,
    "transport",
  );
  const deletedErr = mapBbFailureToRuntimeError({
    op: "thread_get",
    httpStatus: 404,
    providerCode: "thread_not_found",
    message: "Deleted",
  });
  assert.equal(deletedErr.error.category, "transport");
  assert.equal(deletedErr.error.adapterCode, "bb_thread_deleted");

  // 7. End-to-end RuntimeExecutionError surfaced from BbRuntimeAdapter.run on terminal rate_limit event
  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    plugins: {
      callRpc: async <TOutput>(): Promise<TOutput> => ({ requestId: "req_rl", willRetry: false }) as TOutput,
    },
    threads: {
      spawn: async (args) =>
        makeThreadResponse({
          id: "thr_rl_1",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "error",
          runtime: threadRuntime("error"),
        }),
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_rl",
          environmentId: "env_1",
          status: "error",
          runtime: threadRuntime("error"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? "0");
          const callRow = sqlite
            .prepare("SELECT marker FROM aifh_runtime_calls WHERE bb_thread_id = ?")
            .get(threadId) as { marker: string };
          return [
            evRequested(threadId, 1, { requestId: "req_rl", marker: callRow.marker, text: "Go" }),
            evAccepted(threadId, 2, "req_rl", "turn_rl"),
            {
              id: "ev_rl_limit",
              threadId,
              seq: 3,
              createdAt: nowMs,
              scope: { kind: "thread" as const },
              type: "provider/rateLimits/updated" as const,
              data: {
                providerThreadId: "prov_rl",
                rateLimits: {
                  kind: "subscription-window" as const,
                  providerId: "codex",
                  status: "blocked" as const,
                  overageStatus: null,
                  overageReason: null,
                  reachedReason: "quota",
                  windows: [
                    {
                      label: "5h",
                      providerKey: "5h",
                      status: "blocked" as const,
                      resetsAtMs,
                    },
                  ],
                },
              },
            },
            evProviderError(threadId, 4, "turn_rl", {
              category: "rate-limit",
              httpStatusCode: 429,
              providerCode: "rate_limit",
              message: "Quota reached",
              willRetry: false,
            }),
            evTurnCompleted(threadId, 5, "turn_rl", "failed", "Quota reached"),
          ].filter((e) => e.seq > after);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    now: () => nowMs,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_rl",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "planner",
        prompt: "Go",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_rl" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError &&
      err.category === "rate_limit" &&
      err.resetAt === new Date(resetsAtMs).toISOString() &&
      err.retryAfterSeconds === 120,
  );
});

test("reduceCallEvents clears tentative foreign mark and records activity when BB emits turn/started BEFORE turn/input/accepted", () => {
  const marker = "aifh_order_test";
  let state = createInitialCallReducerState({ marker, bbThreadId: "thr_order" });

  // Live BB providers emit turn/started (seq 5) BEFORE turn/input/accepted (seq 6)
  state = reduceCallEvents(state, [
    evRequested("thr_order", 1, {
      requestId: "creq_1",
      text: `Run planner\n[aifh-call:${marker}]`,
    }),
    evTurnStarted("thr_order", 5, "turn_real_1"),
    evAccepted("thr_order", 6, "creq_1", "turn_real_1"),
    evAgentMessage("thr_order", 11, "turn_real_1", "Plan written cleanly"),
    evTurnCompleted("thr_order", 12, "turn_real_1", "completed"),
  ]);

  assert.equal(state.activeForeignTurnId, null);
  assert.equal(state.foreignActivityDetected, false);
  assert.equal(state.hasProviderActivity, true);
  assert.equal(state.lastActivitySeq, 11);
  assert.equal(state.finalResultTurnId, "turn_real_1");
  assert.equal(state.finalResultText, "Plan written cleanly");
});

test("formatHandoffChildTitle uses HOFF prefix, artifacts language (ru/en), iteration > 1, and compact model", () => {
  assert.equal(
    formatHandoffChildTitle({ workflowKind: "planner", iteration: 1, model: "claude-opus-5-5", artifactsLanguage: "ru" }),
    "HOFF · Планировщик · claude-opus-5-5",
  );
  assert.equal(
    formatHandoffChildTitle({ workflowKind: "verify-fix", iteration: 2, model: "openai-codex/gpt-6.2-astra", artifactsLanguage: "ru" }),
    "HOFF · Фикс #2 · gpt-6.2-astra",
  );
  assert.equal(
    formatHandoffChildTitle({ workflowKind: "review-security", iteration: 1, model: "claude-opus-5-5", artifactsLanguage: "en" }),
    "HOFF · Security · claude-opus-5-5",
  );
  assert.equal(
    formatHandoffChildTitle({ workflowKind: "implementer", iteration: 1, model: null, artifactsLanguage: "ru" }),
    "HOFF · Код",
  );
});

test("child-archiver skips worktree environments by environmentProviderId/isWorktree without workspaceProvisionType and parses experimental_BbHttpError", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  const nowIso = "2026-08-18T10:00:00.000Z";

  // c1 -> git-worktree, c2 -> aif-chat-worktree, c3 -> normal env receiving 409 BbHttpError
  createRuntimeCall(sqlite, {
    callId: "call_wt_1",
    taskId: "t_wt",
    stageAttemptId: "sa_wt_1",
    workflowKind: "implementer",
    logicalSlot: "implementer:1",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_builtin_wt",
    marker: "m_wt_1",
    bbThreadId: "thr_wt_1",
    state: "completed",
    now: nowIso,
  });
  createRuntimeCall(sqlite, {
    callId: "call_wt_2",
    taskId: "t_wt",
    stageAttemptId: "sa_wt_2",
    workflowKind: "verifier",
    logicalSlot: "verifier:1",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_plugin_wt",
    marker: "m_wt_2",
    bbThreadId: "thr_wt_2",
    state: "completed",
    now: nowIso,
  });
  createRuntimeCall(sqlite, {
    callId: "call_409",
    taskId: "t_wt",
    stageAttemptId: "sa_409",
    workflowKind: "reviewer",
    logicalSlot: "reviewer:1",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_regular",
    marker: "m_409",
    bbThreadId: "thr_409",
    state: "completed",
    now: nowIso,
  });

  const archivedCalls: string[] = [];
  const sdk: ChildArchiverSdk = {
    threads: {
      get: async ({ threadId }) => {
        const envMap: Record<string, string> = {
          thr_wt_1: "env_builtin_wt",
          thr_wt_2: "env_plugin_wt",
          thr_409: "env_regular",
        };
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_wt",
          environmentId: envMap[threadId]!,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      archive: async ({ threadId }) => {
        archivedCalls.push(threadId);
        if (threadId === "thr_409") {
          throw new experimental_BbHttpError({
            status: 409,
            code: "thread_conflict",
            message: "Archive conflict",
            body: null,
          });
        }
        return { archivedThreadIds: [threadId], ok: true };
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async ({ environmentId }) => {
        if (environmentId === "env_builtin_wt") {
          return {
            id: environmentId,
            projectId: "bb_proj_1",
            hostId: "host_1",
            path: tmpRoot,
            status: "ready",
            environmentProviderId: "git-worktree",
            isWorktree: false,
          } as any;
        }
        if (environmentId === "env_plugin_wt") {
          return {
            id: environmentId,
            projectId: "bb_proj_1",
            hostId: "host_1",
            path: tmpRoot,
            status: "ready",
            environmentProviderId: "aif-chat-worktree",
            isWorktree: true,
          } as any;
        }
        return {
          id: environmentId,
          projectId: "bb_proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          environmentProviderId: null,
          isWorktree: false,
        } as any;
      },
    },
  };

  const summary = await archiveFinishedHandoffChildren({
    sqlite,
    sdk,
    getParentThreadId: () => "thr_parent_wt",
  });
  assert.equal(summary.skipped, 2);
  assert.equal(summary.pending, 1);
  assert.deepEqual(archivedCalls, ["thr_409"]);
  assert.ok(capturedLogs.some((l) => l.level === "warn" && l.line.includes("Skipped archive on worktree environment") && l.line.includes("environmentProviderId=git-worktree")));
  assert.ok(capturedLogs.some((l) => l.level === "warn" && l.line.includes("Skipped archive on worktree environment") && l.line.includes("environmentProviderId=aif-chat-worktree")));
  assert.ok(capturedLogs.some((l) => l.level === "debug" && l.line.includes("Classified SDK experimental_BbHttpError") && l.line.includes("httpStatus=409")));
  assert.ok(capturedLogs.some((l) => l.level === "warn" && l.line.includes("threads.archive failed") && l.line.includes("httpStatus=409")));

  // readSdkErrorDetails handles experimental_BbHttpError 429 & plain fallback Error
  const err429 = new experimental_BbHttpError({ status: 429, code: "rate_limit", message: "Too many", body: null });
  assert.deepEqual(readSdkErrorDetails(err429), { httpStatus: 429, code: "rate_limit", message: "HTTP 429: Too many" });
  const fallbackErr = Object.assign(new Error("Mock conflict"), { status: 409, reason: "stale" });
  assert.deepEqual(readSdkErrorDetails(fallbackErr), { httpStatus: 409, code: "stale", message: "Mock conflict" });
});

test("BbRuntimeAdapter classifies runtime.failure='provisioning' cleanly with manualHold and skips provider-retry", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);

  let providerRetryCalls = 0;
  const childId = "thr_prov_fail";
  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async () =>
        makeThreadResponse({
          id: childId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_prov",
          environmentId: "env_1",
          status: "error",
          runtime: threadRuntime("error", "provisioning"),
        }),
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async () =>
        makeThreadResponse({
          id: childId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_prov",
          environmentId: "env_1",
          status: "error",
          runtime: threadRuntime("error", "provisioning"),
        }),
      stop: async () => stopOk("idle"),
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
    plugins: {
      callRpc: (async () => {
        providerRetryCalls += 1;
        return { pending: false };
      }) as BbRuntimeSdk["plugins"] extends { callRpc: infer F } ? F : never,
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_prov",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Build",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_prov" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError &&
      err.category === "transport" &&
      err.adapterCode === "bb_environment_provisioning_failed",
  );
  assert.equal(providerRetryCalls, 0);
  assert.ok(capturedLogs.some((l) => l.level === "warn" && l.line.includes("Child thread failed environment provisioning") && l.line.includes("runtimeFailure=provisioning")));

  // Offline reconciliation of orphaned call on provisioning failure also maps to bb_environment_provisioning_failed
  createRuntimeCall(sqlite, {
    callId: "call_prov_offline",
    taskId: "task_prov",
    stageAttemptId: "sa_prov_offline",
    workflowKind: "implementer",
    logicalSlot: "implementer:offline",
    iteration: 2,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_1",
    marker: "m_prov_offline",
    bbThreadId: childId,
    state: "running",
    now: "2026-08-18T10:05:00.000Z",
  });
  const engine = startHandoffCore({
    sqlite,
    sdk: {
      ...sdk,
      threads: {
        ...sdk.threads,
        archive: async ({ threadId }) => ({ archivedThreadIds: [threadId], ok: true }),
      },
    },
    autoStart: false,
    pollIntervalMs: 50,
  });
  try {
    await engine.reconcileNow();
    const row = getRuntimeCallById(sqlite, "call_prov_offline");
    assert.equal(row?.state, "failed");
    const block = row?.blockInfoJson ? JSON.parse(row.blockInfoJson) : null;
    assert.equal(block?.adapterCode, "bb_environment_provisioning_failed");
    assert.equal(block?.manualHold, true);
    assert.ok(capturedLogs.some((l) => l.level === "warn" && l.line.includes("Recovered orphaned runtime call with provisioning failure")));
  } finally {
    await engine.stop();
  }

  // Offline reconciliation when event journal ALSO contains a provider/error still preserves bb_environment_provisioning_failed + manualHold
  createRuntimeCall(sqlite, {
    callId: "call_prov_with_provider_err",
    taskId: "task_prov",
    stageAttemptId: "sa_prov_offline_err",
    workflowKind: "implementer",
    logicalSlot: "implementer:offline_err",
    iteration: 3,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_1",
    marker: "m_prov_with_err",
    bbThreadId: childId,
    state: "running",
    now: "2026-08-18T10:06:00.000Z",
  });
  const engineWithErrJournal = startHandoffCore({
    sqlite,
    sdk: {
      ...sdk,
      threads: {
        ...sdk.threads,
        events: {
          list: async () => [
            {
              seq: 1,
              type: "client/turn/requested",
              scope: { kind: "thread" },
              data: {
                requestId: "req_prov_err_1",
                input: [{ type: "text", text: "[aifh-call:m_prov_with_err]" }],
              },
            } as any,
            {
              seq: 2,
              type: "provider/error",
              scope: { kind: "thread" },
              data: {
                message: "Provider transport error after provisioning failed",
                errorInfo: { category: "connection-failed", httpStatusCode: 503, providerCode: "upstream_503" },
              },
            } as any,
          ],
        },
        archive: async ({ threadId }) => ({ archivedThreadIds: [threadId], ok: true }),
      },
    },
    autoStart: false,
    pollIntervalMs: 50,
  });
  try {
    await engineWithErrJournal.reconcileNow();
    const row = getRuntimeCallById(sqlite, "call_prov_with_provider_err");
    assert.equal(row?.state, "failed");
    const block = row?.blockInfoJson ? JSON.parse(row.blockInfoJson) : null;
    assert.equal(block?.adapterCode, "bb_environment_provisioning_failed");
    assert.equal(block?.category, "transport");
    assert.equal(block?.manualHold, true);
  } finally {
    await engineWithErrJournal.stop();
  }
});

test("confirmStopProtocol fast-confirms on threads.stop().progress='complete' and keeps polling on 'in-progress'", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);

  // Case A: stop() returns progress: 'complete', status: 'idle' -> threads.get NOT polled after stop
  let getCallsAfterStop = 0;
  let stopIssued = false;
  const acFast = new AbortController();
  const sdkFast: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async () =>
        makeThreadResponse({
          id: "thr_stop_fast",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_1",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async () => {
        if (stopIssued) getCallsAfterStop += 1;
        return makeThreadResponse({
          id: "thr_stop_fast",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_1",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      stop: async () => {
        stopIssued = true;
        return { ok: true, progress: "complete", status: "idle" };
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async () => {
          acFast.abort(new Error("owner_stop"));
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };
  const adapterFast = createBbRuntimeAdapter({
    sdk: sdkFast,
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 200,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop_1",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });
  await assert.rejects(
    () =>
      adapterFast.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Stop fast",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_fast" },
        execution: { abortController: acFast },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stopped",
  );
  assert.equal(getCallsAfterStop, 0);
  assert.ok(capturedLogs.some((l) => l.level === "info" && l.line.includes("Fast-confirmed child thread stop via stop().progress") && l.line.includes("progress=complete")));

  // Case B: stop() returns progress: 'in-progress', status: 'stopping' -> polls threads.get until idle
  let pollChecks = 0;
  let stop2Issued = false;
  const acSlow = new AbortController();
  const sdkSlow: BbRuntimeSdk = {
    ...sdkFast,
    threads: {
      ...sdkFast.threads,
      spawn: async () =>
        makeThreadResponse({
          id: "thr_stop_slow",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_2",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      get: async () => {
        if (stop2Issued) pollChecks += 1;
        const settled = pollChecks >= 2;
        return makeThreadResponse({
          id: "thr_stop_slow",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_2",
          environmentId: "env_1",
          status: settled ? "idle" : "stopping",
          runtime: threadRuntime(settled ? "idle" : "stopping"),
        });
      },
      stop: async () => {
        stop2Issued = true;
        return { ok: true, progress: "in-progress", status: "stopping" };
      },
      events: {
        list: async () => {
          acSlow.abort(new Error("owner_stop"));
          return [];
        },
      },
    },
  };
  const adapterSlow = createBbRuntimeAdapter({
    sdk: sdkSlow,
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 500,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop_2",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });
  await assert.rejects(
    () =>
      adapterSlow.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Stop slow",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_slow" },
        execution: { abortController: acSlow },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stopped",
  );
  assert.ok(pollChecks >= 2, `Expected polling confirmation checks when progress='in-progress', got ${pollChecks}`);

  // Case C: stop() returns progress: 'complete', status: 'idle', but owned queued message remains -> stays stop_pending
  let capturedMarkerQueue = "";
  const acQueued = new AbortController();
  const sdkQueued: BbRuntimeSdk = {
    ...sdkFast,
    threads: {
      ...sdkFast.threads,
      spawn: async (args) => {
        const m = JSON.stringify(args.input).match(/\[aifh-call:([^\]]+)\]/);
        capturedMarkerQueue = m ? m[1]! : "";
        return makeThreadResponse({
          id: "thr_stop_queued",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_3",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      get: async () =>
        makeThreadResponse({
          id: "thr_stop_queued",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_3",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => ({ ok: true, progress: "complete", status: "idle" }),
      events: {
        list: async () => {
          acQueued.abort(new Error("owner_stop"));
          return [];
        },
      },
      queuedMessages: {
        list: async () => [
          {
            id: "qm_still_queued",
            state: "queued",
            payload: { kind: "message" },
            content: [{ type: "text", text: `[aifh-call:${capturedMarkerQueue}]` }],
          } as any,
        ],
        delete: async () => {
          throw new Error("delete failed");
        },
      },
    },
  };
  const adapterQueued = createBbRuntimeAdapter({
    sdk: sdkQueued,
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 40,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop_3",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });
  await assert.rejects(
    () =>
      adapterQueued.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Stop with queued job",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_queued" },
        execution: { abortController: acQueued },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stop_pending",
  );
  const queuedCallRow = sqlite
    .prepare("SELECT state FROM aifh_runtime_calls WHERE task_id = 'task_stop_queued'")
    .get() as { state: string } | undefined;
  assert.equal(queuedCallRow?.state, "stop_pending");

  // Case D: stop() returns progress: 'complete', status: 'idle', but queuedMessages.list fails -> stays stop_pending
  const acQueueErr = new AbortController();
  const sdkQueueErr: BbRuntimeSdk = {
    ...sdkFast,
    threads: {
      ...sdkFast.threads,
      spawn: async () =>
        makeThreadResponse({
          id: "thr_stop_queue_err",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_4",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      get: async () =>
        makeThreadResponse({
          id: "thr_stop_queue_err",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop_4",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => ({ ok: true, progress: "complete", status: "idle" }),
      events: {
        list: async () => {
          acQueueErr.abort(new Error("owner_stop"));
          return [];
        },
      },
      queuedMessages: {
        list: async () => {
          throw new Error("queue unavailable");
        },
      },
    },
  };
  const adapterQueueErr = createBbRuntimeAdapter({
    sdk: sdkQueueErr,
    sqlite,
    pollIntervalMs: 5,
    stopConfirmTimeoutMs: 40,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop_4",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });
  await assert.rejects(
    () =>
      adapterQueueErr.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Stop with unreadable queue",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_stop_queue_err" },
        execution: { abortController: acQueueErr },
      }),
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_stop_pending",
  );
  const queueErrRow = sqlite
    .prepare("SELECT state FROM aifh_runtime_calls WHERE task_id = 'task_stop_queue_err'")
    .get() as { state: string } | undefined;
  assert.equal(queueErrRow?.state, "stop_pending");

  // Case E: confirmRuntimeCallStop keeps stop_pending when stop().progress='complete' but owned queue remains or list fails, and fast-confirms once queue is empty
  const { confirmRuntimeCallStop } = await import("../lib/handoff-core/seam/thread-bridge.ts");
  const bridgeCall = createRuntimeCall(sqlite, {
    callId: "call_bridge_stop_queue",
    taskId: "task_bridge_stop_queue",
    stageAttemptId: "sa_bridge_stop_queue",
    workflowKind: "implementer",
    logicalSlot: "implementer:bridge_queue",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_1",
    marker: "m_bridge_stop_queue",
    bbThreadId: "thr_bridge_stop_queue",
    state: "stop_pending",
    stopRequested: true,
    now: "2026-08-18T10:10:00.000Z",
  });
  let bridgeMode: "queue_remains" | "queue_error" | "queue_empty" = "queue_remains";
  let bridgeGetCalls = 0;
  const bridgeSdk: any = {
    threads: {
      get: async () => {
        bridgeGetCalls += 1;
        return makeThreadResponse({
          id: "thr_bridge_stop_queue",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_bridge",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      stop: async () => ({ ok: true, progress: "complete", status: "idle" }),
      events: { list: async () => [] },
      queuedMessages: {
        list: async () => {
          if (bridgeMode === "queue_error") throw new Error("queue read error");
          if (bridgeMode === "queue_remains") {
            return [
              {
                id: "qm_bridge_1",
                state: "queued",
                payload: { kind: "message" },
                content: [{ type: "text", text: "[aifh-call:m_bridge_stop_queue]" }],
              },
            ];
          }
          return [];
        },
        delete: async () => {
          throw new Error("delete failed");
        },
      },
    },
  };

  assert.equal(await confirmRuntimeCallStop({ sqlite, sdk: bridgeSdk, call: bridgeCall }), false);
  assert.equal(getRuntimeCallById(sqlite, bridgeCall.callId)?.state, "stop_pending");

  bridgeMode = "queue_error";
  assert.equal(await confirmRuntimeCallStop({ sqlite, sdk: bridgeSdk, call: bridgeCall }), false);
  assert.equal(getRuntimeCallById(sqlite, bridgeCall.callId)?.state, "stop_pending");

  bridgeMode = "queue_empty";
  assert.equal(await confirmRuntimeCallStop({ sqlite, sdk: bridgeSdk, call: bridgeCall }), true);
  assert.equal(getRuntimeCallById(sqlite, bridgeCall.callId)?.state, "cancelled");
  assert.equal(bridgeGetCalls, 0);
});

test("BbRuntimeAdapter wakes observeUntilDone immediately via subscribeThreadSettled (experimental_thread.settled)", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);

  const listeners = new Map<string, Set<(outcome?: string) => void>>();
  let threadSettled = false;
  let spawnedMarker = "";
  const childId = "thr_settled_wake";

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async (args) => {
        const first = (args.input?.[0] as { text?: string } | undefined)?.text ?? "";
        const m = first.match(/\[aifh-call:([^\]]+)\]/) ?? JSON.stringify(args.input).match(/\[aifh-call:([^\]]+)\]/);
        spawnedMarker = m ? m[1]! : "";
        return makeThreadResponse({
          id: childId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_wake",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async () =>
        makeThreadResponse({
          id: childId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_wake",
          environmentId: "env_1",
          status: threadSettled ? "idle" : "active",
          runtime: threadRuntime(threadSettled ? "idle" : "active"),
        }),
      stop: async () => stopOk("idle"),
      list: async () => [],
      output: async () => ({ output: threadSettled ? "Fast settled result" : null }),
      events: {
        list: async ({ afterSeq }) => {
          const after = Number(afterSeq ?? 0);
          const base = [
            evRequested(childId, 1, {
              requestId: "req_s1",
              text: `[aifh-call:${spawnedMarker}]`,
            }),
            evAccepted(childId, 2, "req_s1", "turn_s1"),
          ];
          if (threadSettled) {
            base.push(
              evAgentMessage(childId, 3, "turn_s1", "Fast settled result"),
              evTurnCompleted(childId, 4, "turn_s1", "completed"),
            );
          }
          return base.filter((e) => e.seq > after);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    // Intentionally huge pollIntervalMs so test proves settled wake fires immediately rather than waiting 5s
    pollIntervalMs: 5_000,
    subscribeThreadSettled: (threadId, cb) => {
      let bucket = listeners.get(threadId);
      if (!bucket) {
        bucket = new Set();
        listeners.set(threadId, bucket);
      }
      bucket.add(cb);
      return () => bucket?.delete(cb);
    },
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_wake",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  setTimeout(() => {
    threadSettled = true;
    for (const cb of listeners.get(childId) ?? []) cb("completed");
  }, 40);

  const startedAt = Date.now();
  const result = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "planner",
    prompt: "Wake fast",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_wake" },
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.outputText, "Fast settled result");
  assert.ok(elapsedMs < 1500, `Expected settled wake before 5000ms poll interval, took ${elapsedMs}ms`);
  assert.ok(capturedLogs.some((l) => l.level === "debug" && l.line.includes("Woke child observer via experimental_thread.settled")));
});

test("Handoff direct-execution guard in agent-only context forbids re-delegation on rework/fix/directEditOnly and checkers, while leaving base pass-1 implementer open", async (t) => {
  const { tmpRoot, sqlite } = setupTestEnv(t);
  const spawnedInputs: Array<{ workflowKind: string; agentOnly: string }> = [];
  const markers = new Map<string, string>();
  let seq = 0;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: {
      commands: async () => ({
        commands: [
          {
            source: "skill",
            name: "aif-implement",
            origin: "project",
            description: "Implement plan",
            argumentHint: null,
          } as any,
        ],
      }),
    },
    threads: {
      spawn: async (args) => {
        seq += 1;
        const childId = `thr_guard_${seq}`;
        const agentBlock = (args.input ?? []).find((b: any) => b.visibility === "agent-only") as { text?: string } | undefined;
        const agentOnly = String(agentBlock?.text ?? "");
        const m = agentOnly.match(/\[aifh-call:([^\]]+)\]/);
        markers.set(childId, m ? m[1]! : "");
        spawnedInputs.push({
          workflowKind: String((args.pluginMetadata as Record<string, unknown> | undefined)?.workflowKind ?? ""),
          agentOnly,
        });
        return makeThreadResponse({
          id: childId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_guard",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_guard",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk("idle"),
      output: async () => ({ output: "Done" }),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? 0);
          const marker = markers.get(threadId) ?? "";
          return [
            evRequested(threadId, 1, { requestId: `req_${threadId}`, text: `[aifh-call:${marker}]` }),
            evAccepted(threadId, 2, `req_${threadId}`, `turn_${threadId}`),
            evAgentMessage(threadId, 3, `turn_${threadId}`, "Done"),
            evTurnCompleted(threadId, 4, `turn_${threadId}`, "completed"),
          ].filter((e) => e.seq > after);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  let directFlag = false;
  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 10,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_guard",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({
      providerId: "codex",
      model: "gpt-5.4",
      directEditOnly: directFlag,
    }),
  });

  // 1. Pass-1 implementer with directEditOnly=false and no REWORK REQUEST -> no forced direct-edit block
  await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "/aif-implement @.ai-factory/plans/demo.md",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_guard_1" },
  });
  assert.doesNotMatch(spawnedInputs[0]!.agentOnly, /Handoff direct execution/);

  // 2. Rework implementer (REWORK REQUEST in prompt) -> direct-edit guard injected even if directFlag=false
  await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "/aif-implement @.ai-factory/plans/demo.md\n\nREWORK REQUEST — THIS IS THE PRIMARY TASK",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_guard_2" },
  });
  assert.match(spawnedInputs[1]!.agentOnly, /Handoff direct execution/);
  assert.match(spawnedInputs[1]!.agentOnly, /do NOT follow code delegation instructions/);

  // 3. Pass-1 implementer with directEditOnly=true (e.g. overridden coder model) -> direct-edit guard injected
  directFlag = true;
  await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "/aif-implement @.ai-factory/plans/demo.md",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_guard_3" },
  });
  assert.match(spawnedInputs[2]!.agentOnly, /Handoff direct execution/);

  // 4. Reviewer -> checker anti-re-delegation guard injected
  directFlag = false;
  await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "reviewer",
    prompt: "Review changes",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_guard_4" },
  });
  assert.match(spawnedInputs[3]!.agentOnly, /do NOT call `spawn-checker`/);
});

test("handoffEnvSource raises AGENT_FIRST_ACTIVITY_TIMEOUT_MS to 180s for slow-starting BB providers", () => {
  resetHandoffEnv();
  const envMap = handoffEnvSource();
  assert.equal(envMap.AGENT_FIRST_ACTIVITY_TIMEOUT_MS, String(180 * 1000));
});

test("confirmStopProtocol on pre-turn stall verifies settle, re-stops a waking child, and archives it immediately", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  let stopCalls = 0;
  let getCalls = 0;
  const archived: string[] = [];
  const ac = new AbortController();

  // Simulate devin cold-start race:
  // 1st stop() returns progress=complete/idle while turnId is still null,
  // then on 1st threads.get() the child wakes up into "active" (as devin did),
  // confirmStopProtocol re-issues stop() (2nd call), after which threads.get() stays "idle" and archives it.
  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("devin")],
      models: async () => makeModelsResponse("swe-2-1-medium"),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async () =>
        makeThreadResponse({
          id: "thr_devin_stall_race",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stall_race",
          environmentId: "env_1",
          status: "starting",
          runtime: threadRuntime("starting"),
        }),
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async () => {
        getCalls += 1;
        // Before 2nd stop: thread woke up into active right after 1st stop!
        const live = stopCalls < 2;
        return makeThreadResponse({
          id: "thr_devin_stall_race",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stall_race",
          environmentId: "env_1",
          status: live ? "active" : "idle",
          runtime: threadRuntime(live ? "active" : "idle"),
        });
      },
      stop: async () => {
        stopCalls += 1;
        return { ok: true, progress: "complete", status: "idle" };
      },
      archive: async ({ threadId }) => {
        archived.push(threadId);
        return { ok: true, archivedThreadIds: [threadId] };
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async () => {
          if (!ac.signal.aborted) {
            ac.abort(new Error("first_activity_timeout"));
          }
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 10,
    stopConfirmTimeoutMs: 1_000,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stall_race",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "devin", model: "swe-2-1-medium" }),
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "devin",
        providerId: "devin",
        transport: RuntimeTransport.SDK,
        projectRoot: tmpRoot,
        workflowKind: "implementer",
        prompt: "Fix review findings",
        execution: { abortController: ac },
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_devin_stall" },
      }),
    (err: unknown) =>
      err instanceof RuntimeExecutionError && err.adapterCode === "bb_first_activity_stall",
  );

  assert.equal(stopCalls, 2, "must re-issue stop() when pre-turn child wakes up after initial stop");
  assert.ok(getCalls >= 3, `must poll and settle-verify via threads.get (got ${getCalls})`);
  assert.deepEqual(archived, ["thr_devin_stall_race"], "must archive cancelled stall retry thread immediately");
});

test("Orphaned completed call after plugin reload preserves stageAttemptId, replays result without respawning, and does not loop-replay", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-reload-replay-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Reload Smoke", rootPath: tmpRoot })!;
  assert.ok(project);

  const taskId = "task_reload_replay_1";
  const oldAttemptId = "attempt_reload_172334bd";
  const nowIso = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, ?, ?, ?)`,
    )
    .run(taskId, project.id, "Fix 4 blocking findings", new Date(Date.now() + 60_000).toISOString(), oldAttemptId, nowIso, nowIso);

  const marker = "aifh_reload_marker_1";
  const recoveredText = "Я исправил все 4 блокирующих замечания. Нерешённых blocking ID не осталось.";
  const orphanCall = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: oldAttemptId,
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 3,
    bbThreadId: "thr_old_coder",
    environmentId: "env_reload_1",
    providerId: "devin",
    model: "swe-2-1-medium",
    marker,
    state: "running",
    now: nowIso,
  });

  const events: ThreadEventRow[] = [
    evRequested("thr_old_coder", 1, { requestId: "req_old_1", marker, text: "Fix 4 findings" }),
    evAccepted("thr_old_coder", 2, "req_old_1", "turn_old_1"),
    evTurnStarted("thr_old_coder", 3, "turn_old_1"),
    evAgentMessage("thr_old_coder", 4, "turn_old_1", recoveredText),
    evTurnCompleted("thr_old_coder", 5, "turn_old_1", "completed"),
  ];

  let spawnCalls = 0;
  let lastSpawnMarker: string | null = null;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("devin", { displayName: "Devin" })],
      models: async () => makeModelsResponse("swe-2-1-medium"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        spawnCalls += 1;
        lastSpawnMarker = extractMarkerFromSpawnInput((args.input ?? []) as Array<{ type: string; text?: string; visibility?: string }>);
        return makeThreadResponse({
          id: `thr_fresh_${spawnCalls}`,
          projectId: "bb_proj_reload",
          parentThreadId: "thr_parent_reload",
          environmentId: "env_reload_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => ({ queuedMessageId: "q_1", requestId: "req_new" } as any),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_reload",
          parentThreadId: "thr_parent_reload",
          environmentId: "env_reload_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => stopOk(),
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => {
          if (args.threadId === "thr_old_coder") {
            return queryMockEvents(events, args);
          }
          const freshEvents: ThreadEventRow[] = [
            evRequested(args.threadId, 1, {
              requestId: "req_fresh",
              marker: lastSpawnMarker ?? undefined,
              text: "Second pass",
              execution: {
                model: "swe-2-1-medium",
                reasoningLevel: "medium",
                serviceTier: "default",
                permissionMode: "auto",
                source: "client/thread/start",
              },
            }),
            evAccepted(args.threadId, 2, "req_fresh", "turn_fresh_1"),
            evTurnStarted(args.threadId, 3, "turn_fresh_1"),
            evAgentMessage(args.threadId, 4, "turn_fresh_1", "FRESH_SECOND_CALL"),
            evTurnCompleted(args.threadId, 5, "turn_fresh_1", "completed"),
          ];
          return queryMockEvents(freshEvents, args);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 50,
    upstreamSha: UPSTREAM_SHA,
  });
  t.after(async () => {
    await engine.stop();
  });

  // Step 1: Reconcile recovers the orphaned completed call and preserves stageAttemptId on the task.
  const summary = await engine.reconcileNow();
  assert.equal(summary.settledOrphaned, 1);
  assert.equal(summary.heldBarriers, 0);

  const recoveredCall = getRuntimeCallById(sqlite, orphanCall.callId);
  assert.equal(recoveredCall?.state, "completed");
  assert.equal(recoveredCall?.resultText, recoveredText);

  const taskAfterReconcile = findTaskById(taskId);
  assert.equal(taskAfterReconcile?.lockedBy, null);
  assert.equal(taskAfterReconcile?.stageAttemptId, oldAttemptId, "reconcile must preserve stageAttemptId for recovery replay");

  // Step 2: Coordinator claim reuses the preserved stageAttemptId instead of minting a new UUID.
  const claimed = claimCoordinatorTaskIfEligible({
    taskId,
    expectedProjectId: project.id,
    expectedStatus: "implementing",
    coordinatorId: COORDINATOR_ID,
    lockDurationMs: 60_000,
  });
  assert.equal(claimed?.stageAttemptId, oldAttemptId, "claimCoordinatorTaskIfEligible must preserve recovered stageAttemptId");

  // Step 3: BbRuntimeAdapter replays the recovered result with ZERO spawned child threads.
  const adapterDeps = {
    sdk,
    sqlite,
    pollIntervalMs: 10,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_reload",
      parentThreadId: "thr_parent_reload",
      environmentId: "env_reload_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "devin", model: "swe-2-1-medium" }),
  };
  const adapter = createBbRuntimeAdapter(adapterDeps);

  const replayed = await adapter.run({
    runtimeId: "devin",
    providerId: "devin",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Fix 4 blocking findings",
    options: { stageAttemptId: claimed!.stageAttemptId! },
    usageContext: { source: UsageSource.SUBAGENT, taskId },
  });
  assert.equal(replayed.outputText, recoveredText);
  assert.equal(replayed.sessionId, "thr_old_coder");
  assert.equal(spawnCalls, 0, "must NOT spawn a duplicate child thread when recovered completed call exists");

  // Step 4: A second call for the same slot inside the same attempt (e.g. verifier loop) does NOT replay infinitely.
  const second = await adapter.run({
    runtimeId: "devin",
    providerId: "devin",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Second pass in loop",
    options: { stageAttemptId: claimed!.stageAttemptId! },
    usageContext: { source: UsageSource.SUBAGENT, taskId },
  });
  assert.equal(second.outputText, "FRESH_SECOND_CALL");
  assert.equal(spawnCalls, 1, "subsequent call in the same attempt must run fresh instead of replaying consumed call");

  // Step 5: A clean releaseTaskClaim clears stageAttemptId so the next stage gets a fresh UUID.
  releaseTaskClaim(taskId, COORDINATOR_ID, oldAttemptId);
  const afterRelease = findTaskById(taskId);
  assert.equal(afterRelease?.stageAttemptId, null, "clean releaseTaskClaim must clear stageAttemptId");

  const freshClaim = claimCoordinatorTaskIfEligible({
    taskId,
    expectedProjectId: project.id,
    expectedStatus: "implementing",
    coordinatorId: COORDINATOR_ID,
    lockDurationMs: 60_000,
  });
  assert.ok(freshClaim?.stageAttemptId && freshClaim.stageAttemptId !== oldAttemptId, "fresh claim after clean release must mint a new stageAttemptId");
});

test("engineShutdownSignal detaches observeUntilDone without stopping child thread or touching SQLite", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-reload-detach-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    try { sqlite.close(); } catch { /* already closed in test */ }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Detach Smoke", rootPath: tmpRoot })!;
  assert.ok(project);
  const nowIso = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, ?, ?)`,
    )
    .run("task_detach_1", project.id, "Detach test", nowIso, nowIso);

  const shutdownController = new AbortController();
  let stopCalls = 0;
  let spawned = false;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("devin", { displayName: "Devin" })],
      models: async () => makeModelsResponse("swe-2-1-medium"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        spawned = true;
        return makeThreadResponse({
          id: "thr_running_during_reload",
          projectId: "bb_proj_detach",
          parentThreadId: "thr_parent_detach",
          environmentId: "env_detach_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => ({ queuedMessageId: "q_1", requestId: "req_1" } as any),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_detach",
          parentThreadId: "thr_parent_detach",
          environmentId: "env_detach_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async () => [],
        wait: async () => new Promise<never>(() => {}),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5_000,
    engineShutdownSignal: shutdownController.signal,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_detach",
      parentThreadId: "thr_parent_detach",
      environmentId: "env_detach_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "devin", model: "swe-2-1-medium" }),
  });

  const runPromise = adapter.run({
    runtimeId: "devin",
    providerId: "devin",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Long running work",
    options: { stageAttemptId: "attempt_detach_1" },
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_detach_1" },
  });

  // Wait until spawn completes and observer enters waitNextPoll
  const waitDeadline = Date.now() + 2_000;
  while (!spawned && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(spawned, true);
  await new Promise((r) => setTimeout(r, 30));

  // Simulate plugin reload: abort shutdown signal, close SQLite
  shutdownController.abort(new Error("handoff_engine_stopped"));
  sqlite.close();

  await assert.rejects(
    () => runPromise,
    (err: unknown) => err instanceof RuntimeExecutionError && err.adapterCode === "bb_engine_stopped",
  );
  assert.equal(stopCalls, 0, "plugin reload detach must NEVER call sdk.threads.stop() on running child thread");
});

test("notifyThreadSettled wakes reconciliation immediately for orphaned running calls without local observers", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-orphan-settled-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Settled Wake", rootPath: tmpRoot })!;
  assert.ok(project);

  const taskId = "task_orphan_settled_1";
  const nowIso = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 1, 'old_coord', ?, 'attempt_settled_1', ?, ?)`,
    )
    .run(taskId, project.id, "Orphan wake test", new Date(Date.now() + 60_000).toISOString(), nowIso, nowIso);

  const marker = "aifh_settled_wake_marker";
  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "attempt_settled_1",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_orphan_settled",
    environmentId: "env_settled_1",
    providerId: "devin",
    model: "swe-2-1-medium",
    marker,
    state: "running",
    now: nowIso,
  });

  const events: ThreadEventRow[] = [
    evRequested("thr_orphan_settled", 1, { requestId: "req_s1", marker, text: "fix" }),
    evAccepted("thr_orphan_settled", 2, "req_s1", "turn_s1"),
    evTurnStarted("thr_orphan_settled", 3, "turn_s1"),
    evAgentMessage("thr_orphan_settled", 4, "turn_s1", "DONE_ORPHAN_SETTLED"),
    evTurnCompleted("thr_orphan_settled", 5, "turn_s1", "completed"),
  ];

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("swe-2-1-medium") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => { throw new Error("unexpected spawn"); },
      send: async () => { throw new Error("unexpected send"); },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_settled",
          parentThreadId: "thr_parent_settled",
          environmentId: "env_settled_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => stopOk(),
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args) => queryMockEvents(events, args) },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
  });
  t.after(async () => {
    await engine.stop();
  });

  engine.notifyThreadSettled({ threadId: "thr_orphan_settled", outcome: "completed" });

  // Wait briefly for the background wake tick triggered by notifyThreadSettled
  const deadline = Date.now() + 2_000;
  while (getRuntimeCallById(sqlite, call.callId)?.state === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const settled = getRuntimeCallById(sqlite, call.callId);
  assert.equal(settled?.state, "completed", "notifyThreadSettled must wake reconciliation for orphaned running calls");
  assert.equal(settled?.resultText, "DONE_ORPHAN_SETTLED");
});

test("Orphaned child thread stopped with manual-stop cancels the call and pauses the task instead of spawning a retry", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-orphan-manual-stop-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Manual Stop Orphan", rootPath: tmpRoot })!;
  assert.ok(project);

  const taskId = "task_orphan_manual_stop";
  const nowIso = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'attempt_ms_1', ?, ?)`,
    )
    .run(taskId, project.id, "Manual stop test", new Date(Date.now() + 60_000).toISOString(), nowIso, nowIso);

  const marker = "aifh_ms_marker";
  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "attempt_ms_1",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_orphan_ms",
    environmentId: "env_ms_1",
    providerId: "devin",
    model: "swe-2-1-medium",
    marker,
    state: "running",
    now: nowIso,
  });

  const events: ThreadEventRow[] = [
    evRequested("thr_orphan_ms", 1, { requestId: "req_ms_1", marker, text: "work" }),
    evAccepted("thr_orphan_ms", 2, "req_ms_1", "turn_ms_1"),
    evTurnStarted("thr_orphan_ms", 3, "turn_ms_1"),
    {
      id: "ev_thr_orphan_ms_4",
      threadId: "thr_orphan_ms",
      seq: 4,
      createdAt: 10_004,
      scope: { kind: "thread" },
      type: "system/thread/interrupted",
      data: { reason: "manual-stop" },
    },
    evTurnCompleted("thr_orphan_ms", 5, "turn_ms_1", "interrupted"),
  ];

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("swe-2-1-medium") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => { throw new Error("manual-stop must not spawn a retry"); },
      send: async () => { throw new Error("manual-stop must not send"); },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_ms",
          parentThreadId: "thr_parent_ms",
          environmentId: "env_ms_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => stopOk(),
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args) => queryMockEvents(events, args) },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(summary.confirmedStops, 1);

  const updatedCall = getRuntimeCallById(sqlite, call.callId);
  assert.equal(updatedCall?.state, "cancelled");
  assert.equal(updatedCall?.stopRequested, true);

  const updatedTask = findTaskById(taskId);
  assert.equal(updatedTask?.paused, true, "task must be paused after owner manual-stop of orphaned child");
  assert.equal(updatedTask?.lockedBy, null);
  assert.equal(updatedTask?.stageAttemptId, null);
});

test("Orphaned running child thread exceeding inactivity timeout is stopped and released instead of hanging forever", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-orphan-timeout-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Hung Orphan", rootPath: tmpRoot })!;
  assert.ok(project);

  const taskId = "task_orphan_timeout";
  const createdMs = Date.parse("2026-12-10T02:00:00.000Z");
  const nowMs = createdMs + 65 * 60 * 1000; // 65 minutes > 20 min inactivity timeout
  const createdIso = new Date(createdMs).toISOString();
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'attempt_to_1', ?, ?)`,
    )
    .run(taskId, project.id, "Hung orphan test", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "attempt_to_1",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_orphan_hung",
    environmentId: "env_to_1",
    providerId: "devin",
    model: "swe-2-1-medium",
    marker: "aifh_to_marker",
    state: "running",
    now: createdIso,
  });

  let stopCalls = 0;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("swe-2-1-medium") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => { throw new Error("unexpected spawn"); },
      send: async () => { throw new Error("unexpected send"); },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_to",
          parentThreadId: "thr_parent_to",
          environmentId: "env_to_1",
          status: stopCalls === 0 ? "active" : "idle",
          runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(stopCalls, 1, "must call sdk.threads.stop() on timed-out orphaned child");
  assert.equal(summary.settledOrphaned, 1);
  assert.equal(summary.heldBarriers, 0);

  const failedCall = getRuntimeCallById(sqlite, call.callId);
  assert.equal(failedCall?.state, "failed");
  assert.match(failedCall?.errorJson ?? "", /inactivity_timeout/);
  const blockInfo = JSON.parse(failedCall?.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    category?: string;
  };
  assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfo.category, "timeout");

  const releasedTask = findTaskById(taskId);
  assert.equal(releasedTask?.lockedBy, null);
  assert.equal(releasedTask?.stageAttemptId, null);
});

test("mapBbFailureToRuntimeError classifies HTTP 404 on providers_list and spawn as transport (never silent revert unknown)", () => {
  const listErr = mapBbFailureToRuntimeError({
    op: "providers_list",
    httpStatus: 404,
    message: "Failed to list BB providers: HTTP 404: Environment not found",
  });
  assert.equal(listErr.error.category, "transport");
  assert.equal(listErr.error.adapterCode, "bb_environment_not_found");
  assert.equal(listErr.blockInfo.manualHold, true);

  const spawnErr = mapBbFailureToRuntimeError({
    op: "spawn",
    httpStatus: 404,
    message: "BB threads.spawn failed: HTTP 404: Environment not found",
  });
  assert.equal(spawnErr.error.category, "transport");
  assert.equal(spawnErr.error.adapterCode, "bb_environment_not_found");
  assert.equal(spawnErr.blockInfo.manualHold, true);
});

test("BbRuntimeAdapter self-heals synthetic env: and stale 404 environment IDs via parent threads.get", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-env-heal-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const listedEnvIds: string[] = [];
  const spawnedEnvIds: string[] = [];
  const synced: Array<{ parentThreadId: string; environmentId: string }> = [];
  let childSeq = 0;
  let childEvents: ThreadEventRow[] = [];
  let envPathForHeal = tmpRoot;

  const sdk: BbRuntimeSdk = {
    environments: {
      get: async ({ environmentId }) =>
        ({
          id: environmentId,
          projectId: "proj_heal",
          hostId: "host_1",
          path: environmentId === "env_other_checkout" ? `${tmpRoot}-other` : envPathForHeal,
          status: "ready",
          lifecycle: { phase: "active" },
        }) as any,
    },
    providers: {
      list: async (args) => {
        const environmentId = args && "environmentId" in args ? args.environmentId : "";
        listedEnvIds.push(environmentId ?? "");
        if (environmentId !== "env_real_123") {
          throw new experimental_BbHttpError({
            status: 404,
            code: "not_found",
            message: "Environment not found",
            body: null,
          });
        }
        return [makeProvider("codex")];
      },
      models: async (args) => {
        const environmentId = args && "environmentId" in args ? args.environmentId : "";
        assert.equal(environmentId, "env_real_123");
        return makeModelsResponse("gpt-5.4");
      },
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        const envId =
          args.environment && args.environment.type === "reuse"
            ? args.environment.environmentId
            : "";
        spawnedEnvIds.push(envId);
        const marker =
          extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          ) ?? "aifh_heal";
        childSeq += 1;
        const childThreadId = `thr_child_heal_${childSeq}`;
        childEvents = [
          evRequested(childThreadId, 1, { requestId: `req_h${childSeq}`, marker }),
          evAccepted(childThreadId, 2, `req_h${childSeq}`, `turn_h${childSeq}`),
          evAgentMessage(childThreadId, 3, `turn_h${childSeq}`, "healed ok"),
          evTurnCompleted(childThreadId, 4, `turn_h${childSeq}`, "completed"),
        ];
        return makeThreadResponse({
          id: childThreadId,
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? "thr_parent_heal",
          environmentId: envId || "env_real_123",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_heal",
          parentThreadId: threadId.startsWith("thr_child_heal_") ? "thr_parent_heal" : null,
          environmentId: "env_real_123",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => stopOk(),
      list: async () => [],
      output: async () => ({ output: "healed ok" }),
      events: {
        list: async (args) => queryMockEvents(childEvents, args),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  // Case 1: synthetic `env:host:/path` ID healed proactively before providers.list
  let currentEnvId = `env:host_1:${tmpRoot}`;
  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "proj_heal",
      parentThreadId: "thr_parent_heal",
      environmentId: currentEnvId,
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    syncTaskEnvironmentId: (parentThreadId, environmentId) => {
      synced.push({ parentThreadId, environmentId });
      currentEnvId = environmentId;
    },
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 10,
  });

  const res1 = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    cwd: tmpRoot,
    projectRoot: tmpRoot,
    prompt: "plan it",
    workflowKind: "planner",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_heal_1" },
  });
  assert.equal(res1.outputText, "healed ok");
  assert.deepEqual(listedEnvIds, ["env_real_123"]);
  assert.deepEqual(spawnedEnvIds, ["env_real_123"]);
  assert.deepEqual(synced, [{ parentThreadId: "thr_parent_heal", environmentId: "env_real_123" }]);

  // Case 2: stale non-synthetic `env_deleted_old` gets 404 on providers.list, heals on retry
  listedEnvIds.length = 0;
  spawnedEnvIds.length = 0;
  synced.length = 0;
  currentEnvId = "env_deleted_old";

  const res2 = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    cwd: tmpRoot,
    projectRoot: tmpRoot,
    prompt: "plan again",
    workflowKind: "planner",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_heal_2" },
  });
  assert.equal(res2.outputText, "healed ok");
  assert.deepEqual(listedEnvIds, ["env_deleted_old", "env_real_123"]);
  assert.deepEqual(spawnedEnvIds, ["env_real_123"]);
  assert.deepEqual(synced, [{ parentThreadId: "thr_parent_heal", environmentId: "env_real_123" }]);

  // Case 3 (Round-12 B1): 404 heal must refuse an environment belonging to a different checkout (never spawn in env_other_checkout)
  listedEnvIds.length = 0;
  spawnedEnvIds.length = 0;
  synced.length = 0;
  currentEnvId = "env_deleted_old";
  envPathForHeal = `${tmpRoot}-foreign`;
  sdk.threads.get = async ({ threadId }) =>
    makeThreadResponse({
      id: threadId,
      projectId: "proj_heal",
      parentThreadId: threadId.startsWith("thr_child_heal_") ? "thr_parent_heal" : null,
      environmentId: "env_other_checkout",
      status: "idle",
      runtime: threadRuntime("idle"),
    });
  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        cwd: tmpRoot,
        projectRoot: tmpRoot,
        prompt: "plan cross-checkout",
        workflowKind: "planner",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_heal_3" },
      }),
    /404|Environment not found|Failed to list BB providers/i,
  );
  assert.deepEqual(spawnedEnvIds, [], "cross-checkout 404 heal must never spawn into foreign env_other_checkout");
  assert.deepEqual(synced, [], "cross-checkout 404 heal must never call syncTaskEnvironmentId");
});

test("threadBridge preserves real binding environmentId against synthetic drafts and heals synthetic env: on ensureIntake", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-bridge-heal-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const sdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_bridge",
          environmentId: "env_live_999",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const bridge = createHandoffThreadBridge({ sqlite, sdk });

  // Bind a draft that initially had a synthetic environmentId
  const draft = await bridge.startDraft({
    draftId: "draft_heal_1",
    projectId: "proj_bridge",
    environmentId: `env:host_1:${tmpRoot}`,
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });
  await bridge.startDraft({
    draftId: draft.id,
    projectId: "proj_bridge",
    environmentId: `env:host_1:${tmpRoot}`,
    hostId: "host_1",
    rootPath: tmpRoot,
    threadId: "thr_bridge_heal",
    explore: true,
    grilling: true,
  });

  assert.equal(bridge.view("thr_bridge_heal").environmentId, `env:host_1:${tmpRoot}`);

  // ensureIntake must heal bridge state, draft row, and project binding via threads.get
  await bridge.ensureIntake("thr_bridge_heal");
  assert.equal(bridge.view("thr_bridge_heal").environmentId, "env_live_999");

  const draftRow = sqlite
    .prepare("SELECT environment_id FROM aifh_thread_drafts WHERE id = ?")
    .get(draft.id) as { environment_id: string };
  assert.equal(draftRow.environment_id, "env_live_999");

  const bindingRow = sqlite
    .prepare("SELECT bb_environment_id FROM aifh_project_bindings WHERE root_path = ?")
    .get(tmpRoot) as { bb_environment_id: string };
  assert.equal(bindingRow.bb_environment_id, "env_live_999");

  // Starting another pre-thread draft with a synthetic env: must NOT clobber the real project binding
  await bridge.startDraft({
    draftId: "draft_heal_2",
    projectId: "proj_bridge",
    environmentId: `env:host_1:${tmpRoot}`,
    hostId: "host_1",
    rootPath: tmpRoot,
  });
  const bindingAfterSecondDraft = sqlite
    .prepare("SELECT bb_environment_id FROM aifh_project_bindings WHERE root_path = ?")
    .get(tmpRoot) as { bb_environment_id: string };
  assert.equal(bindingAfterSecondDraft.bb_environment_id, "env_live_999");
});

test("threadBridge ensureIntake/refresh on already-stopped thread is a pure no-op (prevents 10Hz invalidation storm)", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-stop-storm-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  let invalidations = 0;
  let threadGetCalls = 0;
  const sdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) => {
        threadGetCalls += 1;
        return makeThreadResponse({
          id: threadId,
          projectId: "proj_stop",
          environmentId: "env_stop",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      list: async () => [],
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const bridge = createHandoffThreadBridge({
    sqlite,
    sdk,
    invalidateThread: () => {
      invalidations += 1;
    },
  });

  await bridge.enable({
    threadId: "thr_stop_storm",
    projectId: "proj_stop",
    environmentId: "env_stop",
    hostId: "host_1",
    rootPath: tmpRoot,
  });
  await bridge.stop("thr_stop_storm");
  assert.equal(bridge.view("thr_stop_storm").mode, "stopped");

  invalidations = 0;
  threadGetCalls = 0;

  // Repeated refresh / ensureIntake / finalizeStopForThread on an already-stopped thread must emit ZERO invalidations
  for (let i = 0; i < 5; i += 1) {
    await bridge.refresh("thr_stop_storm");
    await bridge.ensureIntake("thr_stop_storm");
    await bridge.finalizeStopForThread("thr_stop_storm");
  }
  assert.equal(invalidations, 0, "stopped thread must never trigger invalidation feedback loop");
  assert.equal(threadGetCalls, 0, "stopped thread must not re-query BB threads.get");
});

test("resolveSkillFile cascades from root to fallbackRoot (section checkout) with inline content", async (t) => {
  const parentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-skill-parent-"));
  const sectionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-skill-section-"));
  t.after(() => {
    fs.rmSync(parentRoot, { recursive: true, force: true });
    fs.rmSync(sectionRoot, { recursive: true, force: true });
  });

  const skillDir = path.join(sectionRoot, ".claude", "skills", "aif-custom-test");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Custom Test Skill\nDo the work.\n", "utf8");

  const resolved = await resolveSkillFile({
    root: parentRoot,
    fallbackRoot: sectionRoot,
    skill: "aif-custom-test",
  });
  assert.equal(resolved.path, ".claude/skills/aif-custom-test/SKILL.md");
  assert.match(resolved.content ?? "", /Custom Test Skill/);
});

test("threadBridge grilling recognizes ask-user-question plugin interactions, tool-result-delivered follow-up turns, and recovers skipped briefs", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const validBriefText = [
    "Все решения согласованы.",
    "```handoff-brief",
    JSON.stringify(
      {
        slug: "merge-feature-to-main",
        goal: "Merge feature branch into main and clean up worktrees.",
        constraints: ["Do not force-push main."],
        outOfScope: ["No version bump."],
        criteria: ["main matches feature branch tip and CI passes."],
        decisions: [{ seq: 10, quote: "Direct merge", decision: "Merge directly to main" }],
        references: [{ seq: 10, quote: "Direct merge" }],
        facts: ["All tests passed."],
        proposals: [],
        unknowns: [],
        research: null,
        reconciliation: false,
      },
      null,
      2,
    ),
    "```",
  ].join("\n");

  const makeGrillingEvents = (tid: string): any[] => [
    evRequested(tid, 1, {
      requestId: "req_user_1",
      text: "Вливай в мейн",
      initiator: "user",
      senderThreadId: null,
    }),
    evAccepted(tid, 2, "req_user_1", "turn_1"),
    {
      seq: 3,
      type: "system/interaction/lifecycle",
      scope: { kind: "thread" },
      data: {
        interaction: {
          id: "pint_1",
          status: "pending",
          statusReason: null,
          origin: { kind: "plugin", pluginId: "ask-user-question", rendererId: "ask-user-question" },
          payload: { kind: "plugin", title: "3 questions" },
          resolution: null,
        },
      },
    },
    evAgentMessage(tid, 4, "turn_1", "Я отправил три коротких вопроса."),
    evTurnCompleted(tid, 5, "turn_1", "completed"),
    {
      seq: 6,
      type: "system/interaction/lifecycle",
      scope: { kind: "thread" },
      data: {
        interaction: {
          id: "pint_1",
          status: "resolved",
          statusReason: null,
          origin: { kind: "plugin", pluginId: "ask-user-question", rendererId: "ask-user-question" },
          payload: { kind: "plugin", title: "3 questions" },
          resolution: { kind: "plugin_submitted" },
        },
      },
    },
    {
      seq: 7,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: {
        requestId: "req_sys_answer",
        initiator: "system",
        senderThreadId: null,
        systemMessageKind: "tool-result-delivered",
        systemMessageSubject: { kind: "tool-call", toolName: "AskUserQuestion" },
        input: [{ type: "text", text: "Your earlier AskUserQuestion tool call has finished." }],
      },
    },
    evAccepted(tid, 8, "req_sys_answer", "turn_2"),
    evAgentMessage(tid, 9, "turn_2", validBriefText),
    evTurnCompleted(tid, 10, "turn_2", "completed"),
  ];

  // 1) Live forward pass: pending plugin AskUserQuestion does not stall on turn_1, and turn_2 creates task
  const liveTid = "thr_grilling_ask_live";
  const allLiveEvents = makeGrillingEvents(liveTid);
  let visibleUpTo = 0;
  const liveSdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_grill",
          environmentId: "env_grill",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: {
        list: async ({ afterSeq }) => allLiveEvents.filter((e) => e.seq <= visibleUpTo && e.seq > Number(afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
    },
  };
  const bridge = createHandoffThreadBridge({ sqlite, sdk: liveSdk });
  await bridge.enable({
    threadId: liveTid,
    projectId: "proj_grill",
    environmentId: "env_grill",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });

  visibleUpTo = 5;
  const midView = await bridge.ensureIntake(liveTid);
  assert.equal(midView.mode, "grilling");
  assert.equal(midView.grillingStallKind, null, "plugin AskUserQuestion must not trigger missing_brief_or_question");
  assert.equal(midView.grillingTurnHasQuestion, true);

  visibleUpTo = 10;
  const finalView = await bridge.ensureIntake(liveTid);
  assert.equal(finalView.mode, "active");
  assert.ok(finalView.taskId, "tool-result-delivered follow-up turn must parse handoff-brief and create task");

  // 2) Recovery replay: already-stuck thread whose cursor_seq jumped past turn_2 recovers automatically
  const stuckTid = "thr_grilling_ask_stuck";
  const stuckEvents = makeGrillingEvents(stuckTid);
  let stuckVisible = false;
  const stuckSdk: ThreadBridgeSdk = {
    threads: {
      ...liveSdk.threads,
      events: {
        list: async ({ afterSeq }) =>
          stuckVisible ? stuckEvents.filter((e) => e.seq > Number(afterSeq ?? 0)) : [],
      },
    },
  };
  const recoveryBridge = createHandoffThreadBridge({ sqlite, sdk: stuckSdk });
  await recoveryBridge.enable({
    threadId: stuckTid,
    projectId: "proj_grill",
    environmentId: "env_grill",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });
  stuckVisible = true;
  // Seed pre-fix stuck state (intake cursor_seq=2, bridge cursor_seq=10, missing_brief_or_question, only turn_1 tracked)
  const beforeStuck = recoveryBridge.view(stuckTid);
  sqlite
    .prepare(
      `INSERT INTO aifh_thread_intake
        (id, parent_thread_id, activation, root_request_id, task_id, route, state, cursor_seq, brief_json, error_text, created_at, updated_at, stop_requested)
       VALUES (?, ?, ?, ?, NULL, 'grilling', 'grilling', 2, NULL, NULL, ?, ?, 0)`,
    )
    .run("intake_stuck_1", stuckTid, beforeStuck.activation, "req_user_1", "2026-12-11T08:00:00Z", "2026-12-11T08:00:00Z");
  sqlite
    .prepare(
      `UPDATE aifh_thread_bridge_state
       SET state = 'grilling', cursor_seq = 10, active_intake_id = 'intake_stuck_1',
           grilling_request_id = 'req_user_1', grilling_turn_ids_json = '["turn_1"]',
           grilling_turn_has_question = 0, grilling_stall_kind = 'missing_brief_or_question',
           root_request_text = 'Вливай в мейн', error_text = 'Интервью завершилось без вопроса владельцу и без итогового блока handoff-brief.'
       WHERE parent_thread_id = ?`,
    )
    .run(stuckTid);

  const recoveredView = await recoveryBridge.ensureIntake(stuckTid);
  assert.equal(recoveredView.mode, "active");
  assert.ok(recoveredView.taskId, "stuck grilling thread must replay skipped tool-result-delivered turn and create task");
});

test("threadBridge.enable re-attaches stopped unfinished task in paused state unless forceNew is set", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const tid = "thr_reattach_stopped";
  let events: any[] = [];
  const sdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_reattach",
          environmentId: "env_reattach",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: {
        list: async ({ afterSeq }) => events.filter((e) => e.seq > Number(afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
    },
  };
  const bridge = createHandoffThreadBridge({ sqlite, sdk });
  await bridge.enable({
    threadId: tid,
    projectId: "proj_reattach",
    environmentId: "env_reattach",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
    grilling: false,
  });

  events = [
    evRequested(tid, 1, {
      requestId: "req_impl_1",
      text: "Upgrade plugin to BB 0.52",
      initiator: "user",
      senderThreadId: null,
    }),
    evAccepted(tid, 2, "req_impl_1", "turn_1"),
  ];
  const activeView = await bridge.ensureIntake(tid);
  assert.equal(activeView.mode, "active");
  const originalTaskId = activeView.taskId!;
  assert.ok(originalTaskId);

  // Stop Handoff (e.g. user switches to AI Factory to ask a side question)
  const stoppedView = await bridge.stop(tid);
  assert.equal(stoppedView.mode, "stopped");
  assert.equal(bridge.findResumableTask(tid)?.id, originalTaskId);

  // Toggling back to Handoff without forceNew re-attaches the unfinished task safely in paused state
  const reattached = await bridge.enable({
    threadId: tid,
    projectId: "proj_reattach",
    environmentId: "env_reattach",
    hostId: "host_1",
    rootPath: tmpRoot,
  });
  assert.equal(reattached.mode, "active");
  assert.equal(reattached.taskId, originalTaskId);
  assert.equal(findTaskById(originalTaskId)?.paused, true, "re-attached task stays paused until user clicks Возобновить");

  // Explicitly requesting a fresh cycle (forceNew: true) detaches back to armed, while keeping resumableTask available
  const fresh = await bridge.enable({
    threadId: tid,
    projectId: "proj_reattach",
    environmentId: "env_reattach",
    hostId: "host_1",
    rootPath: tmpRoot,
    forceNew: true,
  });
  assert.equal(fresh.mode, "armed");
  assert.equal(fresh.taskId, null);
  assert.equal(bridge.findResumableTask(tid)?.id, originalTaskId);

  // Clicking «Вернуть задачу» from armed (forceNew: false) re-attaches the same task again
  const reattachedFromArmed = await bridge.enable({
    threadId: tid,
    projectId: "proj_reattach",
    environmentId: "env_reattach",
    hostId: "host_1",
    rootPath: tmpRoot,
    forceNew: false,
  });
  assert.equal(reattachedFromArmed.mode, "active");
  assert.equal(reattachedFromArmed.taskId, originalTaskId);
});

// ===========================================================================
// BLOCK 8: Environment-Directory Switch Continuation, Recovery & Archival
// ===========================================================================

test("EnvSwitch 1: Pi codemode update_environment_directory waits for delayed Turn 2, records switchedEnvironmentId, and returns only Turn 2 text", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  let spawnCount = 0;
  let pollCount = 0;
  let activeMarker = "";
  let activeCallId = "";

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("pi", { composerActions: [] })],
      models: async () => makeModelsResponse("pi-default"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        spawnCount += 1;
        activeMarker =
          extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          ) ?? "";
        const row = sqlite
          .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
          .get(activeMarker) as { call_id: string };
        activeCallId = row.call_id;
        return makeThreadResponse({
          id: "thr_child_pi_codemode",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es1",
          environmentId: pollCount >= 3 ? "env_worktree_unmanaged" : "env_1",
          status: pollCount >= 3 || pollCount <= 2 ? "idle" : "active",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollCount += 1;
          const after = Number(afterSeq ?? "0");
          const events: ThreadEventRow[] = [
            evRequested(threadId, 1, {
              requestId: "req_es1_t1",
              marker: activeMarker,
              text: "Switch to worktree and implement",
              execution: {
                model: "pi-default",
                reasoningLevel: "medium",
                serviceTier: "default",
                permissionMode: "auto",
                source: "client/thread/start",
              },
            }),
            evAccepted(threadId, 2, "req_es1_t1", "turn_1"),
            evTurnStarted(threadId, 3, "turn_1"),
            evToolCallCompleted(threadId, 4, "turn_1", {
              tool: "codemode",
              arguments: {
                code: 'await tools.update_environment_directory({ path: "/repo/.worktrees/pf-bb052" });',
              },
              result:
                "Script completed\n...\nEnvironment directory updated to /repo/.worktrees/pf-bb052. This applies to future turns...",
            }),
            evAgentMessage(threadId, 5, "turn_1", "Переключил чат на worktree, правки ещё не внесены"),
            evTurnCompleted(threadId, 6, "turn_1", "completed"),
          ];
          if (pollCount >= 3) {
            events.push(
              evRequested(threadId, 7, {
                requestId: "req_es1_t2",
                source: "tell",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/.worktrees/pf-bb052" },
                text: "Your working environment directory is now /repo/.worktrees/pf-bb052.",
                execution: {
                  model: "pi-default",
                  reasoningLevel: "medium",
                  serviceTier: "default",
                  permissionMode: "auto",
                  source: "client/turn/start",
                },
              }),
              evAccepted(threadId, 8, "req_es1_t2", "turn_2"),
              evTurnStarted(threadId, 9, "turn_2"),
              evAgentMessage(threadId, 10, "turn_2", "Правки успешно внесены в worktree"),
              evTurnCompleted(threadId, 11, "turn_2", "completed"),
            );
          }
          return queryMockEvents(events, { afterSeq: String(after) });
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 5_000,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es1",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "pi", model: "pi-default" }),
  });

  const res = await adapter.run({
    runtimeId: "pi",
    providerId: "pi",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement feature in worktree",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es1" },
  });

  assert.equal(spawnCount, 1);
  assert.equal(res.outputText, "Правки успешно внесены в worktree");
  assert.ok(!res.outputText.includes("Переключил чат на worktree"));

  const call = getRuntimeCallById(sqlite, activeCallId)!;
  assert.equal(call.environmentId, "env_1");
  assert.equal(call.switchedEnvironmentId, "env_worktree_unmanaged");
  assert.equal(call.pendingEnvSwitchTurnId, null);

  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("[handoff:runtime]") &&
        l.line.includes("Armed environment-directory continuation wait"),
    ),
  );
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("[handoff:runtime]") &&
        l.line.includes("Linked BB environment-directory-updated continuation request"),
    ),
  );
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "info" &&
        l.line.includes("[handoff:runtime]") &&
        l.line.includes("Recorded switched child thread environment"),
    ),
  );
});

test("EnvSwitch 2: Direct MCP / Codex update_environment_directory tool shapes wait for Turn 2 and return Turn 2 output", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  const cases = [
    {
      taskId: "task_es2_mcp",
      threadId: "thr_child_es2_mcp",
      switchedEnv: "env_wt_es2_mcp",
      tool: "mcp__bb-bridge__update_environment_directory",
      server: undefined,
    },
    {
      taskId: "task_es2_codex",
      threadId: "thr_child_es2_codex",
      switchedEnv: "env_wt_es2_codex",
      tool: "update_environment_directory",
      server: "bb-bridge",
    },
  ];

  for (const c of cases) {
    let pollCount = 0;
    let marker = "";
    let spawnCount = 0;

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          spawnCount += 1;
          marker =
            extractMarkerFromSpawnInput(
              args.input as Array<{ type: string; text?: string; visibility?: string }>,
            ) ?? "";
          return makeThreadResponse({
            id: c.threadId,
            projectId: args.projectId,
            parentThreadId: args.parentThreadId ?? null,
            environmentId: "env_1",
            providerId: args.providerId,
            status: "idle",
            runtime: threadRuntime("idle"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es2",
            environmentId: pollCount >= 3 ? c.switchedEnv : "env_1",
            status: "idle",
            runtime: threadRuntime("idle"),
          }),
        list: async () => [],
        output: async () => ({ output: null }),
        stop: async () => stopOk(),
        events: {
          list: async ({ threadId, afterSeq }) => {
            pollCount += 1;
            const events: ThreadEventRow[] = [
              evRequested(threadId, 1, {
                requestId: `req_${c.taskId}_1`,
                marker,
                text: "Switch dir",
              }),
              evAccepted(threadId, 2, `req_${c.taskId}_1`, "turn_1"),
              evToolCallCompleted(threadId, 3, "turn_1", {
                tool: c.tool,
                ...(c.server ? { server: c.server } : {}),
                arguments: { path: "/repo/.worktrees/direct" },
                result: "Environment directory updated to /repo/.worktrees/direct",
              }),
              evAgentMessage(threadId, 4, "turn_1", "Interim direct switch message"),
              evTurnCompleted(threadId, 5, "turn_1", "completed"),
            ];
            if (pollCount >= 3) {
              events.push(
                evRequested(threadId, 6, {
                  requestId: `req_${c.taskId}_2`,
                  source: "tell",
                  initiator: "system",
                  senderThreadId: null,
                  systemMessageKind: "environment-directory-updated",
                  systemMessageSubject: { kind: "directory", path: "/repo/.worktrees/direct" },
                  text: "Continue in new directory",
                }),
                evAccepted(threadId, 7, `req_${c.taskId}_2`, "turn_2"),
                evAgentMessage(threadId, 8, "turn_2", `Turn 2 output for ${c.tool}`),
                evTurnCompleted(threadId, 9, "turn_2", "completed"),
              );
            }
            return queryMockEvents(events, { afterSeq });
          },
        },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      pollIntervalMs: 5,
      envSwitchContinuationWaitMs: 5_000,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_es2",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    });

    const res = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      projectRoot: tmpRoot,
      workflowKind: "implementer",
      prompt: "Implement feature",
      usageContext: { source: UsageSource.SUBAGENT, taskId: c.taskId },
    });

    assert.equal(spawnCount, 1);
    assert.equal(res.outputText, `Turn 2 output for ${c.tool}`);
    const row = sqlite
      .prepare("SELECT call_id FROM aifh_runtime_calls WHERE task_id = ?")
      .get(c.taskId) as { call_id: string };
    const call = getRuntimeCallById(sqlite, row.call_id)!;
    assert.equal(call.environmentId, "env_1");
    assert.equal(call.switchedEnvironmentId, c.switchedEnv);
    assert.equal(call.pendingEnvSwitchTurnId, null);
  }
});

test("EnvSwitch 3: Provider-agnostic fallback waits when child thread environmentId changes without recognized tool name", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  let pollCount = 0;
  let marker = "";
  let callId = "";

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("acp-custom", { composerActions: [] })],
      models: async () => makeModelsResponse("custom-model"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        marker =
          extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          ) ?? "";
        const row = sqlite
          .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
          .get(marker) as { call_id: string };
        callId = row.call_id;
        return makeThreadResponse({
          id: "thr_child_es3_fallback",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_orig",
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es3",
          environmentId: "env_new",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollCount += 1;
          const events: ThreadEventRow[] = [
            evRequested(threadId, 1, {
              requestId: "req_es3_1",
              marker,
              text: "Switch via custom wrapper",
              execution: {
                model: "custom-model",
                reasoningLevel: "medium",
                serviceTier: "default",
                permissionMode: "auto",
                source: "client/thread/start",
              },
            }),
            evAccepted(threadId, 2, "req_es3_1", "turn_1"),
            evToolCallCompleted(threadId, 3, "turn_1", {
              tool: "custom_wrapper",
              arguments: { dir: "/repo/.worktrees/custom" },
              result: "ok",
            }),
            evAgentMessage(threadId, 4, "turn_1", "Interim custom wrapper output"),
            evTurnCompleted(threadId, 5, "turn_1", "completed"),
          ];
          if (pollCount >= 3) {
            events.push(
              evRequested(threadId, 6, {
                requestId: "req_es3_2",
                source: "tell",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/.worktrees/custom" },
                text: "Directory updated",
                execution: {
                  model: "custom-model",
                  reasoningLevel: "medium",
                  serviceTier: "default",
                  permissionMode: "auto",
                  source: "client/turn/start",
                },
              }),
              evAccepted(threadId, 7, "req_es3_2", "turn_2"),
              evAgentMessage(threadId, 8, "turn_2", "Fallback Turn 2 final output"),
              evTurnCompleted(threadId, 9, "turn_2", "completed"),
            );
          }
          return queryMockEvents(events, { afterSeq });
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 5_000,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es3",
      environmentId: "env_orig",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "acp-custom", model: "custom-model" }),
  });

  const res = await adapter.run({
    runtimeId: "acp-custom",
    providerId: "acp-custom",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement feature",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es3" },
  });

  assert.equal(res.outputText, "Fallback Turn 2 final output");
  const call = getRuntimeCallById(sqlite, callId)!;
  assert.equal(call.environmentId, "env_orig");
  assert.equal(call.switchedEnvironmentId, "env_new");
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("Armed environment-directory continuation wait") &&
        l.line.includes("reason=environment_id_changed"),
    ),
  );
});

test("EnvSwitch 4: Chained switches (Turn 1 -> Turn 2 -> Turn 3) reset wait timer and complete cleanly without competing turns", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  let pollCount = 0;
  let marker = "";
  let callId = "";
  let fakeNowMs = 100_000;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        marker =
          extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          ) ?? "";
        const row = sqlite
          .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
          .get(marker) as { call_id: string };
        callId = row.call_id;
        return makeThreadResponse({
          id: "thr_child_es4_chained",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es4",
          environmentId: pollCount >= 5 ? "env_3" : pollCount >= 3 ? "env_2" : "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollCount += 1;
          if (pollCount === 2 || pollCount === 4) {
            fakeNowMs += 80;
          }
          const events: ThreadEventRow[] = [
            evRequested(threadId, 1, {
              requestId: "req_es4_1",
              marker,
              text: "Switch twice",
            }),
            evAccepted(threadId, 2, "req_es4_1", "turn_1"),
            evToolCallCompleted(threadId, 3, "turn_1", {
              tool: "update_environment_directory",
              server: "bb-bridge",
              arguments: { path: "/repo/wt2" },
              result: "Environment directory updated to /repo/wt2",
            }),
            evAgentMessage(threadId, 4, "turn_1", "Turn 1 switched to wt2"),
            evTurnCompleted(threadId, 5, "turn_1", "completed"),
          ];
          if (pollCount >= 3) {
            events.push(
              evRequested(threadId, 6, {
                requestId: "req_es4_2",
                source: "tell",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/wt2" },
                text: "Now in wt2",
              }),
              evAccepted(threadId, 7, "req_es4_2", "turn_2"),
              evToolCallCompleted(threadId, 8, "turn_2", {
                tool: "update_environment_directory",
                server: "bb-bridge",
                arguments: { path: "/repo/wt3" },
                result: "Environment directory updated to /repo/wt3",
              }),
              evAgentMessage(threadId, 9, "turn_2", "Turn 2 switched to wt3"),
              evTurnCompleted(threadId, 10, "turn_2", "completed"),
            );
          }
          if (pollCount >= 5) {
            events.push(
              evRequested(threadId, 11, {
                requestId: "req_es4_3",
                source: "tell",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/wt3" },
                text: "Now in wt3",
              }),
              evAccepted(threadId, 12, "req_es4_3", "turn_3"),
              evAgentMessage(threadId, 13, "turn_3", "Turn 3 final output in wt3"),
              evTurnCompleted(threadId, 14, "turn_3", "completed"),
            );
          }
          return queryMockEvents(events, { afterSeq });
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 100,
    now: () => fakeNowMs,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es4",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  const res = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement across chained switches",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es4" },
  });

  assert.equal(res.outputText, "Turn 3 final output in wt3");
  const call = getRuntimeCallById(sqlite, callId)!;
  assert.equal(call.switchedEnvironmentId, "env_3");
  assert.equal(call.pendingEnvSwitchTurnId, null);
  assert.ok(
    !capturedLogs.some((l) => l.line.includes("timed out")),
    "Chained switch must reset envSwitchWaitStartedAtMs so cumulative wait > 100ms does not time out",
  );
});

test("EnvSwitch 5: Turn 2 provider-retry succeeds cleanly and manual-stop during Turn 2 triggers onManualChildStop", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // (a) provider-retry during Turn 2
  {
    let pollCount = 0;
    let spawnCount = 0;
    let marker = "";
    let callId = "";

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("claude-code")],
        models: async () => makeModelsResponse("claude-sonnet-4-6"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      plugins: {
        callRpc: async <TOutput>({ method }: { method: string }): Promise<TOutput> => {
          if (method === "decision.get") {
            return { requestId: "req_es5a_2", willRetry: true, sendAt: Date.now() + 20 } as TOutput;
          }
          return {} as TOutput;
        },
      },
      threads: {
        spawn: async (args) => {
          spawnCount += 1;
          marker =
            extractMarkerFromSpawnInput(
              args.input as Array<{ type: string; text?: string; visibility?: string }>,
            ) ?? "";
          const row = sqlite
            .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
            .get(marker) as { call_id: string };
          callId = row.call_id;
          return makeThreadResponse({
            id: "thr_child_es5a",
            projectId: args.projectId,
            parentThreadId: args.parentThreadId ?? null,
            environmentId: "env_1",
            providerId: args.providerId,
            status: "idle",
            runtime: threadRuntime("idle"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es5a",
            environmentId: pollCount >= 2 ? "env_wt_5a" : "env_1",
            status: pollCount === 2 || pollCount === 3 ? "error" : "idle",
            runtime: threadRuntime(pollCount === 2 || pollCount === 3 ? "error" : "idle"),
          }),
        list: async () => [],
        output: async () => ({ output: null }),
        stop: async () => stopOk(),
        events: {
          list: async ({ threadId, afterSeq }) => {
            pollCount += 1;
            const events: ThreadEventRow[] = [
              evRequested(threadId, 1, {
                requestId: "req_es5a_1",
                marker,
                text: "Switch then run",
                execution: {
                  model: "claude-sonnet-4-6",
                  reasoningLevel: "medium",
                  serviceTier: "default",
                  permissionMode: "auto",
                  source: "client/thread/start",
                },
              }),
              evAccepted(threadId, 2, "req_es5a_1", "turn_1"),
              evToolCallCompleted(threadId, 3, "turn_1", {
                tool: "mcp__bb-bridge__update_environment_directory",
                arguments: { path: "/repo/wt5a" },
                result: "Environment directory updated to /repo/wt5a",
              }),
              evAgentMessage(threadId, 4, "turn_1", "Switched dir"),
              evTurnCompleted(threadId, 5, "turn_1", "completed"),
            ];
            if (pollCount >= 2) {
              events.push(
                evRequested(threadId, 6, {
                  requestId: "req_es5a_2",
                  source: "tell",
                  initiator: "system",
                  senderThreadId: null,
                  systemMessageKind: "environment-directory-updated",
                  systemMessageSubject: { kind: "directory", path: "/repo/wt5a" },
                  text: "Continue in wt5a",
                  execution: {
                    model: "claude-sonnet-4-6",
                    reasoningLevel: "medium",
                    serviceTier: "default",
                    permissionMode: "auto",
                    source: "client/turn/start",
                  },
                }),
                evAccepted(threadId, 7, "req_es5a_2", "turn_2"),
                evProviderError(threadId, 8, "turn_2", {
                  category: "overloaded",
                  httpStatusCode: 529,
                  message: "Overloaded during Turn 2",
                  willRetry: true,
                }),
                evTurnCompleted(threadId, 9, "turn_2", "failed", "Overloaded during Turn 2"),
              );
            }
            if (pollCount >= 4) {
              events.push(
                evRequested(threadId, 10, {
                  requestId: "req_es5a_2b",
                  retryOfRequestId: "req_es5a_2",
                  text: "Retried Turn 2",
                  execution: {
                    model: "claude-sonnet-4-6",
                    reasoningLevel: "medium",
                    serviceTier: "default",
                    permissionMode: "auto",
                    source: "client/turn/start",
                  },
                }),
                evAccepted(threadId, 11, "req_es5a_2b", "turn_2b"),
                evAgentMessage(threadId, 12, "turn_2b", "Turn 2b retried output"),
                evTurnCompleted(threadId, 13, "turn_2b", "completed"),
              );
            }
            return queryMockEvents(events, { afterSeq });
          },
        },
        queuedMessages: {
          list: async () =>
            pollCount >= 2 && pollCount < 4
              ? [
                  makeQueueEntry({
                    id: "q_retry_es5a",
                    threadId: "thr_child_es5a",
                    state: "waiting",
                    payload: {
                      kind: "retry",
                      attempt: 1,
                      reason: "overloaded",
                      retryOfTurnRequestId: "req_es5a_2",
                    },
                  }),
                ]
              : [],
        },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      pollIntervalMs: 5,
      retryDecisionWaitMs: 5_000,
      envSwitchContinuationWaitMs: 5_000,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_es5a",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "claude-code", model: "claude-sonnet-4-6" }),
    });

    const res = await adapter.run({
      runtimeId: "claude-code",
      providerId: "claude-code",
      transport: RuntimeTransport.SDK,
      projectRoot: tmpRoot,
      workflowKind: "implementer",
      prompt: "Implement feature",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es5a" },
    });

    assert.equal(spawnCount, 1);
    assert.equal(res.outputText, "Turn 2b retried output");
    const call = getRuntimeCallById(sqlite, callId)!;
    assert.equal(call.switchedEnvironmentId, "env_wt_5a");
    assert.equal(call.pendingEnvSwitchTurnId, null);
  }

  // (b) manual-stop during Turn 2 triggers onManualChildStop
  {
    let pollCount = 0;
    let marker = "";
    let callId = "";
    const manualStoppedTasks: string[] = [];

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          marker =
            extractMarkerFromSpawnInput(
              args.input as Array<{ type: string; text?: string; visibility?: string }>,
            ) ?? "";
          const row = sqlite
            .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
            .get(marker) as { call_id: string };
          callId = row.call_id;
          return makeThreadResponse({
            id: "thr_child_es5b",
            projectId: args.projectId,
            parentThreadId: args.parentThreadId ?? null,
            environmentId: "env_1",
            providerId: args.providerId,
            status: "idle",
            runtime: threadRuntime("idle"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es5b",
            environmentId: pollCount >= 2 ? "env_wt_5b" : "env_1",
            status: "idle",
            runtime: threadRuntime("idle"),
          }),
        list: async () => [],
        output: async () => ({ output: null }),
        stop: async () => stopOk(),
        events: {
          list: async ({ threadId, afterSeq }) => {
            pollCount += 1;
            const events: ThreadEventRow[] = [
              evRequested(threadId, 1, {
                requestId: "req_es5b_1",
                marker,
                text: "Switch then work",
              }),
              evAccepted(threadId, 2, "req_es5b_1", "turn_1"),
              evToolCallCompleted(threadId, 3, "turn_1", {
                tool: "update_environment_directory",
                server: "bb-bridge",
                arguments: { path: "/repo/wt5b" },
                result: "Environment directory updated to /repo/wt5b",
              }),
              evAgentMessage(threadId, 4, "turn_1", "Switched dir"),
              evTurnCompleted(threadId, 5, "turn_1", "completed"),
            ];
            if (pollCount >= 2) {
              events.push(
                evRequested(threadId, 6, {
                  requestId: "req_es5b_2",
                  source: "tell",
                  initiator: "system",
                  senderThreadId: null,
                  systemMessageKind: "environment-directory-updated",
                  systemMessageSubject: { kind: "directory", path: "/repo/wt5b" },
                  text: "Continue in wt5b",
                }),
                evAccepted(threadId, 7, "req_es5b_2", "turn_2"),
                evTurnStarted(threadId, 8, "turn_2"),
                {
                  id: `ev_${threadId}_9`,
                  threadId,
                  seq: 9,
                  createdAt: 10_009,
                  scope: { kind: "thread" },
                  type: "system/thread/interrupted",
                  data: { reason: "manual-stop" },
                },
                evTurnCompleted(threadId, 10, "turn_2", "interrupted"),
              );
            }
            return queryMockEvents(events, { afterSeq });
          },
        },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      pollIntervalMs: 5,
      envSwitchContinuationWaitMs: 5_000,
      onManualChildStop: (taskId) => {
        manualStoppedTasks.push(taskId);
      },
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_es5b",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    });

    await assert.rejects(
      () =>
        adapter.run({
          runtimeId: "codex",
          providerId: "codex",
          transport: RuntimeTransport.SDK,
          projectRoot: tmpRoot,
          workflowKind: "implementer",
          prompt: "Implement feature",
          usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es5b" },
        }),
      (err: unknown) => err instanceof RuntimeExecutionError,
    );

    assert.deepEqual(manualStoppedTasks, ["task_es5b"]);
    const call = getRuntimeCallById(sqlite, callId)!;
    assert.equal(call.state, "cancelled");
    assert.equal(call.stopRequested, true);
  }
});

test("EnvSwitch 6: Negative controls — failed/subagent toolCalls do not arm wait, and foreign/non-switch requests never link into requestGraph", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // Unit assertions on isSuccessfulEnvDirectoryUpdateToolCall
  assert.equal(
    isSuccessfulEnvDirectoryUpdateToolCall({
      type: "toolCall",
      id: "tc_failed",
      tool: "update_environment_directory",
      status: "failed",
    }),
    false,
  );
  assert.equal(
    isSuccessfulEnvDirectoryUpdateToolCall({
      type: "toolCall",
      id: "tc_err",
      tool: "update_environment_directory",
      status: "completed",
      error: "Permission denied",
    }),
    false,
  );
  assert.equal(
    isSuccessfulEnvDirectoryUpdateToolCall({
      type: "toolCall",
      id: "tc_subagent",
      tool: "update_environment_directory",
      status: "completed",
      parentToolCallId: "parent_tool_1",
    }),
    false,
  );
  assert.equal(
    isSuccessfulEnvDirectoryUpdateToolCall({
      type: "toolCall",
      id: "tc_codemode_fail",
      tool: "codemode",
      status: "completed",
      arguments: { code: "await tools.update_environment_directory({ path: '/x' })" },
      result: "Error: path outside workspace",
    }),
    false,
  );

  // Reducer: foreign user message & non-switch system message never link into requestGraph
  {
    const marker = "aifh_neg_foreign";
    const init = createInitialCallReducerState({ marker, bbThreadId: "thr_neg" });
    const after = reduceCallEvents(init, [
      evRequested("thr_neg", 1, { requestId: "req_neg_1", marker, text: "Start" }),
      evAccepted("thr_neg", 2, "req_neg_1", "turn_1"),
      evAgentMessage("thr_neg", 3, "turn_1", "Turn 1 done"),
      evTurnCompleted("thr_neg", 4, "turn_1", "completed"),
      evRequested("thr_neg", 5, {
        requestId: "req_foreign_user",
        initiator: "user",
        senderThreadId: null,
        source: "tell",
        text: "Side user prompt",
      }),
      evRequested("thr_neg", 6, {
        requestId: "req_sys_other",
        initiator: "system",
        senderThreadId: null,
        source: "tell",
        systemMessageKind: "tool-result-delivered",
        text: "Other system message",
      }),
    ]);

    assert.equal(after.foreignActivityDetected, true);
    assert.equal(after.confirmedForeignActivity, true);
    assert.deepEqual(after.envSwitchContinuationRequestIds, []);
    assert.equal("req_foreign_user" in after.requestGraph, false);
    assert.equal("req_sys_other" in after.requestGraph, false);
  }

  // Adapter: failed toolCall and subagent toolCall complete immediately on Turn 1 without waiting
  for (const negCase of [
    {
      taskId: "task_es6_failed",
      threadId: "thr_child_es6_failed",
      toolOpts: {
        tool: "update_environment_directory",
        status: "failed" as const,
        error: "Directory missing",
      },
    },
    {
      taskId: "task_es6_subagent",
      threadId: "thr_child_es6_subagent",
      toolOpts: {
        tool: "update_environment_directory",
        status: "completed" as const,
        parentToolCallId: "parent_tc_1",
      },
    },
  ]) {
    let eventsListCalls = 0;
    let marker = "";
    let callId = "";

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          marker =
            extractMarkerFromSpawnInput(
              args.input as Array<{ type: string; text?: string; visibility?: string }>,
            ) ?? "";
          const row = sqlite
            .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
            .get(marker) as { call_id: string };
          callId = row.call_id;
          return makeThreadResponse({
            id: negCase.threadId,
            projectId: args.projectId,
            parentThreadId: args.parentThreadId ?? null,
            environmentId: "env_1",
            providerId: args.providerId,
            status: "idle",
            runtime: threadRuntime("idle"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es6",
            environmentId: "env_1",
            status: "idle",
            runtime: threadRuntime("idle"),
          }),
        list: async () => [],
        output: async () => ({ output: null }),
        stop: async () => stopOk(),
        events: {
          list: async ({ threadId, afterSeq }) => {
            eventsListCalls += 1;
            if (eventsListCalls > 1) return [];
            return queryMockEvents(
              [
                evRequested(threadId, 1, {
                  requestId: `req_${negCase.taskId}_1`,
                  marker,
                  text: "Work",
                }),
                evAccepted(threadId, 2, `req_${negCase.taskId}_1`, "turn_1"),
                evToolCallCompleted(threadId, 3, "turn_1", negCase.toolOpts),
                evAgentMessage(threadId, 4, "turn_1", "Immediate Turn 1 result"),
                evTurnCompleted(threadId, 5, "turn_1", "completed"),
              ],
              { afterSeq },
            );
          },
        },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      pollIntervalMs: 5,
      envSwitchContinuationWaitMs: 60_000,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_es6",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    });

    const res = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      projectRoot: tmpRoot,
      workflowKind: "implementer",
      prompt: "Run task",
      usageContext: { source: UsageSource.SUBAGENT, taskId: negCase.taskId },
    });

    assert.equal(res.outputText, "Immediate Turn 1 result");
    assert.equal(eventsListCalls, 1, "must complete on Turn 1 without polling for continuation");
    const call = getRuntimeCallById(sqlite, callId)!;
    assert.equal(call.pendingEnvSwitchTurnId, null);
    assert.equal(call.switchedEnvironmentId, null);
  }
});

test("EnvSwitch 7: Bounded continuation wait times out cleanly when Turn 2 never arrives and completes with Turn 1 settled output", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  let fakeNowMs = 200_000;
  let pollCount = 0;
  let marker = "";
  let callId = "";

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        marker =
          extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          ) ?? "";
        const row = sqlite
          .prepare("SELECT call_id FROM aifh_runtime_calls WHERE marker = ?")
          .get(marker) as { call_id: string };
        callId = row.call_id;
        return makeThreadResponse({
          id: "thr_child_es7_timeout",
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: "env_1",
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es7",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollCount += 1;
          if (pollCount >= 2) {
            fakeNowMs += 60;
            return [];
          }
          return queryMockEvents(
            [
              evRequested(threadId, 1, {
                requestId: "req_es7_1",
                marker,
                text: "Switch without follow-up",
              }),
              evAccepted(threadId, 2, "req_es7_1", "turn_1"),
              evToolCallCompleted(threadId, 3, "turn_1", {
                tool: "update_environment_directory",
                server: "bb-bridge",
                arguments: { path: "/repo/wt_timeout" },
                result: "Environment directory updated to /repo/wt_timeout",
              }),
              evAgentMessage(threadId, 4, "turn_1", "Turn 1 settled fallback output"),
              evTurnCompleted(threadId, 5, "turn_1", "completed"),
            ],
            { afterSeq },
          );
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 50,
    now: () => fakeNowMs,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es7",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
  });

  const res = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Run task",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es7" },
  });

  assert.equal(res.outputText, "Turn 1 settled fallback output");
  const call = getRuntimeCallById(sqlite, callId)!;
  assert.equal(call.state, "completed");
  assert.equal(call.pendingEnvSwitchTurnId, null);
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "warn" &&
        l.line.includes("[handoff:runtime]") &&
        l.line.includes("Environment-directory continuation wait timed out"),
    ),
  );
});

test("EnvSwitch 8: Crash recovery reconcile holds barrier during Turn 1->2 gap, recovers Turn 2 via seq-0 replay, and executeCall reattach completes Turn 2", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  const baseMs = Date.parse("2026-12-11T10:00:00.000Z");
  let fakeNowMs = baseMs + 5_000;

  // Bootstrap parent thread + task via threadBridge (populate parent events after enable so activation_since_seq=0)
  const parentEvents = new Map<string, ThreadEventRow[]>();

  let childPhase: "gap" | "turn2_done" = "gap";
  let childEnv = "env_1";
  const childMarker = "aifh_es8_reconcile";

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("crash recovery must not respawn child thread");
      },
      send: async () => {
        throw new Error("crash recovery must not send new turn");
      },
      archive: async () => ({ archivedCount: 0, threadIds: [] } as never),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es8",
          environmentId: threadId === "thr_child_es8_rec" ? childEnv : "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          if (threadId === "thr_parent_es8") {
            return queryMockEvents(parentEvents.get(threadId) ?? [], { afterSeq });
          }
          if (threadId === "thr_child_es8_rec") {
            const events: ThreadEventRow[] = [
              evRequested(threadId, 1, {
                requestId: "req_es8_1",
                marker: childMarker,
                text: "Switch dir",
              }),
              evAccepted(threadId, 2, "req_es8_1", "turn_1"),
              evToolCallCompleted(threadId, 3, "turn_1", {
                tool: "update_environment_directory",
                server: "bb-bridge",
                arguments: { path: "/repo/wt_es8" },
                result: "Environment directory updated to /repo/wt_es8",
              }),
              evAgentMessage(threadId, 4, "turn_1", "Interim Turn 1 gap message"),
              evTurnCompleted(threadId, 5, "turn_1", "completed"),
            ];
            if (childPhase === "turn2_done") {
              events.push(
                evRequested(threadId, 6, {
                  requestId: "req_es8_2",
                  source: "tell",
                  initiator: "system",
                  senderThreadId: null,
                  systemMessageKind: "environment-directory-updated",
                  systemMessageSubject: { kind: "directory", path: "/repo/wt_es8" },
                  text: "Continue in wt_es8",
                }),
                evAccepted(threadId, 7, "req_es8_2", "turn_2"),
                evAgentMessage(threadId, 8, "turn_2", "Recovered Turn 2 offline output"),
                evTurnCompleted(threadId, 9, "turn_2", "completed"),
              );
            }
            return queryMockEvents(events, { afterSeq });
          }
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 10,
    envSwitchContinuationWaitMs: 15_000,
    now: () => fakeNowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  await engine.threadBridge.enable({
    threadId: "thr_parent_es8",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
    grilling: false,
  });
  parentEvents.set("thr_parent_es8", [
    evRequested("thr_parent_es8", 1, {
      requestId: "req_parent_es8",
      initiator: "user",
      senderThreadId: null,
      text: "Task for env switch crash recovery",
    }),
    evAccepted("thr_parent_es8", 2, "req_parent_es8", "turn_parent_es8"),
  ]);
  const intake = await engine.threadBridge.ensureIntake("thr_parent_es8");
  assert.ok(intake.taskId);

  createRuntimeCall(sqlite, {
    callId: "call_es8_reconcile",
    taskId: intake.taskId,
    stageAttemptId: "attempt_es8_1",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_child_es8_rec",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    rootRequestId: "req_es8_1",
    turnId: "turn_1",
    pendingEnvSwitchTurnId: "turn_1",
    marker: childMarker,
    cursorSeq: 0,
    state: "running",
    now: new Date(baseMs).toISOString(),
  });

  // 8a-1: Gap between Turn 1 and Turn 2 -> holds barrier, does NOT complete on Turn 1
  const gapSummary = await engine.reconcileNow();
  assert.equal(gapSummary.heldBarriers, 1);
  assert.equal(gapSummary.settledOrphaned, 0);
  const callDuringGap = getRuntimeCallById(sqlite, "call_es8_reconcile")!;
  assert.equal(callDuringGap.state, "running");
  assert.equal(callDuringGap.cursorSeq, 5);
  assert.equal(callDuringGap.pendingEnvSwitchTurnId, "turn_1");
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("[handoff:engine]") &&
        l.line.includes("Holding orphaned call barrier during environment-directory continuation gap"),
    ),
  );

  // 8a-2: Turn 2 completes while offline (cursorSeq still 5 -> triggers seq-0 replay!)
  childPhase = "turn2_done";
  childEnv = "env_switched_wt_es8";
  const recoveredSummary = await engine.reconcileNow();
  assert.equal(recoveredSummary.settledOrphaned, 1);
  const recoveredCall = getRuntimeCallById(sqlite, "call_es8_reconcile")!;
  assert.equal(recoveredCall.state, "completed");
  assert.equal(recoveredCall.resultText, "Recovered Turn 2 offline output");
  assert.equal(recoveredCall.pendingEnvSwitchTurnId, null);
  assert.equal(recoveredCall.switchedEnvironmentId, "env_switched_wt_es8");
  assert.equal(recoveredCall.environmentId, "env_1");
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("[handoff:engine]") &&
        l.line.includes("Replaying child thread events from seq 0 during reconcile"),
    ),
  );

  // 8b: executeCall reattach with existingInFlight (pendingEnvSwitchTurnId + cursorSeq past prior turn)
  const reattachMarker = "aifh_es8_reattach";
  createRuntimeCall(sqlite, {
    callId: "call_es8_reattach",
    taskId: intake.taskId,
    stageAttemptId: "attempt_es8_reattach",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_child_es8_reattach",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    rootRequestId: "req_es8_r1",
    turnId: "turn_1",
    pendingEnvSwitchTurnId: "turn_1",
    marker: reattachMarker,
    cursorSeq: 15,
    state: "running",
    now: new Date(baseMs).toISOString(),
  });

  let reattachSpawns = 0;
  let reattachSends = 0;
  const reattachEvents: ThreadEventRow[] = [
    evRequested("thr_child_es8_reattach", 11, {
      requestId: "req_es8_r1",
      marker: reattachMarker,
      text: "Switch in resumed thread",
    }),
    evAccepted("thr_child_es8_reattach", 12, "req_es8_r1", "turn_1"),
    evToolCallCompleted("thr_child_es8_reattach", 13, "turn_1", {
      tool: "update_environment_directory",
      server: "bb-bridge",
      arguments: { path: "/repo/wt_reattach" },
      result: "Environment directory updated to /repo/wt_reattach",
    }),
    evAgentMessage("thr_child_es8_reattach", 14, "turn_1", "Interim reattach Turn 1"),
    evTurnCompleted("thr_child_es8_reattach", 15, "turn_1", "completed"),
    evRequested("thr_child_es8_reattach", 16, {
      requestId: "req_es8_r2",
      source: "tell",
      initiator: "system",
      senderThreadId: null,
      systemMessageKind: "environment-directory-updated",
      systemMessageSubject: { kind: "directory", path: "/repo/wt_reattach" },
      text: "Continue in wt_reattach",
    }),
    evAccepted("thr_child_es8_reattach", 17, "req_es8_r2", "turn_2"),
    evAgentMessage(
      "thr_child_es8_reattach",
      18,
      "turn_2",
      "Reattached Turn 2 final output",
    ),
    evTurnCompleted("thr_child_es8_reattach", 19, "turn_2", "completed"),
  ];

  const reattachAdapter = createBbRuntimeAdapter({
    sdk: {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async () => {
          reattachSpawns += 1;
          throw new Error("reattach must not spawn");
        },
        send: async () => {
          reattachSends += 1;
          throw new Error("reattach must not send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es8",
            environmentId: "env_reattach_wt",
            status: "idle",
            runtime: threadRuntime("idle"),
          }),
        list: async () => [],
        output: async () => ({ output: null }),
        stop: async () => stopOk(),
        events: {
          list: async ({ afterSeq }) => queryMockEvents(reattachEvents, { afterSeq }),
        },
        queuedMessages: { list: async () => [] },
      },
    },
    sqlite,
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 5_000,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es8",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
  });

  const reattachRes = await reattachAdapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectRoot: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement feature",
    options: { stageAttemptId: "attempt_es8_reattach", logicalSlot: "implementer" },
    usageContext: { source: UsageSource.SUBAGENT, taskId: intake.taskId },
  });

  assert.equal(reattachSpawns, 0);
  assert.equal(reattachSends, 0);
  assert.equal(reattachRes.outputText, "Reattached Turn 2 final output");
  const reattachedCall = getRuntimeCallById(sqlite, "call_es8_reattach")!;
  assert.equal(reattachedCall.state, "completed");
  assert.equal(reattachedCall.switchedEnvironmentId, "env_reattach_wt");
  assert.equal(reattachedCall.pendingEnvSwitchTurnId, null);
});

test("EnvSwitch 9: Switched-environment archiver archives verified unmanaged worktree, skips managed worktrees and unavailable environments.get, and rejects unverified mismatch", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  const nowIso = "2026-12-11T10:00:00.000Z";

  // (a) Verified switched unmanaged worktree -> archived
  createRuntimeCall(sqlite, {
    callId: "call_es9_unmanaged",
    taskId: "task_es9",
    stageAttemptId: "sa_es9_1",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_orig",
    switchedEnvironmentId: "env_unmanaged_wt",
    marker: "m_es9_1",
    bbThreadId: "thr_es9_unmanaged",
    state: "completed",
    now: nowIso,
  });

  // (b) Managed worktrees (all 4 shapes) -> skipped
  const managedCases = [
    {
      callId: "call_es9_m1",
      threadId: "thr_es9_m1",
      envId: "env_es9_m1",
      envInfo: { isWorktree: true, managed: true, environmentProviderId: null },
    },
    {
      callId: "call_es9_m2",
      threadId: "thr_es9_m2",
      envId: "env_es9_m2",
      envInfo: { isWorktree: true, managed: undefined, environmentProviderId: null },
    },
    {
      callId: "call_es9_m3",
      threadId: "thr_es9_m3",
      envId: "env_es9_m3",
      envInfo: { isWorktree: false, managed: false, environmentProviderId: "git-worktree" },
    },
    {
      callId: "call_es9_m4",
      threadId: "thr_es9_m4",
      envId: "env_es9_m4",
      envInfo: { isWorktree: true, managed: false, environmentProviderId: "aif-chat-worktree" },
    },
  ];
  for (let i = 0; i < managedCases.length; i += 1) {
    const mc = managedCases[i]!;
    createRuntimeCall(sqlite, {
      callId: mc.callId,
      taskId: "task_es9",
      stageAttemptId: `sa_es9_m_${i}`,
      workflowKind: "implementer",
      logicalSlot: `implementer_${i}`,
      iteration: 1,
      providerId: "codex",
      model: "gpt-5.4",
      environmentId: "env_orig",
      switchedEnvironmentId: mc.envId,
      marker: `m_es9_m_${i}`,
      bbThreadId: mc.threadId,
      state: "completed",
      now: nowIso,
    });
  }

  // (d) Unverified mismatch (switchedEnvironmentId: null, child.environmentId !== call.environmentId) -> skipped
  createRuntimeCall(sqlite, {
    callId: "call_es9_mismatch",
    taskId: "task_es9",
    stageAttemptId: "sa_es9_mismatch",
    workflowKind: "implementer",
    logicalSlot: "implementer_mismatch",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_orig",
    switchedEnvironmentId: null,
    marker: "m_es9_mismatch",
    bbThreadId: "thr_es9_mismatch",
    state: "completed",
    now: nowIso,
  });

  const archivedThreads: string[] = [];
  const threadEnvMap: Record<string, string> = {
    thr_es9_unmanaged: "env_unmanaged_wt",
    thr_es9_mismatch: "env_other",
    ...Object.fromEntries(managedCases.map((m) => [m.threadId, m.envId])),
  };
  const envInfoMap: Record<string, Record<string, unknown>> = {
    env_unmanaged_wt: { isWorktree: true, managed: false, environmentProviderId: null },
    ...Object.fromEntries(managedCases.map((m) => [m.envId, m.envInfo])),
  };

  const sdkWithEnvGet: ChildArchiverSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es9",
          environmentId: threadEnvMap[threadId]!,
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      archive: async ({ threadId }) => {
        archivedThreads.push(threadId);
        return { archivedThreadIds: [threadId], ok: true };
      },
      queuedMessages: { list: async () => [] },
    },
    environments: {
      get: async ({ environmentId }) =>
        ({
          id: environmentId,
          projectId: "bb_proj_1",
          hostId: "host_1",
          path: tmpRoot,
          status: "ready",
          ...(envInfoMap[environmentId] ?? {}),
        }) as never,
    },
  };

  const summary1 = await archiveFinishedHandoffChildren({
    sqlite,
    sdk: sdkWithEnvGet,
    getParentThreadId: () => "thr_parent_es9",
  });

  assert.equal(summary1.archived, 1);
  assert.equal(summary1.skipped, 5);
  assert.deepEqual(archivedThreads, ["thr_es9_unmanaged"]);
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "debug" &&
        l.line.includes("[handoff:archiver]") &&
        l.line.includes("Accepted verified switched unmanaged environment for archive"),
    ),
  );
  const worktreeWarns = capturedLogs.filter(
    (l) =>
      l.level === "warn" &&
      l.line.includes("[handoff:archiver]") &&
      l.line.includes("Skipped archive on worktree environment"),
  );
  assert.equal(worktreeWarns.length, 4);
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "warn" &&
        l.line.includes("[handoff:archiver]") &&
        l.line.includes("Skipped archive due to thread identity or environment mismatch"),
    ),
  );

  // (c) Switched environment when sdk.environments.get is omitted -> fail closed, skipped
  createRuntimeCall(sqlite, {
    callId: "call_es9_no_env_api",
    taskId: "task_es9_c",
    stageAttemptId: "sa_es9_c",
    workflowKind: "implementer",
    logicalSlot: "implementer_c",
    iteration: 1,
    providerId: "codex",
    model: "gpt-5.4",
    environmentId: "env_orig",
    switchedEnvironmentId: "env_unmanaged_wt",
    marker: "m_es9_c",
    bbThreadId: "thr_es9_no_env_api",
    state: "completed",
    now: nowIso,
  });

  const archivedWithoutEnvApi: string[] = [];
  const summary2 = await archiveFinishedHandoffChildren({
    sqlite,
    sdk: {
      threads: {
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_es9",
            environmentId: threadId === "thr_es9_no_env_api" ? "env_unmanaged_wt" : threadEnvMap[threadId]!,
            status: "idle",
            runtime: threadRuntime("idle"),
          }),
        archive: async ({ threadId }) => {
          archivedWithoutEnvApi.push(threadId);
          return { archivedThreadIds: [threadId], ok: true };
        },
        queuedMessages: { list: async () => [] },
      },
    },
    getParentThreadId: () => "thr_parent_es9",
  });

  assert.equal(summary2.archived, 0);
  assert.deepEqual(archivedWithoutEnvApi, []);
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "warn" &&
        l.line.includes("[handoff:archiver]") &&
        l.line.includes("Skipped archive on switched environment: environments.get unavailable"),
    ),
  );
});

test("CommitStatus 1: reconcileNow recovers stale pending and orphaned running commit states on done tasks without touching live commits", async (t) => {
  const { sqlite, tmpRoot, capturedLogs } = setupTestEnv(t);
  const project = createProject({
    name: "commit-reconcile-proj",
    rootPath: tmpRoot,
  })!;

  const stalePendingTask = (await createTask({
    projectId: project.id,
    title: "Stale pending commit after rework_requested",
    description: "Reproduces thr_cyxkupw85w stuck done/pending",
  }))!;
  updateTaskStatus(stalePendingTask.id, "done", {
    autoQueueCommitStatus: "pending",
  });

  const orphanedRunningTask = (await createTask({
    projectId: project.id,
    title: "Orphaned running commit after server restart",
    description: "Reproduces server restart mid background commit",
  }))!;
  updateTaskStatus(orphanedRunningTask.id, "done", {
    autoQueueCommitStatus: "running",
  });

  const liveRunningTask = (await createTask({
    projectId: project.id,
    title: "Live running commit with active abort controller",
    description: "Negative control: active in-process commit must stay running",
  }))!;
  updateTaskStatus(liveRunningTask.id, "done", {
    autoQueueCommitStatus: "running",
  });
  setActiveStageAbortController(liveRunningTask.id, new AbortController());
  t.after(() => setActiveStageAbortController(liveRunningTask.id, null));

  const implementingWithPending = (await createTask({
    projectId: project.id,
    title: "Implementing task with legacy pending flag",
    description: "Non-done task must not appear committing in linked run view",
  }))!;
  updateTaskStatus(implementingWithPending.id, "implementing", {
    autoQueueCommitStatus: "pending",
  });
  ensureHandoffServerTables(sqlite);
  const linkedView = buildHandoffLinkedRunView(sqlite, {
    origin_thread_id: "thr_origin_cs1",
    handoff_thread_id: "thr_handoff_cs1",
    task_id: implementingWithPending.id,
    plan_path: ".ai-factory/plans/test.md",
    plan_title: "Test plan",
    verify_only: 0,
    created_at: "2026-12-11T14:30:00.000Z",
    updated_at: "2026-12-11T14:30:00.000Z",
    imported_at: null,
    imported_task_updated_at: null,
  });
  assert.ok(linkedView);
  assert.equal(linkedView.status, "implementing");
  assert.equal(linkedView.needsAttention, false);
  assert.equal(linkedView.attentionReason, null);

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("should not spawn");
      },
      send: async () => {
        throw new Error("should not send");
      },
      archive: async () => ({ archivedThreadIds: [], ok: true }),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const handle = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    now: () => Date.parse("2026-12-11T14:40:00.000Z"),
  });
  t.after(async () => {
    await handle.stop();
  });

  await handle.reconcileNow();

  const healedPending = findTaskById(stalePendingTask.id)!;
  assert.equal(healedPending.autoQueueCommitStatus, null);
  const pendingActions = computePermittedActionsForTask(healedPending);
  assert.ok(pendingActions.includes("approve_done"), `expected approve_done, got ${pendingActions.join(",")}`);
  assert.ok(pendingActions.includes("request_changes"));

  const healedRunning = findTaskById(orphanedRunningTask.id)!;
  assert.equal(healedRunning.autoQueueCommitStatus, "failed");
  assert.ok(healedRunning.autoQueueCommitError && healedRunning.autoQueueCommitError.length > 0);
  const runningActions = computePermittedActionsForTask(healedRunning);
  assert.ok(runningActions.includes("approve_done"), `expected approve_done, got ${runningActions.join(",")}`);

  const untouchedLive = findTaskById(liveRunningTask.id)!;
  assert.equal(untouchedLive.autoQueueCommitStatus, "running");
  assert.deepEqual(computePermittedActionsForTask(untouchedLive), []);

  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "warn" &&
        l.line.includes("[handoff:engine]") &&
        l.line.includes("Cleared stale pending commit status"),
    ),
  );
  assert.ok(
    capturedLogs.some(
      (l) =>
        l.level === "warn" &&
        l.line.includes("[handoff:engine]") &&
        l.line.includes("Marked orphaned running commit as failed"),
    ),
  );
});

test("EnvSwitch 7b: Continuation timeout waits while queuedMessages holds a live queued turn, then captures Turn 2", async (t) => {
  const { sqlite, capturedLogs } = setupTestEnv(t);
  let fakeNowMs = Date.parse("2026-12-11T12:00:00.000Z");
  let marker = "";
  let pollCount = 0;
  let queueChecks = 0;
  let turn2Delivered = false;
  let childEnv = "env_orig";

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (input) => {
        marker = extractMarkerFromSpawnInput(input.input ?? []) ?? "";
        return makeThreadResponse({
          id: "thr_es7b_child",
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es7b",
          environmentId: "env_orig",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("should not call send");
      },
      archive: async () => ({ archivedThreadIds: [], ok: true }),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_es7b",
          environmentId: childEnv,
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          pollCount += 1;
          if (pollCount >= 2 && !turn2Delivered) {
            fakeNowMs += 200;
          }
          const events: ThreadEventRow[] = [
            evRequested(threadId, 1, {
              requestId: "req_es7b_1",
              marker,
              text: "Switch dir and work",
            }),
            evAccepted(threadId, 2, "req_es7b_1", "turn_1"),
            evToolCallCompleted(threadId, 3, "turn_1", {
              tool: "update_environment_directory",
              server: "bb-bridge",
              arguments: { path: "/repo/.worktrees/es7b" },
              result: "Environment directory updated to /repo/.worktrees/es7b",
            }),
            evAgentMessage(threadId, 4, "turn_1", "Turn 1 interim before queued Turn 2"),
            evTurnCompleted(threadId, 5, "turn_1", "completed"),
          ];
          if (turn2Delivered) {
            events.push(
              evRequested(threadId, 6, {
                requestId: "req_es7b_2",
                source: "tell",
                initiator: "system",
                senderThreadId: null,
                systemMessageKind: "environment-directory-updated",
                systemMessageSubject: { kind: "directory", path: "/repo/.worktrees/es7b" },
                text: "Continue in es7b",
              }),
              evAccepted(threadId, 7, "req_es7b_2", "turn_2"),
              evAgentMessage(threadId, 8, "turn_2", "Turn 2 final output after queue flush"),
              evTurnCompleted(threadId, 9, "turn_2", "completed"),
            );
          }
          return queryMockEvents(events, { afterSeq });
        },
      },
      queuedMessages: {
        list: async () => {
          queueChecks += 1;
          if (queueChecks <= 2) {
            // Live queued Turn 2 still pending after timeout expires
            return [makeQueueEntry({ id: "q_es7b_1", state: "queued" })];
          }
          // Queue flushes into Turn 2 on the next poll
          childEnv = "env_wt_es7b";
          turn2Delivered = true;
          return [];
        },
      },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sqlite,
    sdk,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_es7b",
      environmentId: "env_orig",
      hostId: "host_1",
      rootPath: "/repo",
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 5,
    envSwitchContinuationWaitMs: 300,
    now: () => fakeNowMs,
  });

  const res = await adapter.run({
    runtimeId: "codex",
    workflowKind: "implementer",
    prompt: "Switch directory and finish",
    options: {
      taskId: "task_es7b",
      parentThreadId: "thr_parent_es7b",
      stageAttemptId: "sa_es7b",
      logicalSlot: "implementer",
      iteration: 1,
    },
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_es7b" },
  });

  assert.equal(res.outputText, "Turn 2 final output after queue flush");
  assert.ok(queueChecks >= 2, `expected queuedMessages.list check on timeout, got ${queueChecks}`);
  assert.equal(
    capturedLogs.some((l) => l.line.includes("Environment-directory continuation wait timed out")),
    false,
    "must not time out prematurely while a queued continuation exists",
  );
});

test("CommitStatus 2: buildHandoffLinkedRunView scopes commitInProgress and commitFailed strictly to done status", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  ensureHandoffServerTables(sqlite);
  const project = createProject({ name: "linked-view-commit-scope", rootPath: tmpRoot })!;

  const makeLink = (taskId: string) => ({
    origin_thread_id: `thr_orig_${taskId}`,
    handoff_thread_id: `thr_hoff_${taskId}`,
    task_id: taskId,
    plan_path: ".ai-factory/plans/test.md",
    plan_title: "Test plan",
    verify_only: 0,
    created_at: "2026-12-11T14:30:00.000Z",
    updated_at: "2026-12-11T14:30:00.000Z",
    imported_at: null,
    imported_task_updated_at: null,
  });

  const implPending = (await createTask({ projectId: project.id, title: "Impl pending", description: "d" }))!;
  updateTaskStatus(implPending.id, "implementing", { autoQueueCommitStatus: "pending" });
  const vImplPending = buildHandoffLinkedRunView(sqlite, makeLink(implPending.id))!;
  assert.equal(vImplPending.needsAttention, false);
  assert.equal(vImplPending.attentionReason, null);

  const implFailed = (await createTask({ projectId: project.id, title: "Impl failed", description: "d" }))!;
  updateTaskStatus(implFailed.id, "implementing", { autoQueueCommitStatus: "failed" });
  const vImplFailed = buildHandoffLinkedRunView(sqlite, makeLink(implFailed.id))!;
  assert.equal(vImplFailed.needsAttention, false);
  assert.equal(vImplFailed.attentionReason, null);

  const doneRunning = (await createTask({ projectId: project.id, title: "Done running", description: "d" }))!;
  updateTaskStatus(doneRunning.id, "done", { autoQueueCommitStatus: "running" });
  const vDoneRunning = buildHandoffLinkedRunView(sqlite, makeLink(doneRunning.id))!;
  assert.equal(vDoneRunning.needsAttention, false);
  assert.equal(vDoneRunning.attentionReason, null);

  const doneFailed = (await createTask({ projectId: project.id, title: "Done failed", description: "d" }))!;
  updateTaskStatus(doneFailed.id, "done", { autoQueueCommitStatus: "failed" });
  const vDoneFailed = buildHandoffLinkedRunView(sqlite, makeLink(doneFailed.id))!;
  assert.equal(vDoneFailed.needsAttention, true);
  assert.equal(vDoneFailed.attentionReason, "Ошибка коммита · нужно решение");

  const doneIdle = (await createTask({ projectId: project.id, title: "Done idle", description: "d" }))!;
  updateTaskStatus(doneIdle.id, "done", { autoQueueCommitStatus: null });
  const vDoneIdle = buildHandoffLinkedRunView(sqlite, makeLink(doneIdle.id))!;
  assert.equal(vDoneIdle.needsAttention, true);
  assert.equal(vDoneIdle.attentionReason, "Ожидает подтверждения результата");
});

test("Block 6b: managed-worktree skips are persisted so subsequent sweeps do not loop", async (t) => {
  const { sqlite } = setupTestEnv(t);

  createRuntimeCall(sqlite, {
    callId: "call_wt_1",
    taskId: "task_wt",
    stageAttemptId: "sa_wt_1",
    workflowKind: "plan",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_wt_1",
    environmentId: "env_wt_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m_wt_1",
    state: "completed",
  });
  createRuntimeCall(sqlite, {
    callId: "call_wt_2",
    taskId: "task_wt",
    stageAttemptId: "sa_wt_2",
    workflowKind: "implement",
    logicalSlot: "coder",
    iteration: 1,
    bbThreadId: "thr_wt_2",
    environmentId: "env_wt_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "m_wt_2",
    state: "completed",
  });

  let threadGetCalls = 0;
  let envGetCalls = 0;
  const archiveCalls: string[] = [];

  const sdk: ChildArchiverSdk = {
    threads: {
      get: async ({ threadId }) => {
        threadGetCalls += 1;
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_wt",
          environmentId: "env_wt_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      archive: async ({ threadId }) => {
        archiveCalls.push(threadId);
        return { archivedThreadIds: [threadId], ok: true };
      },
      queuedMessages: { list: async () => [] },
      interactions: { list: async () => [] },
    },
    environments: {
      get: async () => {
        envGetCalls += 1;
        return { workspaceProvisionType: "managed-worktree" } as never;
      },
    },
  };

  const first = await archiveFinishedHandoffChildren({
    sqlite,
    sdk,
    getParentThreadId: () => "thr_parent_wt",
    getTaskEnvironmentId: () => "env_wt_1",
  });

  assert.equal(first.checked, 2);
  assert.equal(first.archived, 0);
  assert.equal(first.skipped, 2);
  assert.deepEqual(archiveCalls, []);
  assert.equal(threadGetCalls, 2);
  assert.equal(envGetCalls, 1);

  assert.equal(getRuntimeCallById(sqlite, "call_wt_1")?.archivedAt, null);
  assert.ok(getRuntimeCallById(sqlite, "call_wt_1")?.archiveSkippedAt !== null);
  assert.equal(getRuntimeCallById(sqlite, "call_wt_2")?.archivedAt, null);
  assert.ok(getRuntimeCallById(sqlite, "call_wt_2")?.archiveSkippedAt !== null);

  const second = await archiveFinishedHandoffChildren({
    sqlite,
    sdk,
    getParentThreadId: () => "thr_parent_wt",
    getTaskEnvironmentId: () => "env_wt_1",
  });

  assert.equal(second.checked, 0);
  assert.equal(second.skipped, 0);
  assert.equal(threadGetCalls, 2);
  assert.equal(envGetCalls, 1);
});

test("reconcileNow fences task barrier against newer stageAttemptId across delayed events.list", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const bootstrapEvents = new Map<string, ThreadEventRow[]>();
  const bootstrapSdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq, order, limit, types }) =>
          queryMockEvents(bootstrapEvents.get(threadId) ?? [], { afterSeq, order, limit, types }),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const bootstrapBridge = createHandoffThreadBridge({ sqlite, sdk: bootstrapSdk });
  await bootstrapBridge.enable({
    threadId: "thr_parent_fence",
    projectId: "bb_proj_1",
    environmentId: "env_1",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: false,
  });
  bootstrapEvents.set("thr_parent_fence", [
    evRequested("thr_parent_fence", 1, {
      requestId: "req_fence_1",
      initiator: "user",
      senderThreadId: null,
      text: "Task for attempt fencing",
    }),
    evAccepted("thr_parent_fence", 2, "req_fence_1", "turn_fence_1"),
  ]);
  const intake = await bootstrapBridge.ensureIntake("thr_parent_fence");
  assert.ok(intake.taskId);

  getDb()
    .update(tasks)
    .set({
      lockedBy: COORDINATOR_ID,
      lockedUntil: new Date(Date.now() + 60_000).toISOString(),
      stageAttemptId: "attempt_A",
    })
    .where(eq(tasks.id, intake.taskId))
    .run();

  createRuntimeCall(sqlite, {
    callId: "call_attempt_A",
    taskId: intake.taskId,
    stageAttemptId: "attempt_A",
    workflowKind: "planner",
    logicalSlot: "planner",
    iteration: 1,
    bbThreadId: "thr_child_attempt_A",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_fence_A",
    state: "running",
  });

  setActiveStageAbortController(intake.taskId, new AbortController());
  t.after(() => {
    setActiveStageAbortController(intake.taskId!, null);
  });

  let releaseEventsList!: () => void;
  const eventsListEntered = new Promise<void>((resolve) => {
    releaseEventsList = resolve;
  });
  let continueEventsList!: () => void;
  const eventsListGate = new Promise<void>((resolve) => {
    continueEventsList = resolve;
  });

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      archive: async () => ({ archivedThreadIds: [], ok: true }),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_fence",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId }) => {
          if (threadId === "thr_child_attempt_A") {
            releaseEventsList();
            await eventsListGate;
          }
          return [];
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await engine.stop();
  });

  const reconcilePromise = engine.reconcileNow();
  await eventsListEntered;

  updateRuntimeCall(sqlite, "call_attempt_A", {
    state: "completed",
    resultText: "Attempt A done",
    now: new Date().toISOString(),
  });
  getDb()
    .update(tasks)
    .set({
      lockedBy: COORDINATOR_ID,
      lockedUntil: new Date(Date.now() + 60_000).toISOString(),
      stageAttemptId: "attempt_B",
    })
    .where(eq(tasks.id, intake.taskId))
    .run();

  continueEventsList();
  const summary = await reconcilePromise;

  assert.equal(summary.heldBarriers, 0);
  const taskAfter = findTaskById(intake.taskId)!;
  assert.equal(taskAfter.stageAttemptId, "attempt_B");
  assert.equal(getRuntimeCallById(sqlite, "call_attempt_A")?.state, "completed");
});

test("reconcileNow fences pre-stop inactivity timeout against concurrent completion, attempt switch, local live stage, and cursor/activity updates", async (t) => {
  type RaceMode =
    | "completed"
    | "attempt_switch"
    | "local_abort_controller"
    | "cursor_advance"
    | "activity_advance"
    | "control_stalled";

  const modes: RaceMode[] = [
    "completed",
    "attempt_switch",
    "local_abort_controller",
    "cursor_advance",
    "activity_advance",
    "control_stalled",
  ];

  for (const mode of modes) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `aif-reconcile-prestop-${mode}-`));
    const sqlite = new Database(":memory:");
    let taskIdToClean: string | null = null;
    t.after(() => {
      if (taskIdToClean) setActiveStageAbortController(taskIdToClean, null);
      unbindDb();
      sqlite.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      resetHandoffEnv();
    });

    initHandoffCoreDb(sqlite, UPSTREAM_SHA);
    const project = createProject({ name: `PreStop Race ${mode}`, rootPath: tmpRoot })!;
    assert.ok(project);

    const createdMs = Date.parse("2026-12-27T08:00:00.000Z");
    const nowMs = createdMs + 75 * 60 * 1000; // 75m silent (> 60m ceiling)
    const createdIso = new Date(createdMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const taskId = `task_prestop_${mode}`;
    taskIdToClean = taskId;

    sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
         VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'attempt_A', ?, ?)`,
      )
      .run(
        taskId,
        project.id,
        `Pre-stop race: ${mode}`,
        new Date(nowMs + 60_000).toISOString(),
        createdIso,
        createdIso,
      );

    const call = createRuntimeCall(sqlite, {
      taskId,
      stageAttemptId: "attempt_A",
      workflowKind: "implementer",
      logicalSlot: "implementer",
      iteration: 1,
      bbThreadId: `thr_prestop_${mode}`,
      environmentId: "env_1",
      providerId: "codex",
      model: "gpt-5.4",
      marker: `aifh_prestop_${mode}`,
      cursorSeq: 3,
      lastActivityAt: createdIso,
      activeItemsJson: null,
      state: "running",
      now: createdIso,
    });

    let eventsListCalls = 0;
    let stopCalls = 0;
    const advancedActivityIso = new Date(nowMs - 1_000).toISOString();

    const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
      providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async () => {
          throw new Error("unexpected spawn");
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_prestop",
            environmentId: "env_1",
            status: stopCalls === 0 ? "active" : "idle",
            runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
          }),
        stop: async () => {
          stopCalls += 1;
          return stopOk();
        },
        archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
        list: async () => [],
        output: async () => ({ output: null }),
        events: {
          list: async () => {
            eventsListCalls += 1;
            if (eventsListCalls === 2) {
              if (mode === "completed") {
                updateRuntimeCall(sqlite, call.callId, {
                  state: "completed",
                  resultText: "Attempt A completed concurrently",
                  now: nowIso,
                });
              } else if (mode === "attempt_switch") {
                getDb()
                  .update(tasks)
                  .set({
                    lockedBy: COORDINATOR_ID,
                    lockedUntil: new Date(nowMs + 120_000).toISOString(),
                    stageAttemptId: "attempt_B",
                  })
                  .where(eq(tasks.id, taskId))
                  .run();
              } else if (mode === "local_abort_controller") {
                setActiveStageAbortController(taskId, new AbortController());
              } else if (mode === "cursor_advance") {
                updateRuntimeCall(sqlite, call.callId, {
                  cursorSeq: 4,
                  now: nowIso,
                });
              } else if (mode === "activity_advance") {
                updateRuntimeCall(sqlite, call.callId, {
                  lastActivityAt: advancedActivityIso,
                  now: nowIso,
                });
              }
            }
            return [];
          },
        },
        queuedMessages: { list: async () => [] },
      },
    };

    const engine = startHandoffCore({
      sqlite,
      sdk,
      autoStart: false,
      pollIntervalMs: 60_000,
      upstreamSha: UPSTREAM_SHA,
      now: () => nowMs,
    });
    t.after(async () => {
      await engine.stop();
    });

    const summary = await engine.reconcileNow();
    assert.equal(eventsListCalls, 2, `${mode}: expected both initial and pre-stop events.list calls`);

    const callAfter = getRuntimeCallById(sqlite, call.callId)!;
    const taskAfter = findTaskById(taskId)!;

    if (mode === "control_stalled") {
      assert.equal(stopCalls, 1, "control_stalled: genuinely silent orphan must still be stopped");
      assert.equal(summary.settledOrphaned, 1);
      assert.equal(callAfter.state, "failed");
      const blockInfo = JSON.parse(callAfter.blockInfoJson ?? "{}") as { adapterCode?: string };
      assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
    } else {
      assert.equal(stopCalls, 0, `${mode}: stale reconcile pass must NOT call threads.stop`);
      assert.equal(summary.settledOrphaned, 0, `${mode}: must not settle stale call`);
      assert.equal(summary.heldBarriers, 0, `${mode}: must skip stale pass without renewing barrier`);
      assert.equal(callAfter.errorJson, null, `${mode}: must not write inactivity errorJson`);
      assert.equal(callAfter.blockInfoJson, null, `${mode}: must not write blockInfoJson`);

      if (mode === "completed") {
        assert.equal(callAfter.state, "completed");
        assert.equal(callAfter.resultText, "Attempt A completed concurrently");
      } else if (mode === "attempt_switch") {
        assert.equal(callAfter.state, "running");
        assert.equal(taskAfter.stageAttemptId, "attempt_B");
      } else if (mode === "local_abort_controller") {
        assert.equal(callAfter.state, "running");
        setActiveStageAbortController(taskId, null);
      } else if (mode === "cursor_advance") {
        assert.equal(callAfter.state, "running");
        assert.equal(callAfter.cursorSeq, 4);
      } else if (mode === "activity_advance") {
        assert.equal(callAfter.state, "running");
        assert.equal(callAfter.lastActivityAt, advancedActivityIso);
      }
    }
  }
});

test("pollOnce does not deadlock when AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED is false", async (t) => {
  const { sqlite } = setupTestEnv(t);
  configureHandoffEnv({ AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED: false });
  t.after(() => {
    resetHandoffEnv();
  });

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      archive: async () => ({ archivedThreadIds: [], ok: true }),
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          environmentId: "env_1",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await engine.stop();
  });

  const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timed out (possible deadlock)`)), 2000),
      ),
    ]);

  const pollSummary = await withTimeout(engine.pollOnce(), "pollOnce");
  assert.equal(pollSummary.checked, 0);

  const reconcileSummary = await withTimeout(engine.reconcileNow(), "reconcileNow");
  assert.equal(reconcileSummary.checked, 0);
});

test("Regression: silent Explore vs Grilling instructions, direct SKILL.md fallback, ## handoff-brief + json fence extraction, and single-turn AskUserQuestion resolution", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  const sampleBriefObj = {
    slug: "ad-post-stats-on-delete",
    goal: "Capture post stats before deletion and clean up admin daily digest.",
    constraints: ["Capture views before Telegram message deletion."],
    outOfScope: ["Monthly reports."],
    criteria: ["Ad post deletion notice includes views and reactions."],
    decisions: [],
    references: [{ seq: 1, quote: "Пост /post9 удалён" }],
    facts: ["post-stats returns disabled without MTProto."],
    proposals: ["Run snapshot right before deletion."],
    unknowns: ["Which Telegram account owns MTPROTO_SESSION."],
    research: null,
    reconciliation: false,
  };

  // 1) Silent Explore (explore=true, grilling=false) vs Grilling (explore=true, grilling=true)
  const baseSdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_explore_reg",
          environmentId: "env_explore_reg",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: { list: async () => [] },
      queuedMessages: { list: async () => [] },
    },
  };
  const bridge = createHandoffThreadBridge({ sqlite, sdk: baseSdk });

  await bridge.enable({
    threadId: "thr_silent_explore",
    projectId: "proj_explore_reg",
    environmentId: "env_explore_reg",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: false,
    providerId: "claude-code",
  });
  const silentPrompt = bridge.instructions("thr_silent_explore", {
    providerId: "claude-code",
    supportsNativeUserQuestion: false,
    nativeGrilling: null,
  });
  assert.ok(silentPrompt.includes("/aif-explore"), "silent explore must reference /aif-explore");
  assert.ok(!silentPrompt.includes("--grilling"), "silent explore must not pass --grilling");
  assert.ok(!silentPrompt.includes("Веди интервью"), "silent explore must not instruct running an interview");
  assert.ok(
    !silentPrompt.includes("Пока решений недостаточно, задай вопрос"),
    "silent explore must not ask the owner questions",
  );
  assert.ok(
    !silentPrompt.includes("bb-bridge:AskUserQuestion"),
    "silent explore must not append AskUserQuestion hint when grilling is disabled",
  );
  assert.ok(
    !silentPrompt.includes("Дополнение aif-ext-grilling"),
    "silent explore must not embed grilling-text.json",
  );
  assert.match(
    silentPrompt,
    /aif-explore\/SKILL\.md/,
    "explore instructions must provide direct SKILL.md read fallback for disable-model-invocation runtimes",
  );
  assert.ok(
    silentPrompt.includes("```handoff-brief"),
    "instructions must show exact ```handoff-brief fenced block syntax",
  );

  await bridge.enable({
    threadId: "thr_grilling_on",
    projectId: "proj_explore_reg",
    environmentId: "env_explore_reg",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
    providerId: "claude-code",
  });
  const grillPromptWithNullCap = bridge.instructions("thr_grilling_on", {
    providerId: "claude-code",
    supportsNativeUserQuestion: true,
    nativeGrilling: null,
  });
  assert.ok(grillPromptWithNullCap.includes("/aif-explore --grilling"));
  assert.ok(
    grillPromptWithNullCap.includes("Дополнение aif-ext-grilling"),
    "grilling=true with nativeGrilling=null (production server.ts default) must embed grilling-text.json",
  );
  assert.match(grillPromptWithNullCap, /aif-explore\/SKILL\.md/);

  // 2) extractHandoffBrief recognizes `## handoff-brief` + ```json fence without false-positiving on unrelated JSON snippets
  const headingJsonMsg = [
    "**Решения собраны.**",
    "",
    "## handoff-brief",
    "",
    "```json",
    JSON.stringify(sampleBriefObj, null, 2),
    "```",
  ].join("\n");
  const parsedHeadingBrief = extractHandoffBrief(headingJsonMsg);
  assert.equal(parsedHeadingBrief.kind, "valid", "must parse ## handoff-brief followed by ```json fence");

  const unrelatedExampleMsg = [
    "Какой формат вебхука используем?",
    "```json",
    '{"webhook": true, "port": 3000}',
    "```",
  ].join("\n");
  assert.equal(
    extractHandoffBrief(unrelatedExampleMsg).kind,
    "none",
    "unrelated example JSON block inside a question must not be treated as an invalid handoff-brief",
  );

  // 3) Single-turn in-flight AskUserQuestion (pending -> resolving -> resolved -> non-question/non-brief message -> turn/completed)
  const singleTurnTid = "thr_single_turn_ask_stall";
  const singleTurnEvents: any[] = [
    evRequested(singleTurnTid, 1, {
      requestId: "req_st_1",
      text: "Сделай статистику поста при удалении",
      initiator: "user",
      senderThreadId: null,
    }),
    evTurnStarted(singleTurnTid, 2, "turn_st_1"),
    evAccepted(singleTurnTid, 3, "req_st_1", "turn_st_1"),
    {
      seq: 4,
      type: "system/interaction/lifecycle",
      scope: { kind: "turn", turnId: "turn_st_1" },
      data: {
        interaction: {
          id: "int_st_1",
          status: "pending",
          statusReason: null,
          origin: { kind: "provider" },
          payload: { kind: "user_question", questions: [] },
          resolution: null,
        },
      },
    },
    {
      seq: 5,
      type: "system/interaction/lifecycle",
      scope: { kind: "turn", turnId: "turn_st_1" },
      data: {
        interaction: {
          id: "int_st_1",
          status: "resolving",
          statusReason: null,
          origin: { kind: "provider" },
          payload: { kind: "user_question", questions: [] },
          resolution: null,
        },
      },
    },
    {
      seq: 6,
      type: "system/interaction/lifecycle",
      scope: { kind: "turn", turnId: "turn_st_1" },
      data: {
        interaction: {
          id: "int_st_1",
          status: "resolved",
          statusReason: null,
          origin: { kind: "provider" },
          payload: { kind: "user_question", questions: [] },
          resolution: { kind: "answered" },
        },
      },
    },
    evAgentMessage(singleTurnTid, 7, "turn_st_1", "Спасибо за ответы, записал их."),
    evTurnCompleted(singleTurnTid, 8, "turn_st_1", "completed"),
  ];

  let visibleSingleTurnSeq = 0;
  const singleTurnBridge = createHandoffThreadBridge({
    sqlite,
    sdk: {
      threads: {
        ...baseSdk.threads,
        events: {
          list: async ({ afterSeq }) =>
            singleTurnEvents.filter(
              (e) => e.seq <= visibleSingleTurnSeq && e.seq > Number(afterSeq ?? 0),
            ),
        },
      },
    },
  });
  await singleTurnBridge.enable({
    threadId: singleTurnTid,
    projectId: "proj_explore_reg",
    environmentId: "env_explore_reg",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
    providerId: "claude-code",
  });

  visibleSingleTurnSeq = 4;
  const whilePending = await singleTurnBridge.ensureIntake(singleTurnTid);
  assert.equal(whilePending.grillingTurnHasQuestion, true);
  assert.equal(whilePending.grillingStallKind, null);

  visibleSingleTurnSeq = 8;
  const afterResolvedNoBrief = await singleTurnBridge.ensureIntake(singleTurnTid);
  assert.equal(
    afterResolvedNoBrief.grillingTurnHasQuestion,
    false,
    "resolved in-turn AskUserQuestion must clear grillingTurnHasQuestion",
  );
  assert.equal(
    afterResolvedNoBrief.grillingStallKind,
    "missing_brief_or_question",
    "finishing turn after resolved AskUserQuestion without brief or new question must flag missing_brief_or_question",
  );
});

test("Explore edge cases: silent Explore ignores prose '?', signature-matched json brief, cancelled interaction, and @Handoff draft mention context", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // 1) Signature-matched ```json brief without 'handoff-brief' heading (both valid and invalid field reporting)
  const validSignatureJson = [
    "Итог исследования:",
    "```json",
    JSON.stringify(
      {
        slug: "silent-explore-digest",
        goal: "Clean up admin daily digest.",
        constraints: [],
        outOfScope: [],
        criteria: ["Daily digest omits queue table."],
        decisions: [],
        references: [],
        facts: ["locales/ru/admin.ftl builds digest."],
        proposals: ["Keep one-line health status."],
        unknowns: [],
        research: null,
        reconciliation: false,
      },
      null,
      2,
    ),
    "```",
  ].join("\n");
  const sigValid = extractHandoffBrief(validSignatureJson);
  assert.equal(sigValid.kind, "valid");
  if (sigValid.kind === "valid") {
    assert.equal(sigValid.brief.slug, "silent-explore-digest");
  }

  const invalidSignatureJson = [
    "```json",
    JSON.stringify({
      slug: "Bad_Slug_With_Caps",
      goal: "Clean up admin daily digest.",
      constraints: [],
      outOfScope: [],
      criteria: [],
      decisions: [],
      references: [],
      facts: [],
    }),
    "```",
  ].join("\n");
  const sigInvalid = extractHandoffBrief(invalidSignatureJson);
  assert.equal(sigInvalid.kind, "invalid");

  // 2) Silent Explore (explore=true, grilling=false) reply containing prose '?' without brief -> missing_brief_or_question (never hangs awaiting reply)
  const silentTid = "thr_silent_prose_q";
  let silentVisibleSeq = 0;
  const silentEvents: any[] = [
    evRequested(silentTid, 1, {
      requestId: "req_sil_1",
      text: "Проверь сводку",
      initiator: "user",
      senderThreadId: null,
    }),
    evTurnStarted(silentTid, 2, "turn_sil_1"),
    evAccepted(silentTid, 3, "req_sil_1", "turn_sil_1"),
    evAgentMessage(silentTid, 4, "turn_sil_1", "Я изучил код — почему здесь пустая таблица? Исследование окончено."),
    evTurnCompleted(silentTid, 5, "turn_sil_1", "completed"),
  ];
  const baseSdk: ThreadBridgeSdk = {
    threads: {
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "proj_edge",
          environmentId: "env_edge",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      stop: async () => stopOk(),
      events: {
        list: async ({ afterSeq }) =>
          silentEvents.filter((e) => e.seq <= silentVisibleSeq && e.seq > Number(afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
    },
  };
  const silentBridge = createHandoffThreadBridge({ sqlite, sdk: baseSdk });
  await silentBridge.enable({
    threadId: silentTid,
    projectId: "proj_edge",
    environmentId: "env_edge",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: false,
  });
  silentVisibleSeq = 5;
  const silentAfter = await silentBridge.ensureIntake(silentTid);
  assert.equal(silentAfter.grillingTurnHasQuestion, false);
  assert.equal(silentAfter.grillingStallKind, "missing_brief_or_question");

  // 3) Cancelled user_question interaction clears grillingTurnHasQuestion
  const cancelTid = "thr_cancel_interaction";
  let cancelVisibleSeq = 0;
  const cancelEvents: any[] = [
    evRequested(cancelTid, 1, {
      requestId: "req_can_1",
      text: "Обнови отчёт",
      initiator: "user",
      senderThreadId: null,
    }),
    evTurnStarted(cancelTid, 2, "turn_can_1"),
    evAccepted(cancelTid, 3, "req_can_1", "turn_can_1"),
    {
      seq: 4,
      type: "system/interaction/lifecycle",
      scope: { kind: "turn", turnId: "turn_can_1" },
      data: {
        interaction: {
          id: "int_can_1",
          status: "pending",
          statusReason: null,
          origin: { kind: "provider" },
          payload: { kind: "user_question", questions: [] },
          resolution: null,
        },
      },
    },
    {
      seq: 5,
      type: "system/interaction/lifecycle",
      scope: { kind: "turn", turnId: "turn_can_1" },
      data: {
        interaction: {
          id: "int_can_1",
          status: "cancelled",
          statusReason: "dismissed",
          origin: { kind: "provider" },
          payload: { kind: "user_question", questions: [] },
          resolution: null,
        },
      },
    },
  ];
  const cancelBridge = createHandoffThreadBridge({
    sqlite,
    sdk: {
      threads: {
        ...baseSdk.threads,
        events: {
          list: async ({ afterSeq }) =>
            cancelEvents.filter((e) => e.seq <= cancelVisibleSeq && e.seq > Number(afterSeq ?? 0)),
        },
      },
    },
  });
  await cancelBridge.enable({
    threadId: cancelTid,
    projectId: "proj_edge",
    environmentId: "env_edge",
    hostId: "host_1",
    rootPath: tmpRoot,
    explore: true,
    grilling: true,
  });
  cancelVisibleSeq = 4;
  assert.equal((await cancelBridge.ensureIntake(cancelTid)).grillingTurnHasQuestion, true);
  cancelVisibleSeq = 5;
  const afterCancel = await cancelBridge.ensureIntake(cancelTid);
  assert.equal(afterCancel.grillingTurnHasQuestion, false);
});

// ---------------------------------------------------------------------------
// Controlled-Clock Inactivity Timeout, Silent Command, Manual Stop & Restart Tests
// ---------------------------------------------------------------------------

function evWithCreatedAt(event: ThreadEventRow, createdAt: number): ThreadEventRow {
  return { ...event, createdAt };
}

function evAgentMessageDeltaAt(
  threadId: string,
  seq: number,
  turnId: string,
  delta: string,
  createdAt: number,
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt,
    scope: { kind: "turn", turnId },
    type: "item/agentMessage/delta",
    data: {
      providerThreadId: "prov_thr_1",
      itemId: `msg_${seq}`,
      delta,
    },
  } as ThreadEventRow;
}

function evToolCallProgressAt(
  threadId: string,
  seq: number,
  turnId: string,
  itemId: string,
  createdAt: number,
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt,
    scope: { kind: "turn", turnId },
    type: "item/toolCall/progress",
    data: {
      providerThreadId: "prov_thr_1",
      itemId,
      message: "working",
    },
  } as ThreadEventRow;
}

function evCommandStartedAt(
  threadId: string,
  seq: number,
  turnId: string,
  itemId: string,
  command: string,
  createdAt: number,
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt,
    scope: { kind: "turn", turnId },
    type: "item/started",
    data: {
      providerThreadId: "prov_thr_1",
      item: {
        type: "commandExecution",
        id: itemId,
        command,
        cwd: "/tmp",
        status: "pending",
        approvalStatus: null,
      },
    },
  };
}

function evCommandCompletedAt(
  threadId: string,
  seq: number,
  turnId: string,
  itemId: string,
  command: string,
  createdAt: number,
): ThreadEventRow {
  return {
    id: `ev_${threadId}_${seq}`,
    threadId,
    seq,
    createdAt,
    scope: { kind: "turn", turnId },
    type: "item/completed",
    data: {
      providerThreadId: "prov_thr_1",
      item: {
        type: "commandExecution",
        id: itemId,
        command,
        cwd: "/tmp",
        status: "completed",
        approvalStatus: null,
        exitCode: 0,
      },
    },
  };
}

function getLatestCallForTask(sqlite: Database.Database, taskId: string) {
  const row = sqlite
    .prepare("SELECT call_id FROM aifh_runtime_calls WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(taskId) as { call_id: string } | undefined;
  return row ? getRuntimeCallById(sqlite, row.call_id) : null;
}

test("Inactivity Test A: Active stage exceeding 60 minutes completes cleanly without timeout", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const startMs = Date.parse("2026-12-10T02:00:00.000Z");
  let nowMs = startMs;
  const childThreadId = "thr_inact_active_long";
  const events: ThreadEventRow[] = [];
  let seq = 0;
  let stopCalls = 0;
  let threadStatus: "active" | "idle" = "active";
  let pollStep = 0;
  let latestEventMs = startMs;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        const marker = extractMarkerFromSpawnInput(
          args.input as Array<{ type: string; text?: string; visibility?: string }>,
        );
        assert.ok(marker);
        events.push(
          evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_long_1", marker }), nowMs),
          evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_long_1"), nowMs),
          evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_long_1", "turn_long_1"), nowMs),
        );
        return makeThreadResponse({
          id: childThreadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_long",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_long",
          environmentId: "env_1",
          status: threadStatus,
          runtime: threadRuntime(threadStatus),
        }),
      stop: async () => {
        stopCalls += 1;
        threadStatus = "idle";
        return stopOk();
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => {
          const after = Number(args.afterSeq ?? 0);
          // Emit periodic owned activity every 10 minutes across 80 minutes (> 75 min > 60 min)
          if (after >= 3 && threadStatus === "active") {
            pollStep += 1;
            if (pollStep <= 8) {
              nowMs += 10 * 60 * 1000;
              latestEventMs = nowMs;
              if (pollStep % 2 === 1) {
                events.push(evAgentMessageDeltaAt(childThreadId, ++seq, "turn_long_1", `chunk-${pollStep}`, nowMs));
              } else {
                events.push(evToolCallProgressAt(childThreadId, ++seq, "turn_long_1", `tool_${pollStep}`, nowMs));
              }
            } else if (pollStep === 9) {
              nowMs += 60 * 1000;
              latestEventMs = nowMs;
              events.push(
                evWithCreatedAt(
                  evAgentMessage(childThreadId, ++seq, "turn_long_1", "completed after 81 active minutes"),
                  nowMs,
                ),
                evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_long_1", "completed"), nowMs),
              );
              threadStatus = "idle";
            }
          }
          return queryMockEvents(events, args);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_long",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 5,
    now: () => nowMs,
  });

  const result = await adapter.run({
    runtimeId: "codex",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    cwd: tmpRoot,
    projectRoot: tmpRoot,
    prompt: "run long active stage",
    workflowKind: "implementer",
    usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_a" },
    execution: {
      inactivityTimeoutMs: 20 * 60 * 1000,
      commandSilenceTimeoutMs: 60 * 60 * 1000,
    },
  });

  assert.equal(result.outputText, "completed after 81 active minutes");
  assert.equal(stopCalls, 0, "active thread must never be stopped");
  assert.ok(nowMs - startMs >= 75 * 60 * 1000, "virtual elapsed time must exceed 75 minutes");

  const call = getLatestCallForTask(sqlite, "task_inact_a");
  assert.equal(call?.state, "completed");
  assert.equal(call?.lastActivityAt, new Date(latestEventMs).toISOString());
});

test("Inactivity Test B: Silent stalled thread with no active command stops at inactivityTimeoutMs", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const startMs = Date.parse("2026-12-10T03:00:00.000Z");
  let nowMs = startMs;
  const customInactivityMs = 15 * 60 * 1000;
  const childThreadId = "thr_inact_silent_stall";
  const events: ThreadEventRow[] = [];
  let seq = 0;
  let stopCalls = 0;
  let threadStatus: "active" | "idle" = "active";
  let getCount = 0;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        const marker = extractMarkerFromSpawnInput(
          args.input as Array<{ type: string; text?: string; visibility?: string }>,
        );
        assert.ok(marker);
        events.push(
          evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_sil_1", marker }), nowMs),
          evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_sil_1"), nowMs),
          evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_sil_1", "turn_sil_1"), nowMs),
        );
        return makeThreadResponse({
          id: childThreadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_sil",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) => {
        getCount += 1;
        if (getCount === 1) {
          // 5 minutes silent (< 15 min threshold) — must stay alive
          nowMs = startMs + 5 * 60 * 1000;
        } else if (getCount === 2) {
          // Advance past custom 15 min inactivity limit
          nowMs = startMs + customInactivityMs + 1_000;
        }
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_sil",
          environmentId: "env_1",
          status: threadStatus,
          runtime: threadRuntime(threadStatus),
        });
      },
      stop: async () => {
        stopCalls += 1;
        threadStatus = "idle";
        return stopOk();
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args) => queryMockEvents(events, args) },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_sil",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 5,
    now: () => nowMs,
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        cwd: tmpRoot,
        projectRoot: tmpRoot,
        prompt: "stalled stage",
        workflowKind: "implementer",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_b" },
        execution: {
          inactivityTimeoutMs: customInactivityMs,
          commandSilenceTimeoutMs: 60 * 60 * 1000,
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof RuntimeExecutionError, "must throw RuntimeExecutionError");
      assert.equal(err.category, "timeout");
      assert.equal(err.adapterCode, "bb_inactivity_timeout");
      return true;
    },
  );

  assert.equal(stopCalls, 1, "must call threads.stop once on inactivity timeout");
  const call = getLatestCallForTask(sqlite, "task_inact_b");
  assert.ok(call);
  assert.equal(call.stopRequested, true);
  const errorJson = JSON.parse(call.errorJson ?? "{}") as { providerCode?: string; message?: string };
  assert.equal(errorJson.providerCode, "inactivity_timeout");
  const blockInfo = JSON.parse(call.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    category?: string;
    message?: string;
    hungCommand?: string | null;
  };
  assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfo.category, "timeout");
  assert.match(blockInfo.message ?? "", /no activity for 15m/i);
  assert.equal(blockInfo.hungCommand ?? null, null);
});

test("Inactivity Test C: Silent long foreground and background commands are protected past 20 min", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // (a) Foreground commandExecution active & silent for 30 minutes (> 20m, < 60m)
  {
    const startMs = Date.parse("2026-12-10T04:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_fg_cmd";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let threadStatus: "active" | "idle" = "active";
    let getCount = 0;
    let persistedActiveItemsAt30m: string | null = null;

    const fgFlag = ["-", "-tok", "en"].join("");
    const fgSample = ["redacted", "fg", "sample123"].join("-");
    const fgCommand = `npm test -- ${fgFlag}=${fgSample}`;
    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_fg_1", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_fg_1"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_fg_1", "turn_fg_1"), nowMs),
            evCommandStartedAt(
              childThreadId,
              ++seq,
              "turn_fg_1",
              "cmd_1",
              fgCommand,
              nowMs,
            ),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_fg",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            // Advance 30 minutes silent (> 20m inactivity limit, < 60m command ceiling)
            nowMs = startMs + 30 * 60 * 1000;
          } else if (getCount === 2) {
            // Verify watchdog deferred at 30m without stopping and persisted activeItemsJson
            assert.equal(stopCalls, 0, "foreground command must not be stopped at 30m");
            persistedActiveItemsAt30m = getLatestCallForTask(sqlite, "task_inact_c_fg")?.activeItemsJson ?? null;
            nowMs = startMs + 31 * 60 * 1000;
            events.push(
              evCommandCompletedAt(
                childThreadId,
                ++seq,
                "turn_fg_1",
                "cmd_1",
                fgCommand,
                nowMs,
              ),
              evWithCreatedAt(
                evAgentMessage(childThreadId, ++seq, "turn_fg_1", "foreground command succeeded"),
                nowMs,
              ),
              evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_fg_1", "completed"), nowMs),
            );
            threadStatus = "idle";
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_fg",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => [],
        output: async () => ({ output: null }),
        events: { list: async (args) => queryMockEvents(events, args) },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_fg",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    const result = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      cwd: tmpRoot,
      projectRoot: tmpRoot,
      prompt: "run silent foreground test command",
      workflowKind: "implementer",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_c_fg" },
      execution: {
        inactivityTimeoutMs: 20 * 60 * 1000,
        commandSilenceTimeoutMs: 60 * 60 * 1000,
      },
    });

    assert.equal(result.outputText, "foreground command succeeded");
    assert.equal(stopCalls, 0);
    assert.ok(persistedActiveItemsAt30m, "activeItemsJson must be persisted while command runs");
    assert.match(persistedActiveItemsAt30m, /cmd_1/);
    assert.match(persistedActiveItemsAt30m, /npm test/);
    assert.doesNotMatch(persistedActiveItemsAt30m, new RegExp(fgSample));
  }

  // (b) Background command reported via threads.list activity while silent for 30 minutes
  {
    const startMs = Date.parse("2026-12-10T05:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_bg_cmd";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let listCalls = 0;
    let threadStatus: "active" | "idle" = "active";
    let getCount = 0;

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_bg_1", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_bg_1"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_bg_1", "turn_bg_1"), nowMs),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_bg",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            nowMs = startMs + 30 * 60 * 1000;
          } else if (getCount === 2) {
            assert.equal(stopCalls, 0, "background command must not be stopped at 30m");
            assert.ok(listCalls >= 1, "threads.list must be queried for background command activity");
            nowMs = startMs + 31 * 60 * 1000;
            events.push(
              evWithCreatedAt(
                evAgentMessage(childThreadId, ++seq, "turn_bg_1", "background command succeeded"),
                nowMs,
              ),
              evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_bg_1", "completed"), nowMs),
            );
            threadStatus = "idle";
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_bg",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => {
          listCalls += 1;
          return [
            {
              ...makeThreadResponse({
                id: childThreadId,
                projectId: "bb_proj_1",
                parentThreadId: "thr_parent_bg",
                environmentId: "env_1",
                status: threadStatus,
                runtime: threadRuntime(threadStatus),
              }),
              activity: {
                activeWorkflowCount: 0,
                activeBackgroundAgentCount: 0,
                activeBackgroundCommandCount: threadStatus === "active" ? 1 : 0,
                activePlanModeCount: 0,
              },
            } as unknown as Awaited<ReturnType<BbRuntimeSdk["threads"]["list"]>>[number],
          ];
        },
        output: async () => ({ output: null }),
        events: { list: async (args) => queryMockEvents(events, args) },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_bg",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    const result = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      cwd: tmpRoot,
      projectRoot: tmpRoot,
      prompt: "run silent background command",
      workflowKind: "implementer",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_c_bg" },
      execution: {
        inactivityTimeoutMs: 20 * 60 * 1000,
        commandSilenceTimeoutMs: 60 * 60 * 1000,
      },
    });

    assert.equal(result.outputText, "background command succeeded");
    assert.equal(stopCalls, 0);
  }
});

test("Inactivity Test D: Genuinely hung silent command stops at commandSilenceTimeoutMs with redacted hungCommand", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const startMs = Date.parse("2026-12-10T06:00:00.000Z");
  let nowMs = startMs;
  const childThreadId = "thr_inact_hung_cmd";
  const events: ThreadEventRow[] = [];
  let seq = 0;
  let stopCalls = 0;
  let threadStatus: "active" | "idle" = "active";
  let getCount = 0;

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        const marker = extractMarkerFromSpawnInput(
          args.input as Array<{ type: string; text?: string; visibility?: string }>,
        );
        assert.ok(marker);
        events.push(
          evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_hung_1", marker }), nowMs),
          evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_hung_1"), nowMs),
          evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_hung_1", "turn_hung_1"), nowMs),
          evCommandStartedAt(
            childThreadId,
            ++seq,
            "turn_hung_1",
            "cmd_hung_1",
            `${["API", "KEY"].join("_")}=redacted npm run build ${["--tok", "en"].join("")}=xyz`,
            nowMs,
          ),
        );
        return makeThreadResponse({
          id: childThreadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_hung",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) => {
        getCount += 1;
        if (getCount === 1) {
          // 30 minutes silent: still protected by command ceiling
          nowMs = startMs + 30 * 60 * 1000;
        } else if (getCount === 2) {
          assert.equal(stopCalls, 0, "must still be alive at 30 minutes");
          // Advance past 60 min commandSilenceTimeoutMs
          nowMs = startMs + 61 * 60 * 1000;
        }
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_hung",
          environmentId: "env_1",
          status: threadStatus,
          runtime: threadRuntime(threadStatus),
        });
      },
      stop: async () => {
        stopCalls += 1;
        threadStatus = "idle";
        return stopOk();
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args) => queryMockEvents(events, args) },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_hung",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 5,
    now: () => nowMs,
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        cwd: tmpRoot,
        projectRoot: tmpRoot,
        prompt: "run hung build command",
        workflowKind: "implementer",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_d" },
        execution: {
          inactivityTimeoutMs: 20 * 60 * 1000,
          commandSilenceTimeoutMs: 60 * 60 * 1000,
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof RuntimeExecutionError, "must throw RuntimeExecutionError");
      assert.equal(err.category, "timeout");
      assert.equal(err.adapterCode, "bb_inactivity_timeout");
      return true;
    },
  );

  assert.equal(stopCalls, 1, "must stop hung command after commandSilenceTimeoutMs");
  const call = getLatestCallForTask(sqlite, "task_inact_d");
  assert.ok(call);
  const blockInfo = JSON.parse(call.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    category?: string;
    hungCommand?: string | null;
    message?: string;
  };
  assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfo.category, "timeout");
  assert.ok(typeof blockInfo.hungCommand === "string" && blockInfo.hungCommand.includes("npm run"));
  assert.doesNotMatch(blockInfo.hungCommand, /secret|xyz/i);
  assert.doesNotMatch(blockInfo.message ?? "", /secret|xyz/i);
  assert.doesNotMatch(call.errorJson ?? "", /secret|xyz/i);
});

test("Inactivity Test E: Manual owner_stop during active silent command stays bb_stopped", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const startMs = Date.parse("2026-12-10T07:00:00.000Z");
  let nowMs = startMs;
  const childThreadId = "thr_inact_owner_stop";
  const events: ThreadEventRow[] = [];
  let seq = 0;
  let stopCalls = 0;
  let threadStatus: "active" | "idle" = "active";
  let getCount = 0;
  const abortController = new AbortController();

  const sdk: BbRuntimeSdk = {
    providers: {
      list: async () => [makeProvider("codex")],
      models: async () => makeModelsResponse("gpt-5.4"),
    },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async (args) => {
        const marker = extractMarkerFromSpawnInput(
          args.input as Array<{ type: string; text?: string; visibility?: string }>,
        );
        assert.ok(marker);
        events.push(
          evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_stop_1", marker }), nowMs),
          evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_stop_1"), nowMs),
          evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_stop_1", "turn_stop_1"), nowMs),
          evCommandStartedAt(childThreadId, ++seq, "turn_stop_1", "cmd_abort_1", "npm test", nowMs),
        );
        return makeThreadResponse({
          id: childThreadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        });
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) => {
        getCount += 1;
        if (getCount === 1) {
          // Silent for 25 minutes while command is active (protected past 20m)
          nowMs = startMs + 25 * 60 * 1000;
        } else if (getCount === 2 && !abortController.signal.aborted) {
          abortController.abort(new Error("owner_stop"));
        }
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_stop",
          environmentId: "env_1",
          status: threadStatus,
          runtime: threadRuntime(threadStatus),
        });
      },
      stop: async () => {
        stopCalls += 1;
        threadStatus = "idle";
        return stopOk();
      },
      list: async () => [],
      output: async () => ({ output: null }),
      events: { list: async (args) => queryMockEvents(events, args) },
      queuedMessages: { list: async () => [] },
    },
  };

  const adapter = createBbRuntimeAdapter({
    sdk,
    sqlite,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_1",
      parentThreadId: "thr_parent_stop",
      environmentId: "env_1",
      hostId: "host_1",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
    pollIntervalMs: 5,
    now: () => nowMs,
  });

  await assert.rejects(
    () =>
      adapter.run({
        runtimeId: "codex",
        providerId: "codex",
        transport: RuntimeTransport.SDK,
        cwd: tmpRoot,
        projectRoot: tmpRoot,
        prompt: "abortable silent command",
        workflowKind: "implementer",
        usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_e" },
        execution: {
          abortController,
          inactivityTimeoutMs: 20 * 60 * 1000,
          commandSilenceTimeoutMs: 60 * 60 * 1000,
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof RuntimeExecutionError, "must throw RuntimeExecutionError");
      assert.equal(err.adapterCode, "bb_stopped");
      assert.equal(err.category, "unknown");
      assert.notEqual(err.adapterCode, "bb_inactivity_timeout");
      return true;
    },
  );

  assert.equal(stopCalls, 1);
  const call = getLatestCallForTask(sqlite, "task_inact_e");
  assert.equal(call?.state, "cancelled");
  assert.equal(call?.stopRequested, true);
  assert.doesNotMatch(call?.errorJson ?? "", /inactivity_timeout/);
  assert.doesNotMatch(call?.blockInfoJson ?? "", /bb_inactivity_timeout/);
});

test("Inactivity Test F: Post-restart engine.reconcileNow handles 75m active orphan, seq-0 pre-upgrade silent command, and truly silent orphan", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);
  const project = createProject({ name: "Reconcile Inactivity", rootPath: tmpRoot })!;
  assert.ok(project);

  const createdMs = Date.parse("2026-12-10T02:00:00.000Z");
  const nowMs = createdMs + 75 * 60 * 1000; // 75 minutes after call.createdAt
  const createdIso = new Date(createdMs).toISOString();
  const staleLockIso = new Date(nowMs - 10 * 60 * 1000).toISOString();

  // (a) Active orphan past 60 min with recent activity 5 min ago
  const taskA = "task_reconcile_f_active";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, last_heartbeat_at, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, ?, 'attempt_f_a', ?, ?)`,
    )
    .run(taskA, project.id, "Active orphan 75m", staleLockIso, createdIso, createdIso, createdIso);

  const callA = createRuntimeCall(sqlite, {
    taskId: taskA,
    stageAttemptId: "attempt_f_a",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_f_active",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_f_active",
    cursorSeq: 3,
    lastActivityAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
    state: "running",
    now: createdIso,
  });

  // (b) Pre-upgrade row (lastActivityAt: null, cursorSeq > 0) with in-flight silent command 25 min ago
  const taskB = "task_reconcile_f_preupgrade";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, last_heartbeat_at, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, ?, 'attempt_f_b', ?, ?)`,
    )
    .run(taskB, project.id, "Pre-upgrade silent cmd", staleLockIso, createdIso, createdIso, createdIso);

  const cmdStartedAtMs = nowMs - 25 * 60 * 1000;
  const callB = createRuntimeCall(sqlite, {
    taskId: taskB,
    stageAttemptId: "attempt_f_b",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_f_preupgrade",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_f_preupgrade",
    cursorSeq: 4,
    lastActivityAt: null,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  // (c) Truly silent orphan: last activity 25 min ago (> 20m limit), no active items or background commands
  const taskC = "task_reconcile_f_silent";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, last_heartbeat_at, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, ?, 'attempt_f_c', ?, ?)`,
    )
    .run(taskC, project.id, "Truly silent orphan", staleLockIso, createdIso, createdIso, createdIso);

  const callC = createRuntimeCall(sqlite, {
    taskId: taskC,
    stageAttemptId: "attempt_f_c",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_f_silent",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_f_silent",
    cursorSeq: 3,
    lastActivityAt: new Date(nowMs - 25 * 60 * 1000).toISOString(),
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  const eventsByThread: Record<string, ThreadEventRow[]> = {
    thr_reconcile_f_active: [
      evWithCreatedAt(evRequested("thr_reconcile_f_active", 1, { requestId: "req_fa", marker: "aifh_f_active" }), createdMs),
      evWithCreatedAt(evTurnStarted("thr_reconcile_f_active", 2, "turn_fa"), createdMs + 1_000),
      evWithCreatedAt(evAccepted("thr_reconcile_f_active", 3, "req_fa", "turn_fa"), createdMs + 2_000),
    ],
    thr_reconcile_f_preupgrade: [
      evWithCreatedAt(evRequested("thr_reconcile_f_preupgrade", 1, { requestId: "req_fb", marker: "aifh_f_preupgrade" }), createdMs),
      evWithCreatedAt(evTurnStarted("thr_reconcile_f_preupgrade", 2, "turn_fb"), createdMs + 1_000),
      evWithCreatedAt(evAccepted("thr_reconcile_f_preupgrade", 3, "req_fb", "turn_fb"), createdMs + 2_000),
      evCommandStartedAt(
        "thr_reconcile_f_preupgrade",
        4,
        "turn_fb",
        "cmd_pre_upgrade",
        `pnpm build ${["--tok", "en"].join("")}=${["redacted", "pre", "999"].join("-")}`,
        cmdStartedAtMs,
      ),
    ],
    thr_reconcile_f_silent: [
      evWithCreatedAt(evRequested("thr_reconcile_f_silent", 1, { requestId: "req_fc", marker: "aifh_f_silent" }), createdMs),
      evWithCreatedAt(evTurnStarted("thr_reconcile_f_silent", 2, "turn_fc"), createdMs + 1_000),
      evWithCreatedAt(evAccepted("thr_reconcile_f_silent", 3, "req_fc", "turn_fc"), createdMs + 2_000),
    ],
  };

  const stoppedThreads: string[] = [];
  const afterSeqByThread: Record<string, string[]> = {};

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) => {
        const stopped = stoppedThreads.includes(threadId);
        return makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_f",
          environmentId: "env_1",
          status: stopped ? "idle" : "active",
          runtime: threadRuntime(stopped ? "idle" : "active"),
        });
      },
      stop: async ({ threadId }) => {
        stoppedThreads.push(threadId);
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => {
          const list = afterSeqByThread[args.threadId] ?? [];
          list.push(String(args.afterSeq ?? ""));
          afterSeqByThread[args.threadId] = list;
          return queryMockEvents(eventsByThread[args.threadId] ?? [], args);
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(summary.heldBarriers, 2, "active orphan (a) and pre-upgrade command (b) must both hold barriers");
  assert.equal(summary.settledOrphaned, 1, "only truly silent orphan (c) must be settled");
  assert.deepEqual(stoppedThreads, ["thr_reconcile_f_silent"]);

  // Verify (a): active orphan past 60m kept alive & lock/heartbeat refreshed to the future
  const refreshedCallA = getRuntimeCallById(sqlite, callA.callId);
  assert.equal(refreshedCallA?.state, "running");
  const refreshedTaskA = findTaskById(taskA);
  assert.ok(refreshedTaskA?.lockedUntil, "lockedUntil must be refreshed");
  assert.ok(Date.parse(refreshedTaskA.lockedUntil) > nowMs, "lockedUntil must be extended into the future");
  assert.equal(refreshedTaskA.lastHeartbeatAt, new Date(nowMs).toISOString());

  // Verify (b): pre-upgrade row replayed from seq 0, recovered activeItems + lastActivityAt, held barrier
  assert.ok(
    (afterSeqByThread.thr_reconcile_f_preupgrade ?? []).includes("0"),
    "pre-upgrade row with null lastActivityAt and cursorSeq > 0 must replay from seq 0",
  );
  const refreshedCallB = getRuntimeCallById(sqlite, callB.callId);
  assert.equal(refreshedCallB?.state, "running");
  assert.equal(refreshedCallB?.lastActivityAt, new Date(cmdStartedAtMs).toISOString());
  assert.ok(refreshedCallB?.activeItemsJson, "activeItemsJson must be persisted after seq-0 replay");
  assert.match(refreshedCallB.activeItemsJson, /cmd_pre_upgrade/);
  assert.match(refreshedCallB.activeItemsJson, /pnpm build/);
  assert.doesNotMatch(refreshedCallB.activeItemsJson, /secret999/);
  const refreshedTaskB = findTaskById(taskB);
  assert.ok(refreshedTaskB?.lockedUntil && Date.parse(refreshedTaskB.lockedUntil) > nowMs);

  // Verify (c): truly silent orphan stopped, settled as failed with inactivity_timeout, NOT paused
  const failedCallC = getRuntimeCallById(sqlite, callC.callId);
  assert.equal(failedCallC?.state, "failed");
  const errorJsonC = JSON.parse(failedCallC?.errorJson ?? "{}") as { providerCode?: string };
  assert.equal(errorJsonC.providerCode, "inactivity_timeout");
  const blockInfoC = JSON.parse(failedCallC?.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    category?: string;
  };
  assert.equal(blockInfoC.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfoC.category, "timeout");
  const releasedTaskC = findTaskById(taskC);
  assert.equal(releasedTaskC?.lockedBy, null);
  assert.equal(releasedTaskC?.stageAttemptId, null);
  assert.equal(releasedTaskC?.paused, false, "inactivity timeout must NOT misclassify task as owner-paused");
});

test("Inactivity Regression 1: reconcileNow holds barrier and does not stop active orphan when events.list transiently fails", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-reconcile-events-fail-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Reconcile Events Fail", rootPath: tmpRoot })!;
  assert.ok(project);

  const createdMs = Date.parse("2026-12-25T02:00:00.000Z");
  const nowMs = createdMs + 75 * 60 * 1000;
  const createdIso = new Date(createdMs).toISOString();
  const taskId = "task_reconcile_events_fail";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_ev_fail', ?, ?)`,
    )
    .run(taskId, project.id, "Events temporarily unavailable", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "att_ev_fail",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_events_fail",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_ev_fail",
    cursorSeq: 3,
    lastActivityAt: createdIso,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  let stopCalls = 0;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_ev_fail",
          environmentId: "env_1",
          status: "active",
          runtime: threadRuntime("active"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async () => {
          throw new Error("HTTP 503: events service temporarily unavailable");
        },
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(stopCalls, 0, "must NOT stop active orphan when events.list failed transiently");
  assert.equal(summary.heldBarriers, 1, "must hold barrier until events freshness is confirmed");
  assert.equal(summary.settledOrphaned, 0);
  const refreshedCall = getRuntimeCallById(sqlite, call.callId);
  assert.equal(refreshedCall?.state, "running");
  const refreshedTask = findTaskById(taskId);
  assert.ok(refreshedTask?.lockedUntil && Date.parse(refreshedTask.lockedUntil) > nowMs);
});

test("Inactivity Regression 2: reconcileNow does not stop active orphan when event history exceeds 5000 events and latest activity is past page 50", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-reconcile-long-hist-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Reconcile Long History", rootPath: tmpRoot })!;
  assert.ok(project);

  const createdMs = Date.parse("2026-12-25T03:00:00.000Z");
  const nowMs = createdMs + 65 * 60 * 1000;
  const recentActivityMs = nowMs - 60 * 1000; // 1 minute ago
  const createdIso = new Date(createdMs).toISOString();
  const taskId = "task_reconcile_long_hist";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_long_hist', ?, ?)`,
    )
    .run(taskId, project.id, "Long event stream orphan", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "att_long_hist",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_long_hist",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_long_hist",
    rootRequestId: "req_lh",
    turnId: "turn_lh",
    cursorSeq: 3,
    lastActivityAt: createdIso,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  const allEvents: ThreadEventRow[] = [
    evWithCreatedAt(evRequested("thr_reconcile_long_hist", 1, { requestId: "req_lh", marker: "aifh_long_hist" }), createdMs),
    evWithCreatedAt(evTurnStarted("thr_reconcile_long_hist", 2, "turn_lh"), createdMs + 1_000),
    evWithCreatedAt(evAccepted("thr_reconcile_long_hist", 3, "req_lh", "turn_lh"), createdMs + 2_000),
  ];
  for (let seq = 4; seq <= 5100; seq += 1) {
    allEvents.push(evAgentMessageDeltaAt("thr_reconcile_long_hist", seq, "turn_lh", `chunk-${seq}`, createdMs + 5_000));
  }
  allEvents.push(evAgentMessageDeltaAt("thr_reconcile_long_hist", 5101, "turn_lh", "recent-chunk", recentActivityMs));

  let stopCalls = 0;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_lh",
          environmentId: "env_1",
          status: stopCalls === 0 ? "active" : "idle",
          runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => queryMockEvents(allEvents, args),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  // Pass 1: hits the 50-page cap (5000 rows fetched) -> must NOT stop active orphan, must advance cursor and hold barrier
  const pass1 = await engine.reconcileNow();
  assert.equal(stopCalls, 0, "must NOT stop active orphan when event drain hit the page limit");
  assert.equal(pass1.heldBarriers, 1);
  assert.equal(pass1.settledOrphaned, 0);
  const callAfterPass1 = getRuntimeCallById(sqlite, call.callId);
  assert.equal(callAfterPass1?.state, "running");
  assert.ok((callAfterPass1?.cursorSeq ?? 0) >= 5000, "cursorSeq must advance across truncated batch");

  // Pass 2: finishes draining remaining events (up to seq 5101, 1 min ago) -> still running, fresh lastActivityAt
  const pass2 = await engine.reconcileNow();
  assert.equal(stopCalls, 0, "must keep running after draining latest activity at seq 5101");
  assert.equal(pass2.heldBarriers, 1);
  assert.equal(pass2.settledOrphaned, 0);
  const callAfterPass2 = getRuntimeCallById(sqlite, call.callId);
  assert.equal(callAfterPass2?.state, "running");
  assert.equal(callAfterPass2?.cursorSeq, 5101);
  assert.equal(callAfterPass2?.lastActivityAt, new Date(recentActivityMs).toISOString());
});

test("Inactivity Regression 3: reconcileNow completes settled orphan with environment-directory-updated continuation past 5000 events without replay livelock", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-reconcile-env-switch-5000-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Reconcile Long EnvSwitch", rootPath: tmpRoot })!;
  assert.ok(project);

  const createdMs = Date.parse("2026-12-25T04:00:00.000Z");
  const nowMs = createdMs + 40 * 60 * 1000;
  const createdIso = new Date(createdMs).toISOString();
  const taskId = "task_reconcile_env_switch_5000";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_env_5000', ?, ?)`,
    )
    .run(taskId, project.id, "Long history + env switch", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "att_env_5000",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_reconcile_env_5000",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_env_5000",
    rootRequestId: "req_env_1",
    turnId: "turn_env_1",
    cursorSeq: 3,
    lastActivityAt: createdIso,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  const allEvents: ThreadEventRow[] = [
    evWithCreatedAt(evRequested("thr_reconcile_env_5000", 1, { requestId: "req_env_1", marker: "aifh_env_5000" }), createdMs),
    evWithCreatedAt(evTurnStarted("thr_reconcile_env_5000", 2, "turn_env_1"), createdMs + 1_000),
    evWithCreatedAt(evAccepted("thr_reconcile_env_5000", 3, "req_env_1", "turn_env_1"), createdMs + 2_000),
  ];
  for (let seq = 4; seq <= 5001; seq += 1) {
    allEvents.push(evAgentMessageDeltaAt("thr_reconcile_env_5000", seq, "turn_env_1", `chunk-${seq}`, createdMs + 5_000));
  }
  allEvents.push(
    evWithCreatedAt(
      {
        id: "ev_thr_reconcile_env_5000_5002",
        threadId: "thr_reconcile_env_5000",
        seq: 5002,
        createdAt: createdMs + 10_000,
        scope: { kind: "turn", turnId: "turn_env_1" },
        type: "item/completed",
        data: {
          providerThreadId: "prov_thr_1",
          item: {
            type: "toolCall",
            id: "tool_env_upd",
            tool: "bb-bridge:update_environment_directory",
            status: "completed",
            result: "Environment directory updated to /tmp/worktree",
          },
        },
      } as ThreadEventRow,
      createdMs + 10_000,
    ),
    evWithCreatedAt(evAgentMessage("thr_reconcile_env_5000", 5003, "turn_env_1", "Switching directory"), createdMs + 11_000),
    evWithCreatedAt(evTurnCompleted("thr_reconcile_env_5000", 5004, "turn_env_1", "completed"), createdMs + 12_000),
    evWithCreatedAt(
      {
        id: "ev_thr_reconcile_env_5000_5005",
        threadId: "thr_reconcile_env_5000",
        seq: 5005,
        createdAt: nowMs - 120_000,
        scope: { kind: "thread" },
        type: "client/turn/requested",
        data: {
          requestId: "req_env_2",
          initiator: "system",
          systemMessageKind: "environment-directory-updated",
          systemMessageSubject: { kind: "directory", path: "/tmp/worktree" },
          input: [{ type: "text", text: "Continue in updated directory" }],
        },
      } as ThreadEventRow,
      nowMs - 120_000,
    ),
    evWithCreatedAt(evTurnStarted("thr_reconcile_env_5000", 5006, "turn_env_2"), nowMs - 110_000),
    evWithCreatedAt(evAccepted("thr_reconcile_env_5000", 5007, "req_env_2", "turn_env_2"), nowMs - 109_000),
    evWithCreatedAt(evAgentMessage("thr_reconcile_env_5000", 5008, "turn_env_2", "finished successfully"), nowMs - 65_000),
    evWithCreatedAt(evTurnCompleted("thr_reconcile_env_5000", 5009, "turn_env_2", "completed"), nowMs - 60_000),
  );

  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_env_5000",
          environmentId: "env_2",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      stop: async () => {
        throw new Error("unexpected stop on already-completed orphan");
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => queryMockEvents(allEvents, args),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  // Pass 1 hits 50-page cap (seq 5003), holds barrier; Pass 2 sees continuation past 5000, replays full history, and completes!
  await engine.reconcileNow();
  await engine.reconcileNow();

  const settled = getRuntimeCallById(sqlite, call.callId);
  assert.equal(settled?.state, "completed", "must settle completed continuation past 5000 events without livelock");
  assert.equal(settled?.resultText, "finished successfully");
  assert.equal(settled?.cursorSeq, 5009);
  assert.equal(settled?.switchedEnvironmentId, "env_2");
  const taskRow = findTaskById(taskId);
  assert.equal(taskRow?.lockedBy, null, "task barrier must be released after completed orphan settles");
});

test("Inactivity Regression 4: positional command secrets are never persisted in activeItemsJson, blockInfoJson, errorJson, or logs", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-cmd-redact-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Command Redaction", rootPath: tmpRoot })!;
  assert.ok(project);

  const syntheticSecret = ["synthetic", "private", "deploy", "arg"].join("-");
  const createdMs = Date.parse("2026-12-25T05:00:00.000Z");
  const cmdStartedMs = createdMs + 10_000;
  const nowMs = cmdStartedMs + 61 * 60 * 1000; // 61 min > 60 min command ceiling
  const createdIso = new Date(createdMs).toISOString();
  const taskId = "task_cmd_redact";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_redact', ?, ?)`,
    )
    .run(taskId, project.id, "Redact positional secrets", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "att_redact",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_cmd_redact",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_cmd_redact",
    rootRequestId: "req_redact",
    turnId: "turn_redact",
    cursorSeq: 3,
    lastActivityAt: createdIso,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  const events: ThreadEventRow[] = [
    evWithCreatedAt(evRequested("thr_cmd_redact", 1, { requestId: "req_redact", marker: "aifh_cmd_redact" }), createdMs),
    evWithCreatedAt(evTurnStarted("thr_cmd_redact", 2, "turn_redact"), createdMs + 1_000),
    evWithCreatedAt(evAccepted("thr_cmd_redact", 3, "req_redact", "turn_redact"), createdMs + 2_000),
    evCommandStartedAt(
      "thr_cmd_redact",
      4,
      "turn_redact",
      "cmd_deploy",
      `./deploy.sh ${syntheticSecret}`,
      cmdStartedMs,
    ),
  ];

  // Also verify reducer directly strips arbitrary positional args for non-subcommands while keeping safe subcommands
  const directState = reduceCallEvents(
    createInitialCallReducerState({ marker: "aifh_cmd_redact", bbThreadId: "thr_cmd_redact" }),
    [
      ...events,
      evCommandStartedAt("thr_cmd_redact", 5, "turn_redact", "cmd_node", `node ${syntheticSecret}`, cmdStartedMs + 100),
      evCommandStartedAt("thr_cmd_redact", 6, "turn_redact", "cmd_npm", `npm test -- ${["--tok", "en"].join("")}=xyz`, cmdStartedMs + 200),
    ],
  );
  assert.equal(directState.activeItems["turn_redact:cmd_deploy"]?.label, "deploy.sh");
  assert.equal(directState.activeItems["turn_redact:cmd_node"]?.label, "node");
  assert.equal(directState.activeItems["turn_redact:cmd_npm"]?.label, "npm test");

  const capturedLogs: Array<{ level: string; line: string }> = [];
  const logSink = {
    debug: (line: string) => capturedLogs.push({ level: "debug", line }),
    info: (line: string) => capturedLogs.push({ level: "info", line }),
    warn: (line: string) => capturedLogs.push({ level: "warn", line }),
    error: (line: string) => capturedLogs.push({ level: "error", line }),
  };

  let stopCalls = 0;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_redact",
          environmentId: "env_1",
          status: stopCalls === 0 ? "active" : "idle",
          runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => queryMockEvents(events, args),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    logSink,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(stopCalls, 1);
  assert.equal(summary.settledOrphaned, 1);

  const failedCall = getRuntimeCallById(sqlite, call.callId);
  assert.equal(failedCall?.state, "failed");
  assert.doesNotMatch(failedCall?.activeItemsJson ?? "", new RegExp(syntheticSecret));
  assert.doesNotMatch(failedCall?.blockInfoJson ?? "", new RegExp(syntheticSecret));
  assert.doesNotMatch(failedCall?.errorJson ?? "", new RegExp(syntheticSecret));

  const blockInfo = JSON.parse(failedCall?.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    hungCommand?: string | null;
  };
  assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfo.hungCommand, "deploy.sh");

  for (const entry of capturedLogs) {
    assert.doesNotMatch(
      entry.line,
      new RegExp(syntheticSecret),
      `positional secret leaked into ${entry.level} log`,
    );
  }
});

test("Inactivity Regression 5: quoted or unparseable executables fail closed and never leak following positional arguments", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aif-cmd-quoted-"));
  const sqlite = new Database(":memory:");
  t.after(() => {
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    resetHandoffEnv();
  });

  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  const project = createProject({ name: "Quoted Command Redaction", rootPath: tmpRoot })!;
  assert.ok(project);

  const syntheticSecret = ["synthetic", "private", "deploy", "arg"].join("-");
  const createdMs = Date.parse("2026-12-25T06:00:00.000Z");
  const cmdStartedMs = createdMs + 10_000;
  const nowMs = cmdStartedMs + 61 * 60 * 1000;
  const createdIso = new Date(createdMs).toISOString();
  const taskId = "task_cmd_quoted";
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
       VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_quoted', ?, ?)`,
    )
    .run(taskId, project.id, "Fail-closed quoted command redaction", new Date(nowMs + 60_000).toISOString(), createdIso, createdIso);

  const call = createRuntimeCall(sqlite, {
    taskId,
    stageAttemptId: "att_quoted",
    workflowKind: "implementer",
    logicalSlot: "implementer",
    iteration: 1,
    bbThreadId: "thr_cmd_quoted",
    environmentId: "env_1",
    providerId: "codex",
    model: "gpt-5.4",
    marker: "aifh_cmd_quoted",
    rootRequestId: "req_quoted",
    turnId: "turn_quoted",
    cursorSeq: 3,
    lastActivityAt: createdIso,
    activeItemsJson: null,
    state: "running",
    now: createdIso,
  });

  const events: ThreadEventRow[] = [
    evWithCreatedAt(evRequested("thr_cmd_quoted", 1, { requestId: "req_quoted", marker: "aifh_cmd_quoted" }), createdMs),
    evWithCreatedAt(evTurnStarted("thr_cmd_quoted", 2, "turn_quoted"), createdMs + 1_000),
    evWithCreatedAt(evAccepted("thr_cmd_quoted", 3, "req_quoted", "turn_quoted"), createdMs + 2_000),
    evCommandStartedAt(
      "thr_cmd_quoted",
      4,
      "turn_quoted",
      "cmd_quoted_double",
      `"./deploy.sh" ${syntheticSecret}`,
      cmdStartedMs,
    ),
  ];

  // Direct reducer checks across quoted, subshell, and shell-escaped forms
  const directState = reduceCallEvents(
    createInitialCallReducerState({ marker: "aifh_cmd_quoted", bbThreadId: "thr_cmd_quoted" }),
    [
      ...events,
      evCommandStartedAt(
        "thr_cmd_quoted",
        5,
        "turn_quoted",
        "cmd_quoted_single",
        `'./deploy.sh' ${syntheticSecret}`,
        cmdStartedMs + 100,
      ),
      evCommandStartedAt(
        "thr_cmd_quoted",
        6,
        "turn_quoted",
        "cmd_subshell",
        `$(which deploy) ${syntheticSecret}`,
        cmdStartedMs + 200,
      ),
      evCommandStartedAt(
        "thr_cmd_quoted",
        7,
        "turn_quoted",
        "cmd_quoted_env",
        `FOO="a ${syntheticSecret} b" ./deploy.sh`,
        cmdStartedMs + 300,
      ),
      evCommandStartedAt(
        "thr_cmd_quoted",
        8,
        "turn_quoted",
        "cmd_escaped_env",
        `FOO=a\\ ${syntheticSecret} ./deploy.sh`,
        cmdStartedMs + 400,
      ),
      evCommandStartedAt(
        "thr_cmd_quoted",
        9,
        "turn_quoted",
        "cmd_env_quoted_exec",
        `env "./deploy.sh" ${syntheticSecret}`,
        cmdStartedMs + 500,
      ),
    ],
  );
  for (const key of [
    "turn_quoted:cmd_quoted_double",
    "turn_quoted:cmd_quoted_single",
    "turn_quoted:cmd_subshell",
    "turn_quoted:cmd_quoted_env",
    "turn_quoted:cmd_escaped_env",
    "turn_quoted:cmd_env_quoted_exec",
  ]) {
    assert.equal(
      directState.activeItems[key]?.label ?? null,
      null,
      `${key} must fail closed instead of picking a following argument`,
    );
  }

  const capturedLogs: Array<{ level: string; line: string }> = [];
  const logSink = {
    debug: (line: string) => capturedLogs.push({ level: "debug", line }),
    info: (line: string) => capturedLogs.push({ level: "info", line }),
    warn: (line: string) => capturedLogs.push({ level: "warn", line }),
    error: (line: string) => capturedLogs.push({ level: "error", line }),
  };

  let stopCalls = 0;
  const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
    providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
    projects: { commands: async () => ({ commands: [] }) },
    threads: {
      spawn: async () => {
        throw new Error("unexpected spawn");
      },
      send: async () => {
        throw new Error("unexpected send");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_1",
          parentThreadId: "thr_parent_quoted",
          environmentId: "env_1",
          status: stopCalls === 0 ? "active" : "idle",
          runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
        }),
      stop: async () => {
        stopCalls += 1;
        return stopOk();
      },
      archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
      list: async () => [],
      output: async () => ({ output: null }),
      events: {
        list: async (args) => queryMockEvents(events, args),
      },
      queuedMessages: { list: async () => [] },
    },
  };

  const engine = startHandoffCore({
    sqlite,
    sdk,
    logSink,
    autoStart: false,
    pollIntervalMs: 60_000,
    upstreamSha: UPSTREAM_SHA,
    now: () => nowMs,
  });
  t.after(async () => {
    await engine.stop();
  });

  const summary = await engine.reconcileNow();
  assert.equal(stopCalls, 1);
  assert.equal(summary.settledOrphaned, 1);

  const failedCall = getRuntimeCallById(sqlite, call.callId);
  assert.equal(failedCall?.state, "failed");
  assert.doesNotMatch(failedCall?.activeItemsJson ?? "", new RegExp(syntheticSecret));
  assert.doesNotMatch(failedCall?.blockInfoJson ?? "", new RegExp(syntheticSecret));
  assert.doesNotMatch(failedCall?.errorJson ?? "", new RegExp(syntheticSecret));

  const blockInfo = JSON.parse(failedCall?.blockInfoJson ?? "{}") as {
    adapterCode?: string;
    hungCommand?: string | null;
  };
  assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  assert.equal(blockInfo.hungCommand, "command");

  for (const entry of capturedLogs) {
    assert.doesNotMatch(
      entry.line,
      new RegExp(syntheticSecret),
      `positional secret leaked into ${entry.level} log`,
    );
  }
});

test("Inactivity Regression 6: pre-stop event re-drain prevents false timeout on concurrent completion and defers on transient poll error", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // (a) Completion arrives during threads.get and threads.list returns 0 while silentMs > inactivityTimeoutMs
  {
    const startMs = Date.parse("2026-12-26T01:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_r6_race";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let threadStatus: "active" | "idle" = "active";
    let getCount = 0;

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_r6a", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_r6a"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_r6a", "turn_r6a"), nowMs),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r6a",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            nowMs = startMs + 30 * 60 * 1000;
          } else if (getCount === 2) {
            nowMs = startMs + 31 * 60 * 1000;
            events.push(
              evWithCreatedAt(
                evAgentMessage(childThreadId, ++seq, "turn_r6a", "completed right before stop"),
                nowMs,
              ),
              evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_r6a", "completed"), nowMs),
            );
            threadStatus = "idle";
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r6a",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => [
          {
            ...makeThreadResponse({
              id: childThreadId,
              projectId: "bb_proj_1",
              parentThreadId: "thr_parent_r6a",
              environmentId: "env_1",
              status: threadStatus,
              runtime: threadRuntime(threadStatus),
            }),
            activity: {
              activeWorkflowCount: 0,
              activeBackgroundAgentCount: 0,
              activeBackgroundCommandCount: threadStatus === "active" ? 1 : 0,
              activePlanModeCount: 0,
            },
          } as unknown as Awaited<ReturnType<BbRuntimeSdk["threads"]["list"]>>[number],
        ],
        output: async () => ({ output: null }),
        events: { list: async (args) => queryMockEvents(events, args) },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_r6a",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    const result = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      cwd: tmpRoot,
      projectRoot: tmpRoot,
      prompt: "concurrent completion before stop",
      workflowKind: "implementer",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_r6a" },
      execution: {
        inactivityTimeoutMs: 20 * 60 * 1000,
        commandSilenceTimeoutMs: 60 * 60 * 1000,
      },
    });

    assert.equal(result.outputText, "completed right before stop");
    assert.equal(stopCalls, 0);
  }

  // (b) Pre-stop event re-drain transiently fails once -> defers stop and returns completion on next poll
  {
    const startMs = Date.parse("2026-12-26T02:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_r6_err";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let eventListCalls = 0;
    let threadStatus: "active" | "idle" = "active";
    let getCount = 0;

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_r6b", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_r6b"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_r6b", "turn_r6b"), nowMs),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r6b",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            nowMs = startMs + 25 * 60 * 1000;
            events.push(
              evWithCreatedAt(
                evAgentMessage(childThreadId, ++seq, "turn_r6b", "recovered after pre-stop poll error"),
                nowMs,
              ),
              evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_r6b", "completed"), nowMs),
            );
            threadStatus = "idle";
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r6b",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => [],
        output: async () => ({ output: null }),
        events: {
          list: async (args) => {
            eventListCalls += 1;
            // Call 1 = initial loop drain; Call 2 = pre-stop re-drain -> fail transiently once
            if (eventListCalls === 2) {
              throw new Error("HTTP 503: events temporarily unavailable on pre-stop check");
            }
            return queryMockEvents(events, args);
          },
        },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_r6b",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    const result = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      cwd: tmpRoot,
      projectRoot: tmpRoot,
      prompt: "pre-stop re-drain transient error",
      workflowKind: "implementer",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_r6b" },
      execution: {
        inactivityTimeoutMs: 20 * 60 * 1000,
        commandSilenceTimeoutMs: 60 * 60 * 1000,
      },
    });

    assert.equal(result.outputText, "recovered after pre-stop poll error");
    assert.equal(stopCalls, 0);
    assert.ok(eventListCalls >= 3);
  }
});

test("Inactivity Regression 7: transient threads.list failure preserves command silence window and persistent failure stays bounded", async (t) => {
  const { sqlite, tmpRoot } = setupTestEnv(t);

  // (a) First threads.list call fails at 30m, next succeeds with activeBackgroundCommandCount=1, finishes at 31m
  {
    const startMs = Date.parse("2026-12-26T03:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_r7_recover";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let listCalls = 0;
    let threadStatus: "active" | "idle" = "active";
    let getCount = 0;

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_r7a", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_r7a"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_r7a", "turn_r7a"), nowMs),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r7a",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            nowMs = startMs + 30 * 60 * 1000;
          } else if (getCount === 2) {
            assert.equal(stopCalls, 0, "transient threads.list failure must not stop at 30m");
            nowMs = startMs + 30.5 * 60 * 1000;
          } else if (getCount === 3) {
            assert.equal(stopCalls, 0);
            nowMs = startMs + 31 * 60 * 1000;
            events.push(
              evWithCreatedAt(
                evAgentMessage(childThreadId, ++seq, "turn_r7a", "recovered after threads.list blip"),
                nowMs,
              ),
              evWithCreatedAt(evTurnCompleted(childThreadId, ++seq, "turn_r7a", "completed"), nowMs),
            );
            threadStatus = "idle";
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r7a",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => {
          listCalls += 1;
          if (listCalls === 1) {
            throw new Error("HTTP 503: threads.list temporarily unavailable");
          }
          return [
            {
              ...makeThreadResponse({
                id: childThreadId,
                projectId: "bb_proj_1",
                parentThreadId: "thr_parent_r7a",
                environmentId: "env_1",
                status: threadStatus,
                runtime: threadRuntime(threadStatus),
              }),
              activity: {
                activeWorkflowCount: 0,
                activeBackgroundAgentCount: 0,
                activeBackgroundCommandCount: threadStatus === "active" ? 1 : 0,
                activePlanModeCount: 0,
              },
            } as unknown as Awaited<ReturnType<BbRuntimeSdk["threads"]["list"]>>[number],
          ];
        },
        output: async () => ({ output: null }),
        events: { list: async (args) => queryMockEvents(events, args) },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_r7a",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    const result = await adapter.run({
      runtimeId: "codex",
      providerId: "codex",
      transport: RuntimeTransport.SDK,
      cwd: tmpRoot,
      projectRoot: tmpRoot,
      prompt: "transient threads.list error recovery",
      workflowKind: "implementer",
      usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_r7a" },
      execution: {
        inactivityTimeoutMs: 20 * 60 * 1000,
        commandSilenceTimeoutMs: 60 * 60 * 1000,
      },
    });

    assert.equal(result.outputText, "recovered after threads.list blip");
    assert.equal(stopCalls, 0);
    assert.ok(listCalls >= 2);
  }

  // (b) Persistent threads.list error stays bounded and stops once commandSilenceTimeoutMs (60m) is reached
  {
    const startMs = Date.parse("2026-12-26T04:00:00.000Z");
    let nowMs = startMs;
    const childThreadId = "thr_inact_r7_bounded";
    const events: ThreadEventRow[] = [];
    let seq = 0;
    let stopCalls = 0;
    let getCount = 0;
    let threadStatus: "active" | "idle" = "active";

    const sdk: BbRuntimeSdk = {
      providers: {
        list: async () => [makeProvider("codex")],
        models: async () => makeModelsResponse("gpt-5.4"),
      },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async (args) => {
          const marker = extractMarkerFromSpawnInput(
            args.input as Array<{ type: string; text?: string; visibility?: string }>,
          );
          assert.ok(marker);
          events.push(
            evWithCreatedAt(evRequested(childThreadId, ++seq, { requestId: "req_r7b", marker }), nowMs),
            evWithCreatedAt(evTurnStarted(childThreadId, ++seq, "turn_r7b"), nowMs),
            evWithCreatedAt(evAccepted(childThreadId, ++seq, "req_r7b", "turn_r7b"), nowMs),
          );
          return makeThreadResponse({
            id: childThreadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r7b",
            environmentId: "env_1",
            status: "active",
            runtime: threadRuntime("active"),
          });
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          getCount += 1;
          if (getCount === 1) {
            nowMs = startMs + 30 * 60 * 1000;
          } else if (getCount === 2) {
            assert.equal(stopCalls, 0, "must still defer at 30m (< 60m)");
            nowMs = startMs + 60 * 60 * 1000;
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_r7b",
            environmentId: "env_1",
            status: threadStatus,
            runtime: threadRuntime(threadStatus),
          });
        },
        stop: async () => {
          stopCalls += 1;
          threadStatus = "idle";
          return stopOk();
        },
        list: async () => {
          throw new Error("HTTP 503: threads.list permanently down");
        },
        output: async () => ({ output: null }),
        events: { list: async (args) => queryMockEvents(events, args) },
        queuedMessages: { list: async () => [] },
      },
    };

    const adapter = createBbRuntimeAdapter({
      sdk,
      sqlite,
      resolveTaskThreadContext: () => ({
        projectId: "bb_proj_1",
        parentThreadId: "thr_parent_r7b",
        environmentId: "env_1",
        hostId: "host_1",
        rootPath: tmpRoot,
      }),
      resolveStageSelection: () => ({ providerId: "codex", model: "gpt-5.4" }),
      pollIntervalMs: 5,
      now: () => nowMs,
    });

    await assert.rejects(
      () =>
        adapter.run({
          runtimeId: "codex",
          providerId: "codex",
          transport: RuntimeTransport.SDK,
          cwd: tmpRoot,
          projectRoot: tmpRoot,
          prompt: "persistent threads.list outage bounded stop",
          workflowKind: "implementer",
          usageContext: { source: UsageSource.SUBAGENT, taskId: "task_inact_r7b" },
          execution: {
            inactivityTimeoutMs: 20 * 60 * 1000,
            commandSilenceTimeoutMs: 60 * 60 * 1000,
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof RuntimeExecutionError);
        assert.equal(err.adapterCode, "bb_inactivity_timeout");
        return true;
      },
    );
    assert.equal(stopCalls, 1);
  }
});

test("Inactivity Regression 8: reconcileNow holds barrier on transient threads.get, queuedMessages.list, or threads.list failure and stays bounded at 60m", async (t) => {
  for (const failingProbe of ["threads.get", "queuedMessages.list", "threads.list"] as const) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `aif-reconcile-probe-${failingProbe.replace(".", "-")}-`));
    const sqlite = new Database(":memory:");
    t.after(() => {
      unbindDb();
      sqlite.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      resetHandoffEnv();
    });

    initHandoffCoreDb(sqlite, UPSTREAM_SHA);
    const project = createProject({ name: `Reconcile ${failingProbe}`, rootPath: tmpRoot })!;
    assert.ok(project);

    const createdMs = Date.parse("2026-12-26T05:00:00.000Z");
    let nowMs = createdMs + 30 * 60 * 1000; // 30m silent (> 20m inactivity, < 60m command ceiling)
    const createdIso = new Date(createdMs).toISOString();
    const taskId = `task_reconcile_${failingProbe.replace(".", "_")}`;
    sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, title, status, execution_owner, paused, locked_by, locked_until, stage_attempt_id, created_at, updated_at)
         VALUES (?, ?, ?, 'implementing', 'ai', 0, 'old_coord', ?, 'att_probe', ?, ?)`,
      )
      .run(
        taskId,
        project.id,
        `Probe failure: ${failingProbe}`,
        new Date(nowMs + 60_000).toISOString(),
        createdIso,
        createdIso,
      );

    const call = createRuntimeCall(sqlite, {
      taskId,
      stageAttemptId: "att_probe",
      workflowKind: "implementer",
      logicalSlot: "implementer",
      iteration: 1,
      bbThreadId: `thr_reconcile_${failingProbe.replace(".", "_")}`,
      environmentId: "env_1",
      providerId: "codex",
      model: "gpt-5.4",
      marker: `aifh_${failingProbe.replace(".", "_")}`,
      cursorSeq: 3,
      lastActivityAt: createdIso,
      activeItemsJson: null,
      state: "running",
      now: createdIso,
    });

    let stopCalls = 0;
    const sdk: BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk = {
      providers: { list: async () => [], models: async () => makeModelsResponse("gpt-5.4") },
      projects: { commands: async () => ({ commands: [] }) },
      threads: {
        spawn: async () => {
          throw new Error("unexpected spawn");
        },
        send: async () => {
          throw new Error("unexpected send");
        },
        get: async ({ threadId }) => {
          if (failingProbe === "threads.get") {
            throw new Error("HTTP 503: threads.get temporarily unavailable");
          }
          return makeThreadResponse({
            id: threadId,
            projectId: "bb_proj_1",
            parentThreadId: "thr_parent_probe",
            environmentId: "env_1",
            status: stopCalls === 0 ? "active" : "idle",
            runtime: threadRuntime(stopCalls === 0 ? "active" : "idle"),
          });
        },
        stop: async () => {
          stopCalls += 1;
          return stopOk();
        },
        archive: async ({ threadId }) => ({ ok: true, archivedThreadIds: [threadId] }),
        list: async () => {
          if (failingProbe === "threads.list") {
            throw new Error("HTTP 503: threads.list temporarily unavailable");
          }
          return [];
        },
        output: async () => ({ output: null }),
        events: {
          list: async () => [],
        },
        queuedMessages: {
          list: async () => {
            if (failingProbe === "queuedMessages.list") {
              throw new Error("HTTP 503: queuedMessages.list temporarily unavailable");
            }
            return [];
          },
        },
      },
    };

    const engine = startHandoffCore({
      sqlite,
      sdk,
      autoStart: false,
      pollIntervalMs: 60_000,
      upstreamSha: UPSTREAM_SHA,
      now: () => nowMs,
    });
    t.after(async () => {
      await engine.stop();
    });

    // At 30m (< 60m): must NOT stop, must renew barrier lock, call stays running
    const summary30m = await engine.reconcileNow();
    assert.equal(stopCalls, 0, `${failingProbe}: must NOT stop at 30m`);
    assert.equal(summary30m.heldBarriers, 1, `${failingProbe}: must hold barrier at 30m`);
    assert.equal(summary30m.settledOrphaned, 0, `${failingProbe}: must not settle at 30m`);
    assert.equal(getRuntimeCallById(sqlite, call.callId)?.state, "running");
    const taskAt30m = findTaskById(taskId);
    assert.ok(taskAt30m?.lockedUntil && Date.parse(taskAt30m.lockedUntil) > nowMs + 60_000);

    // At 61m (>= 60m command silence ceiling): persistent outage stays bounded and stops
    nowMs = createdMs + 61 * 60 * 1000;
    const summary61m = await engine.reconcileNow();
    assert.equal(stopCalls, 1, `${failingProbe}: persistent outage must stop once 60m ceiling is reached`);
    assert.equal(summary61m.settledOrphaned, 1, `${failingProbe}: must settle at 61m`);
    const callAt61m = getRuntimeCallById(sqlite, call.callId);
    assert.equal(callAt61m?.state, "failed");
    const blockInfo = JSON.parse(callAt61m?.blockInfoJson ?? "{}") as { adapterCode?: string };
    assert.equal(blockInfo.adapterCode, "bb_inactivity_timeout");
  }
});
