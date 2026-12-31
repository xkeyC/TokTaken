import { resolvePackageVersion } from '@toktaken/harness-core'

export const CLI_VERSION = resolvePackageVersion(import.meta.url, '0.2.0')
export const DEFAULT_CARD_OUTER_WIDTH = 88

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  normalIntensity: '\x1b[22m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
} as const

// Matches standard CSI ANSI escape sequences (SGR colors, cursor visibility, erase).
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const ANSI_TOKEN_RE = /(\x1b\[[0-9;]*m)/g

export type BadgeTone = 'success' | 'warn' | 'error' | 'info' | 'muted'
export type BoxTone = 'cyan' | 'green' | 'yellow' | 'muted'

export interface SubtleSurfacePalette {
  mode: 'light' | 'dark'
  bgRgb: readonly [number, number, number]
  fgRgb: readonly [number, number, number]
  hintRgb: readonly [number, number, number]
}

const DEFAULT_LIGHT_SURFACE: SubtleSurfacePalette = {
  mode: 'light',
  bgRgb: [236, 238, 242],
  fgRgb: [38, 40, 44],
  hintRgb: [108, 112, 118],
}

const DEFAULT_DARK_SURFACE: SubtleSurfacePalette = {
  mode: 'dark',
  bgRgb: [38, 42, 48],
  fgRgb: [232, 235, 240],
  hintRgb: [148, 152, 158],
}

let activeSurfacePalette: SubtleSurfacePalette = DEFAULT_LIGHT_SURFACE

export function getActiveSurfacePalette(): SubtleSurfacePalette {
  return activeSurfacePalette
}

export function setActiveSurfacePalette(palette: SubtleSurfacePalette): void {
  activeSurfacePalette = palette
}

export function buildSurfacePaletteFromBgRgb(
  r: number,
  g: number,
  b: number
): SubtleSurfacePalette {
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  if (luminance > 140) {
    // Light terminal: blend a subtle ~5% cool slate surface tint, capped at <= 242
    // so both 24-bit truecolor and 256-color quantized terminals render a visible soft tint.
    return {
      mode: 'light',
      bgRgb: [
        Math.min(240, clampByte(r * 0.945 + 76 * 0.055)),
        Math.min(241, clampByte(g * 0.945 + 88 * 0.055)),
        Math.min(243, clampByte(b * 0.945 + 108 * 0.055)),
      ],
      fgRgb: [38, 40, 44],
      hintRgb: [108, 112, 118],
    }
  }
  // Dark terminal: lift background by ~9% toward a soft cool slate surface container.
  return {
    mode: 'dark',
    bgRgb: [
      Math.max(36, clampByte(r * 0.91 + 148 * 0.09)),
      Math.max(38, clampByte(g * 0.91 + 160 * 0.09)),
      Math.max(42, clampByte(b * 0.91 + 176 * 0.09)),
    ],
    fgRgb: [232, 235, 240],
    hintRgb: [148, 152, 158],
  }
}

export function resolveFallbackSurfacePalette(
  env: NodeJS.ProcessEnv = process.env
): SubtleSurfacePalette {
  const explicit = env.TOKTAKEN_THEME?.trim().toLowerCase()
  if (explicit === 'dark') return DEFAULT_DARK_SURFACE
  if (explicit === 'light') return DEFAULT_LIGHT_SURFACE

  const colorFgBg = env.COLORFGBG?.trim()
  if (colorFgBg) {
    const parts = colorFgBg.split(';').map((part) => Number(part))
    const bgIdx = parts.at(-1)
    if (typeof bgIdx === 'number' && Number.isFinite(bgIdx)) {
      return bgIdx >= 7 ? DEFAULT_LIGHT_SURFACE : DEFAULT_DARK_SURFACE
    }
  }

  return DEFAULT_LIGHT_SURFACE
}

function clampByte(val: number): number {
  return Math.max(0, Math.min(255, Math.round(val)))
}

export interface CliUiOptions {
  useColor?: boolean
  width?: number
  surfacePalette?: SubtleSurfacePalette
}

export interface KeyValueRow {
  key: string
  value: string
  /** Optional blank spacer row inserted above this key-value row. */
  spacerBefore?: boolean
}

export interface CliUi {
  readonly useColor: boolean
  /** Outer width of the 4-sided card (excluding 2-space left margin). */
  readonly width: number
  bold(text: string): string
  dim(text: string): string
  cyan(text: string): string
  green(text: string): string
  yellow(text: string): string
  red(text: string): string
  badge(label: string, tone?: BadgeTone): string
  banner(title: string, subtitle?: string): string
  section(title: string, rightHint?: string): string
  railLine(text?: string, continuationIndent?: number): string
  footer(hint?: string): string
  rule(): string
  box(lines: readonly string[], options?: { title?: string; tone?: BoxTone }): string
  kvRows(
    rows: readonly KeyValueRow[],
    options?: { rail?: boolean; sep?: ':' | '=' | ''; minKeyWidth?: number; indent?: number }
  ): string
  statusLine(
    tone: 'success' | 'warn' | 'error' | 'info' | 'muted',
    text: string,
    indent?: number
  ): string
  note(
    items: readonly string[],
    options?: { title?: string; padTop?: boolean; padBottom?: boolean }
  ): string
}

export function resolveCardOuterWidth(explicitWidth?: number, columns?: number): number {
  if (typeof explicitWidth === 'number' && Number.isFinite(explicitWidth)) {
    return Math.max(58, Math.round(explicitWidth))
  }
  const termCols =
    columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined)
  if (typeof termCols === 'number' && termCols > 0) {
    return Math.max(58, Math.min(DEFAULT_CARD_OUTER_WIDTH, termCols - 4))
  }
  return DEFAULT_CARD_OUTER_WIDTH
}

