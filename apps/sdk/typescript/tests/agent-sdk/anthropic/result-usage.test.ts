/**
 * The run total of a Claude Agent SDK query comes from its `result` message.
 *
 * Assistant messages carry the usage known when their content block finished, so
 * `output_tokens` is a partial count (often 1). The true totals are only on the result:
 * `modelUsage` (every model call, cumulative over the query), `usage` (main loop, this
 * turn) and `total_cost_usd`. Field names follow `sdk.d.ts` of 0.3.223.
 */

import { beforeEach, describe, expect, it } from "vitest";

import { wrapClaudeAgentQuery } from "../../../src/anthropic-agent-sdk/query-wrapper";
import type { ClaudeAgentQueryFn } from "../../../src/anthropic-agent-sdk/query-wrapper";
import { wrapClaudeAgentSDKWithFullInstrumentation } from "../../../src/anthropic-agent-sdk";
import type { SDKMessageLike } from "../../../src/anthropic-agent-sdk/types";
import type { SpanData } from "../../../src/_internal/spans";
import { _resetForTesting, getLastTrace, runAsync } from "../../../src/_internal/tracing";

const HAIKU = "claude-haiku-4-5-20251001";
const SONNET = "claude-sonnet-4-5-20250929";

type Usage = { in?: number; out?: number; read?: number; write?: number };
const apiUsage = (u: Usage) => ({
  input_tokens: u.in ?? 0,
  output_tokens: u.out ?? 0,
  cache_read_input_tokens: u.read ?? 0,
  cache_creation_input_tokens: u.write ?? 0,
});
const modelUsage = (u: Usage & { cost: number; canonicalModel?: string }) => ({
  inputTokens: u.in ?? 0,
  outputTokens: u.out ?? 0,
  cacheReadInputTokens: u.read ?? 0,
  cacheCreationInputTokens: u.write ?? 0,
  webSearchRequests: 0,
  costUSD: u.cost,
  contextWindow: 200000,
  maxOutputTokens: 32000,
  ...(u.canonicalModel ? { canonicalModel: u.canonicalModel } : {}),
});

function assistant(
  id: string,
  u: Usage,
  opts: { model?: string; parent?: string; text?: string } = {},
): SDKMessageLike {
  return {
    type: "assistant",
    parent_tool_use_id: opts.parent ?? null,
    message: {
      id,
      model: opts.model ?? HAIKU,
      content: [{ type: "text", text: opts.text ?? id }],
      usage: apiUsage(u),
    },
  } as unknown as SDKMessageLike;
}

function result(fields: Record<string, unknown>): SDKMessageLike {
  return { type: "result", subtype: "success", is_error: false, ...fields } as SDKMessageLike;
}

async function llmSpans(messages: SDKMessageLike[], throwAtEnd = false): Promise<SpanData[]> {
  async function* gen(): AsyncGenerator<SDKMessageLike> {
    yield* messages;
    if (throwAtEnd) throw new Error("aborted");
  }
  const query = (() => gen()) as unknown as ClaudeAgentQueryFn;
  const seen: SDKMessageLike[] = [];
  try {
    for await (const m of wrapClaudeAgentQuery(query)({ prompt: "hi" })) seen.push(m);
  } catch (err) {
    if (!throwAtEnd) throw err;
  }
  expect(seen).toEqual(messages);
  await new Promise((r) => setTimeout(r, 0));
  return (getLastTrace()!.spans as SpanData[]).filter((s) => s.type === "llm");
}

const sum = (spans: SpanData[], key: "input_tokens" | "output_tokens" | "cost_usd") =>
  spans.reduce((a, s) => a + (s[key] ?? 0), 0);

beforeEach(() => _resetForTesting());

