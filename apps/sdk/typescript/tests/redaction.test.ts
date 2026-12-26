/**
 * Phase 6f Wave B G-02 — TypeScript SDK PII redaction.
 *
 * Coverage:
 *   - Pattern hits / misses for each catalogue key (mirrors Python SDK).
 *   - Config validation: mandatory-pattern lock, regex compile, caps.
 *   - JSON walker preserves non-string types, redacts string leaves.
 *   - Custom patterns produce `[REDACTED:custom]`.
 *   - Opt-out (`redaction.enabled = false`) emits raw strings client-side.
 *   - `init()` throws on disabling a mandatory pattern (no Client built).
 *   - Parity corpus: byte-equal output to server + Python SDK for every row.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as amund from "../src/index";
import {
  buildRedactionConfig,
  INDIA_PII_PATTERNS,
  MANDATORY_PATTERNS,
  PATTERN_ORDER,
  redactString,
  redactValue,
  DEPTH_MARKER,
  MAX_DEPTH,
} from "../src/_internal/redaction";
import { type BatchTransport } from "../src/_internal/transport";

const here = dirname(fileURLToPath(import.meta.url));
const PARITY_CORPUS_PATH = resolve(here, "./fixtures/parity_corpus.json");

interface ParityRow {
  id: string;
  input: string;
  expected_output: string;
  enabled_patterns: string[];
}

interface ParityCorpus {
  rows: ParityRow[];
}

/* ------------------------------------------------------------------------ */
/*  Test transport                                                           */
/* ------------------------------------------------------------------------ */

interface MockTransport {
  events: Array<Record<string, unknown>>;
}

function installMockTransport(): MockTransport {
  const state: MockTransport = { events: [] };
  const factory = (): BatchTransport => {
    return {
      track(event: Record<string, unknown>): boolean {
        state.events.push(event);
        return true;
      },
      flush(): Promise<void> {
        return Promise.resolve();
      },
      shutdown(): Promise<void> {
        return Promise.resolve();
      },
    } as unknown as BatchTransport;
  };
  amund._setTransportFactoryForTesting(factory);
  return state;
}

beforeEach(() => {
  amund._resetForTesting();
});

afterEach(() => {
  amund._resetForTesting();
});

/* ------------------------------------------------------------------------ */
/*  Pattern hit / miss matrix                                                */
/* ------------------------------------------------------------------------ */

