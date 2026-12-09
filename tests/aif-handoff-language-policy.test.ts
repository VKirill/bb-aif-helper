import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { stopOk, threadRuntime } from "./fixtures.ts";
import { bootstrapRuntimeRegistry } from "../lib/handoff-core/runtime/bootstrap.ts";
import { buildLanguageDirective } from "../lib/handoff-core/runtime/languagePolicy.ts";
import type { RuntimeRegistryLogger } from "../lib/handoff-core/runtime/registry.ts";
import { RuntimeTransport, UsageSource } from "../lib/handoff-core/runtime/types.ts";
import { bindProject, initHandoffCoreDb } from "../lib/handoff-core/seam/bindings.ts";
import type { BbRuntimeSdk } from "../lib/handoff-core/seam/bb-runtime-adapter.ts";
import { setHandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setBbRuntimeAdapterDeps } from "../lib/handoff-core/seam/runtime-bootstrap.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

const SILENT_LOGGER: RuntimeRegistryLogger = {
  debug() {},
  warn() {},
  error() {},
};

// ---------------------------------------------------------------------------
// 1. Unit tests ported 1:1 from upstream languagePolicy.test.ts
// ---------------------------------------------------------------------------

test("buildLanguageDirective returns empty string for artifacts=en", () => {
  assert.equal(buildLanguageDirective({ artifacts: "en", technicalTerms: "keep" }), "");
});

test("buildLanguageDirective returns empty string for undefined artifacts", () => {
  assert.equal(buildLanguageDirective({ artifacts: undefined, technicalTerms: "keep" }), "");
});

test("buildLanguageDirective returns empty string for null artifacts", () => {
  assert.equal(buildLanguageDirective({ artifacts: null, technicalTerms: "keep" }), "");
});

test("buildLanguageDirective returns empty string for whitespace-only artifacts", () => {
  assert.equal(buildLanguageDirective({ artifacts: "   ", technicalTerms: "keep" }), "");
});

test("buildLanguageDirective includes Russian language and keep-identifiers rule when artifacts=ru & technical_terms=keep", () => {
  const out = buildLanguageDirective({ artifacts: "ru", technicalTerms: "keep" });
  assert.ok(out.includes("Russian"));
  assert.ok(out.includes("русском"));
  assert.ok(out.includes("identifiers"));
  assert.ok(out.includes("file paths"));
  assert.ok(out.includes("CLI flags"));
});

test("buildLanguageDirective omits keep-identifiers rule when artifacts=fr & technical_terms=translate", () => {
  const out = buildLanguageDirective({ artifacts: "fr", technicalTerms: "translate" });
  assert.ok(out.includes("French"));
  assert.ok(!out.includes("Keep technical tokens in English"));
  assert.ok(out.includes("translated where a natural equivalent"));
});

test("buildLanguageDirective handles artifacts=ru & technical_terms=translate", () => {
  const out = buildLanguageDirective({ artifacts: "ru", technicalTerms: "translate" });
  assert.ok(out.includes("Russian"));
  assert.ok(out.includes("русском"));
  assert.ok(!out.includes("Keep technical tokens in English"));
  assert.ok(out.includes("translated where a natural equivalent"));
});

test("buildLanguageDirective resolves uppercase codes case-insensitively", () => {
  const out = buildLanguageDirective({ artifacts: "RU", technicalTerms: "keep" });
  assert.ok(out.includes("Russian"));
});

test("buildLanguageDirective handles BCP-47-style region subtags by using the primary code", () => {
  const out = buildLanguageDirective({ artifacts: "pt-BR", technicalTerms: "keep" });
  assert.ok(out.includes("Portuguese"));
});

test("buildLanguageDirective treats en-US as a no-op (primary subtag check)", () => {
  assert.equal(buildLanguageDirective({ artifacts: "en-US", technicalTerms: "keep" }), "");
});

test("buildLanguageDirective treats en_GB as a no-op (primary subtag check, underscore separator)", () => {
  assert.equal(buildLanguageDirective({ artifacts: "en_GB", technicalTerms: "keep" }), "");
});

test("buildLanguageDirective falls back to the raw code when the language is not in the lookup table", () => {
  const out = buildLanguageDirective({ artifacts: "eo", technicalTerms: "keep" });
  assert.ok(out.includes("eo"));
  assert.ok(out.includes("Language policy"));
});

// ---------------------------------------------------------------------------
// 2. End-to-end: RuntimeRegistry -> hwaGetProjectConfig -> BbRuntimeAdapter
// ---------------------------------------------------------------------------

