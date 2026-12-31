/**
 * The SDK says when it was an exception, not the developer, that set `false`.
 *
 * `success_source: "exception"` travels beside `success: false` only when the SDK set
 * that value itself. The value on the wire is the same as before the marker.
 */
import * as ai from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildRedactionConfig } from "../src/_internal/redaction";
import { getEngine, RedactingSpanExporter } from "../src/_internal/otel-provider";
import { markCrashed } from "../src/_internal/tracing";
import * as amund from "../src/index";
import {
  wrapClaudeAgentQuery,
  wrapClaudeAgentSDK,
  type ClaudeAgentQueryFn,
} from "../src/anthropic-agent-sdk/index";
import { wrapAnthropic } from "../src/anthropic/index";
import { wrapRunner, type RunnerLike } from "../src/openai-agents/index";
import { wrapOpenAI } from "../src/openai/index";
import { createTracedVercelAI } from "../src/vercel-ai/index";

class Boom extends Error {}

const CRASH = [false, "exception"];
const DECLARED_FAILURE = [false, undefined];

type Wire = { trace: Record<string, unknown> };

/** [success, success_source] of the last run. */
async function sent(): Promise<unknown[]> {
  await vi.waitFor(() => expect(amund._getLastTraceForTesting()).not.toBeNull());
  const { trace } = amund._getLastTraceForTesting() as Wire;
  return [trace.success, trace.success_source];
}

const boom = (): never => {
  throw new Boom("boom");
};
const asyncBoom = async (): Promise<never> => boom();

async function drain(it: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of it) void _;
}

beforeEach(() => {
  amund._resetForTesting();
  amund.init({ apiKey: "av_x", endpoint: "http://127.0.0.1:1/api/v1/traces/batch" }); // pragma: allowlist secret
});

afterEach(() => {
  amund._resetForTesting();
});

describe("run()", () => {
  // @spec: OVE-31
  it("marks a sync, async and runTraced throw as a crash", async () => {
    expect(() => amund.run({ agentName: "a" }, boom)).toThrow(Boom);
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    await expect(amund.run({ agentName: "a" }, asyncBoom)).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    await expect(amund.runTraced({ agentName: "a" }, asyncBoom)).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);
  });

  it("marks an aborted run and a generator that throws as crashes", async () => {
    const abort = AbortSignal.abort();
    await expect(
      amund.runTraced({ agentName: "a" }, async () => abort.throwIfAborted()),
    ).rejects.toThrow();
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    async function* gen(): AsyncGenerator<number> {
      yield 1;
      boom();
    }
    await expect(amund.runTraced({ agentName: "a" }, () => drain(gen()))).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);
  });

  it.each([true, false])("keeps a declared %s when the run then throws", async (value) => {
    expect(() =>
      amund.run({ agentName: "a" }, (r) => {
        r.setOutcome(value);
        boom();
      }),
    ).toThrow(Boom);
    expect(await sent()).toEqual([value, undefined]);

    amund._resetForTesting();
    expect(() =>
      amund.run({ agentName: "a" }, () => {
        amund.setOutcome(value);
        boom();
      }),
    ).toThrow(Boom);
    expect(await sent()).toEqual([value, undefined]);
  });

  it("treats setError as the developer's word even if the run then throws", async () => {
    expect(() =>
      amund.run({ agentName: "a" }, (r) => {
        r.setError("refused");
        boom();
      }),
    ).toThrow(Boom);
    expect(await sent()).toEqual(DECLARED_FAILURE);
  });

  it("sends no marker for a declared failure, a clean exit or a caught error", async () => {
    amund.run({ agentName: "a" }, (r) => r.setOutcome(false));
    expect(await sent()).toEqual(DECLARED_FAILURE);

    amund._resetForTesting();
    amund.run({ agentName: "a" }, () => {
      try {
        boom();
      } catch {
        /* handled */
      }
    });
    expect(await sent()).toEqual([undefined, undefined]);
  });

  it("puts the marker on the exported root span", async () => {
    const engine = getEngine();
    engine.configure({
      endpoint: "http://127.0.0.1:1/api/v1/otlp/v1/traces",
      apiKey: "av_test", // pragma: allowlist secret
      sampleRate: 1.0,
      scheduleDelayMillis: 50,
      maxQueueSize: 4096,
      maxExportBatchSize: 512,
      maxFieldBytes: 65536,
      timeoutMillis: 1000,
      redactionConfig: buildRedactionConfig({ enabled: true }),
      captureForTests: true,
    } as never);
    const root = async (name: string) => {
      await engine.flush();
      return engine.recorder!.spans.find((s) => s.name === name)!.attributes;
    };
    expect(() => amund.run({ agentName: "crashed" }, boom)).toThrow(Boom);
    amund.run({ agentName: "declared" }, (r) => r.setOutcome(false));

    const crashed = await root("crashed");
    expect(crashed["amund.outcome.success"]).toBe(false);
    expect(crashed["amund.success_source"]).toBe("exception");
    const declared = await root("declared");
    expect(declared["amund.outcome.success"]).toBe(false);
    expect(declared).not.toHaveProperty("amund.success_source");
    engine.resetForTesting();
  });
});

