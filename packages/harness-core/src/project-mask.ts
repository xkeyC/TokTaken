import { isMaskedLabel, PROJECT_TEXT_FORBIDDEN } from '@toktaken/shared'

// Keep ZWJ for emoji sequences. Reject bidi overrides, invisible separators and malformed text.
function unsafeText(value: string): boolean {
  return PROJECT_TEXT_FORBIDDEN.test(value) || /[\p{Cs}\uFFFD]|(?!\u200D)\p{Cf}/u.test(value)
}

/** Accept a repository slug or directory basename, never an unparsed URL or local path. */
export function normalizeProjectKey(value?: string | null): string | null {
  if (!value || unsafeText(value)) return null
  const slug = value.trim().replace(/\/+$/, '')
  if (!slug || /^(?:\/|~\/)|[\\:?#]|%[0-9a-f]{2}/i.test(slug)) return null
  const parts = slug.split('/')
  const name = parts
    .pop()!
    .trim()
    .replace(/\.git$/i, '')
    .trim()
    .normalize('NFC')
  parts.push(name)
  if (parts.some((part) => !part.trim() || part === '.' || part === '..')) return null
  return parts.join('/')
}

/** Pure selection from locally discovered metadata, preserving the full origin namespace. */
export function canonicalProjectKey(
  origin?: string | null,
  gitRootName?: string | null,
  cwdName?: string | null
): string | null {
  if (origin && !unsafeText(origin)) {
    const remote = origin.trim()
    const scp = /^[^@/:]+@[^/:]+:(.+)$/.exec(remote)
    let slug = scp?.[1]?.split(/[?#]/)[0]
    if (!scp && /^(?:https?|ssh|git):\/\//i.test(remote)) {
      try {
        slug = decodeURIComponent(new URL(remote).pathname)
      } catch {
        // A malformed remote cannot supply a repository identity.
      }
    }
    const key = normalizeProjectKey(slug?.replace(/^\/+/, ''))
    if (key) return key
  }
  return normalizeProjectKey(gitRootName) ?? normalizeProjectKey(cwdName)
}

// The server accepts arbitrary short labels. The local manifest and transport
// only accept the shape produced here, including when replaying persisted state.
export function isProjectHint(value: unknown): value is string | null {
  if (value === null) return true
  if (!isMaskedLabel(value) || !value || unsafeText(value)) return false
  return /^[^*\\/:?#]+\*{4}[^*\\/:?#]+$/u.test(value)
}

let graphemes: Intl.Segmenter | undefined

/** Partial mode only. Null means the display layer should use the project short code. */
export function maskProjectLabel(projectKey?: string | null): string | null {
  const key = normalizeProjectKey(projectKey)
  if (!key) return null
  const name = key.split('/').at(-1)!
  try {
    const segmenter = (graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' }))
    const chars = Array.from(segmenter.segment(name), ({ segment }) => segment)
    if (chars.length < 5) return null
    const keep = chars.length < 8 ? 1 : 2
    const first = chars.slice(0, keep).join('')
    const last = chars.slice(-keep).join('')
    const label = first + '****' + last
    if (label === name || !isMaskedLabel(label)) return null
    for (const edge of [first, last]) {
      if (/\*|^[\p{M}\u200D\s]|[\u200D\s]$/u.test(edge)) return null
    }
    return label
  } catch {
    return null
  }
}
