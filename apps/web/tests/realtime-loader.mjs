// Run the dashboard tests with node --test apps/web/tests/*.test.mjs (Node 24).
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { compileScript, parse } from 'vue/compiler-sfc'

registerHooks({
  resolve(id, context, next) {
    if (id.startsWith('~/')) {
      return next(new URL('../app/' + id.slice(2) + '.ts', import.meta.url).href, context)
    }
    return next(id, context)
  },
  load(url, context, next) {
    if (!url.endsWith('.vue')) return next(url, context)
    const { descriptor } = parse(readFileSync(new URL(url), 'utf8'), { filename: url })
    const script = compileScript(descriptor, { id: url, inlineTemplate: true })
    return { shortCircuit: true, format: 'module', source: stripTypeScriptTypes(script.content) }
  },
})
