import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatIndeterminateBar } from '../src/progress.js'
import {
  formatElapsedClock,
  renderSyncDashboardLines,
  SyncDashboardRenderer,
  type SyncDashboardState,
} from '../src/sync-dashboard.js'
import { createCliUi, displayWidth, stripAnsi, wrapPlainTextSmart } from '../src/ui.js'

describe('SyncDashboard TUI', () => {
  it('renders an M3 indeterminate streaming bar that glides across ticks and dims when idle', () => {
    const ui = createCliUi({ useColor: false, width: 88 })
    const idle = formatIndeterminateBar(16, 0, ui, { active: false })
    assert.equal(idle, '░'.repeat(16))

    const frames = Array.from({ length: 6 }, (_, tick) =>
      formatIndeterminateBar(16, tick, ui, { active: true })
    )
    for (const frame of frames) {
      assert.equal(displayWidth(frame), 16)
      assert.match(frame, /█+/)
      assert.match(frame, /░+/)
    }
    assert.notEqual(frames[0], frames[2])
    assert.notEqual(frames[2], frames[4])
  })

  it('renders determinate scan bar and indeterminate upload bar simultaneously on separate aligned rows', () => {
    const baseState: SyncDashboardState = {
      title: 'TokTaken CLI v0.4.0 · Historical Sync',
      dryRun: false,
      embedded: false,
      finished: false,
      startedAtMs: 1_000,
      nowMs: 19_000,
      animTick: 4,
      adapters: [
        {
          id: 'antigravity-cli',
          displayName: 'Antigravity',
          status: 'empty',
          scanCompleted: 0,
          scanTotal: 0,
          scannedSessions: 0,
          turnsFound: 0,
          requestsFound: 0,
        },
        {
          id: 'claude-code',
          displayName: 'Claude Code',
          status: 'done',
          scanCompleted: 21,
          scanTotal: 21,
          scannedSessions: 21,
          turnsFound: 140,
          requestsFound: 1470,
        },
        {
          id: 'codex',
          displayName: 'Codex',
          status: 'scanning',
          scanCompleted: 396,
          scanTotal: 2747,
          scannedSessions: 396,
          turnsFound: 3432,
          requestsFound: 26940,
        },
        {
          id: 'opencode',
          displayName: 'OpenCode',
          status: 'pending',
          scanCompleted: 0,
          scanTotal: 0,
          scannedSessions: 0,
          turnsFound: 0,
          requestsFound: 0,
        },
      ],
      upload: {
        phase: 'streaming',
        label: '数据上报',
        discoveredTurns: 3572,
        completedTurns: 3490,
        totalTurns: 0,
        sent: 3210,
        duplicates: 280,
        deferred: 0,
        dropped: 0,
        remaining: 0,
        uploadStartedAtMs: 1_000,
      },
      dryRunNotes: [],
    }

    for (const width of [88, 60]) {
      const ui = createCliUi({ useColor: false, width })
      const lines = renderSyncDashboardLines(baseState, ui)
      assert.ok(lines.length >= 10)

      // Every single line must fit strictly on 1 terminal line with exact right-border alignment
      for (const line of lines) {
        assert.equal(line.includes('\n'), false)
        assert.equal(displayWidth(line), ui.width + 2, `width mismatch on row: ${line}`)
      }

      const joined = lines.join('\n')
      assert.match(joined, /00:18/)
      assert.match(joined, /数据源扫描\s+3\/4/)
      assert.match(joined, /antigravity-cli\s+无新增会话/)
      assert.match(joined, /codex\s+[█░]+\s+14% · 396\/2,747/)
      assert.match(joined, /opencode\s+等待扫描/)
      assert.match(joined, /数据上报\s+流式上传中/)
      // Streaming upload row shows indeterminate bar + honest counts, never a misleading 98% percentage
      const uploadRow = lines.find((l) => l.includes('已确认 3,490'))
      assert.ok(uploadRow, 'expected streaming upload metrics row')
      assert.match(uploadRow, /█+/)
      assert.match(uploadRow, /░+/)
      assert.match(uploadRow, /待发 82/)
      assert.doesNotMatch(uploadRow, /98%|97%|95%/)
    }
  })

  it('folds excess adapter rows cleanly when terminal viewport height is tight', () => {
    const ui = createCliUi({ useColor: false, width: 84 })
    const state: SyncDashboardState = {
      title: 'TokTaken CLI v0.4.0 · Historical Sync',
      dryRun: false,
      embedded: false,
      finished: false,
      startedAtMs: 0,
      nowMs: 5_000,
      animTick: 2,
      adapters: Array.from({ length: 7 }, (_, idx) => ({
        id: `adapter-${idx + 1}`,
        displayName: `Adapter ${idx + 1}`,
        status: idx === 0 ? 'done' : idx === 1 ? 'scanning' : 'pending',
        scanCompleted: idx === 1 ? 50 : 0,
        scanTotal: idx === 1 ? 100 : 0,
        scannedSessions: idx === 0 ? 3 : 0,
        turnsFound: idx === 0 ? 10 : 0,
        requestsFound: idx === 0 ? 20 : 0,
      })),
      upload: {
        phase: 'streaming',
        label: '数据上报',
        discoveredTurns: 10,
        completedTurns: 10,
        totalTurns: 0,
        sent: 10,
        duplicates: 0,
        deferred: 0,
        dropped: 0,
        remaining: 0,
        uploadStartedAtMs: 0,
      },
      dryRunNotes: [],
    }

    const lines = renderSyncDashboardLines(state, ui, { maxRows: 12 })
    assert.ok(lines.length <= 12, `expected <= 12 rows, got ${lines.length}`)
    const joined = lines.join('\n')
    assert.match(joined, /adapter-2/)
    assert.match(joined, /等待扫描/)
  })

  it('omits outer card chrome when embedded inside Hub or Setup Wizard', () => {
    const ui = createCliUi({ useColor: false, width: 80 })
    const lines = renderSyncDashboardLines(
      {
        title: 'Ignored in embedded',
        dryRun: false,
        embedded: true,
        finished: true,
        startedAtMs: 0,
        nowMs: 2_000,
        animTick: 0,
        adapters: [
          {
            id: 'codex',
            displayName: 'Codex',
            status: 'done',
            scanCompleted: 5,
            scanTotal: 5,
            scannedSessions: 5,
            turnsFound: 20,
            requestsFound: 40,
          },
        ],
        upload: {
          phase: 'done',
          label: '数据上报',
          discoveredTurns: 20,
          completedTurns: 20,
          totalTurns: 20,
          sent: 18,
          duplicates: 2,
          deferred: 0,
          dropped: 0,
          remaining: 0,
        },
        dryRunNotes: [],
      },
      ui
    )

    const joined = lines.join('\n')
    assert.doesNotMatch(joined, /╭─/)
    assert.doesNotMatch(joined, /╰─/)
    assert.match(joined, /100% · 20\/20 · 剩余 0/)
    assert.match(joined, /新增 18 · 重复 2 · 延后 0 · 丢弃 0/)
  })

  it('uses synchronized multi-line redraws and restores cursor on finish or dispose', () => {
    const ui = createCliUi({ useColor: false, width: 84 })
    let out = ''
    let clock = 10_000
    const dashboard = new SyncDashboardRenderer({
      writeOut: (chunk) => {
        out += chunk
      },
      ui,
      live: true,
      title: 'TokTaken CLI v0.4.0 · Historical Sync',
      adapters: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'codex', displayName: 'Codex' },
      ],
      uploadLabel: '数据上报',
      throttleMs: 0,
      animationIntervalMs: 0,
      now: () => clock,
    })

    dashboard.start()
    dashboard.beginAdapter('claude-code')
    dashboard.updateAdapterScan('claude-code', { completed: 1, total: 2 })
    dashboard.discoverTurns(50)
    clock += 1_000
    dashboard.updateStreamingUpload({
      completedTurns: 25,
      discoveredTurns: 50,
      sent: 25,
      duplicates: 0,
      deferred: 0,
      dropped: 0,
    })
    dashboard.completeAdapter('claude-code', {
      scannedSessions: 2,
      turnsFound: 50,
      requestsFound: 100,
    })
    dashboard.beginAdapter('codex')
    dashboard.completeAdapter('codex', {
      scannedSessions: 0,
      turnsFound: 0,
      requestsFound: 0,
    })
    dashboard.updateFinalFlush({
      completedTurns: 50,
      totalTurns: 50,
      sent: 50,
      duplicates: 0,
      deferred: 0,
      dropped: 0,
    })
    dashboard.finish({
      phase: 'done',
      completedTurns: 50,
      totalTurns: 50,
      sent: 50,
      duplicates: 0,
      deferred: 0,
      dropped: 0,
      remaining: 0,
    })

    assert.match(out, /\x1b\[\?25l/)
    assert.match(out, /\x1b\[\?2026h/)
    assert.match(out, /\x1b\[\?2026l/)
    assert.match(out, /\x1b\[\d+A\r/)
    assert.match(out, /\x1b\[\?25h$/)

    const plain = stripAnsi(out)
    assert.match(plain, /50% · 1\/2/)
    assert.match(plain, /已确认 25 · 待发 25/)
    assert.match(plain, /100% · 50\/50 · 剩余 0/)
    assert.match(plain, /完成 · 2 会话 · 50 turns · 100 reqs/)
  })

  it('formats elapsed clock cleanly', () => {
    assert.equal(formatElapsedClock(0), '00:00')
    assert.equal(formatElapsedClock(18_500), '00:18')
    assert.equal(formatElapsedClock(3_665_000), '1:01:05')
  })

  it('renders recessed secondary note blocks with padding-y and smart word/punctuation wrapping', () => {
    const items = [
      '范围：仅上报模型、Token、耗时、项目与会话标识，不发送对话正文',
      '时机：Codex / Claude Code（PostToolUse、Stop、SubagentStop、SessionEnd）',
      '授权：勾选 Codex 即同意安装共用插件并授权本机执行上述四条上报命令',
    ]

    for (const width of [88, 64]) {
      const ui = createCliUi({ useColor: false, width })
      const block = ui.note(items, { title: '上报说明' })
      const rows = block.split('\n')
      // Top & bottom padding-y blank rail rows
      assert.equal(rows[0], ui.railLine())
      assert.equal(rows[rows.length - 1], ui.railLine())
      for (const row of rows) {
        assert.equal(displayWidth(row), ui.width + 2)
      }
      // Never splits English hook identifiers mid-word or strands leading Chinese separators
      assert.match(block, /SubagentStop/)
      assert.match(block, /PostToolUse/)
      assert.doesNotMatch(block, /▎\s+[、，。；）]/)

      // Single-item note omits redundant bullet dot
      const single = ui.note(['部分脱敏仅发首尾字符，完全脱敏不发名称；均可在控制台备注'], {
        title: '隐私说明 · default',
      })
      assert.doesNotMatch(single, /▎\s+·/)
      assert.match(single, /▎ 隐私说明 · default/)
    }

    const wrapped = wrapPlainTextSmart(
      '时机：Codex / Claude Code（PostToolUse、Stop、SubagentStop、SessionEnd）',
      46
    )
    assert.ok(wrapped.some((line) => line.includes('SubagentStop')))
    for (const line of wrapped) {
      assert.equal(/^[、，。；）]/.test(line), false)
    }
  })
})
