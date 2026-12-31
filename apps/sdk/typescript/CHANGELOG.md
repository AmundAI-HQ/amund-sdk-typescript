# Changelog

All notable changes to `@amundai/sdk` (published as `@morsehq-dev/sdk` through 0.8.0) are
documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The TypeScript and Python SDKs version **independently** — they share `0.4.0` as
their first public release because they reached feature parity there, not
because they are released in lockstep. Expect the numbers to diverge.

## [Unreleased]

### Added

- **A crash is told apart from a failure you declared.** When an exception ends a run and you set no outcome, the SDK
  still records the run as failed, and now also says that the exception set it. If you call `setOutcome` or `setError`
  first, your value is kept and nothing is added. Success rates do not change.

### Fixed

- **Claude Agent SDK runs show the real output tokens and cost.** The add-on read usage from assistant messages, which
  carry a partial output count, so a run of 1,000 input and 500 output tokens showed 1 output token and almost no cost.
  Tokens and cost now match the query's `result` message, per model, including subagents and cache. Model calls that
  Claude counts but does not stream, such as compaction, appear as one extra step per model. A query stopped before its
  result keeps the partial counts. A response split over several messages is no longer counted twice.
- **OpenAI Agents runs with tracing turned off record model, tokens and cost.** With `OPENAI_AGENTS_DISABLE_TRACING=1`,
  `setTracingDisabled(true)` or `tracingDisabled` on the runner, a run arrived without any of them and without a
  warning. They are now read from the run result, never with prompt or reply text, and the SDK warns once about what is
  missing. A streamed run is now sent when its stream ends, so its model calls are included.

## [0.13.12] — 2026-12-31

### Fixed

- **Order numbers in record keys are no longer mistaken for phone or card numbers.** Redaction took most 10-digit numbers
  for US phone numbers and about 1 in 10 numbers of 13 to 19 digits for cards, so different orders reached Amund as the
  same `[REDACTED:phone]` or `[REDACTED:credit_card]` and results could not be matched to runs. In a record key, a plain
  10-digit number and an Amazon order number (`123-1234567-1234567`) are now sent as they are, and a long number is
  removed only if it also has the prefix and length of a real card. Phone numbers written with `+`, spaces or punctuation
  are still removed, as are US Social Security numbers, emails, secrets and your own patterns. If one of those changes a
  record key, the SDK now warns once and names the key type.
- **Prompts and user metadata stay readable when an email comes right after a line break or an accented letter.**
  Redaction left broken JSON there, such as `"Hi\[REDACTED:email]"`, and Amund cannot read a payload like that. The same
  values are removed as before.

### Security

- **IDs are now redacted in browsers too.** Browsers, and Node with `AMUND_LEGACY_TRANSPORT=1`, sent `userId`,
  `threadId`, `processId`, `userMetadata` and `recordKeys` as you set them, even when they held an email or a card number.
  They are now redacted by the same rules as runs sent from a server. A user ID that is an email or phone number is sent
  as `[REDACTED:email]` or `[REDACTED:phone]`, so those users cannot be told apart. Use an ID that is not personal data.

## [0.13.10] — 2026-12-26

### Security

- Indian Aadhaar numbers and PANs are now redacted by default. Aadhaar needs a valid check digit, but about 1 in 10
  other 12-digit numbers pass it too. If that hits your own IDs, turn it off with `redaction: { disabledPatterns: ["aadhaar_in"] }`,
  and in your workspace's Redaction settings.
- Two more kinds of Indian personal data can be redacted if you turn them on: mobile numbers written without +91, such as
  `98765 43210`, and UPI IDs. Pass their names beside your own patterns: `redaction: { extraPatterns: ["phone_in", "upi_in"] }`.
  They are off by default because two 5-digit numbers side by side look like a mobile number.

## [0.13.9] — 2026-12-26

### Fixed

- **A sign-in page or proxy in front of Amund no longer looks like a successful send.** A web page used to count traces and
  logs as sent, and a redirect said Amund could not be reached. Both are now counted as dropped, with a warning that
  says what came back. `recordOutcomeByKey()` still resolves `null`, now without retrying, and `getPrompt()` rejects with
  `PromptError`, both with the same plain reason.

### Security

- Requests no longer follow redirects, so a redirect cannot send your data to another host.

## [0.13.8] — 2026-12-25

### Security

- Redaction now removes the whole credential from `Basic`, `Token`, `ApiKey` and `Digest` authorization headers. It took
  the scheme word and left the credential. The same goes for secrets in printed Python dictionaries and bytes, and for
  values with escaped quotes in JSON inside a string.

### Fixed

- **Reaching a plan or rate limit no longer says Amund could not be reached.** The warning now says a limit was reached and
  when new data is accepted again, and `deliveryStats()` reports `HTTP 429`.
- **A short script no longer reports traces as lost because Amund is slow to answer while it exits.** Process exit now
  waits up to 10 seconds for an answer, as `flush()` does, if Amund accepted the connection.
- **A host that never accepts the connection is given up on after 4 seconds.** The time limit only started once
  connected, so a blocked network could hold up `flush()` and process exit for much longer.
- Logs, `track()` events and browser traces now wait up to 9 seconds for an answer. They gave up after 5 seconds and sent
  the same data again while Amund could still be saving it.

## [0.13.7] — 2026-12-24

### Security

- Redaction now removes everything under a secret-named key such as `credentials` when the JSON was shortened or sits
  inside a string, and a secret value that was cut before its closing quote. A field named only `token` is redacted
  when its value looks like a credential; token counts and log-prob words are kept.

### Fixed

- **A slow answer from Amund is no longer reported as lost traces.** The SDK gave up after 4 seconds, although Amund
  often saved the spans moments later. It now waits up to 10 seconds for an answer. Reaching Amund, retries and process
  exit keep the 4-second limit. If no answer comes, the warning and `lastExportError` in `deliveryStats()` say the spans
  may have been received.

## [0.13.6] — 2026-12-24

### Added

- **`markWaiting(reason)`, `markDone()` and `markEndedOpen()` (experimental)** tell Amund where the
  active run stands. `markWaiting("human" | "external" | "scheduled")` is sent straight away, while
  the run is still open; the other two are sent with the run's root span. All are no-ops outside a
  trace and never throw. A run that throws is still recorded as failed.
- **OpenAI Agents: a run that stops for a tool approval is marked as ended-open** when it goes
  through a wrapped `Runner`. Resuming it inside the same trace clears the mark, and a state you set
  yourself wins.
- The root span of every run now carries `amund.run.root: true`. A run that continues an incoming
  `traceparent` does not, because the caller owns that root.

### Fixed

- **Spans lost because the sending queue is full are now counted.** They were discarded without a word. They now
  show in `spansDropped` with `lastExportError` set to `queue_full`, and log a warning. `queued` now includes
  spans waiting to be sent. The queue holds 2,048 spans by default; set `AMUND_MAX_QUEUE_SIZE` to raise it.
- **Nested spans and database spans are no longer sent as if their parent were in another service.**
  Their OTLP flags said the parent was remote, which marks the start of a run.

## [0.13.5] — 2026-12-24

### Fixed

