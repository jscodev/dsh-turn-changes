/**
 * Category switches: every `show*` flag decides what a card lists, defaults to
 * on, and a switched-off category behaves as if the turn never touched the
 * file (not listed, not counted in `total`, no diff).
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, unlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, Config } from '../../lib/index.js'
import { keyOf } from '../../lib/evidence.js'

/** Build a host context that records listeners and the provided service. */
function fakeHost(cwd) {
  const listeners = new Map()
  const provided = new Map()
  let seq = 0
  const appended = []
  const session = {
    id: 'session-test',
    header: { cwd },
    append(type, data) {
      seq += 1
      appended.push({ type, data, seq })
      return { seq }
    },
  }
  const ctx = {
    fs: { processPath: target => target.path },
    sessions: { get: () => session },
    provide(service, value) {
      provided.set(service, value)
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect(factory) {
      return factory()
    },
  }
  return {
    ctx,
    session,
    appended,
    provided,
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      return list.reduceRight((next, handler) => () => handler(...args, next), async () => undefined)()
    },
    handler(event) {
      const list = listeners.get(event) ?? []
      assert.ok(list.length > 0, `no listener for ${event}`)
      return list[0]
    },
    async dispose() {
      for (const handler of listeners.get('session/disposed') ?? []) await handler(session)
    },
  }
}

