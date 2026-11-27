// Anthropic beta request features that Cursor sends in the request body.
// Each one is only accepted upstream with its `anthropic-beta` value set, so
// forwarding the field alone is a 400 ("Extra inputs are not permitted").
//
//   - `fallbacks` (server-side refusal fallback): when a model's safety
//     classifiers decline a request, the API re-runs it on a fallback model
//     inside the same call instead of ending the turn with a refusal.
//     Takes `"default"` or `[{ model, ... }]`.
//   - `thinking.block_binding` (preserved-thinking controls): tells the API
//     what to do when a replayed thinking block no longer matches its
//     conversation, e.g. `{ prefix_mismatch_behavior: "drop_block" }` to drop
//     the block instead of failing the request with a 400.
//
// Each feature is forwarded with its beta on models that accept it and
// stripped elsewhere. If upstream still rejects one (an unexpected model, or
// an account that can't use the beta), the route retries without it.

import type { AnthropicRequestBody } from './types'

export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01'
export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

export type BetaFeature = 'fallbacks' | 'block_binding'

export const BETA_FOR_FEATURE: Record<BetaFeature, string> = {
  fallbacks: SERVER_SIDE_FALLBACK_BETA,
  block_binding: THINKING_BINDING_BETA,
}

/**
 * Server-side fallback exists on the Claude 5 family except Haiku 5.5 (no
 * fallback target; a model list is a 400) and Sonnet 5. Unknown newer Claude
 * 5 ids are allowed through; a rejection is retried without the field.
 */
export function supportsServerSideFallback(model: string): boolean {
  if (!/^claude-(opus|sonnet|fable|mythos)-5(-|$)/.test(model)) return false
  return !/^claude-sonnet-5(-\d{8})?$/.test(model)
}

function thinkingObject(
  body: AnthropicRequestBody,
): Record<string, unknown> | null {
  const t = body.thinking
  return t != null && typeof t === 'object' && !Array.isArray(t)
    ? (t as Record<string, unknown>)
    : null
}

export function hasFeature(
  body: AnthropicRequestBody,
  feature: BetaFeature,
): boolean {
  if (feature === 'fallbacks') return body.fallbacks !== undefined
  return thinkingObject(body)?.block_binding !== undefined
}

/** Mutates `body`: removes the feature's field. */
export function removeFeature(
  body: AnthropicRequestBody,
  feature: BetaFeature,
): void {
  if (feature === 'fallbacks') {
    delete body.fallbacks
    return
  }
  const thinking = thinkingObject(body)
  if (thinking && 'block_binding' in thinking) {
    const { block_binding: _drop, ...rest } = thinking
    body.thinking = rest
  }
}

export interface BetaFeaturesResult {
  /** Features forwarded upstream (their betas are in `betas`). */
  forwarded: BetaFeature[]
  /** Features the client sent that this model can't take; removed. */
  stripped: BetaFeature[]
  /** Extra anthropic-beta values required for this request. */
  betas: string[]
}

/**
 * Mutates `body`: keeps each beta feature the model accepts (and reports its
 * beta), removes the rest. Run after the model id is canonicalised and the
 * thinking config is final.
 */
export function applyBetaFeatures(
  body: AnthropicRequestBody,
): BetaFeaturesResult {
  const result: BetaFeaturesResult = { forwarded: [], stripped: [], betas: [] }
  const accepts: Record<BetaFeature, () => boolean> = {
    fallbacks: () => supportsServerSideFallback(body.model),
    // Only valid alongside adaptive thinking; `enabled`, `disabled` and
    // Sonnet 5.5's `between_tools` all reject it.
    block_binding: () => thinkingObject(body)?.type === 'adaptive',
  }
  for (const feature of Object.keys(accepts) as BetaFeature[]) {
    if (!hasFeature(body, feature)) continue
    if (accepts[feature]()) {
      result.forwarded.push(feature)
      result.betas.push(BETA_FOR_FEATURE[feature])
    } else {
      removeFeature(body, feature)
      result.stripped.push(feature)
    }
  }
  return result
}

/**
 * Which forwarded feature a 400 is about, if any. Excludes the
 * preserved-thinking "bound to a different conversation" error: it names
 * block_binding as the fix, and dropping the field wouldn't help.
 */
export function rejectedBetaFeature(
  body: AnthropicRequestBody,
  status: number,
  errorText: string | undefined,
): BetaFeature | null {
  if (status !== 400 || !errorText) return null
  if (hasFeature(body, 'fallbacks') && /fallback/i.test(errorText)) {
    return 'fallbacks'
  }
  if (
    hasFeature(body, 'block_binding') &&
    /block_binding|thinking-binding/i.test(errorText) &&
    !/different conversation/i.test(errorText)
  ) {
    return 'block_binding'
  }
  return null
}