describe("redactString — pattern hits", () => {
  const config = buildRedactionConfig();

  it("redacts an OpenAI sk- key", () => {
    // @spec: PHASE-6F-G02
    const out = redactString("key=sk-proj-AbCdEf1234567890ghIjKlMnOpQrStUv done", config);
    expect(out).toBe("key=[REDACTED:api_key] done");
  });

  it("redacts a Stripe sk_live_ key", () => {
    // @spec: PHASE-6F-G02
    // MHQ-973 changed this expectation. `api_key_prefixed` still fires first and
    // tags the key, but `secret_assignment` then consumes the whole
    // `secret=<value>` assignment, so the leading `secret=` disappears too. The
    // credential is no less redacted — the label is broader, and the key name
    // goes with it. Server and Python SDK produce byte-identical output.
    const out = redactString("secret=sk_live_51AbCdEfGhIjKlMnOpQrStUvWx end", config);
    expect(out).toBe("[REDACTED:secret] end");
  });

  it("redacts a bare Stripe sk_live_ key with no assignment context", () => {
    // @spec: PHASE-6F-G02
    // The companion to the case above: with no `key=` around it, the value-shaped
    // pattern is the only one that can fire, and it still does.
    const out = redactString("token is sk_live_51AbCdEfGhIjKlMnOpQrStUvWx end", config);
    expect(out).toBe("token is [REDACTED:api_key] end");
  });

  it("redacts an Amund av_ key", () => {
    // @spec: PHASE-6F-G02
    const out = redactString("av_fe9a2ea712345678abcdef0987654321", config);
    expect(out).toBe("[REDACTED:api_key]");
  });

  it("redacts a GitHub PAT", () => {
    // @spec: PHASE-6F-G02
    const out = redactString("ghp_1234567890abcdef1234567890abcdef1234", config);
    expect(out).toBe("[REDACTED:api_key]");
  });

  it("redacts an AWS access key id", () => {
    // @spec: PHASE-6F-G02
    const out = redactString("AKIAIOSFODNN7EXAMPLE in env", config);
    expect(out).toBe("[REDACTED:api_key] in env");
  });

  it("redacts a Slack bot token", () => {
    // @spec: PHASE-6F-G02
    const out = redactString("xoxb-1234567890-1234567890-AbCdEfGhIjKlMnOpQrStUvWx", config);
    expect(out).toBe("[REDACTED:api_key]");
  });

  it("redacts a JWT-shaped string", () => {
    // @spec: PHASE-6F-G02
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.xCJVoSi1q19SPSk7kKb6kYP8yU3yz7sLcG5bbqJyU2Q";
    expect(redactString(`Bearer ${jwt}`, config)).toBe("Bearer [REDACTED:jwt]");
  });

  it("redacts a Visa card that passes Luhn", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("Card 4111 1111 1111 1111 today", config)).toBe(
      "Card [REDACTED:credit_card] today",
    );
  });

  it("redacts an Amex card that passes Luhn", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("Charged 378282246310005", config)).toBe("Charged [REDACTED:credit_card]");
  });

  it("redacts an email", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("ping jane@example.com pls", config)).toBe("ping [REDACTED:email] pls");
  });

  it("redacts a US phone (dashed)", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("call 555-867-5309 back", config)).toBe("call [REDACTED:phone] back");
  });

  it("redacts a US phone (parens)", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("(415) 555-2671 line", config)).toBe("[REDACTED:phone] line");
  });

  it("redacts an E.164 international phone", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("intl +44 20 7946 0958 line", config)).toBe("intl [REDACTED:phone] line");
  });

  it("redacts a US SSN", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("ssn 123-45-6789 done", config)).toBe("ssn [REDACTED:ssn] done");
  });

  it("does NOT match invalid SSN prefixes (000, 666, 9XX)", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("000-12-3456", config)).toBe("000-12-3456");
    expect(redactString("666-12-3456", config)).toBe("666-12-3456");
    expect(redactString("912-34-5678", config)).toBe("912-34-5678");
  });

  it("does NOT match a 16-digit number that fails Luhn", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("digits 1234567890123456 fail", config)).toBe(
      "digits 1234567890123456 fail",
    );
  });

  it("does NOT match short api-key-shaped strings", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("sk-abc tiny", config)).toBe("sk-abc tiny");
  });

  it("does NOT touch clean text", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("Hello world!", config)).toBe("Hello world!");
  });

  it("returns empty string unchanged", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("", config)).toBe("");
  });

  it("ip_address is OFF by default", () => {
    // @spec: PHASE-6F-G02
    expect(redactString("from 192.168.1.42", config)).toBe("from 192.168.1.42");
  });

  it("ip_address redacts IPv4 when explicitly enabled via override", () => {
    // @spec: PHASE-6F-G02
    const enabled = new Set([...PATTERN_ORDER]);
    expect(redactString("from 192.168.1.42", config, enabled)).toBe("from [REDACTED:ip]");
  });

  it("ip_address redacts IPv6 but never clock times (amund-agile#603)", () => {
    // @spec: PHASE-6F-G02
    const enabled = new Set([...PATTERN_ORDER]);
    expect(
      redactString("from 2001:db8::1, fe80::1ff:fe23:4567:890a, ::ffff:10.0.0.1", config, enabled),
    ).toBe("from [REDACTED:ip], [REDACTED:ip], [REDACTED:ip]");
    const times = '{"date": "2026-12-19 12:00:00"} at 23:59:59.123, 2026-12-07T15:00:00.000Z';
    expect(redactString(times, config, enabled)).toBe(times);
  });
});

/* ------------------------------------------------------------------------ */
/*  Config validation                                                        */
/* ------------------------------------------------------------------------ */