export function resolveUseColor(options: {
  env?: NodeJS.ProcessEnv
  hasCustomStdout?: boolean
  isTTY?: boolean
}): boolean {
  if (options.hasCustomStdout) {
    return false
  }
  const env = options.env ?? process.env
  if (env.NO_COLOR || env.FORCE_COLOR === '0') {
    return false
  }
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY)
  return isTTY
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '')
}

export function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0
  if (code < 0x20 || code === 0x7f) return 0
  return isFullwidthCodePoint(code) ? 2 : 1
}

/**
 * Computes terminal column width accounting for East Asian Wide / Fullwidth CJK characters.
 */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text)
  let width = 0
  for (const ch of plain) {
    width += charDisplayWidth(ch)
  }
  return width
}

export function padEndDisplay(text: string, targetWidth: number): string {
  const current = displayWidth(text)
  if (current >= targetWidth) {
    return text
  }
  return `${text}${' '.repeat(targetWidth - current)}`
}

/**
 * Truncates an ANSI-styled string to fit within `maxWidth` display columns.
 */
export function truncateAnsiDisplay(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {
    return text
  }
  if (maxWidth <= 3) {
    return '.'.repeat(Math.max(0, maxWidth))
  }
  const limit = maxWidth - 3
  const parts = text.split(ANSI_TOKEN_RE)
  let out = ''
  let width = 0
  let hasAnsi = false

  for (const part of parts) {
    if (!part) continue
    if (part.startsWith('\x1b[')) {
      out += part
      hasAnsi = true
      continue
    }
    for (const ch of part) {
      const w = charDisplayWidth(ch)
      if (width + w > limit) {
        return `${out}...${hasAnsi ? ANSI.reset : ''}`
      }
      out += ch
      width += w
    }
  }
  return `${out}...${hasAnsi ? ANSI.reset : ''}`
}

/**
 * Wraps an ANSI-styled string into lines of at most `maxWidth` display columns,
 * preserving active ANSI SGR codes across line breaks and padding every line to
 * exact `maxWidth` columns so right-hand box borders align to the exact character cell.
 */
