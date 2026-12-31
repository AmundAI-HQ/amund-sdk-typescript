/**
 * A run of the real `@openai/agents` package that stops for a tool approval
 * (EVAL-SETTLE-09). Only the model is faked.
 */

import * as agents from "@openai/agents";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as amund from "../../../src/index";
import { getEngine, type OtelEngine } from "../../../src/_internal/otel-provider";
import { buildRedactionConfig } from "../../../src/_internal/redaction";
import {
  instrumentOpenAIAgents,
  uninstallOpenAIAgents,
  wrapRunner,
} from "../../../src/openai-agents";

agents.setTracingDisabled(true);

const usage = new agents.Usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 });
const say = (text: string) => ({
  usage,
  output: [
    {
      type: "message" as const,
      role: "assistant" as const,
      status: "completed" as const,
      content: [{ type: "output_text" as const, text }],
    },
  ],
});
const call = (name: string, args = "{}") => ({
  usage,
  output: [
    {
      type: "function_call" as const,
      callId: `call_${name}`,
      name,
      status: "completed" as const,
      arguments: args,
    },
  ],
});

/** Replies with `replies` in order, for both plain and streamed calls. */
function fakeModel(...replies: Array<ReturnType<typeof say> | ReturnType<typeof call>>) {
  const next = () => replies.shift() ?? say("done");
  return {
    getResponse: async () => next(),
    async *getStreamedResponse() {
      const r = next();
      yield {
        type: "response_done",
        response: {
          id: "r",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          output: r.output,
        },
      };
    },
  } as unknown as agents.Model;
}

const refundTool = agents.tool({
  name: "refund",
  description: "refund an order",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: true } as never,
  strict: false,
  needsApproval: true,
  execute: async () => "refunded",
});
const agentWith = (...replies: Parameters<typeof fakeModel>) =>
  new agents.Agent({ name: "refunds", model: fakeModel(...replies), tools: [refundTool] });

type AnyRunner = {
  run(agent: unknown, input: unknown, options?: unknown): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const wrapped = (): AnyRunner => wrapRunner(new agents.Runner() as never) as unknown as AnyRunner;

let engine: OtelEngine;

beforeEach(() => {
  amund._resetForTesting();
  delete process.env.AMUND_API_KEY;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  engine = getEngine();
  engine.configure({
    endpoint: "http://127.0.0.1:1/api/v1/otlp/v1/traces",
    apiKey: "av_test", // pragma: allowlist secret
    sampleRate: 1.0,
    scheduleDelayMillis: 60_000,
    maxQueueSize: 4096,
    maxExportBatchSize: 512,
    maxFieldBytes: 65536,
    timeoutMillis: 200,
    redactionConfig: buildRedactionConfig({ enabled: true }),
    captureForTests: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  amund._resetForTesting();
});

/** `[span name, run state]` for the roots and for every span that carries a state. */
async function states(): Promise<Array<[string, unknown]>> {
  await engine.flush();
  const spans: ReadableSpan[] = engine.recorder!.spans;
  return spans
    .filter((s) => s.attributes["amund.run.root"] === true || "amund.run.state" in s.attributes)
    .map((s) => [s.name, s.attributes["amund.run.state"]]);
}

describe("OpenAI Agents interruptions", () => {
  // @spec: EVAL-SETTLE-09
  it("marks a run that returns interruptions as ended_open, on its root", async () => {
    const result = await wrapped().run(agentWith(call("refund")), "refund me");
    expect(result.interruptions).toHaveLength(1);
    expect(await states()).toEqual([["refunds", "ended_open"]]);
  });

  // @spec: EVAL-SETTLE-09
  it("adds nothing to a run that finishes", async () => {
    await wrapped().run(agentWith(say("hi")), "hello");
    expect(await states()).toEqual([["refunds", undefined]]);
  });

  // @spec: EVAL-SETTLE-09
  it("clears the mark when the run is resumed and finishes inside the same trace", async () => {
    const agent = agentWith(call("refund"), say("done"), call("refund"), say("done"));
    const runner = wrapped();
    await amund.runTraced({ agentName: "app" }, async () => {
      const first = await runner.run(agent, "refund me");
      first.state.approve(first.interruptions[0]);
      const second = await runner.run(agent, first.state);
      expect(second.finalOutput).toBe("done");
    });
    // The state restored from storage is a different object.
    await amund.runTraced({ agentName: "restored" }, async () => {
      const first = await runner.run(agent, "refund me");
      const state = await agents.RunState.fromString(agent, first.state.toString());
      state.approve(state.getInterruptions()[0]!);
      expect((await runner.run(agent, state)).finalOutput).toBe("done");
    });
    expect(await states()).toEqual([
      ["app", undefined],
      ["restored", undefined],
    ]);
  });

  // @spec: EVAL-SETTLE-09
  it("keeps the mark when another run in the trace finishes", async () => {
    await amund.runTraced({ agentName: "app" }, async () => {
      await wrapped().run(agentWith(call("refund")), "refund me");
      await wrapped().run(agentWith(say("hi")), "hello");
    });
    expect(await states()).toEqual([["app", "ended_open"]]);
  });

  // @spec: EVAL-SETTLE-09
  it("lets a state the customer set win, and a failed run stay failed", async () => {
    await amund.runTraced({ agentName: "explicit" }, async () => {
      amund.markDone();
      await wrapped().run(agentWith(call("refund")), "refund me");
    });
    await amund
      .runTraced({ agentName: "failed" }, async () => {
        await wrapped().run(agentWith(call("refund")), "refund me");
        throw new Error("nope");
      })
      .catch(() => undefined);
    expect(await states()).toEqual([
      ["explicit", "done"],
      ["failed", undefined],
    ]);
  });

  // @spec: EVAL-SETTLE-09
  it("handles a streamed run, inside an open trace and in its own trace", async () => {
    await amund.runTraced({ agentName: "app" }, async () => {
      const r = await wrapped().run(agentWith(call("refund")), "refund me", { stream: true });
      await r.completed;
      expect(r.interruptions).toHaveLength(1);
    });
    expect(await states()).toEqual([["app", "ended_open"]]);

    engine.recorder!.clear();
    const own = await wrapped().run(agentWith(call("refund")), "refund me", { stream: true });
    await own.completed;
    // Its own trace stays open until the stream ends, so the root carries the state.
    expect(await states()).toEqual([["refunds", "ended_open"]]);
  });

  // @spec: EVAL-SETTLE-09
  it("reads only the outer run when an agent is used as a tool", async () => {
    const mod = { Runner: agents.Runner };
    expect(await instrumentOpenAIAgents({ openaiAgentsModule: mod })).toBe(true);
    try {
      const helper = agentWith(call("refund")).asTool({
        toolName: "helper",
        toolDescription: "helps",
        customOutputExtractor: () => "needs approval",
      });
      const outer = new agents.Agent({
        name: "outer",
        model: fakeModel(call("helper", '{"input":"x"}'), say("done")),
        tools: [helper],
      });
      await amund.runTraced({ agentName: "app" }, async () => {
        const runner = new agents.Runner();
        const first = await runner.run(outer, "go");
        expect(first.interruptions).toHaveLength(1);
        first.state.approve(first.interruptions[0]!);
        const second = await runner.run(outer, first.state);
        expect(second.finalOutput).toBe("done");
      });
      expect(await states()).toEqual([["app", undefined]]);
    } finally {
      uninstallOpenAIAgents(mod);
    }
  });
});
