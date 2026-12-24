/**
 * Run state: what a run reports about itself beyond its spans (EVAL-SETTLE-03, -09, -15).
 *
 * Wire names and validation only; `tracing.ts` decides when a state is sent and on
 * which span. Browser-safe: no Node or OTel imports.
 */

import { warnOnce } from "./attribution";
import type { SpanData } from "./spans";

/** Boolean, on the root span of a run this process owns. At most one per trace. */
export const RUN_ROOT_ATTR = "amund.run.root";
export const RUN_STATE_ATTR = "amund.run.state";
export const RUN_STATE_REASON_ATTR = "amund.run.state_reason";

export type RunState = "open" | "waiting" | "ended_open" | "done";

/**
 * Why a run is waiting: on a person, on another system, or for a set time.
 *
 * @experimental
 */
export type RunStateReason = "human" | "external" | "scheduled";

const REASONS: ReadonlySet<unknown> = new Set(["human", "external", "scheduled"]);

/** A valid reason (trimmed, lower-cased), or undefined with a one-time warning. */
export function normalizeRunStateReason(reason: unknown): RunStateReason | undefined {
  const value = typeof reason === "string" ? reason.trim().toLowerCase() : reason;
  if (REASONS.has(value)) return value as RunStateReason;
  warnOnce(
    "run_state_reason",
    'markWaiting() needs a reason of "human", "external" or "scheduled"; the reason was dropped ' +
      "and the run is still marked as waiting",
  );
  return undefined;
}

/** The `amund.run.*` attributes of a span. Only a span with no parent can be a root. */
export function runStateAttributes(
  span: Partial<SpanData> | Record<string, unknown>,
): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  if (span.run_root === true && !span.parent_span_id) out[RUN_ROOT_ATTR] = true;
  if (typeof span.run_state === "string") {
    out[RUN_STATE_ATTR] = span.run_state;
    if (typeof span.run_state_reason === "string") {
      out[RUN_STATE_REASON_ATTR] = span.run_state_reason;
    }
  }
  return out;
}

/**
 * The same span for the JSON transport, whose schema has no field for these: the
 * attributes go into `metadata` under their full names, where ingest reads them.
 */
export function foldRunStateIntoMetadata(span: Record<string, unknown>): Record<string, unknown> {
  const attrs = runStateAttributes(span);
  if (Object.keys(attrs).length === 0) return span;
  const { run_root: _root, run_state: _state, run_state_reason: _reason, ...rest } = span;
  void _root;
  void _state;
  void _reason;
  return { ...rest, metadata: { ...(rest.metadata as object | undefined), ...attrs } };
}
