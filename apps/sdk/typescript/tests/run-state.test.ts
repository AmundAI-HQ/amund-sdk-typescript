/**
 * Run state and the run-root marker, read from what the exporter receives
 * (EVAL-SETTLE-03, -09, -15).
 */

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { context, trace } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as amund from "../src/index";
import { _resetAttributionWarningsForTesting } from "../src/_internal/attribution";
import { getEngine, type OtelEngine } from "../src/_internal/otel-provider";
import { buildRedactionConfig } from "../src/_internal/redaction";
import { holdTraceOpen, setTransport } from "../src/_internal/tracing";
import { amundTracer } from "../src/vercel-ai/telemetry";

let engine: OtelEngine;
/** One entry per export call, so a test can tell what was sent together. */
let batches: ReadableSpan[][];
let warnings: string[];

const REMOTE = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const tick = (ms = 1): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  amund._resetForTesting();
  _resetAttributionWarningsForTesting();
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
  batches = [];
  const recorder = engine.recorder!;
  const record = recorder.export.bind(recorder);
  recorder.export = (spans, done) => {
    batches.push([...spans]);
    record(spans, done);
  };
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((m) => void warnings.push(String(m)));
  // No key on purpose: run() would otherwise replace the engine configured above.
  delete process.env.AMUND_API_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AMUND_LEGACY_TRANSPORT;
  setTransport(null);
  amund._resetForTesting();
});

async function exported(): Promise<ReadableSpan[]> {
  await engine.flush();
  return batches.flat();
}

const state = (s: ReadableSpan | undefined): unknown => s?.attributes["amund.run.state"];
const named = (spans: ReadableSpan[], name: string): ReadableSpan =>
  spans.find((s) => s.name === name)!;

/** The API's `is_root_span`: no parent, the 0x1 parent, a remote parent, or the marker. */
function serverRoots(spans: ReadableSpan[]): string[] {
  return spans
    .filter(
      (s) =>
        !s.parentSpanContext ||
        s.parentSpanContext.spanId === "0000000000000001" ||
        s.parentSpanContext.isRemote === true ||
        s.attributes["amund.run.root"] === true,
    )
    .map((s) => s.name);
}

describe("run root marker", () => {
  // @spec: EVAL-SETTLE-15
  it("marks the root span and nothing else, however deep the spans nest", async () => {
    amund.run("agent", () => {
      amund.span({ name: "sub-agent", type: "agent" }, () =>
        amund.span({ name: "inner", type: "agent" }, () =>
          amund.span({ name: "leaf", type: "tool" }, () => null),
        ),
      );
    });
    const spans = await exported();
    expect(spans).toHaveLength(4);
    expect(named(spans, "agent").attributes["amund.run.root"]).toBe(true);
    expect(spans.filter((s) => "amund.run.root" in s.attributes)).toHaveLength(1);
    // Children finish before their parents, so most are exported with a parent built by hand.
    expect(serverRoots(spans)).toEqual(["agent"]);
  });

  // @spec: EVAL-SETTLE-15
  it("does not make a span from live instrumentation (a database call) a second root", async () => {
    amund.run("agent", () => {
      engine.getTracer()!.startSpan("SELECT", {}, context.active()).end();
    });
    const spans = await exported();
    expect(named(spans, "SELECT").parentSpanContext?.isRemote).toBe(false);
    expect(serverRoots(spans)).toEqual(["agent"]);
  });

  // @spec: EVAL-SETTLE-15
  it("is absent when the run continues a remote trace, and present for a bad traceparent", async () => {
    amund.run({ agentName: "remote", incomingTraceparent: REMOTE }, () => null);
    amund.run({ agentName: "bad-header", incomingTraceparent: "nonsense" }, () => null);
    const spans = await exported();
    expect(named(spans, "remote").spanContext().traceId).toBe("a".repeat(32));
    expect(named(spans, "remote").attributes).not.toHaveProperty("amund.run.root");
    expect(named(spans, "bad-header").attributes["amund.run.root"]).toBe(true);
  });

  // @spec: EVAL-SETTLE-15
  it("gives a run nested in another run one root in its own trace", async () => {
    amund.run("outer", () => {
      amund.run("inner", () => amund.markDone());
    });
    const spans = await exported();
    const [outer, inner] = [named(spans, "outer"), named(spans, "inner")];
    expect(outer.spanContext().traceId).not.toBe(inner.spanContext().traceId);
    expect(serverRoots(spans).sort()).toEqual(["inner", "outer"]);
    expect(state(inner)).toBe("done");
    expect(state(outer)).toBeUndefined();
  });

  // @spec: EVAL-SETTLE-15
  it("marks record() and a parentless AI SDK telemetry span, not one inside a run", async () => {
    const tracer = amundTracer({ agentName: "ai" });
    tracer.startActiveSpan("ai.generateText", (parent) => {
      tracer.startSpan("ai.child").end();
      parent.end();
    });
    amund.run("agent", () => tracer.startSpan("ai.nested").end());
    const host = trace.setSpanContext(context.active(), {
      traceId: "c".repeat(32),
      spanId: "d".repeat(16),
      traceFlags: 1,
      isRemote: true,
    });
    tracer.startSpan("ai.remote", {}, host).end();
    const spans = await exported();
    const marked = spans.filter((s) => s.attributes["amund.run.root"] === true).map((s) => s.name);
    expect(marked.sort()).toEqual(["agent", "ai.generateText"]);
  });
});