describe("buildRedactionConfig — validation", () => {
  it("opt-out short-circuits all built-ins", () => {
    // @spec: PHASE-6F-G02
    const cfg = buildRedactionConfig({ enabled: false });
    expect(cfg.enabled).toBe(false);
    expect(cfg.enabledPatterns.size).toBe(0);
    expect(redactString("sk_live_51AbCdEfGhIjKlMnOpQrStUvWx", cfg)).toBe(
      "sk_live_51AbCdEfGhIjKlMnOpQrStUvWx",
    );
  });

  it("rejects disabling a mandatory pattern (api_key_prefixed)", () => {
    // @spec: PHASE-6F-G02
    expect(() => buildRedactionConfig({ disabledPatterns: ["api_key_prefixed"] })).toThrow(
      /api_key_prefixed/,
    );
  });

  it("rejects disabling jwt", () => {
    // @spec: PHASE-6F-G02
    expect(() => buildRedactionConfig({ disabledPatterns: ["jwt"] })).toThrow(/jwt/);
  });

  it("rejects disabling credit_card", () => {
    // @spec: PHASE-6F-G02
    expect(() => buildRedactionConfig({ disabledPatterns: ["credit_card"] })).toThrow(
      /credit_card/,
    );
  });

  it("rejects disabling ssn_us", () => {
    // @spec: PHASE-6F-G02
    expect(() => buildRedactionConfig({ disabledPatterns: ["ssn_us"] })).toThrow(/ssn_us/);
  });

  it("allows disabling email (non-mandatory)", () => {
    // @spec: PHASE-6F-G02
    const cfg = buildRedactionConfig({ disabledPatterns: ["email"] });
    expect(cfg.enabledPatterns.has("email")).toBe(false);
    expect(redactString("hi jane@example.com", cfg)).toBe("hi jane@example.com");
  });

  it("rejects more than 10 extra patterns", () => {
    // @spec: PHASE-6F-G02
    const eleven = Array.from({ length: 11 }, (_, i) => `X${i}`);
    expect(() => buildRedactionConfig({ extraPatterns: eleven })).toThrow(
      /too many redaction extra patterns/,
    );
  });

  it("rejects an extra pattern over 256 chars", () => {
    // @spec: PHASE-6F-G02
    const big = "a".repeat(257);
    expect(() => buildRedactionConfig({ extraPatterns: [big] })).toThrow(/256 chars/);
  });

  it("rejects an uncompilable extra regex", () => {
    // @spec: PHASE-6F-G02
    expect(() => buildRedactionConfig({ extraPatterns: ["["] })).toThrow(/failed to compile/);
  });

  it("applies a valid extra regex", () => {
    // @spec: PHASE-6F-G02
    const cfg = buildRedactionConfig({ extraPatterns: ["INTERNAL-\\w+"] });
    expect(redactString("hit INTERNAL-ABC done", cfg)).toBe("hit [REDACTED:custom] done");
  });

  it("MANDATORY_PATTERNS exposes the four locked keys", () => {
    // @spec: PHASE-6F-G02
    expect(MANDATORY_PATTERNS.has("api_key_prefixed")).toBe(true);
    expect(MANDATORY_PATTERNS.has("jwt")).toBe(true);
    expect(MANDATORY_PATTERNS.has("credit_card")).toBe(true);
    expect(MANDATORY_PATTERNS.has("ssn_us")).toBe(true);
    expect(MANDATORY_PATTERNS.size).toBe(4);
  });
});

/* ------------------------------------------------------------------------ */
/*  JSON walker                                                              */
/* ------------------------------------------------------------------------ */

