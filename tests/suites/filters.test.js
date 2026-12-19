/**
 * Path filters: `excludePaths` drops named files, subtrees and globs;
 * `includePaths` is a whitelist. Both act on the card, so a dropped path is
 * neither listed nor counted, and an exclusion always wins over an inclusion.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Baseline } from '../../lib/baseline.js'
import { matchesPath, pathRules, relativeTo } from '../../lib/filter.js'
import { apply } from '../../lib/index.js'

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
 * Drive one turn: `work` performs the writes through the intent raiser.
 * Returns the announced summary, or undefined when nothing was announced.
 */
const runTurn = async (config, work) => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-filter-'))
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
    await work(cwd, intend)
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    if (host.appended.length === 0) return undefined
    return changes.summary('session-test', host.appended[0].seq)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
}

/** Write one file, creating its directory, and claim it as this turn's write. */
const put = async (cwd, intend, relative, text = 'const a = 1\n') => {
  const absolute = join(cwd, ...relative.split('/'))
  await mkdir(join(absolute, '..'), { recursive: true })
  await intend('fs/write-intent', absolute)
  await writeFile(absolute, text, 'utf8')
}

/** The card's display paths, sorted. */
const shown = summary => summary.files.map(file => file.display.replace(/\\/g, '/')).sort()

test('an excluded file is not listed while its siblings still are', async () => {
  const summary = await runTurn({ excludePaths: ['public/big.json'] }, async (cwd, intend) => {
    await put(cwd, intend, 'src/keep.js')
    await put(cwd, intend, 'public/big.json', '{}\n')
  })
  assert.deepEqual(shown(summary), ['src/keep.js'])
  assert.equal(summary.total, 1)
})

test('a glob without a separator matches the file name at any depth', async () => {
  const summary = await runTurn({ excludePaths: ['*.snap'] }, async (cwd, intend) => {
    await put(cwd, intend, 'a/deep/one.snap', 'snap\n')
    await put(cwd, intend, 'a/keep.js')
  })
  assert.deepEqual(shown(summary), ['a/keep.js'])
})

test('a subtree exclusion drops everything below it', async () => {
  const summary = await runTurn({ excludePaths: ['src/gen'] }, async (cwd, intend) => {
    await put(cwd, intend, 'src/gen/deep/out.js')
    await put(cwd, intend, 'src/keep.js')
  })
  assert.deepEqual(shown(summary), ['src/keep.js'])
})

test('an include list is a whitelist', async () => {
  const summary = await runTurn({ includePaths: ['src'] }, async (cwd, intend) => {
    await put(cwd, intend, 'src/keep.js')
    await put(cwd, intend, 'docs/note.md', '# note\n')
  })
  assert.deepEqual(shown(summary), ['src/keep.js'])
  assert.equal(summary.total, 1)
})

test('an exclusion wins over an inclusion', async () => {
  const summary = await runTurn(
    { includePaths: ['src'], excludePaths: ['src/gen'] },
    async (cwd, intend) => {
      await put(cwd, intend, 'src/keep.js')
      await put(cwd, intend, 'src/gen/out.js')
    },
  )
  assert.deepEqual(shown(summary), ['src/keep.js'])
})

test('an absolute exclude rule drops the file it names', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-filter-'))
  const host = fakeHost(cwd)
  try {
    const drop = join(cwd, 'src', 'drop.js')
    const keep = join(cwd, 'src', 'keep.js')
    await mkdir(join(cwd, 'src'), { recursive: true })
    apply(host.ctx, { excludePaths: [drop] })
    const changes = host.provided.get('workspaceChanges')
    const exec = { agent: { session: host.session } }
    const intend = async (intent, path) => {
      await host.handler(intent)({ path }, exec, async () => ({}))
    }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await intend('fs/write-intent', drop)
    await writeFile(drop, 'const d = 1\n', 'utf8')
    await intend('fs/write-intent', keep)
    await writeFile(keep, 'const k = 1\n', 'utf8')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(shown(summary), ['src/keep.js'])
    assert.equal(summary.total, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the baseline treats a glob entry as a directory-level exclusion', () => {
  const root = 'C:\\work\\proj'
  const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, [], ['**/*.map'])
  assert.equal(baseline.isExcluded(root, join(root, 'a', 'deep', 'bundle.map'), false), true)
  assert.equal(baseline.isExcluded(root, join(root, 'a', 'deep', 'bundle.js'), false), false)
})