describe("markWaiting", () => {
  // @spec: EVAL-SETTLE-03
  it("reaches the exporter while the run is still open, as a child of the root", async () => {
    let sentWhileOpen: ReadableSpan[] = [];
    await amund.runTraced(
      { agentName: "agent", threadId: "t-1", userId: "u-1", userMetadata: { plan: "pro" } },
      async () => {
        amund.setOutcome(true);
        amund.markWaiting("human");
        sentWhileOpen = batches.flat();
        await tick();
      },
    );
    expect(sentWhileOpen).toHaveLength(1);
    const marker = sentWhileOpen[0]!;
    expect(marker.attributes).toMatchObject({
      "amund.run.state": "waiting",
      "amund.run.state_reason": "human",
      "amund.span_type": "custom",
      // This span may create the trace row, and later spans do not fill these in.
      "amund.agent": "agent",
      "amund.thread_id": "t-1",
      "amund.user_id": "u-1",
      "amund.user_metadata": '{"plan":"pro"}',
    });
    expect(marker.attributes).not.toHaveProperty("amund.run.root");
    expect(marker.attributes).not.toHaveProperty("amund.outcome.success");
    expect(marker.duration).toEqual([0, 0]);

    const spans = await exported();
    const root = named(spans, "agent");
    expect(marker.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(marker.spanContext().traceId).toBe(root.spanContext().traceId);
    expect(serverRoots(spans)).toEqual(["agent"]);
  });

  // @spec: EVAL-SETTLE-03
  it("says the run is no longer waiting when it resumes and completes", async () => {
    await amund.runTraced({ agentName: "agent" }, async () => {
      amund.markWaiting("external");
      await tick();
      await amund.spanAsync({ name: "after", type: "tool" }, async () => null);
    });
    const spans = await exported();
    expect(state(named(spans, "agent"))).toBe("open");
    expect(named(spans, "agent").attributes).not.toHaveProperty("amund.run.state_reason");
    expect(serverRoots(spans)).toEqual(["agent"]);
  });

  // @spec: EVAL-SETTLE-03
  it("is never in the same export as the root, even when the run ends at once", async () => {
    amund.run("agent", () => amund.markWaiting("scheduled"));
    await exported();
    expect(batches.map((b) => b.map((s) => s.name))).toEqual([["amund.run.waiting"], ["agent"]]);
  });

  // @spec: EVAL-SETTLE-03
  it("sends one span for repeated calls with the same reason", async () => {
    amund.run("agent", () => {
      for (let i = 0; i < 5; i++) amund.markWaiting("human");
      amund.markWaiting("external");
    });
    const spans = (await exported()).filter((s) => state(s) === "waiting");
    expect(spans.map((s) => s.attributes["amund.run.state_reason"])).toEqual(["human", "external"]);
  });

  // @spec: EVAL-SETTLE-03
  it("drops an invalid reason with one warning and still marks the run as waiting", async () => {
    const hostile = {
      toString() {
        throw new Error("boom");
      },
    };
    for (const bad of ["lunch", undefined, null, 7, hostile]) {
      amund.run("agent", () => {
        expect(() => amund.markWaiting(bad as never)).not.toThrow();
      });
    }
    const markers = (await exported()).filter((s) => state(s) === "waiting");
    expect(markers).toHaveLength(5);
    for (const m of markers) expect(m.attributes).not.toHaveProperty("amund.run.state_reason");
    expect(warnings.filter((w) => w.includes("markWaiting()"))).toHaveLength(1);
  });

  // @spec: EVAL-SETTLE-03
  it("does not leak between two concurrent runs", async () => {
    await Promise.all([
      amund.runTraced({ agentName: "a" }, async () => {
        await tick(2);
        amund.markWaiting("human");
        await tick(5);
      }),
      amund.runTraced({ agentName: "b" }, async () => {
        await tick(4);
        amund.markEndedOpen();
        await tick(5);
      }),
      amund.runTraced({ agentName: "c" }, async () => tick(8)),
    ]);
    const spans = await exported();
    const traceOf = (n: string): string => named(spans, n).spanContext().traceId;
    const marker = spans.filter((s) => state(s) === "waiting");
    expect(marker.map((s) => s.spanContext().traceId)).toEqual([traceOf("a")]);
    expect(["a", "b", "c"].map((n) => state(named(spans, n)))).toEqual([
      "open",
      "ended_open",
      undefined,
    ]);
  });
});

describe("markDone and markEndedOpen", () => {
  // @spec: EVAL-SETTLE-09
  it("ride on the root span, send nothing early, and the last call wins", async () => {
    amund.run("done", () => amund.markDone());
    amund.run("ended", () => amund.span({ name: "s" }, () => amund.markEndedOpen()));
    amund.run("last", () => {
      amund.markEndedOpen();
      amund.markDone();
    });
    expect(batches).toEqual([]);
    const spans = await exported();
    expect(state(named(spans, "done"))).toBe("done");
    expect(state(named(spans, "ended"))).toBe("ended_open");
    expect(state(named(spans, "last"))).toBe("done");
    expect(spans.filter((s) => state(s) !== undefined)).toHaveLength(3);
  });

  // @spec: EVAL-SETTLE-09
  it("leave a failed run failed", async () => {
    expect(() =>
      amund.run("agent", () => {
        amund.markDone();
        throw new Error("nope");
      }),
    ).toThrow("nope");
    const root = named(await exported(), "agent");
    expect(root.status.code).toBe(2);
    expect(root.attributes["amund.outcome.success"]).toBe(false);
    expect(state(root)).toBe("done");
  });

  // @spec: EVAL-SETTLE-15
  it("after the root was sent, go out on a child and never as a second root", async () => {
    let late: Promise<void> | undefined;
    amund.run("agent", () => {
      late = tick(5).then(() => {
        amund.markWaiting("human");
        amund.markDone();
      });
    });
    await late;
    const spans = await exported();
    expect(spans.map((s) => [s.name, state(s)])).toEqual([
      ["agent", undefined],
      ["amund.run.done", "done"],
    ]);
    expect(serverRoots(spans)).toEqual(["agent"]);
    expect(warnings.some((w) => w.includes("after its run ended"))).toBe(true);
  });

  // @spec: EVAL-SETTLE-09
  it("still ride on the root while a stream holds the trace open", async () => {
    let release: (() => void) | null = null;
    let late: Promise<void> | undefined;
    amund.run("agent", () => {
      release = holdTraceOpen();
      late = tick(2).then(() => amund.markEndedOpen());
    });
    await late;
    release!();
    const spans = await exported();
    expect(spans).toHaveLength(1);
    expect(state(spans[0])).toBe("ended_open");
  });
});

describe("no effect when unused or unavailable", () => {
  // @spec: EVAL-SETTLE-03
  it("does nothing and says nothing outside a trace", async () => {
    amund.markWaiting("human");
    amund.markDone();
    amund.markEndedOpen();
    expect(await exported()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  // @spec: EVAL-SETTLE-03
  it("adds no state to a run that never uses it", async () => {
    amund.run("agent", () => amund.span({ name: "s" }, () => null));
    for (const s of await exported()) expect(state(s)).toBeUndefined();
  });

  // @spec: EVAL-SETTLE-03
  it("leaves no unhandled rejection when the endpoint cannot be reached", async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown): void => void rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      amund.run("agent", () => amund.markWaiting("human"));
      await engine.flush();
      await tick(400);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
  });
});

describe("JSON transport", () => {
  type Wire = { trace: Record<string, unknown>; spans: Array<Record<string, unknown>> };

  // @spec: EVAL-SETTLE-03
  it("puts the attributes in span metadata, sends the marker early and flushes", () => {
    process.env.AMUND_LEGACY_TRANSPORT = "1";
    const sent: Wire[] = [];
    const flush = vi.fn(() => Promise.reject(new Error("offline")));
    setTransport({
      track: (e) => (sent.push(...(e as { traces: Wire[] }).traces), true),
      flush,
    });
    amund.run({ agentName: "agent", threadId: "t-1" }, () => {
      amund.markWaiting("human");
      expect(sent).toHaveLength(1);
      expect(flush).toHaveBeenCalledOnce();
      amund.markEndedOpen();
    });
    const [marker, root] = sent as [Wire, Wire];
    expect(marker.trace).toMatchObject({ agent: "agent", thread_id: "t-1" });
    expect(marker.trace.trace_id).toBe(root.trace.trace_id);
    expect(marker.spans[0]!.parent_span_id).toBe(root.spans[0]!.span_id);
    expect(marker.spans[0]!.metadata).toEqual({
      "amund.run.state": "waiting",
      "amund.run.state_reason": "human",
    });
    expect(root.spans[0]!.metadata).toEqual({
      "amund.run.root": true,
      "amund.run.state": "ended_open",
    });
    for (const s of [...marker.spans, ...root.spans]) {
      expect(Object.keys(s).filter((k) => k.startsWith("run_"))).toEqual([]);
    }
  });
});
