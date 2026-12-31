import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Conservative relay shutdown guard for targeted uninstalls. A stale runner
 * may keep the relay alive until its idle timeout. Never load unrelated plugins. */
export function hasManagedPlugin(target?: string): boolean {
  const home = os.homedir()
  const env = process.env
  const codex = target || env.CODEX_HOME?.trim() || path.join(home, '.codex')
  const claude = target || env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')
  const pi =
    target ||
    path.join(env.PI_CODING_AGENT_DIR?.trim() || path.join(home, '.pi', 'agent'), 'extensions')
  const opencode =
    target || path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config'), 'opencode')
  const profile = env.OPENCLAW_PROFILE?.trim()
  const claw =
    target ||
    env.OPENCLAW_STATE_DIR?.trim() ||
    path.join(
      env.OPENCLAW_HOME?.trim() || home,
      profile && profile !== 'default' ? '.openclaw-' + profile : '.openclaw'
    )
  const plugin = 'toktaken-telemetry.js'
  const agy = path.join('toktaken-reporter', 'plugin.json')
  if (
    [
      path.join(codex, 'hooks', 'toktaken-codex-hook.sh'),
      path.join(codex, 'hooks', 'toktaken-codex-hook.mjs'),
      path.join(claude, 'hooks', 'toktaken-claude-code-hook.sh'),
      path.join(pi, plugin),
      path.join(opencode, 'plugins', plugin),
      path.join(claw, 'extensions', 'toktaken-telemetry', 'openclaw.plugin.json'),
      path.join(target || path.join(home, '.gemini', 'config', 'plugins'), agy),
    ].some(existsSync)
  )
    return true
  if (target) return false
  const root = path.join(home, '.t3', 'userdata', 'providers', 'antigravity')
  try {
    return readdirSync(root).some((id) => existsSync(path.join(root, id, 'config', 'plugins', agy)))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}
