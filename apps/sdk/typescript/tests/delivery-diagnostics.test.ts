import { afterEach, describe, expect, it } from "vitest";

import * as amund from "../src/index";
import { BatchTransport } from "../src/_internal/transport";

afterEach(() => {
  amund._resetForTesting();
});

describe("amund-agile#615 — deliveryStats() and delivery-reporting flush()", () => {
  it("returns zeroed counters and flush()=true when uninitialized", async () => {
    amund._resetForTesting();
    expect(amund.deliveryStats()).toEqual({
      spansSent: 0,
      spansDropped: 0,
      spansUnconfirmed: 0,
      inFlight: 0,
      queued: 0,
      lastExportError: null,
      lastExportErrorAt: null,
      lastExportSuccessAt: null,
    });
    await expect(amund.flush()).resolves.toBe(true);
  });

  it("waits for an in-flight batch and reports true on 200 OK", async () => {
    let releaseFetch!: () => void;
    let startedFetch!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      startedFetch = r;
    });
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });

    const fetchImpl: typeof fetch = async () => {
      startedFetch();
      await fetchGate;
      return new Response("ok", { status: 200 });
    };

    const transport = new BatchTransport({
      endpoint: "http://127.0.0.1:9/api/v1/traces/batch",
      apiKey: "mhq_test_key", // pragma: allowlist secret
      flushIntervalSeconds: 0.02,
      fetchImpl,
    });
    try {
      expect(transport.track({ traces: [{ trace: { id: "t1" }, spans: [] }] })).toBe(true);
      await fetchStarted;
      expect(transport.deliveryStats().inFlight).toBe(1);

      let settled = false;
      const flushPromise = transport.flush(5_000).then((ok) => {
        settled = true;
        return ok;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(settled).toBe(false);

      releaseFetch();
      await expect(flushPromise).resolves.toBe(true);
      const stats = transport.deliveryStats();
      expect(stats.spansSent).toBe(1);
      expect(stats.spansDropped).toBe(0);
      expect(stats.inFlight).toBe(0);
      expect(stats.queued).toBe(0);
      expect(stats.lastExportError).toBeNull();
      expect(stats.lastExportSuccessAt).not.toBeNull();
    } finally {
      await transport.shutdown();
    }
  });

  it("returns false from flush() and records drop + lastExportError on HTTP 401", async () => {
    const fetchImpl: typeof fetch = async () => new Response("unauthorized", { status: 401 });
    const transport = new BatchTransport({
      endpoint: "http://127.0.0.1:9/api/v1/traces/batch",
      apiKey: "mhq_test_key", // pragma: allowlist secret
      flushIntervalSeconds: 0.02,
      fetchImpl,
    });
    try {
      expect(transport.track({ traces: [{ trace: { id: "t1" }, spans: [] }] })).toBe(true);
      await expect(transport.flush(5_000)).resolves.toBe(false);
      const stats = transport.deliveryStats();
      expect(stats.spansSent).toBe(0);
      expect(stats.spansDropped).toBe(1);
      expect(stats.lastExportError).toBe("HTTP 401");
      expect(stats.lastExportErrorAt).not.toBeNull();
    } finally {
      await transport.shutdown();
    }
  });
});
