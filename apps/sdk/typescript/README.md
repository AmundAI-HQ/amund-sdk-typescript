# Amund TypeScript SDK

Unified observability for AI agents and infrastructure — Node backend, one SDK.

> **0.10.0 is a clean break from the pre-rebrand names.** Every public export,
> environment variable, OTLP attribute, HTTP header and User-Agent uses the Amund
> name only, with no aliases. Environment variables are `AMUND_*`
> (`AMUND_API_KEY`, `AMUND_ENDPOINT`, …). Upgrading from an older release: see
> the rename table in [CHANGELOG.md](CHANGELOG.md).

**Requires Node.js 18.19+ or 20.6+.**

> **Built for Node; safe to bundle for the browser.** The full feature set
> targets Node.js backends (Node 18.19+ or 20.6+). Bundlers that build for
> the browser automatically resolve the `"browser"` export condition to a
> browser-safe build — no aliasing, no `resolve.fallback`, no config of any
> kind on your side. This matters in practice for full-stack frameworks
> (Next.js, Remix, SvelteKit) where the same import is compiled for both
> the server and the client.
>
> In that browser build, `run()` / `span()` / `track()` / `record()` and W3C
> `traceparent` propagation behave exactly as documented, with traces sent
> over Amund's JSON transport. Three things are Node-only and quietly
> inactive in a browser, because they have no browser equivalent:
> OpenTelemetry OTLP span export, database capture (pg / mysql2
> instrumentation), and zero-config adapter auto-detect — which hooks
> `require()`, and a browser has none. The SDK says so once on `init()`
> rather than leaving you to wonder.
>
> This is bundle compatibility for full-stack apps, not a client-side
> analytics product: there is no session replay, no RUM, and no
> browser-specific instrumentation.

## Install

```bash
npm install @amundai/sdk
```

Adapters are peer dependencies — install only the SDKs you actually
use (`@anthropic-ai/sdk`, `@anthropic-ai/claude-agent-sdk`,
`@openai/agents`, `@langchain/core`, `@langchain/langgraph`, `ai`).
Nothing else is pulled in for adapters you don't use.

## Quick Start

```ts
import * as amund from "@amundai/sdk";

amund.init({ apiKey: process.env.AMUND_API_KEY });

amund.record({
  agent: "lead-qualifier",
  success: true,
  outcome: "qualified",
  cost: 0.043,
});
```

Or trace a multi-step run:

```ts
await amund.run({ agentName: "lead-qualifier" }, async (handle) => {
  await amund.spanAsync({ name: "fetch-lead", type: "tool" }, async () => {
    /* ... */
  });
  handle.setOutcome(true, "qualified");
});
```