describe("Claude Agent SDK: run totals come from the result message", () => {
  it("uses the result's output tokens and cost, not the partial count", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 1 }),
      result({
        total_cost_usd: 0.0035,
        usage: apiUsage({ in: 1000, out: 500 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 1000, out: 500, cost: 0.0035 }) },
      }),
    ]);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ input_tokens: 1000, output_tokens: 500, total_tokens: 1500 });
    expect(spans[0]!.cost_usd).toBeCloseTo(0.0035, 9);
  });

  it("works through the client wrapper too", async () => {
    const client = {
      async *query() {
        yield assistant("m1", { in: 1000, out: 1 });
        yield result({
          total_cost_usd: 0.0035,
          usage: apiUsage({ in: 1000, out: 500 }),
          modelUsage: { [HAIKU]: modelUsage({ in: 1000, out: 500, cost: 0.0035 }) },
        });
      },
    };
    await runAsync({ agentName: "app" }, async () => {
      const stream = wrapClaudeAgentSDKWithFullInstrumentation(client).client.query();
      while (!(await stream.next()).done);
    });
    const spans = (getLastTrace()!.spans as SpanData[]).filter((s) => s.type === "llm");
    expect(spans).toHaveLength(1);
    expect(spans[0]!.output_tokens).toBe(500);
    expect(spans[0]!.cost_usd).toBeCloseTo(0.0035, 9);
  });

  it("counts a message once when other messages arrive between its content blocks", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 1 }, { text: "a" }),
      { type: "stream_event", event: { type: "content_block_stop" } } as SDKMessageLike,
      assistant("m1", { in: 1000, out: 1 }, { text: "b" }),
      result({
        total_cost_usd: 0.0035,
        usage: apiUsage({ in: 1000, out: 500 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 1000, out: 500, cost: 0.0035 }) },
      }),
    ]);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ input_tokens: 1000, output_tokens: 500 });
    expect((spans[0]!.output_data as { content: string }).content).toMatch(/a[\s\S]*b/);
  });

  it("matches the totals over several turns with cache tokens", async () => {
    // 1h cache writes cost more than the pricing table's rate; Claude's own cost wins.
    const spans = await llmSpans([
      assistant("m1", { in: 10, out: 1, write: 5000 }),
      { type: "user", message: { content: [] } } as unknown as SDKMessageLike,
      assistant("m2", { in: 20, out: 1, read: 5000 }),
      result({
        total_cost_usd: 0.0125,
        usage: apiUsage({ in: 30, out: 400, read: 5000, write: 5000 }),
        modelUsage: {
          [HAIKU]: modelUsage({ in: 30, out: 400, read: 5000, write: 5000, cost: 0.0125 }),
        },
      }),
    ]);
    expect(spans).toHaveLength(2);
    expect(sum(spans, "input_tokens")).toBe(10030);
    expect(sum(spans, "output_tokens")).toBe(400);
    expect(sum(spans, "cost_usd")).toBeCloseTo(0.0125, 9);
    expect(spans[0]).toMatchObject({ input_tokens: 5010, cache_write_tokens: 5000 });
    expect(spans[1]).toMatchObject({ input_tokens: 5020, cached_input_tokens: 5000 });
  });

  it("keeps models, subagents and calls never streamed apart", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 100, out: 1 }, { model: SONNET }),
      assistant("s1", { in: 50, out: 1 }, { model: SONNET, parent: "toolu_1" }),
      assistant("m2", { in: 200, out: 1 }, { model: SONNET }),
      result({
        total_cost_usd: 0.02,
        usage: apiUsage({ in: 300, out: 70 }),
        modelUsage: {
          [`${SONNET}[1m]`]: modelUsage({ in: 350, out: 100, cost: 0.015 }),
          [HAIKU]: modelUsage({ in: 900, out: 30, cost: 0.005 }), // e.g. compaction
        },
      }),
    ]);
    const sonnet = spans.filter((s) => s.model === SONNET);
    const haiku = spans.filter((s) => s.model === HAIKU);
    expect(sonnet).toHaveLength(3);
    expect(sum(sonnet, "output_tokens")).toBe(100);
    expect(sum(sonnet, "cost_usd")).toBeCloseTo(0.015, 9);
    expect(haiku).toHaveLength(1);
    expect(haiku[0]).toMatchObject({ input_tokens: 900, output_tokens: 30 });
    expect(haiku[0]!.metadata?.usage_source).toBe("result_message");
    expect(sum(spans, "cost_usd")).toBeCloseTo(0.02, 9);
  });

  it("does not add cumulative results together in a multi-turn session", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 100, out: 1 }),
      result({
        total_cost_usd: 0.001,
        usage: apiUsage({ in: 100, out: 50 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 100, out: 50, cost: 0.001 }) },
      }),
      assistant("m2", { in: 200, out: 1 }),
      result({
        total_cost_usd: 0.003,
        usage: apiUsage({ in: 200, out: 60 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 300, out: 110, cost: 0.003 }) },
      }),
      // `/clear` restarts the running total.
      assistant("m3", { in: 40, out: 1 }),
      result({
        total_cost_usd: 0.0005,
        usage: apiUsage({ in: 40, out: 7 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 40, out: 7, cost: 0.0005 }) },
      }),
    ]);
    expect(spans.map((s) => s.output_tokens)).toEqual([50, 60, 7]);
    expect(spans.map((s) => Number(s.cost_usd!.toFixed(9)))).toEqual([0.001, 0.002, 0.0005]);
  });

  it("reads a result with an error subtype", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 1 }),
      result({
        subtype: "error_max_turns",
        is_error: true,
        total_cost_usd: 0.0035,
        usage: apiUsage({ in: 1000, out: 500 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 1000, out: 500, cost: 0.0035 }) },
      }),
    ]);
    expect(spans[0]!.output_tokens).toBe(500);
  });

  it("keeps what was streamed when a crash result carries zeros", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 9 }),
      result({
        subtype: "error_during_execution",
        is_error: true,
        total_cost_usd: 0,
        usage: apiUsage({}),
        modelUsage: {},
      }),
    ]);
    expect(spans[0]).toMatchObject({ input_tokens: 1000, output_tokens: 9 });
    expect(spans[0]!.cost_usd).toBeGreaterThan(0);
  });

  it("keeps what was streamed when the query aborts before a result", async () => {
    const spans = await llmSpans([assistant("m1", { in: 1000, out: 9 })], true);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ input_tokens: 1000, output_tokens: 9 });
  });

  it("falls back to usage and total_cost_usd without modelUsage", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 400, out: 1 }),
      assistant("m2", { in: 600, out: 1 }),
      result({ total_cost_usd: 0.0035, usage: apiUsage({ in: 1000, out: 500 }) }),
    ]);
    expect(spans).toHaveLength(2);
    expect(sum(spans, "input_tokens")).toBe(1000);
    expect(sum(spans, "output_tokens")).toBe(500);
    expect(sum(spans, "cost_usd")).toBeCloseTo(0.0035, 9);
  });

  it("never exceeds the result's totals", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 700, out: 40 }),
      assistant("m2", { in: 700, out: 40 }),
      result({
        total_cost_usd: 0.001,
        usage: apiUsage({ in: 700, out: 40 }),
        modelUsage: { [HAIKU]: modelUsage({ in: 700, out: 40, cost: 0.001 }) },
      }),
    ]);
    expect(sum(spans, "input_tokens")).toBe(700);
    expect(sum(spans, "output_tokens")).toBe(40);
    expect(sum(spans, "cost_usd")).toBeCloseTo(0.001, 9);
  });

  it("prices a model the pricing table does not know from the result", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 1 }, { model: "my-gateway-model" }),
      result({
        total_cost_usd: 0.01,
        usage: apiUsage({ in: 1000, out: 500 }),
        modelUsage: { "gateway/alias": modelUsage({ in: 1000, out: 500, cost: 0.01 }) },
      }),
    ]);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ output_tokens: 500, cost_usd: 0.01 });
  });

  it("ignores a malformed result", async () => {
    const spans = await llmSpans([
      assistant("m1", { in: 1000, out: 9 }),
      result({ total_cost_usd: "x", usage: null, modelUsage: { [HAIKU]: null } }),
    ]);
    expect(spans[0]).toMatchObject({ input_tokens: 1000, output_tokens: 9 });
  });
});
