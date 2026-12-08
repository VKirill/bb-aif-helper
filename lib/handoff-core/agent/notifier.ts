import { emitHandoffBroadcast } from "../seam/broadcast.js";

type BroadcastType = "task:updated" | "task:moved" | "task:activity" | "task:scheduled_fired";

export interface TaskNotificationInfo {
  projectName?: string;
  title?: string;
  fromStatus?: string;
  toStatus?: string;
}

type ProjectBroadcastType = "project:auto_queue_mode_changed" | "project:auto_queue_advanced";

/** Best-effort project-scoped broadcast via BB seam. */
export async function notifyProjectBroadcast(
  projectId: string,
  type: ProjectBroadcastType,
  info: { taskId?: string } = {},
): Promise<void> {
  await emitHandoffBroadcast({
    kind: "project",
    projectId,
    type,
    taskId: info.taskId,
  });
}

export async function notifyProjectRuntimeLimitBroadcast(
  projectId: string,
  runtimeProfileId: string | null,
  info: { taskId?: string | null } = {},
): Promise<boolean> {
  return emitHandoffBroadcast({
    kind: "runtime_limit",
    projectId,
    type: "project:runtime_limit_updated",
    runtimeProfileId,
    taskId: info.taskId ?? null,
  });
}

export async function notifyTaskBroadcast(
  taskId: string,
  type: BroadcastType = "task:updated",
  info: TaskNotificationInfo = {},
): Promise<void> {
  await emitHandoffBroadcast({
    kind: "task",
    taskId,
    type,
    info,
  });
}