`record()`/`run()`/`span()` all send real OpenTelemetry spans over OTLP
by default — see [Transport](#transport) below.

## Linking runs to business records and versions

Four small calls let Amund tie a run to the record it worked on and to the
code that produced it. All are optional, additive, and never throw.

```ts
amund.init({ apiKey: process.env.AMUND_API_KEY, agentVersion: "2026.10.1" });

await amund.runTraced(
  {
    agentName: "support-triage",
    recordKeys: { zendesk_ticket: "4812" }, // known when the run starts
    agentVersion: "2026.10.2-canary", // overrides the init() default for this run
  },
  async () => {
    amund.linkRecord("github_pr", 1123); // or learned mid-run; calls accumulate

    await amund.spanAsync({ name: "classify", type: "llm" }, async () => {
      amund.setPrompt("triage-classifier", 7); // attached to this span
      /* ... */
    });
    amund.setPrompt("triage-router"); // version is optional; attached to the trace
  },
);
```

- `linkRecord(keyType, keyValue)` / `recordKeys` link the trace to a business
  record so an outcome reported later against that id can find the run. A key
  type is lower-cased and must match `^[a-z0-9][a-z0-9_.-]{0,63}$`; a value is a
  string or number of 1-256 characters. A trace keeps at most 20 keys. Invalid
  pairs are dropped with a one-time warning, never thrown.
  **Use opaque ids (a ticket number, an order id), not personal data** such as an
  email address or a name.
- `agentVersion` (on `init()` and per run, up to 128 characters) declares which
  release of the agent ran.
- `setPrompt(name, version?)` records which prompt a run used. Inside a
  `span()` it attaches to that span, otherwise to the trace. `version` is an
  integer of at least 1 or a whole-number string (`"3"`, `"v3"`); anything else is
  dropped with a one-time warning. Teams that keep prompts in code can omit it and rely on
  `agentVersion` or the git revision. At most 20 references per trace. OTLP
  carries one prompt reference per span, so if you set several inside one span only
  the last is exported — use one `span()` per prompt.
- All four are no-ops outside a trace.

**Git revision and service version** are picked up automatically, with no code.
The revision is the first of `AMUND_GIT_REVISION`, `GITHUB_SHA`, `CI_COMMIT_SHA`,
`RAILWAY_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT` or
`SOURCE_VERSION` that is set, otherwise `git rev-parse HEAD` — and that last step
runs only on Node, only when a `git` binary and checkout are present, and gives up
after 500 ms. It is never attempted in browser or edge bundles. **In a Docker image
there is usually no `.git` directory, so pass the revision in at build time**:

```dockerfile
ARG GIT_SHA
ENV AMUND_GIT_REVISION=$GIT_SHA
```

`service.version` is read from `OTEL_RESOURCE_ATTRIBUTES` (for example
`OTEL_RESOURCE_ATTRIBUTES=service.version=2.4.1`); there is no `init()` option for it.
Both are detected once at `init()` and cached.

## Run state (experimental)

Three calls tell Amund where a run stands, so it is scored at the right time:

```ts
await amund.runTraced({ agentName: "refund-agent" }, async () => {
  amund.markWaiting("human"); // or "external", "scheduled"
  const approved = await waitForApproval();
  /* ... */
});
```

- `markWaiting(reason)`: the run stays open and will continue. Sent straight away. When the
  run ends normally it no longer counts as waiting.
- `markEndedOpen()`: this run is ending, but a later run continues the work.
- `markDone()`: the work is finished. Only needed when the end of the run does not say so.

The last call in a run wins. All three are no-ops outside a trace and never throw. A run that
throws is still recorded as failed. With the OpenAI Agents SDK, a run through a wrapped `Runner`
that stops for a tool approval is marked as ended-open for you, unless you set an end state
yourself. If you use `AmundTraceProcessor` without a wrapped `Runner`, call `markEndedOpen()`.
These names may change before they are stable.

## Reporting outcomes from your backend

`recordOutcomeByKey` reports a business outcome against a record id, with no
active trace needed. Use the same id you passed to `linkRecord`.

```ts
await amund.recordOutcomeByKey({
  keyType: "zendesk_ticket",
  keyValue: "4812",
  success: true,
  outcome: "refunded",
});
```

Pass an array to send many events (100 per request). Transient errors (network,
timeout, 5xx, 429) are retried up to 3 times. If you do not pass `eventId`, the
SDK generates one before the first attempt, so a retry never double-writes. The
call resolves `null` on failure and never throws.

## Passing process context between agents (opt-in baggage)

To keep one business process together across agent hops, put the process id and
record keys in a W3C `baggage` header. Amund never does this for you, because
`baggage` is forwarded to every downstream service. Use it only on trusted
internal calls.

```ts
// caller
const headers = amund.injectProcessBaggage({}); // uses the active run's process id and record keys
await fetch(internalAgentUrl, { headers });

// receiver
const ctx = amund.extractProcessBaggage(req.headers); // links keys to the active run
```

## OTLP attribute names

Spans and the resource are exported with `amund.*` attributes only. `amund.harness.*` (below) is
the same namespace.

| Key                          | Where         |
| ---------------------------- | ------------- |
| `amund.agent`                | root span     |
| `amund.agent_version`        | root span     |
| `amund.app`                  | root span     |
| `amund.identity_source`      | root span     |
| `amund.thread_id`            | root span     |
| `amund.user_id`              | root span     |
| `amund.user_metadata`        | root span     |
| `amund.outcome.success`      | root span     |
| `amund.outcome.label`        | root span     |
| `amund.framework`            | root span     |
| `amund.source`               | root span     |
| `amund.record_key.<type>`    | root span     |
| `amund.span_type`            | every span    |
| `amund.cost_usd`             | span          |
| `amund.input_data`           | span          |
| `amund.output_data`          | span          |
| `amund.context_segments`     | span          |
| `amund.metadata.<key>`       | span          |
| `amund.prompt.name`          | span          |
| `amund.prompt.version`       | span          |
| `amund.prompt.link_source`   | span          |
| `amund.error_message`        | span          |
| `amund.exception_type`       | span          |
| `amund.process.service_name` | OTLP resource |

## Harness identity (Unreleased, track-only)

Optional fields that say which harness (prompts, skills, guardrails, memory, tool guidance, scripts,
subagents, plugins) a run executed under. Everything is optional; omitted fields cost nothing.

```ts
import { init, run, computeHarnessHash } from "@amundai/sdk";

init({ harnessHash: computeHarnessHash(["prompts", "skills"]), harnessVersion: "bot@2026.11.27" });
run(
  { agentName: "support", harnessChannelsChanged: ["prompt"], harnessParentHash: prevHash },
  () => {},
);
```

`harnessHash` and `harnessParentHash` are 64 lowercase hex characters. `harnessChannelsChanged`,
`harnessChannelsIncomplete` and `harnessParentHash` are dropped when there is no valid `harnessHash`.
`harnessRunRole: "probe"` marks optimizer test runs. Invalid values are dropped with a one-time warning,
never thrown. `computeHarnessHash` hashes raw file bytes (paths relative to `root`, default the
current directory) and returns `undefined` outside Node.

## Zero-config instrumentation

Once `amund.init()` runs (or `AMUND_API_KEY` is set in the environment),
the SDK scans for already-loaded — and lazily requires — supported
libraries and wraps them automatically. Today that covers
`@anthropic-ai/sdk` and the Vercel AI SDK (`ai`); every call already
loaded or `require()`d after init gets traced with no further code
changes. Opt out with `AMUND_DISABLE_AUTO_DETECT=1`.

The other adapters below (`anthropic-agent-sdk`, `openai-agents`,
`langgraph`, `langchain`) don't have a zero-config path yet — call
their wrap function explicitly, once, at startup. The SDK logs a
one-time hint naming the exact call when it detects one of these
installed without being wrapped.

## Adapters

Each adapter is a separate subpath export so you only pull in what you
use.

### Supported versions

We verify two versions of each agent SDK — the declared floor and the
current latest. Versions between them are expected to work but are not
verified; below the floor is unsupported. Policy:
`engineering/SDK_VERSION_SUPPORT.md`.

Both ends are real checks, not lockfile trivia. `pnpm contract`
(`tests/contract/`) loads the actual installed package on every PR and
asserts the structural thing each adapter depends on — the export we patch,
the class we subclass, the function we replace. The nightly `latest-contract`
lanes in `.github/workflows/canary.yml` run the same assertions against
whatever upstream published most recently, so a breaking release surfaces the
night it ships rather than in a customer's process.

| Peer                             | Declared   | Floor (verified per PR) | Latest (verified nightly) |
| -------------------------------- | ---------- | ----------------------- | ------------------------- |
| `ai` (Vercel AI SDK)             | `>=7.0.0`  | 7.0.55                  | 7.0.55                    |
| `openai`                         | `>=6.0.0`  | 6.49.0                  | —                         |
| `@anthropic-ai/sdk`              | `>=0.90.0` | 0.96.0                  | —                         |
| `@anthropic-ai/claude-agent-sdk` | `>=0.3.0`  | 0.3.223                 | 0.3.223                   |
| `@openai/agents`                 | `>=0.2.0`  | 0.2.1                   | blocked — see below       |
| `@langchain/core`                | `>=1.0.0`  | 1.2.5                   | 1.2.5                     |
| `@langchain/langgraph`           | `>=1.0.0`  | 1.4.9                   | 1.4.9                     |

Floor and latest coincide today because the pins were just raised to the
newest verified versions; they diverge again as soon as upstream ships.

`@openai/agents` is held at the `0.2.x` line deliberately: 0.5.0 and later
require peer `zod ^4`, and this monorepo is on zod 3 (MHQ-935).

`openai` and `@anthropic-ai/sdk` have no nightly `latest` lane yet — their
floors are verified per PR, but nothing watches upstream for them (MHQ-930).

### `@amundai/sdk/anthropic` — Anthropic Messages API

```ts
import Anthropic from "@anthropic-ai/sdk";
import { wrapAnthropic } from "@amundai/sdk/anthropic";

const client = wrapAnthropic(new Anthropic());
// every messages.create call now emits an `llm` span automatically
```

Auto-installed by zero-config detection too — `wrapAnthropic()` is a
no-op on a client if a global auto-detect install is already active
(no double-recording). Pass `{ summarize: true }` to also emit a
sibling `memory` span per call.

### `@amundai/sdk/openai` — OpenAI (Chat Completions and Responses)

```ts
import OpenAI from "openai";
import { wrapOpenAI } from "@amundai/sdk/openai";

const client = wrapOpenAI(new OpenAI());
// chat.completions.create and responses.create each emit an `llm` span
```

`responses.create` is traced as `openai.responses.create` (0.7.0+). Streaming
(`stream: true`) is traced on both APIs: the span is recorded when the stream ends.
Chat Completions only reports usage on a stream with
`stream_options: { include_usage: true }`; without it the span has the model and
output but no tokens (`metadata.usage_unavailable`). `create()` still returns the
SDK's `APIPromise`, so `.withResponse()` / `.asResponse()` work on a wrapped
client. The `.stream()` helpers are not traced (they call the unwrapped client).

A stream returned from `amund.run()` and read afterwards (a streamed HTTP route)
keeps its trace open until the stream ends, for this adapter, `wrapAnthropic` and
the Vercel AI adapter.

### `@amundai/sdk/anthropic-agent-sdk` — Claude Agent SDK

Wrap the package's top-level `query` and call the returned function in its
place. The trace's root span is the agent (it carries the served model; pass
`defaultAgentName` to name it, and a surrounding `run("app")` becomes the app
label); under it come per-call **llm** spans (with `context_segments`), **tool**
spans, **subagent.spawn** spans for Task-tool fan-out, and **hook** spans.
`AMUND_AGENT_IDENTITY=legacy` restores the extra `anthropic-agent-sdk.agent` span.

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { wrapClaudeAgentQuery } from "@amundai/sdk/anthropic-agent-sdk";

