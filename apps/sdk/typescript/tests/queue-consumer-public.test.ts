/**
 * The queue consumer helpers and `RunHandle.traceId` through the public entry point,
 * the way a worker that only sets env vars uses them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as amund from "../src/index";
import { type BatchTransport } from "../src/_internal/transport";

const PRODUCER_TRACE = "c".repeat(32);
const TP = `00-${PRODUCER_TRACE}-${"d".repeat(16)}-01`;
const ENV_KEYS = [
  "AMUND_API_KEY",
  "AMUND_CAPTURE_INFRA",
  "AMUND_CAPTURE_QUEUE_CONSUMER",
  "AMUND_DISABLE_AUTO_DETECT",
  "AMUND_ENDPOINT",
  "AMUND_LEGACY_TRANSPORT",
];

// Shaped like the real ones: BullMQ's Job is a class, aws-sdk's Message an interface.
class Job {
  queueName = "agent-jobs";
  opts = { telemetry: { metadata: TP } };
}
interface Message {
  Body?: string;
  MessageAttributes?: Record<string, { StringValue?: string; DataType: string | undefined }>;
}
const message: Message = {
  MessageAttributes: { traceparent: { StringValue: TP, DataType: "String" } },
};

let sent: Array<{ trace: Record<string, unknown> }>;

beforeEach(() => {
  amund._resetForTesting();
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AMUND_ENDPOINT = "http://localhost:0/api/v1/traces/batch";
  process.env.AMUND_CAPTURE_INFRA = "0";
  process.env.AMUND_DISABLE_AUTO_DETECT = "1";
  process.env.AMUND_LEGACY_TRANSPORT = "1";
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  sent = [];
  amund._setTransportFactoryForTesting(
    () =>
      ({
        track: (event: { traces: typeof sent }) => {
          sent.push(...event.traces);
          return true;
        },
        flush: () => Promise.resolve(true),
        shutdown: () => Promise.resolve(),
      }) as unknown as BatchTransport,
  );
});

afterEach(() => {
  amund._resetForTesting();
  for (const k of ENV_KEYS) delete process.env[k];
  vi.restoreAllMocks();
});

describe("RunHandle.traceId", () => {
  it("is the id the run is sent under, for run() and runTraced()", async () => {
    process.env.AMUND_API_KEY = "av_x"; // pragma: allowlist secret
    const fromRun = amund.run("sync", (h) => h.traceId);
    const fromTraced = await amund.runTraced({ agentName: "async" }, async (h) => h.traceId);
    expect(fromRun).toMatch(/^[0-9a-f]{32}$/);
    expect(sent.map((e) => e.trace.trace_id)).toEqual([fromRun, fromTraced]);
  });

  it("matches the traceparent header and an incoming trace", () => {
    amund.run({ agentName: "a", incomingTraceparent: TP }, (h) => {
      expect(h.traceId).toBe(PRODUCER_TRACE);
      expect(amund.injectTraceparent({} as Record<string, string>).traceparent).toContain(
        h.traceId,
      );
    });
  });

  it("is read-only", () => {
    amund.run("a", (h) => {
      const before = h.traceId;
      // @ts-expect-error traceId is readonly
      expect(() => (h.traceId = "x")).toThrow(TypeError);
      expect(h.traceId).toBe(before);
    });
  });
});

describe("public queue consumer helpers", () => {
  it("start the SDK from env vars and send the run under the producer's trace", async () => {
    // @spec: INFRACAP-08
    process.env.AMUND_API_KEY = "av_x"; // pragma: allowlist secret
    process.env.AMUND_CAPTURE_QUEUE_CONSUMER = "1";
    const a = await amund.continueFromBullMqJob(new Job(), "worker", (h) => h?.traceId);
    const b = await amund.continueFromSqsMessage(message, "worker", async (h) => h?.traceId, {
      queueUrl: "https://sqs.us-east-1.amazonaws.com/1/agent-jobs",
    });
    expect([a, b]).toEqual([PRODUCER_TRACE, PRODUCER_TRACE]);
    expect(sent.map((e) => e.trace.trace_id)).toEqual([PRODUCER_TRACE, PRODUCER_TRACE]);
  });

  it("without the flag only call the handler, with no handle, and send nothing", async () => {
    // @spec: INFRACAP-08
    process.env.AMUND_API_KEY = "av_x"; // pragma: allowlist secret
    const seen: unknown[] = [];
    expect(
      await amund.continueFromBullMqJob(new Job(), "worker", (h) => {
        seen.push(h);
        return 7;
      }),
    ).toBe(7);
    await amund.continueFromSqsMessage(message, "worker", (h) => void seen.push(h));
    expect(seen).toEqual([undefined, undefined]);
    expect(sent).toEqual([]);
  });

  it.each(["0", "1"])("pass the handler's own error through (flag=%s)", async (flag) => {
    process.env.AMUND_CAPTURE_QUEUE_CONSUMER = flag;
    const fail = () => {
      throw new Error("job failed");
    };
    await expect(amund.continueFromBullMqJob(new Job(), "w", fail)).rejects.toThrow("job failed");
    await expect(amund.continueFromSqsMessage(message, "w", fail)).rejects.toThrow("job failed");
  });
});
