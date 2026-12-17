import { AsyncResource } from "node:async_hooks";
import type { TaskNotificationInfo } from "../agent/notifier.js";
import { logger } from "../shared/logger.js";

const log = logger("broadcast");
const runInRootAsyncContext = AsyncResource.bind(<T>(fn: () => T): T => fn());

export type HandoffBroadcastEvent =
  | {
      kind: "project";
      projectId: string;
      type: "project:auto_queue_mode_changed" | "project:auto_queue_advanced";
      taskId?: string;
    }
  | {
      kind: "runtime_limit";
      projectId: string;
      type: "project:runtime_limit_updated";
      runtimeProfileId: string | null;
      taskId?: string | null;
    }
  | {
      kind: "task";
      taskId: string;
      type: "task:updated" | "task:moved" | "task:activity" | "task:scheduled_fired";
      info?: TaskNotificationInfo;
    };

export type HandoffBroadcastHandler = (
  event: HandoffBroadcastEvent,
) => boolean | void | Promise<boolean | void>;

let activeHandler: HandoffBroadcastHandler | null = null;

/**
 * Register the host/server handler that translates `handoff-core` broadcast
 * notifications into BB UI invalidations and coordinator wakes.
 */
export function setHandoffBroadcastHandler(handler: HandoffBroadcastHandler | null): void {
  activeHandler = handler;
}

/**
 * Best-effort broadcast emission used by `agent/notifier.ts`.
 */
export async function emitHandoffBroadcast(event: HandoffBroadcastEvent): Promise<boolean> {
  const handler = activeHandler;
  if (!handler) return false;
  try {
    const result = await runInRootAsyncContext(() => handler(event));
    return result !== false;
  } catch (error) {
    log.warn(
      {
        kind: event.kind,
        type: event.type,
        error: error instanceof Error ? error.message : String(error),
      },
      "Broadcast handler failed",
    );
    return false;
  }
}