const tracedQuery = wrapClaudeAgentQuery(query);

for await (const message of tracedQuery({ prompt: "research the 2026 RLHF landscape" })) {
  // your code unchanged — spans flow to Amund as a side-effect
}
```

The returned value is still a `Query`: `interrupt()`, `setPermissionMode()`
and every other control method are forwarded to the real one, so wrapping
costs you nothing at the call site.

Why a wrapper rather than zero-config auto-detect: the package's `query`
export is read-only and non-configurable, so there is nothing to patch in
place — the same constraint the Vercel AI adapter hit. Auto-detect notices
the package and logs a one-time hint pointing here.

### `@amundai/sdk/openai-agents` — OpenAI Agents SDK

Wraps `Runner` from `@openai/agents`. Emits an outer **agent** span,
**llm** + **tool** spans, **subagent.spawn**-shaped spans for
`handoff` events, and **guardrail** spans with pass/fail status.

```ts
import { Runner, Agent } from "@openai/agents";
import { wrapRunnerWithFullInstrumentation } from "@amundai/sdk/openai-agents";

const raw = new Runner();
const { runner, dispose } = wrapRunnerWithFullInstrumentation(raw);
const agent = new Agent({ name: "triage", model: "gpt-4o" /* ... */ });
await runner.run(agent, userInput);
dispose();
```

### `@amundai/sdk/langgraph` — LangGraph JS

`AmundCallbackHandler`, a `BaseCallbackHandler` you pass via
`callbacks`. Emits **agent** spans per chain (nested chains nest
properly), **llm** + **tool** spans, and aggregates streaming tokens
onto the parent llm span rather than emitting per-token spans.

```ts
import { AmundCallbackHandler } from "@amundai/sdk/langgraph";

