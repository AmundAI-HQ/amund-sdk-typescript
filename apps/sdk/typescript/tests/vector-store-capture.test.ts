/**
 * Tests for direct vector-store HTTP capture (amund-agile#576).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { disableHttpCapture, enableHttpCapture } from "../src/_internal/http-capture";
import { runAsync, type TraceState } from "../src/_internal/tracing";
import type { SpanData } from "../src/_internal/spans";
import { classifyHttpCall } from "../src/instrumentation/http-classifier";
import { AmundCallbackHandler } from "../src/langchain/callback-handler";

let server: http.Server;
let baseUrl = "";

async function inTrace(agentName: string, fn: () => Promise<void>): Promise<SpanData[]> {
  let state!: TraceState;
  await runAsync({ agentName }, async (handle) => {
    state = handle._state;
    await fn();
  });
  return state.completedSpans;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url?.includes("fail=1")) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream error" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", results: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("vector-store HTTP capture (amund-agile#576)", () => {
  beforeEach(() => {
    enableHttpCapture();
  });

  afterEach(() => {
    disableHttpCapture();
  });

  it("strips :port and ?query in classifyHttpCall", () => {
    expect(classifyHttpCall("localhost:6333", "/collections/docs/points/query?wait=true")).toBe(
      "retrieval",
    );
    expect(classifyHttpCall("127.0.0.1:6333", "/collections/docs/points?wait=true")).toBe("store");
    expect(
      classifyHttpCall(
        "localhost:8000",
        "/api/v2/tenants/default/databases/default/collections/kb/query?include=docs",
      ),
    ).toBe("retrieval");
    expect(
      classifyHttpCall(
        "127.0.0.1:8000",
        "/api/v2/tenants/default/databases/default/collections/kb/upsert",
      ),
    ).toBe("store");
    expect(classifyHttpCall("idx.svc.pinecone.io:443", "/records/namespaces/ns/search")).toBe(
      "retrieval",
    );
    expect(classifyHttpCall("idx.svc.pinecone.io", "/records/namespaces/ns/upsert")).toBe("store");
  });

  it("records Qdrant HTTP query, write, and failure without leaking secrets", async () => {
    const secretQuery = "TOP_SECRET_TS_QUERY"; // pragma: allowlist secret
    const secretKey = "pk-secret-ts-key-999"; // pragma: allowlist secret

    const captured = await inTrace("qdrant-ts", async () => {
      const r1 = await fetch(`${baseUrl}/collections/docs/points/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "api-key": secretKey },
        body: JSON.stringify({ query: [0.1, 0.2], text: secretQuery }),
      });
      await r1.text();
      expect(r1.status).toBe(200);

      const r2 = await fetch(`${baseUrl}/collections/docs/points?wait=true`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "api-key": secretKey },
        body: JSON.stringify({ points: [{ id: 1, vector: [0.1, 0.2] }] }),
      });
      await r2.text();
      expect(r2.status).toBe(200);

      const r3 = await fetch(`${baseUrl}/collections/docs/points/search?fail=1`, {
        method: "POST",
        body: JSON.stringify({ vector: [0.1, 0.2] }),
      });
      await r3.text();
      expect(r3.status).toBe(500);
    });

    const retSpans = captured.filter((s) => s.type === "retriever");
    const memSpans = captured.filter((s) => s.type === "memory");
    expect(retSpans).toHaveLength(2);
    expect(memSpans).toHaveLength(1);
    expect(retSpans[0]?.metadata?.memory_type).toBe("retrieval");
    expect(retSpans[0]?.metadata?.memory_op_type).toBe("retrieve");
    expect(retSpans[0]?.duration_ms).toBeTypeOf("number");
    expect(retSpans[1]?.status).toBe("failed");
    expect(retSpans[1]?.metadata?.["http.status_code"]).toBe(500);
    expect(memSpans[0]?.metadata?.memory_type).toBe("store");
    expect(memSpans[0]?.metadata?.memory_op_type).toBe("extract");

    const serialized = JSON.stringify(captured);
    expect(serialized).not.toContain(secretQuery);
    expect(serialized).not.toContain(secretKey);
  });

  it("records Chroma HTTP query, write, and failure", async () => {
    const captured = await inTrace("chroma-ts", async () => {
      const r1 = await fetch(
        `${baseUrl}/api/v2/tenants/default/databases/default/collections/kb/query`,
        {
          method: "POST",
          body: JSON.stringify({ query_texts: ["secret"] }),
        },
      );
      await r1.text();
      const r2 = await fetch(
        `${baseUrl}/api/v2/tenants/default/databases/default/collections/kb/add`,
        {
          method: "POST",
          body: JSON.stringify({ documents: ["secret doc"] }),
        },
      );
      await r2.text();
      const r3 = await fetch(
        `${baseUrl}/api/v2/tenants/default/databases/default/collections/kb/query?fail=1`,
        {
          method: "POST",
          body: JSON.stringify({ query_texts: ["fail"] }),
        },
      );
      await r3.text();
    });

    const retSpans = captured.filter((s) => s.type === "retriever");
    const memSpans = captured.filter((s) => s.type === "memory");
    expect(retSpans).toHaveLength(2);
    expect(memSpans).toHaveLength(1);
    expect(retSpans[1]?.status).toBe("failed");
  });

  it("suppresses duplicate span when called inside LangChain retriever callback", async () => {
    const handler = new AmundCallbackHandler();
    const captured = await inTrace("lc-dedup-ts", async () => {
      handler.handleRetrieverStart({ id: ["QdrantRetriever"] }, "hello", "run-1");
      const r = await fetch(`${baseUrl}/collections/kb/points/query`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await r.text();
      handler.handleRetrieverEnd([], "run-1");
    });

    const vecSpans = captured.filter((s) => s.type === "retriever" || s.type === "memory");
    expect(vecSpans).toHaveLength(1);
  });

  it("suppresses duplicate span for nested LangChain retriever opened with withParentSpan", async () => {
    const handler = new AmundCallbackHandler();
    const captured = await inTrace("lc-nested-dedup-ts", async () => {
      handler.handleChainStart({ id: ["RetrievalQA"] }, { query: "hi" }, "run-chain");
      handler.handleRetrieverStart({ id: ["QdrantRetriever"] }, "hello", "run-child", "run-chain");
      const r1 = await fetch(`${baseUrl}/collections/kb/points/query`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await r1.text();
      handler.handleRetrieverEnd([], "run-child");
      handler.handleChainEnd({ result: "ok" }, "run-chain");

      // Direct call after retriever ends must still be captured
      const r2 = await fetch(`${baseUrl}/collections/kb/points/query`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await r2.text();
    });

    const vecSpans = captured.filter((s) => s.type === "retriever" || s.type === "memory");
    expect(vecSpans).toHaveLength(2);
    expect(vecSpans.filter((s) => s.name.startsWith("POST "))).toHaveLength(1);
  });
});
