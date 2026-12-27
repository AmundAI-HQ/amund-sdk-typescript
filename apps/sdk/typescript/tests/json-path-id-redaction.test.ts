/** The JSON send path redacts trace-level ids the way the OTLP exporter does. */
import { createHash } from "node:crypto";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { _resetAttributionWarningsForTesting } from "../src/_internal/attribution";
import { getEngine } from "../src/_internal/otel-provider";
import { buildRedactionConfig, type RedactionOptions } from "../src/_internal/redaction";
import {
  _resetForTesting,
  markWaiting,
  runSync,
  setRedactionConfig,
  setTransport,
  type RunOptions,
} from "../src/_internal/tracing";
import RECORD_KEYS from "./fixtures/record_key_redaction_cases.json";
import USER_IDS from "./fixtures/user_id_code_cases.json";

type Trace = Record<string, unknown>;

const CARD = "4539578763621486"; // published test number
const AADHAAR = "234567890124"; // fabricated, valid check digit
const code = (id: string) => "amund-uid:v1:" + createHash("sha256").update(id).digest("hex");

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  _resetAttributionWarningsForTesting();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetForTesting();
  getEngine().resetForTesting();
});

/** Every trace the JSON path sends for one run. */
function sentAsJson(opts: RunOptions, redaction?: RedactionOptions, body = () => {}): Trace[] {
  vi.stubEnv("AMUND_LEGACY_TRANSPORT", "1");
  const sent: string[] = [];
  setTransport({
    track: (event: unknown) => sent.push(JSON.stringify(event)) > 0,
  } as never);
  setRedactionConfig(buildRedactionConfig(redaction));
  runSync({ agentName: "json", ...opts }, body);
  vi.unstubAllEnvs();
  return sent.map((s) => JSON.parse(s).traces[0].trace);
}

/** The same runs through the real exporter, in the JSON path's field names. One flush for all. */
async function sentAsOtlp(runs: RunOptions[], redaction?: RedactionOptions): Promise<Trace[]> {
  const redactionConfig = buildRedactionConfig(redaction);
  setRedactionConfig(redactionConfig);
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
    redactionConfig,
    captureForTests: true,
  });
  runs.forEach((opts, i) => runSync({ agentName: `otlp-${i}`, ...opts }, () => undefined));
  await engine.flush();
  return runs.map((_, i) =>
    idsOf(engine.recorder!.spans.find((s) => s.name === `otlp-${i}`)!.attributes),
  );
}

function idsOf(attrs: Record<string, unknown>): Trace {
  const keys = Object.entries(attrs).filter(([k]) => k.startsWith("amund.record_key."));
  const metadata = attrs["amund.user_metadata"];
  return {
    user_id: attrs["amund.user_id"],
    thread_id: attrs["amund.thread_id"],
    process_id: attrs["amund.process_id"],
    user_metadata: metadata === undefined ? undefined : JSON.parse(metadata as string),
    record_keys: Object.fromEntries(keys.map(([k, v]) => [k.slice("amund.record_key.".length), v])),
  };
}

const run = (value: string): RunOptions => ({
  userId: value,
  threadId: value,
  processId: value,
  userMetadata: { note: value, [value]: "x" },
  recordKeys: { order_id: value },
});

const VALUES = [
  ...new Set([
    ...USER_IDS.code,
    ...USER_IDS.sent_as_is,
    ...Object.keys(USER_IDS.marker),
    ...RECORD_KEYS.sent_as_is,
    ...Object.keys(RECORD_KEYS.changed),
    AADHAAR,
    "ABCPE1234F", // PAN format, fabricated
    code("a@b.com"),
    "ghp_" + "a1B2".repeat(9), // fabricated
  ]),
];

it("sends every value in each id field as the exporter does", async () => {
  const otlp = await sentAsOtlp(VALUES.map(run));
  VALUES.forEach((value, i) => {
    expect(sentAsJson(run(value))[0], value).toMatchObject(otlp[i]!);
  });
});

it.each<[string, RedactionOptions, string]>([
  ["only custom patterns", { enabled: false, extraPatterns: ["MRN-\\d+"] }, "[REDACTED:custom]"],
  ["a pattern that breaks JSON", { extraPatterns: ['MRN-\\d+"?'] }, "[REDACTED:custom]"],
  ["everything off", { enabled: false }, "MRN-77"],
])("agrees with the exporter with %s", async (_name, redaction, expected) => {
  const opts = { ...run("MRN-77"), userMetadata: {} };
  const [json] = sentAsJson({ ...opts, userMetadata: { mrn: "MRN-77" } }, redaction);
  // The exporter's own metadata is unreadable when a pattern breaks the JSON, so it is not compared.
  const [ids] = (await sentAsOtlp([opts], redaction)) as [Trace];
  delete ids.user_metadata;
  expect(json).toMatchObject({ ...ids, user_id: expected, user_metadata: { mrn: expected } });
});

it("sends no personal data in any id field", () => {
  const [json] = sentAsJson({
    userId: "a@b.com",
    threadId: "chat with a@b.com",
    processId: "a@b.com",
    userMetadata: { email: "a@b.com" },
    recordKeys: { order: "4155552671", card: CARD },
  });
  expect(json).toMatchObject({
    user_id: code("a@b.com"),
    thread_id: "chat with [REDACTED:email]",
    process_id: "[REDACTED:email]",
    user_metadata: { email: "[REDACTED:email]" },
    record_keys: { order: "4155552671", card: "[REDACTED:credit_card]" },
  });
});

it("redacts an id passed as a number, and keeps a harmless one a number", () => {
  const [json] = sentAsJson({ userId: 4155552671, threadId: 42 } as never);
  expect(json).toMatchObject({ user_id: code("4155552671"), thread_id: 42 });
});

it("redacts the early message a waiting run sends", () => {
  const traces = sentAsJson({ userId: "a@b.com", threadId: "a@b.com" }, undefined, () =>
    markWaiting("human"),
  );
  expect(traces).toHaveLength(2);
  for (const t of traces) {
    expect(t).toMatchObject({ user_id: code("a@b.com"), thread_id: "[REDACTED:email]" });
  }
});

it("warns when redaction changes a record key, without the value", () => {
  sentAsJson({ recordKeys: { invoice: "a@b.com" } });
  const lines = vi.mocked(console.warn).mock.calls.map((c) => c.join(" "));
  expect(lines.filter((l) => l.includes('"invoice"'))).toHaveLength(1);
  expect(lines.join()).not.toContain("a@b.com");
});
