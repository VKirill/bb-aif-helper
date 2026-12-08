export type HandoffLogLevel = "debug" | "info" | "warn" | "error" | "fatal";

export interface HandoffLogSink {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const NOOP_LOG_SINK: HandoffLogSink = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

let activeSink: HandoffLogSink = NOOP_LOG_SINK;

const MAX_FIELD_STRING_LENGTH = 200;

const SAFE_METADATA_KEY_RE =
  /^(has[A-Z].*|.*EnvVar|.*Length|.*Chars|.*Bytes|.*Count|tokenInput|tokenOutput|tokenTotal|tokens)$/i;

const SENSITIVE_KEY_RE =
  /(^|_|-)(token|secret|api_?key|auth_?token|access_?token|refresh_?token|password|passwd|authorization|cookie|private_?key|credential|prompt|system_?prompt|system_?prompt_?append)$/i;

const SENSITIVE_CAMEL_KEY_RE =
  /(Token|Secret|ApiKey|Password|Passwd|Authorization|Cookie|PrivateKey|Credential|Prompt|SystemPrompt|SystemPromptAppend)$/;

const SECRET_VALUE_PREFIX_RE = /^(bearer\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|aiza[a-z0-9_-]{12,})/i;

/**
 * Bind an external log sink (such as `bb.log`) for `handoff-core`.
 * Pass `null` to restore the default silent no-op sink.
 */
export function setHandoffLogSink(sink: HandoffLogSink | null): void {
  activeSink = sink ?? NOOP_LOG_SINK;
}

function sanitizeInlineText(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

function isSensitiveKey(key: string): boolean {
  if (SAFE_METADATA_KEY_RE.test(key)) return false;
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_CAMEL_KEY_RE.test(key);
}

function formatFieldValue(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (isSensitiveKey(key)) return "[REDACTED]";
  if (value === null) return "null";

  if (typeof value === "string") {
    const clean = sanitizeInlineText(value);
    if (SECRET_VALUE_PREFIX_RE.test(clean)) return "[REDACTED]";
    if (clean.length > MAX_FIELD_STRING_LENGTH) {
      return JSON.stringify(`${clean.slice(0, MAX_FIELD_STRING_LENGTH)}...[len=${clean.length}]`);
    }
    return /^[A-Za-z0-9_.:/-]+$/.test(clean) && clean.length > 0 ? clean : JSON.stringify(clean);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (value instanceof Error) {
    const msg = sanitizeInlineText(value.message);
    const shortMsg =
      msg.length > MAX_FIELD_STRING_LENGTH
        ? `${msg.slice(0, MAX_FIELD_STRING_LENGTH)}...[len=${msg.length}]`
        : msg;
    return JSON.stringify(`${value.name}: ${shortMsg}`);
  }

  try {
    const serialized = sanitizeInlineText(JSON.stringify(value));
    if (serialized.length > MAX_FIELD_STRING_LENGTH) {
      return `${serialized.slice(0, MAX_FIELD_STRING_LENGTH)}...[len=${serialized.length}]`;
    }
    return serialized;
  } catch {
    return "[unserializable]";
  }
}

function formatFields(fields?: Record<string, unknown>): string {
  if (!fields) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const formatted = formatFieldValue(key, value);
    if (formatted !== undefined) {
      parts.push(`${key}=${formatted}`);
    }
  }
  return parts.join(" ");
}

/**
 * Format and emit a single-line structured log record to the bound sink.
 */
export function writeHandoffLog(
  level: HandoffLogLevel,
  prefix: string,
  message: string,
  fields?: Record<string, unknown>,
): void {
  const cleanMessage = sanitizeInlineText(message);
  const formattedFields = formatFields(fields);
  const line = [prefix, cleanMessage, formattedFields].filter(Boolean).join(" ");

  if (level === "fatal" || level === "error") {
    activeSink.error(line);
    return;
  }
  if (level === "warn") {
    activeSink.warn(line);
    return;
  }
  if (level === "info") {
    activeSink.info(line);
    return;
  }
  activeSink.debug(line);
}
