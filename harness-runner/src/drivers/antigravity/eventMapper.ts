// Re-exports from shared ACP event mapper for backwards compatibility with Antigravity imports.
export {
  extractCommandFromInput,
  flushActiveReasoning,
  flushAllPendingStreams,
  flushTextStream,
  mapAcpSessionUpdate as mapSessionUpdate,
  terminalizeOpenToolCalls,
  type AcpEventMapperContext as AntigravityEventMapperContext,
  type ActiveReasoningState,
  type StreamRedactorState,
  type TrackedAcpToolCall as TrackedAntigravityToolCall,
} from "../acp/eventMapper.js";
