/**
 * Model and usage of a run, read from its result.
 *
 * `trace-processor.ts` sees model calls through the Agents SDK's tracing spans. With that
 * tracing off (`OPENAI_AGENTS_DISABLE_TRACING`, `setTracingDisabled(true)`, any browser)
 * there are no spans, and with `tracingDisabled` on the runner the spans are empty. The run
 * result still lists every model response, so each response fills its empty span, or becomes
 * an `llm` span of its own when it has none.
 *
 * People turn tracing off for privacy: only the model, token counts and cost are read here,
 * never `output` or any other text.
 */

import { warnOnce } from "../_internal/attribution";
import { calculateCost } from "../_internal/pricing";
import { generateSpanId, nowIso, type SpanData } from "../_internal/spans";
import { createAsyncLocalStorage, type TraceState } from "../_internal/tracing";

import type { AgentLike, RunResultLike } from "./types";

const ADAPTER = "openai-agents";

type RawResponse = NonNullable<RunResultLike["rawResponses"]>[number];

/** The parts of the SDK's `RunState` used here. A failed run is only readable through it. */
interface RunStateLike {
  _modelResponses?: RawResponse[];
  _generatedItems?: Array<{ agent?: AgentLike; rawItem?: unknown }>;
}

/** One `Runner.run()` call. */
export interface RunScope {
  trace: TraceState | null;
  /** `llm` spans the tracing spans or runner events of this call produced. */
  llmSpans: SpanData[];
  agent: AgentLike;
  runner: unknown;
  parentSpanId?: string;
  startedAt: string;
  startMs: number;
  /** Responses a resumed run had already received. */
  priorResponses: number;
  /** Spans of the trace that ended before this call. */
  priorSpans: number;
}

let scopes: ReturnType<typeof createAsyncLocalStorage<RunScope>> | undefined;
/** Stands in for the storage where there is none (a browser). */
let latestScope: RunScope | undefined;

export function getRunScope(): RunScope | undefined {
  if (scopes === undefined) scopes = createAsyncLocalStorage<RunScope>();
  return scopes ? scopes.getStore() : latestScope;
}

export function withRunScope<T>(scope: RunScope, fn: () => T): T {
  if (scopes === undefined) scopes = createAsyncLocalStorage<RunScope>();
  if (scopes) return scopes.run(scope, fn);
  latestScope = scope;
  return fn();
}

const responseIds = new WeakMap<SpanData, string>();
/** Responses already on a span: an error can carry the state of a nested run. */
const recorded = new WeakSet<object>();

/** Tell the current run that one of its model calls has a span. */
export function noteLlmSpan(span: SpanData): void {
  getRunScope()?.llmSpans.push(span);
}

export function noteResponseId(span: SpanData, responseId: string): void {
  responseIds.set(span, responseId);
}

export function modelResponsesOf(runState: unknown): RawResponse[] | undefined {
  const responses = (runState as RunStateLike | undefined)?._modelResponses;
  return Array.isArray(responses) ? responses : undefined;
}

export function stringifyModel(m: AgentLike["model"]): string | undefined {
  if (typeof m === "string" && m.length > 0) return m;
  if (m && typeof m === "object" && typeof m.id === "string" && m.id.length > 0) return m.id;
  return undefined;
}

let getDefaultModel: (() => unknown) | undefined;

/** A streamed result names no model, so the SDK's default has to be asked for. */
export function setAgentsModule(mod: unknown): void {
  const fn = (mod as { getDefaultModel?: unknown } | null)?.getDefaultModel;
  if (typeof fn === "function") getDefaultModel = fn as () => unknown;
}

/** The model configured for the agent that got `response`; undefined when not certain. */
function configuredModel(
  scope: RunScope,
  runState: RunStateLike | undefined,
  response: RawResponse,
): string | undefined {
  const output = Array.isArray(response.output) ? response.output : [];
  const item = runState?._generatedItems?.find((i) => output.includes(i?.rawItem));
  const agent = item?.agent ?? scope.agent;
  if (agent?.model) return stringifyModel(agent.model);
  const config = (
    scope.runner as { config?: { model?: AgentLike["model"]; modelProvider?: object } }
  )?.config;
  if (config?.model) return stringifyModel(config.model);
  // Another provider has its own default model.
  if (config?.modelProvider?.constructor?.name !== "OpenAIProvider") return undefined;
  const model = getDefaultModel?.();
  return typeof model === "string" ? model : undefined;
}

function sumDetail(details: unknown, key: string): number {
  const list = Array.isArray(details) ? details : [details];
  return list.reduce<number>((total, d) => {
    const v = (d as Record<string, unknown> | undefined)?.[key];
    return typeof v === "number" && Number.isFinite(v) ? total + v : total;
  }, 0);
}

