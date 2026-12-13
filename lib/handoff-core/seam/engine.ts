import type Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { and, eq, isNull, or } from "drizzle-orm";
import { COORDINATOR_ID, pollAndProcess } from "../agent/coordinator.js";
import { flushAllActivityQueues } from "../agent/hooks.js";
import { startPollScheduler, type PollScheduler } from "../agent/pollScheduler.js";
import { getActiveStageAbortController } from "../agent/stageAbort.js";
import { bootstrapRuntimeRegistry } from "../runtime/bootstrap.js";
import { getDb } from "../shared/db.js";
import { getEnv } from "../shared/env.js";
import { tasks } from "../shared/schema.js";
import {
  mapBbFailureToRuntimeError,
  type BbRuntimeAdapterDeps,
  type BbRuntimeSdk,
} from "./bb-runtime-adapter.js";
import { initHandoffCoreDb } from "./bindings.js";
import { setHandoffBroadcastHandler, type HandoffBroadcastHandler } from "./broadcast.js";
import {
  bindCallThreadId,
  createInitialCallReducerState,
  ensureRuntimeJournalTables,
  getRuntimeCallById,
  listActiveCallsForTask,
  listInFlightCalls,
  reduceCallEvents,
  updateRuntimeCall,
  type BbFailure,
} from "./call-journal.js";
import {
  archiveFinishedHandoffChildren,
  readSdkErrorDetails,
  type ChildArchiverSdk,
  type ChildArchiverSummary,
} from "./child-archiver.js";
import { configureHandoffEnv } from "./env-source.js";
import { setHandoffHostClient, type HandoffHostClient } from "./host-client.js";
import { setHandoffLogSink, writeHandoffLog, type HandoffLogSink } from "./log-sink.js";
import { setBbRuntimeAdapterDeps } from "./runtime-bootstrap.js";
import {
  setHandoffRuntimeSettingsResolver,
  type HandoffRuntimeSettingsResolver,
} from "./settings-overlay.js";
import {
  confirmRuntimeCallStop,
  createHandoffThreadBridge,
  ensureThreadBridgeTables,
  locateChildThreadForCall,
  type HandoffThreadBridge,
  type ThreadBridgeDeps,
  type ThreadBridgeSdk,
} from "./thread-bridge.js";

const LOG_PREFIX = "[handoff:engine]";
export const DEFAULT_UPSTREAM_SHA = "ef2170dc22ed2b1714ea92132094e80b81b8d0a4";
export const HANDOFF_COORDINATOR_SERVICE_NAME = "aif-handoff-coordinator";

export type HandoffCoreSdk = BbRuntimeSdk & ChildArchiverSdk & ThreadBridgeSdk;

export interface HandoffCoreDeps {
  sqlite?: Database.Database;
  db?: Database.Database;
  sdk?: HandoffCoreSdk;
  bb?: Pick<BbPluginApi, "log" | "background" | "storage" | "sdk">;
  hostClient?: HandoffHostClient | null;
  host?: HandoffHostClient | null;
  logSink?: HandoffLogSink | null;
  broadcastHandler?: HandoffBroadcastHandler | null;
  resolveStageSelection?: BbRuntimeAdapterDeps["resolveStageSelection"];
  resolveSkillFile?: BbRuntimeAdapterDeps["resolveSkillFile"];
  resolveIntakeSettings?: ThreadBridgeDeps["resolveIntakeSettings"];
  resolveVerifyMaxFixAttempts?: HandoffRuntimeSettingsResolver["resolveVerifyMaxFixAttempts"];
  resolveGitOverride?: HandoffRuntimeSettingsResolver["resolveGitOverride"];
  invalidateThread?: ThreadBridgeDeps["invalidateThread"];
  registerBackgroundService?: (
    name: string,
    service: { start(signal: AbortSignal): void | Promise<void> },
  ) => void;
  upstreamSha?: string;
  pollIntervalMs?: number;
  stopConfirmTimeoutMs?: number;
  retryDecisionWaitMs?: number;
  retryDecisionGraceMs?: number;
  autoStart?: boolean;
  now?: () => number;
}

