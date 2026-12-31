import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalizeClientVersion } from '@toktaken/shared'

const FALLBACK_REPORTER_VERSION = '0.4.0'

/**
 * Resolves a package's own `version` field from its nearest `package.json`
 * relative to the compiled module (`dist/*.js` or `dist-test/src/*.js`).
 */
export function resolvePackageVersion(moduleMetaUrl: string, fallback = FALLBACK_REPORTER_VERSION): string {
  const candidates = [
    new URL('../package.json', moduleMetaUrl),
    new URL('../../package.json', moduleMetaUrl),
  ]

  for (const candidate of candidates) {
    try {
      const raw = readFileSync(fileURLToPath(candidate), 'utf8')
      const parsed = JSON.parse(raw) as { version?: unknown }
      const normalized =
        typeof parsed.version === 'string' ? normalizeClientVersion(parsed.version) : null
      if (normalized) {
        return normalized
      }
    } catch {
      // Try next candidate path.
    }
  }

  return normalizeClientVersion(fallback) ?? FALLBACK_REPORTER_VERSION
}

export const REPORTER_VERSION = resolvePackageVersion(import.meta.url, FALLBACK_REPORTER_VERSION)

export const TOKTAKEN_PLUGIN_VERSION_MARKER = 'toktaken-plugin-version'

const PLUGIN_VERSION_LINE_RE =
  /(?:^|\r?\n)\s*(?:#|\/\/)\s*toktaken-plugin-version\s*:\s*([^\r\n]+)/i

export interface PluginVersionEvaluation {
  installedPluginVersion: string | null
  bundledPluginVersion: string
  pluginUpdateAvailable: boolean
}

export function formatShellPluginVersionHeader(version: string): string {
  const normalized = normalizeClientVersion(version) ?? REPORTER_VERSION
  return `# ${TOKTAKEN_PLUGIN_VERSION_MARKER}: ${normalized}`
}

export function formatJsPluginVersionHeader(version: string): string {
  const normalized = normalizeClientVersion(version) ?? REPORTER_VERSION
  return `// ${TOKTAKEN_PLUGIN_VERSION_MARKER}: ${normalized}`
}

export function extractPluginVersionFromContent(content: string): string | null {
  const match = PLUGIN_VERSION_LINE_RE.exec(content)
  if (!match?.[1]) {
    return null
  }
  return normalizeClientVersion(match[1])
}

export function resolvePluginVersion(
  explicitVersion: string | null | undefined,
  fallbackVersion = REPORTER_VERSION
): string {
  return (
    normalizeClientVersion(explicitVersion) ??
    normalizeClientVersion(fallbackVersion) ??
    REPORTER_VERSION
  )
}

export function evaluatePluginVersionStatus(
  installedVersion: string | null | undefined,
  bundledVersion: string
): PluginVersionEvaluation {
  const normalizedBundled = normalizeClientVersion(bundledVersion) ?? REPORTER_VERSION
  const normalizedInstalled = normalizeClientVersion(installedVersion)
  return {
    installedPluginVersion: normalizedInstalled,
    bundledPluginVersion: normalizedBundled,
    pluginUpdateAvailable: normalizedInstalled !== normalizedBundled,
  }
}

export function formatPluginVersionDetail(evaluation: PluginVersionEvaluation): string {
  if (!evaluation.pluginUpdateAvailable && evaluation.installedPluginVersion) {
    return `pluginVersion=v${evaluation.installedPluginVersion}`
  }
  const current = evaluation.installedPluginVersion
    ? `v${evaluation.installedPluginVersion}`
    : 'unknown'
  return `pluginVersion=${current} (outdated, bundled v${evaluation.bundledPluginVersion})`
}

/** Inspect only our generated code. Never execute commands read from host configuration. */
export function identifyHookRuntime(content: string): 'managed' | 'npx-cache' | undefined {
  const normalized = content.replace(/\\+/g, '/')
  if (/\/_npx\//i.test(normalized)) return 'npx-cache'
  if (/\/runtime\/[^/]+\/node_modules\/@toktaken\/harness-cli\/dist\/bin\.js/.test(normalized)) {
    return 'managed'
  }
  return undefined
}