test('a relative rule resolves against the session directory, not the checkout root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'turn-changes-base-'))
  const cwd = join(root, 'apps', 'web')
  try {
    await mkdir(join(root, 'src', 'gen'), { recursive: true })
    await mkdir(join(cwd, 'src', 'gen'), { recursive: true })
    await writeFile(join(root, 'src', 'gen', 'other.js'), 'x\n')
    await writeFile(join(cwd, 'src', 'gen', 'mine.js'), 'y\n')
    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, [], ['src/gen'])
    const mine = join(cwd, 'src', 'gen', 'mine.js')
    const other = join(root, 'src', 'gen', 'other.js')
    // The session means `apps/web/src/gen`; the checkout's own `src/gen` is a
    // different directory and must not be dropped by the same rule.
    assert.equal(baseline.isExcluded(root, mine, false, cwd), true)
    assert.equal(baseline.isExcluded(root, other, false, cwd), false)
    // A rule exclusion is this session's setting, so it never sticks as a
    // skipped subtree: another session on the same root may not have it.
    await baseline.scan(root, cwd)
    assert.deepEqual([...baseline.skipped], [])
    assert.equal(baseline.allows(mine, cwd), false)
    assert.equal(baseline.allows(other, cwd), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an absolute exclude rule drops a whole subtree', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-filter-'))
  const host = fakeHost(cwd)
  try {
    const gen = join(cwd, 'src', 'gen')
    await mkdir(join(gen, 'deep'), { recursive: true })
    const drop = join(gen, 'deep', 'out.js')
    const keep = join(cwd, 'src', 'keep.js')
    await writeFile(drop, 'const d = 1\n', 'utf8')
    await writeFile(keep, 'const k = 1\n', 'utf8')
    apply(host.ctx, { excludePaths: [gen] })
    const changes = host.provided.get('workspaceChanges')
    const exec = { agent: { session: host.session } }
    const intend = async (intent, path) => {
      await host.handler(intent)({ path }, exec, async () => ({}))
    }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await intend('fs/edit-intent', drop)
    await writeFile(drop, 'const d = 2\n', 'utf8')
    await intend('fs/edit-intent', keep)
    await writeFile(keep, 'const k = 2\n', 'utf8')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(shown(summary), ['src/keep.js'])
    assert.equal(summary.total, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an include list accepts a glob and an absolute entry together', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-filter-'))
  const host = fakeHost(cwd)
  try {
    const keep = join(cwd, 'src', 'keep.js')
    const note = join(cwd, 'docs', 'guide.md')
    const other = join(cwd, 'src', 'other.js')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, 'docs'), { recursive: true })
    apply(host.ctx, { includePaths: ['*.md', keep] })
    const changes = host.provided.get('workspaceChanges')
    const exec = { agent: { session: host.session } }
    const intend = async (intent, path) => {
      await host.handler(intent)({ path }, exec, async () => ({}))
    }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('tools/pre-execute', exec, async () => ({}))
    for (const [path, text] of [[keep, 'const k = 1\n'], [note, '# guide\n'], [other, 'const o = 1\n']]) {
      await intend('fs/write-intent', path)
      await writeFile(path, text, 'utf8')
    }
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(shown(summary), ['docs/guide.md', 'src/keep.js'])
    assert.equal(summary.total, 2)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('path list entries are normalised and a non-array list falls back to defaults', async () => {
  const normalised = await runTurn(
    { excludePaths: ['  src\\gen  ', '', '   '] },
    async (cwd, intend) => {
      await put(cwd, intend, 'src/gen/out.js')
      await put(cwd, intend, 'src/keep.js')
    },
  )
  assert.deepEqual(shown(normalised), ['src/keep.js'])
  assert.equal(normalised.total, 1)

  const fallback = await runTurn(
    { excludePaths: 'nope', includePaths: 42 },
    async (cwd, intend) => {
      await put(cwd, intend, 'src/gen/out.js')
      await put(cwd, intend, 'src/keep.js')
    },
  )
  assert.deepEqual(shown(fallback), ['src/gen/out.js', 'src/keep.js'])
  assert.equal(fallback.total, 2)
})

