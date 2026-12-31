import type { HarnessAdapter } from '@toktaken/harness-core'

export function isSyncOnlyTarget(id: string): boolean {
  return id === 'deepseek-harness' || id === 'deepseek' || id === 'dsh'
}

/** Literal specifiers only. Never resolve an arbitrary package from CLI input. */
export async function loadAdapter(id: string): Promise<HarnessAdapter | undefined> {
  switch (id) {
    case 'antigravity':
    case 'antigravity-cli':
      return (await import('@toktaken/harness-antigravity')).createAntigravityCliAdapter()
    case 'claude-code':
      return (await import('@toktaken/harness-claude-code')).createClaudeCodeAdapter()
    case 'codex':
    case 'codex-app':
    case 'codex-cli':
      return (await import('@toktaken/harness-codex')).createCodexAdapter()
    case 'pi-coding-agent':
    case 'pi':
      return (await import('@toktaken/harness-pi')).createPiAdapter()
    case 'opencode':
      return (await import('@toktaken/harness-opencode')).createOpenCodeAdapter()
    case 'openclaw':
      return (await import('@toktaken/harness-openclaw')).createOpenClawAdapter()
    default:
      if (isSyncOnlyTarget(id))
        return (await import('@toktaken/harness-deepseek')).createDeepSeekAdapter()
      return undefined
  }
}
