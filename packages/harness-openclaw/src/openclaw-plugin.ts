import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry'
import { registerOpenClawHooks, type OpenClawPluginApiLike } from './plugin-runtime.js'
import { OPENCLAW_PLUGIN_ID, OPENCLAW_PLUGIN_NAME } from './types.js'

/**
 * Official OpenClaw Gateway plugin entrypoint for `@toktaken/harness-openclaw`.
 *
 * Compatible with OpenClaw Plugin API >= 2026.11.0 (verified on 2026.12.23).
 * Uses typed lifecycle hooks strictly with whitelisted telemetry metadata and
 * never records prompts, completions, tool parameters/results, or credentials.
 */
export default definePluginEntry({
  id: OPENCLAW_PLUGIN_ID,
  name: OPENCLAW_PLUGIN_NAME,
  description: 'Real-time token, cost, and active-duration telemetry for TokTaken',
  register(api) {
    registerOpenClawHooks(api as unknown as OpenClawPluginApiLike)
  },
})
