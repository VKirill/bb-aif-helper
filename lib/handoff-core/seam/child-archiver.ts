import type Database from "better-sqlite3";
import { experimental_BbHttpError, type PluginBbSdk } from "@get-bb/plugin-sdk";
import {
  listCallsForTask,
  listUnarchivedFinishedCalls,
  markCallArchived,
  markCallArchiveSkipped,
  type RuntimeCallRecord,
} from "./call-journal.js";
import { writeHandoffLog } from "./log-sink.js";
import { isManagedWorktreeEnvironment, isWorktreeEnvironment } from "../../../src/workspace/worktree-provider.js";

const LOG_PREFIX = "[handoff:archiver]";

type ThreadResponse = Awaited<ReturnType<PluginBbSdk["threads"]["get"]>>;
type ThreadQueuedMessage = Awaited<ReturnType<PluginBbSdk["threads"]["queuedMessages"]["list"]>>[number];

export interface ChildArchiverSdk {
  threads: {
    get: PluginBbSdk["threads"]["get"];
    archive: PluginBbSdk["threads"]["archive"];
    queuedMessages: {
      list: PluginBbSdk["threads"]["queuedMessages"]["list"];
    };
    interactions?: {
      list?: PluginBbSdk["threads"]["interactions"]["list"];
    };
  };
  environments?: {
    get?: PluginBbSdk["environments"]["get"];
  };
}

export interface ArchiveFinishedHandoffChildrenInput {
  sqlite: Database.Database;
  sdk: ChildArchiverSdk;
  getParentThreadId: (
    taskId: string,
    call: RuntimeCallRecord,
  ) => string | null | undefined | Promise<string | null | undefined>;
  getTaskEnvironmentId?: (
    taskId: string,
    call: RuntimeCallRecord,
  ) => string | null | undefined | Promise<string | null | undefined>;
  now?: () => number;
}

export interface ChildArchiverSummary {
  checked: number;
  archived: number;
  alreadyArchived: number;
  skipped: number;
  pending: number;
}

export function readSdkErrorDetails(err: unknown): {
  httpStatus: number | null;
  code: string | null;
  message: string;
} {
  if (!err || typeof err !== "object") {
    return {
      httpStatus: null,
      code: null,
      message: typeof err === "string" ? err : String(err ?? "Unknown error"),
    };
  }
  const readCode = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v.trim() : null;
  const rec = err as Record<string, unknown>;
  const bodyRec =
    rec.body && typeof rec.body === "object" ? (rec.body as Record<string, unknown>) : null;
  const fallbackCode =
    readCode(rec.code) ??
    readCode(rec.serverCode) ??
    readCode(rec.reason) ??
    readCode(bodyRec?.code) ??
    readCode(bodyRec?.reason);

  if (err instanceof experimental_BbHttpError) {
    const httpStatus = typeof err.status === "number" ? err.status : null;
    const code = readCode(err.code) ?? fallbackCode;
    writeHandoffLog("debug", LOG_PREFIX, "Classified SDK experimental_BbHttpError", {
      httpStatus,
      code,
    });
    return {
      httpStatus,
      code,
      message: err.message,
    };
  }

  const httpStatus =
    typeof rec.status === "number"
      ? rec.status
      : typeof rec.httpStatus === "number"
        ? rec.httpStatus
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : null;
  const message =
    err instanceof Error
      ? err.message
      : typeof rec.message === "string"
        ? rec.message
        : String(err);
  return { httpStatus, code: fallbackCode, message };
}

export function isThreadSettledStatus(thread: ThreadResponse): boolean {
  const statusOk = thread.status === "idle" || thread.status === "error";
  const displayOk =
    thread.runtime.displayStatus === "idle" || thread.runtime.displayStatus === "error";
  return statusOk && displayOk;
}

function hasBlockingInFlightSiblingCall(
  sqlite: Database.Database,
  taskId: string,
  bbThreadId: string,
): boolean {
  const calls = listCallsForTask(sqlite, taskId);
  return calls.some(
    (c) =>
      c.bbThreadId === bbThreadId &&
      (c.state === "prepared" ||
        c.state === "dispatch_unknown" ||
        c.state === "running" ||
        c.state === "stop_pending" ||
        c.state === "uncertain"),
  );
}

/**
 * Safely archive finished leaf child threads recorded in `aifh_runtime_calls`.
 *
 * Strictly verifies parent/project/environment identity, `status` AND
 * `runtime.displayStatus` in `{'idle','error'}`, `queuedMessageCount === 0`,
 * empty `queuedMessages.list`, and no pending interactions before calling
 * `sdk.threads.archive`. Never deletes threads or removes worktrees.
 */
