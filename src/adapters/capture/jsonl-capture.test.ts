import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureFromEnv, createJsonlCapture } from './jsonl-capture'

let dir: string | null = null
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = null
})

// Writes land asynchronously; poll for the expected state (up to 5s).
async function waitFor(check: () => Promise<boolean> | boolean) {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for capture writes')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function lineCount(file: string): Promise<number> {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

describe('createJsonlCapture', () => {
  it('writes one JSON line per entry, in order, snapshotting at record time', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-capture-'))
    const file = join(dir, 'nested', 'c.jsonl')
    const cap = createJsonlCapture(file)
    const body = { model: 'm', n: 1 }
    cap.record({ kind: 'request', id: 1, body })
    body.n = 2 // mutation after record must not show up
    cap.record({ kind: 'response', id: 1 })
    await waitFor(async () => (await lineCount(file)) === 2)
    const lines = (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    expect(lines.map((l) => l.kind)).toEqual(['request', 'response'])
    expect(lines[0].body).toEqual({ model: 'm', n: 1 })
    expect(typeof lines[0].at).toBe('string')
  })

  it('reports a write failure once and never throws', async () => {
    const errors: unknown[] = []
    const cap = createJsonlCapture('/dev/null/not-a-dir/c.jsonl', (e) => errors.push(e))
    cap.record({ a: 1 })
    cap.record({ a: 2 })
    await waitFor(() => errors.length > 0)
    await new Promise((r) => setTimeout(r, 50)) // a second error would land by now
    expect(errors).toHaveLength(1)
  })
})

describe('captureFromEnv', () => {
  it('is off unless explicitly enabled', () => {
    expect(captureFromEnv(undefined)).toBeNull()
    expect(captureFromEnv('')).toBeNull()
    expect(captureFromEnv('0')).toBeNull()
    expect(captureFromEnv('1')?.location).toMatch(/captures\/requests-.*\.jsonl$/)
  })
})
