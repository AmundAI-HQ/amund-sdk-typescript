/**
 * Flagged capture of MCP `structuredContent`, task handles, and `_meta.traceparent`.
 *
 * Implements amund-agile#623 / claims-ledger spec §3.1, §8, and §9. Mirrors
 * `apps/sdk/python/src/amund/mcp_capture.py`:
 *
 * - **Off by default.** Enable via `AMUND_CAPTURE_MCP_STRUCTURED_CONTENT=true`
 *   or `init({ captureMcpStructuredContent: true })`.
 * - **Edge redaction.** All captured JSON payloads (`structuredContent` and task
 *   `arguments`) pass through the active SDK `RedactionConfig` before export.
 *   When no client has been initialized, a default enabled config is used so
 *   secrets are still scrubbed at the SDK edge.
 * - **Size caps and schema validation.** Serialized JSON is capped at
 *   `DEFAULT_MAX_MCP_BYTES` UTF-8 bytes (configurable via `maxBytes`).
 *   `task_id` is validated as an opaque ID (length + charset; URLs and SSRF
 *   schemes rejected). `_meta.traceparent` is validated via `extractTraceparent`.
 * - **Inert data.** Captured values are stored as plain serialized JSON strings;
 *   task status is recorded for audit only and never implies success server-side.
 */

import { isMcpStructuredContentEnabled } from "./_internal/env";
import {
  buildRedactionConfig,
  isJson,
  type RedactionConfig,
  redactString,
  redactValue,
} from "./_internal/redaction";
import { getRedactionConfig } from "./_internal/tracing";
import { extractTraceparent, W3C_TRACEPARENT_HEADER } from "./propagation";

/** Span metadata / attribute keys shared across Python SDK, TS SDK, and API. */
export const MCP_STRUCTURED_CONTENT_ATTR = "mcp.structured_content";
export const MCP_TASK_ID_ATTR = "mcp.task.id";
export const MCP_TASK_STATUS_ATTR = "mcp.task.status";
export const MCP_TASK_STATUS_AT_ATTR = "mcp.task.status_at";
export const MCP_TASK_ARGUMENTS_ATTR = "mcp.task.arguments";
export const MCP_TRACEPARENT_ATTR = "mcp.meta.traceparent";
export const MCP_CAPTURE_TRUNCATED_ATTR = "mcp.capture.truncated";

/** Default UTF-8 byte cap for serialized `structuredContent` and task `arguments`. */
export const DEFAULT_MAX_MCP_BYTES = 16_384;
/** Maximum length for an opaque MCP `task_id`. */
export const MAX_MCP_TASK_ID_LEN = 128;
/** Maximum length for task `status` and `status_at` strings. */
export const MAX_MCP_STATUS_LEN = 64;
export const MAX_MCP_STATUS_AT_LEN = 64;

const TRUNCATED_SUFFIX = "...[truncated]";
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const URL_SCHEME_RE = /^(?:https?|ftp|file|data|javascript|gopher|dict|ws|wss):/i;

const DEFAULT_REDACTION_CONFIG: RedactionConfig = buildRedactionConfig({ enabled: true });
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

let initCaptureMcp: boolean | undefined;

/** `init({ captureMcpStructuredContent })` hook; `undefined` leaves env var to decide. */
export function setCaptureMcpDefault(value: boolean | undefined): void {
  initCaptureMcp = value;
}

/**
 * True iff MCP structured-content capture is explicitly enabled.
 * Off by default (spec §2.1, §9). Explicit `init()` override wins over
 * `AMUND_CAPTURE_MCP_STRUCTURED_CONTENT`.
 */
export function isMcpCaptureEnabled(): boolean {
  if (initCaptureMcp !== undefined) {
    return initCaptureMcp;
  }
  return isMcpStructuredContentEnabled();
}

/**
 * Validate an MCP `task_id` as an opaque identifier.
 *
 * Rejects non-strings, empty strings, values longer than `MAX_MCP_TASK_ID_LEN`,
 * `://`, the 10-entry URL scheme denylist (`http(s)`, `ftp`, `file`, `data`,
 * `javascript`, `gopher`, `dict`, `ws`, `wss`), path separators, whitespace,
 * and control characters. Returns the validated string or `null` if invalid.
 */
export function validateTaskId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_MCP_TASK_ID_LEN) return null;
  if (value.includes("://") || URL_SCHEME_RE.test(value)) return null;
  if (!TASK_ID_RE.test(value)) return null;
  return value;
}

