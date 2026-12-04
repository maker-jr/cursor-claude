// Policies and constants that drive request transformation and OAuth scoping.

// Cursor sends OpenAI Chat Completions fields; Anthropic Messages API rejects unknown keys.
export const OPENAI_ONLY_BODY_KEYS = [
  'stream_options',
  'frequency_penalty',
  'presence_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'n',
  'modalities',
  'prediction',
  'response_format',
  'seed',
  'service_tier',
  'store',
  'web_search_options',
] as const

// Sampling params were removed on Opus 4.7+ and the entire Claude 5 family —
// sending temperature/top_p/top_k there returns a 400 (Cursor sends
// temperature by default). They remain valid on the 4.6 generation and older,
// so allow only positively-recognized old ids and strip for anything newer or
// unknown.
export function allowsSamplingParams(model: string): boolean {
  return (
    model.includes('claude-3') ||
    model.includes('-4-0') ||
    model.includes('-4-1') ||
    model.includes('-4-5') ||
    model.includes('-4-6')
  )
}

export const SAMPLING_BODY_KEYS = ['temperature', 'top_p', 'top_k'] as const

export const CLAUDE_CODE_SYSTEM_MARKER =
  "You are Claude Code, Anthropic's official CLI for Claude."

// Models with a 128K output limit: the Claude 5 family, Opus 4.6-4.8 and
// Sonnet 4.6.
const MAX_OUTPUT_128K =
  /^claude-(opus|sonnet|haiku|fable|mythos)-5(-|$)|^claude-opus-4-[678](-|$)|^claude-sonnet-4-6(-|$)/

// The proxy pins max_tokens for non-claude-code callers because Cursor and
// similar clients don't send a cap sized for the model.
//
// Thinking counts against max_tokens, and on hard agent turns the newest
// models can think past 32K tokens; a turn that hits the cap mid-thought ends
// with no text and no tool call, and the Cursor agent stops. Streamed
// requests therefore get the model's full output limit (only tokens actually
// generated are used). Non-streamed requests keep smaller caps so a single
// response stays well inside HTTP timeouts.
export function defaultMaxTokensForModel(
  model: string,
  streaming = false,
): number | null {
  if (streaming && MAX_OUTPUT_128K.test(model)) return 128_000
  if (model.includes('opus')) return 32_000
  if (model.includes('sonnet')) return 64_000
  if (/^claude-(fable|mythos|haiku-5)/.test(model)) return 32_000
  return null
}

// Anthropic stop_reason -> OpenAI finish_reason. Passing Anthropic values
// through (e.g. "max_tokens") leaves OpenAI clients unable to tell a cut-off
// reply from a finished one.
export function toOpenAIFinishReason(
  stopReason: string | null | undefined,
): string | null {
  switch (stopReason) {
    case null:
    case undefined:
      return null
    case 'tool_use':
      return 'tool_calls'
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length'
    case 'refusal':
      return 'content_filter'
    default:
      // end_turn, stop_sequence, pause_turn and anything newer.
      return 'stop'
  }
}

export const OAUTH_SCOPES = 'org:create_api_key user:profile user:inference'

// Tool-input streaming is requested per tool (`eager_input_streaming`, see
// transform-request); the legacy fine-grained-tool-streaming beta must not be
// sent alongside it.
export const ANTHROPIC_BETA_HEADER = 'oauth-2025-04-20'
export const ANTHROPIC_VERSION = '2023-06-01'
export const USER_AGENT = '@anthropic-ai/sdk 1.2.12 node/22.13.1'
