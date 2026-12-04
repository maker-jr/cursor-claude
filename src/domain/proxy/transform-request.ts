import {
  CLAUDE_CODE_SYSTEM_MARKER,
  OPENAI_ONLY_BODY_KEYS,
  SAMPLING_BODY_KEYS,
  allowsSamplingParams,
  defaultMaxTokensForModel,
} from './policies'
import { applyThinkingDisplay } from './extended-thinking'
import { applyFastMode, type FastModeResult } from './fast-mode'
import {
  THINKING_BINDING_BETA,
  applyBetaFeatures,
  type BetaFeaturesResult,
} from './beta-features'
import type { ThinkingReplayStore } from './thinking-replay'
import type { AnthropicRequestBody } from './types'

export function stripOpenAiOnlyFields(body: Record<string, unknown>): void {
  for (const key of OPENAI_ONLY_BODY_KEYS) {
    delete body[key]
  }
}

// For streamed requests, stream each custom tool's input as it is generated
// instead of letting the API buffer a whole parameter (e.g. an entire file
// edit) before emitting it. Server tools (typed, no input_schema) reject the
// field, so only plain custom tools get it.
export function applyEagerInputStreaming(body: AnthropicRequestBody): void {
  if (body.stream !== true || !Array.isArray(body.tools)) return
  for (const tool of body.tools as Array<Record<string, unknown>>) {
    if (tool == null || typeof tool !== 'object') continue
    const isCustom = tool.type === undefined || tool.type === 'custom'
    if (isCustom && tool.input_schema && !('eager_input_streaming' in tool)) {
      tool.eager_input_streaming = true
    }
  }
}

// OpenAI-style clients may echo reasoning back on assistant messages; the
// Messages API rejects unknown message keys.
const ECHOED_REASONING_KEYS = ['reasoning_content', 'reasoning'] as const

const THINK_SECTION = /<think>[\s\S]*?<\/think>\s*/g
// 'quote' mode: "> **Thinking**" followed by consecutive "> " lines.
const QUOTE_THINKING_SECTION = /^> \*\*Thinking\*\*\n(?:>.*(?:\n|$))*\n*/gm

// 'details' mode: a collapsible <details><summary>Thought</summary> block
// ("Thinking" in builds before 1.8.1).
const DETAILS_THINKING_SECTION =
  /<details>\s*<summary>(?:Thought|Thinking)<\/summary>[\s\S]*?<\/details>\s*/g

function stripThinking(text: string): string {
  return text
    .replace(THINK_SECTION, '')
    .replace(QUOTE_THINKING_SECTION, '')
    .replace(DETAILS_THINKING_SECTION, '')
}

// In 'think' reasoning mode the client stores our <think>…</think> output as
// ordinary assistant text and sends it back next turn. Strip it so old
// reasoning isn't replayed to the model as if it were the reply.
export function stripEchoedThinkSections(
  messages: Array<Record<string, unknown>>,
): void {
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    if (typeof msg.content === 'string') {
      msg.content = stripThinking(msg.content)
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content as Array<Record<string, unknown>>) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          block.text = stripThinking(block.text)
        }
      }
      // An emptied text block is a 400 ("text content blocks must be non-empty").
      const blocks = msg.content as Array<Record<string, unknown>>
      const kept = blocks.filter((b) => !(b?.type === 'text' && b.text === ''))
      // Keep the client's prompt-cache breakpoint if it sat on a dropped block.
      const lostBreakpoint = blocks.find(
        (b) => !kept.includes(b) && b?.cache_control !== undefined,
      )?.cache_control
      const last = kept[kept.length - 1]
      if (
        lostBreakpoint !== undefined &&
        last &&
        !kept.some((b) => b?.cache_control !== undefined) &&
        last.type !== 'thinking' &&
        last.type !== 'redacted_thinking'
      ) {
        last.cache_control = lostBreakpoint
      }
      msg.content = kept
    }
  }
}

export interface TransformRequestResult {
  body: AnthropicRequestBody
  transformToOpenAIFormat: boolean
  fastMode: FastModeResult
  betaFeatures: BetaFeaturesResult
  /** Every extra anthropic-beta value this request needs. */
  betas: string[]
  /** Assistant turns whose original content (with thinking) was restored. */
  restoredTurns: number
}

