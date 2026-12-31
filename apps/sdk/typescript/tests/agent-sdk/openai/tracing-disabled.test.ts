/**
 * The real `@openai/agents` package with its tracing turned off. Only the model is faked.
 *
 * Amund reads model calls from the package's tracing spans. With tracing off (the
 * OPENAI_AGENTS_DISABLE_TRACING variable, `setTracingDisabled`, or `tracingDisabled` on the
 * runner) there are none, so model and usage come from the run result, without any text.
 */

import * as agents from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AmundTraceProcessor,
  instrumentOpenAIAgents,
  uninstallOpenAIAgents,
  wrapRunner,
} from "../../../src/openai-agents";
import { _resetAttributionWarningsForTesting } from "../../../src/_internal/attribution";
import type { SpanData } from "../../../src/_internal/spans";
import { _resetForTesting, getLastTrace, runAsync } from "../../../src/_internal/tracing";

interface Reply {
  output: unknown[];
  model?: string;
  in?: number;
  out?: number;
  cached?: number;
  fail?: Error;
}

const say = (text: string, extra: Partial<Reply> = {}): Reply => ({
  output: [
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text }],
    },
  ],
  ...extra,
});
const call = (name: string, extra: Partial<Reply> = {}): Reply => ({
  output: [
    { type: "function_call", callId: `c_${name}`, name, status: "completed", arguments: "{}" },
  ],
  ...extra,
});

let responseCount = 0;

/** Mirrors `OpenAIResponsesModel`: a response span when traced, the payload as providerData. */
function fakeModel(...replies: Reply[]): agents.Model {
  const next = (): Reply => {
    const reply = replies.shift() ?? say("done");
    if (reply.fail) throw reply.fail;
    return reply;
  };
  const usageOf = (r: Reply) => ({
    inputTokens: r.in ?? 1000,
    outputTokens: r.out ?? 500,
    totalTokens: (r.in ?? 1000) + (r.out ?? 500),
    inputTokensDetails: { cached_tokens: r.cached ?? 0 },
  });
  return {
    async getResponse(request: agents.ModelRequest) {
      const id = `resp_${++responseCount}`;
      return agents.withResponseSpan(async (span) => {
        const reply = next();
        if (request.tracing) span.spanData.response_id = id;
        return {
          usage: new agents.Usage(usageOf(reply)),
          output: reply.output,
          responseId: id,
          providerData: { model: reply.model ?? "gpt-4o-2024-08-06" },
        };
      });
    },
    async *getStreamedResponse() {
      const reply = next();
      yield {
        type: "response_done",
        response: { id: `resp_${++responseCount}`, usage: usageOf(reply), output: reply.output },
      };
    },
  } as unknown as agents.Model;
}

/** A provider that serves `replies` whatever model name an agent asks for. */
const providerOf = (...replies: Reply[]): agents.ModelProvider => {
  const model = fakeModel(...replies);
  return { getModel: async () => model };
};

const lookup = (execute: () => string = () => "SECRET tool output") =>
  agents.tool({
    name: "lookup",
    description: "look up",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: true,
    } as never,
    strict: false,
    execute: async () => execute(),
  });

