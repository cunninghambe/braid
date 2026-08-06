/**
 * Delegation — public surface (SPEC.md §6.7).
 *
 * Two pieces, deliberately separable: `createBroker` is the mechanism (resolve,
 * intersect, slice, spawn, report), and `createDelegateTool` is the model-facing
 * shell around it. The composition root builds one broker per session and
 * attaches its `delegate` to that session's `ToolContext`; nothing else in the
 * harness needs to know either exists.
 */

export {
  createBroker,
  DELEGATE_TOOL_NAME,
  extractJson,
  validateAgainstSchema,
  asBrokerDelegate,
  type BackgroundTaskInfo,
  type BrokerContextInput,
  type BrokerDelegate,
  type BrokeredDelegateRequest,
  type BrokerDeps,
  type DelegateBroker,
  type ModelUsageEntry,
  type ParentSession,
  type ValidationOutcome,
} from "./broker.js";

export { createDelegateTool, delegateTool, renderDelegateResult } from "./tool.js";