- **`flush()` and `deliveryStats()` now cover traces.** Runs are sent by a separate exporter that neither
  one looked at, so a rejected key left `flush()` returning `true` and every counter at zero. Sent, dropped and
  in-flight spans are now counted, `lastExportError` says why (for example `HTTP 401`), and `flush()` returns
  `false` when a trace was not delivered.
- **`flush()` waits for a trace that is already being sent,** and `flush(timeoutMs)` now applies its time limit to
  traces too.

## [0.13.4] — 2026-12-24

### Fixed

- **An API key with a hidden or masked character is reported at start-up.** A key copied while masked
  (`mhq_ab••••`), or with a zero-width space in it, was used anyway, and every run was lost. The SDK now logs one warning,
  without the key, and stays off, as it already did for a space or line break.

## [0.13.3] — 2026-12-24

### Fixed

- A long value that also holds a large secret keeps its text. In 0.13.2 the text after the secret was
  shortened too much, sometimes to nothing (amund-agile#653).

## [0.13.2] — 2026-12-23

### Security

- Redaction runs before a long value is shortened, covers more key formats, and
  covers objects and lists under a secret-named key.

### Fixed

- **LangChain tool results are recorded as data, not `String(output)`** (amund-agile#630). Object
  results used to be stored as `"[object Object]"`. A `ToolMessage` is now stored as the content the
  model sees, plus `"status": "error"` when the message is an error. Plain objects and arrays stay
  structured; class instances and values JSON cannot hold are still stored as text.
- **LangChain and LangGraph: tool spans carry the tool's own name** (amund-agile#649). Tools made with
  `tool()` were recorded as `DynamicStructuredTool` (LangChain) or `unknown` (LangGraph).
- **Vercel AI: a shortened tool payload is flagged** with `"_truncated": true` (amund-agile#649).

## [0.13.1] — 2026-12-23

### Fixed

- Media bytes in model outputs are now replaced with blob stubs, like media in inputs
  (amund-agile#645): Chat Completions assistant `audio.data`, Responses
  `image_generation_call.result` and `output_audio` parts, and Images API `b64_json`.
  The transcript, id, revised prompt and other fields are kept, and are scanned for
  further media. A field counts as media bytes if it is a data URI or decodes as base64
  (whitespace, the URL-safe alphabet and missing padding are accepted).

## [0.13.0] — 2026-12-23

### Added

- **Inline images, audio and files are replaced by a small placeholder before sending.** Base64 parts in
  OpenAI, Anthropic, Vercel AI SDK, LangChain and OpenAI Agents inputs become
  `{"type": "blob", "modality", "mime_type", "amund.bytes", "amund.stripped": true}`. No content and no
  hash leave your app. Before, one large screenshot could push a batch over the size limit and every
  trace in it was lost.
- **`deliveryStats()`** returns what the SDK has sent, dropped, queued and in flight, and the last
  export error. **`flush()` now resolves to `true`** when everything was sent before the timeout,
  `false` otherwise. It still never rejects.
- **`release`** in `init()` and `run()` options: an alias of `agentVersion`. Passing both with different
  values throws before anything is sent.
- **MCP tool results, behind a flag.** With `AMUND_CAPTURE_MCP_STRUCTURED_CONTENT=true`, MCP
  `structuredContent`, task handles and the `traceparent` in `_meta` are captured and redacted. Off by
  default.
- **`traceId` on the object `run()` and `runTraced()` give you.** Read-only. Save it to send user
  feedback for the run later. Before, you had to read it out of a `traceparent` header.
- **`continueFromBullMqJob()` and `continueFromSqsMessage()` are exported**, so a worker can join
  its run to the run that queued the job. They existed in 0.7.0 but could not be imported. Set
  `AMUND_CAPTURE_QUEUE_CONSUMER=1` in the worker; without it they only call your handler, and the
  handle they pass is `undefined`.

### Fixed

- **A badly pasted API key no longer crashes your app.** With a space or line break inside the key,
  `init()` threw, and with such a key in `AMUND_API_KEY` so did every `run()`. The SDK now logs one
  warning, without the key, and stays off. Spaces and line breaks around a key passed to `init()`
  are ignored, as they already were for `AMUND_API_KEY`.
- **Redaction keeps JSON valid.** Redacting a secret inside a JSON string no longer breaks the JSON
  around it, and secrets in escaped JSON are now redacted.
- **Times such as `14:05:09` are no longer redacted as IPv6 addresses.**

## [0.12.0] — 2026-12-19

Stable release of the release candidate below, with no code changes. Accepted on dev on 2026-12-19:
installed from the registry, and LangGraph runs landed under their `run()` name with no outcome set.

## [0.12.0-rc.1] — 2026-12-18

### Added

- **Direct calls to vector stores over HTTP are captured** as retriever spans.
- **Opt-in India PII patterns** (Aadhaar, PAN, UPI) for redaction.

### Changed

- **The name you give `run()` is always the agent.** A LangChain, LangGraph, OpenAI Agents or Claude Agent SDK root
  used to take over, and only when it had a usable name, so one workflow could be listed as two
  agents. The framework's own name is now `framework_root` metadata on the root span. If you wrap a
  framework app in `run()`, new runs may appear under your `run()` name instead of the framework's.
  Runs without `run()` are named as before.
- **A run that only finishes no longer reports success.** The Anthropic, OpenAI, OpenAI Agents,
  Claude Agent SDK and Vercel AI integrations set `success: true` when the call returned. They now
  leave it unset, as the Python SDK does; call `setOutcome()` to declare one. A run that throws is
  still recorded as failed.

### Fixed

- **A batch over the server's size limit is split and resent.** On HTTP 413 the SDK used to drop
  every span in the batch. It now sends each half on its own, halving again if needed, and drops
  only a single span that is too large by itself.
- **Gemini cost accuracy.** A short model id no longer borrows a longer key's price across a tier
  word (`gemini-3.5-flash` was billed as `gemini-3.5-flash-lite`). Image, speech and live variants
  and minor versions (`gpt-5.6` is not `gpt-5`) stay unpriced. Added cached-input rates for Gemini
  2.5 and prices for `gemini-4-carbon`, `gemini-4-neon` and `gemini-4-hydrogen`.
- **A rejected API key is logged once per process**, not on every batch. A malformed key is
  rejected at start-up.
- **Redacting a secret inside JSON keeps the JSON valid.**

## [0.11.0] — 2026-12-08

Stable release of the release candidate below, with no code changes. Accepted on dev on
2026-12-08: installed from the registry, a traced run landed, `record_outcome_by_key` was applied
to it after two forced HTTP 502s (same `event_id` on all three attempts), and a 422 was not retried.

## [0.11.0-rc.2] — 2026-12-08

Fixes a silent loss in `recordOutcomeByKey` found in live QA (amund-agile#439).

- `recordOutcomeByKey` now retries transient failures: up to 3 attempts per request with a short
  jittered backoff, on network errors, timeouts, HTTP 5xx and 429. A `Retry-After` header is honoured
  up to 2 s. Other 4xx are never retried. Total retry sleep stays under 5 s.
- Every event now gets an `event_id` (a UUID) before the first attempt when you do not pass one. The
  API dedups on `event_id`, so a retry cannot double-write.
- When a later chunk of a batch fails, the error log says how many events were already written.
- The call still resolves `null` on failure and never throws. There are no new options.
- Docs: the `endpoint` option default is `https://api.amundai.com/api/v1/traces/batch`.

## [0.11.0-rc.1]

- New `recordOutcomeByKey(event | events, options?)`: report a business outcome (paid, refunded,
  resolved) against a record id from your backend, with no trace needed. Calls
  `POST /api/v1/outcomes/by-key`, sends at most 100 events per request, and resolves `null` instead
  of throwing.
- New opt-in W3C baggage helpers for multi-agent hops: `injectProcessBaggage(headers, options?)`
  writes `amund.process_id` and `amund.record_key.<type>` into a `baggage` header, and
  `extractProcessBaggage(headers)` reads them back and links them to the active run. Amund never
  attaches `baggage` on its own, because it travels to third-party services. Other `baggage`
  entries are preserved.

## [0.10.0] — released (`latest` on npm)

**Breaking: every Morse name is now Amund, with no aliases** (founder decision 2026-12-06, a clean
break while there are no external customers). Every name a user can import, set, send or receive
changed. There are no deprecated aliases and no compatibility package.

0.10.0 sends only the new names. The Amund API accepts them in prod since 2026-12-07.

### Public exports

| Old (0.9.x)                                                                   | New (0.10.0)                                                                  |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `MorseCallbackHandler` (`/langgraph`, `/langchain`)                           | `AmundCallbackHandler`                                                        |
| `MorseCallbackHandlerOptions`                                                 | `AmundCallbackHandlerOptions`                                                 |
| `BaseMorseCallbackHandler` (`/langgraph`)                                     | `BaseAmundCallbackHandler`                                                    |
| `ComposedMorseCallbackHandlerOptions` (`/langgraph`)                          | `ComposedAmundCallbackHandlerOptions`                                         |
| `MorseTraceProcessor` (`/openai-agents`)                                      | `AmundTraceProcessor`                                                         |
| `MorseTraceProcessorOptions` (`/openai-agents`)                               | `AmundTraceProcessorOptions`                                                  |
| `installMorseTraceProcessor` (`/openai-agents`)                               | `installAmundTraceProcessor`                                                  |
| `morseTelemetry` (`/vercel-ai`)                                               | `amundTelemetry`                                                              |
| `morseTracer` (`/vercel-ai`)                                                  | `amundTracer`                                                                 |
| `MorseTelemetryOptions` / `MorseTelemetrySettings` / `MorseTelemetryMetadata` | `AmundTelemetryOptions` / `AmundTelemetrySettings` / `AmundTelemetryMetadata` |
| `MorseTracerOptions` (`/vercel-ai`)                                           | `AmundTracerOptions`                                                          |
| `_resetMorseTelemetryWarning` (`/vercel-ai`, test hook)                       | `_resetAmundTelemetryWarning`                                                 |
| `morsePinoDestination` (`/integrations/pino`)                                 | `amundPinoDestination`                                                        |

### Environment variables

`MORSE_*` is no longer read. Set the `AMUND_*` name instead (`MORSE_API_KEY` -> `AMUND_API_KEY`,
`MORSE_ENDPOINT` -> `AMUND_ENDPOINT`, and so on for every variable).

### Wire names

| Old (0.9.x)                                                  | New (0.10.0)                                    |
| ------------------------------------------------------------ | ----------------------------------------------- |
| `morse_ai.source`, `morse_ai.framework` (resource keys)      | `amund.source`, `amund.framework`               |
| `morse_app` (trace metadata)                                 | `amund_app`                                     |
| `X-Morse-Diagnostics` (read from responses)                  | `X-Amund-Diagnostics`                           |
| `X-Morse-Quota-Limit` / `-Remaining` / `-Reset` (read)       | `X-Amund-Quota-Limit` / `-Remaining` / `-Reset` |
| User-Agent `morse-typescript/<version>`                      | `amund-typescript/<version>`                    |
| OTel tracer scope `morse-typescript`                         | `amund-typescript`                              |
| Instrumentation scopes `@morsehq/instrumentation-*`          | `@amundai/instrumentation-*`                    |
| Default `service_name` `morse-sdk-ts`                        | `amund-sdk-ts`                                  |
| `Symbol.for("morse.*")` global install sentinels             | `Symbol.for("amund.*")`                         |
| Diagnostics fingerprints `morse.*`                           | `amund.*`                                       |
| Redaction id placeholder `\uE000morse-id-N\uE000` (internal) | `\uE000amund-id-N\uE000`                        |

The `amund.*` span and resource attributes are unchanged from 0.9.0.

### Removed

- The `MORSE_*` environment variable fallback (see above).
- The `api.morseai.dev` alias host. `https://api.amundai.com` is the only built-in API host. An
  `AMUND_ENDPOINT` that names another host is still used as given.
- The `@morsehq-dev/sdk` compatibility package. It gets no 0.10.0; its published versions stay on
  npm and re-export `@amundai/sdk` 0.9.0.
- Stack frames under `@morsehq-dev/sdk` or `@morsehq/sdk` are no longer recognised as SDK frames
  by self-diagnostics.

## [0.9.0] — 2026-12-05

First stable release as `@amundai/sdk`. Breaking for anything that reads the SDK's exported OTLP spans:
the `morse.*` attribute keys became `amund.*` (first section below). The server accepts both, so
older SDKs keep working and no server change is needed. The 0.8.1 release candidates carried the
same changes.

### Changed: OTLP attributes move from `morse.*` to `amund.*` (MHQ-1951)

Founder decision 2026-11-27. Every OTLP span and resource attribute the SDK emitted under `morse.*`
is now emitted under `amund.*` with the same suffix. **Only `amund.*` is emitted: there is no double
emission.** The server reads `amund.*` first and falls back to `morse.*`, so older SDKs keep working.
`amund.harness.*` is unchanged. Values, types, redaction and the per-field byte cap
(`AMUND_MAX_FIELD_BYTES`) are unchanged, so byte-capped batching is unaffected. Nothing in the JSON
trace payload changes.

| Old key (`morse.*`)          | New key (`amund.*`)          | Where         |
| ---------------------------- | ---------------------------- | ------------- |
| `morse.agent`                | `amund.agent`                | root span     |
| `morse.agent_version`        | `amund.agent_version`        | root span     |
| `morse.app`                  | `amund.app`                  | root span     |
| `morse.identity_source`      | `amund.identity_source`      | root span     |
| `morse.thread_id`            | `amund.thread_id`            | root span     |
| `morse.user_id`              | `amund.user_id`              | root span     |
| `morse.user_metadata`        | `amund.user_metadata`        | root span     |
| `morse.outcome.success`      | `amund.outcome.success`      | root span     |
| `morse.outcome.label`        | `amund.outcome.label`        | root span     |
| `morse.framework`            | `amund.framework`            | root span     |
| `morse.source`               | `amund.source`               | root span     |
| `morse.record_key.<type>`    | `amund.record_key.<type>`    | root span     |
| `morse.span_type`            | `amund.span_type`            | every span    |
| `morse.cost_usd`             | `amund.cost_usd`             | span          |
| `morse.input_data`           | `amund.input_data`           | span          |
| `morse.output_data`          | `amund.output_data`          | span          |
| `morse.context_segments`     | `amund.context_segments`     | span          |
| `morse.metadata.<key>`       | `amund.metadata.<key>`       | span          |
| `morse.prompt.name`          | `amund.prompt.name`          | span          |
| `morse.prompt.version`       | `amund.prompt.version`       | span          |
| `morse.prompt.link_source`   | `amund.prompt.link_source`   | span          |
| `morse.error_message`        | `amund.error_message`        | span          |
| `morse.exception_type`       | `amund.exception_type`       | span          |
| `morse.process.service_name` | `amund.process.service_name` | OTLP resource |

Not renamed: the JS API (`morse.init()`, `morse.run()`, ...), the `morse_ai.*` internal resource keys
that carry source and framework before they are mapped onto `amund.source` / `amund.framework`,
`X-Morse-*` headers and the `morse-typescript` tracer name. Anything that reads the old keys from the
SDK's exported spans (custom collectors, dashboards) must switch to the new ones.

### Added: harness identity fields (harness-telemetry v1, H2-C5, MHQ-1951)

- Optional `harnessHash`, `harnessVersion`, `harnessChannelsChanged`, `harnessChannelsIncomplete`,
  `harnessParentHash` and `harnessRunRole` on `init()` and `run()` (a run value overrides the init value,
  field by field). They travel as `harness_*` on the JSON trace payload and `amund.harness.*` on the OTLP
  root span. `HarnessChannel` is exported. Invalid values are dropped with one warning, never thrown;
  unknown channel items are dropped one by one (valid ones kept, `harnessChannelsIncomplete` set).
- `computeHarnessHash(paths, { root? })` (Node) implements `file_set_hash` from the frozen contract;
  it returns `undefined` with a warning where `fs` is unavailable.
- Nothing changes on the wire when these options are not used. Released in 0.9.0.

### Changed — published as `@amundai/sdk` (Morse is now Amund)

- **The package is now `@amundai/sdk`** (npm org `amundai`, founder decision 2026-11-25; the `@amund` scope belongs to another npm user). The
  in-repo workspace name is the published name, so the release workflow no longer rewrites
  `package.json`. Migrate by swapping the dependency and replacing `@morsehq-dev/sdk` with
  `@amundai/sdk` in imports; every subpath (`/anthropic`, `/openai`, `/vercel-ai`, …) and the
  whole API are unchanged.
- **`@morsehq-dev/sdk` keeps working** as a compatibility package
  (`compat/morsehq-dev-sdk/`), released at the same version and depending on exactly that
  `@amundai/sdk` version. Its `exports` map is a copy of `@amundai/sdk`'s (ESM, CJS, types and
  `browser` conditions); every entry point is a one-line re-export, so both names hand back
  the same module instances (one SDK singleton, one transport). Importing it prints one
  deprecation notice per process naming `@amundai/sdk`; the notice stays quiet under
  `NODE_NO_WARNINGS=1`, `--no-deprecation`, or `AMUND_DISABLED` / `MORSE_DISABLED`.
- **Environment variables are `AMUND_*`, with `MORSE_*` still read.** Every variable the SDK
  reads (`AMUND_API_KEY`, `AMUND_ENDPOINT`, `AMUND_DISABLED`, `AMUND_CAPTURE_*`,
  `AMUND_GIT_REVISION`, `AMUND_AGENT_IDENTITY`, `AMUND_PROPAGATE_TRACE_CONTEXT`, …) is looked
  up as `AMUND_<NAME>` first and falls back to `MORSE_<NAME>`. When both are set, `AMUND_*`
  wins; an empty or whitespace-only `AMUND_*` counts as unset. Existing deployments need no
  change. The lookup lives in one helper (`_internal/env.ts::readSdkEnv`).
- Local warnings name the product as Amund and the key variable as `AMUND_API_KEY` (or
  `MORSE_API_KEY`). The `morse:` log prefix is unchanged.
- Self-diagnostics recognise stack frames under `node_modules/@amundai/sdk/` as SDK frames (the
  old `@morsehq-dev/sdk` and `@morsehq/sdk` paths are still recognised).
- `package.json`: homepage https://amundai.com, repository
  https://github.com/MorseAI-HQ/amund-sdk-typescript.

**Unchanged on the wire:** span and resource attribute keys (`morse.*`, `morse_ai.*`),
`X-Morse-*` response headers, the `User-Agent` (`morse-typescript/<version>`), the
OpenTelemetry tracer name (`morse-typescript`) and instrumentation scope names, the
`log()` default `service_name` (`morse-sdk-ts`), diagnostics fingerprints, the `mhq_` API key
format and the default endpoint behaviour (unchanged from 0.8.1-rc.1 below). Exported
identifiers (`MorseCallbackHandler`, `morseTelemetry`, `morseTracer`,
`morsePinoDestination`, …) keep their names.

## [0.8.1-rc.1] — 2026-11-25

### Changed — default endpoint moves to api.amundai.com

- Default endpoint is now https://api.amundai.com/api/v1/traces/batch. https://api.morseai.dev
  remains a supported alias for the same service; a `MORSE_ENDPOINT` pinned to it keeps working.
- HTTP auto-capture now recognises both production API hosts (`api.amundai.com`,
  `api.morseai.dev`) as the SDK's own backend and never records calls to them as `http` spans
  (before, only the default host was recognised).
- `api.morsehq.dev` is no longer a production host. A `MORSE_ENDPOINT` pointing at it is still
  used as given, but traces sent there no longer reach production; switch to the default.
- Package name (`@morsehq-dev/sdk`), environment variable names and `morse.*`
  span attribute keys are unchanged.

## [0.8.0] — 2026-11-19

### Added — `traceparent` on model calls so a gateway joins the trace (MHQ-1880)

- Anthropic (`messages.create`, `create({ stream: true })`, `messages.stream`, also under the
  zero-config prototype patch) and OpenAI (`chat.completions.create`, `responses.create`, stream
  or not) calls made through a wrapped client inside an active trace now send one extra HTTP
  request header: `traceparent: 00-<trace id, 32 hex>-<span id, 16 hex>-<01|00>`. The span id is
  the call's `llm` span, and the exported OTLP span now uses that same id, so a gateway (LiteLLM)
  that forwards the header produces a span that is a child of it and the server merges the two
  records of one call. `createTracedVercelAI()` calls send it in the call's `headers` option.
- Nothing else is sent. No header goes out with no active trace, and a `traceparent` you set
  (any header-name case) is never replaced; your options and headers objects are copied, not changed.
- Opt out: `MORSE_PROPAGATE_TRACE_CONTEXT=false` (or `0`), `init({ propagateTraceContext: false })`,
  or `{ propagateTraceContext: false }` on `wrapAnthropic` / `wrapOpenAI` / `createTracedVercelAI`.
- Exported span ids are the first 64 bits of Morse's span id (as DB captures already used) for
  every span, instead of random ones. `injectTraceparent` now names the same id and carries the
  real sampling flag (`00` when `MORSE_SAMPLE_RATE` drops the trace) instead of always `01`.

### Fixed — the provider's response id is recorded on Anthropic and LangChain `llm` spans (MHQ-1880)

- Anthropic calls (including streams, from `message_start`) and LangChain / LangGraph calls now
  record `metadata.response_id` (`msg_...`, `chatcmpl-...`; LangChain from
  `response_metadata.id`, never the message's own id). The server uses it to merge a gateway's
  record of the same call when the two arrive in separate traces. LangChain does not expose the
  id for streamed calls; `traceparent` covers those.
- `wrapAnthropic` non-streaming calls no longer read the SDK response body twice ("Body is
  unusable") when the real `@anthropic-ai/sdk` client is wrapped.

## [0.7.2] — 2026-11-15

### Changed — default endpoint moves to morseai.dev

- Default endpoint is now https://api.morseai.dev. https://api.morsehq.dev remains supported; set MORSE_ENDPOINT to keep it.
- README, examples and contact address now point at morseai.dev. Package names are unchanged.

## [0.7.1] — 2026-11-15

### Changed — plain messages for a bad key and an unreachable endpoint (MHQ-1838)

- `init()` warns once when the key does not look like a Morse key (`mhq_…` ending in 64 hex
  characters): `morse: Morse API key looks malformed (<reason>). Check MORSE_API_KEY.` Local
  check only; the key is still used as given.
- A 401/403 now reads `morse: Morse rejected the API key (401): N span(s) dropped. Check
MORSE_API_KEY or get a new key in Settings → API keys.`
- A network failure reads `morse: Morse unreachable (<host>): N span(s) dropped after retries.
Spans are not buffered across outages.`, preceded once per outage by `morse: Morse unreachable
(<host>), retrying…` (or `not responding` on the OTLP path).
- The raw `morse internal error [...]` line for those two cases now prints only with
  `MORSE_SDK_DEBUG=1`. Text only: no API, retry, timeout or buffering change.

### Changed — no API key: a loud one-time warning at exit (MHQ-1787)

- With no `MORSE_API_KEY` and no `init()`, `run()` / `runTraced()` still return a trace id but send
  nothing. The process now also prints one warning at exit, `morse: N run(s) not sent: no API key
(set MORSE_API_KEY or call init())`. No public API change; `MORSE_DISABLED=1` stays silent.

## [0.7.0] — 2026-11-04

Published as **`@morsehq-dev/sdk`** (founder decision 2026-10-24, MHQ-1411; the in-repo
`@morsehq/sdk` is only the pnpm workspace id and is rewritten by the release workflow).
Everything below shipped first as `0.7.0-rc.1` (2026-10-24, npm dist-tag `rc`) before this
release (SDK_PUBLISHING.md §1.1).

### Fixed — client-side redaction matches the server (WP-12)

- **Provider keys the server already redacts are now redacted in the process too.** The default
  `api_key_prefixed` pattern gains GitHub fine-grained tokens (`github_pat_`), Stripe restricted
  keys (`rk_live_` / `rk_test_`), Stripe webhook secrets (`whsec_`) and Resend keys
  (`re_<id>_<secret>`, which must contain a digit and an uppercase letter so snake_case identifiers
  such as `re_compile_pattern_cache` are left alone). `sk-ant-` and `sk-proj-` keys were already
  covered by `sk-`.
- **Deeply nested payloads fail closed.** The walk limit rises from 10 to 64 (the ingest limit),
  and a node nested deeper is replaced with `[REDACTED:depth]` instead of being sent unredacted.
- No public API change. A shared table of sample strings
  (`apps/sdk/shared-fixtures/redaction_provider_keys.json`) is asserted byte-for-byte by the server,
  this SDK and the Python SDK.

### Fixed — launch verification (2026-10-24)

- **Anthropic streaming is traced** (MHQ-1415). `messages.create({ stream: true })` records model,
  input/output/cache tokens, cost and the streamed text when the stream ends (it recorded no usage,
  so the server estimated 4 input / 0 output tokens). `messages.stream()` is traced too. Spans carry
  `metadata.streamed`; a stream the caller abandons is kept with `metadata.stream_incomplete`; a
  failed request records a failed span with the requested model.
- **`messages.stream()` and `.withResponse()` work under the zero-config install** (MHQ-1415). The
  patched `create` returned a plain Promise, so the SDK's own `create().withResponse()` call inside
  `messages.stream()` threw `withResponse is not a function`. It now returns the SDK's `APIPromise`.
- **The zero-config Anthropic install patches the CommonJS build** (MHQ-1415). Install state is
  kept per patched prototype instead of on the module object, which is a function (CommonJS) or
  frozen (ESM namespace); the old write threw after patching, so CommonJS clients went untraced
  and `wrapAnthropic` then recorded ESM calls twice.
- **LangChain prompt-cache writes are reported as cache writes** (MHQ-1414). They were sent as
  cached reads (`cache_read ?? cache_creation`), pricing a cache write at the read rate.
- **openai-agents span errors keep their message and class** (MHQ-1411): failed child spans stored
  `[object Object]` with `exception_type=Error`.
- **Claude Agent SDK: served model and framework** (MHQ-1416). The agent span records the dated
  model the CLI actually ran instead of the `options.model` alias (`haiku`), and the trace carries
  framework `claude-agent-sdk` (was NULL).
- **Redaction leaves identifiers alone** (MHQ-1412): the phone, card and SSN patterns no longer
  match digit runs inside UUIDs and hex ids. Keys, JWTs, secrets and emails are still redacted.

### Fixed — WP-13 TS SDK (2026-10-24)

- **OpenAI streaming is traced** (MHQ-1407). `wrapOpenAI` records model, tokens, cached tokens,
  cost and output for `chat.completions.create({ stream: true })` and
  `responses.create({ stream: true })` when the stream ends (it passed through untraced). Without
  `stream_options.include_usage` the span says `metadata.usage_unavailable`.
- **`wrapOpenAI` keeps the SDK's `APIPromise`.** The wrapper returned a plain Promise, so
  `.withResponse()` / `.asResponse()` threw on a wrapped client (same bug as the Anthropic one).
  A failed request now records a failed span with the requested model and exception type.
- **Streamed routes keep their trace** (MHQ-1407). A stream returned from `morse.run()` and read
  afterwards (`return result.toUIMessageStreamResponse()`) holds the trace open until it ends
  (at most 10 minutes), for the Vercel AI, OpenAI and Anthropic adapters. The trace used to close
  in milliseconds with the agent span alone; `run()` itself still returns immediately.
- **Vercel AI `streamText` records its llm span on ai@7** (MHQ-1407). Without `run()` the
  auto-opened trace closed as soon as `usage` resolved, before the llm span ended, so ai@7 traces
  had the agent span only and $0. Tool results become `tool` spans; a failed stream marks the
  auto-opened trace failed with `success: false` (was `status=failed, success=true`); and a failed
  stream no longer raises an unhandled `AI_NoOutputGeneratedError` rejection from the wrapper.
- **Claude Agent SDK: one agent span** (MHQ-1416). The trace root is the agent and carries the
  served model; the adapter no longer adds an `anthropic-agent-sdk.agent` span under `run()`'s root
  (or under its own bridge trace). `defaultAgentName` names the agent and a surrounding `run("app")`
  becomes the `morse.app` label. `MORSE_AGENT_IDENTITY=legacy` keeps the old span.
- **Bundled pricing has the WP-8 catalog rows**: the same 50 models the Python SDK gained (OpenAI
  gpt-5.1 to gpt-6.x, gpt-5-pro, o3-pro, o1-pro; Gemini 3.x/4; Bedrock Nova, Llama, Mistral, gpt-oss;
  Claude Mythos 5/5.1), matching the server catalog.
- **`setPrompt` reads string versions** (MHQ-1415). `"3"` / `"v3"` are recorded as version 3 instead
  of being dropped silently; any other non-integer version is dropped with a one-time warning.

### Added — Vercel AI SDK telemetry helper (MHQ-1216)

- **`morseTelemetry()` and `morseTracer()`** in `@morsehq-dev/sdk/vercel-ai`: send the Vercel AI
  SDK's own OpenTelemetry spans to Morse without swapping `generateText` / `streamText` for the
  traced wrappers. `morseTelemetry({ integration: LegacyOpenTelemetry, functionId, threadId, userId,
metadata })` returns the `telemetry` settings for a call; `morseTracer()` returns the bare
  `Tracer`. Spans use the SDK's private provider (never registered globally) and its existing
  sampling, redaction and OTLP export. Without `morse.init()`, or in the browser build, it returns
  `{ isEnabled: false }` and warns once. `createTracedVercelAI()` is unchanged.
- `@ai-sdk/otel` as an optional peer dependency (needed only for `morseTelemetry()`).

### Changed — Agent identity v2 (MHQ-1408)

Behaviour change, default on. `MORSE_AGENT_IDENTITY=legacy` restores the old naming and span shapes.

- **Identity ladder.** Agent name resolves `run()` name > framework-native root (graph / starting
  agent) > `service.name` > entry script. The trace carries `identity_source`
  (`run|framework|service_name|entry_script|default`). Launcher scripts such as Next.js
  `start-server` no longer name an agent.
- **Framework nodes are spans, not agents.** LangGraph/LangChain chains, openai-agents `task`/`turn`
  envelopes (formerly tools `task.Agent workflow` / `turn.anon`) and the starting agent's duplicate
  spans are recorded as `custom` spans with `metadata.span_kind="chain"`. Handoff targets are no
  longer recorded twice.
- **Parents follow callback parentage**, so parallel branches keep their own LLM/tool spans.
- **`run("name")` is a label** when an adapter discovers a root: the trace's agent is the discovered
  root and the name is sent as `morse.app` (trace metadata `morse_app`).

### Fixed — run name alias

- `run({ name })` is accepted as an alias of `run({ agentName })` instead of being silently ignored (MHQ-1415).

### Added

- **`wrapOpenAI` traces `responses.create`.** The OpenAI Responses API now emits an
  `openai.responses.create` `llm` span alongside the existing `chat.completions.create` span, with
  model, input/output/cached/reasoning tokens, cost, and prompt/response capture (`instructions`
  as a system message, `input` as a string or message items, `function_call` output as
  `[tool_call:name] args`). A client without `responses` is unaffected. Parity with the Python SDK.
- **`getPrompt(name, { label?, version?, ifNoneMatch?, cacheTtlSeconds? })`** fetches a hosted prompt
  from the registry (`GET /api/v1/prompts/{name}`, needs a key with the `prompts:read` scope).
  Resolves to a `Prompt` (`name, version, templateText, labels, etag`); a 304 gives
  `{ notModified: true, etag }`. Typed errors `PromptAccessError`, `PromptNotFoundError`,
  `PromptRateLimitError` (`.retryAfter`), all subclassing `PromptError`. Deliberately thin: no
  retries, no fallback.
- **`getPrompt` links the active run (UP-09).** New `link` option, default `true`: when a run is
  active at call time, the run gets a prompt reference for the fetched `name@version` tagged
  `link_source: "fetch"` (JSON `link_source`, OTLP `morse.prompt.link_source`). Applies to a 200, an SDK
  cache hit, and a 304 when the SDK holds the cached prompt (matching etag). No active run: no-op.
  Pass `{ link: false }` to opt out. Linking never throws, and the first link per process logs one
  info line. A `setPrompt` ref for the same name, version and span is deduped into one ref tagged
  "fetch". `setPrompt` refs are unchanged (no `link_source` on the wire).
- **Optional prompt cache.** `getPrompt(name, { cacheTtlSeconds })` serves a process-local LRU
  (default 256 entries); stale entries revalidate with `If-None-Match` and errors are never masked
  by stale data. Off by default (unset/`0`): no cache read or write. Passing your own `ifNoneMatch`
  bypasses it. New `configurePromptCache({ maxEntries })` and `clearPromptCache()`. We recommend
  caching in some form: call the API directly, use your own cache, or use `cacheTtlSeconds`.

- **Record keys, agent version, prompt references and git revision (MHQ-1275).**
  Additive; nothing changes for code that doesn't call them. `linkRecord(keyType, keyValue)`
  and `run({ recordKeys })` link a trace to a business record by id; `init({ agentVersion })`
  and `run({ agentVersion })` declare the agent version; `setPrompt(name, version?)` records
  the prompt used, pinned to the current span when called inside one. Inputs are validated
  client-side and dropped, never thrown (key types lower-cased and matched against
  `^[a-z0-9][a-z0-9_.-]{0,63}$`, values 1-256 characters, 20 keys and 20 prompt references
  per trace, agent version cut to 128). JSON wire: trace fields `record_keys`,
  `agent_version`, `prompts`. OTLP wire: root-span `morse.record_key.<type>` and
  `morse.agent_version`; `morse.prompt.name` / `morse.prompt.version` on the span the call was
  made in (one reference per span on OTLP: the last wins). The SDK also now sends
  `git.revision` (from `MORSE_GIT_REVISION`, `GITHUB_SHA`, `CI_COMMIT_SHA`,
  `RAILWAY_GIT_COMMIT_SHA`, `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `SOURCE_VERSION`, then
  `git rev-parse HEAD` on Node only, 500 ms cap, never in browser/edge bundles) and
  `service.version` (from `OTEL_RESOURCE_ATTRIBUTES`) as resource attributes on both wires.
  Detected once at `init()`. In Docker, set `MORSE_GIT_REVISION` at build time.
- **Retriever `documents[]` (@beta).** LangChain retriever spans now report each
  returned chunk as `{ rank, id, content, score, source }` (content truncated to
  2KB with `truncated: true`, max 10 chunks) so Morse can sample and judge
  retrieval quality. Additive: `docs_count`, `top_score`, `sources` and
  `content_preview` are unchanged.
- Failed spans now send the thrown error's class name as `exception_type`, and the OTel
  exporter emits a `recordException`-shaped `exception` event (`exception.type`,
  `exception.message`) so repeated failures can be grouped by type and message.
  Additive; no behaviour change when nothing throws.

### Fixed

- Traces now carry the resolved agent name as root-span attribute `morse.agent`
  (explicit name, then framework-native name, then `OTEL_SERVICE_NAME`, then
  entry-script name, then `default-agent`). The SDK resource no longer carries
  `service.name`; a process `OTEL_SERVICE_NAME` is kept as
  `morse.process.service_name` (MHQ-1100).
- **OpenAI `responses.create` is now traced by `wrapOpenAI`, with thread facts.** The `llm` span
  (`openai.responses.create`) carries `response_id`, `previous_response_id` and `conversation_id`
  (a string, or the `id` of a conversation object) in span metadata, only for the keys present.
  Streamed calls get `previous_response_id` and `conversation_id` only, since no final response
  object is available to the adapter. No new public function.
- **`init({ captureEndUser })`: opt-in end-user capture (default `false`).** When `true`, the OpenAI
  adapter reads `user` / `safety_identifier` and the Anthropic adapter reads `metadata.user_id`, and
  sets the trace `user_id` to `"h:" + sha256(value).slice(0, 32)`. The raw value is never sent, a
  `userId` the app already set wins, and `customer_id` is never set. Needs `node:crypto`, so it is
  a no-op in browser bundles. Off by default: behaviour is unchanged.

### Changed — behaviour change, no API change

- **Peer ranges are unchanged since 0.5.0.** `ai`, `openai`, `@langchain/core` etc. peer ranges are
  unchanged since 0.5.0; `ai<7` needs `--legacy-peer-deps` or SDK 0.4.x.
- **Database capture is now ON by default** (`pg`, `mysql2`, `better-sqlite3`), and records only
  inside an open trace. Before 0.7.0 it needed `MORSE_CAPTURE_DB=1`.
  **To opt out and keep the old behaviour, set `MORSE_CAPTURE_INFRA=0`** (or `MORSE_CAPTURE_DB=0`;
  a specific flag wins). Expect a higher span count per trace.
- **Database spans no longer appear outside a trace.** The `pg` / `mysql2` / `better-sqlite3`
  instrumentations previously started a stand-alone root span for a query made with no trace open.
  They now sit behind a gate that records only inside a Morse trace.
- **Literal values written inline in SQL are replaced with `?`** (strings, numbers, hex,
  dollar-quoted bodies, comments); bound-parameter attributes are dropped.
- **A failed db / http / queue span records the error class, not the message.**
- **Per-trace caps:** at most 200 `db`, 100 `http` and 100 queue publish spans per trace; the rest
  fold into one summary span per kind (`infra.suppressed_count`).
- **Infra spans never fail a trace, and queue spans are not billable** (MHQ-1404). A failed
  `db`, `http` or `queue` span stays failed on its own row, but the server no longer marks the
  whole trace failed because of it. Queue publish spans now carry the new `queue` span type
  (was `custom`) and join `db`/`http` as non-billable (ADR-033 D1).

### Added

- **HTTP capture** for `fetch` (undici) and `node:http` / `node:https`, matching Python: an `http`
  span named `METHOD host` with the response status. Path, query string, headers and bodies are
  never read. LLM provider hosts, the Morse ingest host and `MORSE_CAPTURE_HTTP_EXCLUDE_HOSTS` are
  excluded. On by default; `MORSE_CAPTURE_HTTP=0` disables. Uses `diagnostics_channel`, so it
  works in ESM and CJS and adds no dependency.
- **Queue spans.** BullMQ `Queue.add` / `addBulk` and SQS (`@aws-sdk/client-sqs`) `SendMessage*`
  inside a trace record a `queue` span `publish <destination>` with OpenTelemetry messaging
  attributes and inject a W3C `traceparent` (BullMQ `telemetry.metadata`, SQS message attribute).
  On by default; `MORSE_CAPTURE_QUEUE=0` disables. Like the DB instrumentations, these patch at
  `require()` time.
- **Consumer-side trace continuation, opt-in** (`MORSE_CAPTURE_QUEUE_CONSUMER=1`) through
  `continueFromBullMqJob(job, name, fn)` and `continueFromSqsMessage(msg, name, fn)`.
- `benchmarks/infra-capture-overhead.ts` (`pnpm bench:infra`).

### Fixed

- **`run({ incomingTraceparent })` threw in the ESM build** (a lazy `require()` of a sibling
  module, which does not exist in ESM). The trace now continues as documented.

## [0.6.0] — 2026-10-01

### Changed — BREAKING

- **Wire attributes moved from `av.*` to `morse.*`** (#1002). Every OTLP
  attribute the SDK emits now uses the `morse.*` namespace. A collector or
  dashboard keyed on `av.*` attributes must be updated.
- **A clean exit no longer claims success** (MHQ-1157). `run()` used to
  send `success=true` when your code returned without error. The server stores
  any `success` as a developer-declared outcome — the top provenance tier,
  which no later eval, classifier or webhook signal could ever overwrite. Now
  only a declared outcome is sent; a raise/throw still records `success=false`.
  Declare outcomes with `morse.setOutcome(success, outcome?)`.

### Added

- **`morse.setOutcome(success, outcome?)`** — declares the outcome of whichever
  trace is open, without needing the run handle.

### Fixed

- **`sdk_version` is now recorded on OTLP traces.** The instrumentation scope
  carried no version, so every trace was stored as `otlp/http`.
- **`/openai-agents` triple-counted tokens** (MHQ-1155). `usage` was copied
  onto every span; newer `@openai/agents` puts run totals on `task`/`turn`
  spans. Tokens now sit on llm spans only.
- **`/anthropic-agent-sdk` recorded each LLM call twice** — one span per
  content-block `assistant` event, doubling tokens and cost. Now one span per
  call (one per turn in multi-turn runs).
- **LLM input/output captured** for `/openai-agents`, `/vercel-ai`,
  `/anthropic-agent-sdk`, and `/langchain` chat-model input (MHQ-1156), through
  the existing redaction path.

## [0.5.0] — 2026-08-08

### Changed — BREAKING

- **Sentry is gone from the SDK, replaced by Morse-owned self-diagnostics**
  (MHQ-908). When the SDK absorbs one of its own internal errors it now reports
  to Morse's `/api/v1/diagnostics/sdk` instead of to a third party you may not
  have installed.

  The old reporter **hijacked your global Sentry client** (MHQ-729) — if you
  used Sentry, the SDK could reconfigure it underneath you. That is the defect
  this removes. If you were relying on Morse SDK errors reaching your Sentry,
  they no longer will; they go to your own console instead.

  **This is on by default, at level `error`.** Upgrading turns transmission on.
  Two channels, both silent on a healthy install: absorbed **errors** carrying
  a Morse-scoped stack (our frames only — yours collapse to a count, and no
  local variables are ever read), and aggregate **delivery counters** telling
  you when telemetry is being dropped.

  Everything transmitted is also written to your own console first,
  rate-limited, **even when you have opted out** — there is no category of
  self-reported information we receive that your engineers cannot see. Opt out
  with `MORSE_SDK_DISABLE_TELEMETRY=1`. Full field-by-field disclosure:
  https://docs.morsehq.dev/sdk/self-diagnostics

### Added

- **`wrapClaudeAgentQuery(query)`** — the supported entry point for
  `@anthropic-ai/claude-agent-sdk` (MHQ-936). Wrap the package's top-level
  `query` and call the returned function in its place:

  ```ts
  import { query } from "@anthropic-ai/claude-agent-sdk";
  import { wrapClaudeAgentQuery } from "@morsehq-dev/sdk/anthropic-agent-sdk";

  const tracedQuery = wrapClaudeAgentQuery(query);
  for await (const message of tracedQuery({ prompt: "..." })) {
    /* ... */
  }
  ```

  The result is still a `Query` — `interrupt()`, `setPermissionMode()` and any
  other control method are forwarded to the real one.

### Removed — BREAKING

- **`uninstallClaudeAgentSDK`**, and the module-patching mode of
  `instrumentClaudeAgentSDK`. Both existed to install and remove a patch on
  `ClaudeSDKClient.prototype.query` — a class the TypeScript package has never
  exported (it is the Python package's API), so the install always silently
  no-opped and the uninstall had nothing to undo. Patching the real `query`
  export is impossible regardless: it is read-only and non-configurable.

  Migration: use `wrapClaudeAgentQuery(query)` above. `wrapClaudeAgentSDK` and
  the single-argument `instrumentClaudeAgentSDK(client)` still work for any
  object exposing a `.query` method.

  If you followed the previous `new ClaudeSDKClient(...)` example from our docs,
  it never ran — it threw `TypeError: ClaudeSDKClient is not a constructor`.
  That example has been corrected everywhere it appeared.

### Changed — BREAKING

- **Declared peer-dependency floors raised to versions we actually verify.**
  Previously the declared ranges were far wider than anything ever executed
  (`ai >=3.0.0` while only v7 had ever run; `@openai/agents >=0.0.1` resolving
  to literally `0.0.1`). Versions below the new floors are no longer supported.

  | Peer                             | Was        | Now        |
  | -------------------------------- | ---------- | ---------- |
  | `ai`                             | `>=3.0.0`  | `>=7.0.0`  |
  | `openai`                         | `>=4.0.0`  | `>=6.0.0`  |
  | `@anthropic-ai/sdk`              | `>=0.30.0` | `>=0.90.0` |
  | `@anthropic-ai/claude-agent-sdk` | `>=0.1.0`  | `>=0.3.0`  |
  | `@langchain/core`                | `>=0.3.0`  | `>=1.0.0`  |
  | `@langchain/langgraph`           | `>=0.2.0`  | `>=1.0.0`  |
  | `@openai/agents`                 | `>=0.0.1`  | `>=0.2.0`  |

  `@openai/agents` is held at the `0.2.x` line deliberately: 0.5.0 and later
  require peer `zod ^4` and this monorepo is on zod 3.

  If you are below a floor, pin the previous SDK release until you can upgrade.
  See `engineering/SDK_VERSION_SUPPORT.md` for the policy behind these numbers.

### Fixed

- **A metadata value that throws no longer takes your process down**
  (MHQ-947). `setContext()`, `run({ userMetadata })` and span `metadata` are
  YOUR values, and the SDK is the one that reads and stringifies them — so an
  object whose `toString` or property getter throws ran that code on the
  telemetry path and the exception escaped into your application. The span
  case terminated the process outright. A realistic trigger is an ORM object
  whose `toString` lazily hits a dead connection.

  Coercion is now guarded per key and per span field: a value that throws is
  dropped and reported to us, and **every other dimension still arrives**.
  Losing one metadata key beats losing the span, and losing the span beats
  crashing your app.

- **Self-diagnostics could not say where the SDK broke, in every published
  build.** `MORSE_PATH_MARKERS` listed only the in-repo package name
  (`@morsehq/sdk`), but the release pipeline rewrites the package to
  `@morsehq-dev/sdk` before publishing — so no frame in any customer install
  was ever recognised as ours. Every diagnostic stack collapsed to
  `[{elided: n}]`: the feature transmitted, but its most useful field was
  empty. Found against the published `0.5.0-rc.4` artifact, which is the only
  place it is visible — the in-repo name matches in dev and in every test.
  The host-frame elision is unchanged, so the fail-closed guarantee still
  holds.

- **The package can be bundled for the browser again.** `index.ts` reached
  `_internal/otel-provider.ts`, `db-capture.ts` and `auto-detect.ts` through a
  static import chain, and those modules statically import Node-only packages
  (`@opentelemetry/sdk-trace-node`, `@opentelemetry/context-async-hooks` →
  `async_hooks`, `@opentelemetry/instrumentation*` and `node:module`). Any
  bundler compiling for the browser therefore had to resolve Node built-ins
  and failed — which broke full-stack frameworks that compile the same import
  for both server and client. A `"browser"` export condition now points such
  bundlers at a browser-safe build (`dist/browser/`) in which those three
  modules are replaced by browser stubs. No consumer configuration required.

### Added

- **Agent-SDK contract checks** (`pnpm contract`). Every adapter now has an
  assertion that loads the real package and verifies the export it patches, the
  class it subclasses, or the function it replaces still exists — run on every
  PR, plus nightly against each framework's newest published release. Before
  this, the unit suite passed with every instrumented agent SDK _uninstalled_,
  so a dependency bump proved nothing.
- Browser build behaviour: traces are sent over the JSON transport (the OTLP
  span pipeline is Node-only), and the SDK logs a single `console.info` on
  `init()` naming exactly what is and isn't active rather than degrading
  silently. DB capture and adapter auto-detect are inert in browsers — both
  hook Node's `require`, which does not exist there.

## [0.4.0] — 2026-07-31

First public release on npm. Published as `@morsehq-dev/sdk`; `@morsehq/sdk` is
only the internal pnpm workspace identifier.

### Added

- **Parity with the Python SDK** (MHQ-482, MHQ-744/746-751/758) across eight
  public entry points: the root package plus `/anthropic`,
  `/anthropic-agent-sdk`, `/openai`, `/openai-agents`, `/langchain`,
  `/langgraph`, `/vercel-ai`, and `/integrations/pino`.
- pino log forwarding via `morsePinoDestination`.
- OTLP export with W3C trace-context propagation, matching the Python SDK's
  wire behavior.

### Fixed

- **Subpath adapters silently sent no spans.** Each entry point was bundled
  fully self-contained, so every adapter had its own copy of the module-scope
  singletons in `_internal/tracing.ts` — `morse.init()` called through the root
  entry initialized state that `/vercel-ai`, `/anthropic`, `/langgraph` and the
  rest never read. Enabling esbuild code splitting restores one shared instance
  across the package (MHQ-758).
- API keys are redacted under both the current `mhq_` prefix and the legacy
  `av_` prefix.

### Changed

- **The SDK version is now declared in exactly one place** (`package.json`) and
  injected into the bundle at build time. It was previously duplicated as a
  hand-maintained constant in `_internal/transport.ts`, which could drift from
  the released version and then misreport `sdk_version` on every span and in the
  `User-Agent` header. Builds run straight from source (vitest, ts-node) report
  `0.0.0-dev`, since a source checkout has no release version.