describe("redactValue — JSON walker", () => {
  const config = buildRedactionConfig();

  it("redacts string leaves and preserves primitives", () => {
    // @spec: PHASE-6F-G02
    const out = redactValue(
      {
        prompt: "use sk-proj-AbCdEf1234567890ghIjKlMnOpQrStUv now",
        cost: 1.42,
        ok: true,
        nullable: null,
      },
      config,
    );
    expect(out).toEqual({
      prompt: "use [REDACTED:api_key] now",
      cost: 1.42,
      ok: true,
      nullable: null,
    });
  });

  it("recurses through arrays", () => {
    // @spec: PHASE-6F-G02
    const out = redactValue(["clean", "ping jane@example.com", 42], config);
    expect(out).toEqual(["clean", "ping [REDACTED:email]", 42]);
  });

  it("recurses through nested objects", () => {
    // @spec: PHASE-6F-G02
    const out = redactValue(
      {
        a: { b: { c: "send to jane@example.com please" } },
      },
      config,
    );
    expect(out).toEqual({
      a: { b: { c: "send to [REDACTED:email] please" } },
    });
  });

  it("walks to depth 64 and replaces anything deeper (server parity)", () => {
    // @spec: PHASE-6F-G02
    const nest = (leaf: unknown, containers: number): unknown => {
      let deep: unknown = leaf;
      for (let i = 0; i < containers; i++) deep = { x: deep };
      return deep;
    };
    const leafOf = (v: unknown): unknown => {
      let cur = v;
      while (typeof cur === "object" && cur !== null) cur = (cur as { x: unknown }).x;
      return cur;
    };
    expect(MAX_DEPTH).toBe(64);
    const email = "jane@example.com";
    expect(leafOf(redactValue(nest(email, 64), config))).toBe("[REDACTED:email]");
    expect(leafOf(redactValue(nest(email, 65), config))).toBe(DEPTH_MARKER);
    expect(DEPTH_MARKER).toBe("[REDACTED:depth]");
    // Non-string scalars past the limit are replaced too, like the server.
    expect(leafOf(redactValue(nest(7, 65), config))).toBe(DEPTH_MARKER);
    expect(leafOf(redactValue(nest(7, 64), config))).toBe(7);
  });

  it("applies the depth limit through arrays", () => {
    // @spec: PHASE-6F-G02
    let deep: unknown = "jane@example.com";
    for (let i = 0; i < 65; i++) deep = [deep];
    let out = redactValue(deep, config) as unknown[];
    for (let i = 0; i < 64; i++) out = out[0] as unknown[];
    expect(out).toEqual([DEPTH_MARKER]);
  });

  it("returns input unchanged when redaction is disabled", () => {
    // @spec: PHASE-6F-G02
    const cfg = buildRedactionConfig({ enabled: false });
    const obj = { msg: "send sk_live_51AbCdEfGhIjKlMnOpQrStUvWx" };
    expect(redactValue(obj, cfg)).toBe(obj);
  });
});

/* ------------------------------------------------------------------------ */
/*  init() validation propagation                                            */
/* ------------------------------------------------------------------------ */

describe("init() — redaction validation", () => {
  it("throws when disabling jwt; no client constructed", () => {
    // @spec: PHASE-6F-G02
    expect(() =>
      amund.init({
        apiKey: "av_test_123",
        redaction: { disabledPatterns: ["jwt"] },
      }),
    ).toThrow(/jwt/);
    // No singleton → flush is a silent no-op (returns undefined).
    return amund.flush();
  });

  it("throws on uncompilable extra pattern", () => {
    // @spec: PHASE-6F-G02
    expect(() =>
      amund.init({
        apiKey: "av_test_123",
        redaction: { extraPatterns: ["["] },
      }),
    ).toThrow(/failed to compile/);
  });

  it("track() with default redaction redacts api keys before transport", () => {
    // @spec: PHASE-6F-G02
    const transport = installMockTransport();
    amund.init({ apiKey: "av_test_123" });
    amund.track({
      agentId: "lead-qual",
      runData: {
        input: "use sk-proj-AbCdEf1234567890ghIjKlMnOpQrStUv now",
        ok: true,
      },
    });
    expect(transport.events).toHaveLength(1);
    const event = transport.events[0] as Record<string, unknown>;
    expect(event.input).toBe("use [REDACTED:api_key] now");
    expect(event.ok).toBe(true);
  });

  it("track() with redaction.enabled=false emits raw values (server still applies floor)", () => {
    // @spec: PHASE-6F-G02
    const transport = installMockTransport();
    amund.init({
      apiKey: "av_test_123",
      redaction: { enabled: false },
    });
    amund.track({
      agentId: "lead-qual",
      runData: {
        input: "use sk-proj-AbCdEf1234567890ghIjKlMnOpQrStUv now",
      },
    });
    expect(transport.events).toHaveLength(1);
    const event = transport.events[0] as Record<string, unknown>;
    expect(event.input).toBe("use sk-proj-AbCdEf1234567890ghIjKlMnOpQrStUv now");
  });

  it("track() with custom extra pattern emits [REDACTED:custom]", () => {
    // @spec: PHASE-6F-G02
    // The custom regex `INTERNAL-[\w-]+` greedily eats ABC-42 (since \w
    // alone stops at the dash, we widen the class to match the spec
    // scenario's intent of the whole token redacting to `[REDACTED:custom]`).
    const transport = installMockTransport();
    amund.init({
      apiKey: "av_test_123",
      redaction: { extraPatterns: ["INTERNAL-[\\w-]+"] },
    });
    amund.track({
      agentId: "lead-qual",
      runData: { msg: "INTERNAL-ABC-42 done" },
    });
    const event = transport.events[0] as Record<string, unknown>;
    expect(event.msg).toBe("[REDACTED:custom] done");
  });
});