test('a glob with a separator matches the relative path across zero or more directories', async () => {
  const single = await runTurn({ excludePaths: ['src/*.js'] }, async (cwd, intend) => {
    await put(cwd, intend, 'src/a.js')
    await put(cwd, intend, 'src/deep/b.js')
    await put(cwd, intend, 'other/a.js')
  })
  assert.deepEqual(shown(single), ['other/a.js', 'src/deep/b.js'])
  assert.equal(single.total, 2)

  const recursive = await runTurn({ includePaths: ['src/**/*.js'] }, async (cwd, intend) => {
    await put(cwd, intend, 'src/a.js')
    await put(cwd, intend, 'src/deep/b.js')
    await put(cwd, intend, 'other/c.js')
  })
  assert.deepEqual(shown(recursive), ['src/a.js', 'src/deep/b.js'])
  assert.equal(recursive.total, 2)
})

test('rule prefixes do not match siblings and trailing or ./-prefixed entries normalise', async () => {
  const summary = await runTurn(
    { excludePaths: ['src', './docs/', 'example/public/'] },
    async (cwd, intend) => {
      await put(cwd, intend, 'src/gen/a.js')
      await put(cwd, intend, 'src2/keep.js')
      await put(cwd, intend, 'docs/a.md')
      await put(cwd, intend, 'docs2/b.md')
      await put(cwd, intend, 'example/public/x.js')
      await put(cwd, intend, 'example/public2/y.js')
    },
  )
  assert.deepEqual(shown(summary), ['docs2/b.md', 'example/public2/y.js', 'src2/keep.js'])
  assert.equal(summary.total, 3)

  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, [], [join(root, 'src', 'gen')])
  assert.equal(baseline.isExcluded(root, join(root, 'src', 'gen', 'a.js'), false), true)
  assert.equal(baseline.isExcluded(root, join(root, 'src', 'gen2', 'b.js'), false), false)
})

test('blank rules drop and relativeTo reports nothing for the root or an outside path', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const rules = pathRules(['  ', './', 'src/'])
  assert.equal(rules.length, 1)
  assert.equal(matchesPath(rules, root, root), false)
  assert.equal(relativeTo(root, root), '')
  assert.equal(relativeTo(root, join(root, '..', 'other', 'a.js')), '')
  assert.equal(relativeTo(root, join(root, 'src', 'gen', 'a.js')), 'src/gen/a.js')
  assert.equal(matchesPath(rules, root, join(root, 'src', 'gen', 'a.js')), true)
})

test('an empty rule list matches nothing', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  assert.equal(matchesPath([], root, join(root, 'a.js')), false)
  assert.equal(matchesPath(pathRules(['   ', './']), root, join(root, 'a.js')), false)
})

test('absolute rules respect path siblings and glob rules support single-character wildcards', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const absolute = pathRules([join(root, 'src')])
  assert.equal(matchesPath(absolute, root, join(root, 'src', 'a.js')), true)
  assert.equal(matchesPath(absolute, root, join(root, 'src')), true)
  assert.equal(matchesPath(absolute, root, join(root, 'src2', 'b.js')), false)
  const glob = pathRules(['a?.js'])
  assert.equal(matchesPath(glob, root, join(root, 'deep', 'a1.js')), true)
  assert.equal(matchesPath(glob, root, join(root, 'deep', 'a12.js')), false)
})
