/**
 * Queue consumer side (INFRACAP-08): run a job inside the trace of whoever sent it.
 *
 * Split from `queue-capture.ts` because these helpers are public API, re-exported
 * from the package root, while the producer side loads
 * `@opentelemetry/instrumentation`, which must never reach the browser build.
 * Keep this file free of Node-only imports.
 */

import { isQueueConsumerEnabled } from "./env";
import { extractTraceparent } from "../propagation";
import { runAsync, spanAsync, type RunHandle } from "./tracing";

export const TRACEPARENT = "traceparent";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRecord = Record<string, any>;

/** A BullMQ `Job`, or anything shaped like one. Only `queueName` and `opts.telemetry` are read. */
export type QueueJobLike = AnyRecord;
/** An SQS `Message`, or anything shaped like one. Only `MessageAttributes.traceparent` is read. */
export type SqsMessageLike = AnyRecord;

/** Never let capture throw into the caller. */
export function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export function queueNameFromUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const name = url.replace(/\/+$/, "").split("/").pop();
  return name || undefined;
}

/**
 * Process one BullMQ job inside the producer's trace. Pass-through unless
 * `AMUND_CAPTURE_QUEUE_CONSUMER=1`.
 *
 *     new Worker("jobs", (job) => continueFromBullMqJob(job, "jobs-worker", () => handle(job)))
 */
export async function continueFromBullMqJob<T>(
  job: QueueJobLike,
  agentName: string,
  fn: (handle: RunHandle | undefined) => Promise<T> | T,
): Promise<T> {
  if (!isQueueConsumerEnabled()) return fn(undefined);
  const tp = safe(() => job?.opts?.telemetry?.metadata);
  const dest = safe(() => (typeof job?.queueName === "string" ? job.queueName : undefined));
  return processInTrace(
    "bullmq",
    dest ?? undefined,
    typeof tp === "string" ? tp : undefined,
    agentName,
    fn,
  );
}

/**
 * Process one received SQS message inside the producer's trace. Pass-through
 * unless `AMUND_CAPTURE_QUEUE_CONSUMER=1`.
 */
export async function continueFromSqsMessage<T>(
  message: SqsMessageLike,
  agentName: string,
  fn: (handle: RunHandle | undefined) => Promise<T> | T,
  opts: { queueUrl?: string } = {},
): Promise<T> {
  if (!isQueueConsumerEnabled()) return fn(undefined);
  const tp = safe(() => message?.MessageAttributes?.[TRACEPARENT]?.StringValue);
  return processInTrace(
    "aws_sqs",
    queueNameFromUrl(opts.queueUrl),
    typeof tp === "string" ? tp : undefined,
    agentName,
    fn,
  );
}

async function processInTrace<T>(
  system: string,
  destination: string | undefined,
  traceparent: string | undefined,
  agentName: string,
  fn: (handle: RunHandle | undefined) => Promise<T> | T,
): Promise<T> {
  // A malformed value would only be ignored downstream; checking here keeps the
  // outcome ("fresh trace") explicit.
  const incoming = traceparent && extractTraceparent(traceparent) ? traceparent : undefined;
  const result = await runAsync({ agentName, incomingTraceparent: incoming }, (handle) =>
    spanAsync(
      {
        name: destination ? `process ${destination}` : "process",
        type: "custom",
        metadata: {
          "messaging.system": system,
          "messaging.operation.type": "process",
          ...(destination ? { "messaging.destination.name": destination } : {}),
        },
      },
      async () => fn(handle),
    ),
  );
  return result as T;
}