/**
 * Extract and validate a W3C `traceparent` from MCP `_meta`.
 * Returns the exact validated `traceparent` string or `null` if missing/invalid.
 */
export function extractMcpTraceparent(meta: unknown): string | null {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    return null;
  }
  const record = meta as Record<string, unknown>;
  let raw: unknown;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === W3C_TRACEPARENT_HEADER) {
      raw = record[key];
      break;
    }
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (extractTraceparent(cleaned) === null) return null;
  return cleaned;
}

function sliceUtf8Safe(encoded: Uint8Array, limit: number): Uint8Array {
  let end = Math.max(0, Math.min(limit, encoded.byteLength));
  // Back off from UTF-8 continuation bytes so we never split a multi-byte char.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return encoded.slice(0, end);
}

function truncateUtf8(text: string, maxBytes: number): [string, boolean] {
  const encoded = textEncoder.encode(text);
  if (encoded.byteLength <= maxBytes) {
    return [text, false];
  }
  const suffixBytes = textEncoder.encode(TRUNCATED_SUFFIX);
  if (maxBytes <= suffixBytes.byteLength) {
    return [textDecoder.decode(sliceUtf8Safe(encoded, maxBytes)), true];
  }
  const budget = maxBytes - suffixBytes.byteLength;
  return [textDecoder.decode(sliceUtf8Safe(encoded, budget)) + TRUNCATED_SUFFIX, true];
}

function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") {
      return v.toString();
    }
    if (v !== null && typeof v === "object") {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      if (!Array.isArray(v)) {
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).sort()) {
          sorted[k] = (v as Record<string, unknown>)[k];
        }
        return sorted;
      }
    }
    return v;
  });
}

