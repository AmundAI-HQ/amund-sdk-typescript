/**
 * Backend record-outcome reporting (`recordOutcomeByKey`) and REST base URL
 * derivation.
 *
 * Calls `POST /api/v1/outcomes/by-key` with `Authorization: Bearer <AMUND_API_KEY>`,
 * chunking batches to at most 100 events per request (matching the API's
 * `MAX_EVENTS_PER_CALL` limit in `attribution_schemas.py`).
 *
 * Every serialized event carries `source` (defaulting to `"sdk_by_key"`) so
 * audit trails distinguish SDK by-key reports from external webhooks.
 *
 * Browser-safe: uses only `URL`, `AbortController`, and `globalThis.fetch`.
 */

import { nonApiAnswer } from "./_internal/answers";
import { SDK_VERSION } from "./_internal/transport";

/** API limit per `POST /api/v1/outcomes/by-key` request. */
export const MAX_OUTCOME_EVENTS_PER_BATCH = 100;

/** Default `source` tag distinguishing SDK by-key reports from external webhooks. */
export const DEFAULT_OUTCOME_SOURCE = "sdk_by_key";

/** Default per-request HTTP timeout in milliseconds. */
export const DEFAULT_OUTCOME_TIMEOUT_MS = 10_000;

const OUTCOMES_BY_KEY_PATH = "/api/v1/outcomes/by-key";

/** Known ingest path suffixes stripped when deriving the REST base URL. Longest first. */
const KNOWN_INGEST_SUFFIXES: readonly string[] = [
  "/api/v1/otlp/v1/traces",
  "/api/v1/traces/batch",
  "/api/v1/traces",
  "/api/v1/logs/ingest",
  "/api/v1/logs",
  "/api/v1",
  "/otlp/v1/traces",
  "/traces/batch",
  "/v1/traces",
  "/traces",
];

/**
 * Derive the REST API base URL (origin + any reverse-proxy prefix, no trailing
 * slash) from `AMUND_ENDPOINT` or an explicit `endpoint`.
 *
 * Handles full ingest URLs (`/api/v1/traces/batch`, `/api/v1/otlp/v1/traces`,
 * `/traces/batch`, `/v1/traces`), bare origins (`https://api.amundai.com`),
 * and reverse-proxy prefixes (`https://proxy.example.com/amund/api/v1/traces/batch`).
 */
export function deriveRestBaseUrl(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new TypeError("amund: endpoint must be a non-empty URL");
  }
  const url = new URL(trimmed);
  let path = url.pathname.replace(/\/+$/, "");

  // Strip known ingest suffixes iteratively (handles accidentally double-suffixed paths too).
  let stripped = true;
  while (stripped && path.length > 0) {
    stripped = false;
    const lower = path.toLowerCase();
    for (const suffix of KNOWN_INGEST_SUFFIXES) {
      if (lower.endsWith(suffix)) {
        path = path.slice(0, path.length - suffix.length).replace(/\/+$/, "");
        stripped = true;
        break;
      }
    }
  }

  return `${url.origin}${path}`;
}

/** Sender's completeness claim for a typed record state fact (`RecordObservationIn`). */
export interface RecordOutcomeObservation {
  complete?: boolean;
  healthy?: boolean;
  watermark?: string | Date;
}

/** Typed state fact riding on an event (`RecordStateIn`, no free text). */
export interface RecordOutcomeState {
  /** Sending system name (`[a-z0-9_]{1,64}`). Defaults to `"sdk_by_key"`. */
  source?: string;
  recordState?: "resolved" | "reopened";
  record_state?: "resolved" | "reopened";
  stateOccurredAt?: string | Date;
  state_occurred_at?: string | Date;
  sourceEventId?: string;
  source_event_id?: string;
  sourceSequence?: number;
  source_sequence?: number;
  observation?: RecordOutcomeObservation;
}

/** One business outcome event keyed by a record id (`RecordOutcomeEventIn`). */
export interface RecordOutcomeByKeyEvent {
  keyType?: string;
  key_type?: string;
  keyValue?: string | number;
  key_value?: string | number;
  /** Required unless `state` is provided (state-only event). */
  success?: boolean;
  outcome?: string;
  occurredAt?: string | Date;
  occurred_at?: string | Date;
  eventId?: string;
  event_id?: string;
  state?: RecordOutcomeState;
  /** Audit source tag. Defaults to `"sdk_by_key"`. */
  source?: string;
}