export function wrapAndPadAnsiLines(
  text: string,
  maxWidth: number,
  continuationIndent = 0
): string[] {
  if (maxWidth <= 4) {
    return [padEndDisplay(stripAnsi(text).slice(0, Math.max(1, maxWidth)), Math.max(1, maxWidth))]
  }

  if (text.length === 0) {
    return [' '.repeat(maxWidth)]
  }

  if (displayWidth(text) <= maxWidth) {
    return [padEndDisplay(text, maxWidth)]
  }

  const clampedIndent = Math.min(Math.max(0, continuationIndent), Math.floor(maxWidth / 2))
  const indentPrefix = ' '.repeat(clampedIndent)

  const parts = text.split(ANSI_TOKEN_RE)
  const lines: string[] = []
  let activeSgr: string[] = []
  let currentLine = ''
  let currentWidth = 0

  const flushLine = () => {
    const closeReset = activeSgr.length > 0 ? ANSI.reset : ''
    const pad = ' '.repeat(Math.max(0, maxWidth - currentWidth))
    lines.push(`${currentLine}${closeReset}${pad}`)
    currentLine = `${indentPrefix}${activeSgr.join('')}`
    currentWidth = clampedIndent
  }

  for (const part of parts) {
    if (!part) continue
    if (part.startsWith('\x1b[')) {
      if (part === ANSI.reset) {
        activeSgr = []
      } else {
        activeSgr.push(part)
      }
      currentLine += part
      continue
    }

    for (const ch of part) {
      const w = charDisplayWidth(ch)
      if (currentWidth + w > maxWidth) {
        flushLine()
      }
      currentLine += ch
      currentWidth += w
    }
  }

  if (currentWidth > clampedIndent || lines.length === 0) {
    const closeReset = activeSgr.length > 0 ? ANSI.reset : ''
    const pad = ' '.repeat(Math.max(0, maxWidth - currentWidth))
    lines.push(`${currentLine}${closeReset}${pad}`)
  }

  return lines
}

/**
 * Wraps plain text to fit within `maxWidth` display columns without breaking ASCII
 * identifiers mid-word or stranding closing/separator punctuation at line start.
 */
export function wrapPlainTextSmart(text: string, maxWidth: number): string[] {
  const safeMax = Math.max(8, maxWidth)
  if (!text) return ['']
  if (displayWidth(text) <= safeMax) return [text]

  const NO_LINE_START = new Set(['、', '，', '。', '；', '：', '）', ')', ']', '》', '”', '’', ',', '.', ';', ':'])
  const rawTokens = text.match(/[A-Za-z0-9._:/-]+|\s+|./gu) ?? [text]
  const tokens: string[] = []
  for (const token of rawTokens) {
    if (NO_LINE_START.has(token) && tokens.length > 0 && !/^\s+$/.test(tokens[tokens.length - 1]!)) {
      tokens[tokens.length - 1] += token
    } else {
      tokens.push(token)
    }
  }

  const lines: string[] = []
  let current = ''
  let currentWidth = 0

  const pushLine = () => {
    lines.push(current.trimEnd())
    current = ''
    currentWidth = 0
  }

  for (const token of tokens) {
    const isSpace = /^\s+$/.test(token)
    if (isSpace && currentWidth === 0) continue

    const w = displayWidth(token)
    if (currentWidth > 0 && currentWidth + w > safeMax) {
      pushLine()
      if (isSpace) continue
    }

    if (w <= safeMax) {
      current += token
      currentWidth += w
      continue
    }

    // Single token wider than line budget: hard-break cleanly by character width.
    for (const ch of token) {
      const cw = charDisplayWidth(ch)
      if (currentWidth > 0 && currentWidth + cw > safeMax) {
        pushLine()
      }
      current += ch
      currentWidth += cw
    }
  }

  if (current.length > 0 || lines.length === 0) {
    lines.push(current.trimEnd())
  }
  return lines
}