const handler = new AmundCallbackHandler();
const result = await graph.invoke(input, { callbacks: [handler] });
```

### `@amundai/sdk/langchain` — plain LangChain (chains, LLMs, tools, retrievers)

`AmundCallbackHandler` for `@langchain/core` outside a LangGraph graph
— a structural sibling of the `langgraph` adapter, not a subclass.
Doesn't auto-create a trace when none is active; wrap the invocation in
`amund.run()`.

```ts
import { AmundCallbackHandler } from "@amundai/sdk/langchain";
import * as amund from "@amundai/sdk";

const handler = new AmundCallbackHandler({ agentName: "my-agent" });
await amund.run({ agentName: "my-agent" }, async () => {
  await chain.invoke(input, { callbacks: [handler] });
});
```

### `@amundai/sdk/vercel-ai` — Vercel AI SDK

One `llm` span per top-level `streamText` / `generateText` /
`generateObject` invocation (in a trace of its own when no `run()` is open),
with tokens and cost, plus a `tool` span per tool result. A streamed route can
return `result.toUIMessageStreamResponse()` from inside `amund.run()`: the trace
stays open until the stream ends. **Not** zero-config auto-detected — `ai`'s
named exports are non-configurable getters on its module namespace (it
ships pure ESM), so there is nothing a monkey-patch can reassign, unlike
`@anthropic-ai/sdk`'s `Messages.prototype.create`. Resolve traced
replacement functions once and call those instead of `ai`'s own:

```ts
import { createTracedVercelAI } from "@amundai/sdk/vercel-ai";