/** Optional call-level overrides for `recordOutcomeByKey()`. */
export interface RecordOutcomeByKeyOptions {
  /** Compute the match result without writing labels. */
  dryRun?: boolean;
  /** Override API key (defaults to `init({ apiKey })` or `AMUND_API_KEY`). */
  apiKey?: string;
  /** Override endpoint (defaults to `init({ endpoint })` or `AMUND_ENDPOINT`). */
  endpoint?: string;
  /** Per-request timeout in ms (default: 10000). */
  timeoutMs?: number;
}

/** Per-event result returned by `POST /api/v1/outcomes/by-key` (`RecordOutcomeResultOut`). */
export interface RecordOutcomeByKeyResult {
  event_id: string | null;
  matched: number;
  applied: number;
  kept_higher_confidence: number;
  kept_newer: number;
  kept_note: string | null;
  pending: boolean;
  truncated: boolean;
  key_type_seen: boolean;
  trace_ids: string[];
  state_only?: boolean;
}

/** Batch result returned when passing an array of events to `recordOutcomeByKey()`. */
export interface RecordOutcomeByKeyBatchResult {
  results: RecordOutcomeByKeyResult[];
}

function serializeTimestamp(value: string | Date | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

function serializeObservation(
  obs: RecordOutcomeObservation | undefined,
): Record<string, unknown> | undefined {
  if (!obs) return undefined;
  const out: Record<string, unknown> = {};
  if (obs.complete !== undefined) out.complete = obs.complete;
  if (obs.healthy !== undefined) out.healthy = obs.healthy;
  const watermark = serializeTimestamp(obs.watermark);
  if (watermark !== undefined) out.watermark = watermark;
  return out;
}

function serializeState(
  state: RecordOutcomeState | undefined,
): Record<string, unknown> | undefined {
  if (!state) return undefined;
  const recordState = state.recordState ?? state.record_state;
  const stateOccurredAt = serializeTimestamp(state.stateOccurredAt ?? state.state_occurred_at);
  const sourceEventId = state.sourceEventId ?? state.source_event_id;
  const sourceSequence = state.sourceSequence ?? state.source_sequence;

  const out: Record<string, unknown> = {
    source: state.source ?? DEFAULT_OUTCOME_SOURCE,
  };
  if (recordState !== undefined) out.record_state = recordState;
  if (stateOccurredAt !== undefined) out.state_occurred_at = stateOccurredAt;
  if (sourceEventId !== undefined) out.source_event_id = sourceEventId;
  if (sourceSequence !== undefined) out.source_sequence = sourceSequence;
  const obs = serializeObservation(state.observation);
  if (obs !== undefined) out.observation = obs;
  return out;
}

/** @internal Serialize a single outcome event to the API's snake_case wire shape. */
export function serializeOutcomeEvent(event: RecordOutcomeByKeyEvent): Record<string, unknown> {
  const keyType = event.keyType ?? event.key_type;
  const keyValue = event.keyValue ?? event.key_value;
  const occurredAt = serializeTimestamp(event.occurredAt ?? event.occurred_at);
  const eventId = event.eventId ?? event.event_id;
  const state = serializeState(event.state);

  const wire: Record<string, unknown> = {
    key_type: keyType,
    key_value: keyValue,
    source: event.source ?? DEFAULT_OUTCOME_SOURCE,
  };
  if (event.success !== undefined) wire.success = event.success;
  if (event.outcome !== undefined) wire.outcome = event.outcome;
  if (occurredAt !== undefined) wire.occurred_at = occurredAt;
  if (eventId !== undefined) wire.event_id = eventId;
  if (state !== undefined) wire.state = state;
  return wire;
}

/** Max attempts per by-key POST (first try plus two retries). */
const MAX_OUTCOME_ATTEMPTS = 3;
const OUTCOME_BACKOFF_BASE_MS = 250;
/** `Retry-After` is honoured up to this cap, so total sleep stays under ~5 s. */
const OUTCOME_RETRY_AFTER_CAP_MS = 2_000;

class OutcomeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "OutcomeHttpError";
  }
}

