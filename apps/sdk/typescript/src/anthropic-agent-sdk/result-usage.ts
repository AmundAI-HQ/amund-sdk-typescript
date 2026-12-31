/**
 * Bring a query's `llm` spans in line with its `result` message.
 *
 * The usage on an assistant message is what was known when one of its content blocks
 * finished: input and cache tokens are right, `output_tokens` is a partial count (often 1).
 * The true totals are only on the `result` message:
 *
 *   - `modelUsage`: per model, every call of the query (main loop, subagents, compaction).
 *     Cumulative over a streaming-input session, so each result is read as the difference
 *     from the one before. `/clear` restarts the running total.
 *   - `usage`: the main loop's calls of this turn only.
 *   - `total_cost_usd`: Claude's own estimate, cumulative like `modelUsage`.
 *
 * After a result, the spans recorded since the previous one add up to exactly its tokens and
 * cost. Tokens that no recorded call can explain (a call that was never streamed) become one
 * extra span per model, marked `usage_source: "result_message"`. Claude does not report
 * output per call, so missing output goes on the last call it can belong to.
 */

import { emitLlmSpan } from "../_agent-sdk-common/span-emitter";
import { calculateCost } from "../_internal/pricing";
import type { SpanData } from "../_internal/spans";

/** `input` excludes cache tokens, as in the Messages API. */
interface Counts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

interface ModelTotal extends Counts {
  cost: number;
  canonicalModel?: string;
}

interface RecordedCall {
  span: SpanData;
  isSubagent: boolean;
}

const FIELDS = ["input", "cacheRead", "cacheWrite", "output"] as const;

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function hasTokens(c: Counts): boolean {
  return FIELDS.some((f) => c[f] > 0);
}

function readUsage(raw: unknown): Counts | undefined {
  const u = (raw ?? {}) as Record<string, unknown>;
  const counts = {
    input: num(u.input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    output: num(u.output_tokens),
  };
  return hasTokens(counts) ? counts : undefined;
}

/** Undefined when absent (older SDKs) or zeroed (crash and startup-error results). */
function readModelUsage(raw: unknown): Map<string, ModelTotal> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const totals = new Map<string, ModelTotal>();
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    const u = (value ?? {}) as Record<string, unknown>;
    const total: ModelTotal = {
      input: num(u.inputTokens),
      cacheRead: num(u.cacheReadInputTokens),
      cacheWrite: num(u.cacheCreationInputTokens),
      output: num(u.outputTokens),
      cost: num(u.costUSD),
      canonicalModel: typeof u.canonicalModel === "string" ? u.canonicalModel : undefined,
    };
    if (hasTokens(total)) totals.set(model, total);
  }
  return totals.size > 0 ? totals : undefined;
}

