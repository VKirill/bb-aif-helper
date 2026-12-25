import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  createProject,
  createTask,
  findProjectById,
  findTaskById,
  listCoordinatorActionableProjectIds,
  updateTaskStatus,
} from "@aif/data";
import { frozenPluginMigrations } from "../src/storage/legacy-migrations.ts";
import {
  notifyProjectBroadcast,
  notifyProjectRuntimeLimitBroadcast,
  notifyTaskBroadcast,
} from "../lib/handoff-core/agent/notifier.ts";
import { getEnv } from "../lib/handoff-core/shared/env.ts";
import { logger } from "../lib/handoff-core/shared/logger.ts";
import { unbindDb } from "../lib/handoff-core/shared/db.ts";
import {
  bindProject,
  findExactProjectBinding,
  getProjectBinding,
  hostForPath,
  initHandoffCoreDb,
  listProjectBindings,
  unbindProject,
} from "../lib/handoff-core/seam/bindings.ts";
import { createHandoffThreadBridge, type ThreadBridgeSdk } from "../lib/handoff-core/seam/thread-bridge.ts";
import {
  setHandoffBroadcastHandler,
  type HandoffBroadcastEvent,
} from "../lib/handoff-core/seam/broadcast.ts";
import {
  configureHandoffEnv,
  handoffEnvSource,
  resetHandoffEnv,
} from "../lib/handoff-core/seam/env-source.ts";
import { setHandoffLogSink } from "../lib/handoff-core/seam/log-sink.ts";
import { setHandoffHostClient, type HandoffHostClient } from "../lib/handoff-core/seam/host-client.ts";
import { hwaHandlers } from "../lib/handoff-core/seam/host-handlers.ts";

const UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";

function applyLegacyMigrations(sqlite: Database.Database, hasStrictRuns: boolean): void {
  sqlite.pragma("foreign_keys = ON");
  for (const statement of frozenPluginMigrations(hasStrictRuns)) {
    sqlite.exec(statement);
  }
}

test("handoffEnvSource pins BB invariants and supports configurable overrides", () => {
  resetHandoffEnv();
  try {
    const raw = handoffEnvSource();
    assert.equal(raw.AIF_GITHUB_ENABLED, "false");
    assert.equal(raw.AIF_GITHUB_SYNC_ENABLED, "false");
    assert.equal(raw.AIF_GITHUB_PUBLISH_ENABLED, "false");
    assert.equal(raw.PARTICIPANTS_MODE_ENABLED, "false");
    assert.equal(raw.AGENT_QUERY_AUDIT_ENABLED, "false");

    const env = getEnv();
    assert.equal(env.AIF_AGENT_ATTEMPT_RECOVERY_ENABLED, true);
    assert.equal(env.AIF_AGENT_VERIFY_REMEDIATION_ENABLED, true);
    assert.equal(env.PARTICIPANTS_MODE_ENABLED, false);
    assert.equal(env.AGENT_QUERY_AUDIT_ENABLED, false);
    assert.equal(env.AIF_GITHUB_PROJECT_CLONE_ENABLED, false);
    assert.equal(env.AIF_GITHUB_ISSUE_PR_ENABLED, false);
    assert.equal(env.AIF_TASK_WORKTREES_ENABLED, false);
    assert.equal(env.AIF_AGENT_ISOLATED_PROJECT_ADMISSION_ENABLED, false);
    assert.equal(env.AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED, true);
    assert.equal(env.COORDINATOR_MAX_CONCURRENT_TASKS, 24);
    assert.equal(env.COORDINATOR_MAX_CONCURRENT_PROJECTS, 10);
    assert.equal(env.AGENT_WAKE_ENABLED, false);
    assert.equal(env.POLL_INTERVAL_MS, 5000);
    assert.equal(env.LOG_LEVEL, "debug");

    configureHandoffEnv({
      POLL_INTERVAL_MS: 12_000,
      AGENT_VERIFY_MAX_FIX_ATTEMPTS: 4,
      PARTICIPANTS_MODE_ENABLED: "true",
      AGENT_QUERY_AUDIT_ENABLED: "true",
    });

    const updated = getEnv();
    assert.equal(updated.POLL_INTERVAL_MS, 12_000);
    assert.equal(updated.AGENT_VERIFY_MAX_FIX_ATTEMPTS, 4);
    assert.equal(updated.PARTICIPANTS_MODE_ENABLED, false);
    assert.equal(updated.AGENT_QUERY_AUDIT_ENABLED, false);
  } finally {
    resetHandoffEnv();
  }
});