/* ------------------------------------------------------------------------ */
/*  Parity corpus                                                            */
/* ------------------------------------------------------------------------ */

describe("parity corpus", () => {
  const corpus: ParityCorpus = JSON.parse(readFileSync(PARITY_CORPUS_PATH, "utf8"));

  for (const row of corpus.rows) {
    it(`row ${row.id}`, () => {
      // @spec: PHASE-6F-G02
      const config = buildRedactionConfig();
      const enabled = row.enabled_patterns.length === 0 ? undefined : new Set(row.enabled_patterns);
      const out = redactString(row.input, config, enabled);
      expect(out).toBe(row.expected_output);
    });
  }
});

// MHQ-1412 — identifiers are not PII (dogfood 2026-10-18, groups A/D/F).
describe("identifiers survive the digit-run patterns", () => {
  const config = buildRedactionConfig();
  const ids = [
    '{"id": "bc41d39b-d298-4de5-83ba-0c4576313225"}',
    '{"duplicate_of_span_id": "40128888-8888-1881-286c-7f355e8c7903"}',
    "trace_id=50df6d43791e4443b23f7f4576313225",
    "span 4c4155551234abcd",
  ];
  for (const text of ids) {
    it(`keeps ${text}`, () => {
      expect(redactString(text, config)).toBe(text);
    });
  }

  const pii: Array<[string, string]> = [
    [
      "call 415-555-1234 re 2d16e332-1935-4a18-8568-ddf9431a1c3c",
      "call [REDACTED:phone] re 2d16e332-1935-4a18-8568-ddf9431a1c3c",
    ],
    ["card 4111111111111111", "card [REDACTED:credit_card]"],
    ["ssn 123-45-6789", "ssn [REDACTED:ssn]"],
    ["deadbeefdeadbeef12@example.com", "[REDACTED:email]"],
    ["ghp_1234567890abcdef1234567890abcdef1234", "[REDACTED:api_key]"], // pragma: allowlist secret
  ];
  for (const [input, expected] of pii) {
    it(`still redacts ${input}`, () => {
      expect(redactString(input, config)).toBe(expected);
    });
  }
});

/* ------------------------------------------------------------------------ */
/*  WP-12 provider-key parity table, shared with the Python SDK + the server  */
/* ------------------------------------------------------------------------ */

const PROVIDER_KEYS_PATH = resolve(here, "../../shared-fixtures/redaction_provider_keys.json");

interface ProviderKeyRow {
  id: string;
  input: string;
  expected_output: string;
}

const providerKeyRows: ProviderKeyRow[] = (
  JSON.parse(readFileSync(PROVIDER_KEYS_PATH, "utf-8")) as { rows: ProviderKeyRow[] }
).rows;

describe("provider-key parity table", () => {
  it("has positive and negative rows", () => {
    // @spec: PHASE-6F-G02
    expect(providerKeyRows.some((r) => r.input !== r.expected_output)).toBe(true);
    expect(providerKeyRows.some((r) => r.input === r.expected_output)).toBe(true);
  });

  it.each(providerKeyRows.map((r) => [r.id, r] as const))("%s", (_id, row) => {
    // @spec: PHASE-6F-G02
    const cfg = buildRedactionConfig();
    expect(redactString(row.input, cfg)).toBe(row.expected_output);
  });
});