const { streamText, generateText, generateObject } = await createTracedVercelAI();
// use streamText(...) / generateText(...) / generateObject(...) exactly
// like ai's own — same call signature, same return shape.
```

#### Use the AI SDK's own telemetry

Prefer to keep importing `generateText` / `streamText` from `ai`? Send the AI
SDK's own OpenTelemetry spans to Amund instead. `ai@7` emits them through an
integration from [`@ai-sdk/otel`](https://www.npmjs.com/package/@ai-sdk/otel)
(an optional peer dependency — install it yourself), so pass that class in:

```ts
import { generateText } from "ai";
import { LegacyOpenTelemetry } from "@ai-sdk/otel";
import * as amund from "@amundai/sdk";
import { amundTelemetry } from "@amundai/sdk/vercel-ai";

amund.init({ apiKey: process.env.AMUND_API_KEY });

await generateText({
  model,
  prompt,
  telemetry: amundTelemetry({
    integration: LegacyOpenTelemetry, // or OpenTelemetry (GenAI semconv names)
    functionId: "support-agent", // also names the agent for a root span
    threadId, // -> ai.telemetry.metadata.thread_id
    userId, // -> ai.telemetry.metadata.user_id
  }),
});
```

- Spans (`ai.generateText`, `ai.generateText.doGenerate`, `ai.toolCall`, ...) go
  through the same sampling, redaction and OTLP exporter as the rest of the SDK.
  Amund's tracer is private: your own OpenTelemetry setup is not touched and does
  not see these spans.
- Needs `amund.init()` first. Otherwise (and in the browser build) it returns
  `{ isEnabled: false }` and prints one warning. It never throws.
- Inside `amund.run()` the AI SDK spans join that trace.
- Use this **or** `createTracedVercelAI()` for a given call, not both.
- Need a bare tracer (for `new OpenTelemetry({ tracer, ...options })` or a
  pre-v7 `ai`)? `amundTracer()` returns one.

### `@amundai/sdk/integrations/pino` — pino log forwarding

Ship pino log lines to Amund, auto-correlated with the active trace.

```ts
import pino from "pino";
import { amundPinoDestination } from "@amundai/sdk/integrations/pino";

