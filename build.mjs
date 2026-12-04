/**
 * Build the AiCode plugin artifacts.
 *
 *  - `dist/main.cjs`    plugin runtime (entry, must stay under 512 KiB)
 *  - `dist/gateway.cjs` the OpenAI-compatible gateway, run as a child process
 *  - `dist/pages/**`    static config page served by the host WebView
 *
 * Both artifacts use the `.cjs` extension on purpose: the package ships its
 * `package.json` for `runtime.dependencies`, and its `"type": "module"` would
 * otherwise make Node parse the CommonJS bundles as ES modules.
 *
 * `wreq-js` stays external: it ships a native binding that the host installs
 * through `runtime.dependencies` and that must not be bundled.
 */

import { build } from 'esbuild'
import { cp, mkdir, rm, stat } from 'node:fs/promises'

const ENTRY_LIMIT = 512 * 1024

await rm('dist', { recursive: true, force: true })
await mkdir('dist', { recursive: true })

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['wreq-js'],
  legalComments: 'none',
  logLevel: 'warning',
}

await build({ ...common, entryPoints: ['src/plugin/index.ts'], outfile: 'dist/main.cjs' })
await build({ ...common, entryPoints: ['src/cli.ts'], outfile: 'dist/gateway.cjs' })
await cp('src/pages', 'dist/pages', { recursive: true })

for (const file of ['dist/main.cjs', 'dist/gateway.cjs']) {
  const { size } = await stat(file)
  console.log(`${file}  ${(size / 1024).toFixed(0)} KiB`)
}

const entry = await stat('dist/main.cjs')
if (entry.size > ENTRY_LIMIT) {
  console.error(`dist/main.cjs 超过宿主入口上限 512 KiB（${(entry.size / 1024).toFixed(0)} KiB）`)
  process.exit(1)
}