describe("amund-agile#446 & #451 — JSON secret_assignment & India PII pack", () => {
  it("preserves JSON structure when secret_assignment matches an unquoted value", () => {
    const cfg = buildRedactionConfig();
    const raw = JSON.stringify({ sample: { k: "password=hunter2" }, ok: true });
    const redacted = redactString(raw, cfg);
    expect(JSON.parse(redacted)).toEqual({ sample: { k: "[REDACTED:secret]" }, ok: true });
  });

  // Shared fixture table for amund-agile#610 (kept in lockstep with API + Python SDK).
  const jsonSecretFixtures: Array<{
    name: string;
    raw: string;
    forbidden: string[];
    expected: Record<string, unknown>;
  }> = [
    {
      name: "plain_json_quoted_keys",
      raw: '{"user": "a@b.com", "password": "hunter2", "api_key": "sk-test-123", "n": 1}', // pragma: allowlist secret
      forbidden: ["hunter2", "sk-test-123", "a@b.com"],
      expected: {
        user: "[REDACTED:email]",
        password: "[REDACTED:secret]",
        api_key: "[REDACTED:secret]",
        n: 1,
      },
    },
    {
      name: "compact_json_quoted_keys",
      raw: '{"password":"hunter2","api_key":"sk-test-123","n":1}',
      forbidden: ["hunter2", "sk-test-123"],
      expected: { password: "[REDACTED:secret]", api_key: "[REDACTED:secret]", n: 1 },
    },
    {
      name: "quoted_key_numeric_value",
      raw: '{"password": 12345, "ok": true}',
      forbidden: ["12345"],
      expected: { password: "[REDACTED:secret]", ok: true },
    },
    {
      name: "unquoted_value_regression_446",
      raw: '{"sample": {"k": "password=hunter2"}, "ok": true}',
      forbidden: ["hunter2"],
      expected: { sample: { k: "[REDACTED:secret]" }, ok: true },
    },
    {
      name: "hhmmss_not_ipv6_regression_603",
      raw: '{"time": "12:00:00", "password": "hunter2"}',
      forbidden: ["hunter2"],
      expected: { time: "12:00:00", password: "[REDACTED:secret]" },
    },
  ];

  it.each(jsonSecretFixtures)(
    "amund-agile#610: preserves valid JSON for $name",
    ({ raw, forbidden, expected }) => {
      const cfg = buildRedactionConfig();
      const withIp = new Set([...cfg.enabledPatterns, "ip_address"]);
      const redacted = redactString(raw, cfg, withIp);
      for (const secret of forbidden) {
        expect(redacted).not.toContain(secret);
      }
      expect(JSON.parse(redacted)).toEqual(expected);
    },
  );

  it("amund-agile#610: redacts escaped and double-encoded JSON while keeping valid JSON", () => {
    const cfg = buildRedactionConfig();

    const prompt = 'Context: {\\"password\\": \\"hunter2\\", \\"api_key\\": \\"sk-test-123\\"}';
    const out = redactString(prompt, cfg);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("sk-test-123");
    expect(out).toBe(
      'Context: {\\"password\\": \\"[REDACTED:secret]\\", \\"api_key\\": \\"[REDACTED:secret]\\"}',
    );

    const once = JSON.stringify({
      prompt: JSON.stringify({ password: "hunter2", api_key: "sk-test-123", n: 1 }),
    });
    const outOnce = redactString(once, cfg);
    expect(outOnce).not.toContain("hunter2");
    expect(outOnce).not.toContain("sk-test-123");
    const parsedOnce = JSON.parse(outOnce) as { prompt: string };
    expect(JSON.parse(parsedOnce.prompt)).toEqual({
      password: "[REDACTED:secret]",
      api_key: "[REDACTED:secret]",
      n: 1,
    });

    const twice = JSON.stringify({
      outer: JSON.stringify({
        inner: JSON.stringify({ password: "hunter2", api_key: "sk-test-123" }),
      }),
    });
    const outTwice = redactString(twice, cfg);
    expect(outTwice).not.toContain("hunter2");
    expect(outTwice).not.toContain("sk-test-123");
    const outer = JSON.parse(outTwice) as { outer: string };
    const inner = JSON.parse(outer.outer) as { inner: string };
    expect(JSON.parse(inner.inner)).toEqual({
      password: "[REDACTED:secret]",
      api_key: "[REDACTED:secret]",
    });
  });

  it("redacts Aadhaar and PAN by default, and UPI only with the pack", () => {
    const cfg = buildRedactionConfig();
    const text = "aadhaar 2341 2345 1235 pan ABCPE1234F upi user.name@okaxis";
    const byDefault = "aadhaar [REDACTED:aadhaar] pan [REDACTED:pan] upi user.name@okaxis";
    expect(redactString(text, cfg)).toBe(byDefault);

    // The pack still works, with or without the defaults, and never redacts twice.
    const whole = byDefault.replace("user.name@okaxis", "[REDACTED:upi]");
    for (const on of [
      INDIA_PII_PATTERNS,
      new Set([...INDIA_PII_PATTERNS, ...cfg.enabledPatterns]),
    ]) {
      expect(redactString(text, cfg, on)).toBe(whole);
      expect(redactString(whole, cfg, on)).toBe(whole);
    }

    // The custom patterns the docs used to suggest see already redacted text.
    const docs = buildRedactionConfig({
      extraPatterns: ["\\b[2-9]\\d{3}[\\s-]?\\d{4}[\\s-]?\\d{4}\\b", "\\b[A-Z]{5}\\d{4}[A-Z]\\b"],
    });
    expect(redactString(text, docs)).toBe(byDefault);
  });

  it("can turn Aadhaar and PAN off, and leaves numbers alone", () => {
    const off = buildRedactionConfig({ disabledPatterns: ["aadhaar_in", "pan_in"] });
    const text = "aadhaar 234123451235 pan ABCPE1234F";
    expect(redactString(text, off)).toBe(text);
    // Only text is read: a number that happens to pass the checksum stays.
    expect(redactValue({ n: 234123451235 }, buildRedactionConfig())).toEqual({ n: 234123451235 });
  });
});