export interface TransformRequestOptions {
  /** Restores earlier turns' signed thinking for OpenAI-style callers. */
  replay?: ThinkingReplayStore | null
}

// Restored thinking must never fail a request: a block whose conversation no
// longer matches (e.g. the client edited history) is dropped by the API
// instead of rejected. Only valid with adaptive thinking; a client's own
// block_binding choice is kept.
function ensureDropBlock(body: AnthropicRequestBody): boolean {
  const t = body.thinking as Record<string, unknown> | undefined
  if (t == null || typeof t !== 'object' || t.type !== 'adaptive') return false
  if (t.block_binding === undefined) {
    body.thinking = { ...t, block_binding: { prefix_mismatch_behavior: 'drop_block' } }
  }
  return true
}

// Normalize an incoming /v1/chat/completions or /v1/messages body into the
// Anthropic Messages shape.
//
// If the caller is already native claude-code (system[0].text starts with the
// Claude Code marker), we forward as-is. Otherwise we:
//   - Drop OpenAI-only fields that Anthropic rejects.
//   - Move any role=system messages into body.system.
//   - Prepend the claude-code marker to body.system (required for OAuth scope).
//   - Pin max_tokens to the per-model default (full output limit when streaming).
//
//   - Request summarized thinking (streamed back as reasoning_content) and
//     eager tool-input streaming, so Cursor shows thoughts and edits live.
//   - Restore earlier turns' signed thinking (options.replay), with
//     block_binding drop_block so a stale block is dropped, never a 400.
//
// Fast mode (`speed: "fast"`) and the beta body features (`fallbacks`,
// `thinking.block_binding`) are resolved for every caller, native included:
// kept with their beta header when the model accepts them, dropped otherwise.
//
// This function mutates + returns the body. Pure in the sense that it doesn't
// touch I/O or globals.
export function transformRequest(
  body: AnthropicRequestBody,
  options: TransformRequestOptions = {},
): TransformRequestResult {
  // Must read `service_tier` (Cursor's fast toggle) before it is stripped.
  const fastMode = applyFastMode(body)
  stripOpenAiOnlyFields(body as unknown as Record<string, unknown>)

  // Applies to every caller (including native claude-code): these params are
  // a hard 400 on models that removed them, so forwarding is never useful.
  if (!allowsSamplingParams(body.model)) {
    for (const key of SAMPLING_BODY_KEYS) {
      delete (body as unknown as Record<string, unknown>)[key]
    }
  }

  const betaFeatures = applyBetaFeatures(body)
  let restoredTurns = 0
  const extraBetas: string[] = []
  const done = (transformToOpenAIFormat: boolean): TransformRequestResult => ({
    body,
    transformToOpenAIFormat,
    fastMode,
    betaFeatures,
    betas: [...new Set([...fastMode.betas, ...betaFeatures.betas, ...extraBetas])],
    restoredTurns,
  })

  const alreadyClaudeCode = Boolean(
    body.system?.[0]?.text?.includes(CLAUDE_CODE_SYSTEM_MARKER),
  )
  if (alreadyClaudeCode || !body.messages) {
    return done(false)
  }

  const systemMessages = body.messages.filter(
    (msg) => (msg as { role?: string }).role === 'system',
  )
  body.messages = body.messages.filter(
    (msg) => (msg as { role?: string }).role !== 'system',
  )
  for (const msg of body.messages) {
    for (const key of ECHOED_REASONING_KEYS) delete msg[key]
  }
  stripEchoedThinkSections(body.messages)
  if (options.replay) restoredTurns = options.replay.restore(body.messages)

  if (!body.system) {
    body.system = []
  }
  body.system.unshift({
    type: 'text',
    text: CLAUDE_CODE_SYSTEM_MARKER,
  })

  for (const sysMsg of systemMessages) {
    body.system.push({
      type: 'text',
      text: String((sysMsg as { content?: unknown }).content ?? ''),
    })
  }

  const cap = defaultMaxTokensForModel(body.model, body.stream === true)
  if (cap != null) {
    body.max_tokens = cap
  }

  applyThinkingDisplay(body)
  applyEagerInputStreaming(body)
  if (restoredTurns > 0 && ensureDropBlock(body)) {
    extraBetas.push(THINKING_BINDING_BETA)
  }

  if (!body.metadata) {
    body.metadata = {}
  }

  return done(true)
}
