import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RequestCapture } from '../../ports/request-capture'
import { getConfigDir } from '../storage/paths'

const ENABLED_VALUES = new Set(['1', 'true', 'on', 'yes'])

/**
 * Appends one JSON object per line to `filePath`. Entries are serialized
 * synchronously (so later mutation of the source object can't change what
 * is recorded) and written in order. Write failures are reported once and
 * otherwise ignored: capture must never break a request.
 */
export function createJsonlCapture(
  filePath: string,
  onError: (err: unknown) => void = () => {},
): RequestCapture {
  let chain: Promise<void> = mkdir(dirname(filePath), {
    recursive: true,
    mode: 0o700,
  }).then(() => undefined)
  let failed = false
  return {
    location: filePath,
    record(entry) {
      let line: string
      try {
        line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n'
      } catch (err) {
        onError(err)
        return
      }
      chain = chain
        .then(() => appendFile(filePath, line, { mode: 0o600 }))
        .catch((err) => {
          if (!failed) onError(err)
          failed = true
        })
    },
  }
}

/**
 * CURSOR_CLAUDE_CAPTURE=1 turns capture on, writing to a new file under
 * ~/.config/cursor-claude/captures/. Off (null) by default: captures contain
 * full prompts, code and tool output.
 */
export function captureFromEnv(
  value = process.env.CURSOR_CLAUDE_CAPTURE,
  onError?: (err: unknown) => void,
): RequestCapture | null {
  if (!value || !ENABLED_VALUES.has(value.trim().toLowerCase())) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return createJsonlCapture(
    join(getConfigDir(), 'captures', `requests-${stamp}.jsonl`),
    onError,
  )
}
