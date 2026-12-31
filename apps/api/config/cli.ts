import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalizeClientVersion } from '@toktaken/shared'
import env from '#start/env'

const DEFAULT_CLI_PACKAGE_NAME = '@toktaken/harness-cli'
const FALLBACK_CLI_VERSION = '0.4.0'
const DEFAULT_CLI_UPGRADE_COMMAND = 'npm i -g @toktaken/harness-cli@latest'
const DEFAULT_CLI_RELEASE_NOTES_URL = 'https://github.com/Hanmo123/TokTaken/releases'

export interface CliVersionConfig {
  packageName: string
  latestVersion: string
  minSupportedVersion: string | null
  upgradeCommand: string
  releaseNotesUrl: string | null
  message: string | null
}

function readWorkspaceCliVersion(): string | null {
  const candidates = [
    new URL('../../../packages/harness-cli/package.json', import.meta.url),
    new URL('../../../../packages/harness-cli/package.json', import.meta.url),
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
      // Ignore missing workspace package.json in standalone builds.
    }
  }

  return null
}

function normalizeOptionalString(value: string | undefined): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

const packageName = normalizeOptionalString(env.get('CLI_PACKAGE_NAME')) ?? DEFAULT_CLI_PACKAGE_NAME
const latestVersion =
  normalizeClientVersion(env.get('CLI_LATEST_VERSION')) ??
  readWorkspaceCliVersion() ??
  FALLBACK_CLI_VERSION
const minSupportedVersion = normalizeClientVersion(env.get('CLI_MIN_SUPPORTED_VERSION'))
const upgradeCommand =
  normalizeOptionalString(env.get('CLI_UPGRADE_COMMAND')) ??
  (packageName === DEFAULT_CLI_PACKAGE_NAME
    ? DEFAULT_CLI_UPGRADE_COMMAND
    : `npm i -g ${packageName}@latest`)
const releaseNotesUrl =
  normalizeOptionalString(env.get('CLI_RELEASE_NOTES_URL')) ?? DEFAULT_CLI_RELEASE_NOTES_URL
const message = normalizeOptionalString(env.get('CLI_UPDATE_MESSAGE'))

const cliConfig: CliVersionConfig = {
  packageName,
  latestVersion,
  minSupportedVersion,
  upgradeCommand,
  releaseNotesUrl,
  message,
}

export default cliConfig