/** Wait until the recorder appended a summary. */
const waitFor = async (appended, count = 1) => {
  for (let attempt = 0; attempt < 200 && appended.length < count; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Drive one turn: `work` receives the intent raiser and performs the writes.
 * Returns the announced summary, or undefined when nothing was announced.
 */
const runTurn = async (config, work) => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-config-'))
  const host = fakeHost(cwd)
  apply(host.ctx, config)
  const changes = host.provided.get('workspaceChanges')
  assert.ok(changes, 'the plugin provides workspaceChanges')
  const exec = { agent: { session: host.session } }
  const intend = async (intent, path) => {
    await host.handler(intent)({ path }, exec, async () => ({}))
  }
  try {
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await work(cwd, intend, host)
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    if (host.appended.length === 0) return undefined
    return changes.summary('session-test', host.appended[0].seq)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
}

/** Create, modify and remove one file each inside one turn. */
const threeWays = async (cwd, intend) => {
  const created = join(cwd, 'created.js')
  const edited = join(cwd, 'edited.js')
  const doomed = join(cwd, 'doomed.js')
  await writeFile(edited, 'const a = 1\n', 'utf8')
  await writeFile(doomed, 'const d = 1\n', 'utf8')
  await intend('fs/write-intent', created)
  await writeFile(created, 'const c = 1\n', 'utf8')
  await intend('fs/edit-intent', edited)
  await writeFile(edited, 'const a = 2\n', 'utf8')
  await intend('fs/delete-intent', doomed)
  await unlink(doomed)
}

test('every category is listed by default', async () => {
  const summary = await runTurn(undefined, threeWays)
  assert.equal(summary.total, 3)
  assert.deepEqual([...summary.files.map(file => file.display)].sort(), ['created.js', 'doomed.js', 'edited.js'])
})

test('showAdded off hides creations and leaves the rest', async () => {
  const summary = await runTurn({ showAdded: false }, threeWays)
  assert.equal(summary.total, 2)
  assert.deepEqual([...summary.files.map(file => file.display)].sort(), ['doomed.js', 'edited.js'])
})

test('showModified off hides in-place changes', async () => {
  const summary = await runTurn({ showModified: false }, threeWays)
  assert.equal(summary.total, 2)
  assert.deepEqual([...summary.files.map(file => file.display)].sort(), ['created.js', 'doomed.js'])
})

test('showDeleted off hides removals', async () => {
  const summary = await runTurn({ showDeleted: false }, threeWays)
  assert.equal(summary.total, 2)
  assert.deepEqual([...summary.files.map(file => file.display)].sort(), ['created.js', 'edited.js'])
})

test('switching every category off announces no card at all', async () => {
  const summary = await runTurn(
    { showAdded: false, showModified: false, showDeleted: false },
    threeWays,
  )
  assert.equal(summary, undefined)
})

test('showOutside off keeps another directory off the card', async () => {
  const summary = await runTurn({ showOutside: false }, async (cwd, intend) => {
    const inside = join(cwd, 'inside.js')
    await writeFile(inside, 'const i = 1\n', 'utf8')
    await intend('fs/edit-intent', inside)
    await writeFile(inside, 'const i = 2\n', 'utf8')
    const sibling = await mkdtemp(join(tmpdir(), 'turn-changes-elsewhere-'))
    try {
      const outside = join(sibling, 'outside.js')
      await intend('fs/write-intent', outside)
      await writeFile(outside, 'const o = 1\n', 'utf8')
    } finally {
      await rm(sibling, { recursive: true, force: true })
    }
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.files[0].display, 'inside.js')
})

test('showOutside off keeps nested paths of the working directory', async () => {
  const summary = await runTurn({ showOutside: false }, async (cwd, intend) => {
    const note = join(cwd, 'note.js')
    await writeFile(note, 'const n = 1\n', 'utf8')
    await intend('fs/edit-intent', note)
    await writeFile(note, 'const n = 2\n', 'utf8')
    const nested = join(cwd, 'packages', 'app', 'src', 'a.js')
    await mkdir(join(cwd, 'packages', 'app', 'src'), { recursive: true })
    await intend('fs/write-intent', nested)
    await writeFile(nested, 'const a = 1\n', 'utf8')
  })
  assert.equal(summary.total, 2)
  assert.deepEqual([...summary.files.map(file => file.display)].sort(), ['note.js', 'packages/app/src/a.js'])
})

test('showBinary off hides a file compared only by digest', async () => {
  const binary = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe])
  const summary = await runTurn({ showBinary: false }, async (cwd, intend) => {
    const target = join(cwd, 'blob.bin')
    await writeFile(target, binary)
    await intend('fs/edit-intent', target)
    await writeFile(target, Buffer.from([0x00, 0x01, 0x03, 0xff, 0xfe]))
    const text = join(cwd, 'text.js')
    await writeFile(text, 'const t = 1\n', 'utf8')
    await intend('fs/edit-intent', text)
    await writeFile(text, 'const t = 2\n', 'utf8')
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.files[0].display, 'text.js')
})

test('showOversized off hides a file past maxFileBytes', async () => {
  const summary = await runTurn({ showOversized: false, maxFileBytes: 16 }, async (cwd, intend) => {
    const big = join(cwd, 'big.txt')
    await writeFile(big, 'x'.repeat(64), 'utf8')
    await intend('fs/edit-intent', big)
    await writeFile(big, 'y'.repeat(64), 'utf8')
    const small = join(cwd, 'small.txt')
    await writeFile(small, 'a\n', 'utf8')
    await intend('fs/edit-intent', small)
    await writeFile(small, 'b\n', 'utf8')
  })
  assert.equal(summary.total, 1)
  assert.equal(summary.files[0].display, 'small.txt')
})

test('a switch given an unusable value keeps its default', async () => {
  const summary = await runTurn({ showAdded: 'false', showModified: 0 }, threeWays)
  assert.equal(summary.total, 3)
})

test('unusable numeric limits keep their defaults', async () => {
  const summary = await runTurn({ maxFiles: 1.5, maxFileBytes: -8, budgetBytes: 'big' }, threeWays)
  assert.equal(summary.total, 3)
  assert.equal(summary.files.length, 3)
})

test('the schema enforces numeric bounds and keeps a valid custom value', () => {
  assert.throws(() => Config({ maxFiles: 0 }), /maxFiles/)
  assert.throws(() => Config({ maxFileBytes: -1 }), /maxFileBytes/)
  assert.throws(() => Config({ budgetBytes: 'x' }), /budgetBytes/)
  assert.equal(Config({ maxFiles: 7 }).maxFiles, 7)
})

test('an empty excludeDirs turns the default build-directory exclusion off', async () => {
  const summary = await runTurn({ excludeDirs: [] }, async (cwd, intend) => {
    await mkdir(join(cwd, 'dist'), { recursive: true })
    const built = join(cwd, 'dist', 'bundle.js')
    await writeFile(built, 'a\n', 'utf8')
    await intend('fs/edit-intent', built)
    await writeFile(built, 'a\nb\n', 'utf8')
  })
  assert.equal(summary.total, 1)
  assert.deepEqual(summary.files.map(file => file.display), ['dist/bundle.js'])
})

test('a summary records its turn and working directory; unknown lookups are undefined', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-config-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    const target = join(cwd, 'a.js')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 4 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 1\n', 'utf8')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 4 }, seq: 2 })
    await waitFor(host.appended)

    const seq = host.appended[0].seq
    const summary = changes.summary('session-test', seq)
    assert.equal(summary.turn, 4)
    assert.equal(keyOf(summary.cwd), keyOf(await realpath(cwd)))
    assert.equal(host.appended[0].data.turn, 4)
    assert.equal(keyOf(host.appended[0].data.cwd), keyOf(summary.cwd))
    assert.equal(changes.summary('missing-session', seq), undefined)
    assert.equal(changes.summary('session-test', 999), undefined)
    assert.equal(await changes.diff('session-test', seq, 9), undefined)
    assert.equal(await changes.diff('missing-session', seq, 0), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the declared schema resolves to the runtime defaults', () => {
  assert.deepEqual(Config({}), {
    maxFileBytes: 2097152,
    maxFiles: 500,
    budgetBytes: 67108864,
    shellTools: ['bash', 'win_bash', 'pwsh', 'run_code', 'shell', 'Bash'],
    excludeDirs: [
      'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', 'umd',
      '.agent/tmp', '.agent/.tmp', '.agent/.state'
    ],
    excludePaths: [],
    includePaths: [],
    showAdded: true,
    showModified: true,
    showDeleted: true,
    showOutside: true,
    showBinary: true,
    showOversized: true
  })
})

test('non-boolean values keep the default for the remaining four switches', async () => {
  const outside = join(tmpdir(), `turn-changes-outside-${process.pid}-${Date.now()}.js`)
  try {
    const summary = await runTurn(
      { showDeleted: 'false', showOutside: 0, showBinary: {}, showOversized: [], maxFileBytes: 16 },
      async (cwd, intend) => {
        await threeWays(cwd, intend)
        const binary = join(cwd, 'blob.bin')
        await writeFile(binary, Buffer.from([0, 1, 2]))
        await intend('fs/edit-intent', binary)
        await writeFile(binary, Buffer.from([0, 1, 3]))
        const big = join(cwd, 'big.txt')
        await writeFile(big, 'x'.repeat(32), 'utf8')
        await intend('fs/edit-intent', big)
        await writeFile(big, 'y'.repeat(32), 'utf8')
        await intend('fs/write-intent', outside)
        await writeFile(outside, 'const outside = 1\n', 'utf8')
      },
    )
    assert.equal(summary.total, 6)
    const displays = summary.files.map(file => file.display.replace(/\\/g, '/'))
    for (const name of ['big.txt', 'blob.bin', 'created.js', 'doomed.js', 'edited.js']) {
      assert.equal(displays.includes(name), true, `${name} stays on the card`)
    }
    assert.equal(displays.some(display => display.includes('turn-changes-outside-')), true, 'outside file stays on the card')
    assert.equal(summary.files.find(file => file.display === 'blob.bin').binary, true)
    assert.equal(summary.files.find(file => file.display === 'big.txt').oversized, true)
  } finally {
    await rm(outside, { force: true })
  }
})

test('non-array excludeDirs and non-string entries fall back to the default exclusions', async () => {
  for (const excludeDirs of [['dist', 42, null], 'dist']) {
    const summary = await runTurn({ excludeDirs }, async (cwd, _intend, host) => {
      await mkdir(join(cwd, 'dist'), { recursive: true })
      const built = join(cwd, 'dist', 'bundle.js')
      await writeFile(built, 'a\n', 'utf8')
      await new Promise(resolve => setTimeout(resolve, 80))
      await host.emit('tools/execute', {
        callId: 'call-1',
        name: 'bash',
        arguments: { command: 'node build.js --out dist/bundle.js' },
        agent: { session: host.session },
      }, async () => ({}))
      await writeFile(built, 'a\nb\n', 'utf8')
      await host.emit('session/event', host.session, {
        type: 'tool/result',
        time: Date.now(),
        seq: 2,
        data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [] } },
      })
      await new Promise(resolve => setTimeout(resolve, 200))
    })
    assert.equal(summary, undefined, `excludeDirs=${JSON.stringify(excludeDirs)}`)
  }
})

