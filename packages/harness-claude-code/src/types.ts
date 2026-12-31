export const CLAUDE_CODE_HARNESS_ID = 'claude-code'

/** Hook events TokTaken registers in Claude Code settings. */
export const CLAUDE_CODE_HOOK_EVENTS = [
  'Stop',
  'SubagentStop',
  'SessionEnd',
  'PostToolUse',
] as const
export type ClaudeCodeHookEvent = (typeof CLAUDE_CODE_HOOK_EVENTS)[number]

/** File name of the managed fail-open runner; also the marker used to identify TokTaken hook entries. */
export const CLAUDE_CODE_RUNNER_FILENAME = 'toktaken-claude-code-hook.sh'

/** Anthropic Messages API usage block as persisted in Claude Code transcripts. */
export interface ClaudeCodeUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null
    ephemeral_1h_input_tokens?: number | null
  } | null
  output_tokens_details?: { thinking_tokens?: number | null } | null
  service_tier?: string | null
  speed?: string | null
}

export interface ClaudeCodeMessage {
  id?: string
  role?: string
  model?: string
  stop_reason?: string | null
  content?: unknown
  usage?: ClaudeCodeUsage | null
}

/** Subset of Claude Code JSONL transcript entry fields that TokTaken relies on. */
export interface ClaudeCodeTranscriptEntry {
  type?: string
  subtype?: string
  id?: string
  requestRef?: string
  retryInMs?: number
  permissionDecision?: { source?: string; decision?: string }
  sourceToolUseID?: string
  uuid?: string
  parentUuid?: string | null
  sessionId?: string
  timestamp?: string
  cwd?: string
  version?: string
  isSidechain?: boolean
  isMeta?: boolean
  isCompactSummary?: boolean
  isApiErrorMessage?: boolean
  agentId?: string
  effort?: unknown
  perTurnEffort?: unknown
  durationMs?: number
  turnOrigin?: string
  turnPosition?: { promptIndex?: number; turnIndex?: number } | null
  toolUseResult?: unknown
  message?: ClaudeCodeMessage
}

/** Claude Code hook stdin payload (common + Stop/SubagentStop/SessionEnd fields). */
export interface ClaudeCodeHookStdin {
  session_id?: string
  transcript_path?: string
  cwd?: string
  hook_event_name?: string
  stop_hook_active?: boolean
  agent_id?: string
  agent_type?: string
  agent_transcript_path?: string
  reason?: string
}
