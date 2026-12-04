import { describe, expect, it } from 'vitest'
import {
  ThinkingReplayStore,
  hasThinkingInMessages,
  replayKey,
  stripThinkingFromMessages,
  thinkingReplayEnabled,
} from './thinking-replay'

const thinking = (text = 'plan', signature = 'sig') => ({ type: 'thinking', thinking: text, signature })
const toolUse = (id: string) => ({ type: 'tool_use', id, name: 'Read', input: { path: '/a' } })

describe('replayKey', () => {
  it('keys tool-calling turns by their tool ids, ignoring text', () => {
    expect(replayKey([{ type: 'text', text: 'x' }, toolUse('t1'), toolUse('t2')])).toBe('tools:t1,t2')
  })

  it('keys text-only turns by whitespace-normalized text', () => {
    expect(replayKey([{ type: 'text', text: 'Hello\n\n  world' }])).toBe(replayKey('Hello world'))
    expect(replayKey([{ type: 'text', text: '   ' }])).toBeNull()
  })
})

describe('ThinkingReplayStore', () => {
  it('restores a tool-calling turn echoed without its thinking', () => {
    const store = new ThinkingReplayStore()
    const original = [thinking(), { type: 'text', text: 'Reading.' }, toolUse('t1')]
    expect(store.remember(original)).toBe(true)

    const messages: Array<Record<string, unknown>> = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading.', cache_control: { type: 'ephemeral' } },
          { type: 'tool_use', id: 't1', name: 'Read', input: { path: '/a' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    ]
    expect(store.restore(messages)).toBe(1)
    expect(messages[1].content).toEqual([
      thinking(),
      { type: 'text', text: 'Reading.' },
      { ...toolUse('t1'), cache_control: { type: 'ephemeral' } },
    ])
  })

  it('restores identically on every request (prompt cache stays warm)', () => {
    const store = new ThinkingReplayStore()
    store.remember([thinking(), toolUse('t1')])
    const echo = () => [{ role: 'assistant', content: [toolUse('t1')] }] as Array<Record<string, unknown>>
    const a = echo()
    const b = echo()
    store.restore(a)
    store.restore(b)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })

  it('restores a final text turn matched by its text', () => {
    const store = new ThinkingReplayStore()
    store.remember([thinking(), { type: 'text', text: 'Done.\n\nAll good.' }])
    const messages: Array<Record<string, unknown>> = [
      { role: 'assistant', content: 'Done. All good.' },
    ]
    expect(store.restore(messages)).toBe(1)
    expect((messages[0].content as unknown[])[0]).toEqual(thinking())
  })

  it('leaves unknown turns untouched', () => {
    const store = new ThinkingReplayStore()
    const messages: Array<Record<string, unknown>> = [
      { role: 'assistant', content: [toolUse('unknown')] },
    ]
    expect(store.restore(messages)).toBe(0)
    expect(messages[0].content).toEqual([toolUse('unknown')])
  })

  it.each([
    ['no thinking', [toolUse('t1')]],
    ['unsigned thinking', [thinking('x', ''), toolUse('t1')]],
    ['ending in thinking', [toolUse('t1'), thinking()]],
    ['an unknown block type', [thinking(), { type: 'server_tool_use', id: 's' }, toolUse('t1')]],
  ])('does not store a response with %s', (_label, content) => {
    expect(new ThinkingReplayStore().remember(content)).toBe(false)
  })

  it('stores redacted thinking', () => {
    expect(
      new ThinkingReplayStore().remember([{ type: 'redacted_thinking', data: 'enc' }, toolUse('t1')]),
    ).toBe(true)
  })

  it('evicts the least recently used entries past the byte limit', () => {
    const one = JSON.stringify([thinking(), toolUse('t1')]).length
    const store = new ThinkingReplayStore({ maxBytes: one * 2 + 10 })
    store.remember([thinking(), toolUse('t1')])
    store.remember([thinking(), toolUse('t2')])
    store.restore([{ role: 'assistant', content: [toolUse('t1')] }]) // t1 now most recent
    store.remember([thinking(), toolUse('t3')])
    expect(store.size).toBe(2)
    expect(store.restore([{ role: 'assistant', content: [toolUse('t2')] }])).toBe(0)
    expect(store.restore([{ role: 'assistant', content: [toolUse('t1')] }])).toBe(1)
  })
})

describe('thinking helpers', () => {
  it('detects and strips thinking in assistant messages', () => {
    const messages: Array<Record<string, unknown>> = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [thinking(), toolUse('t1')] },
    ]
    expect(hasThinkingInMessages(messages)).toBe(true)
    stripThinkingFromMessages(messages)
    expect(messages[1].content).toEqual([toolUse('t1')])
    expect(hasThinkingInMessages(messages)).toBe(false)
  })

  it('replay is on unless explicitly turned off', () => {
    expect(thinkingReplayEnabled(undefined)).toBe(true)
    expect(thinkingReplayEnabled('off')).toBe(false)
    expect(thinkingReplayEnabled('0')).toBe(false)
  })
})
