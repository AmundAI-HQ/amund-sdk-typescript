/** A secret that straddles a size limit must not survive the cut. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { truncateText } from "../src/_internal/llm-io";
import { capBytes } from "../src/_internal/otel-provider";
import {
  buildRedactionConfig,
  redactForCut,
  redactValue,
  redactJsonText,
  redactString,
  setCutRedactionConfig,
} from "../src/_internal/redaction";
import { buildDocuments } from "../src/_internal/retrieval-documents";

const FAKE_VALUE = "ghp_" + "a1B2".repeat(9); // fabricated

beforeEach(() => setCutRedactionConfig(buildRedactionConfig()));
afterEach(() => setCutRedactionConfig(buildRedactionConfig()));

const CUTTERS: Array<[string, (s: string) => unknown, number]> = [
  ["llm text", (s) => truncateText(s), 4096],
  ["span field", (s) => capBytes(s, 1000), 1000],
  ["retrieved chunk", (s) => buildDocuments([{ pageContent: s, metadata: {} }] as never), 2048],
];

describe.each(CUTTERS)("%s", (_name, cut, limit) => {
  it.each([6, 20, 39])("drops a secret split after %i characters", (kept) => {
    const text = `${"x".repeat(limit - kept - 1)} ${FAKE_VALUE}${" tail".repeat(50)}`;
    const out = JSON.stringify(cut(text));
    expect(out).not.toContain(FAKE_VALUE.slice(0, 6));
    expect(out).toContain("xxxx");
  });
});

it("does not pull a split secret in when earlier matches shrink the text", () => {
  let text = "someone.with.a.long.name@example.com ".repeat(400).slice(0, 5000);
  text += `${"x".repeat(8192 - text.length - 20)} ${FAKE_VALUE}${" z".repeat(2500)}`;
  expect(redactForCut(text, 4096)).not.toContain(FAKE_VALUE.slice(0, 6));
});

const LONG_KEY = (() => {
  const label = "PRIVATE" + " KEY-----";
  return `-----BEGIN ${label}\n${"aB3/".repeat(800)}\n-----END ${label}`;
})();

describe.each([2048, 4096])("limit %i", (limit) => {
  it.each([
    ["long key", [LONG_KEY]],
    ["two long keys", [LONG_KEY, LONG_KEY]],
    ["many keys", Array<string>(250).fill(FAKE_VALUE)],
  ])("still fills the limit when redaction shortens the text: %s", (_name, secrets) => {
    const out = redactForCut(`start ${secrets.join(" ")}${" prose".repeat(5000)}`, limit);
    expect(out.startsWith("start [REDACTED:")).toBe(true);
    expect(out.length).toBeGreaterThanOrEqual(limit);
    expect(out).not.toContain("aB3/");
    expect(out).not.toContain(FAKE_VALUE.slice(0, 6));
  });
});

it.each(Array.from({ length: 12 }, (_, i) => i * 4))(
  "leaves no part of a secret wherever the window ends (shift %i)",
  (shift) => {
    // Far more secrets than the widest window holds, so every window ends in one.
    const out = redactForCut(`${"x".repeat(shift)} ${`${FAKE_VALUE} `.repeat(3000)}`, 4096);
    expect(out).toContain("[REDACTED:");
    expect(out).not.toContain(FAKE_VALUE.slice(0, 4));
  },
);

it("leaves text alone when redaction is off", () => {
  setCutRedactionConfig(buildRedactionConfig({ enabled: false }));
  const text = `${"x".repeat(4080)} ${FAKE_VALUE}`;
  expect(redactForCut(text, 4096)).toBe(text);
});

it("redacts everything under a secret key in JSON text", () => {
  const raw = JSON.stringify({ credentials: { user: "u1", value: "v1" }, n: 1 });
  expect(JSON.parse(redactJsonText(raw, buildRedactionConfig()))).toEqual({
    credentials: { user: "[REDACTED:secret]", value: "[REDACTED:secret]" },
    n: 1,
  });
});

it.each([true, false])("redacts a PEM block (closed: %s)", (closed) => {
  const label = "PRIVATE" + " KEY-----";
  const text = `a -----BEGIN ${label}\nProc-Type: 4\nMIIEabc+/=\n`;
  const out = redactString(closed ? `${text}-----END ${label} b` : text, buildRedactionConfig());
  expect(out).toBe(closed ? "a [REDACTED:api_key] b" : "a [REDACTED:api_key]");
});

// Fabricated, and joined at run time so no key-shaped literal is stored.
const BODY = "aB3dE".repeat(8);
const KEY = "[REDACTED:api_key]";
it.each([
  ["google", "AIza" + BODY.slice(0, 35), KEY],
  ["gitlab", "glpat-" + BODY.slice(0, 20), KEY],
  ["npm", "npm_" + BODY.slice(0, 36), KEY],
  ["hugging face", "hf_" + BODY.slice(0, 34), KEY],
  ["slack webhook", "https://hooks.slack.com/" + "services/T0/B0/" + BODY, KEY],
  ["aws signed url", "a?X-Amz-Signature=" + BODY + "&x=1", `a?${KEY}&x=1`],
  ["azure signed url", "a?sv=1&sig=" + BODY + "%3D", `a?sv=1${KEY}`],
  ["bearer", "got Bearer " + BODY + " back", `got ${KEY} back`],
  ["url login", "postgres://app:" + BODY + "@db/orders", `${KEY}db/orders`],
])("redacts the %s format", (_name, text, expected) => {
  expect(redactString(text, buildRedactionConfig())).toBe(expected);
});

// amund-agile#648: the same cases run against the Python SDK and the server.
const TOKEN = "f4k3".repeat(6); // fabricated
const CONTENTS = "sess-value-1";
const SECRET = "[REDACTED:secret]";

it.each([
  // Shortened: no closing bracket, so everything after the key goes.
  [
    `{"a": 1, "credentials": {"user": "${CONTENTS}", "x": ["${CONTENTS}`,
    `{"a": 1, "credentials": "${SECRET}"`,
  ],
  // Whole: only the container goes. Brackets inside strings do not count.
  [
    `x {"credentials": {"u": "}]\\"}", "v": "${CONTENTS}"}, "n": 1}`,
    `x {"credentials": "${SECRET}", "n": 1}`,
  ],
  [
    `x {"api_keys": 2, "auth_token": ["${CONTENTS}", {"b": []}], "n": 1}`,
    `x {"api_keys": 2, "auth_token": "${SECRET}", "n": 1}`,
  ],
  // JSON inside a JSON string.
  [
    `{"body": "{\\"credentials\\": {\\"u\\": \\"}${CONTENTS}\\"}, \\"n\\": 1}"}`,
    `{"body": "{\\"credentials\\": \\"${SECRET}\\", \\"n\\": 1}"}`,
  ],
  // A value cut before its closing quote.
  [`{"password": "two words ${CONTENTS}`, `{"password": "${SECRET}"`], // pragma: allowlist secret
  // A field named only "token".
  [`{"token": "${TOKEN}"}`, `{"token": "${SECRET}"}`],
  [`{"token": "${TOKEN}`, `{"token": "${SECRET}"`],
  [`{\\"token\\": \\"${TOKEN}\\"}`, `{\\"token\\": \\"${SECRET}\\"}`],
])("secret JSON values do not survive: %s", (text, expected) => {
  expect(redactString(text, buildRedactionConfig(), new Set(["secret_assignment"]))).toBe(expected);
});

it.each([
  '{"token": "Hello", "logprob": -0.1, "bytes": [72]}',
  '{"token": " internationalization"}',
  '{"token": "internationalization"}',
  '{"token": 1234567890123456, "max_tokens": 4096}',
  `{"next_token": "${TOKEN}", "tokens": {"input": 5}}`,
])("ordinary token fields are kept: %s", (text) => {
  expect(redactString(text, buildRedactionConfig(), new Set(["secret_assignment"]))).toBe(text);
});

it("handles a token key in a structured value", () => {
  const value = { token: TOKEN, logprobs: [{ token: "Hello" }], usage: { token: 5 } };
  expect(redactValue(value, buildRedactionConfig())).toEqual({ ...value, token: SECRET });
});

it("keeps contents under a secret key out of a shortened payload", () => {
  const raw = JSON.stringify({ credentials: { user: CONTENTS }, text: "x".repeat(5000) });
  const out = redactForCut(raw, 1000).slice(0, 1000);
  expect(out).not.toContain(CONTENTS);
  expect(out).toContain("xxxx");
});
