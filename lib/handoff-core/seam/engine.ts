import type Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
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
  formatTimeoutDuration,
  getRuntimeCallById,
  hasCompletedCallsForAttempt,
  hydrateCallReducerState,
  listActiveCallsForTask,
  listInFlightCalls,
  listUnsettledCalls,
  parseIsoTimestampMs,
  reduceCallEvents,
  serializeActiveItems,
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
  resolveStageInactivityTimeoutMsOverride,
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
  serializeCheckoutMutation?: ThreadBridgeDeps["serializeCheckoutMutation"];
  hasActiveCheckoutRun?: ThreadBridgeDeps["hasActiveCheckoutRun"];
  confirmExtraTaskWorkStopped?: ThreadBridgeDeps["confirmExtraTaskWorkStopped"];
  describeCheckoutBusyMessage?: ThreadBridgeDeps["describeCheckoutBusyMessage"];
  resolveVerifyMaxFixAttempts?: HandoffRuntimeSettingsResolver["resolveVerifyMaxFixAttempts"];
  resolveStageInactivityTimeoutMs?: HandoffRuntimeSettingsResolver["resolveStageInactivityTimeoutMs"];
  resolveReviewSettings?: HandoffRuntimeSettingsResolver["resolveReviewSettings"];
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
  envSwitchContinuationWaitMs?: number;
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
  notifyThreadSettled(event: { threadId: string; outcome?: string }): void;
  stop(): Promise<void>;
  reconcileNow(): Promise<ReconcileSummary>;
  pollOnce(): Promise<ChildArchiverSummary>;
  threadBridge: HandoffThreadBridge;
  sqlite: Database.Database;
}

function hasLiveOwnedQueuedRow(
  queuedRows: Awaited<ReturnType<HandoffCoreSdk["threads"]["queuedMessages"]["list"]>>,
  knownRequestIds: ReadonlySet<string>,
  marker: string,
): boolean {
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
  return hasLiveOwnedQueuedRow(queuedRows, knownRequestIds, marker);
}

function readInternalTimeoutFailure(call: { errorJson: string | null }): BbFailure | null {
  if (!call.errorJson) return null;
  try {
    const parsed: unknown = JSON.parse(call.errorJson);
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as { op?: unknown; providerCode?: unknown; message?: unknown };
    if (
      rec.providerCode !== "stage_timeout" &&
      rec.providerCode !== "first_activity_timeout" &&
      rec.providerCode !== "inactivity_timeout"
    ) {
      return null;
    }
    return {
      op: rec.op === "stop" ? "stop" : "turn_completed",
      providerCode: rec.providerCode,
      message:
        typeof rec.message === "string" && rec.message.trim().length > 0
          ? rec.message
          : `BB child thread timed out (${rec.providerCode})`,
    };
  } catch {
    return null;
  }
}