const logger = pino(
  { level: "info" },
  pino.multistream([{ stream: process.stdout }, { stream: amundPinoDestination() }]),
);
```

### Shared metadata schema

The agent-SDK adapters (`anthropic-agent-sdk`, `openai-agents`,
`langgraph`, `langchain`) tag every span with
`metadata.adapter ∈ {"anthropic-agent-sdk", "openai-agents", "langgraph-js", "langchain-js"}`.
Span types use the same vocabulary regardless of source adapter —
dashboards never branch on adapter origin. `subagent.spawn` and `hook`
are modeled as `type=agent` + `metadata.spawn_kind="subagent"` and
`type=tool` + `metadata.tool_kind="hook"` respectively until the
backend `SpanType` enum gains native variants.

## Fetching hosted prompts

```ts
import * as amund from "@amundai/sdk";

const prompt = await amund.getPrompt("triage"); // label "production"
await amund.getPrompt("triage", { version: 3 }); // or pin a version
const cached = await amund.getPrompt("triage", { cacheTtlSeconds: 60 }); // optional in-memory cache
const again = await amund.getPrompt("triage", { ifNoneMatch: prompt.etag });
if (again.notModified) {
  /* 304: only `etag` is set */
}
```

`getPrompt` is a thin GET: no retries, no fallback. It rejects with `PromptAccessError` (403, the key needs the
`prompts:read` scope), `PromptNotFoundError` (404) and `PromptRateLimitError` (429, `.retryAfter`);
network failures surface as `fetch`'s own error. Passing both `label` and `version` throws a
`TypeError`.

**Linking.** If a run is active when you call `getPrompt`, the run is linked to the returned
`name@version` (a prompt reference tagged `link_source: "fetch"`), so Amund can show which runs used
which managed version. This applies to a fresh fetch, an SDK cache hit, and a 304 when the SDK holds
the cached prompt for that selector. No active run means no link. Pass `{ link: false }` to opt out.
The first link in a process logs one info line. If you also call `setPrompt` with the same name and
version in the same span, one reference is kept and it is tagged "fetch".

We recommend caching in some form so Amund is not on your request hot path. You have three options:

1. **Call the API directly** on every use (the default). Responses carry `Cache-Control: max-age=30`.
2. **Use your own cache**, with a bundled fallback prompt if you want one.
3. **Pass `cacheTtlSeconds`** for a small process-local LRU. A fresh entry is returned without a
   request; a stale one is revalidated with `If-None-Match` (a 304 refreshes it). Errors are never
   masked by stale data, so keep your own fallback if you want one. Unset or `0` (the default) uses
   no cache, and passing your own `ifNoneMatch` bypasses it.
   `configurePromptCache({ maxEntries: 256 })` sets the size and `clearPromptCache()` empties it.

## Cost

`cost_usd` is computed automatically from the model + token counts on
every `llm` span the adapters above emit, using a bundled pricing
table — no separate call needed, and an explicit value the adapter
already knows (e.g. from a provider response) always wins over the
computed one. `record()` doesn't auto-compute — pass `cost` yourself
if you have it.

## Infra auto-capture (on by default since 0.7.0)

Inside an open `amund.run()` trace, the SDK records `db` spans for Postgres (`pg`), MySQL
(`mysql2`) and SQLite (`better-sqlite3`), `http` spans for `fetch` and `node:http`/`https`, and
`custom` publish spans for BullMQ and SQS — correlated with the active `amund.span()` through real
OpenTelemetry context propagation. Nothing is recorded when no trace is open. SQL is stored without
bound values and with inline literals replaced by `?`; HTTP spans are `METHOD host` only.

Opt out with `AMUND_CAPTURE_INFRA=0`, or per kind with `AMUND_CAPTURE_DB=0`,
`AMUND_CAPTURE_HTTP=0`, `AMUND_CAPTURE_QUEUE=0`. A trace keeps at most 200 db, 100 http and 100
queue spans; the rest become one summary span. Full details, including what is never recorded:
https://docs.amundai.com/sdk/infra-capture

A worker's run is separate from the run that queued the job. To join them, set
`AMUND_CAPTURE_QUEUE_CONSUMER=1` in the worker and wrap the handler:

```ts
new Worker("jobs", (job) => amund.continueFromBullMqJob(job, "jobs-worker", () => handleJob(job)));
// SQS: amund.continueFromSqsMessage(message, "jobs-worker", () => handleJob(message), { queueUrl })
```

The producer must have recorded the publish inside a run, because that is when the trace header is
added to the job. Like the other queue and database capture, that needs `require()` or
OpenTelemetry's import hook.

## Transport

`run()`/`span()`/`record()` emit real `@opentelemetry/sdk-trace-node`
spans over OTLP (protobuf+gzip) — the same transport architecture as
the Python SDK. `AMUND_LEGACY_TRANSPORT=1` reverts to a plain
JSON-over-fetch batcher as an escape hatch during a migration window;
you shouldn't need it. `track()`/`batchTrack()` are a lower-level,
non-trace-shaped escape hatch of their own — prefer `record()`.

Spans go to the Amund API at `https://api.amundai.com` by default. Set `AMUND_ENDPOINT` (or
`init({ endpoint })`) to send elsewhere.

