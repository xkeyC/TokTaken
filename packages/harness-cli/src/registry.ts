import { createAntigravityCliAdapter } from '@toktaken/harness-antigravity'
import { createClaudeCodeAdapter } from '@toktaken/harness-claude-code'
import { createCodexAdapter } from '@toktaken/harness-codex'
import { HarnessRegistry } from '@toktaken/harness-core'
import { createDeepSeekAdapter } from '@toktaken/harness-deepseek'
import { createOpenClawAdapter } from '@toktaken/harness-openclaw'
import { createOpenCodeAdapter } from '@toktaken/harness-opencode'
import { createPiAdapter } from '@toktaken/harness-pi'

/**
 * Builds the default TokTaken harness registry.
 * This synchronous public factory is loaded on demand by multi-adapter commands.
 * Targeted commands and lifecycle hooks use adapter-loader directly.
 */
export function createDefaultHarnessRegistry(options: { homeDir?: string } = {}): HarnessRegistry {
  const registry = new HarnessRegistry()
  registry.register(createAntigravityCliAdapter(options))
  registry.register(createClaudeCodeAdapter(options))
  registry.register(createCodexAdapter(options))
  registry.register(createPiAdapter(options))
  registry.register(createOpenCodeAdapter(options))
  registry.register(createOpenClawAdapter(options))
  registry.register(createDeepSeekAdapter(options))
  return registry
}
