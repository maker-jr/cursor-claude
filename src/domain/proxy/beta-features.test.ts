import { describe, expect, it } from 'vitest'
import {
  SERVER_SIDE_FALLBACK_BETA,
  THINKING_BINDING_BETA,
  applyBetaFeatures,
  rejectedBetaFeature,
  supportsServerSideFallback,
} from './beta-features'
import type { AnthropicRequestBody } from './types'

const BINDING = { prefix_mismatch_behavior: 'drop_block' }

describe('supportsServerSideFallback', () => {
  it.each([
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-mythos-5-2',
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-sonnet-5-5',
  ])('accepts %s', (model) => {
    expect(supportsServerSideFallback(model)).toBe(true)
  })

  it.each([
    'claude-haiku-5-5',
    'claude-sonnet-5',
    'claude-sonnet-5-20260101',
    'claude-opus-4-8',
    'claude-sonnet-4-5',
  ])('rejects %s', (model) => {
    expect(supportsServerSideFallback(model)).toBe(false)
  })
})

describe('applyBetaFeatures', () => {
  it('forwards fallbacks with its beta on a supported model', () => {
    const body: AnthropicRequestBody = { model: 'claude-fable-5-2', fallbacks: 'default' }
    const r = applyBetaFeatures(body)
    expect(body.fallbacks).toBe('default')
    expect(r.betas).toEqual([SERVER_SIDE_FALLBACK_BETA])
    expect(r.forwarded).toEqual(['fallbacks'])
  })

  it('strips fallbacks on a model without server-side fallback', () => {
    const body: AnthropicRequestBody = {
      model: 'claude-haiku-5-5',
      fallbacks: [{ model: 'claude-opus-4-8' }],
    }
    const r = applyBetaFeatures(body)
    expect(body.fallbacks).toBeUndefined()
    expect(r.betas).toEqual([])
    expect(r.stripped).toEqual(['fallbacks'])
  })

  it('forwards block_binding with its beta under adaptive thinking', () => {
    const body: AnthropicRequestBody = {
      model: 'claude-fable-5-2',
      thinking: { type: 'adaptive', block_binding: BINDING },
    }
    const r = applyBetaFeatures(body)
    expect(body.thinking).toEqual({ type: 'adaptive', block_binding: BINDING })
    expect(r.betas).toEqual([THINKING_BINDING_BETA])
  })

  it.each([
    [{ type: 'between_tools', block_binding: BINDING }, { type: 'between_tools' }],
    [{ type: 'disabled', block_binding: BINDING }, { type: 'disabled' }],
    [
      { type: 'enabled', budget_tokens: 4000, block_binding: BINDING },
      { type: 'enabled', budget_tokens: 4000 },
    ],
  ])('strips block_binding from non-adaptive thinking %j', (thinking, expected) => {
    const body: AnthropicRequestBody = { model: 'claude-sonnet-5-5', thinking }
    const r = applyBetaFeatures(body)
    expect(body.thinking).toEqual(expected)
    expect(r.stripped).toEqual(['block_binding'])
    expect(r.betas).toEqual([])
  })

  it('handles both features together', () => {
    const body: AnthropicRequestBody = {
      model: 'claude-opus-5-5',
      fallbacks: 'default',
      thinking: { type: 'adaptive', block_binding: BINDING },
    }
    expect(applyBetaFeatures(body).betas).toEqual([
      SERVER_SIDE_FALLBACK_BETA,
      THINKING_BINDING_BETA,
    ])
  })

  it('adds nothing when neither feature is present', () => {
    const body: AnthropicRequestBody = { model: 'claude-opus-5-5' }
    expect(applyBetaFeatures(body)).toEqual({ forwarded: [], stripped: [], betas: [] })
  })
})

describe('rejectedBetaFeature', () => {
  const both: AnthropicRequestBody = {
    model: 'claude-fable-5-2',
    fallbacks: 'default',
    thinking: { type: 'adaptive', block_binding: BINDING },
  }

  it('identifies a rejected fallbacks field', () => {
    expect(
      rejectedBetaFeature(both, 400, 'fallbacks: Extra inputs are not permitted'),
    ).toBe('fallbacks')
    expect(
      rejectedBetaFeature(both, 400, 'fallbacks.0.model: claude-x is not an allowed fallback model'),
    ).toBe('fallbacks')
  })

  it('identifies a rejected block_binding field', () => {
    expect(
      rejectedBetaFeature(
        both,
        400,
        'thinking.adaptive.block_binding: Extra inputs are not permitted',
      ),
    ).toBe('block_binding')
  })

  it('ignores the "different conversation" error, which removing the field would not fix', () => {
    expect(
      rejectedBetaFeature(
        both,
        400,
        'messages.5.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block".',
      ),
    ).toBeNull()
  })

  it('ignores fields the request did not send and non-400 statuses', () => {
    const plain: AnthropicRequestBody = { model: 'claude-fable-5-2' }
    expect(rejectedBetaFeature(plain, 400, 'fallbacks: Extra inputs')).toBeNull()
    expect(rejectedBetaFeature(both, 429, 'fallbacks')).toBeNull()
  })
})
