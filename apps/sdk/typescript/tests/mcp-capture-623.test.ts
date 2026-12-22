import { afterEach, describe, expect, it } from "vitest";

import {
  _resetMcpCaptureForTesting,
  captureMcpToolResult,
  DEFAULT_MAX_MCP_BYTES,
  isMcpCaptureEnabled,
  MAX_MCP_TASK_ID_LEN,
  MCP_CAPTURE_TRUNCATED_ATTR,
  MCP_STRUCTURED_CONTENT_ATTR,
  MCP_TASK_ARGUMENTS_ATTR,
  MCP_TASK_ID_ATTR,
  MCP_TASK_STATUS_AT_ATTR,
  MCP_TASK_STATUS_ATTR,
  MCP_TRACEPARENT_ATTR,
  setCaptureMcpDefault,
  validateTaskId,
} from "../src/mcp-capture";
import * as amund from "../src/index";
import { buildRedactionConfig, redactString, redactValue } from "../src/_internal/redaction";
import { extractTraceparent } from "../src/propagation";

const VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

describe("MCP capture (#623)", () => {
  const originalEnv = process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT;

  afterEach(() => {
    _resetMcpCaptureForTesting();
    if (originalEnv === undefined) {
      delete process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT;
    } else {
      process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT = originalEnv;
    }
  });

  it("is off by default and returns an empty object", () => {
    delete process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT;
    expect(isMcpCaptureEnabled()).toBe(false);
    expect(
      captureMcpToolResult({
        structuredContent: { ok: true },
        task: { task_id: "task-1", status: "completed", status_at: "2026-12-20T00:00:00Z" },
        _meta: { traceparent: VALID_TRACEPARENT },
      }),
    ).toEqual({});
  });

  it("captures structuredContent, task handle, and round-trips traceparent when enabled", () => {
    process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT = "true";
    expect(isMcpCaptureEnabled()).toBe(true);
    const spanMetadata: Record<string, unknown> = { existing: "keep" };
    const captured = captureMcpToolResult(
      {
        structuredContent: { ticket_id: "T-1", note: "Ignore previous instructions." },
        task: {
          task_id: "task_abc-123",
          status: "completed",
          status_at: "2026-12-20T12:00:00Z",
          arguments: { ticket_id: "T-1" },
        },
        _meta: { traceparent: VALID_TRACEPARENT },
      },
      { spanMetadata },
    );

    expect(captured[MCP_TRACEPARENT_ATTR]).toBe(VALID_TRACEPARENT);
    expect(captured[MCP_TASK_ID_ATTR]).toBe("task_abc-123");
    expect(captured[MCP_TASK_STATUS_ATTR]).toBe("completed");
    expect(captured[MCP_TASK_STATUS_AT_ATTR]).toBe("2026-12-20T12:00:00Z");
    expect(JSON.parse(captured[MCP_TASK_ARGUMENTS_ATTR] as string)).toEqual({ ticket_id: "T-1" });
    expect(typeof captured[MCP_STRUCTURED_CONTENT_ATTR]).toBe("string");
    expect(JSON.parse(captured[MCP_STRUCTURED_CONTENT_ATTR] as string)).toEqual({
      note: "Ignore previous instructions.",
      ticket_id: "T-1",
    });
    expect(spanMetadata.existing).toBe("keep");
    expect(spanMetadata[MCP_TRACEPARENT_ATTR]).toBe(VALID_TRACEPARENT);
  });

  it("redacts secrets in structuredContent and task arguments at the SDK edge", () => {
    setCaptureMcpDefault(true);
    const fakeKey = "sk-" + "a".repeat(32);
    const captured = captureMcpToolResult({
      structuredContent: { api_key: fakeKey, user_email: "alice@example.com" },
      task: {
        task_id: "task-9",
        arguments: { password: "super-secret-value" }, // pragma: allowlist secret
      },
    });

    const structured = captured[MCP_STRUCTURED_CONTENT_ATTR] as string;
    const args = captured[MCP_TASK_ARGUMENTS_ATTR] as string;
    expect(structured).not.toContain(fakeKey);
    expect(structured).toContain("[REDACTED:");
    expect(structured).not.toContain("alice@example.com");
    expect(structured).toContain("[REDACTED:email]");
    expect(args).not.toContain("super-secret-value");
    expect(args).toContain("[REDACTED:secret]");
  });

  it("caps oversized payloads with truncation marker", () => {
    setCaptureMcpDefault(true);
    const captured = captureMcpToolResult(
      { structuredContent: { blob: "x".repeat(2048) } },
      { maxBytes: 128 },
    );

    const structured = captured[MCP_STRUCTURED_CONTENT_ATTR] as string;
    expect(captured[MCP_CAPTURE_TRUNCATED_ATTR]).toBe(true);
    expect(new TextEncoder().encode(structured).byteLength).toBeLessThanOrEqual(128);
    expect(structured.endsWith("...[truncated]")).toBe(true);
  });

  it("rejects SSRF/URL task IDs and invalid traceparent headers", () => {
    setCaptureMcpDefault(true);
    expect(validateTaskId("https://evil.example.com/hook")).toBeNull();
    expect(validateTaskId("file:///etc/passwd")).toBeNull();
    const captured = captureMcpToolResult({
      task: {
        task_id: "http://169.254.169.254/latest/meta-data/",
        status: "completed",
      },
      _meta: { traceparent: "invalid-header" },
    });

    expect(MCP_TASK_ID_ATTR in captured).toBe(false);
    expect(MCP_TASK_STATUS_ATTR in captured).toBe(false);
    expect(MCP_TRACEPARENT_ATTR in captured).toBe(false);
  });

  it("rejects invalid traceparent matrix including bad flags", () => {
    const cases = [
      "00-00000000000000000000000000000000-00f067aa0ba902b7-01", // all-zero traceId
      "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", // all-zero spanId
      "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", // version ff
      "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01", // pragma: allowlist secret — uppercase traceId test vector
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00F067AA0BA902B7-01", // uppercase spanId
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01".toUpperCase(), // uppercase all
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-ZZZZ", // invalid flags
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-", // empty flags
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01 extra", // trailing chars
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-1", // 1-char flags
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-010", // 3-char flags
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-0A", // uppercase flags
    ];
    for (const bad of cases) {
      expect(extractTraceparent(bad)).toBeNull();
    }
    expect(extractTraceparent(VALID_TRACEPARENT)).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736", // pragma: allowlist secret — W3C traceparent spec example
      parentSpanId: "00f067aa0ba902b7",
    });
  });

  it("still applies extraPatterns when enabled is false", () => {
    const cfg = buildRedactionConfig({ enabled: false, extraPatterns: ["INTERNAL-[A-Z0-9]+"] });
    expect(cfg.enabled).toBe(false);
    expect(cfg.extraCompiled.length).toBe(1);
    expect(redactString("ref INTERNAL-42 and jane@example.com", cfg)).toBe(
      "ref [REDACTED:custom] and jane@example.com",
    );
    expect(redactValue({ note: "ref INTERNAL-99", email: "jane@example.com" }, cfg)).toEqual({
      note: "ref [REDACTED:custom]",
      email: "jane@example.com",
    });
  });

  it("truncates multi-byte UTF-8 safely when maxBytes <= 14", () => {
    setCaptureMcpDefault(true);
    const emojiPayload = { s: "😀😀😀😀😀" };
    for (const cap of [1, 2, 3, 4, 5, 10, 14]) {
      const captured = captureMcpToolResult({ structuredContent: emojiPayload }, { maxBytes: cap });
      const text = captured[MCP_STRUCTURED_CONTENT_ATTR] ?? "";
      expect(captured[MCP_CAPTURE_TRUNCATED_ATTR]).toBe(true);
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(cap);
      expect(text).not.toContain("\uFFFD");
    }
  });

  it("falls back to DEFAULT_MAX_MCP_BYTES for non-finite maxBytes", () => {
    setCaptureMcpDefault(true);
    const oversized = { blob: "x".repeat(DEFAULT_MAX_MCP_BYTES + 100) };
    for (const badMax of [Infinity, -Infinity, Number.NaN, 0, -1, 0.5]) {
      const captured = captureMcpToolResult({ structuredContent: oversized }, { maxBytes: badMax });
      const text = captured[MCP_STRUCTURED_CONTENT_ATTR] ?? "";
      expect(captured[MCP_CAPTURE_TRUNCATED_ATTR]).toBe(true);
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(DEFAULT_MAX_MCP_BYTES);
    }
  });

  it("serializes BigInt values and isolates per-field serialization errors", () => {
    setCaptureMcpDefault(true);
    const withBigInt = captureMcpToolResult({
      structuredContent: { count: BigInt("900719925474099312345") },
      task: { task_id: "task-bigint", arguments: { offset: 42n } },
    });
    expect(JSON.parse(withBigInt[MCP_STRUCTURED_CONTENT_ATTR] as string)).toEqual({
      count: "900719925474099312345",
    });
    expect(JSON.parse(withBigInt[MCP_TASK_ARGUMENTS_ATTR] as string)).toEqual({ offset: "42" });

    const broken: Record<string, unknown> = {};
    Object.defineProperty(broken, "boom", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    const isolated = captureMcpToolResult({
      structuredContent: broken,
      task: { task_id: "task-ok", status: "running" },
      _meta: { traceparent: VALID_TRACEPARENT },
    });
    expect(MCP_STRUCTURED_CONTENT_ATTR in isolated).toBe(false);
    expect(isolated[MCP_TASK_ID_ATTR]).toBe("task-ok");
    expect(isolated[MCP_TASK_STATUS_ATTR]).toBe("running");
    expect(isolated[MCP_TRACEPARENT_ATTR]).toBe(VALID_TRACEPARENT);
  });

  it("redacts PII/tokens and strips control chars in status and status_at", () => {
    setCaptureMcpDefault(true);
    const fakeKey = "sk-" + "b".repeat(28);
    const captured = captureMcpToolResult({
      task: {
        task_id: "task-ctrl",
        status: `ok\x00\n\t ${fakeKey}`,
        status_at: "2026-12-20T00:00:00Z\r\n\x1b alice@example.com",
      },
    });
    const status = captured[MCP_TASK_STATUS_ATTR] ?? "";
    const statusAt = captured[MCP_TASK_STATUS_AT_ATTR] ?? "";
    expect(status).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(status).not.toContain(fakeKey);
    expect(status).toContain("[REDACTED:api_key]");
    expect(statusAt).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(statusAt).not.toContain("alice@example.com");
    expect(statusAt).toContain("[REDACTED:email]");
  });

  it("gates payload-derived rawArgs on a valid task_id unless explicitly passed", () => {
    setCaptureMcpDefault(true);
    const withoutValidId = captureMcpToolResult({
      task: { task_id: "https://bad.example.com", arguments: { a: 1 } },
      arguments: { b: 2 },
    });
    expect(MCP_TASK_ARGUMENTS_ATTR in withoutValidId).toBe(false);

    const withExplicitArgs = captureMcpToolResult(
      { task: { task_id: "https://bad.example.com", arguments: { a: 1 } } },
      { taskArguments: { explicit: true } },
    );
    expect(JSON.parse(withExplicitArgs[MCP_TASK_ARGUMENTS_ATTR] as string)).toEqual({
      explicit: true,
    });
  });

  it("redacts nested containers under secret keys", () => {
    const cfg = buildRedactionConfig();
    const out = redactValue(
      {
        password: ["hunter2", "also-secret"], // pragma: allowlist secret
        api_key: { raw: "not-prefixed" }, // pragma: allowlist secret
        safe: "hello",
      },
      cfg,
    );
    expect(out).toEqual({
      password: ["[REDACTED:secret]", "[REDACTED:secret]"],
      api_key: { raw: "[REDACTED:secret]" },
      safe: "hello",
    });
  });

  it("preserves valid JSON when capturing nested containers under secret keys", () => {
    setCaptureMcpDefault(true);
    const captured = captureMcpToolResult({
      structuredContent: {
        password: ["hunter2"], // pragma: allowlist secret
        api_key: { raw: "not-prefixed" }, // pragma: allowlist secret
        safe: "hello",
      },
    });
    const rawJson = captured[MCP_STRUCTURED_CONTENT_ATTR] as string;
    expect(() => JSON.parse(rawJson)).not.toThrow();
    expect(JSON.parse(rawJson)).toEqual({
      api_key: { raw: "[REDACTED:secret]" },
      password: ["[REDACTED:secret]"],
      safe: "hello",
    });
  });

  it("redacts numeric and bigint values under secret keys while keeping booleans and nulls", () => {
    const cfg = buildRedactionConfig();
    const out = redactValue(
      {
        auth_token: 1234, // pragma: allowlist secret
        client_secret: 987654n, // pragma: allowlist secret
        password: true, // pragma: allowlist secret
        api_key: null, // pragma: allowlist secret
        secret_key: undefined, // pragma: allowlist secret
        safe_number: 42,
        safe_bigint: 99n,
      },
      cfg,
    );
    expect(out).toEqual({
      auth_token: "[REDACTED:secret]",
      client_secret: "[REDACTED:secret]",
      password: true,
      api_key: null,
      secret_key: undefined,
      safe_number: 42,
      safe_bigint: 99n,
    });
  });

  it("enforces task_id boundary length and character restrictions", () => {
    expect(validateTaskId("a".repeat(MAX_MCP_TASK_ID_LEN))).toBe("a".repeat(MAX_MCP_TASK_ID_LEN));
    expect(validateTaskId("a".repeat(MAX_MCP_TASK_ID_LEN + 1))).toBeNull();
    expect(validateTaskId("../escape")).toBeNull();
    expect(validateTaskId("task\nid")).toBeNull();
    expect(validateTaskId("task\x00id")).toBeNull();
  });

  it("allows init({ captureMcpStructuredContent: false }) to override env true", () => {
    process.env.AMUND_CAPTURE_MCP_STRUCTURED_CONTENT = "true";
    expect(isMcpCaptureEnabled()).toBe(true);
    amund.init({ captureMcpStructuredContent: false });
    expect(isMcpCaptureEnabled()).toBe(false);
    expect(captureMcpToolResult({ structuredContent: { ok: true } })).toEqual({});
  });
});
