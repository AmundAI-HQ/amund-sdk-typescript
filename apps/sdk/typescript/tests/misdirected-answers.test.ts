/**
 * A sign-in page or proxy in front of the API must not look like success (amund-agile#661).
 *
 * Runs against real local servers: one answers with a redirect to a second host, the other is that
 * host's sign-in page.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as amund from "../src/index";

const KEY = `mhq_${"a".repeat(40)}`;

let servers: Server[] = [];
let pageRequests: string[] = [];
let warnings: string[] = [];

async function serve(
  status: number,
  headers: Record<string, string>,
  body: string,
  log?: string[],
): Promise<number> {
  const server = createServer((req, res) => {
    log?.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => res.writeHead(status, headers).end(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** Base URL that answers with the sign-in page (200) or a redirect to it. */
async function gate(status: number): Promise<string> {
  const page = await serve(200, { "Content-Type": "text/html" }, "<html>", pageRequests);
  if (status === 200) return `http://127.0.0.1:${page}`;
  const location = `http://localhost:${page}/login?token=hush`;
  return `http://127.0.0.1:${await serve(status, { Location: location }, "")}`;
}

function namesTheCause(text: string | null | undefined, status: number): void {
  expect(text).toContain(`HTTP ${status}`);
  expect(text).toContain("sign-in page or proxy");
  expect(text).not.toContain("hush");
}

beforeEach(() => {
  amund._resetForTesting();
  servers = [];
  pageRequests = [];
  warnings = [];
  vi.stubEnv("AMUND_API_KEY", "");
  vi.spyOn(console, "warn").mockImplementation((line: string) => void warnings.push(line));
});

afterEach(async () => {
  await amund.shutdown();
  amund._resetForTesting();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

describe.each([302, 307, 200])("an answer of HTTP %i that is not from the API", (status) => {
  it("recordOutcomeByKey resolves null and logs the cause once, without retrying", async () => {
    const endpoint = `${await gate(status)}/api/v1/traces/batch`;
    const event = { keyType: "ticket", keyValue: "1", success: true };

    expect(await amund.recordOutcomeByKey(event, { apiKey: KEY, endpoint })).toBeNull();

    const lines = warnings.filter((w) => w.includes("outcome"));
    expect(lines).toHaveLength(1);
    namesTheCause(lines[0], status);
    expect(lines[0]).toContain("This request was not saved");
    expect(pageRequests).toHaveLength(status === 200 ? 1 : 0);
  });

  it("getPrompt rejects with the cause", async () => {
    amund.init({ apiKey: KEY, endpoint: `${await gate(status)}/api/v1/traces/batch` });
    const error = await amund.getPrompt("triage").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(amund.PromptError);
    namesTheCause((error as Error).message, status);
  });

  it("traces and logs are counted as dropped, not sent", async () => {
    amund.init({ apiKey: KEY, endpoint: `${await gate(status)}/api/v1/traces/batch` });
    await amund.run("bot", async () => {
      amund.log("hello");
    });
    await amund.flush();

    const stats = amund.deliveryStats();
    expect(stats.spansSent).toBe(0);
    expect(stats.spansDropped).toBeGreaterThanOrEqual(2); // the run's span and the log line
    namesTheCause(stats.lastExportError, status);
    const drops = warnings.filter((w) => w.includes("dropped"));
    expect(drops.some((w) => w.includes("span(s)"))).toBe(true);
    expect(drops.some((w) => w.includes("log(s)"))).toBe(true);
    if (status !== 200) expect(pageRequests).toEqual([]);
  });
});
