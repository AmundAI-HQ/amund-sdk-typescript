/** An email or phone used as a user ID is sent as a code. Cases are shared with the Python SDK. */
import { createHash } from "node:crypto";

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { expect, it } from "vitest";

import { RedactingSpanExporter } from "../src/_internal/otel-provider";
import { buildRedactionConfig } from "../src/_internal/redaction";
import CASES from "./fixtures/user_id_code_cases.json";

function sent(value: string, config = buildRedactionConfig(), key = "amund.user_id") {
  const span = { name: "s", attributes: { [key]: value } } as unknown as ReadableSpan;
  const inner = { export: () => undefined, shutdown: () => Promise.resolve() };
  new RedactingSpanExporter(inner as never, config).export([span], () => undefined);
  return span.attributes[key];
}

const code = (value: string) =>
  "amund-uid:v1:" + createHash("sha256").update(value.trim()).digest("hex");

it.each(CASES.code)("sends %s as a code", (value) => {
  expect(sent(value)).toBe(code(value));
  expect(sent(code(value))).toBe(code(value));
});

it.each(CASES.sent_as_is)("sends %s as it is", (value) => {
  expect(sent(value)).toBe(value);
});

it.each(Object.entries(CASES.marker))("keeps the marker for %s", (value, tag) => {
  expect(sent(value)).toContain(`[REDACTED:${tag}]`);
});

it("keeps the marker for a secret and a custom pattern", () => {
  expect(sent("ghp_" + "a1B2".repeat(9))).toBe("[REDACTED:api_key]"); // fabricated
  const config = buildRedactionConfig({ extraPatterns: ["MRN-\\d+"] });
  expect(sent("MRN-77", config)).toBe("[REDACTED:custom]");
});

it.each(["user_id", "userId"])("covers the Vercel AI SDK's %s", (name) => {
  const value = sent("a@b.com", undefined, `ai.telemetry.metadata.${name}`);
  expect(value).toBe(code("a@b.com"));
});

it("still removes an email anywhere else", () => {
  expect(sent("a@b.com", undefined, "amund.thread_id")).toBe("[REDACTED:email]");
});
