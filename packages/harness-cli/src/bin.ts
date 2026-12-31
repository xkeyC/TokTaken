#!/usr/bin/env node
const argv = process.argv.slice(2)
process.exitCode =
  argv[0] === 'hook'
    ? await (await import('./hook.js')).runHook({ argv })
    : await (await import('./cli.js')).runCli({ argv })
