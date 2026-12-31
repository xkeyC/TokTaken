import assert from 'node:assert/strict'
import {
  deriveRequestWireId,
  deriveWireId,
  loadReporterConfig,
  transformTurnToV2,
  upstreamMaskKey,
  type ReporterPaths,
} from '@toktaken/harness-core'
import type { TelemetryTurnIngestInput as Turn } from '@toktaken/shared'

export async function identities(paths: ReporterPaths, env: NodeJS.ProcessEnv = {}, index = 0) {
  const profile = (await loadReporterConfig({ paths, env })).upstreams[index]!
  const key = await upstreamMaskKey(profile)
  return {
    turn: (row: Turn) => {
      const result = transformTurnToV2(row, key)
      assert.ok(result.ok)
      return result.payload
    },
    id: (value: string, domain: 'turn' | 'session' = 'turn') => {
      const result = deriveWireId(key, domain, value)
      assert.ok(result.ok)
      return result.wireId
    },
    request: (s: string, r: string) => {
      const result = deriveRequestWireId(key, s, r)
      assert.ok(result.ok)
      return result.wireId
    },
  }
}
