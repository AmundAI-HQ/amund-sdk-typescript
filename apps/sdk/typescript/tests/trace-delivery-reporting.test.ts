/**
 * flush() and deliveryStats() must cover traces, not just the JSON transport.
 *
 * Runs go out through the OTLP exporter. Before this, a rejected key left
 * `flush()` resolving true and `deliveryStats()` at zero.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OtelEngine } from "../src/_internal/otel-provider";
import * as amund from "../src/index";

let server: Server;
let status = 200;
let delayMs = 0;
let hits = 0;

beforeEach(async () => {
  status = 200;
  delayMs = 0;
  hits = 0;
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      // The SDK's own diagnostics post here too; count trace sends only.
      if (req.url?.includes("/otlp/")) hits += 1;
      setTimeout(() => {
        res.statusCode = status;
        res.end();
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  amund._resetForTesting();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function init(flushIntervalSeconds = 60): void {
  const { port } = server.address() as AddressInfo;
  amund.init({
    apiKey: "mhq_test_key", // pragma: allowlist secret
    endpoint: `http://127.0.0.1:${port}/api/v1/traces/batch`,
    flushIntervalSeconds,
  });
}

async function runOnce(): Promise<void> {
  await amund.run("delivery-test", async () => amund.span({ name: "step" }, () => 1));
}

async function untilHit(): Promise<void> {
  await expect.poll(() => hits, { timeout: 5_000, interval: 10 }).toBeGreaterThan(0);
}

describe("trace delivery reporting", () => {
  it("counts a delivered trace as sent", async () => {
    init();
    await runOnce();
    await expect(amund.flush()).resolves.toBe(true);
    const stats = amund.deliveryStats();
    expect(stats).toMatchObject({ spansSent: 2, spansDropped: 0, inFlight: 0 });
    expect(stats.lastExportSuccessAt).not.toBeNull();
  });

  it("fails flush() and counts the drop when the key is rejected", async () => {
    status = 401;
    init();
    await runOnce();
    await expect(amund.flush()).resolves.toBe(false);
    const stats = amund.deliveryStats();
    expect(stats).toMatchObject({ spansSent: 0, spansDropped: 2, lastExportError: "HTTP 401" });
    expect(stats.lastExportErrorAt).not.toBeNull();
  });

  it("waits for a batch that is already being sent", async () => {
    status = 401;
    delayMs = 400;
    init(0.05);
    await runOnce();
    await untilHit();
    expect(amund.deliveryStats().inFlight).toBe(2);
    await expect(amund.flush()).resolves.toBe(false);
    expect(amund.deliveryStats()).toMatchObject({ inFlight: 0, spansDropped: 2 });
  });

  it("returns false at the timeout while a batch is still being sent", async () => {
    delayMs = 1_500;
    init();
    await runOnce();
    const started = Date.now();
    await expect(amund.flush(200)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("counts each span once when an oversized batch is split", async () => {
    status = 413;
    init();
    await runOnce();
    await expect(amund.flush()).resolves.toBe(false);
    expect(amund.deliveryStats()).toMatchObject({ spansDropped: 2, inFlight: 0 });
  });

  it("counts waiting spans as queued", async () => {
    init();
    await runOnce();
    expect(amund.deliveryStats().queued).toBe(2);
    await expect(amund.flush()).resolves.toBe(true);
    expect(amund.deliveryStats().queued).toBe(0);
  });

  it("counts spans lost to a full queue", async () => {
    vi.stubEnv("AMUND_MAX_QUEUE_SIZE", "20");
    vi.stubEnv("AMUND_MAX_BATCH_SIZE", "10");
    init();
    await amund.run("overflow-test", async () => {
      for (let i = 0; i < 99; i++) amund.span({ name: "step" }, () => i);
    });
    // The first 10 leave as a batch at once, the next 20 fill the queue, the other 70 are lost.
    expect(amund.deliveryStats()).toMatchObject({
      inFlight: 10,
      queued: 20,
      spansDropped: 70,
      lastExportError: "queue_full",
    });
    await amund.flush();
    expect(amund.deliveryStats()).toMatchObject({ spansSent: 30, spansDropped: 70, queued: 0 });
  });

  it("waits for a slow answer", async () => {
    // Dev ingest answered in 4 to 7s under load; giving up at 4s reported saved spans as dropped.
    delayMs = 4_600;
    init();
    await runOnce();
    await expect(amund.flush()).resolves.toBe(true);
    expect(amund.deliveryStats()).toMatchObject({ spansSent: 2, spansDropped: 0 });
  }, 12_000);

  describe("with short limits", () => {
    const drops: string[] = [];
    let settled: Promise<void>;

    function engineWith(timeoutMillis: number, answerTimeoutMillis: number): OtelEngine {
      drops.length = 0;
      const engine = new OtelEngine();
      settled = new Promise((resolve) => {
        engine.configure({
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/otlp/v1/traces`,
          apiKey: "mhq_test_key", // pragma: allowlist secret
          sampleRate: 1,
          scheduleDelayMillis: 60_000,
          maxQueueSize: 100,
          maxExportBatchSize: 10,
          maxFieldBytes: 1_000,
          timeoutMillis,
          answerTimeoutMillis,
          redactionConfig: null,
          delivery: {
            recordTraceInFlight: () => {},
            recordDeliverySent: () => resolve(),
            recordDeliveryDrop: (_count, error) => {
              drops.push(error);
              resolve();
            },
          },
        });
      });
      engine.getTracer()?.startSpan("s").end();
      return engine;
    }

    it("does not report a missing answer as unreachable", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      delayMs = 1_000;
      await engineWith(200, 400).flush();
      expect(drops).toEqual(["timed out (may have been received)"]);
      const text = warn.mock.calls.flat().join("\n");
      warn.mockRestore();
      expect(text).toContain("may have been received");
      expect(text).not.toContain("unreachable");
    });

    it("does not wait for a slow answer at exit", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      delayMs = 5_000;
      const engine = engineWith(300, 4_000);
      const started = Date.now();
      engine.shutdown();
      await settled;
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(drops).toHaveLength(1);
      vi.restoreAllMocks();
    });
  });
});
