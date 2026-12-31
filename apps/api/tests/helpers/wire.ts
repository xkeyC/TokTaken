import { createHash } from 'node:crypto'
import {
  isWireId,
  wireIdToUuid,
  type WireId,
  type TelemetryTurnIngestInput,
} from '@toktaken/shared'

/** Reproducible synthetic IDs for fixtures only. */
export function wire(value: string): WireId {
  return isWireId(value)
    ? value
    : (createHash('sha256').update(value).digest('hex').slice(0, 32) as WireId)
}

export function uuid(value: string) {
  return wireIdToUuid(wire(value))
}

export type TurnFixture = Omit<TelemetryTurnIngestInput, 'requests'> & {
  identityVersion: 2
  requests: (TelemetryTurnIngestInput['requests'][number] & { requestId: string })[]
}
