// SHA-256 content hash helper for source-distillation (migration 114, X-9).
// Used to key ExampleDistillation rows so the same source file uploaded to
// any number of projects distills once and reuses the result.
//
// Keep this trivial — one caller, one responsibility.

import { createHash } from 'node:crypto'

/** Hex SHA-256 of the bytes. Stable across upload paths, 64 chars. */
export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
