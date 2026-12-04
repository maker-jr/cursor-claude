// Thinking replay: give the model back its own earlier thinking.
//
// Claude 5 models expect each earlier assistant turn to come back with its
// signed thinking blocks; with them, a multi-step agent turn continues its
// plan in short steps. OpenAI-style clients (Cursor) never receive the signed
// blocks, so they can't send them back, and the model re-plans from scratch
// every request.
//
// The proxy keeps each response's original content (signed thinking, text,
// tool calls) and, when a later request echoes that assistant turn, swaps the
// echo for the original. Echoes are matched by their tool-call ids (or, for a
// turn without tool calls, by its text). Restored content is identical on
// every request, so the client's prompt-cache breakpoints keep it cached.
//
// Nothing here can make a request fail: the route sets
// `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` whenever a
// block was restored, and retries without restored thinking if the API still
// objects.

import { createHash } from 'node:crypto'

export type ContentBlock = Record<string, unknown>

const STORABLE_TYPES = new Set(['thinking', 'redacted_thinking', 'text', 'tool_use'])
const THINKING_TYPES = new Set(['thinking', 'redacted_thinking'])

function blocksOf(content: unknown): ContentBlock[] | null {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return null
  return content.filter(
    (b): b is ContentBlock => b != null && typeof b === 'object',
  )
}

// Whitespace-insensitive, so the client's re-joining of text blocks (and the
// proxy's removal of its echoed "Thinking" quote) doesn't break the match.
function normalizedText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Identity of an assistant turn: its tool-call ids (unique per response), or
 * a hash of its text when it made no tool calls. Null when there is nothing
 * to match on.
 */
export function replayKey(content: unknown): string | null {
  const blocks = blocksOf(content)
  if (!blocks) return null
  const toolIds = blocks
    .filter((b) => b.type === 'tool_use' && typeof b.id === 'string')
    .map((b) => b.id as string)
  if (toolIds.length > 0) return 'tools:' + toolIds.join(',')
  const text = normalizedText(blocks)
  if (text === '') return null
  return 'text:' + createHash('sha256').update(text).digest('hex')
}

function hasSignedThinking(blocks: ContentBlock[]): boolean {
  return blocks.some(
    (b) =>
      (b.type === 'thinking' && typeof b.signature === 'string' && b.signature !== '') ||
      (b.type === 'redacted_thinking' && typeof b.data === 'string'),
  )
}

export interface ThinkingReplayOptions {
  /** Upper bound on stored JSON size, in bytes (oldest evicted first). */
  maxBytes?: number
}

export class ThinkingReplayStore {
  private readonly entries = new Map<string, { content: ContentBlock[]; bytes: number }>()
  private bytes = 0
  private readonly maxBytes: number

  constructor(options: ThinkingReplayOptions = {}) {
    this.maxBytes = options.maxBytes ?? 64 * 1024 * 1024
  }

  get size(): number {
    return this.entries.size
  }

  /**
   * Stores a complete response's content if it is worth replaying: it has
   * signed thinking, only block types we can echo exactly, and something to
   * match it by. Returns whether it was stored.
   */
  remember(content: unknown): boolean {
    const blocks = blocksOf(content)
    if (!blocks || blocks.length === 0) return false
    if (!blocks.every((b) => STORABLE_TYPES.has(b.type as string))) return false
    if (!hasSignedThinking(blocks)) return false
    // cache_control can't sit on a thinking block; the turn must end in
    // text or a tool call to carry the client's breakpoint.
    if (THINKING_TYPES.has(blocks[blocks.length - 1].type as string)) return false
    const key = replayKey(blocks)
    if (!key) return false

    const stored = JSON.parse(JSON.stringify(blocks)) as ContentBlock[]
    for (const b of stored) delete b.cache_control
    const bytes = JSON.stringify(stored).length
    if (bytes > this.maxBytes) return false

    this.delete(key)
    this.entries.set(key, { content: stored, bytes })
    this.bytes += bytes
    while (this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    return true
  }

  /**
   * Mutates `messages`: replaces each echoed assistant turn that matches a
   * stored response with the stored original. A cache_control breakpoint the
   * client put anywhere in the echoed turn moves to the restored turn's last
   * block. Returns how many turns were restored.
   */
  restore(messages: Array<Record<string, unknown>>): number {
    let restored = 0
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue
      const key = replayKey(msg.content)
      if (!key) continue
      const entry = this.entries.get(key)
      if (!entry) continue
      // Refresh recency: an active conversation keeps its entries.
      this.entries.delete(key)
      this.entries.set(key, entry)

      const content = JSON.parse(JSON.stringify(entry.content)) as ContentBlock[]
      const breakpoint = (blocksOf(msg.content) ?? []).find(
        (b) => b.cache_control !== undefined,
      )?.cache_control
      if (breakpoint !== undefined) {
        content[content.length - 1].cache_control = breakpoint
      }
      msg.content = content
      restored++
    }
    return restored
  }

  private delete(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.bytes -= entry.bytes
    this.entries.delete(key)
  }
}

/** True if any assistant message carries a thinking block. */
export function hasThinkingInMessages(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  return messages.some(
    (m) =>
      m?.role === 'assistant' &&
      Array.isArray(m.content) &&
      m.content.some((b: ContentBlock) => THINKING_TYPES.has(b?.type as string)),
  )
}

/** Mutates `messages`: removes thinking blocks from assistant messages. */
export function stripThinkingFromMessages(
  messages: Array<Record<string, unknown>>,
): void {
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    m.content = (m.content as ContentBlock[]).filter(
      (b) => !THINKING_TYPES.has(b?.type as string),
    )
  }
}

/** CURSOR_CLAUDE_THINKING_REPLAY=off disables replay (on by default). */
export function thinkingReplayEnabled(
  value = process.env.CURSOR_CLAUDE_THINKING_REPLAY,
): boolean {
  const v = value?.trim().toLowerCase()
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no')
}