function isInternalTimeoutCall(call: { errorJson: string | null }): boolean {
  return readInternalTimeoutFailure(call) !== null;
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
  const envSwitchWaitMs = deps.envSwitchContinuationWaitMs ?? 15_000;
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

  if (
    deps.resolveVerifyMaxFixAttempts !== undefined ||
    deps.resolveStageInactivityTimeoutMs !== undefined ||
    deps.resolveReviewSettings !== undefined ||
    deps.resolveGitOverride !== undefined
  ) {
    setHandoffRuntimeSettingsResolver({
      resolveVerifyMaxFixAttempts: deps.resolveVerifyMaxFixAttempts,
      resolveStageInactivityTimeoutMs: deps.resolveStageInactivityTimeoutMs,
      resolveReviewSettings: deps.resolveReviewSettings,
      resolveGitOverride: deps.resolveGitOverride,
    });
  } else {
    setHandoffRuntimeSettingsResolver(null);
  }

  let stopped = false;
  let scheduler: PollScheduler | null = null;
  let tickChain: Promise<unknown> = Promise.resolve();
  const engineShutdownController = new AbortController();
  const settledListeners = new Map<string, Set<(outcome?: string) => void>>();

  const subscribeThreadSettled = (
    threadId: string,
    listener: (outcome?: string) => void,
  ): (() => void) => {
    let bucket = settledListeners.get(threadId);
    if (!bucket) {
      bucket = new Set();
      settledListeners.set(threadId, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = settledListeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) settledListeners.delete(threadId);
    };
  };

  const enqueueSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tickChain.then(fn, fn);
    tickChain = run.catch(() => undefined);
    return run;
  };

  const hasBackgroundService = Boolean(deps.registerBackgroundService || deps.bb?.background);
  let threadBridge!: HandoffThreadBridge;
  threadBridge = createHandoffThreadBridge({
    sqlite,
    sdk,
    wake: deps.autoStart === false && !hasBackgroundService ? undefined : (reason) => wake(reason),
    invalidateThread: deps.invalidateThread,
    resolveIntakeSettings: deps.resolveIntakeSettings,
    serializeCheckoutMutation: deps.serializeCheckoutMutation,
    hasActiveCheckoutRun: deps.hasActiveCheckoutRun,
    confirmExtraTaskWorkStopped: deps.confirmExtraTaskWorkStopped,
    describeCheckoutBusyMessage: deps.describeCheckoutBusyMessage,
    now: nowFn,
  });

  setBbRuntimeAdapterDeps({
    sdk,
    sqlite,
    resolveStageSelection: deps.resolveStageSelection,
    resolveTaskThreadContext: (taskId) => threadBridge.resolveTaskThreadContext(taskId),
    syncTaskEnvironmentId: (parentThreadId, environmentId, options) => {
      threadBridge.syncEnvironmentId(parentThreadId, environmentId, options);
    },
    onCallStateChanged: (parentThreadId) => {
      deps.invalidateThread?.(parentThreadId);
    },
    onManualChildStop: (taskId) => {
      const nowIso = new Date(nowFn()).toISOString();
      getDb()
        .update(tasks)
        .set({ paused: true, updatedAt: nowIso })
        .where(eq(tasks.id, taskId))
        .run();
      const pid = threadBridge.getParentThreadId(taskId);
      if (pid) deps.invalidateThread?.(pid);
    },
    resolveSkillFile: deps.resolveSkillFile,
    pollIntervalMs: deps.pollIntervalMs,
    stopConfirmTimeoutMs: deps.stopConfirmTimeoutMs,
    retryDecisionWaitMs: deps.retryDecisionWaitMs,
    retryDecisionGraceMs: deps.retryDecisionGraceMs,
    envSwitchContinuationWaitMs: deps.envSwitchContinuationWaitMs,
    subscribeThreadSettled,
    engineShutdownSignal: engineShutdownController.signal,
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

  const getBarrierLockDurationMs = (inactivityTimeoutMs?: number | null): number => {
    const liveEnv = getEnv();
    const baseMs =
      typeof inactivityTimeoutMs === "number" &&
      Number.isFinite(inactivityTimeoutMs) &&
      inactivityTimeoutMs > 0
        ? inactivityTimeoutMs
        : liveEnv.AGENT_INACTIVITY_TIMEOUT_MS;
    return Math.max(baseMs, 15 * 60 * 1000) + 5 * 60 * 1000;
  };

  const holdTaskBarrier = (
    taskId: string,
    stageAttemptId: string,
    forcePaused = false,
    lockBaseMs?: number | null,
  ): boolean => {
    if (!taskId || taskId === "standalone") return false;
    const nowMs = nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const lockedUntil = new Date(nowMs + getBarrierLockDurationMs(lockBaseMs)).toISOString();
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

  const releaseOrphanedTaskBarrierIfIdle = (
    taskId: string,
    expectedStageAttemptId: string,
    options?: { preserveStageAttemptId?: string | null },
  ): void => {
    if (!taskId || taskId === "standalone") return;
    if (getActiveStageAbortController(taskId) !== null) return;
    if (listActiveCallsForTask(sqlite, taskId).length > 0) return;

    const patch: { lockedBy: null; lockedUntil: null; stageAttemptId?: string | null } = {
      lockedBy: null,
      lockedUntil: null,
    };
    if (options?.preserveStageAttemptId !== undefined) {
      patch.stageAttemptId = options.preserveStageAttemptId;
    }

    getDb()
      .update(tasks)
      .set(patch)
      .where(
        and(
          eq(tasks.id, taskId),
          or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, expectedStageAttemptId)),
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
            if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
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
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
              ? call.stageAttemptId
              : null,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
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
        const bridgeView = taskCtx?.parentThreadId ? threadBridge.view(taskCtx.parentThreadId) : null;
        const ownerStopRequested = Boolean(
          bridgeView &&
            (bridgeView.stopRequested || bridgeView.mode === "stopping" || bridgeView.mode === "stopped"),
        );
        const shouldForcePause = ownerStopRequested || !isInternalTimeoutCall(call);
        holdTaskBarrier(call.taskId, call.stageAttemptId, shouldForcePause);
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
          if (ownerStopRequested) {
            await threadBridge.finalizeStopForTask(call.taskId);
          }
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
              ? call.stageAttemptId
              : null,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.confirmedStops += 1;
        } else {
          holdTaskBarrier(call.taskId, call.stageAttemptId, shouldForcePause);
          summary.pendingStops += 1;
        }
        continue;
      }

      // 3. Reconcile `running`
      if (call.state === "running" && call.bbThreadId) {
        const bbThreadId = call.bbThreadId;
        let reducerState = hydrateCallReducerState(call, { bbThreadId });

        // Drain new events if any
        const RECONCILE_EVENT_PAGE_LIMIT = 50;
        const RECONCILE_EVENT_PAGE_SIZE = 100;
        let eventsPolled = false;
        let eventsTruncated = false;
        let hydratedFromZero = call.cursorSeq === 0;
        const replayChildEventsFromZero = async (): Promise<void> => {
          hydratedFromZero = true;
          eventsTruncated = false;
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "Replaying child thread events from seq 0 during reconcile",
            {
              callId: call.callId,
              bbThreadId,
              previousCursorSeq: call.cursorSeq,
            },
          );
          let rebuilt = createInitialCallReducerState({
            marker: call.marker,
            bbThreadId,
          });
          let replayedPages = 0;
          while (true) {
            const histPage = await sdk.threads.events.list({
              threadId: bbThreadId,
              afterSeq: String(rebuilt.cursorSeq),
              order: "asc",
              limit: String(RECONCILE_EVENT_PAGE_SIZE),
            });
            if (histPage.length === 0) break;
            replayedPages += 1;
            const prevReplayCursor = rebuilt.cursorSeq;
            rebuilt = reduceCallEvents(rebuilt, histPage);
            if (histPage.length < RECONCILE_EVENT_PAGE_SIZE || rebuilt.cursorSeq <= prevReplayCursor) {
              break;
            }
          }
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "[FIX] Completed full seq-0 event replay during reconcile",
            {
              callId: call.callId,
              bbThreadId,
              previousCursorSeq: call.cursorSeq,
              replayedPages,
              finalCursorSeq: rebuilt.cursorSeq,
            },
          );
          reducerState = rebuilt;
        };

        try {
          if (call.lastActivityAt === null && call.cursorSeq > 0 && !hydratedFromZero) {
            await replayChildEventsFromZero();
          } else {
            let cursor = call.cursorSeq;
            for (let pageIdx = 0; pageIdx < RECONCILE_EVENT_PAGE_LIMIT; pageIdx += 1) {
              const page = await sdk.threads.events.list({
                threadId: bbThreadId,
                afterSeq: String(cursor),
                order: "asc",
                limit: String(RECONCILE_EVENT_PAGE_SIZE),
              });
              if (page.length === 0) break;

              const needsReplay =
                !hydratedFromZero &&
                page.some((ev) => {
                  if (ev.type === "client/turn/requested") {
                    if (
                      ev.data.retryOfRequestId &&
                      !(ev.data.retryOfRequestId in reducerState.requestGraph)
                    ) {
                      return true;
                    }
                    if (
                      ev.data.systemMessageKind === "environment-directory-updated" &&
                      !(ev.data.requestId in reducerState.requestGraph)
                    ) {
                      return true;
                    }
                  }
                  if (
                    (ev.type === "turn/completed" || ev.type === "item/completed") &&
                    ev.scope.kind === "turn"
                  ) {
                    return !reducerState.acceptedTurnIds.includes(ev.scope.turnId);
                  }
                  return false;
                });

              if (needsReplay) {
                await replayChildEventsFromZero();
                cursor = reducerState.cursorSeq;
                break;
              }

              const prevCursor = cursor;
              reducerState = reduceCallEvents(reducerState, page);
              cursor = reducerState.cursorSeq;
              if (page.length < RECONCILE_EVENT_PAGE_SIZE || cursor <= prevCursor) {
                break;
              }
              if (pageIdx === RECONCILE_EVENT_PAGE_LIMIT - 1) {
                eventsTruncated = true;
              }
            }
          }
          eventsPolled = true;
        } catch (eventsErr) {
          // Keep barrier if event poll transiently fails; never evaluate inactivity on stale data.
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "[FIX] Event drain failed during orphan reconcile; holding barrier without inactivity stop",
            {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              cursorSeq: reducerState.cursorSeq,
              error: eventsErr instanceof Error ? eventsErr.message : String(eventsErr),
            },
          );
        }

        const eventsHistoryComplete = eventsPolled && !eventsTruncated;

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

        const nextActiveItemsJson = serializeActiveItems(reducerState.activeItems);
        const nextLastActivityAt =
          reducerState.lastActivityAtMs != null && reducerState.lastActivityAtMs > 0
            ? new Date(reducerState.lastActivityAtMs).toISOString()
            : null;
        const prevLastActivityMs = parseIsoTimestampMs(call.lastActivityAt);
        const lastActivityAdvanced =
          nextLastActivityAt !== null &&
          (prevLastActivityMs === null ||
            (reducerState.lastActivityAtMs !== null &&
              reducerState.lastActivityAtMs > prevLastActivityMs));
        const activeItemsChanged = nextActiveItemsJson !== call.activeItemsJson;

        if (
          eventsPolled &&
          (reducerState.cursorSeq > call.cursorSeq ||
            reducerState.rootRequestId !== call.rootRequestId ||
            reducerState.turnId !== call.turnId ||
            reducerState.providerThreadId !== call.providerThreadId ||
            reducerState.pendingEnvSwitchContinuationTurnId !== call.pendingEnvSwitchTurnId ||
            lastActivityAdvanced ||
            activeItemsChanged)
        ) {
          call =
            updateRuntimeCall(sqlite, call.callId, {
              cursorSeq: reducerState.cursorSeq,
              rootRequestId: reducerState.rootRequestId,
              turnId: reducerState.turnId,
              providerThreadId: reducerState.providerThreadId,
              pendingEnvSwitchTurnId: reducerState.pendingEnvSwitchContinuationTurnId,
              ...(lastActivityAdvanced ? { lastActivityAt: nextLastActivityAt } : {}),
              ...(activeItemsChanged ? { activeItemsJson: nextActiveItemsJson } : {}),
              now: nowIso,
            }) ?? call;
        }

        const knownRequestIds = new Set(Object.keys(reducerState.requestGraph));
        if (reducerState.rootRequestId) knownRequestIds.add(reducerState.rootRequestId);

        let threadAlive = false;
        let threadProvisioningFailed = false;
        let threadError = false;
        let threadDeleted = false;
        let threadEnvironmentId: string | null = null;
        let threadActiveBackgroundAgentCount = 0;
        let hasLiveOwnedQueue = false;
        let threadGetComplete = false;
        let queuedListComplete = false;

        const [threadResult, queuedResult] = await Promise.allSettled([
          sdk.threads.get({ threadId: bbThreadId }),
          sdk.threads.queuedMessages.list({ threadId: bbThreadId }),
        ]);

        let resolvedThread: Awaited<ReturnType<HandoffCoreSdk["threads"]["get"]>> | null = null;
        let resolvedQueuedRows: Awaited<
          ReturnType<HandoffCoreSdk["threads"]["queuedMessages"]["list"]>
        > | null = null;

        if (threadResult.status === "fulfilled") {
          threadGetComplete = true;
          resolvedThread = threadResult.value;
          threadEnvironmentId = resolvedThread.environmentId ?? null;
          threadActiveBackgroundAgentCount =
            typeof resolvedThread.activeBackgroundAgentCount === "number" &&
            Number.isFinite(resolvedThread.activeBackgroundAgentCount) &&
            resolvedThread.activeBackgroundAgentCount > 0
              ? resolvedThread.activeBackgroundAgentCount
              : 0;
          if (resolvedThread.deletedAt != null) {
            threadDeleted = true;
          }
        } else {
          const details = readSdkErrorDetails(threadResult.reason);
          if (details.httpStatus === 404) {
            threadDeleted = true;
          } else {
            writeHandoffLog(
              "debug",
              LOG_PREFIX,
              "threads.get failed transiently during orphan reconcile; marking thread state incomplete",
              {
                callId: call.callId,
                taskId: call.taskId,
                bbThreadId,
                error:
                  threadResult.reason instanceof Error
                    ? threadResult.reason.message
                    : String(threadResult.reason),
              },
            );
          }
        }

        if (queuedResult.status === "fulfilled") {
          queuedListComplete = true;
          resolvedQueuedRows = queuedResult.value;
          hasLiveOwnedQueue = hasLiveOwnedQueuedRow(
            resolvedQueuedRows,
            knownRequestIds,
            call.marker,
          );
        } else {
          const details = readSdkErrorDetails(queuedResult.reason);
          if (!threadGetComplete && details.httpStatus === 404) {
            threadDeleted = true;
          } else {
            writeHandoffLog(
              "debug",
              LOG_PREFIX,
              "queuedMessages.list failed transiently during orphan reconcile; marking thread state incomplete",
              {
                callId: call.callId,
                taskId: call.taskId,
                bbThreadId,
                error:
                  queuedResult.reason instanceof Error
                    ? queuedResult.reason.message
                    : String(queuedResult.reason),
              },
            );
          }
        }

        const threadStateComplete = threadGetComplete && queuedListComplete;

        if (!threadDeleted) {
          if (threadStateComplete && resolvedThread && resolvedQueuedRows) {
            if (
              isChildThreadAliveForBarrier(
                resolvedThread,
                resolvedQueuedRows,
                knownRequestIds,
                call.marker,
              )
            ) {
              threadAlive = true;
            } else if (resolvedThread.runtime.failure === "provisioning") {
              threadProvisioningFailed = true;
            } else if (resolvedThread.status === "error") {
              threadError = true;
            }
          } else {
            // Transient error on threads.get or queuedMessages.list: conservatively hold the barrier
            // while preserving whichever partial result succeeded.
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

        const hasLocalLiveStage = isLocalLiveStageActive(call.taskId);
        if (threadAlive && !hasLocalLiveStage) {
          const liveEnv = getEnv();
          const overrideMs =
            call.taskId && call.taskId !== "standalone"
              ? await resolveStageInactivityTimeoutMsOverride(call.taskId)
              : null;
          const inactivityTimeoutMs = overrideMs ?? liveEnv.AGENT_INACTIVITY_TIMEOUT_MS;
          const commandSilenceTimeoutMs = Math.max(
            liveEnv.AGENT_COMMAND_SILENCE_TIMEOUT_MS,
            inactivityTimeoutMs,
          );

          if (!eventsHistoryComplete) {
            writeHandoffLog(
              "debug",
              LOG_PREFIX,
              "[FIX] Deferring orphan inactivity timeout check until thread event history is completely drained",
              {
                callId: call.callId,
                taskId: call.taskId,
                bbThreadId,
                eventsPolled,
                eventsTruncated,
                cursorSeq: reducerState.cursorSeq,
              },
            );
            const freshBeforeIncompleteBarrier = isCallStillReconcilable(
              call.callId,
              ["running"],
              call.taskId,
              call.stageAttemptId,
            );
            if (!freshBeforeIncompleteBarrier || isLocalLiveStageActive(call.taskId)) {
              continue;
            }
            call = freshBeforeIncompleteBarrier;
            if (holdTaskBarrier(call.taskId, call.stageAttemptId, false, inactivityTimeoutMs)) {
              summary.heldBarriers += 1;
            }
            continue;
          }

          const persistedLastActivityMs = parseIsoTimestampMs(call.lastActivityAt);
          const reducerLastActivityMs =
            typeof reducerState.lastActivityAtMs === "number" &&
            Number.isFinite(reducerState.lastActivityAtMs) &&
            reducerState.lastActivityAtMs > 0
              ? reducerState.lastActivityAtMs
              : null;
          let lastOwnedActivityMs: number;
          if (reducerLastActivityMs !== null && persistedLastActivityMs !== null) {
            lastOwnedActivityMs = Math.max(reducerLastActivityMs, persistedLastActivityMs);
          } else if (reducerLastActivityMs !== null) {
            lastOwnedActivityMs = reducerLastActivityMs;
          } else if (persistedLastActivityMs !== null) {
            lastOwnedActivityMs = persistedLastActivityMs;
          } else {
            lastOwnedActivityMs = parseIsoTimestampMs(call.createdAt) ?? nowFn();
          }

          const silentMs = Math.max(0, nowFn() - lastOwnedActivityMs);
          if (!hasLiveOwnedQueue && silentMs >= inactivityTimeoutMs) {
            const activeEntries = Object.values(reducerState.activeItems);
            const hasActiveItems = activeEntries.length > 0;
            const hasBgAgents = threadActiveBackgroundAgentCount > 0;
            let activeBgCommandCount = 0;
            let listBgAgentCount = 0;
            let bgActivityComplete = threadStateComplete;

            if (!hasActiveItems && !hasBgAgents && typeof sdk.threads.list === "function") {
              try {
                const listRows = await sdk.threads.list({
                  threadIds: [bbThreadId],
                  includeHidden: true,
                  limit: 1,
                } as Parameters<HandoffCoreSdk["threads"]["list"]>[0]);
                const match = Array.isArray(listRows)
                  ? listRows.find((row) => row.id === bbThreadId)
                  : undefined;
                const activity =
                  match && typeof match === "object" && "activity" in match
                    ? (
                        match as {
                          activity?: {
                            activeBackgroundCommandCount?: unknown;
                            activeBackgroundAgentCount?: unknown;
                          };
                        }
                      ).activity
                    : undefined;
                if (
                  typeof activity?.activeBackgroundCommandCount === "number" &&
                  Number.isFinite(activity.activeBackgroundCommandCount) &&
                  activity.activeBackgroundCommandCount > 0
                ) {
                  activeBgCommandCount = activity.activeBackgroundCommandCount;
                }
                if (
                  typeof activity?.activeBackgroundAgentCount === "number" &&
                  Number.isFinite(activity.activeBackgroundAgentCount) &&
                  activity.activeBackgroundAgentCount > 0
                ) {
                  listBgAgentCount = activity.activeBackgroundAgentCount;
                }
              } catch (listErr) {
                bgActivityComplete = false;
                writeHandoffLog(
                  "debug",
                  LOG_PREFIX,
                  "threads.list failed transiently during orphan reconcile; treating background activity as unknown",
                  {
                    callId: call.callId,
                    taskId: call.taskId,
                    bbThreadId,
                    silentMs,
                    commandSilenceTimeoutMs,
                    error: listErr instanceof Error ? listErr.message : String(listErr),
                  },
                );
              }
            }

            const hasSilentCommandWork =
              hasActiveItems || hasBgAgents || activeBgCommandCount > 0 || listBgAgentCount > 0;
            const probeIncomplete = !threadStateComplete || !bgActivityComplete;
            const activeCommandLabel =
              activeEntries.find((e) => e.type === "commandExecution")?.label ??
              activeEntries[0]?.label ??
              (activeBgCommandCount > 0
                ? "background command"
                : hasBgAgents || listBgAgentCount > 0
                  ? "background agent"
                  : null);

            if ((hasSilentCommandWork || probeIncomplete) && silentMs < commandSilenceTimeoutMs) {
              writeHandoffLog(
                "debug",
                LOG_PREFIX,
                probeIncomplete
                  ? "Deferring orphaned call inactivity stop while thread or background activity state is incomplete"
                  : "Deferring orphaned call inactivity stop while active command/tool runs",
                {
                  callId: call.callId,
                  taskId: call.taskId,
                  bbThreadId,
                  silentMs,
                  activeItems: activeEntries.length,
                  activeBackgroundCommandCount: activeBgCommandCount,
                  threadStateComplete,
                  bgActivityComplete,
                  commandSilenceTimeoutMs,
                },
              );
            } else {
              // Re-drain trailing events right before stopping to avoid stopping an orphan
              // that completed or emitted fresh activity while status probes were in flight.
              let preStopDefer = false;
              let effectiveSilentMs = silentMs;
              try {
                const prevActivityAtMs = lastOwnedActivityMs;
                const prevRequestCount = Object.keys(reducerState.requestGraph).length;
                let cursor = reducerState.cursorSeq;
                for (let pageIdx = 0; pageIdx < RECONCILE_EVENT_PAGE_LIMIT; pageIdx += 1) {
                  const page = await sdk.threads.events.list({
                    threadId: bbThreadId,
                    afterSeq: String(cursor),
                    order: "asc",
                    limit: String(RECONCILE_EVENT_PAGE_SIZE),
                  });
                  if (page.length === 0) break;
                  const prevCursor = cursor;
                  reducerState = reduceCallEvents(reducerState, page);
                  cursor = reducerState.cursorSeq;
                  if (page.length < RECONCILE_EVENT_PAGE_SIZE || cursor <= prevCursor) {
                    break;
                  }
                  if (pageIdx === RECONCILE_EVENT_PAGE_LIMIT - 1) {
                    preStopDefer = true;
                  }
                }
                const refreshedReducerActivityMs =
                  typeof reducerState.lastActivityAtMs === "number" &&
                  Number.isFinite(reducerState.lastActivityAtMs) &&
                  reducerState.lastActivityAtMs > 0
                    ? reducerState.lastActivityAtMs
                    : null;
                const refreshedLastActivityMs =
                  refreshedReducerActivityMs !== null
                    ? Math.max(prevActivityAtMs, refreshedReducerActivityMs)
                    : prevActivityAtMs;
                effectiveSilentMs = Math.max(0, nowFn() - refreshedLastActivityMs);
                if (
                  reducerState.finalResultTurnId !== null ||
                  reducerState.cycleDetected ||
                  reducerState.ambiguousRoot ||
                  reducerState.competingCompletedTurnIds.length > 0 ||
                  refreshedLastActivityMs > prevActivityAtMs ||
                  effectiveSilentMs < inactivityTimeoutMs ||
                  Object.keys(reducerState.requestGraph).length > prevRequestCount ||
                  (!hasSilentCommandWork &&
                    Object.keys(reducerState.activeItems).length > 0 &&
                    effectiveSilentMs < commandSilenceTimeoutMs)
                ) {
                  preStopDefer = true;
                }
              } catch (preStopErr) {
                preStopDefer = true;
                writeHandoffLog(
                  "debug",
                  LOG_PREFIX,
                  "Deferring orphaned call inactivity stop because pre-stop event re-drain failed transiently",
                  {
                    callId: call.callId,
                    taskId: call.taskId,
                    bbThreadId,
                    silentMs,
                    error: preStopErr instanceof Error ? preStopErr.message : String(preStopErr),
                  },
                );
              }

              const freshBeforeStop = isCallStillReconcilable(
                call.callId,
                ["running"],
                call.taskId,
                call.stageAttemptId,
              );
              if (
                !freshBeforeStop ||
                freshBeforeStop.stopRequested ||
                isLocalLiveStageActive(call.taskId) ||
                freshBeforeStop.cursorSeq !== call.cursorSeq ||
                freshBeforeStop.lastActivityAt !== call.lastActivityAt
              ) {
                continue;
              }
              call = freshBeforeStop;

              if (preStopDefer) {
                if (holdTaskBarrier(call.taskId, call.stageAttemptId, false, inactivityTimeoutMs)) {
                  summary.heldBarriers += 1;
                }
                continue;
              }

              const thresholdMs =
                hasSilentCommandWork || probeIncomplete
                  ? commandSilenceTimeoutMs
                  : inactivityTimeoutMs;
              const hungCommand = hasSilentCommandWork ? (activeCommandLabel ?? "command") : null;
              const message = hungCommand
                ? `Orphaned BB child thread "${bbThreadId}" was silent for ${formatTimeoutDuration(effectiveSilentMs)} while "${hungCommand}" stayed active (limit ${formatTimeoutDuration(thresholdMs)}) and was stopped`
                : probeIncomplete
                  ? `Orphaned BB child thread "${bbThreadId}" had no activity for ${formatTimeoutDuration(effectiveSilentMs)} while thread/background status stayed unavailable (limit ${formatTimeoutDuration(thresholdMs)}) and was stopped`
                  : `Orphaned BB child thread "${bbThreadId}" had no activity for ${formatTimeoutDuration(effectiveSilentMs)} (inactivity limit ${formatTimeoutDuration(thresholdMs)}) and was stopped`;
              const failure: BbFailure = {
                op: "turn_completed",
                providerCode: "inactivity_timeout",
                message,
              };
              call =
                updateRuntimeCall(sqlite, call.callId, {
                  errorJson: JSON.stringify(failure),
                  now: nowIso,
                }) ?? call;
              writeHandoffLog(
                "warn",
                LOG_PREFIX,
                "Stopping silent orphaned runtime call due to inactivity timeout",
                {
                  callId: call.callId,
                  taskId: call.taskId,
                  bbThreadId,
                  silentMs: effectiveSilentMs,
                  thresholdMs,
                  providerCode: "inactivity_timeout",
                  hungCommand,
                  probeIncomplete,
                },
              );
              let stopConfirmed = false;
              try {
                const stopRes = await sdk.threads.stop({ threadId: bbThreadId });
                if (
                  stopRes &&
                  typeof stopRes === "object" &&
                  "progress" in stopRes &&
                  stopRes.progress === "complete"
                ) {
                  stopConfirmed = true;
                } else {
                  const postThread = await sdk.threads.get({ threadId: bbThreadId });
                  const postQueued = await sdk.threads.queuedMessages.list({ threadId: bbThreadId });
                  stopConfirmed = !isChildThreadAliveForBarrier(
                    postThread,
                    postQueued,
                    knownRequestIds,
                    call.marker,
                  );
                }
              } catch {
                stopConfirmed = false;
              }
              const freshAfterStop = isCallStillReconcilable(
                call.callId,
                ["running"],
                call.taskId,
                call.stageAttemptId,
              );
              if (!freshAfterStop) {
                continue;
              }
              call = freshAfterStop;
              if (!stopConfirmed) {
                if (
                  !call.taskId ||
                  call.taskId === "standalone" ||
                  holdTaskBarrier(call.taskId, call.stageAttemptId, false, inactivityTimeoutMs)
                ) {
                  summary.heldBarriers += 1;
                }
                continue;
              }
              const { blockInfo: mappedBlockInfo } = mapBbFailureToRuntimeError(failure, {
                providerId: call.providerId,
                nowMs: nowFn(),
              });
              const blockInfo = {
                ...mappedBlockInfo,
                adapterCode: "bb_inactivity_timeout",
                ...(hungCommand ? { hungCommand } : {}),
              };
              updateRuntimeCall(sqlite, call.callId, {
                state: "failed",
                errorJson: JSON.stringify(failure),
                blockInfoJson: JSON.stringify(blockInfo),
                now: nowIso,
              });
              releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
                preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
                  ? call.stageAttemptId
                  : null,
              });
              if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
              summary.settledOrphaned += 1;
              continue;
            }
          }

          const freshBeforeRenew = isCallStillReconcilable(
            call.callId,
            ["running"],
            call.taskId,
            call.stageAttemptId,
          );
          if (!freshBeforeRenew || isLocalLiveStageActive(call.taskId)) {
            continue;
          }
          call = freshBeforeRenew;
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "Renewing barrier lock for active orphaned runtime call",
            {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              silentMs,
              activeItems: Object.keys(reducerState.activeItems).length,
            },
          );
          if (holdTaskBarrier(call.taskId, call.stageAttemptId, false, inactivityTimeoutMs)) {
            summary.heldBarriers += 1;
          }
          continue;
        }

        if (threadAlive || hasLocalLiveStage) {
          if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
            summary.heldBarriers += 1;
          }
          continue;
        }

        if (!threadDeleted && eventsTruncated) {
          writeHandoffLog(
            "debug",
            LOG_PREFIX,
            "[FIX] Holding settled orphan barrier until truncated event history finishes draining",
            {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              cursorSeq: reducerState.cursorSeq,
            },
          );
          if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
            summary.heldBarriers += 1;
          }
          continue;
        }

        const lastObservedEnvId = call.switchedEnvironmentId ?? call.environmentId;
        const confirmedSwitchCount = Math.max(
          call.confirmedEnvSwitchCount ?? 0,
          call.switchedEnvironmentId ? 1 : 0,
        );
        if (
          !hydratedFromZero &&
          (call.pendingEnvSwitchTurnId != null ||
            (threadEnvironmentId != null && threadEnvironmentId !== lastObservedEnvId))
        ) {
          try {
            await replayChildEventsFromZero();
          } catch {
            // Keep existing reducer state if replay fails
          }
        }

        // Orphaned call from crashed process that finished while server was offline
        if (reducerState.finalResultTurnId && reducerState.finalResultText !== null) {
          const pendingByState =
            reducerState.pendingEnvSwitchContinuationTurnId === reducerState.finalResultTurnId;
          const pendingByEnvChange =
            threadEnvironmentId != null &&
            threadEnvironmentId !== lastObservedEnvId &&
            reducerState.envSwitchContinuationRequestIds.length <= confirmedSwitchCount;

          if (pendingByState || pendingByEnvChange) {
            const updatedMs = Date.parse(call.updatedAt);
            const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowFn() - updatedMs) : 0;
            if (ageMs < envSwitchWaitMs) {
              writeHandoffLog(
                "debug",
                LOG_PREFIX,
                "Holding orphaned call barrier during environment-directory continuation gap",
                {
                  callId: call.callId,
                  taskId: call.taskId,
                  bbThreadId,
                  pendingTurnId: reducerState.finalResultTurnId,
                  ageMs,
                  waitMs: envSwitchWaitMs,
                },
              );
              if (!call.taskId || call.taskId === "standalone" || holdTaskBarrier(call.taskId, call.stageAttemptId)) {
                summary.heldBarriers += 1;
              }
              continue;
            }
            writeHandoffLog(
              "warn",
              LOG_PREFIX,
              "Orphaned call continuation wait expired; completing with settled turn output",
              {
                callId: call.callId,
                taskId: call.taskId,
                bbThreadId,
                turnId: reducerState.finalResultTurnId,
                ageMs,
                waitMs: envSwitchWaitMs,
              },
            );
          }

          const hasNewSwitchContinuation =
            reducerState.envSwitchContinuationRequestIds.length > 0;
          const switchedEnvironmentId =
            hasNewSwitchContinuation && threadEnvironmentId
              ? threadEnvironmentId !== call.environmentId
                ? threadEnvironmentId
                : null
              : call.switchedEnvironmentId;

          updateRuntimeCall(sqlite, call.callId, {
            state: "completed",
            resultText: reducerState.finalResultText,
            turnId: reducerState.finalResultTurnId,
            providerThreadId: reducerState.providerThreadId,
            cursorSeq: reducerState.cursorSeq,
            pendingEnvSwitchTurnId: null,
            switchedEnvironmentId,
            confirmedEnvSwitchCount: Math.max(
              confirmedSwitchCount,
              reducerState.envSwitchContinuationRequestIds.length,
            ),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: call.stageAttemptId,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.settledOrphaned += 1;
          writeHandoffLog("info", LOG_PREFIX, "Recovered completed orphaned runtime call", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
            turnId: reducerState.finalResultTurnId,
            switchedEnvironmentId: switchedEnvironmentId ?? null,
          });
          continue;
        }

        // Respect manual-stop on an orphaned child thread: cancel the call and pause the task
        // instead of treating the owner's stop as a transient failure and spawning a retry.
        // Skip if this call was already marked as an internal stage/stall timeout before stopping.
        const bridgeForManualStop = taskCtx?.parentThreadId
          ? threadBridge.view(taskCtx.parentThreadId)
          : null;
        const parentStopRequested = Boolean(
          bridgeForManualStop &&
            (bridgeForManualStop.stopRequested ||
              bridgeForManualStop.mode === "stopping" ||
              bridgeForManualStop.mode === "stopped"),
        );
        if (
          reducerState.lastInterruptedReason === "manual-stop" &&
          (parentStopRequested || !isInternalTimeoutCall(call))
        ) {
          updateRuntimeCall(sqlite, call.callId, {
            state: "cancelled",
            stopRequested: true,
            now: nowIso,
          });
          if (call.taskId && call.taskId !== "standalone") {
            getDb()
              .update(tasks)
              .set({
                paused: true,
                lockedBy: null,
                lockedUntil: null,
                stageAttemptId: null,
                updatedAt: nowIso,
              })
              .where(
                and(
                  eq(tasks.id, call.taskId),
                  or(isNull(tasks.stageAttemptId), eq(tasks.stageAttemptId, call.stageAttemptId)),
                ),
              )
              .run();
          }
          await threadBridge.finalizeStopForTask(call.taskId);
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.confirmedStops += 1;
          writeHandoffLog("info", LOG_PREFIX, "Paused task after manual-stop of orphaned child thread", {
            callId: call.callId,
            taskId: call.taskId,
            bbThreadId,
          });
          continue;
        }

        if (
          threadDeleted ||
          threadProvisioningFailed ||
          threadError ||
          reducerState.failures.length > 0 ||
          isInternalTimeoutCall(call)
        ) {
          const latestFailure = reducerState.failures.at(-1);
          const failure: BbFailure = threadDeleted
            ? {
                op: "thread_get",
                httpStatus: 404,
                providerCode: "thread_not_found",
                message: `BB child thread "${bbThreadId}" was deleted while coordinator was offline`,
              }
            : threadProvisioningFailed
              ? {
                  op: "spawn",
                  providerCode: "environment_provisioning_failed",
                  message:
                    latestFailure?.message ??
                    `BB environment provisioning failed for child thread "${bbThreadId}" while coordinator was offline`,
                }
              : (latestFailure ??
                  readInternalTimeoutFailure(call) ?? {
                    op: "turn_completed",
                    message: `BB child thread "${bbThreadId}" ended in error while coordinator was offline`,
                  });
          const { blockInfo } = mapBbFailureToRuntimeError(failure, {
            providerId: call.providerId,
            nowMs: nowFn(),
          });
          if (threadProvisioningFailed) {
            writeHandoffLog("warn", LOG_PREFIX, "Recovered orphaned runtime call with provisioning failure", {
              callId: call.callId,
              taskId: call.taskId,
              bbThreadId,
              adapterCode: blockInfo.adapterCode ?? null,
            });
          }
          updateRuntimeCall(sqlite, call.callId, {
            state: "failed",
            errorJson: JSON.stringify(failure),
            blockInfoJson: JSON.stringify(blockInfo),
            now: nowIso,
          });
          releaseOrphanedTaskBarrierIfIdle(call.taskId, call.stageAttemptId, {
            preserveStageAttemptId: hasCompletedCallsForAttempt(sqlite, call.stageAttemptId)
              ? call.stageAttemptId
              : null,
          });
          if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
          summary.settledOrphaned += 1;
          continue;
        }

        // Thread is idle without completed turn result yet -> hold barrier conservatively if unresolved
        if (holdTaskBarrier(call.taskId, call.stageAttemptId)) {
          summary.heldBarriers += 1;
        }
      }
    }

    // 4. Reconcile orphaned or stale `autoQueueCommitStatus` (`pending`/`running`) across ALL
    // task statuses. A task with no live local commit runner, no in-flight `commit` runtime call,
    // and no active recovery fix can be stuck either from a legacy/stale `pending` flag or from
    // a BB server restart mid-commit.
    const remainingUnsettled = listUnsettledCalls(sqlite);
    const activeCommitTaskIds = new Set(
      remainingUnsettled
        .filter((c) => c.workflowKind === "commit")
        .map((c) => c.taskId),
    );
    const stuckCommitTasks = getDb()
      .select({
        id: tasks.id,
        status: tasks.status,
        autoQueueCommitStatus: tasks.autoQueueCommitStatus,
      })
      .from(tasks)
      .where(inArray(tasks.autoQueueCommitStatus, ["pending", "running"]))
      .all();

    for (const stuckTask of stuckCommitTasks) {
      if (
        getActiveStageAbortController(stuckTask.id) !== null ||
        activeCommitTaskIds.has(stuckTask.id)
      ) {
        continue;
      }
      let hasActiveRecoveryFix = false;
      try {
        hasActiveRecoveryFix = Boolean(
          sqlite
            .prepare(
              "SELECT 1 FROM aifh_recovery_fixes WHERE task_id = ? AND state IN ('running', 'stopping') LIMIT 1",
            )
            .get(stuckTask.id),
        );
      } catch {
        // Table may not exist in minimal unit tests.
      }
      if (hasActiveRecoveryFix) {
        continue;
      }
      const nowIso = new Date(nowFn()).toISOString();
      const taskCtx = threadBridge.resolveTaskThreadContext(stuckTask.id);
      if (stuckTask.autoQueueCommitStatus === "pending") {
        getDb()
          .update(tasks)
          .set({
            autoQueueCommitStatus: null,
            autoQueueCommitError: null,
            updatedAt: nowIso,
          })
          .where(eq(tasks.id, stuckTask.id))
          .run();
        writeHandoffLog(
          "warn",
          LOG_PREFIX,
          "Cleared stale pending commit status on task without active commit runner",
          {
            taskId: stuckTask.id,
            status: stuckTask.status,
          },
        );
      } else {
        getDb()
          .update(tasks)
          .set({
            autoQueueCommitStatus: "failed",
            autoQueueCommitError:
              "Сервер BB перезапустился во время создания коммита. Проверьте состояние Git и повторите коммит или подтвердите без коммита.",
            updatedAt: nowIso,
          })
          .where(eq(tasks.id, stuckTask.id))
          .run();
        writeHandoffLog(
          "warn",
          LOG_PREFIX,
          "Marked orphaned running commit as failed after server restart",
          {
            taskId: stuckTask.id,
            status: stuckTask.status,
          },
        );
      }
      if (taskCtx?.parentThreadId) deps.invalidateThread?.(taskCtx.parentThreadId);
      summary.settledOrphaned += 1;
    }

    // Reconcile parent threads still in `stopping` or `grilling` state (e.g. missed events or restart)
    for (const parentThreadId of threadBridge.listActiveParentThreadIds()) {
      const v = threadBridge.view(parentThreadId);
      if (v.mode === "stopping") {
        await threadBridge.finalizeStopForThread(parentThreadId);
      } else if (v.mode === "grilling") {
        await threadBridge.ensureIntake(parentThreadId).catch(() => undefined);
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
    // Trigger an immediate serialized poll tick without blocking callers (RPC / message.dispatch hooks)
    // for the full duration of long-running Handoff stages.
    void pollOnce().catch((err) => {
      writeHandoffLog("warn", LOG_PREFIX, "Background wake poll failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const notifyThreadSettled = (event: { threadId: string; outcome?: string }): void => {
    if (stopped || !event.threadId) return;
    const listeners = settledListeners.get(event.threadId);
    const hasActiveObserver = Boolean(listeners && listeners.size > 0);
    const hasStopPending = Boolean(
      sqlite
        .prepare("SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? AND state = 'stop_pending' LIMIT 1")
        .get(event.threadId) ??
        sqlite
          .prepare("SELECT 1 FROM aifh_thread_intake WHERE parent_thread_id = ? AND state = 'stopping' LIMIT 1")
          .get(event.threadId),
    );
    const hasOrphanedRunning = !hasActiveObserver && Boolean(
      sqlite
        .prepare("SELECT 1 FROM aifh_runtime_calls WHERE bb_thread_id = ? AND state = 'running' LIMIT 1")
        .get(event.threadId),
    );
    if (hasActiveObserver || hasStopPending || hasOrphanedRunning) {
      writeHandoffLog("debug", LOG_PREFIX, "Processed experimental_thread.settled wake", {
        threadId: event.threadId,
        outcome: event.outcome ?? null,
        activeObservers: listeners?.size ?? 0,
        hasStopPending,
        hasOrphanedRunning,
      });
    }
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(event.outcome);
        } catch {
          // Listener handles its own wakeup safety
        }
      }
    }
    if (hasStopPending || hasOrphanedRunning) {
      void wake("experimental_thread.settled");
    }
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    scheduler?.stop();
    scheduler = null;
    if (!engineShutdownController.signal.aborted) {
      engineShutdownController.abort(new Error("handoff_engine_stopped"));
    }
    // Wait briefly for in-flight observers & subagentQuery finally blocks (clearing heartbeat timers)
    // to unwind cleanly before BB closes the plugin's SQLite connection.
    await Promise.race([
      tickChain.catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    settledListeners.clear();
    setBbRuntimeAdapterDeps(null);
    setHandoffRuntimeSettingsResolver(null);
    try {
      flushAllActivityQueues();
    } catch {
      // SQLite may already be closing during plugin dispose
    }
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
    notifyThreadSettled,
    stop,
    reconcileNow,
    pollOnce,
    threadBridge,
    sqlite,
  };
}