function parseRetryAfterMs(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, OUTCOME_RETRY_AFTER_CAP_MS);
}

/** Retry on network errors/timeouts, 5xx and 429. Never on other 4xx, a redirect or a web page. */
function isRetryableOutcomeError(err: unknown): boolean {
  if (err instanceof OutcomeHttpError) return err.status >= 500 || err.status === 429;
  return true; // fetch rejected: network error or abort/timeout
}

function outcomeBackoffMs(attempt: number): number {
  return OUTCOME_BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.5 + Math.random());
}

function generateEventId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  return `sdk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Fix an `event_id` on every event that lacks one, so retries reuse it (server dedups on it). */
function withEventId(event: RecordOutcomeByKeyEvent): RecordOutcomeByKeyEvent {
  if (event.eventId ?? event.event_id) return event;
  return { ...event, eventId: generateEventId() };
}

async function postByKeyOnce(
  url: string,
  apiKey: string,
  payload: string,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp: Response;
  try {
    resp = await globalThis.fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": `amund-typescript/${SDK_VERSION}`,
      },
      body: payload,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const misdirected = nonApiAnswer(resp);
  if (misdirected) {
    throw new OutcomeHttpError(`${misdirected}. This request was not saved.`, resp.status);
  }
  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 200);
    } catch {
      // ignore body read errors
    }
    throw new OutcomeHttpError(
      `amund: POST ${OUTCOMES_BY_KEY_PATH} failed with HTTP ${resp.status}${detail ? `: ${detail}` : ""}`,
      resp.status,
      parseRetryAfterMs(resp.headers.get("Retry-After")),
    );
  }
  return resp.json();
}

async function postByKeyJson(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<unknown> {
  const payload = JSON.stringify(body);
  for (let attempt = 1; ; attempt++) {
    try {
      return await postByKeyOnce(url, apiKey, payload, timeoutMs);
    } catch (err) {
      if (attempt >= MAX_OUTCOME_ATTEMPTS || !isRetryableOutcomeError(err)) throw err;
      const wait =
        (err instanceof OutcomeHttpError ? err.retryAfterMs : undefined) ??
        outcomeBackoffMs(attempt);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** @internal Execute one or more `POST /api/v1/outcomes/by-key` requests. */
export async function sendRecordOutcomesByKey(
  endpoint: string,
  apiKey: string,
  input: RecordOutcomeByKeyEvent | readonly RecordOutcomeByKeyEvent[],
  options: Pick<RecordOutcomeByKeyOptions, "dryRun" | "timeoutMs"> = {},
): Promise<RecordOutcomeByKeyResult | RecordOutcomeByKeyBatchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTCOME_TIMEOUT_MS;
  const url = `${deriveRestBaseUrl(endpoint)}${OUTCOMES_BY_KEY_PATH}`;

  if (Array.isArray(input)) {
    if (input.length === 0) {
      return { results: [] };
    }
    const allResults: RecordOutcomeByKeyResult[] = [];
    // Fix event ids before chunking so a retried chunk resends the same ids.
    const events = input.map(withEventId);
    let written = 0;
    for (let i = 0; i < events.length; i += MAX_OUTCOME_EVENTS_PER_BATCH) {
      const chunk = events.slice(i, i + MAX_OUTCOME_EVENTS_PER_BATCH).map(serializeOutcomeEvent);
      const body: Record<string, unknown> = { events: chunk };
      if (options.dryRun) body.dry_run = true;
      let data: { results?: RecordOutcomeByKeyResult[] };
      try {
        data = (await postByKeyJson(url, apiKey, body, timeoutMs)) as typeof data;
      } catch (err) {
        if (written > 0) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `${msg} (${written} of ${events.length} events were already written before this failure)`,
          );
        }
        throw err;
      }
      written += chunk.length;
      if (Array.isArray(data?.results)) {
        allResults.push(...data.results);
      }
    }
    return { results: allResults };
  }

  const singleBody = serializeOutcomeEvent(withEventId(input as RecordOutcomeByKeyEvent));
  if (options.dryRun) singleBody.dry_run = true;
  return (await postByKeyJson(url, apiKey, singleBody, timeoutMs)) as RecordOutcomeByKeyResult;
}
