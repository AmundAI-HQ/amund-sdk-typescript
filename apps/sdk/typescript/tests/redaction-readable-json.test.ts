/** Redaction must not leave broken JSON when a match touches an escape. */
import { describe, expect, it } from "vitest";

import { buildRedactionConfig, redactJsonText } from "../src/_internal/redaction";

const config = buildRedactionConfig();

describe("a match that touches an escape", () => {
  it.each([
    ["Hi\na@b.com", "Hi\n[REDACTED:email]"],
    ["Hi\ta@b.com\nbye", "Hi\t[REDACTED:email]\nbye"],
    ["C:\\a@b.com", "C:\\[REDACTED:email]"],
    ['say "password=hunter2hunter2"', 'say "[REDACTED:secret]"'], // pragma: allowlist secret
  ])("leaves readable JSON for %j", (text, expected) => {
    const sent = redactJsonText(JSON.stringify({ note: text, [text]: 1 }), config);
    expect(JSON.parse(sent)).toEqual({ note: expected, [expected]: 1 });
  });

  it("leaves readable JSON when another language escaped the accents", () => {
    const sent = redactJsonText('{"a":"jos\\u00e9@b.com"}', config);
    expect(JSON.parse(sent)).toEqual({ a: "jos[REDACTED:email]" });
  });

  it("leaves the rest of the payload unchanged", () => {
    expect(
      redactJsonText(
        '{"id": 12345678901234567890, "x": 1.10, "n": "a\\nb", "t": "\\na@b.com"}',
        config,
      ),
    ).toBe('{"id": 12345678901234567890, "x": 1.10, "n": "a\\nb", "t": "\\n[REDACTED:email]"}');
  });

  it("still applies a custom pattern that spans JSON syntax", () => {
    const custom = buildRedactionConfig({ extraPatterns: ['"mrn": "\\d+'] });
    const sent = redactJsonText('{"mrn": "77", "t": "\\na@b.com"}', custom);
    expect(sent).not.toContain("77");
    expect(sent).not.toContain("a@b.com");
  });
});
