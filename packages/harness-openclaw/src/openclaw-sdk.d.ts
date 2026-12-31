declare module 'openclaw/plugin-sdk/plugin-entry' {
  export interface OpenClawPluginLogger {
    debug?(message: string, meta?: unknown): void
    info?(message: string, meta?: unknown): void
    warn?(message: string, meta?: unknown): void
    error?(message: string, meta?: unknown): void
  }

  export interface OpenClawPluginApiLike {
    id: string
    name: string
    version?: string
    description?: string
    pluginConfig?: Record<string, unknown>
    logger?: OpenClawPluginLogger
    on(
      hookName: string,
      handler: (event: unknown, ctx?: unknown) => unknown | Promise<unknown>,
      opts?: Record<string, unknown>
    ): void
  }

  export interface OpenClawPluginEntryInput {
    id: string
    name: string
    description?: string
    register(api: OpenClawPluginApiLike): void
  }

  export function definePluginEntry(entry: OpenClawPluginEntryInput): unknown
}
