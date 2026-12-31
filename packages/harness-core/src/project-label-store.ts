import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  identityVersion,
  isLabelRevision,
  isWireId,
  type ProjectLabelRegistration,
  type WireId,
} from '@toktaken/shared'
import type { TokTakenTransportClient } from './client.js'
import { pathsForUpstream, readMode, readStoredConfig, validLocalId, validMode } from './config.js'
import { withFileLock } from './file-lock.js'
import { isProjectHint } from './project-mask.js'
import { nextLabelRevision } from './identity.js'
import type { ResolvedUpstreamConfig } from './types.js'

interface State extends ProjectLabelRegistration {
  registered: boolean
}

type Manifest = Map<WireId, State>

/** One current intent per project. No raw names, paths, or replay log. */
export class ProjectLabelStore {
  constructor(private readonly stateDir: string) {}

  private file(id: string): string {
    if (!validLocalId(id)) throw new Error('Invalid local upstream identifier')
    return path.join(this.stateDir, 'project-labels', id + '.json')
  }

  async list(id: string): Promise<State[]> {
    const raw = await readFile(this.file(id), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    })
    const parsed: State[] = JSON.parse(raw)
    return parsed
      .filter(
        (s) =>
          isWireId(s?.projectId) &&
          isLabelRevision(s.labelRevision) &&
          typeof s.registered === 'boolean' &&
          isProjectHint(s.maskedLabel)
      )
      .map(({ projectId, registered, labelRevision, maskedLabel }) => ({
        projectId,
        registered,
        labelRevision,
        maskedLabel,
      }))
  }

  private async edit(id: string, update: (entries: Manifest) => Promise<boolean>) {
    const file = this.file(id)
    await withFileLock(file + '.lock', async () => {
      const entries = new Map((await this.list(id)).map((s) => [s.projectId, s]))
      if (!(await update(entries))) return
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const temp = file + '.' + process.pid + '.tmp'
      await writeFile(temp, JSON.stringify([...entries.values()]) + '\n', { mode: 0o600 })
      await rename(temp, file)
    })
  }

  /** A stale hook must never restore a fragment after another process selects full. */
  async stage(upstream: ResolvedUpstreamConfig, desired = new Map<WireId, string | null>()) {
    const id = upstream.localId!
    await this.edit(id, async (entries) => {
      let mode = upstream.projectNameMode
      const paths = pathsForUpstream(upstream)
      if (paths) {
        const config = await readStoredConfig(paths)
        const binding = [
          ...(config.upstreams ?? []),
          ...Object.values(config.localProfiles ?? {}),
        ].find((item) => item.localId === id)
        if (!binding) throw new Error('Unknown privacy profile')
        mode = readMode(binding.privacy)
      }
      if (!validMode(mode)) throw new Error('Invalid project-name mode')
      const changes = new Map(desired)
      if (mode === 'full') for (const entry of entries.values()) changes.set(entry.projectId, null)
      let changed = false
      for (const [projectId, fragment] of changes) {
        if (mode === 'partial' && upstream.projectNameMode === 'full') continue
        const maskedLabel = mode === 'full' ? null : fragment
        if (!isWireId(projectId) || !isProjectHint(maskedLabel)) continue
        const previous = entries.get(projectId)
        if (previous?.maskedLabel === maskedLabel) continue
        entries.set(projectId, {
          projectId,
          maskedLabel,
          registered: false,
          labelRevision: nextLabelRevision(previous?.labelRevision),
        })
        changed = true
      }
      return changed
    })
  }

  async pendingClears(id: string) {
    return (await this.list(id)).filter((s) => !s.registered && s.maskedLabel === null).length
  }

  /** Re-read between batches and compare revisions after I/O. Never hold a lock over the network. */
  async flush(upstream: ResolvedUpstreamConfig, client: TokTakenTransportClient) {
    if (!client.registerProjectLabels) return
    const id = upstream.localId!
    const attempts = new Map<WireId, number>()
    for (;;) {
      await this.stage(upstream)
      const pending = (await this.list(id)).filter(
        (s) => !s.registered && (attempts.get(s.projectId) ?? 0) < 2
      )
      if (!pending.length) return
      const labels = pending
        .slice(0, 100)
        .map(({ projectId, maskedLabel, labelRevision }) => ({
          projectId,
          maskedLabel,
          labelRevision,
        }))
      for (const { projectId } of labels)
        attempts.set(projectId, (attempts.get(projectId) ?? 0) + 1)
      const result = await client.registerProjectLabels({ identityVersion, labels })
      const revisions = new Map(result.labels.map((s) => [s.projectId, s.labelRevision]))
      await this.edit(id, async (entries) => {
        let changed = false
        for (const sent of labels) {
          const revision = revisions.get(sent.projectId)
          const live = entries.get(sent.projectId)
          if (
            !live ||
            live.registered ||
            !isLabelRevision(revision) ||
            revision < sent.labelRevision
          )
            continue
          if (
            revision > live.labelRevision ||
            (revision === live.labelRevision && revision !== sent.labelRevision)
          ) {
            live.labelRevision = nextLabelRevision(revision)
          } else if (live.labelRevision === sent.labelRevision) live.registered = true
          else continue
          changed = true
        }
        return changed
      })
    }
  }
}