test("log-sink formats single-line logs and redacts secrets and prompts", () => {
  const entries: Array<{ level: string; line: string }> = [];
  setHandoffLogSink({
    debug: (line) => entries.push({ level: "debug", line }),
    info: (line) => entries.push({ level: "info", line }),
    warn: (line) => entries.push({ level: "warn", line }),
    error: (line) => entries.push({ level: "error", line }),
  });

  try {
    const log = logger("db").child({ taskId: "task-1" });
    log.info(
      {
        projectId: "proj-1",
        token: "secret-abc",
        apiKey: "sk-1234567890abcdef",
        prompt: "raw user prompt\nwith newline",
        bearerField: "Bearer my-jwt-token",
        tokenInput: 120,
        promptLength: 42,
      },
      "stage\nstarted",
    );
    log.fatal("critical failure");

    assert.equal(entries.length, 2);
    assert.equal(entries[0].level, "info");
    assert.ok(entries[0].line.startsWith("[handoff:db] stage started "));
    assert.ok(!entries[0].line.includes("\n"));
    assert.ok(entries[0].line.includes("taskId=task-1"));
    assert.ok(entries[0].line.includes("projectId=proj-1"));
    assert.ok(entries[0].line.includes("token=[REDACTED]"));
    assert.ok(entries[0].line.includes("apiKey=[REDACTED]"));
    assert.ok(entries[0].line.includes("prompt=[REDACTED]"));
    assert.ok(entries[0].line.includes("bearerField=[REDACTED]"));
    assert.ok(entries[0].line.includes("tokenInput=120"));
    assert.ok(entries[0].line.includes("promptLength=42"));
    assert.ok(!entries[0].line.includes("secret-abc"));
    assert.ok(!entries[0].line.includes("sk-1234567890abcdef"));
    assert.ok(!entries[0].line.includes("raw user prompt"));
    assert.ok(!entries[0].line.includes("my-jwt-token"));

    assert.equal(entries[1].level, "error");
    assert.equal(entries[1].line, "[handoff:db] critical failure taskId=task-1");

    const plainLog = logger("stage");
    plainLog.warn({ err: new Error("bad\nstate"), longText: "x".repeat(250) }, "warned");
    assert.equal(entries[2].level, "warn");
    assert.ok(!entries[2].line.includes("\n"));
    assert.ok(entries[2].line.includes("Error: bad state"));
    assert.ok(entries[2].line.includes("[len=250]"));
  } finally {
    setHandoffLogSink(null);
  }
});

test("broadcast seam forwards notifier events and tolerates missing or failing handlers", async () => {
  setHandoffBroadcastHandler(null);
  assert.equal(
    await notifyProjectRuntimeLimitBroadcast("proj-1", "prof-1", { taskId: "t-1" }),
    false,
  );

  const received: HandoffBroadcastEvent[] = [];
  setHandoffBroadcastHandler(async (event) => {
    received.push(event);
    return true;
  });

  try {
    await notifyTaskBroadcast("task-42", "task:moved", {
      fromStatus: "backlog",
      toStatus: "planning",
    });
    await notifyProjectBroadcast("proj-1", "project:auto_queue_advanced", { taskId: "task-42" });
    const limitResult = await notifyProjectRuntimeLimitBroadcast("proj-1", null, {
      taskId: null,
    });
    assert.equal(limitResult, true);
    assert.equal(received.length, 3);
    assert.equal(received[0].kind, "task");
    assert.equal(received[1].kind, "project");
    assert.equal(received[2].kind, "runtime_limit");

    setHandoffBroadcastHandler(() => {
      throw new Error("boom");
    });
    assert.equal(await notifyProjectRuntimeLimitBroadcast("proj-1", null), false);
  } finally {
    setHandoffBroadcastHandler(null);
  }
});

