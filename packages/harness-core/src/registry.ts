import type { HarnessAdapter, HarnessId } from './types.js'

/**
 * Central registry for pluggable harness adapters (antigravity-cli, claude-code, codex, pi, opencode, ...).
 */
export class HarnessRegistry {
  private readonly adapters = new Map<HarnessId, HarnessAdapter>()
  private readonly aliases = new Map<HarnessId, HarnessId>()

  register(adapter: HarnessAdapter): this {
    if (this.adapters.has(adapter.id) || this.aliases.has(adapter.id)) {
      throw new Error(`Harness adapter "${adapter.id}" is already registered.`)
    }
    this.adapters.set(adapter.id, adapter)
    for (const alias of adapter.aliases ?? []) {
      const normalized = alias.trim()
      if (!normalized || normalized === adapter.id) continue
      if (this.adapters.has(normalized) || this.aliases.has(normalized)) {
        throw new Error(`Harness alias "${normalized}" is already registered.`)
      }
      this.aliases.set(normalized, adapter.id)
    }
    return this
  }

  get(id: HarnessId): HarnessAdapter | undefined {
    const direct = this.adapters.get(id)
    if (direct) return direct
    const canonical = this.aliases.get(id)
    return canonical ? this.adapters.get(canonical) : undefined
  }

  require(id: HarnessId): HarnessAdapter {
    const adapter = this.get(id)
    if (!adapter) {
      const available = this.list().map((item) => item.id).join(', ')
      throw new Error(
        `Unknown harness "${id}". Available harnesses: ${available || '(none)'}.`
      )
    }
    return adapter
  }

  listPlugins(): HarnessAdapter[] {
    return this.list().filter((item) => !item.syncOnly)
  }

  list(): HarnessAdapter[] {
    return Array.from(this.adapters.values())
  }
}