describe("framework wrappers", () => {
  // @spec: OVE-31
  it("openai and anthropic clients", async () => {
    const openai = wrapOpenAI({ chat: { completions: { create: asyncBoom } } } as never) as {
      chat: { completions: { create(a: unknown): Promise<unknown> } };
    };
    await expect(openai.chat.completions.create({ model: "m", messages: [] })).rejects.toThrow(
      Boom,
    );
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    const anthropic = wrapAnthropic({ messages: { create: asyncBoom } } as never) as {
      messages: { create(a: unknown): Promise<unknown> };
    };
    await expect(anthropic.messages.create({ model: "m", messages: [] })).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);
  });

  it("openai agents runner", async () => {
    await expect(
      wrapRunner({ run: asyncBoom as RunnerLike["run"] }).run({ name: "a", model: "m" }, "hi"),
    ).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);
  });

  it("claude agent sdk, both entry points", async () => {
    async function* failing(): AsyncGenerator<unknown> {
      yield { type: "message_start", message: { id: "msg_0" } };
      boom();
    }
    await expect(
      drain(wrapClaudeAgentQuery(failing as unknown as ClaudeAgentQueryFn)({ prompt: "hi" })),
    ).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    const client = wrapClaudeAgentSDK({ query: failing } as never) as {
      query(p: string): AsyncIterable<unknown>;
    };
    await expect(drain(client.query("hi"))).rejects.toThrow(Boom);
    expect(await sent()).toEqual(CRASH);
  });

  it("vercel ai: generateText, and a stream that fails after it started", async () => {
    const traced = await createTracedVercelAI({ aiModule: ai });
    const model = new MockLanguageModelV4({ doGenerate: asyncBoom, doStream: asyncBoom });
    await expect(
      traced.generateText({ model, prompt: "hi", maxRetries: 0 }) as Promise<unknown>,
    ).rejects.toThrow();
    expect(await sent()).toEqual(CRASH);

    amund._resetForTesting();
    const result = traced.streamText({
      model,
      prompt: "hi",
      maxRetries: 0,
      onError: () => {},
    }) as { textStream: AsyncIterable<string> };
    await drain(result.textStream).catch(() => {});
    expect(await sent()).toEqual(CRASH);
  });
});

describe("the marker", () => {
  // @spec: OVE-31
  it("gives way to a failure the developer declares after the crash", async () => {
    const declare: ((run: amund.RunHandle) => void)[] = [
      (run) => run.setOutcome(false, "declined"),
      (run) => run.setError("declined"),
      () => amund.setOutcome(false, "declined"),
    ];
    for (const declareFailure of declare) {
      amund.run({ agentName: "a" }, (run) => {
        markCrashed(run._state);
        declareFailure(run);
      });
      expect(await sent()).toEqual(DECLARED_FAILURE);
    }
  });

  // @spec: OVE-31
  it("is never rewritten by a customer redaction pattern", () => {
    const span = { name: "s", attributes: { "amund.success_source": "exception" } };
    const inner = { export: () => undefined, shutdown: () => Promise.resolve() };
    const config = buildRedactionConfig({ extraPatterns: ["\\b[a-z0-9]{8,}\\b"] });
    new RedactingSpanExporter(inner as never, config).export([span] as never, () => undefined);
    expect(span.attributes["amund.success_source"]).toBe("exception");
  });
});