## PII Redaction

Client-side redaction, **default-on**. Sensitive strings (API keys,
JWTs, credit-card numbers, SSNs, emails, phone numbers) are rewritten
to `[REDACTED:<kind>]` markers inside your process before any data
leaves for the Amund ingest endpoint. The same pattern catalogue ships
in the Python SDK and the server-side ingest layer.

```ts
import { init } from "@amundai/sdk";

init({
  apiKey: process.env.AMUND_API_KEY,
  redaction: {
    enabled: true, // default
    disabledPatterns: ["email"], // turn off email-only
    extraPatterns: ["INTERNAL-[\\w-]+"],
  },
});
```

- **Mandatory patterns cannot be disabled at the SDK.** Trying to
  disable `api_key_prefixed`, `jwt`, `credit_card`, or `ssn_us` makes
  `init()` throw at construction time.
- **Three built-in patterns are off by default.** Add `"phone_in"` (Indian
  mobiles without +91, such as `98765 43210`), `"upi_in"` (UPI IDs) or
  `"ip_address"` to `extraPatterns` to turn them on.
- **Invalid extra regexes throw at `init()`.** Each entry must compile
  via `new RegExp(...)`; the array must be ≤ 10 entries, each pattern
  ≤ 256 characters.
- **Disabling redaction at the SDK does NOT bypass the server.** The
  ingest layer always re-runs the mandatory pattern set before writing
  anything to durable storage.