function fillUsage(span: SpanData, response: RawResponse, configured: string | undefined): void {
  const served = (response.providerData as { model?: unknown } | undefined)?.model;
  if (!span.model || span.model === "unknown") {
    span.model = typeof served === "string" && served ? served : (configured ?? "unknown");
    span.metadata = { ...span.metadata, model: span.model };
  }
  const u = response.usage;
  const input = u?.inputTokens ?? 0;
  const output = u?.outputTokens ?? 0;
  if (input <= 0 && output <= 0) return; // the provider reported no usage
  span.input_tokens = input;
  span.output_tokens = output;
  span.total_tokens = u?.totalTokens || input + output;
  const cached = sumDetail(u?.inputTokensDetails, "cached_tokens");
  const reasoning = sumDetail(u?.outputTokensDetails, "reasoning_tokens");
  if (cached > 0) span.cached_input_tokens = cached;
  if (reasoning > 0) span.reasoning_tokens = reasoning;
  span.cost_usd ??= calculateCost({
    inputTokens: input,
    outputTokens: output,
    model: span.model,
    cachedInputTokens: cached,
  });
}

/**
 * An `llm` span another adapter made for the same call, e.g. an OpenAI client wrapped with
 * `@amundai/sdk/openai`. Chat Completions spans carry no response id, hence the token match.
 */
function takeForeignSpan(foreign: SpanData[], response: RawResponse): boolean {
  const i = foreign.findIndex((s) => {
    const id = s.metadata?.response_id;
    if (typeof id === "string") return id === response.responseId;
    return (
      s.input_tokens !== undefined &&
      s.input_tokens === response.usage?.inputTokens &&
      s.output_tokens === response.usage?.outputTokens
    );
  });
  if (i >= 0) foreign.splice(i, 1);
  return i >= 0;
}

/**
 * Put every model response of a finished, failed or interrupted run on an `llm` span.
 * `runState` is `result.state` or the state on a thrown SDK error.
 */
export function recordRunUsage(
  scope: RunScope,
  runState: unknown,
  rawResponses: RawResponse[] | undefined,
): void {
  const trace = scope.trace;
  if (!trace || trace.closed) return;
  const responses = (modelResponsesOf(runState) ?? rawResponses ?? []).slice(scope.priorResponses);

  // Spans with an id belong to that response; the others are in call order.
  const unnamed = scope.llmSpans.filter((s) => !responseIds.has(s) && s.status !== "failed");
  const foreign = trace.completedSpans
    .slice(scope.priorSpans)
    .filter((s) => s.type === "llm" && s.metadata?.adapter !== ADAPTER);

  const added: SpanData[] = [];
  for (const response of responses) {
    if (!response || typeof response !== "object" || recorded.has(response)) continue;
    recorded.add(response);
    const span =
      scope.llmSpans.find((s) => {
        const id = responseIds.get(s);
        return id !== undefined && id === response.responseId;
      }) ?? unnamed.shift();
    const model = configuredModel(scope, runState as RunStateLike | undefined, response);
    if (span) {
      if (span.input_tokens === undefined && span.output_tokens === undefined) {
        fillUsage(span, response, model);
      }
      continue;
    }
    if (takeForeignSpan(foreign, response)) continue;
    const now = nowIso();
    const created: SpanData = {
      trace_id: trace.traceId,
      span_id: generateSpanId(),
      type: "llm",
      name: `${ADAPTER}.llm`,
      parent_span_id: scope.parentSpanId,
      started_at: now,
      ended_at: now,
      duration_ms: 0,
      status: "completed",
      metadata: { adapter: ADAPTER, usage_source: "run_result" },
    };
    fillUsage(created, response, model);
    added.push(created);
  }
  if (added.length === 0) return;
  // The result has no times. A lone call is bounded by its run; several are not separable.
  const only = added.length === 1 && responses.length === 1 ? added[0] : undefined;
  if (only) {
    only.started_at = scope.startedAt;
    only.duration_ms = Date.now() - scope.startMs;
  }
  trace.completedSpans.push(...added);
  warnOnce(
    "openai-agents-no-tracing",
    "OpenAI Agents tracing is off or not connected to Amund, so only the model, tokens and " +
      "cost of each model call are recorded. Message text, tool and handoff steps, per-call " +
      "timing and calls made by agents used as tools can be missing. Turn tracing on and use " +
      "wrapRunnerWithFullInstrumentation() to record them.",
  );
}

/** A run threw something that does not say which model calls came before it. */
export function warnUnreadableFailure(scope: RunScope): void {
  if (scope.llmSpans.length > 0) return;
  warnOnce(
    "openai-agents-failed-run",
    "an OpenAI Agents run failed with its tracing off, so the tokens and cost of any model " +
      "calls it made before the failure are not recorded.",
  );
}
