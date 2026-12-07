/**
 * Default ingest host: api.amundai.com is the default and, since 0.10.0, the
 * only production host the SDK knows.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_API_HOST, DEFAULT_ENDPOINT, PROD_API_HOSTS } from "../src/_internal/env";
import { deriveLogsEndpoint } from "../src/_internal/transport";

describe("default endpoint", () => {
  it("is the prod API on api.amundai.com", () => {
    expect(DEFAULT_API_HOST).toBe("api.amundai.com");
    expect(DEFAULT_ENDPOINT).toBe("https://api.amundai.com/api/v1/traces/batch");
  });

  it("recognises only api.amundai.com as the production API", () => {
    expect([...PROD_API_HOSTS]).toEqual(["api.amundai.com"]);
  });

  it("derives sibling endpoints on whichever prod host is configured", () => {
    expect(deriveLogsEndpoint(DEFAULT_ENDPOINT)).toBe("https://api.amundai.com/api/v1/logs/ingest");
    expect(deriveLogsEndpoint("https://api.example.test/api/v1/traces/batch")).toBe(
      "https://api.example.test/api/v1/logs/ingest",
    );
  });
});
