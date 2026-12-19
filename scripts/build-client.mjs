/**
 * Bundle the browser half into `lib/client.js`.
 *
 * The shell loads a client half through `exports["./client"]` and expects the
 * module-loader envelope: a CommonJS factory whose `require` serves the shared
 * module table. Everything outside that table must be inlined, so the bundle is
 * checked to import nothing but `react` — a specifier the shell does not serve
 * would fail at load time in the browser, where no one can read a stack trace.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const entry = resolve(root, 'src/client/index.tsx')
const outfile = resolve(root, 'lib/client.js')

/** Package name the shell looks the client half up by. */
const id = 'dsh-turn-changes'

/** Specifiers the shell's module table serves. */
const served = new Set(['react', 'react/jsx-runtime'])

const result = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  external: [...served],
  legalComments: 'none',
})

const body = result.outputFiles[0].text
const required = [...new Set([...body.matchAll(/\brequire\("([^"]+)"\)/g)].map(match => match[1]))]
const foreign = required.filter(specifier => !served.has(specifier))
if (foreign.length > 0) {
  throw new Error(`client bundle requires modules the shell does not serve: ${foreign.join(', ')}`)
}
if (/\bimport\s*\(/.test(body)) {
  throw new Error('client bundle contains a dynamic import, which the module loader does not resolve')
}

const banner = `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`
const footer = 'return module.exports } });'

await mkdir(dirname(outfile), { recursive: true })
await writeFile(outfile, `${banner}\n${body}\n${footer}\n`, 'utf8')
console.log(`lib/client.js written (${body.length} B, requires: ${required.join(', ') || 'none'})`)
