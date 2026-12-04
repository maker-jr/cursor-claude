import { describe, expect, it } from 'vitest'
import { defaultMaxTokensForModel, toOpenAIFinishReason } from './policies'

describe('defaultMaxTokensForModel', () => {
  describe('opus models', () => {
    const opusIds = [
      'claude-opus-4-5',
      'claude-opus-4-5-20251101',
      'claude-opus-4-6',
      'claude-opus-4-6-20251101',
      'claude-opus-4-7',
      'claude-opus-4-7-20260101',
      'claude-opus-latest',
    ]
    for (const id of opusIds) {
      it(`returns 32_000 for ${id}`, () => {
        expect(defaultMaxTokensForModel(id)).toBe(32_000)
      })
    }
  })

  describe('sonnet models', () => {
    const sonnetIds = [
      'claude-sonnet-4-5',
      'claude-sonnet-4-5-20251101',
      'claude-sonnet-4-6',
      'claude-sonnet-4-6-20251101',
      'claude-sonnet-latest',
    ]
    for (const id of sonnetIds) {
      it(`returns 64_000 for ${id}`, () => {
        expect(defaultMaxTokensForModel(id)).toBe(64_000)
      })
    }
  })

  describe('haiku / unknown models', () => {
    it('returns null for haiku (not pinned)', () => {
      expect(defaultMaxTokensForModel('claude-haiku-4-5')).toBeNull()
    })

    it('returns null for an unrecognised model', () => {
      expect(defaultMaxTokensForModel('gpt-4o')).toBeNull()
    })
  })
})

describe('defaultMaxTokensForModel when streaming', () => {
  it.each([
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-fable-5-2',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-opus-4-8',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
  ])('uses the full 128K output limit for %s', (id) => {
    expect(defaultMaxTokensForModel(id, true)).toBe(128_000)
  })

  it('keeps the old caps for models without 128K output', () => {
    expect(defaultMaxTokensForModel('claude-opus-4-5', true)).toBe(32_000)
    expect(defaultMaxTokensForModel('claude-sonnet-4-5', true)).toBe(64_000)
    expect(defaultMaxTokensForModel('claude-haiku-4-5', true)).toBeNull()
  })

  it('caps Fable / Mythos / Haiku 5.5 non-streaming requests', () => {
    expect(defaultMaxTokensForModel('claude-fable-5-2')).toBe(32_000)
    expect(defaultMaxTokensForModel('claude-haiku-5-5')).toBe(32_000)
  })
})

describe('toOpenAIFinishReason', () => {
  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['tool_use', 'tool_calls'],
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'content_filter'],
    ['pause_turn', 'stop'],
  ])('maps %s to %s', (from, to) => {
    expect(toOpenAIFinishReason(from)).toBe(to)
  })

  it('keeps a missing stop reason null', () => {
    expect(toOpenAIFinishReason(null)).toBeNull()
  })
})
