import assert from 'node:assert/strict'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'
import {
  deriveRequestWireId,
  deriveWireId,
  loadReporterConfig,
  transformTurnToV2,
  upstreamMaskKey,
  type ReporterPaths,
} from '../src/index.js'

export function encode(turn: Turn, key: Uint8Array = Buffer.alloc(32)) {
  const result = transformTurnToV2(turn, key)
  assert.ok(result.ok)
  return result.payload
}

export async function expectedIds(paths: ReporterPaths) {
  const upstream = (await loadReporterConfig({ paths, env: {} })).upstreams[0]!
  const key = await upstreamMaskKey(upstream)
  return (raw: string, session?: string) => {
    const id = session ? deriveRequestWireId(key, session, raw) : deriveWireId(key, 'turn', raw)
    assert.ok(id.ok)
    return id.wireId
  }
}
