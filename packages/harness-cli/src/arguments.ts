import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function parseSimpleFlags(args: string[]): {
  positionals: string[]
  flags: Record<string, string | boolean>
} {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]
    if (!token) continue
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=')
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
      } else {
        const key = token.slice(2)
        const next = args[i + 1]
        if (next && !next.startsWith('--')) {
          flags[key] = next
          i += 1
        } else {
          flags[key] = true
        }
      }
    } else {
      positionals.push(token)
    }
  }

  return { positionals, flags }
}

export function resolveDefaultCliEntryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.join(here, 'bin.js')
}
