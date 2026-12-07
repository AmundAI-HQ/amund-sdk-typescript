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

async function postByKeyJson(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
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
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    let detail = "";
    try {
      detail = (await resp.text()).slice(0, 200);
    } catch {
      // ignore body read errors
    }
    throw new Error(
      `amund: POST ${OUTCOMES_BY_KEY_PATH} failed with HTTP ${resp.status}${detail ? `: ${detail}` : ""}`,
    );
  }
  return resp.json();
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
    for (let i = 0; i < input.length; i += MAX_OUTCOME_EVENTS_PER_BATCH) {
      const chunk = input.slice(i, i + MAX_OUTCOME_EVENTS_PER_BATCH).map(serializeOutcomeEvent);
      const body: Record<string, unknown> = { events: chunk };
      if (options.dryRun) body.dry_run = true;
      const data = (await postByKeyJson(url, apiKey, body, timeoutMs)) as {
        results?: RecordOutcomeByKeyResult[];
      };
      if (Array.isArray(data?.results)) {
        allResults.push(...data.results);
      }
    }
    return { results: allResults };
  }

  const singleBody = serializeOutcomeEvent(input as RecordOutcomeByKeyEvent);
  if (options.dryRun) singleBody.dry_run = true;
  return (await postByKeyJson(url, apiKey, singleBody, timeoutMs)) as RecordOutcomeByKeyResult;
}