export async function archiveFinishedHandoffChildren(
  input: ArchiveFinishedHandoffChildrenInput,
): Promise<ChildArchiverSummary> {
  const { sqlite, sdk, getParentThreadId, getTaskEnvironmentId } = input;
  const nowFn = input.now ?? Date.now;
  const candidates = listUnarchivedFinishedCalls(sqlite);

  const summary: ChildArchiverSummary = {
    checked: 0,
    archived: 0,
    alreadyArchived: 0,
    skipped: 0,
    pending: 0,
  };

  const processedThreads = new Map<string, "archived" | "skip_permanent" | "skip_transient">();
  const envInfoCache = new Map<
    string,
    Awaited<ReturnType<NonNullable<NonNullable<ChildArchiverSdk["environments"]>["get"]>>>
  >();

  for (const call of candidates) {
    const threadId = call.bbThreadId;
    if (!threadId) continue;

    summary.checked += 1;

    const priorOutcome = processedThreads.get(threadId);
    if (priorOutcome === "archived") {
      markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
      summary.alreadyArchived += 1;
      continue;
    }
    if (priorOutcome === "skip_permanent") {
      markCallArchiveSkipped(sqlite, call.callId, new Date(nowFn()).toISOString());
      summary.skipped += 1;
      continue;
    }
    if (priorOutcome === "skip_transient") {
      summary.skipped += 1;
      continue;
    }

    if (hasBlockingInFlightSiblingCall(sqlite, call.taskId, threadId)) {
      writeHandoffLog("warn", LOG_PREFIX, "Skipped archiving child thread with active sibling call", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.skipped += 1;
      continue;
    }

    const expectedParentThreadId = await getParentThreadId(call.taskId, call);
    if (!expectedParentThreadId) {
      writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: missing expected parentThreadId", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.skipped += 1;
      continue;
    }

    if (threadId === expectedParentThreadId) {
      writeHandoffLog("warn", LOG_PREFIX, "Refused to archive parent thread", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
      });
      markCallArchiveSkipped(sqlite, call.callId, new Date(nowFn()).toISOString());
      processedThreads.set(threadId, "skip_permanent");
      summary.skipped += 1;
      continue;
    }

    let child: ThreadResponse;
    try {
      child = await sdk.threads.get({ threadId });
    } catch (err) {
      const details = readSdkErrorDetails(err);
      if (details.httpStatus === 404 || details.code === "thread_not_found") {
        markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
        processedThreads.set(threadId, "archived");
        summary.alreadyArchived += 1;
        continue;
      }
      writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: threads.get failed", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        httpStatus: details.httpStatus,
        code: details.code,
        error: details.message,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.pending += 1;
      continue;
    }

    if (child.archivedAt !== null || child.deletedAt !== null) {
      markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
      processedThreads.set(threadId, "archived");
      summary.alreadyArchived += 1;
      continue;
    }

    const expectedTaskEnvId = getTaskEnvironmentId
      ? await getTaskEnvironmentId(call.taskId, call)
      : null;

    const hasVerifiedEnvSwitch =
      Boolean(call.switchedEnvironmentId) &&
      child.environmentId === call.switchedEnvironmentId;

    const hasEnvMismatch = hasVerifiedEnvSwitch
      ? Boolean(expectedTaskEnvId && call.environmentId !== expectedTaskEnvId)
      : child.environmentId !== call.environmentId ||
        Boolean(expectedTaskEnvId && child.environmentId !== expectedTaskEnvId);

    if (child.parentThreadId !== expectedParentThreadId || !child.projectId || hasEnvMismatch) {
      writeHandoffLog("warn", LOG_PREFIX, "Skipped archive due to thread identity or environment mismatch", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        expectedParentThreadId,
        actualParentThreadId: child.parentThreadId,
        expectedEnvironmentId: call.environmentId,
        actualEnvironmentId: child.environmentId,
        expectedTaskEnvId: expectedTaskEnvId ?? null,
        switchedEnvironmentId: call.switchedEnvironmentId ?? null,
        projectId: child.projectId,
      });
      markCallArchiveSkipped(sqlite, call.callId, new Date(nowFn()).toISOString());
      processedThreads.set(threadId, "skip_permanent");
      summary.skipped += 1;
      continue;
    }

    // Never auto-archive a worktree environment without explicit transfer/release proof
    if (hasVerifiedEnvSwitch && (!sdk.environments?.get || !child.environmentId)) {
      writeHandoffLog("warn", LOG_PREFIX, "Skipped archive on switched environment: environments.get unavailable", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        environmentId: child.environmentId,
        originalEnvironmentId: call.environmentId,
        switchedEnvironmentId: call.switchedEnvironmentId,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.skipped += 1;
      continue;
    }

    if (sdk.environments?.get && child.environmentId) {
      try {
        let envInfo = envInfoCache.get(child.environmentId);
        if (envInfo === undefined) {
          envInfo = await sdk.environments.get({ environmentId: child.environmentId });
          envInfoCache.set(child.environmentId, envInfo);
        }
        if (hasVerifiedEnvSwitch) {
          if (isManagedWorktreeEnvironment(envInfo)) {
            writeHandoffLog("warn", LOG_PREFIX, "Skipped archive on worktree environment", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId: threadId,
              environmentId: child.environmentId,
              originalEnvironmentId: call.environmentId,
              switchedEnvironmentId: call.switchedEnvironmentId,
              managed: envInfo.managed ?? null,
              environmentProviderId: envInfo.environmentProviderId ?? null,
              isWorktree: envInfo.isWorktree ?? null,
            });
            markCallArchiveSkipped(sqlite, call.callId, new Date(nowFn()).toISOString());
            processedThreads.set(threadId, "skip_permanent");
            summary.skipped += 1;
            continue;
          }
          writeHandoffLog("debug", LOG_PREFIX, "Accepted verified switched unmanaged environment for archive", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId: threadId,
            originalEnvironmentId: call.environmentId,
            switchedEnvironmentId: call.switchedEnvironmentId,
            managed: envInfo.managed ?? null,
            isWorktree: envInfo.isWorktree ?? null,
            environmentProviderId: envInfo.environmentProviderId ?? null,
          });
        } else if (isWorktreeEnvironment(envInfo)) {
          writeHandoffLog("warn", LOG_PREFIX, "Skipped archive on worktree environment", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId: threadId,
            environmentId: child.environmentId,
            environmentProviderId: envInfo.environmentProviderId ?? null,
            isWorktree: envInfo.isWorktree ?? null,
          });
          markCallArchiveSkipped(sqlite, call.callId, new Date(nowFn()).toISOString());
          processedThreads.set(threadId, "skip_permanent");
          summary.skipped += 1;
          continue;
        }
      } catch (envErr) {
        const details = readSdkErrorDetails(envErr);
        writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: environment check failed", {
          callId: call.callId,
          bbThreadId: threadId,
          environmentId: child.environmentId,
          error: details.message,
        });
        processedThreads.set(threadId, "skip_transient");
        summary.pending += 1;
        continue;
      }
    }

    if (
      !isThreadSettledStatus(child) ||
      child.queuedMessageCount !== 0 ||
      (child.activeBackgroundAgentCount ?? 0) > 0
    ) {
      writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: child thread is not idle/settled", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        status: child.status,
        displayStatus: child.runtime.displayStatus,
        queuedMessageCount: child.queuedMessageCount,
        activeBackgroundAgentCount: child.activeBackgroundAgentCount ?? 0,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.pending += 1;
      continue;
    }

    let queuedRows: ThreadQueuedMessage[] = [];
    try {
      queuedRows = await sdk.threads.queuedMessages.list({ threadId });
    } catch (queueErr) {
      const details = readSdkErrorDetails(queueErr);
      writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: queuedMessages.list failed", {
        callId: call.callId,
        bbThreadId: threadId,
        error: details.message,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.pending += 1;
      continue;
    }

    if (queuedRows.length > 0) {
      writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: child thread queue is non-empty", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        queueLength: queuedRows.length,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.pending += 1;
      continue;
    }

    if (sdk.threads.interactions?.list) {
      try {
        const interactions = await sdk.threads.interactions.list({ threadId });
        if (interactions.length > 0) {
          writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: child thread has pending interactions", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId: threadId,
            interactionCount: interactions.length,
          });
          processedThreads.set(threadId, "skip_transient");
          summary.pending += 1;
          continue;
        }
      } catch {
        writeHandoffLog("warn", LOG_PREFIX, "Deferred archive: interactions.list failed", {
          callId: call.callId,
          bbThreadId: threadId,
        });
        processedThreads.set(threadId, "skip_transient");
        summary.pending += 1;
        continue;
      }
    }

    try {
      await sdk.threads.archive({ threadId });
      markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
      processedThreads.set(threadId, "archived");
      summary.archived += 1;
      writeHandoffLog("info", LOG_PREFIX, "Archived finished handoff child thread", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        environmentId: child.environmentId,
      });
    } catch (archiveErr) {
      const details = readSdkErrorDetails(archiveErr);
      if (details.httpStatus === 404 || details.code === "thread_not_found") {
        markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
        processedThreads.set(threadId, "archived");
        summary.alreadyArchived += 1;
        continue;
      }
      // Verify whether archive actually persisted despite transient error
      try {
        const recheck = await sdk.threads.get({ threadId });
        if (recheck.archivedAt !== null || recheck.deletedAt !== null) {
          markCallArchived(sqlite, call.callId, new Date(nowFn()).toISOString());
          processedThreads.set(threadId, "archived");
          summary.alreadyArchived += 1;
          continue;
        }
      } catch {
        // Leave pending
      }
      writeHandoffLog("warn", LOG_PREFIX, "threads.archive failed; keeping archive_pending", {
        callId: call.callId,
        taskId: call.taskId,
        bbThreadId: threadId,
        httpStatus: details.httpStatus,
        code: details.code,
        error: details.message,
      });
      processedThreads.set(threadId, "skip_transient");
      summary.pending += 1;
    }
  }

  return summary;
}