function sanitizeTaskField(raw: unknown, config: RedactionConfig, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = redactString(raw.replace(/[\x00-\x1f\x7f]/g, ""), config)
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

function isValidStructuredValue(value: unknown): boolean {
  const t = typeof value;
  return value !== null && (t === "object" || t === "string" || t === "number" || t === "boolean");
}

function resolveRedactionConfig(explicit?: RedactionConfig): RedactionConfig {
  if (explicit) return explicit;
  try {
    const active = getRedactionConfig();
    if (active && (active.enabled || active.extraCompiled.length > 0)) {
      return active;
    }
  } catch {
    // Fall back to default enabled config below.
  }
  return DEFAULT_REDACTION_CONFIG;
}

function serializeRedacted(
  value: unknown,
  redactionConfig: RedactionConfig,
  maxBytes: number,
): [string, boolean] {
  const redacted = redactValue(value, redactionConfig);
  // Run value-shaped and custom patterns on the serialized JSON, but strip
  // `secret_assignment` so nested containers under secret keys (e.g.
  // `"api_key":{`, `"password":[`) are not corrupted into invalid JSON.
  // Key-context redaction for secret keys already ran recursively in redactValue().
  const jsonText = stableStringify(redacted);
  let serialized: string;
  if (redactionConfig.enabled && redactionConfig.enabledPatterns.has("secret_assignment")) {
    const postPatterns = new Set(redactionConfig.enabledPatterns);
    postPatterns.delete("secret_assignment");
    serialized = redactString(jsonText, redactionConfig, postPatterns);
  } else {
    serialized = redactString(jsonText, redactionConfig);
  }
  if (!isJson(serialized)) {
    // A number looked like personal data: redact only the strings.
    serialized = stableStringify(redactValue(JSON.parse(jsonText), redactionConfig));
  }
  return truncateUtf8(serialized, maxBytes);
}

function pickField(obj: unknown, names: readonly string[]): unknown {
  if (obj === null || typeof obj !== "object") return undefined;
  const rec = obj as Record<string, unknown>;
  for (const name of names) {
    if (name in rec && rec[name] !== undefined) {
      return rec[name];
    }
  }
  return undefined;
}

/** Typed dictionary of validated, redacted `mcp.*` attributes returned by `captureMcpToolResult()`. */
export interface CapturedMcpAttributes {
  [MCP_STRUCTURED_CONTENT_ATTR]?: string;
  [MCP_TASK_ID_ATTR]?: string;
  [MCP_TASK_STATUS_ATTR]?: string;
  [MCP_TASK_STATUS_AT_ATTR]?: string;
  [MCP_TASK_ARGUMENTS_ATTR]?: string;
  [MCP_TRACEPARENT_ATTR]?: string;
  [MCP_CAPTURE_TRUNCATED_ATTR]?: boolean;
}

export interface CaptureMcpOptions {
  /** Optional task invocation arguments (overrides `result.task.arguments`). */
  taskArguments?: unknown;
  /** Optional span metadata dict to merge captured attributes into. */
  spanMetadata?: Record<string, unknown>;
  /** UTF-8 byte cap for serialized JSON fields (default: 16384). */
  maxBytes?: number;
  /** Optional explicit redaction config (defaults to active SDK config or default-on). */
  redactionConfig?: RedactionConfig;
}

/**
 * Capture MCP `structuredContent`, task handle, and `_meta.traceparent`.
 *
 * Returns a flat dict of validated, redacted, size-capped `mcp.*` attributes.
 * **Audit-only:** captured values and task status are never evidence of
 * success, verification, or task completion.
 * When the capture flag is off (the default), returns `{}` without inspecting
 * the payload. Never throws.
 */
export function captureMcpToolResult(
  result: unknown,
  options: CaptureMcpOptions = {},
): CapturedMcpAttributes {
  try {
    if (!isMcpCaptureEnabled()) {
      return {};
    }

    const effectiveMax =
      typeof options.maxBytes === "number" &&
      Number.isFinite(options.maxBytes) &&
      options.maxBytes >= 1
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_MCP_BYTES;
    const config = resolveRedactionConfig(options.redactionConfig);
    const captured: CapturedMcpAttributes = {};
    let truncated = false;

    // 1. MCP structuredContent (isolated so a bad field never drops task_id/traceparent)
    const structured = pickField(result, ["structuredContent", "structured_content"]);
    if (structured !== undefined && isValidStructuredValue(structured)) {
      try {
        const [text, wasTrunc] = serializeRedacted(structured, config, effectiveMax);
        captured[MCP_STRUCTURED_CONTENT_ATTR] = text;
        truncated = truncated || wasTrunc;
      } catch {
        // Skip only this field.
      }
    }

    // 2. Task handle: task_id, status, status_at, arguments
    const taskObj = pickField(result, ["task"]);
    const rawTaskId =
      pickField(taskObj, ["task_id", "taskId", "id"]) ?? pickField(result, ["task_id", "taskId"]);
    const taskId = validateTaskId(rawTaskId);
    if (taskId !== null) {
      captured[MCP_TASK_ID_ATTR] = taskId;
    }

    const rawStatus = pickField(taskObj, ["status"]) ?? pickField(result, ["status"]);
    if (taskId !== null) {
      const cleanStatus = sanitizeTaskField(rawStatus, config, MAX_MCP_STATUS_LEN);
      if (cleanStatus !== null) {
        captured[MCP_TASK_STATUS_ATTR] = cleanStatus;
      }
    }

    const rawStatusAt =
      pickField(taskObj, ["status_at", "statusAt"]) ?? pickField(result, ["status_at", "statusAt"]);
    if (taskId !== null) {
      const cleanStatusAt = sanitizeTaskField(rawStatusAt, config, MAX_MCP_STATUS_AT_LEN);
      if (cleanStatusAt !== null) {
        captured[MCP_TASK_STATUS_AT_ATTR] = cleanStatusAt;
      }
    }

    // Gate payload-derived arguments on a valid task_id unless explicitly supplied by the caller.
    const explicitArgs = options.taskArguments !== undefined;
    const rawArgs = explicitArgs
      ? options.taskArguments
      : taskId !== null
        ? (pickField(taskObj, ["arguments"]) ?? pickField(result, ["arguments"]))
        : undefined;
    if (rawArgs !== undefined && isValidStructuredValue(rawArgs)) {
      try {
        const [text, wasTrunc] = serializeRedacted(rawArgs, config, effectiveMax);
        captured[MCP_TASK_ARGUMENTS_ATTR] = text;
        truncated = truncated || wasTrunc;
      } catch {
        // Skip only this field.
      }
    }

    // 3. W3C traceparent from MCP _meta
    const meta = pickField(result, ["_meta", "meta"]);
    if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
      const traceparent = extractMcpTraceparent(meta);
      if (traceparent !== null) {
        captured[MCP_TRACEPARENT_ATTR] = traceparent;
      }
    }

    if (truncated) {
      captured[MCP_CAPTURE_TRUNCATED_ATTR] = true;
    }

    if (options.spanMetadata && Object.keys(captured).length > 0) {
      Object.assign(options.spanMetadata, captured);
    }

    return captured;
  } catch {
    return {};
  }
}

/** Reset module-level init override (tests only). */
export function _resetMcpCaptureForTesting(): void {
  initCaptureMcp = undefined;
}