test('the schema enforces field types and accepts lower-bound values', () => {
  const allFlagsOff = Object.fromEntries(
    ['showAdded', 'showModified', 'showDeleted', 'showOutside', 'showBinary', 'showOversized'].map(key => [key, false]),
  )
  const accepted = Config({
    maxFileBytes: 1,
    maxFiles: 1,
    budgetBytes: 1,
    shellTools: [],
    excludeDirs: [],
    excludePaths: [],
    includePaths: [],
    ...allFlagsOff,
  })
  assert.equal(accepted.maxFileBytes, 1)
  assert.equal(accepted.maxFiles, 1)
  assert.equal(accepted.budgetBytes, 1)
  assert.deepEqual(accepted.shellTools, [])
  assert.deepEqual(accepted.excludeDirs, [])
  assert.equal(accepted.showAdded, false)
  assert.equal(accepted.showOversized, false)
  assert.equal(Config({ maxFiles: Number.MAX_SAFE_INTEGER }).maxFiles, Number.MAX_SAFE_INTEGER)

  for (const [key, value] of [
    ['shellTools', 'bash'],
    ['excludeDirs', 'dist'],
    ['excludePaths', 'x'],
    ['includePaths', 'y'],
  ]) {
    assert.throws(() => Config({ [key]: value }), new RegExp(key), `${key} rejects non-array`)
    assert.throws(() => Config({ [key]: [1] }), new RegExp(key), `${key} rejects non-string entries`)
    assert.throws(() => Config({ [key]: ['ok', 42] }), new RegExp(key), `${key} rejects a mixed non-string entry`)
  }
  for (const key of ['maxFileBytes', 'maxFiles', 'budgetBytes']) {
    for (const value of [0, -0.5, -1, '2']) {
      assert.throws(() => Config({ [key]: value }), new RegExp(key), `${key} rejects ${String(value)}`)
    }
  }
  for (const key of ['showAdded', 'showModified', 'showDeleted', 'showOutside', 'showBinary', 'showOversized']) {
    assert.throws(() => Config({ [key]: 1 }), new RegExp(key), `${key} rejects non-boolean`)
    assert.throws(() => Config({ [key]: 'yes' }), new RegExp(key), `${key} rejects string`)
  }
})

test('runtime normalization ignores non-object configs and keeps string entries from mixed lists', async () => {
  for (const config of ['nope', 42, null, []]) {
    const summary = await runTurn(config, threeWays)
    assert.equal(summary.total, 3, `config=${JSON.stringify(config)} keeps defaults`)
  }
  const summary = await runTurn({ excludePaths: [42, null, 'src/gen'] }, async (cwd, intend) => {
    const dropped = join(cwd, 'src', 'gen', 'out.js')
    await mkdir(join(cwd, 'src', 'gen'), { recursive: true })
    await intend('fs/write-intent', dropped)
    await writeFile(dropped, 'const out = 1\n', 'utf8')
    const kept = join(cwd, 'src', 'keep.js')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await intend('fs/write-intent', kept)
    await writeFile(kept, 'const keep = 1\n', 'utf8')
  })
  assert.equal(summary.total, 1)
  assert.deepEqual(summary.files.map(file => file.display), ['src/keep.js'])
})
