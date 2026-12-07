/**
 * `@amundai/sdk/langchain` — adapter for plain `@langchain/core` (chains,
 * LLMs, tools, retrievers) as distinct from `@amundai/sdk/langgraph`
 * (LangGraph's graph-execution model).
 *
 * MHQ-482: port of `apps/sdk/python/src/amund/adapters/langchain.py`.
 *
 * ```ts
 * import { AmundCallbackHandler } from "@amundai/sdk/langchain";
 * import * as amund from "@amundai/sdk";
 *
 * const handler = new AmundCallbackHandler({ agentName: "my-agent" });
 * await amund.run({ agentName: "my-agent" }, async () => {
 *   await chain.invoke(input, { callbacks: [handler] });
 * });
 * ```
 *
 * See `callback-handler.ts`'s file-header for the full deviation notes
 * versus the Python adapter (no auto-trace creation, no subclass
 * relationship with `../langgraph/`, no cost computation yet).
 */

export {
  AmundCallbackHandler,
  coerceStateValue,
  extractModel,
  extractOutputText,
  extractTokenUsage,
  getCallbackHandlerClass,
} from "./callback-handler";

export type { AmundCallbackHandlerOptions, TokenUsage } from "./callback-handler";

export type {
  BaseMessageLike,
  CallbackHandlerSurface,
  DocumentLike,
  GenerationLike,
  LangChainCoreCallbacksModuleLike,
  LLMResultLike,
  SerializedLike,
} from "./types";
