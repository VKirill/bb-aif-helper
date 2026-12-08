import { writeHandoffLog, type HandoffLogLevel } from "../seam/log-sink.js";

export type HandoffLogFn = {
  (msg: string, ...args: unknown[]): void;
  (obj: Record<string, unknown>, msg?: string, ...args: unknown[]): void;
  (obj: unknown, msg?: string, ...args: unknown[]): void;
};

export interface HandoffLogger {
  debug: HandoffLogFn;
  info: HandoffLogFn;
  warn: HandoffLogFn;
  error: HandoffLogFn;
  fatal: HandoffLogFn;
  child(bindings: Record<string, unknown>): HandoffLogger;
}

export function resolveLogDestination(env: NodeJS.ProcessEnv = process.env): 1 | 2 {
  const destination = env.LOG_DESTINATION?.trim().toLowerCase();
  return destination === "stderr" || destination === "2" ? 2 : 1;
}

export function resolveLogDestinationConfig(env: NodeJS.ProcessEnv = process.env): {
  dest: 1 | 2;
  sync: boolean;
} {
  return {
    dest: resolveLogDestination(env),
    sync: env.NODE_ENV !== "production",
  };
}

function formatArgs(args: unknown[]): string {
  return args
    .filter((arg) => arg !== undefined)
    .map((arg) => (typeof arg === "string" ? arg : String(arg)))
    .join(" ");
}

function createHandoffLogger(bindings: Record<string, unknown> = {}): HandoffLogger {
  const component =
    typeof bindings.component === "string" && bindings.component.trim().length > 0
      ? bindings.component.trim()
      : "core";
  const prefix = `[handoff:${component}]`;

  const emit = (level: HandoffLogLevel): HandoffLogFn => {
    return (objOrMsg: unknown, msg?: unknown, ...args: unknown[]): void => {
      const baseFields: Record<string, unknown> = { ...bindings };
      delete baseFields.component;

      if (typeof objOrMsg === "string") {
        const tail = [msg, ...args];
        const extra = formatArgs(tail);
        const text = extra ? `${objOrMsg} ${extra}` : objOrMsg;
        writeHandoffLog(
          level,
          prefix,
          text,
          Object.keys(baseFields).length > 0 ? baseFields : undefined,
        );
        return;
      }

      if (objOrMsg instanceof Error) {
        const merged: Record<string, unknown> = { ...baseFields, err: objOrMsg };
        const text = typeof msg === "string" ? msg : objOrMsg.message;
        writeHandoffLog(level, prefix, text, merged);
        return;
      }

      if (objOrMsg && typeof objOrMsg === "object") {
        const merged: Record<string, unknown> = {
          ...baseFields,
          ...(objOrMsg as Record<string, unknown>),
        };
        delete merged.component;
        const tail = formatArgs(args);
        const baseMsg = typeof msg === "string" ? msg : "";
        const text = baseMsg && tail ? `${baseMsg} ${tail}` : baseMsg || tail;
        writeHandoffLog(level, prefix, text, merged);
        return;
      }

      const fallbackMsg =
        typeof msg === "string" ? msg : objOrMsg !== undefined ? String(objOrMsg) : "";
      writeHandoffLog(
        level,
        prefix,
        fallbackMsg,
        Object.keys(baseFields).length > 0 ? baseFields : undefined,
      );
    };
  };

  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    fatal: emit("fatal"),
    child(childBindings: Record<string, unknown>): HandoffLogger {
      return createHandoffLogger({ ...bindings, ...childBindings });
    },
  };
}

const rootLogger: HandoffLogger = createHandoffLogger();

/** Create a child logger with a component name */
export function logger(component: string): HandoffLogger {
  return rootLogger.child({ component });
}

export { rootLogger };