test("initHandoffCoreDb coexists with 20 frozen legacy BB migrations and is idempotent", () => {
  for (const hasStrictRuns of [false, true]) {
    const sqlite = new Database(":memory:");
    const logLines: string[] = [];
    setHandoffLogSink({
      debug: () => {},
      info: (line) => logLines.push(line),
      warn: () => {},
      error: () => {},
    });

    try {
      applyLegacyMigrations(sqlite, hasStrictRuns);

      sqlite
        .prepare("INSERT INTO handoff_modes (threadId, mode) VALUES (?, ?)")
        .run("thr_legacy_1", '{"mode":"handoff"}');

      assert.equal(sqlite.pragma("user_version", { simple: true }), 0);

      initHandoffCoreDb(sqlite, UPSTREAM_SHA);

      assert.equal(sqlite.pragma("user_version", { simple: true }), 31);
      const legacyRow = sqlite
        .prepare("SELECT mode FROM handoff_modes WHERE threadId = ?")
        .get("thr_legacy_1") as { mode: string } | undefined;
      assert.equal(legacyRow?.mode, '{"mode":"handoff"}');

      const metaRows = sqlite
        .prepare("SELECT key, value FROM aifh_meta ORDER BY key")
        .all() as Array<{ key: string; value: string }>;
      assert.deepEqual(metaRows, [
        { key: "core_initialized", value: "1" },
        { key: "core_user_version", value: "31" },
        { key: "upstream_sha", value: UPSTREAM_SHA },
      ]);

      assert.ok(
        logLines.some((line) => line.startsWith("[handoff:db] initialized ") && line.includes("userVersion=31")),
      );

      // Idempotent second run
      initHandoffCoreDb(sqlite, UPSTREAM_SHA);
      assert.equal(sqlite.pragma("user_version", { simple: true }), 31);
    } finally {
      setHandoffLogSink(null);
      unbindDb();
      sqlite.close();
    }
  }
});

test("initHandoffCoreDb rejects databases already occupied by foreign code", () => {
  const dbWithUserVersion = new Database(":memory:");
  try {
    dbWithUserVersion.pragma("user_version = 5");
    assert.throws(
      () => initHandoffCoreDb(dbWithUserVersion, UPSTREAM_SHA),
      /занята чужим кодом/i,
    );
  } finally {
    unbindDb();
    dbWithUserVersion.close();
  }

  const dbWithExistingTable = new Database(":memory:");
  try {
    dbWithExistingTable.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY)");
    assert.throws(
      () => initHandoffCoreDb(dbWithExistingTable, UPSTREAM_SHA),
      /занята чужим кодом/i,
    );
  } finally {
    unbindDb();
    dbWithExistingTable.close();
  }
});