type AnyRunner = {
  run(agent: unknown, input: unknown, options?: unknown): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const wrapped = (config: Record<string, unknown> = {}): AnyRunner =>
  wrapRunner(new agents.Runner(config as never) as never) as unknown as AnyRunner;

const llm = (): SpanData[] =>
  ((getLastTrace()?.spans ?? []) as SpanData[]).filter((s) => s.type === "llm");

let warn: ReturnType<typeof vi.spyOn>;
let processor: AmundTraceProcessor;

beforeEach(() => {
  _resetForTesting();
  _resetAttributionWarningsForTesting();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  processor = new AmundTraceProcessor();
  agents.setTraceProcessors([processor as never]);
  agents.setTracingDisabled(true);
});

afterEach(() => {
  agents.setTracingDisabled(true);
  vi.restoreAllMocks();
});

describe("OpenAI Agents with tracing turned off", () => {
  it("records model, tokens and cost, warns once, and keeps text out", async () => {
    const agent = new agents.Agent({
      name: "helper",
      instructions: "SECRET instructions",
      model: fakeModel(say("SECRET reply", { cached: 200 })),
    });
    const result = await wrapped().run(agent, "SECRET prompt");
    expect(result.finalOutput).toBe("SECRET reply");

    expect(llm()).toHaveLength(1);
    expect(llm()[0]).toMatchObject({
      model: "gpt-4o-2024-08-06",
      input_tokens: 1000,
      output_tokens: 500,
      total_tokens: 1500,
      cached_input_tokens: 200,
    });
    // gpt-4o: 800 * 2.50 + 200 * 1.25 + 500 * 10.00 per million.
    expect(llm()[0]!.cost_usd).toBeCloseTo(0.00725, 9);
    expect(JSON.stringify(getLastTrace())).not.toContain("SECRET");

    await wrapped().run(
      new agents.Agent({ name: "helper", model: fakeModel(say("again")) }),
      "again",
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/^amund: .*tracing/);
  });

  it("does the same when only the runner turns tracing off", async () => {
    agents.setTracingDisabled(false);
    // Like the real models, the fake still opens a response span, without id or usage.
    const agent = new agents.Agent({
      name: "helper",
      model: fakeModel(call("lookup", { in: 10, out: 5 }), say("SECRET", { in: 20, out: 6 })),
      tools: [lookup(() => "ok")],
    });
    await wrapped({ tracingDisabled: true }).run(agent, "x");
    expect(llm().map((s) => [s.model, s.input_tokens, s.output_tokens])).toEqual([
      ["gpt-4o-2024-08-06", 10, 5],
      ["gpt-4o-2024-08-06", 20, 6],
    ]);
    expect(JSON.stringify(llm())).not.toContain("SECRET");
  });

  it("does not count twice when tracing is on", async () => {
    agents.setTracingDisabled(false);
    const agent = new agents.Agent({
      name: "helper",
      model: fakeModel(call("lookup"), say("done")),
      tools: [lookup()],
    });
    const runner = wrapRunner(new agents.Runner() as never, {
      onRunResult: (r, model) => processor.enrichFromRunResult(r.rawResponses as never, model),
    }) as unknown as AnyRunner;
    await runner.run(agent, "x");
    expect(llm()).toHaveLength(2);
    expect(llm().reduce((n, s) => n + (s.input_tokens ?? 0), 0)).toBe(2000);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not count a call the OpenAI adapter already recorded", async () => {
    const { wrapOpenAI } = await import("../../../src/openai");
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async () => ({
            id: "chatcmpl_1",
            model: "gpt-4o",
            choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          }),
        },
      },
    } as never) as never;
    const model = new agents.OpenAIChatCompletionsModel(client, "gpt-4o");
    await wrapped().run(new agents.Agent({ name: "a", model }), "x");
    expect(llm()).toHaveLength(1);
    expect(llm()[0]).toMatchObject({ input_tokens: 12, output_tokens: 3 });
  });

  it("prices each agent of a handoff with its own model", async () => {
    const provider = providerOf(
      call("transfer_to_billing", { model: "gpt-4o", in: 100, out: 10 }),
      say("done", { model: "gpt-4o-mini", in: 200, out: 20 }),
    );
    const billing = new agents.Agent({ name: "billing", model: "gpt-4o-mini" });
    const triage = new agents.Agent({ name: "triage", model: "gpt-4o", handoffs: [billing] });
    await wrapped({ modelProvider: provider }).run(triage, "x");
    expect(llm().map((s) => [s.model, s.input_tokens, s.output_tokens])).toEqual([
      ["gpt-4o", 100, 10],
      ["gpt-4o-mini", 200, 20],
    ]);
  });

  it("handles a streamed run, whose result names no model", async () => {
    const provider = providerOf(
      call("transfer_to_billing", { in: 100, out: 10 }),
      say("done", { in: 200, out: 20 }),
    );
    const billing = new agents.Agent({ name: "billing", model: "gpt-4o-mini" });
    const triage = new agents.Agent({ name: "triage", model: "gpt-4o", handoffs: [billing] });
    const result = await wrapped({ modelProvider: provider }).run(triage, "x", { stream: true });
    await result.completed;
    expect(llm().map((s) => [s.model, s.input_tokens, s.output_tokens])).toEqual([
      ["gpt-4o", 100, 10],
      ["gpt-4o-mini", 200, 20],
    ]);
    expect(llm().every((s) => (s.cost_usd ?? 0) > 0)).toBe(true);
  });

  it.each([
    ["on", false, {}],
    ["off", true, {}],
    ["off on the runner", false, { tracingDisabled: true }],
  ])("streams the SDK's default model through its Responses model, tracing %s", async (...c) => {
    const [, disabled, config] = c;
    agents.setTracingDisabled(disabled);
    const response = {
      id: "resp_real",
      model: "gpt-4.1-2025-04-14",
      output: [
        {
          id: "msg_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "hi", annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 40,
        output_tokens: 8,
        total_tokens: 48,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 3 },
      },
    };
    const openAIClient = {
      responses: {
        create: async () =>
          (async function* () {
            yield { type: "response.completed", sequence_number: 1, response };
          })(),
      },
    };
    const modelProvider = new agents.OpenAIProvider({ openAIClient, useResponses: true } as never);
    const mod = { Runner: agents.Runner, getDefaultModel: agents.getDefaultModel };
    await instrumentOpenAIAgents({ openaiAgentsModule: mod });
    try {
      const runner = new agents.Runner({ modelProvider, ...config });
      const result = await runner.run(new agents.Agent({ name: "a" }), "x", { stream: true });
      await result.completed;
    } finally {
      uninstallOpenAIAgents(mod);
    }
    expect(llm()).toHaveLength(1);
    expect(llm()[0]).toMatchObject({
      model: "gpt-4.1",
      input_tokens: 40,
      output_tokens: 8,
      reasoning_tokens: 3,
    });
    expect(llm()[0]!.cost_usd).toBeGreaterThan(0);
  });

  it("closes the trace of a stream the caller stops reading", async () => {
    const agent = new agents.Agent({
      name: "helper",
      model: fakeModel(call("lookup"), say("done")),
      tools: [lookup()],
    });
    const result = await wrapped().run(agent, "x", { stream: true });
    const events = result[Symbol.asyncIterator]();
    await events.next();
    await events.return?.();
    await vi.waitFor(() => expect(getLastTrace()).not.toBeNull());
  });

  it("records the calls made before a run fails", async () => {
    const agent = new agents.Agent({
      name: "helper",
      model: fakeModel(call("lookup"), call("lookup")),
      tools: [lookup()],
    });
    await expect(wrapped().run(agent, "x", { maxTurns: 1 })).rejects.toThrow("Max turns");
    expect(llm()).toHaveLength(1);

    const stream = await wrapped().run(
      new agents.Agent({
        name: "helper",
        model: fakeModel(call("lookup"), say("", { fail: new Error("503") })),
        tools: [lookup()],
      }),
      "x",
      { stream: true },
    );
    await expect(stream.completed).rejects.toThrow("503");
    await vi.waitFor(() => expect(llm()).toHaveLength(1));
  });

  it("warns when a failed run does not say which calls it made", async () => {
    const boom = new Error("503");
    const agent = new agents.Agent({
      name: "helper",
      model: fakeModel(call("lookup"), say("", { fail: boom })),
      tools: [lookup()],
    });
    await expect(wrapped().run(agent, "x")).rejects.toBe(boom);
    expect(llm()).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("failed");
  });

  it("counts only the new calls of a resumed run", async () => {
    const approve = agents.tool({
      name: "refund",
      description: "refund",
      parameters: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: true,
      } as never,
      strict: false,
      needsApproval: true,
      execute: async () => "ok",
    });
    const agent = new agents.Agent({
      name: "refunds",
      model: fakeModel(call("refund", { in: 100 }), say("done", { in: 200 })),
      tools: [approve],
    });
    const runner = wrapped();
    await runAsync({ agentName: "app" }, async () => {
      const first = await runner.run(agent, "x");
      const state = await agents.RunState.fromString(agent, first.state.toString());
      state.approve(state.getInterruptions()[0]!);
      await runner.run(agent, state);
    });
    expect(llm().map((s) => s.input_tokens)).toEqual([100, 200]);
  });

  it("records an agent used as a tool once", async () => {
    const mod = { Runner: agents.Runner };
    expect(await instrumentOpenAIAgents({ openaiAgentsModule: mod })).toBe(true);
    try {
      const inner = new agents.Agent({ name: "inner", model: fakeModel(say("in", { in: 7 })) });
      const outer = new agents.Agent({
        name: "outer",
        model: fakeModel(
          {
            ...call("helper", { in: 100 }),
            output: [
              {
                type: "function_call",
                callId: "c1",
                name: "helper",
                status: "completed",
                arguments: '{"input":"x"}',
              },
            ],
          },
          say("done", { in: 200 }),
        ),
        tools: [inner.asTool({ toolName: "helper", toolDescription: "helps" })],
      });
      await new agents.Runner().run(outer, "x");
      expect(llm().map((s) => s.input_tokens)).toEqual([7, 100, 200]);
    } finally {
      uninstallOpenAIAgents(mod);
    }
  });
});
