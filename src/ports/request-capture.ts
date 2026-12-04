// Debug capture of the traffic between the client and the proxy, for
// diagnosing client behavior (e.g. how Cursor echoes history back).
export interface RequestCapture {
  /** Where entries are written, for display. */
  readonly location: string
  /** Serializes `entry` immediately; writing may complete later. */
  record(entry: Record<string, unknown>): void
}