export function formatFramedRow(
  useColor: boolean,
  outerWidth: number,
  content = '',
  continuationIndent = 0
): string {
  const border = useColor ? `${ANSI.dim}│${ANSI.reset}` : '│'
  const innerWidth = Math.max(10, outerWidth - 6)
  const wrapped = wrapAndPadAnsiLines(content, innerWidth, continuationIndent)
  return wrapped.map((line) => `  ${border}  ${line}  ${border}`).join('\n')
}

export function formatFramedHeader(
  useColor: boolean,
  outerWidth: number,
  corner: '╭' | '├' | '╰',
  endCorner: '╮' | '┤' | '╯',
  styledTitle?: string,
  styledRightHint?: string
): string {
  const paintDim = (s: string) => (useColor ? `${ANSI.dim}${s}${ANSI.reset}` : s)

  if (!styledTitle) {
    return `  ${paintDim(`${corner}${'─'.repeat(Math.max(2, outerWidth - 2))}${endCorner}`)}`
  }

  const maxTitleCols = outerWidth - 7
  const safeTitle =
    displayWidth(styledTitle) > maxTitleCols
      ? truncateAnsiDisplay(styledTitle, maxTitleCols)
      : styledTitle
  const titleWidth = displayWidth(safeTitle)

  if (styledRightHint) {
    const hintWidth = displayWidth(styledRightHint)
    if (titleWidth + hintWidth + 10 <= outerWidth) {
      const middleDashes = outerWidth - titleWidth - hintWidth - 8
      return `  ${paintDim(`${corner}─`)} ${safeTitle} ${paintDim('─'.repeat(middleDashes))} ${styledRightHint} ${paintDim(`─${endCorner}`)}`
    }
  }

  const dashCount = Math.max(2, outerWidth - titleWidth - 5)
  return `  ${paintDim(`${corner}─`)} ${safeTitle} ${paintDim(`${'─'.repeat(dashCount)}${endCorner}`)}`
}

/**
 * Renders a 3-row soft-tinted callout banner inside the card (`│  [tinted block]  │`)
 * with 1 blank tinted padding row above and 1 blank tinted padding row below, and NO
 * left/right horizontal crossbars (`├─ ... ─┤`).
 */
export function formatTintedBannerBlock(
  useColor: boolean,
  outerWidth: number,
  plainTitle: string,
  plainRightHint?: string,
  palette: SubtleSurfacePalette = activeSurfacePalette
): string {
  const border = useColor ? `${ANSI.dim}│${ANSI.reset}` : '│'
  const innerWidth = Math.max(10, outerWidth - 6)
  const maxTextCols = Math.max(4, innerWidth - 4)

  const safeTitle =
    displayWidth(plainTitle) > maxTextCols
      ? stripAnsi(truncateAnsiDisplay(plainTitle, maxTextCols))
      : stripAnsi(plainTitle)
  const titleWidth = displayWidth(safeTitle)

  const safeHint = plainRightHint ? stripAnsi(plainRightHint) : undefined
  const hintWidth = safeHint ? displayWidth(safeHint) : 0
  const showHint = Boolean(safeHint && titleWidth + hintWidth + 6 <= innerWidth)

  if (!useColor) {
    const emptyRow = `  │  ${' '.repeat(innerWidth)}  │`
    const middleContent = showHint
      ? `  ${safeTitle}${' '.repeat(innerWidth - 4 - titleWidth - hintWidth)}${safeHint}  `
      : `  ${safeTitle}${' '.repeat(Math.max(0, innerWidth - 2 - titleWidth))}`
    return [emptyRow, `  │  ${middleContent}  │`, emptyRow].join('\n')
  }

  const [br, bg, bb] = palette.bgRgb
  const [fr, fg, fb] = palette.fgRgb
  const [hr, hg, hb] = palette.hintRgb
  const bgEsc = `\x1b[48;2;${br};${bg};${bb}m`
  const fgEsc = `\x1b[38;2;${fr};${fg};${fb}m`
  const hintEsc = `\x1b[38;2;${hr};${hg};${hb}m`

  const padRow = `  ${border}  ${bgEsc}${' '.repeat(innerWidth)}${ANSI.reset}  ${border}`
  let textRowInner: string
  if (showHint && safeHint) {
    const gap = ' '.repeat(Math.max(2, innerWidth - 4 - titleWidth - hintWidth))
    textRowInner = `${bgEsc}${fgEsc}  ${ANSI.bold}${safeTitle}${ANSI.normalIntensity}${gap}${hintEsc}${safeHint}  ${ANSI.reset}`
  } else {
    const trailing = ' '.repeat(Math.max(0, innerWidth - 2 - titleWidth))
    textRowInner = `${bgEsc}${fgEsc}  ${ANSI.bold}${safeTitle}${ANSI.normalIntensity}${trailing}${ANSI.reset}`
  }
  const middleRow = `  ${border}  ${textRowInner}  ${border}`

  return [padRow, middleRow, padRow].join('\n')
}