function makeCompletedChildSdk(capturedSpawns: Array<Record<string, unknown>>): BbRuntimeSdk {
  let seqCounter = 0;
  return {
    providers: {
      list: async () => [
        {
          id: "codex",
          pluginId: "codex",
          displayName: "Codex",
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
          composerActions: [{ kind: "skills", trigger: "$" }],
          logoUrl: null,
          maintenance: { health: false, installation: false, usage: false },
        },
      ],
      models: async () => ({
        modelLoadError: null,
        permissionCeiling: "full",
        providers: [],
        selectedOnlyModels: [],
        models: [
          {
            id: "gpt-5.4",
            model: "gpt-5.4",
            displayName: "GPT-5.4",
            description: "Default",
            isDefault: true,
            defaultReasoningEffort: "medium",
            reasoningDiscovery: "known",
            supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
          },
        ],
      }),
    },
    projects: {
      commands: async () => ({ commands: [] }),
    },
    threads: {
      spawn: async (args) => {
        capturedSpawns.push(structuredClone(args) as unknown as Record<string, unknown>);
        return makeThreadResponse({
          id: `thr_child_${capturedSpawns.length}`,
          projectId: args.projectId,
          parentThreadId: args.parentThreadId ?? null,
          environmentId: args.environment?.type === "reuse" ? args.environment.environmentId : null,
          providerId: args.providerId,
          status: "idle",
          runtime: threadRuntime("idle"),
        });
      },
      send: async () => {
        throw new Error("send should not be called on new_session spawn");
      },
      get: async ({ threadId }) =>
        makeThreadResponse({
          id: threadId,
          projectId: "bb_proj_lang",
          parentThreadId: "thr_parent_lang",
          environmentId: "env_lang",
          providerId: "codex",
          status: "idle",
          runtime: threadRuntime("idle"),
        }),
      list: async () => [],
      output: async () => ({ output: null }),
      stop: async () => stopOk(),
      events: {
        list: async ({ threadId, afterSeq }) => {
          const after = Number(afterSeq ?? "0");
          const call = capturedSpawns.at(-1) as { input: Array<{ type: string; text?: string }> } | undefined;
          const agentBlock = call?.input.find((b) => (b as { visibility?: string }).visibility === "agent-only");
          const markerMatch = /\[aifh-call:(aifh_[a-z0-9]+)\]/.exec(agentBlock?.text ?? "");
          const markerText = markerMatch ? `[aifh-call:${markerMatch[1]}]` : "";
          const rows = [
            {
              id: `ev_${++seqCounter}`,
              threadId,
              seq: 1,
              createdAt: 1000,
              scope: { kind: "thread" as const },
              type: "client/turn/requested" as const,
              data: {
                direction: "outbound" as const,
                requestId: "req_lang_1",
                initiator: "agent" as const,
                senderThreadId: "thr_parent_lang",
                source: "spawn" as const,
                target: { kind: "thread-start" as const },
                request: { method: "thread/start" as const, params: {} },
                execution: {
                  model: "gpt-5.4",
                  reasoningLevel: "medium",
                  serviceTier: "default",
                  permissionMode: "auto" as const,
                  source: "client/thread/start" as const,
                },
                input: [
                  {
                    type: "text" as const,
                    text: markerText,
                    mentions: [],
                    visibility: "agent-only" as const,
                  },
                ],
              },
            },
            {
              id: `ev_${++seqCounter}`,
              threadId,
              seq: 2,
              createdAt: 1001,
              scope: { kind: "turn" as const, turnId: "turn_lang_1" },
              type: "turn/input/accepted" as const,
              data: { clientRequestId: "req_lang_1", providerThreadId: "prov_lang_1" },
            },
            {
              id: `ev_${++seqCounter}`,
              threadId,
              seq: 3,
              createdAt: 1002,
              scope: { kind: "turn" as const, turnId: "turn_lang_1" },
              type: "item/completed" as const,
              data: {
                providerThreadId: "prov_lang_1",
                item: { type: "agentMessage" as const, id: "item_1", text: "Готово" },
              },
            },
            {
              id: `ev_${++seqCounter}`,
              threadId,
              seq: 4,
              createdAt: 1003,
              scope: { kind: "turn" as const, turnId: "turn_lang_1" },
              type: "turn/completed" as const,
              data: { status: "completed" as const, providerThreadId: "prov_lang_1" },
            },
          ];
          return rows.filter((r) => r.seq > after);
        },
      },
      queuedMessages: {
        list: async () => [],
      },
    },
  };
}

