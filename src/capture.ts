/**
 * Read one side of a change: the whole file as text, with a byte cap, a binary
 * probe, and — for binary content — a digest instead of the decoded text, so a
 * binary file never inflates the text cache or the budget.
 *
 * @module dsh-turn-changes/lib/capture
 */
import { open } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'

/** Bytes inspected for a NUL byte before the content counts as binary. */
const BINARY_PROBE_BYTES = 8000

/** Bytes a cached binary side is charged against the content budget. The
 * content itself is not kept — only its digest — so this is metadata cost. */
const BINARY_CACHE_COST = 256

/**
 * One side of a change: a missing path, a path that is not a regular file, a
 * file too large to keep, or a file with its text (or, when binary, a digest).
 */
export type Side =
  | { kind: 'absent'; byteLength: number }
  | { kind: 'unsupported'; byteLength: number }
  | { kind: 'oversized'; size: number; byteLength: number }
  | { kind: 'file'; text: string; binary: boolean; hash?: string; byteLength: number }

/** A side, or the marker a turn keeps for content it captured no text of. */
export type HeldSide = Side | { kind: 'unknown'; byteLength: number }

/**
 * Read a path's current content: absent, unsupported, oversized, or a file
 * with text (or a binary digest), its byte length, and its budget cost.
 */
export async function captureText(absolute: string, maxBytes: number): Promise<Side> {
  let handle
  try {
    handle = await open(absolute, 'r')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'absent', byteLength: 0 }
    throw error
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return { kind: 'unsupported', byteLength: 0 }
    // Size the buffer to the file (plus one byte past the cap), so a scan of
    // thousands of small files does not bill a 2 MiB buffer per read.
    const cap = Math.min(stat.size + 1, maxBytes + 1)
    const buffer = Buffer.allocUnsafe(cap)
    let length = 0
    while (length < cap) {
      const { bytesRead } = await handle.read(buffer, length, cap - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (stat.size > maxBytes || length > maxBytes) {
      return { kind: 'oversized', size: stat.size, byteLength: length }
    }
    const bytes = buffer.subarray(0, length)
    const binary = bytes.subarray(0, BINARY_PROBE_BYTES).includes(0) || !isUtf8(bytes)
    if (binary) {
      return {
        kind: 'file',
        text: '',
        binary: true,
        hash: createHash('sha1').update(bytes).digest('hex'),
        byteLength: length,
      }
    }
    return { kind: 'file', text: bytes.toString('utf8'), binary: false, byteLength: length }
  } finally {
    await handle.close()
  }
}

/**
 * Budget bytes one side occupies. Text costs its raw byte length; a binary
 * side costs only its digest; absent, unsupported, and oversized sides are
 * free (oversized files are never cached).
 */
export function sideCost(side: HeldSide | undefined): number {
  if (side === undefined || side.kind !== 'file') return 0
  if (side.binary === true) return BINARY_CACHE_COST
  return typeof side.byteLength === 'number' ? side.byteLength : Buffer.byteLength(side.text ?? '')
}

/**
 * Whether two sides hold the same content. Text compares exactly; a binary
 * side compares its digest, so rewriting identical bytes lists nothing.
 */
export function sameSide(a: HeldSide | undefined, b: HeldSide | undefined): boolean {
  if (a === undefined || b === undefined) return false
  if (a.kind !== b.kind) return false
  if (a.kind !== 'file' || b.kind !== 'file') return true
  if (a.binary === true || b.binary === true) return a.hash === b.hash
  return a.text === b.text
}
