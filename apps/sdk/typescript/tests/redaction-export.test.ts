/**
 * What redaction does to a span on its way out (amund-agile#324). The shared tables check
 * single strings. These go through the exporter, where a payload is JSON text and an id is
 * matched on later.
 */
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";

import { RedactingSpanExporter } from "../src/_internal/otel-provider";
import { buildRedactionConfig, quoteMarkers } from "../src/_internal/redaction";

const AADHAAR = "234123451235"; // made up, passes the checksum

function exported(attributes: Record<string, unknown>): Record<string, unknown> {
  const span = { name: "s", attributes: { ...attributes } } as unknown as ReadableSpan;
  const inner = { export: () => undefined, shutdown: () => Promise.resolve() };
  new RedactingSpanExporter(inner as never, buildRedactionConfig()).export([span], () => undefined);
  return span.attributes;
}

describe("redaction on export", () => {
  it.each([
    [Number(AADHAAR), "[REDACTED:aadhaar]"],
    [4155552671, "[REDACTED:phone]"],
    [4111111111111111, "[REDACTED:credit_card]"],
  ])("keeps a payload with %i readable", (order, marker) => {
    const payload = {
      order,
      "a@b.com": 1,
      text: `aadhaar ${AADHAAR}`,
      password: "hunter2", // pragma: allowlist secret
    };
    for (const extra of [{}, { credentials: { user: "u" } }]) {
      const sent = exported({ x: JSON.stringify({ ...payload, ...extra }) }).x as string;
      const out = JSON.parse(sent) as Record<string, unknown>;
      expect(out.order).toBe(marker);
      expect(sent).not.toContain("a@b.com");
      expect(out.text).toBe("aadhaar [REDACTED:aadhaar]");
      expect(sent).not.toContain("hunter2");
    }
  });

  it("is quick on a long cut-off payload, and does not throw on a huge one", () => {
    const cut = (n: number) => `{"n": [REDACTED:phone], "a": "${'\\"k\\":'.repeat(n)}`;
    const start = performance.now();
    expect(quoteMarkers(cut(10_000))).toBe(cut(10_000)); // took 5 s when quadratic
    expect(quoteMarkers(cut(1_500_000))).toHaveLength(cut(1_500_000).length);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it("keeps text that cannot be repaired redacted, and large numbers exact", () => {
    expect(exported({ x: `{"a": ${AADHAAR}, "b": "cut off` }).x).toBe(
      '{"a": [REDACTED:aadhaar], "b": "cut off',
    );
    expect(exported({ x: `{"id":1234567890123456789,"n":4155552671}` }).x).toBe(
      '{"id":1234567890123456789,"n":"[REDACTED:phone]"}',
    );
  });

  it.each([AADHAAR, "ABCPE1234F"])("keeps ids that are matched on whole: %s", (value) => {
    const ids = {
      "amund.record_key.order_id": value,
      "amund.thread_id": value,
      "amund.user_id": value,
      "amund.process_id": value,
      "amund.user_metadata": JSON.stringify({ customer_id: value }),
    };
    expect(exported(ids)).toEqual(ids);
    expect(exported({ "amund.outcome.label": `id ${value}` })).not.toEqual({
      "amund.outcome.label": `id ${value}`,
    });
    // Everything else still applies to them.
    expect(exported({ "amund.process_id": "a@b.com" })).toEqual({
      "amund.process_id": "[REDACTED:email]",
    });
  });
});