test("RuntimeRegistry applyLanguageDirective reads .ai-factory/config.yaml via hwaGetProjectConfig and propagates directive into BbRuntimeAdapter spawn input", async (t) => {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-lang-policy-"));
  fs.mkdirSync(path.join(tmpRoot, ".ai-factory"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, ".ai-factory", "config.yaml"),
    [
      "language:",
      "  ui: ru",
      "  artifacts: ru",
      "  technical_terms: keep",
      "",
    ].join("\n"),
    "utf8",
  );

  const hostConfigCalls: Array<{ method: string; projectRoot: string }> = [];
  const capturedSpawns: Array<Record<string, unknown>> = [];

  t.after(() => {
    setBbRuntimeAdapterDeps(null);
    setHandoffHostClient(null);
    setHandoffLogSink(null);
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  setHandoffLogSink(null);
  initHandoffCoreDb(sqlite, UPSTREAM_SHA);
  bindProject({
    projectId: "proj_lang",
    hostId: "host_lang",
    rootPath: tmpRoot,
    pathFlavor: process.platform === "win32" ? "win32" : "posix",
    bbProjectId: "bb_proj_lang",
    bbEnvironmentId: "env_lang",
  });

  setHandoffHostClient({
    call: async (method, input) => {
      if (method === "hwaGetProjectConfig") {
        hostConfigCalls.push({
          method,
          projectRoot: (input as { projectRoot: string }).projectRoot,
        });
      }
      const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
      return handler(input) as never;
    },
  });

  const sdk = makeCompletedChildSdk(capturedSpawns);
  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    pollIntervalMs: 5,
    resolveTaskThreadContext: () => ({
      projectId: "bb_proj_lang",
      parentThreadId: "thr_parent_lang",
      environmentId: "env_lang",
      hostId: "host_lang",
      rootPath: tmpRoot,
    }),
    resolveStageSelection: () => ({
      providerId: "codex",
      model: "gpt-5.4",
    }),
  });

  const registry = await bootstrapRuntimeRegistry({ logger: SILENT_LOGGER });
  const adapter = registry.resolveRuntime("bb-runtime");

  // 1. ru + keep
  const resKeep = await adapter.run({
    runtimeId: "bb-runtime",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectId: "bb_proj_lang",
    projectRoot: tmpRoot,
    cwd: tmpRoot,
    workflowKind: "planner",
    prompt: "Describe the authentication flow",
    execution: {
      systemPromptAppend: "Project scope rule.",
    },
    usageContext: {
      source: UsageSource.SUBAGENT,
      projectId: "proj_lang",
      taskId: "task_lang_1",
    },
  });

  assert.equal(resKeep.outputText, "Готово");
  assert.equal(hostConfigCalls.length, 1);
  assert.deepEqual(hostConfigCalls[0], { method: "hwaGetProjectConfig", projectRoot: tmpRoot });

  assert.equal(capturedSpawns.length, 1);
  const spawnInput1 = capturedSpawns[0]!.input as Array<{
    type: string;
    text: string;
    visibility?: string;
  }>;
  const agentOnly1 = spawnInput1.find((b) => b.visibility === "agent-only");
  assert.ok(agentOnly1, "agent-only block must be present in threads.spawn input");
  assert.ok(agentOnly1.text.includes("Project scope rule."));
  assert.ok(agentOnly1.text.includes("Language policy for all produced artifacts:"));
  assert.ok(agentOnly1.text.includes("Russian (русском языке)"));
  assert.ok(agentOnly1.text.includes("Keep technical tokens in English:"));

  // 2. ru + translate
  fs.writeFileSync(
    path.join(tmpRoot, ".ai-factory", "config.yaml"),
    [
      "language:",
      "  ui: ru",
      "  artifacts: ru",
      "  technical_terms: translate",
      "",
    ].join("\n"),
    "utf8",
  );

  await adapter.run({
    runtimeId: "bb-runtime",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectId: "bb_proj_lang",
    projectRoot: tmpRoot,
    cwd: tmpRoot,
    workflowKind: "implementer",
    prompt: "Implement the feature",
    execution: {
      systemPromptAppend: "Project scope rule.",
    },
    usageContext: {
      source: UsageSource.SUBAGENT,
      projectId: "proj_lang",
      taskId: "task_lang_2",
    },
  });

  assert.equal(capturedSpawns.length, 2);
  const spawnInput2 = capturedSpawns[1]!.input as Array<{
    type: string;
    text: string;
    visibility?: string;
  }>;
  const agentOnly2 = spawnInput2.find((b) => b.visibility === "agent-only");
  assert.ok(agentOnly2);
  assert.ok(agentOnly2.text.includes("Russian (русском языке)"));
  assert.ok(!agentOnly2.text.includes("Keep technical tokens in English:"));
  assert.ok(agentOnly2.text.includes("translated where a natural equivalent"));

  // 3. en -> no language directive injected
  fs.writeFileSync(
    path.join(tmpRoot, ".ai-factory", "config.yaml"),
    [
      "language:",
      "  ui: en",
      "  artifacts: en",
      "  technical_terms: keep",
      "",
    ].join("\n"),
    "utf8",
  );

  await adapter.run({
    runtimeId: "bb-runtime",
    providerId: "codex",
    transport: RuntimeTransport.SDK,
    projectId: "bb_proj_lang",
    projectRoot: tmpRoot,
    cwd: tmpRoot,
    workflowKind: "reviewer",
    prompt: "Review changes",
    execution: {
      systemPromptAppend: "Project scope rule.",
    },
    usageContext: {
      source: UsageSource.SUBAGENT,
      projectId: "proj_lang",
      taskId: "task_lang_3",
    },
  });

  assert.equal(capturedSpawns.length, 3);
  const spawnInput3 = capturedSpawns[2]!.input as Array<{
    type: string;
    text: string;
    visibility?: string;
  }>;
  const agentOnly3 = spawnInput3.find((b) => b.visibility === "agent-only");
  assert.ok(agentOnly3);
  assert.ok(agentOnly3.text.includes("Project scope rule."));
  assert.ok(!agentOnly3.text.includes("Language policy for all produced artifacts:"));
});