| Key                 | Match                                                                                                                                | Replacement              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `api_key_prefixed`  | `sk-…`, `sk_(live\|test)_…`, `mhq_…`, `ghp_…`, `xox[bopsa]-…`, `AKIA…`, etc.                                                         | `[REDACTED:api_key]`     |
| `jwt`               | `eyJ…<dot>eyJ…<dot>…` (≥16 chars per segment)                                                                                        | `[REDACTED:jwt]`         |
| `credit_card`       | 13–19 digit groups passing Luhn                                                                                                      | `[REDACTED:credit_card]` |
| `email`             | RFC-5322-ish `local@domain.tld`                                                                                                      | `[REDACTED:email]`       |
| `phone_us`          | US phone formats                                                                                                                     | `[REDACTED:phone]`       |
| `phone_e164`        | International E.164                                                                                                                  | `[REDACTED:phone]`       |
| `ssn_us`            | `999-99-9999` (with standard exclusions)                                                                                             | `[REDACTED:ssn]`         |
| `ip_address`        | IPv4 + IPv6 — **default OFF** (often legitimate metadata)                                                                            | `[REDACTED:ip]`          |
| `aadhaar_in`        | Indian Aadhaar numbers: 12 digits, together or in groups of four, passing the Verhoeff checksum                                      | `[REDACTED:aadhaar]`     |
| `pan_in`            | Indian PANs (`ABCPE1234F`) with a valid holder letter                                                                                | `[REDACTED:pan]`         |
| `secret_assignment` | `password=` / `client_secret:` / `authorization: Bearer …` / `PGPASSWORD=`. Excludes token _counts_ (`input_tokens=`, `max_tokens=`) | `[REDACTED:secret]`      |

## MCP capture (opt-in)

Off by default. Enable with `AMUND_CAPTURE_MCP_STRUCTURED_CONTENT=true` or
`init({ captureMcpStructuredContent: true })` (an explicit boolean in `init()`
overrides the env var; `undefined` defers to it).

There is no MCP auto-instrumentation yet — call `captureMcpToolResult()`
explicitly on tool results and merge the returned `mcp.*` attributes into your
span metadata:

```ts
import { captureMcpToolResult } from "@amundai/sdk";

const mcpAttrs = captureMcpToolResult(toolResult, { spanMetadata });
```

- **Audit-only:** captured `mcp.*` fields (including `mcp.task.status`) are for
  audit only and are never evidence of success, verification, or task completion.
- **Truncation marker:** oversized payloads are capped at `DEFAULT_MAX_MCP_BYTES`
  UTF-8 bytes (configurable via `maxBytes`). When truncated,
  `mcp.capture.truncated: true` is set and the serialized value ends with
  `...[truncated]` (not valid JSON).
- **Task handle validation:** `mcp.task.status` and `mcp.task.status_at` (and
  payload-derived `mcp.task.arguments`) are only captured when a valid opaque
  `task_id` is present.
- **Edge redaction is always on** for `mcp.*` attributes (falls back to the
  default enabled redaction config if no SDK client is initialized).

## Docs

Full reference — every adapter, all `init()` options, configuration,
troubleshooting — lives at **[docs.amundai.com](https://docs.amundai.com)**.
This README stays a quickstart.

## Installing what a release ships (QA / dogfood)

A release publishes one tarball, built by `pnpm pack`: `@amundai/sdk`. To test it
exactly as a release publishes it:

```bash
pnpm --filter @amundai/sdk pack:published          # builds, packs, prints the tarball path
pnpm --filter @amundai/sdk pack:published --no-build --out /tmp/sdk-pack
pnpm --filter @amundai/sdk smoke:packed            # install into a temp project, import every subpath (ESM, CJS, types)
npm install /path/to/amundai-sdk-X.Y.Z.tgz         # in a project outside the monorepo
```

Tarballs are written outside the source tree; `package.json` is never modified.

## Naming

The npm package is `@amundai/sdk` (npm org `amundai`), and that is also the pnpm
workspace name in this repo. The pre-rebrand npm package gets no release from
0.10.0 on; see [CHANGELOG.md](CHANGELOG.md) for the migration.