const india = JSON.parse(
  readFileSync(resolve(here, "../../shared-fixtures/redaction_india_ids.json"), "utf-8"),
) as { rows: ProviderKeyRow[]; opt_in_patterns: string[]; opt_in_rows: ProviderKeyRow[] };

describe("Indian identifiers, shared with the Python SDK and the server (amund-agile#324)", () => {
  it.each(india.rows.map((r) => [r.id, r] as const))("%s", (_id, row) => {
    expect(redactString(row.input, buildRedactionConfig())).toBe(row.expected_output);
  });

  // Mobiles and UPI IDs, once their keys are added as extra patterns.
  it.each(india.opt_in_rows.map((r) => [r.id, r] as const))("opt-in: %s", (_id, row) => {
    const cfg = buildRedactionConfig({ extraPatterns: india.opt_in_patterns });
    expect(redactString(row.input, cfg)).toBe(row.expected_output);
  });

  it("takes an opt-in key beside own patterns, without using one up", () => {
    const own = Array.from({ length: 10 }, (_, i) => `ACC-${i}\\d+`);
    const cfg = buildRedactionConfig({ extraPatterns: ["phone_in", ...own] });
    expect(redactString("98765 43210 ACC-123 phone_in", cfg)).toBe(
      "[REDACTED:phone] [REDACTED:custom] phone_in",
    );
    // Built-ins off: the one asked for by name still runs, and still keeps IDs whole.
    const alone = buildRedactionConfig({ enabled: false, extraPatterns: ["phone_in"] });
    const text = "98765 43210 a@b.com bc41d39a-1234-4de5-83ba-919876543210";
    expect(redactValue({ q: text, password: "x" }, alone)).toEqual({
      q: "[REDACTED:phone] a@b.com bc41d39a-1234-4de5-83ba-919876543210",
      password: "x",
    });
  });
});

describe("secrets in headers and printed dicts", () => {
  const cases = JSON.parse(
    readFileSync(resolve(here, "./fixtures/secret_header_cases.json"), "utf8"),
  ) as [string, string][];
  it.each(cases)("redacts %s whole", (text, expected) => {
    expect(redactString(text, buildRedactionConfig())).toBe(expected);
  });
});
