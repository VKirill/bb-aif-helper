import type { ComponentType, ReactNode } from 'react';
import * as sdkAppNamespace from '@get-bb/plugin-sdk/app';

/** Props accepted by BB 0.52's `experimental_WideBlock` layout wrapper. */
export type WideBlockComponent = ComponentType<{
  fit: 'content' | 'fill';
  className?: string;
  children?: ReactNode;
}>;

/** Optional BB 0.52 environment metadata surfaced by `experimental_useEnvironment`. */
export interface EnvironmentStatusMeta {
  workspaceTag: string | null;
  unavailableLabel: string | null;
}

/**
 * Returns `true` when `value` is a callable React component or a React exotic
 * component wrapper object (for example `memo` or `forwardRef`).
 */
export function isReactComponentLike(value: unknown): boolean {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && '$$typeof' in value)
  );
}

/**
 * Resolves BB 0.52's `experimental_WideBlock` component from the SDK app
 * namespace, returning `null` when running on BB 0.51 hosts that omit it.
 */
export function resolveWideBlockComponent(sdkNamespace?: object): WideBlockComponent | null {
  const target = sdkNamespace ?? sdkAppNamespace;
  if (typeof target !== 'object' || target === null) {
    return null;
  }
  const candidate: unknown = Reflect.get(target, 'experimental_WideBlock');
  return isReactComponentLike(candidate) ? (candidate as WideBlockComponent) : null;
}

function readNonEmptyTrimmedString(record: object, key: string): string | null {
  const value: unknown = Reflect.get(record, key);
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Safely reads BB 0.52 `workspaceTag` and `unavailableLabel` fields from
 * `experimental_useEnvironment` data, returning `null` values on BB 0.51.
 */
export function extractEnvironmentStatusMeta(envData: unknown): EnvironmentStatusMeta {
  if (typeof envData !== 'object' || envData === null) {
    return { workspaceTag: null, unavailableLabel: null };
  }
  return {
    workspaceTag: readNonEmptyTrimmedString(envData, 'workspaceTag'),
    unavailableLabel: readNonEmptyTrimmedString(envData, 'unavailableLabel'),
  };
}

/**
 * Checks whether `experimental_threadRowMetadata` is available on a
 * `PluginAppSlots` object or on `app.slots` of a `PluginAppBuilder`.
 */
export function canRegisterThreadRowMetadata(slotsOrBuilder: unknown): boolean {
  if (typeof slotsOrBuilder !== 'object' || slotsOrBuilder === null) {
    return false;
  }
  if (typeof Reflect.get(slotsOrBuilder, 'experimental_threadRowMetadata') === 'function') {
    return true;
  }
  const slots: unknown = Reflect.get(slotsOrBuilder, 'slots');
  return (
    typeof slots === 'object' &&
    slots !== null &&
    typeof Reflect.get(slots, 'experimental_threadRowMetadata') === 'function'
  );
}

/**
 * Checks whether the SDK app runtime exposes `experimental_useRpcQuery`
 * needed by our batched `experimental_threadRowMetadata` data hook.
 */
export function hasThreadRowMetadataRuntime(sdkNamespace?: object): boolean {
  const target = sdkNamespace ?? sdkAppNamespace;
  if (typeof target !== 'object' || target === null) {
    return false;
  }
  return typeof Reflect.get(target, 'experimental_useRpcQuery') === 'function';
}

/**
 * Selects up to `limit` unique non-empty thread IDs in sidebar display order
 * first (preventing visible top rows from being dropped when >limit threads
 * exist), then sorts the selected slice for a stable RPC cache key.
 */
export function selectSidebarThreadIds(
  threads: ReadonlyArray<{ id?: string | null }>,
  limit = 200,
): string[] {
  if (limit <= 0) return [];
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const thread of threads) {
    const id = typeof thread.id === 'string' ? thread.id : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    selected.push(id);
    if (selected.length >= limit) break;
  }
  return selected.sort();
}