export interface ReconcileSummary {
  checked: number;
  heldBarriers: number;
  reboundDispatchUnknown: number;
  failedDispatchUnknown: number;
  settledOrphaned: number;
  confirmedStops: number;
  pendingStops: number;
}

export interface HandoffCoreHandle {
  wake(reason: string): Promise<void>;
  stop(): Promise<void>;
  reconcileNow(): Promise<ReconcileSummary>;
  pollOnce(): Promise<ChildArchiverSummary>;
  threadBridge: HandoffThreadBridge;
  sqlite: Database.Database;
}

function isChildThreadAliveForBarrier(
  thread: Awaited<ReturnType<HandoffCoreSdk["threads"]["get"]>>,
  queuedRows: Awaited<ReturnType<HandoffCoreSdk["threads"]["queuedMessages"]["list"]>>,
  knownRequestIds: ReadonlySet<string>,
  marker: string,
): boolean {
  if (
    thread.status === "active" ||
    thread.status === "starting" ||
    thread.status === "stopping"
  ) {
    return true;
  }
  if (
    thread.runtime.displayStatus === "active" ||
    thread.runtime.displayStatus === "starting" ||
    thread.runtime.displayStatus === "waiting-for-host" ||
    thread.runtime.displayStatus === "provisioning" ||
    thread.runtime.displayStatus === "stopping"
  ) {
    return true;
  }
  if ((thread.activeBackgroundAgentCount ?? 0) > 0) {
    return true;
  }
  return queuedRows.some((row) => {
    if (row.state === "failed_exhausted" || row.waitingOn?.kind === "superseded") {
      return false;
    }
    if (row.payload.kind === "retry") {
      return knownRequestIds.has(row.payload.retryOfTurnRequestId);
    }
    return row.content.some((part) => part.type === "text" && part.text.includes(marker));
  });
}

/**
 * Start the `lee-to/aif-handoff` coordinator engine inside BB with crash-recovery
 * reconciliation, durable runtime call barriers, and unified leaf child archiving.
 */