/** `claude-opus-4-6[1m]` is billed under its own key but served as `claude-opus-4-6`. */
function baseModel(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

function sameModel(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const undated = (m: string): string => baseModel(m).replace(/-\d{8}$/, "");
  return undated(a) === undated(b);
}

function countsOf(span: SpanData): Counts {
  const cacheRead = span.cached_input_tokens ?? 0;
  const cacheWrite = span.cache_write_tokens ?? 0;
  return {
    input: Math.max(0, (span.input_tokens ?? 0) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: span.output_tokens ?? 0,
  };
}

function setCounts(span: SpanData, c: Counts): void {
  span.input_tokens = c.input + c.cacheRead + c.cacheWrite;
  span.output_tokens = c.output;
  span.total_tokens = span.input_tokens + c.output;
  if (c.cacheRead > 0 || span.cached_input_tokens !== undefined) {
    span.cached_input_tokens = c.cacheRead;
  }
  if (c.cacheWrite > 0 || span.cache_write_tokens !== undefined) {
    span.cache_write_tokens = c.cacheWrite;
  }
  span.cost_usd = calculateCost({
    inputTokens: span.input_tokens,
    outputTokens: c.output,
    model: span.model ?? "",
    cachedInputTokens: c.cacheRead,
    cacheWriteTokens: c.cacheWrite,
  });
}

function sumOf(spans: SpanData[], field: keyof Counts): number {
  return spans.reduce((total, span) => total + countsOf(span)[field], 0);
}

function addOutput(span: SpanData, tokens: number): void {
  const counts = countsOf(span);
  setCounts(span, { ...counts, output: counts.output + tokens });
}

/** Make `spans` add up to `target`, adding a span for `model` when a call is missing. */
function settleTokens(spans: SpanData[], target: Counts, model: string | undefined): void {
  const missing: Counts = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const field of FIELDS) {
    let diff = target[field] - sumOf(spans, field);
    if (diff > 0) missing[field] = diff;
    for (let i = spans.length - 1; diff < 0 && i >= 0; i--) {
      const span = spans[i] as SpanData;
      const counts = countsOf(span);
      const cut = Math.min(counts[field], -diff);
      if (cut > 0) setCounts(span, { ...counts, [field]: counts[field] - cut });
      diff += cut;
    }
  }
  if (!hasTokens(missing)) return;
  const last = spans[spans.length - 1];
  // Streamed input counts are exact, so missing input means a call we never saw.
  if (last && missing.input + missing.cacheRead + missing.cacheWrite === 0) {
    addOutput(last, missing.output);
    return;
  }
  if (!model) return;
  const handle = emitLlmSpan({
    adapter: "anthropic-agent-sdk",
    model: baseModel(model),
    attributes: { usage_source: "result_message" },
  });
  if (!handle) return;
  setCounts(handle.span, missing);
  handle.end();
  spans.push(handle.span);
}

/** Share `cost` over `spans` by their estimated cost, or by tokens when none is priced. */
function settleCost(spans: SpanData[], cost: number): void {
  let weights = spans.map((s) => s.cost_usd ?? 0);
  if (!weights.some((w) => w > 0)) weights = spans.map((s) => s.total_tokens ?? 0);
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return;
  spans.forEach((span, i) => {
    span.cost_usd = ((weights[i] as number) * cost) / total;
  });
}

/** One per query. `record` each `llm` span, then `applyResult` on every `result` message. */
export class ResultUsageReconciler {
  /** Calls no result has covered yet. */
  private calls: RecordedCall[] = [];
  private previousModels = new Map<string, ModelTotal>();
  private previousCost = 0;

  constructor(private readonly fallbackModel?: string) {}

  record(span: SpanData, isSubagent: boolean): void {
    this.calls.push({ span, isSubagent });
  }

  /** True when the result covered the calls recorded so far. */
  applyResult(event: Record<string, unknown>): boolean {
    const usage = readUsage(event.usage);
    const models = readModelUsage(event.modelUsage);
    const runningCost = num(event.total_cost_usd);
    if (!usage && !models && runningCost === 0) return false;

    // A lower running total means it restarted.
    const cost = runningCost >= this.previousCost ? runningCost - this.previousCost : runningCost;
    if (runningCost > 0) this.previousCost = runningCost;

    if (models) this.applyModelUsage(models, usage, runningCost > 0 ? cost : undefined);
    else this.applyMainLoopUsage(usage, runningCost > 0 ? cost : undefined);
    this.calls = [];
    return true;
  }

  private applyModelUsage(
    models: Map<string, ModelTotal>,
    usage: Counts | undefined,
    cost: number | undefined,
  ): void {
    const restarted = [...this.previousModels].some(([model, before]) => {
      const now = models.get(model);
      return !now || FIELDS.some((f) => now[f] < before[f]);
    });
    const previous = restarted ? new Map<string, ModelTotal>() : this.previousModels;
    this.previousModels = models;

    const groups = [...models].map(([model, total]) => {
      const before = previous.get(model);
      const target = { ...total };
      if (before) {
        for (const f of [...FIELDS, "cost"] as const) {
          target[f] = Math.max(0, target[f] - before[f]);
        }
      }
      return { model, target, spans: [] as SpanData[] };
    });
    // A call under a name the result does not use still belongs to one of its totals.
    const strays: SpanData[] = [];
    for (const { span } of this.calls) {
      const group =
        groups.find((g) => g.model === span.model) ??
        groups.find(
          (g) => sameModel(g.model, span.model) || sameModel(g.target.canonicalModel, span.model),
        );
      (group ? group.spans : strays).push(span);
    }
    if (strays.length > 0) {
      (groups.find((g) => g.spans.length === 0) ?? groups[0])?.spans.push(...strays);
    }

    // `usage` says how much of the missing output is the main loop's.
    const main = this.calls.filter((c) => !c.isSubagent).map((c) => c.span);
    const lastMain = main[main.length - 1];
    const mainGroup = groups.find((g) => lastMain && g.spans.includes(lastMain));
    if (usage && lastMain && mainGroup) {
      const missing = Math.min(
        usage.output - sumOf(main, "output"),
        mainGroup.target.output - sumOf(mainGroup.spans, "output"),
      );
      if (missing > 0) addOutput(lastMain, missing);
    }

    for (const g of groups) settleTokens(g.spans, g.target, g.model);
    if ([...models.values()].some((m) => m.cost > 0)) {
      for (const g of groups) settleCost(g.spans, g.target.cost);
    } else if (cost !== undefined) {
      settleCost(
        groups.flatMap((g) => g.spans),
        cost,
      );
    }
  }

  /** Older SDKs without `modelUsage`: tokens for the main loop, cost for everything. */
  private applyMainLoopUsage(usage: Counts | undefined, cost: number | undefined): void {
    const main = this.calls.filter((c) => !c.isSubagent).map((c) => c.span);
    if (usage) settleTokens(main, usage, main[main.length - 1]?.model ?? this.fallbackModel);
    const subagents = this.calls.filter((c) => c.isSubagent).map((c) => c.span);
    if (cost !== undefined) settleCost([...main, ...subagents], cost);
  }
}
