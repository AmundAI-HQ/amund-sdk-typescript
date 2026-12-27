/** Record keys keep order numbers. The cases are shared with the Python SDK. */
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { afterEach, expect, it, vi } from "vitest";

import { RedactingSpanExporter } from "../src/_internal/otel-provider";
import { buildRedactionConfig } from "../src/_internal/redaction";
import CASES from "./fixtures/record_key_redaction_cases.json";

const KEY = "amund.record_key.order_id";

function sent(attributes: Record<string, unknown>, config = buildRedactionConfig()) {
  const span = { name: "s", attributes: { ...attributes } } as unknown as ReadableSpan;
  const inner = { export: () => undefined, shutdown: () => Promise.resolve() };
  new RedactingSpanExporter(inner as never, config).export([span], () => undefined);
  return span.attributes;
}

afterEach(() => vi.restoreAllMocks());

it.each(CASES.sent_as_is)("sends %s as it is", (value) => {
  expect(sent({ [KEY]: value })).toEqual({ [KEY]: value });
});

it.each(Object.entries(CASES.changed))("still removes %s", (value, tag) => {
  expect(sent({ [KEY]: value })[KEY]).toContain(`[REDACTED:${tag}]`);
});

it("still removes a secret and a custom pattern", () => {
  const token = "ghp_" + "a1B2".repeat(9); // fabricated
  expect(sent({ [KEY]: token })[KEY]).not.toContain(token);
  const config = buildRedactionConfig({ extraPatterns: ["^41\\d{8}$"] });
  expect(sent({ [KEY]: "4155552671" }, config)[KEY]).toBe("[REDACTED:custom]");
});

it.each(["amund.input", "amund.user_id", "amund.process_id"])(
  "still removes the same number from %s",
  (attr) => {
    expect(sent({ [attr]: "4155552671" })[attr]).toBe("[REDACTED:phone]");
  },
);

it("still gives a long number elsewhere the plain card check", () => {
  expect(sent({ "amund.input": "5712345678903" })["amund.input"]).toBe("[REDACTED:credit_card]");
});

it("warns once per key type, without the value", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  for (let i = 0; i < 2; i++) sent({ "amund.record_key.invoice": "a@b.com" });
  sent({ "amund.record_key.invoice": "4155552671" });
  const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("invoice"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).not.toContain("a@b.com");
});