export function createCliUi(options: CliUiOptions = {}): CliUi {
  const useColor = Boolean(options.useColor)
  const outerWidth = resolveCardOuterWidth(options.width)
  const palette = options.surfacePalette

  const paint = (code: string, text: string): string =>
    useColor ? `${code}${text}${ANSI.reset}` : text

  const row = (content = '', continuationIndent = 0): string =>
    formatFramedRow(useColor, outerWidth, content, continuationIndent)

  return {
    useColor,
    width: outerWidth,
    bold: (text) => paint(ANSI.bold, text),
    dim: (text) => paint(ANSI.dim, text),
    cyan: (text) => paint(ANSI.cyan, text),
    green: (text) => paint(ANSI.green, text),
    yellow: (text) => paint(ANSI.yellow, text),
    red: (text) => paint(ANSI.red, text),

    badge(label: string, tone: BadgeTone = 'muted'): string {
      const bracketed = `[${label}]`
      switch (tone) {
        case 'success':
          return paint(ANSI.green, bracketed)
        case 'warn':
          return paint(ANSI.yellow, bracketed)
        case 'error':
          return paint(ANSI.red, bracketed)
        case 'info':
          return paint(ANSI.cyan, bracketed)
        case 'muted':
          return paint(ANSI.dim, bracketed)
      }
    },

    banner(title: string, subtitle?: string): string {
      const topLine = formatFramedHeader(
        useColor,
        outerWidth,
        '╭',
        '╮',
        paint(ANSI.bold + ANSI.cyan, title)
      )
      if (!subtitle) {
        return topLine
      }
      return `${topLine}\n${row(paint(ANSI.dim, subtitle))}`
    },

    section(title: string, rightHint?: string): string {
      const banner = formatTintedBannerBlock(
        useColor,
        outerWidth,
        title,
        rightHint,
        palette ?? activeSurfacePalette
      )
      return `${banner}\n${row()}`
    },

    railLine(text?: string, continuationIndent = 0): string {
      return row(text ?? '', continuationIndent)
    },

    footer(hint?: string): string {
      return formatFramedHeader(
        useColor,
        outerWidth,
        '╰',
        '╯',
        hint ? paint(ANSI.dim, hint) : undefined
      )
    },

    rule(): string {
      return row()
    },

    box(lines: readonly string[], boxOptions: { title?: string; tone?: BoxTone } = {}): string {
      const out: string[] = []
      if (boxOptions.title) {
        out.push(
          formatTintedBannerBlock(
            useColor,
            outerWidth,
            boxOptions.title,
            undefined,
            palette ?? activeSurfacePalette
          )
        )
        out.push(row())
      }
      for (const line of lines) {
        out.push(row(`  ${line}`, 2))
      }
      return out.join('\n')
    },

    kvRows(
      rows: readonly KeyValueRow[],
      kvOptions: { rail?: boolean; sep?: ':' | '=' | ''; minKeyWidth?: number; indent?: number } = {}
    ): string {
      if (rows.length === 0) return ''
      const sep = kvOptions.sep ?? ':'
      const basePad = '  '
      const extraIndent =
        kvOptions.indent !== undefined && kvOptions.indent > 2
          ? ' '.repeat(kvOptions.indent - 2)
          : ''
      const leftPad = `${basePad}${extraIndent}`
      const keyWidth = Math.max(
        kvOptions.minKeyWidth ?? 0,
        ...rows.map((item) => displayWidth(item.key))
      )
      const divider = sep ? ` ${paint(ANSI.dim, sep)} ` : '   '
      const contIndent = displayWidth(leftPad) + keyWidth + 3

      const out: string[] = []
      for (const [idx, item] of rows.entries()) {
        if (item.spacerBefore && idx > 0) {
          out.push(row())
        }
        const paddedKey = padEndDisplay(item.key, keyWidth)
        out.push(row(`${leftPad}${paint(ANSI.dim, paddedKey)}${divider}${item.value}`, contIndent))
      }
      return out.join('\n')
    },

    statusLine(
      tone: 'success' | 'warn' | 'error' | 'info' | 'muted',
      text: string,
      indent = 0
    ): string {
      const extraPad = indent > 2 ? ' '.repeat(indent - 2) : ''
      const leftPad = `  ${extraPad}`
      const contIndent = leftPad.length + 2
      switch (tone) {
        case 'success':
          return row(`${leftPad}${paint(ANSI.green + ANSI.bold, '✓')} ${text}`, contIndent)
        case 'warn':
          return row(`${leftPad}${paint(ANSI.yellow + ANSI.bold, '!')} ${text}`, contIndent)
        case 'error':
          return row(`${leftPad}${paint(ANSI.red + ANSI.bold, '✗')} ${text}`, contIndent)
        case 'info':
          return row(`${leftPad}${paint(ANSI.cyan, '•')} ${text}`, contIndent)
        case 'muted':
          return row(`${leftPad}${paint(ANSI.dim, '○')} ${paint(ANSI.dim, text)}`, contIndent)
      }
    },

    note(
      items: readonly string[],
      noteOptions: { title?: string; padTop?: boolean; padBottom?: boolean } = {}
    ): string {
      const innerWidth = Math.max(10, outerWidth - 6)
      const rail = paint(ANSI.dim, '▎')
      const out: string[] = []

      if (noteOptions.padTop !== false) {
        out.push(row())
      }

      if (noteOptions.title) {
        const titleBudget = Math.max(10, innerWidth - 6)
        for (const line of wrapPlainTextSmart(noteOptions.title, titleBudget)) {
          out.push(row(`    ${rail} ${paint(ANSI.dim, line)}`))
        }
      }

      const useBullets = items.length > 1
      const itemBudget = Math.max(10, innerWidth - (useBullets ? 8 : 6))
      for (const item of items) {
        const wrapped = wrapPlainTextSmart(item, itemBudget)
        for (const [idx, line] of wrapped.entries()) {
          const prefix = useBullets ? (idx === 0 ? '· ' : '  ') : ''
          out.push(row(`    ${rail} ${paint(ANSI.dim, `${prefix}${line}`)}`))
        }
      }

      if (noteOptions.padBottom !== false) {
        out.push(row())
      }

      return out.join('\n')
    },
  }
}

function isFullwidthCodePoint(code: number): boolean {
  if (code < 0x1100) return false
  return (
    code <= 0x115f ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) ||
    (code >= 0x3250 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0xa4c6) ||
    (code >= 0xa960 && code <= 0xa97c) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6b) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1b000 && code <= 0x1b001) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x20000 && code <= 0x3fffd)
  )
}