export function startHandoffCore(deps: HandoffCoreDeps): HandoffCoreHandle {
  const sqlite = deps.sqlite ?? deps.db ?? deps.bb?.storage?.database();
  if (!sqlite) {
    throw new Error("startHandoffCore requires a SQLite Database instance (`sqlite` or `bb.storage`).");
  }
  const sdk = (deps.sdk ?? deps.bb?.sdk) as HandoffCoreSdk | undefined;
  if (!sdk) {
    throw new Error("startHandoffCore requires a BB SDK instance (`sdk` or `bb.sdk`).");
  }

  const nowFn = deps.now ?? Date.now;
  if (deps.pollIntervalMs !== undefined) {
    configureHandoffEnv({ POLL_INTERVAL_MS: deps.pollIntervalMs });
  }
  const env = getEnv();

  if (deps.logSink !== undefined) {
    setHandoffLogSink(deps.logSink);
  } else if (deps.bb?.log) {
    setHandoffLogSink(deps.bb.log);
  }

  initHandoffCoreDb(sqlite, deps.upstreamSha ?? DEFAULT_UPSTREAM_SHA);
  ensureRuntimeJournalTables(sqlite);
  ensureThreadBridgeTables(sqlite);

  if (deps.hostClient !== undefined) {
    setHandoffHostClient(deps.hostClient);
  } else if (deps.host !== undefined) {
    setHandoffHostClient(deps.host);
  }

  if (deps.broadcastHandler !== undefined) {
    setHandoffBroadcastHandler(deps.broadcastHandler);
  }

  if (deps.resolveVerifyMaxFixAttempts !== undefined || deps.resolveGitOverride !== undefined) {
    setHandoffRuntimeSettingsResolver({
      resolveVerifyMaxFixAttempts: deps.resolveVerifyMaxFixAttempts,
      resolveGitOverride: deps.resolveGitOverride,
    });
  } else {
    setHandoffRuntimeSettingsResolver(null);
  }

  let stopped = false;
  let scheduler: PollScheduler | null = null;
  let tickChain: Promise<unknown> = Promise.resolve();

  const enqueueSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tickChain.then(fn, fn);
    tickChain = run.catch(() => undefined);
    return run;
  };

  let threadBridge!: HandoffThreadBridge;
  threadBridge = createHandoffThreadBridge({
    sqlite,
    sdk,
    wake: (reason) => wake(reason),
    invalidateThread: deps.invalidateThread,
    resolveIntakeSettings: deps.resolveIntakeSettings,
    now: nowFn,
  });

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    resolveStageSelection: deps.resolveStageSelection,
    resolveTaskThreadContext: (taskId) => threadBridge.resolveTaskThreadContext(taskId),
    resolveSkillFile: deps.resolveSkillFile,
    pollIntervalMs: deps.pollIntervalMs,
    stopConfirmTimeoutMs: deps.stopConfirmTimeoutMs,
    retryDecisionWaitMs: deps.retryDecisionWaitMs,
    retryDecisionGraceMs: deps.retryDecisionGraceMs,
    now: nowFn,
  });

  // Warm up the runtime registry for `subagentQuery.ts` (never call `coordinator.setRuntimeRegistry`,
  // which would trigger server-side `initProject` `node:fs` calls).
  const registryReady = bootstrapRuntimeRegistry().catch((err) => {
    writeHandoffLog("error", LOG_PREFIX, "Failed to bootstrap BB RuntimeRegistry", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  });

  const stageLockDurationMs = Math.max(env.AGENT_STAGE_RUN_TIMEOUT_MS, 60_000) + 5 * 60 * 1000;

  const holdTaskBarrier = (
    taskId: string,
    stageAttemptId: string,
    forcePaused = false,
  ): boolean => {
    if (!taskId || taskId === "standalone") return false;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const lockedUntil = new Date(nowMs + stageLockDurationMs).toISOString();
    const result = getDb()
      .update(tasks)
      .set({
        lockedBy: COORDINATOR_ID,
        lockedUntil,
        lastHeartbeatAt: nowIso,
        updatedAt: nowIso,
        stageAttemptId,
        ...(forcePaused ? { paused: true } : {}),
      })
      .where(
        and(
          eq(tasks.id, taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, stageAttemptId)),
        ),
      )
      .run();
    return result.changes > 0;
  };

  const releaseOrphanedTaskBarrierIfIdle = (taskId: string, stageAttemptId: string): void => {
    if (!taskId || taskId === "standalone") return;
    if (getActiveStageAbortController(taskId) !== null) return;
    if (listActiveCallsForTask(sqlite, taskId).length > 0) return;

    getDb()
      .update(tasks)
      .set({
        lockedBy: null,
        lockedUntil: null,
      })
      .where(
        and(
          eq(tasks.id, taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, stageAttemptId)),
        ),
      )
      .run();
  };

  const isLocalLiveStageActive = (taskId: string): boolean =>
    getActiveStageAbortController(taskId) !== null;

  const isCallStillReconcilable = (
    callId: string,
    expectedStates: ReadonlyArray<string>,
    taskId: string,
    stageAttemptId: string,
  ): ReturnType<typeof getRuntimeCallById> => {
    const freshCall = getRuntimeCallById(sqlite, callId);
    if (!freshCall || !expectedStates.includes(freshCall.state)) {
      return null;
    }
    if (taskId && taskId !== "standalone") {
      const taskRow = getDb()
        .select({ stageAttemptId: tasks.stageAttemptId })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .get();
      if (
        taskRow &&
        taskRow.stageAttemptId !== null &&
        taskRow.stageAttemptId !== stageAttemptId
      ) {
        return null;
      }
    }
    return freshCall;
  };

  const reconcileInFlightCalls = async (): Promise<ReconcileSummary> => {
    await registryReady;
    const summary: ReconcileSummary = {
      checked: 0,
      heldBarriers: 0,
      reboundDispatchUnknown: 0,
      failedDispatchUnknown: 0,
      settledOrphaned: 0,
      confirmedStops: 0,
      pendingStops: 0,
    };

    const inFlight = listInFlightCalls(sqlite);
    for (let call of inFlight) {
      summary.checked += 1;
      const nowIso = new Date(nowFn()).toISOString();
      const taskCtx = threadBridge.resolveTaskThreadContext(call.taskId);

      // 1. Resolve `dispatch_unknown`
      if (call.state === "dispatch_unknown") {
        if (!call.bbThreadId && taskCtx) {
          const locatedId = await locateChildThreadForCall(sdk, call, taskCtx).catch(() => null);
          const freshCall = isCallStillReconcilable(
            call.callId,
            ["dispatch_unknown"],
            call.taskId,
            call.stageAttemptId,
          );
          if (!freshCall) {
            continue;
          }
          call = freshCall;
          if (locatedId && !call.bbThreadId) {
            bindCallThreadId(sqlite, call.callId, locatedId, nowIso);
            call = getRuntimeCallById(sqlite, call.callId) ?? call;
            summary.reboundDispatchUnknown += 1;
            writeHandoffLog("info", LOG_PREFIX, "Rebound dispatch_unknown call to existing child thread", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId: locatedId,
              state: call.state,
            });
          }
        }

        if (!call.bbThreadId) {
          if (isLocalLiveStageActive(call.taskId)) {
            if (holdTaskBarrier(call.taskId, call.stageAttemptId, call.stopRequested)) {
              summary.heldBarriers += 1;
            }
            continue;
          }

          if (call.stopRequested) {
            updateRuntimeCall(sqlite, call.callId, {
              state: "cancelled",
              stopRequested: true,
              now: nowIso,
            });
            await threadBridge.finalizeStopForTask(call.taskId);
            summary.confirmedStops += 1;
            continue;
          }

          const failure: BbFailure = {
            op: "spawn",
            delivery: "not_sent",
            providerCode: "bb_spawn_lost_on_crash",
            message: `Child thread for dispatch_unknown call "${call.callId}" was not found after restart`,
          };
          const { blockInfo } = mapBbFailureToRuntimeError(failure, {
            providerId: call.providerId,
            nowMs: nowFn(),
          });
          updateRuntimeCall(sqlite, call.callId, {
            state: "failed",
            errorJson: JSON.stringify(failure),
            blockInfoJson: JSON.stringify(blockInfo),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId);
          summary.failedDispatchUnknown += 1;
          writeHandoffLog("warn", LOG_PREFIX, "Marked unlocated dispatch_unknown call as failed for retry", {
            callId: call.callId,
            taskId: call.taskId,
          });
          continue;
        }
      }

      // 2. Reconcile `stop_pending`
      if (call.state === "stop_pending" || call.stopRequested) {
        holdTaskBarrier(call.taskId, call.stageAttemptId, true);
        if (!call.bbThreadId && taskCtx) {
          const locatedId = await locateChildThreadForCall(sdk, call, taskCtx).catch(() => null);
          const freshCall = getRuntimeCallById(sqlite, call.callId);
          if (
            !freshCall ||
            (freshCall.state !== "dispatch_unknown" &&
              freshCall.state !== "running" &&
              freshCall.state !== "stop_pending")
          ) {
            continue;
          }
          call = freshCall;
          if (locatedId && !call.bbThreadId) {
            bindCallThreadId(sqlite, call.callId, locatedId, nowIso);
            call = getRuntimeCallById(sqlite, call.callId) ?? call;
          }
        }
        const confirmed = await confirmRuntimeCallStop({
          sqlite,
          sdk,
          call,
          now: nowFn,
        });
        if (confirmed) {
          await threadBridge.finalizeStopForTask(call.taskId);
          summary.confirmedStops += 1;
        } else {
          holdTaskBarrier(call.taskId, call.stageAttemptId, true);
          summary.pendingStops += 1;
        }
        continue;
      }

      // 3. Reconcile `running`
      if (call.state === "running" && call.bbThreadId) {
        const bbThreadId = call.bbThreadId;
        let reducerState = createInitialCallReducerState({
          marker: call.marker,
          cursorSeq: call.cursorSeq,
          bbThreadId,
          rootRequestId: call.rootRequestId,
          turnId: call.turnId,
          providerThreadId: call.providerThreadId,
        });

        // Drain new events if any
        let eventsPolled = false;
        try {
          let cursor = call.cursorSeq;
          for (let pageIdx = 0; pageIdx < 50; pageIdx += 1) {
            const page = await sdk.threads.events.list({
              threadId: bbThreadId,
              afterSeq: String(cursor),
              order: "asc",
              limit: "100",
            });
            if (page.length === 0) break;
            reducerState = reduceCallEvents(reducerState, page);
            cursor = reducerState.cursorSeq;
            if (page.length < 100) break;
          }
          eventsPolled = true;
        } catch {
          // Keep barrier if event poll transiently fails
        }

        const freshAfterEvents = isCallStillReconcilable(
          call.callId,
          ["running"],
          call.taskId,
          call.stageAttemptId,
        );
        if (!freshAfterEvents) {
          continue;
        }
        call = freshAfterEvents;

        if (
          eventsPolled &&
          (reducerState.cursorSeq > call.cursorSeq ||
            reducerState.rootRequestId !== call.rootRequestId ||
            reducerState.turnId !== call.turnId ||
            reducerState.providerThreadId !== call.providerThreadId)
        ) {
          updateRuntimeCall(sqlite, call.callId, {
            cursorSeq: reducerState.cursorSeq,
            rootRequestId: reducerState.rootRequestId,
            turnId: reducerState.turnId,
            providerThreadId: reducerState.providerThreadId,
            now: nowIso,
          });
        }

        const knownRequestIds = new Set(Object.keys(reducerState.requestGraph));
        if (reducerState.rootRequestId) knownRequestIds.add(reducerState.rootRequestId);

        let threadAlive = false;
        let threadError = false;
        let threadDeleted = false;

        try {
          const [thread, queuedRows] = await Promise.all([
            sdk.threads.get({ threadId: bbThreadId }),
            sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
          ]);
          if (thread.deletedAt != null) {
            threadDeleted = true;
          } else if (
            isChildThreadAliveForBarrier(thread, queuedRows, knownRequestIds, call.marker)
          ) {
            threadAlive = true;
          } else if (thread.status === "error") {
            threadError = true;
          }
        } catch (getErr) {
          const details = readSdkErrorDetails(getErr);
          if (details.httpStatus === 404) {
            threadDeleted = true;
          } else {
            // Transient error: conservatively hold the barrier
            threadAlive = true;
          }
        }

        const freshAfterGet = isCallStillReconcilable(
          call.callId,
          ["running"],
          call.taskId,
          call.stageAttemptId,
        );
        if (!freshAfterGet) {
          continue;
        }
        call = freshAfterGet;

        if (threadAlive || isLocalLiveStageActive(call.taskId)) {
          if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
            summary.heldBarriers += 1;
          }
          continue;
        }

        // Orphaned call from crashed process that finished while server was offline
        if (reducerState.finalResultTurnId && reducerState.finalResultText !== null) {
          updateRuntimeCall(sqlite, call.callId, {
            state: "completed",
            resultText: reducerState.finalResultText,
            turnId: reducerState.finalResultTurnId,
            providerThreadId: reducerState.providerThreadId,
            cursorSeq: reducerState.cursorSeq,
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId);
          summary.settledOrphaned += 1;
          writeHandoffLog("info", LOG_PREFIX, "Recovered completed orphaned runtime call", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            turnId: reducerState.finalResultTurnId,
          });
          continue;
        }

        if (threadDeleted || threadError || reducerState.failures.length > 0) {
          const failure: BbFailure =
            reducerState.failures.at(-1) ??
            (threadDeleted
              ? {
                  op: "thread_get",
                  httpStatus: 404,
                  providerCode: "thread_not_found",
                  message: `BB child thread "${bbThreadId}" was deleted while coordinator was offline`,
                }
              : {
                  op: "turn_completed",
                  message: `BB child thread "${bbThreadId}" ended in error while coordinator was offline`,
                });
          const { blockInfo } = mapBbFailureToRuntimeError(failure, {
            providerId: call.providerId,
            nowMs: nowFn(),
          });
          updateRuntimeCall(sqlite, call.callId, {
            state: "failed",
            errorJson: JSON.stringify(failure),
            blockInfoJson: JSON.stringify(blockInfo),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId);
          summary.settledOrphaned += 1;
          continue;
        }

        // Thread is idle without completed turn result yet -> hold barrier conservatively if unresolved
        if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
          summary.heldBarriers += 1;
        }
      }
    }

    // Reconcile any parent threads still in `stopping` state (e.g. grilling-only stop)
    for (const parentThreadId of threadBridge.listActiveParentThreadIds()) {
      const v = threadBridge.view(parentThreadId);
      if (v.mode === "stopping") {
        await threadBridge.finalizeStopForThread(parentThreadId);
      }
    }

    if (summary.checked > 0) {
      writeHandoffLog("info", LOG_PREFIX, "Reconciled in-flight handoff calls", {
        ...summary,
      });
    }
    return summary;
  };

  const archiveFinishedUnserialized = (): Promise<ChildArchiverSummary> =>
    archiveFinishedHandoffChildren({
      sqlite,
      sdk,
      getParentThreadId: (taskId) => threadBridge.getParentThreadId(taskId),
      getTaskEnvironmentId: (taskId) => threadBridge.resolveTaskThreadContext(taskId)?.environmentId,
      now: nowFn,
    });

  const runTickInternal = async (serializeSubsteps: boolean): Promise<ChildArchiverSummary> => {
    if (stopped) {
      return { checked: 0, archived: 0, alreadyArchived: 0, skipped: 0, pending: 0 };
    }
    await (serializeSubsteps ? enqueueSerialized(reconcileInFlightCalls) : reconcileInFlightCalls());
    if (stopped) {
      return { checked: 0, archived: 0, alreadyArchived: 0, skipped: 0, pending: 0 };
    }
    await pollAndProcess();
    return serializeSubsteps
      ? enqueueSerialized(archiveFinishedUnserialized)
      : archiveFinishedUnserialized();
  };

  const pollOnce = (): Promise<ChildArchiverSummary> =>
    getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED
      ? runTickInternal(true)
      : enqueueSerialized(() => runTickInternal(false));
  const reconcileNow = (): Promise<ReconcileSummary> => enqueueSerialized(reconcileInFlightCalls);

  const wake = async (reason: string): Promise<void> => {
    if (stopped) return;
    writeHandoffLog("info", LOG_PREFIX, "Waking handoff coordinator", { reason });
    await pollOnce();
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    scheduler?.stop();
    scheduler = null;
    setHandoffRuntimeSettingsResolver(null);
    flushAllActivityQueues();
    writeHandoffLog("info", LOG_PREFIX, "Stopped handoff coordinator engine", {
      coordinatorId: COORDINATOR_ID,
    });
  };

  const registerService =
    deps.registerBackgroundService ??
    (deps.bb?.background ? (name, svc) => deps.bb!.background.service(name, svc) : undefined);

  if (registerService) {
    registerService(HANDOFF_COORDINATOR_SERVICE_NAME, {
      async start(signal) {
        const overlapping = getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED;
        writeHandoffLog("info", LOG_PREFIX, "Starting handoff coordinator background service", {
          pollIntervalMs: env.POLL_INTERVAL_MS,
          overlapping,
          coordinatorId: COORDINATOR_ID,
        });
        if (overlapping) {
          await reconcileNow();
          void pollOnce().catch(() => {});
        } else {
          await pollOnce();
        }
        if (!signal.aborted && !stopped) {
          scheduler = startPollScheduler(
            async () => {
              await pollOnce();
            },
            env.POLL_INTERVAL_MS,
            { awaitCallback: !overlapping },
          );
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await stop();
      },
    });
  } else if (deps.autoStart !== false) {
    const overlapping = getEnv().AIF_AGENT_OVERLAPPING_POLL_CYCLES_ENABLED;
    writeHandoffLog("info", LOG_PREFIX, "Starting handoff coordinator poll scheduler", {
      pollIntervalMs: env.POLL_INTERVAL_MS,
      overlapping,
      coordinatorId: COORDINATOR_ID,
    });
    scheduler = startPollScheduler(
      async () => {
        await pollOnce();
      },
      env.POLL_INTERVAL_MS,
      { awaitCallback: !overlapping },
    );
  }

  return {
    wake,
    stop,
    reconcileNow,
    pollOnce,
    threadBridge,
    sqlite,
  };
}