test("@aif/data CRUD, coordinator queries, project bindings, hostForPath and unbindProject work end-to-end", async () => {
  const sqlite = new Database(":memory:");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aifh-db-test-"));

  try {
    applyLegacyMigrations(sqlite, false);
    initHandoffCoreDb(sqlite, UPSTREAM_SHA);
    setHandoffHostClient({
      call: async (method, input) => {
        const handler = hwaHandlers[method] as (arg: typeof input) => unknown;
        return handler(input) as ReturnType<HandoffHostClient["call"]>;
      },
    });

    const project = createProject({
      name: "Demo Project",
      rootPath: tmpRoot,
    });
    assert.ok(project);

    bindProject({
      projectId: project.id,
      hostId: "host-tmp",
      rootPath: tmpRoot,
      pathFlavor: process.platform === "win32" ? "win32" : "posix",
    });

    const task = await createTask({
      projectId: project.id,
      title: "Implement feature",
      description: "Verify SQLite integration",
    });
    assert.ok(task);
    assert.equal(task.status, "backlog");

    const found = findTaskById(task.id);
    assert.equal(found?.title, "Implement feature");

    assert.deepEqual(listCoordinatorActionableProjectIds(10), []);

    updateTaskStatus(task.id, "planning");
    assert.equal(findTaskById(task.id)?.status, "planning");
    assert.deepEqual(listCoordinatorActionableProjectIds(10), [project.id]);

    // Bind project and verify longest-prefix + cross-OS path matching
    bindProject({
      projectId: project.id,
      hostId: "host-mini",
      rootPath: "/workspace",
      pathFlavor: "posix",
      bbProjectId: "bb-proj-1",
      bbEnvironmentId: "bb-env-1",
    });
    bindProject({
      projectId: "proj-nested",
      hostId: "host-nested",
      rootPath: "/workspace/app",
      pathFlavor: "posix",
    });
    bindProject({
      projectId: "proj-mac-tmp",
      hostId: "host-mac-tmp",
      rootPath: "/private/tmp/my-repo/",
      pathFlavor: "posix",
    });
    bindProject({
      projectId: "proj-mac-var",
      hostId: "host-mac-var",
      rootPath: "/var/folders/demo/repo",
      pathFlavor: "posix",
    });
    bindProject({
      projectId: "proj-win",
      hostId: "host-win",
      rootPath: "C:\\Users\\Dev\\Repo",
      pathFlavor: "win32",
    });

    assert.equal(listProjectBindings().length, 5);
    assert.equal(getProjectBinding(project.id)?.hostId, "host-mini");

    assert.equal(hostForPath("/workspace/app/src/index.ts")?.hostId, "host-nested");
    assert.equal(hostForPath("/workspace/app")?.hostId, "host-nested");
    assert.equal(hostForPath("/workspace/app-2/src/index.ts")?.hostId, "host-mini");
    assert.equal(hostForPath("/tmp/my-repo/file.ts")?.hostId, "host-mac-tmp");
    assert.equal(hostForPath("/private/tmp/my-repo/file.ts")?.hostId, "host-mac-tmp");
    assert.equal(hostForPath("/private/var/folders/demo/repo/file.ts")?.hostId, "host-mac-var");
    assert.equal(hostForPath("c:/users/dev/repo/src/main.ts")?.hostId, "host-win");
    assert.equal(hostForPath("C:\\Users\\Dev\\Repo-2\\src\\main.ts"), null);
    assert.equal(hostForPath("/unrelated/path"), null);

    // Exact lookup distinguishes exact root match from prefix routing
    assert.equal(findExactProjectBinding("/workspace")?.projectId, project.id);
    assert.equal(findExactProjectBinding("/workspace/")?.projectId, project.id);
    assert.equal(findExactProjectBinding("/workspace/app")?.projectId, "proj-nested");
    assert.equal(findExactProjectBinding("/workspace/app/src/index.ts"), null);
    assert.equal(findExactProjectBinding("/workspace/other"), null);
    assert.equal(findExactProjectBinding("/private/tmp/my-repo")?.projectId, "proj-mac-tmp");
    assert.equal(findExactProjectBinding("c:/users/dev/repo/")?.projectId, "proj-win");
    assert.equal(findExactProjectBinding("C:\\Users\\Dev\\Repo\\src"), null);

    // Duplicate root_key on a second host is rejected with clear Russian message
    assert.throws(
      () =>
        bindProject({
          projectId: "proj-win-dup",
          hostId: "host-win-2",
          rootPath: "c:/users/dev/repo/",
          pathFlavor: "win32",
        }),
      /Путь «c:\/users\/dev\/repo\/» уже привязан к Handoff на хосте «host-win»\. В v1 один путь нельзя подключать одновременно на двух хостах\./,
    );

    assert.throws(
      () =>
        bindProject({
          projectId: "proj-mac-dup",
          hostId: "host-other-mac",
          rootPath: "/tmp/my-repo",
          pathFlavor: "posix",
        }),
      /уже привязан к Handoff на хосте «host-mac-tmp»/,
    );

    // Cannot unbind while task is active ("planning")
    assert.throws(() => unbindProject(project.id), /активные задачи/i);
    assert.ok(getProjectBinding(project.id));

    // Once task reaches terminal status ("done"), unbinding succeeds
    updateTaskStatus(task.id, "done");
    assert.deepEqual(listCoordinatorActionableProjectIds(10), []);
    unbindProject(project.id);
    assert.equal(getProjectBinding(project.id), null);
  } finally {
    setHandoffHostClient(null);
    unbindDb();
    sqlite.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("enabling Handoff in a nested checkout creates its own project binding without hijacking the parent checkout", async () => {
  const sqlite = new Database(":memory:");
  try {
    initHandoffCoreDb(sqlite, UPSTREAM_SHA);

    const sdk: ThreadBridgeSdk = {
      threads: {
        get: async ({ threadId }) =>
          ({
            id: threadId,
            projectId: threadId.includes("child") ? "bb-child" : "bb-parent",
            environmentId: threadId.includes("child") ? "env-child" : "env-parent",
            status: "idle",
          }) as never,
        list: async () => [] as never,
        stop: async () => undefined as never,
        events: {
          list: async () => [],
        },
        queuedMessages: {
          list: async () => [],
        },
      },
      environments: {
        get: async ({ environmentId }) =>
          ({
            id: environmentId,
            projectId: environmentId === "env-child" ? "bb-child" : "bb-parent",
            hostId: "host-1",
            path: environmentId === "env-child" ? "/workspace/app" : "/workspace",
            status: "ready",
          }) as never,
      },
    };

    const bridge = createHandoffThreadBridge({ sqlite, sdk });

    const parentView = await bridge.enable({
      threadId: "thr_parent_1",
      projectId: "bb-parent",
      environmentId: "env-parent",
      hostId: "host-1",
      rootPath: "/workspace",
      projectName: "Parent Workspace",
    });
    assert.ok(parentView.projectId, "parent enable must create a Handoff project");

    // Prefix lookup matches parent before nested binding exists, but exact lookup must NOT.
    assert.equal(hostForPath("/workspace/app")?.projectId, parentView.projectId);
    assert.equal(findExactProjectBinding("/workspace/app"), null);

    // Enabling Handoff in nested /workspace/app must create a separate project & binding.
    const childView = await bridge.enable({
      threadId: "thr_child_1",
      projectId: "bb-child",
      environmentId: "env-child",
      hostId: "host-1",
      rootPath: "/workspace/app",
      projectName: "Nested App",
    });
    assert.ok(childView.projectId, "nested enable must create a Handoff project");
    assert.notEqual(
      childView.projectId,
      parentView.projectId,
      "nested checkout must NOT reuse parent Handoff project",
    );

    const parentProject = findProjectById(parentView.projectId);
    const childProject = findProjectById(childView.projectId);
    assert.equal(parentProject?.rootPath, "/workspace");
    assert.equal(childProject?.rootPath, "/workspace/app");

    const parentBinding = getProjectBinding(parentView.projectId);
    const childBinding = getProjectBinding(childView.projectId);
    assert.equal(parentBinding?.rootPath, "/workspace");
    assert.equal(parentBinding?.bbProjectId, "bb-parent");
    assert.equal(parentBinding?.bbEnvironmentId, "env-parent");
    assert.equal(childBinding?.rootPath, "/workspace/app");
    assert.equal(childBinding?.bbProjectId, "bb-child");
    assert.equal(childBinding?.bbEnvironmentId, "env-child");

    // Re-enabling nested checkout with a trailing slash reuses the exact nested binding.
    const childView2 = await bridge.enable({
      threadId: "thr_child_2",
      projectId: "bb-child",
      environmentId: "env-child",
      hostId: "host-1",
      rootPath: "/workspace/app/",
      projectName: "Nested App",
    });
    assert.equal(childView2.projectId, childView.projectId);
    assert.equal(listProjectBindings().length, 2);

    // Longest-prefix routing still sends nested paths to child and sibling/parent paths to parent.
    assert.equal(hostForPath("/workspace/app/src/index.ts")?.projectId, childView.projectId);
    assert.equal(hostForPath("/workspace/README.md")?.projectId, parentView.projectId);
  } finally {
    unbindDb();
    sqlite.close();
  }
});
