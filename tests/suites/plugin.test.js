/**
 * Integration tests for the plugin itself: a fake host context drives turns
 * through the same events the real host raises. One group asserts file-tool
 * intent capture; the other asserts per-command shell checkpoints, deletions,
 * out-of-workspace paths, cache freshness, and the touch/noise boundary.
 */
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { appendFile, mkdtemp, mkdir, writeFile, rm, symlink, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, name, inject } from '../../lib/index.js'
import { locate } from '../../lib/paths.js'

/** The label the card contract gives a path for a session directory. */
const displayFor = (cwd, absolute) => locate(realpathSync.native(cwd), absolute, realpathSync.native(homedir())).display

/**
 * Build a host context that records listeners and the provided service.
 * @param {string} cwd - working directory the fake session reports.
 * @returns {object} the context plus helpers to raise events.
 */
function fakeHost(cwd) {
  const listeners = new Map()
  const provided = new Map()
  const sessions = new Map()
  const appendedOf = new Map()
  const effects = []
  let seq = 0
  const makeSession = (id, dir) => {
    const appended = []
    appendedOf.set(id, appended)
    const session = {
      id,
      header: { cwd: dir },
      append(type, data) {
        seq += 1
        appended.push({ type, data, seq })
        return { seq }
      },
    }
    sessions.set(String(id), session)
    return session
  }
  const main = makeSession('session-test', cwd)
  const ctx = {
    fs: { processPath: target => target.path },
    sessions: { get: id => sessions.get(String(id)), list: () => [...sessions.values()] },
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
      const cleanup = factory()
      if (typeof cleanup === 'function') effects.push(cleanup)
      return cleanup
    },
  }
  return {
    ctx,
    session: main,
    appended: appendedOf.get('session-test'),
    appendedOf,
    provided,
    effects,
    /** Register one more live session, as the host store would hold it. */
    addSession: makeSession,
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      return list.reduceRight((next, handler) => () => handler(...args, next), async () => undefined)()
    },
    /** Raise session/disposed for every session this test opened. */
    async dispose() {
      for (const session of sessions.values()) {
        for (const handler of listeners.get('session/disposed') ?? []) {
          await handler(session)
        }
      }
    },
    handler(event) {
      const list = listeners.get(event) ?? []
      assert.ok(list.length > 0, `no listener for ${event}`)
      return list[0]
    },
    /** Whether the plugin subscribed to an event at all. */
    hasListener(event) {
      return (listeners.get(event)?.length ?? 0) > 0
    },
  }
}

/**
 * A shell tool call, raised through dispatch exactly as the host does it.
 * The await matters: the pre-command checkpoint and the named-path captures
 * are registered before the child process runs.
 */
const shellCall = async (host, session, callId, command) => {
  await host.emit('tools/execute', {
    callId,
    name: 'bash',
    arguments: { command },
    agent: { session },
  }, async () => ({}))
}

const shellResult = async (host, session, callId, time = Date.now()) => {
  await host.emit('session/event', session, {
    type: 'tool/result',
    time,
    seq: 2,
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [] } },
  })
  // The post-command checkpoint is queued; let it settle before the turn ends.
  await new Promise(resolve => setTimeout(resolve, 200))
}

/** Wait until the recorder appended a summary, or give up. */
const waitFor = async (appended, count = 1) => {
  for (let attempt = 0; attempt < 200 && appended.length < count; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('the plugin declares a stable identity and the services it needs', () => {
  assert.equal(name, 'turn-changes')
  assert.deepEqual(inject, ['fs', 'sessions'])
})

test('one turn reports only the file its tool wrote', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })
    const target = join(cwd, 'src', 'a.js')
    const untouched = join(cwd, 'src', 'b.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    await writeFile(untouched, 'const b = 2\n', 'utf8')

    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    assert.ok(changes, 'the plugin provides workspaceChanges')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('session/event', host.session, { type: 'tool/result', data: { turn: 1 }, seq: 2 })

    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    // The intent chain only decides; the host performs the write afterwards.
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\nconst c = 3\n', 'utf8')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    assert.equal(host.appended[0].type, 'workspace/changes')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.deepEqual(summary.files.map(file => file.display), ['src/a.js'])
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 1)
    assert.equal(summary.added, 2)
    assert.equal(summary.deleted, 1)

    const diff = await changes.diff('session-test', host.appended[0].seq, 0)
    assert.equal(diff.kind, 'text')
    assert.deepEqual(diff.hunks[0].lines, ['-const a = 1', '+const a = 2', '+const c = 3'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a turn that wrote nothing announces no summary', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a subagent write is reported in the delegating session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })
    const target = join(cwd, 'src', 'delegated.js')
    await writeFile(target, 'export const n = 1\n', 'utf8')

    apply(host.ctx, undefined)

    const child = {
      id: 'session-child',
      header: { cwd, origin: 'subagent', parentSession: host.session.id, delegationDepth: 1 },
      append() { throw new Error('a subagent session must not record its own summary') },
    }
    // The store resolves both the delegated child and the delegating parent.
    host.ctx.sessions.get = id => (id === 'session-child' ? child : host.session)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const exec = { agent: { session: child } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'export const n = 1\nexport const m = 2\n', 'utf8')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['src/delegated.js'])
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a shell command that writes through a child process lands on the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'generated.js')
    await writeFile(target, 'export const v = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    // Let the baseline scan settle before the child process "runs".
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node generate.js --out generated.js')
    // The child process writes the disk directly; the host sees no intent.
    await writeFile(target, 'export const v = 2\nexport const extra = 3\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['generated.js'])
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 1)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, ['-export const v = 1', '+export const v = 2', '+export const extra = 3'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('agent scratch directories stay off the card by default', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, '.agent', 'tmp'), { recursive: true })
    await mkdir(join(cwd, 'src'), { recursive: true })
    const scratch = join(cwd, '.agent', 'tmp', 'probe.mjs')
    const real = join(cwd, 'src', 'station.js')
    await writeFile(scratch, 'export const probe = 1\n', 'utf8')
    await writeFile(real, 'export const station = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await shellCall(host, host.session, 'call-1', 'cp base.js .agent/tmp/probe.mjs && cp base.js src/station.js')
    await writeFile(scratch, 'export const probe = 2\nexport const extra = 3\n', 'utf8')
    await writeFile(real, 'export const station = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['src/station.js'])
    assert.equal(summary.total, 1)
    assert.equal(summary.added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a write with no checkpoint stays off the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'outside.txt')
    await writeFile(target, 'one\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // An external process rewrites a file while this turn runs no shell.
    await writeFile(target, 'one\ntwo\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('concurrent writing commands leave an unnamed change off both cards', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'export const s = 1\n', 'utf8')

    apply(host.ctx, undefined)
    const other = host.addSession('session-other', cwd)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-a', 'node build.js')
    await shellCall(host, other, 'call-b', 'node other.js')
    await writeFile(target, 'export const s = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-a')
    await shellResult(host, other, 'call-b')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))

    // Neither command names the file, and both windows cover its change time.
    // Attribution would be a guess, so neither card claims it.
    assert.equal(host.appended.length, 0)
    assert.equal(host.appendedOf.get('session-other').length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a command that names the path keeps it despite an overlapping writer', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'export const s = 1\n', 'utf8')

    apply(host.ctx, undefined)
    const other = host.addSession('session-other', cwd)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-a', 'node build.js --out shared.js')
    await shellCall(host, other, 'call-b', 'node other.js')
    await writeFile(target, 'export const s = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-a')
    await shellResult(host, other, 'call-b')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    await new Promise(resolve => setTimeout(resolve, 200))

    const changes = host.provided.get('workspaceChanges')
    const mine = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(mine.files.map(file => file.display), ['shared.js'])
    assert.equal(host.appendedOf.get('session-other').length, 0, 'the unnamed writer does not guess')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('rewriting identical content (a touch) lists nothing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'touched.txt')
    await writeFile(target, 'same bytes\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'touch touched.txt')
    await writeFile(target, 'same bytes\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an oversized shell write lists as oversized without line counts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'big.bin')
    await writeFile(target, Buffer.alloc(2 * 1024 * 1024 + 4096, 7), 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node grow.js --out big.bin')
    await writeFile(target, Buffer.alloc(2 * 1024 * 1024 + 8192, 7), 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].oversized, true)
    assert.equal(summary.files[0].added, 0)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('deleting through a shell command lists every line as deleted', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'doomed.js')
    await writeFile(target, 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'rm doomed.js')
    await rm(target)
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].deleted, 3)
    assert.equal(summary.files[0].added, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a temp path named in the command is captured like a file tool', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const tempFile = join(tmpdir(), 'turn-changes-explicit.json')
  const host = fakeHost(cwd)
  try {
    await writeFile(tempFile, '{"n":1}\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    await shellCall(host, host.session, 'call-1', `node write.js --out "${tempFile}"`)
    // Capture happens before the child process runs; give the queue a beat.
    await new Promise(resolve => setTimeout(resolve, 40))
    await writeFile(tempFile, '{"n":1,"m":2}\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    const expected = displayFor(cwd, tempFile)
    assert.equal(summary.files[0].display, expected)
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(tempFile, { force: true })
  }
})

test('a write in a sibling package of the git root is attributed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(join(base, 'packages', 'app'))
  try {
    // The session runs in one package; the checkpoint root is the checkout.
    await mkdir(join(base, '.git'), { recursive: true })
    const cwd = join(base, 'packages', 'app')
    const sibling = join(base, 'packages', 'lib', 'src', 'sibling.js')
    await mkdir(cwd, { recursive: true })
    await mkdir(join(base, 'packages', 'lib', 'src'), { recursive: true })
    await writeFile(sibling, 'export const s = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node packages/build.js --out ../lib/src/sibling.js')
    await writeFile(sibling, 'export const s = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, sibling))
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 1)
  } finally {
    await host.dispose()
    await rm(base, { recursive: true, force: true })
  }
})

test('files born during a shell command list every line as added', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    const fresh = [0, 1, 2].map(i => join(cwd, 'src', `birth${i}.js`))
    await shellCall(host, host.session, 'call-1', 'node generate.js --out "src/birth*.js"')
    for (const path of fresh) await writeFile(path, 'export const born = true\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    // The stat table never saw these paths: their before side is absent, so
    // every line is an addition — reading the disk would read the write.
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 3)
    assert.deepEqual(summary.files.map(file => file.display).sort(), ['src/birth0.js', 'src/birth1.js', 'src/birth2.js'])
    for (const file of summary.files) {
      assert.equal(file.added, 1)
      assert.equal(file.deleted, 0)
    }
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a gitignored directory lists like any other', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    // The repository ignores reports/ entirely. This plugin never reads
    // .gitignore and never asks git, so the directory is just files.
    await writeFile(join(cwd, '.gitignore'), 'reports/\n', 'utf8')
    await mkdir(join(cwd, 'reports'), { recursive: true })
    const target = join(cwd, 'reports', 'notes.md')
    await writeFile(target, 'old\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'old\nnew\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.deepEqual(summary.files.map(file => file.display), ['reports/notes.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a read-only shell command keeps a concurrent writer off the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'someone-else.js')
    await writeFile(target, 'export const n = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // This session only greps; it opens no checkpoint at all.
    await shellCall(host, host.session, 'call-1', 'grep -rn "needle" src')
    // Another process (a sibling session, a sync script) writes meanwhile.
    await writeFile(target, 'export const n = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'a read-only turn must not list another writer\'s files')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool write keeps its own owner while another session checkpoints', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'owned.js')
    await writeFile(target, 'export const o = 1\n', 'utf8')

    apply(host.ctx, undefined)
    const other = host.addSession('session-other', cwd)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // This session runs a write-capable shell but does not touch the file…
    await shellCall(host, host.session, 'call-1', 'node build.js')
    // …while the other session's file tool writes it, precisely owned.
    const exec = { callId: 'other-edit', agent: { session: other } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'export const o = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appendedOf.get('session-other'))

    // The other session owns the write; this one must not claim it.
    assert.equal(host.appended.length, 0, 'the precise owner alone lists the file')
    const theirs = host.provided.get('workspaceChanges').summary('session-other', host.appendedOf.get('session-other')[0].seq)
    assert.deepEqual(theirs.files.map(file => file.display), ['owned.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('scratch names an atomic writer stages through never list', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'scripts'), { recursive: true })
    const real = join(cwd, 'scripts', 'check.js')
    await writeFile(real, 'const a = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node scripts/check.js --out scripts/check.js')
    // An atomic edit stages into a `.tmpdir` and a `.tmp`, then renames.
    const stage = join(cwd, 'scripts', 'check.js.54364.04a7ea4f.tmpdir')
    await mkdir(stage, { recursive: true })
    await writeFile(join(stage, 'check.js.tmp'), 'const a = 2\n', 'utf8')
    await writeFile(join(cwd, 'scripts', 'check.js.-RF626f334a.TMP'), 'const a = 2\n', 'utf8')
    // The rename lands the change on the real file.
    await writeFile(real, 'const a = 2\n', 'utf8')
    await rm(stage, { recursive: true, force: true })
    await rm(join(cwd, 'scripts', 'check.js.-RF626f334a.TMP'), { force: true })
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['scripts/check.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file written and removed inside one turn lists nothing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    const transient = join(cwd, 'transient.txt')
    await shellCall(host, host.session, 'call-1', 'node scratch.js')
    await writeFile(transient, 'gone soon\n', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 50))
    await rm(transient)
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'a path absent before and after is not a change')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file touched by a tool and then a shell lists once with the whole diff', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'mixed.js')
    await writeFile(target, 'a\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The file tool edits first (the intent owns the before side)…
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    // …then a shell script appends to it during a writing command.
    await shellCall(host, host.session, 'call-1', 'node append.js')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1, 'one path, one row')
    // The turn-start side is the file tool's capture; the turn-end side
    // includes the shell append, so the diff spans both edits without
    // duplicating the path.
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', '+b', '+c'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a shell write then a file-tool edit still spans the whole turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'mixed.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 120))

    // The shell appends first…
    await shellCall(host, host.session, 'call-1', 'node step1.js --out mixed.js')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    // …then the file tool edits the same path. The before side must be the
    // turn-start baseline, not the post-shell content, or the shell's line
    // disappears from the card.
    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\nc\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1, 'one path, one row')
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', '+b', '+c'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a path removed and recreated inside one turn lists once, old to new', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'reborn.txt')
    await writeFile(target, 'x\ny\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node recycle.js --out reborn.txt')
    // Delete, then recreate the same path with different content.
    await rm(target)
    await writeFile(target, 'z\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 2)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('two turns over one file: the second diff holds only the second change', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'twice.js')
    await writeFile(target, 'const a = 1\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    await shellCall(host, host.session, 'call-1', 'node step1.js --out twice.js')
    await writeFile(target, 'const a = 1\nconst b = 2\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    assert.equal(host.appended.length, 1)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 30))
    await shellCall(host, host.session, 'call-2', 'node step2.js --out twice.js')
    await writeFile(target, 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')
    await shellResult(host, host.session, 'call-2')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 2 }, seq: 4 })
    await waitFor(host.appended, 2)

    const changes = host.provided.get('workspaceChanges')
    const second = changes.summary('session-test', host.appended[1].seq)
    assert.equal(second.total, 1)
    assert.equal(second.added, 1)
    assert.equal(second.deleted, 0)
    const diff = await changes.diff('session-test', host.appended[1].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' const a = 1', ' const b = 2', '+const c = 3'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a long session keeps every summary and only the newest diff sides', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    // Thirty-five turns, one small file each: the shape of a long session.
    for (let turn = 1; turn <= 35; turn += 1) {
      const target = join(cwd, `m${turn}.js`)
      await writeFile(target, 'const v = 0\n', 'utf8')
      host.emit('session/event', host.session, { type: 'turn/start', data: { turn }, seq: turn * 10 })
      const exec = { agent: { session: host.session } }
      await host.emit('tools/pre-execute', exec, async () => ({}))
      await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
      await writeFile(target, 'const v = 1\n', 'utf8')
      host.handler('session/event')(host.session, { type: 'turn/end', data: { turn }, seq: turn * 10 + 1 })
      await waitFor(host.appended, turn)
    }
    assert.equal(host.appended.length, 35, 'every turn announces')
    // The numbers live for the whole session: the first card still answers.
    const oldest = changes.summary('session-test', host.appended[0].seq)
    assert.equal(oldest.total, 1)
    assert.equal(oldest.added, 1)
    // Its full-text sides are the part that expires, so memory stays bounded.
    assert.equal(await changes.diff('session-test', host.appended[0].seq, 0), undefined)
    // The newest turn still previews.
    const newest = await changes.diff('session-test', host.appended[34].seq, 0)
    assert.deepEqual(newest.hunks[0].lines, ['-const v = 0', '+const v = 1'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a tight budget survives many turns over one file', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'hot.js')
    const body = 'const value = 1\n'.repeat(40)
    await writeFile(target, body, 'utf8')
    // 4 KiB of budget, one 640-byte file edited thirty times: if a refresh
    // billed its bytes again without crediting the removal, the budget would
    // run out within a handful of turns and every later card would lose its
    // line counts.
    apply(host.ctx, { budgetBytes: 4096 })
    const changes = host.provided.get('workspaceChanges')
    for (let turn = 1; turn <= 30; turn += 1) {
      host.emit('session/event', host.session, { type: 'turn/start', data: { turn }, seq: turn * 10 })
      const exec = { agent: { session: host.session } }
      await host.emit('tools/pre-execute', exec, async () => ({}))
      await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
      await writeFile(target, `${body}// turn ${turn}\n`, 'utf8')
      host.handler('session/event')(host.session, { type: 'turn/end', data: { turn }, seq: turn * 10 + 1 })
      await waitFor(host.appended, turn)
      const summary = changes.summary('session-test', host.appended[turn - 1].seq)
      assert.equal(summary.total, 1, `turn ${turn} still lists the file`)
      assert.equal(summary.added, 1, `turn ${turn} still counts the added line`)
      assert.equal(summary.files[0].oversized, undefined)
    }
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a turn that ends right before another starts still reports', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\nconst b = 3\n', 'utf8')

    // The turn ends and the next one begins in the same tick, before the
    // recorder's queue drains. Reading `this.turn` inside the queued task
    // would pick up turn 2 and drop this turn's change entirely.
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    await waitFor(host.appended, 1)

    assert.equal(host.appended.length, 1, 'the finished turn still announces')
    assert.equal(host.appended[0].data.turn, 1, 'it announces as turn 1, not the turn that replaced it')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.added, 2)
    assert.equal(summary.deleted, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('it stands down instead of throwing when the service is already taken', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const warnings = []
  const originalWarn = console.warn
  try {
    // Exactly what a user who skipped the "disable the built-in card" step
    // has: the built-in plugin already registered the service. cordis throws
    // on a second provide, which would load-fail this plugin while the
    // built-in card kept showing its own numbers.
    host.ctx.reflect = { get: name => (name === 'workspaceChanges' ? { value: {} } : undefined) }
    console.warn = message => warnings.push(message)

    apply(host.ctx, undefined)

    assert.equal(host.provided.size, 0, 'nothing was provided')
    assert.equal(host.hasListener('session/event'), false, 'no session events were subscribed')
    assert.equal(host.hasListener('fs/edit-intent'), false, 'no write intents were subscribed')
    assert.equal(warnings.length, 1, 'it says why')
    assert.match(warnings[0], /disabled: true/, 'the message names the fix')
  } finally {
    console.warn = originalWarn
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the second end-of-turn hook waits for the announcement', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    apply(host.ctx, undefined)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\n', 'utf8')

    // The host fires turn/end and turn-stopping for the same turn. The first
    // queues the work; the second must wait for it instead of resolving at
    // once, or the host believes the turn is recorded before it is.
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await host.emit('agent/turn-stopping', { agent: { session: host.session }, turn: 1 })
    assert.equal(host.appended.length, 1, 'the awaited hook covers the announcement')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a duplicate dispose is ignored instead of closing another hold', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    const second = host.addSession('session-b', cwd)
    apply(host.ctx, undefined)
    const disposed = host.handler('session/disposed')

    // Both sessions hold the same root.
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', second, { type: 'turn/start', data: { turn: 1 }, seq: 2 })
    await disposed(host.session)
    // A host that disposes the same session twice must not release the other
    // session's hold: the root would close under a session still using it.
    await disposed(host.session)

    host.emit('session/event', second, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    const exec = { agent: { session: second } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\nconst b = 3\n', 'utf8')
    host.handler('session/event')(second, { type: 'turn/end', data: { turn: 2 }, seq: 4 })

    const announced = host.appendedOf.get('session-b')
    await waitFor(announced, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-b', announced[0].seq)
    assert.equal(summary.total, 1, 'the surviving session still records')
    assert.equal(summary.added, 2)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a symlinked working directory still labels files inside it', async () => {
  const real = await mkdtemp(join(tmpdir(), 'tc-real-'))
  const link = join(tmpdir(), `tc-link-${Date.now().toString(36)}`)
  await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  const host = fakeHost(link)
  try {
    apply(host.ctx, undefined)
    const target = join(real, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    // The official fs service keys paths by realpath, so this is the path the
    // host would hand over even though the session was opened through a link.
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended, 1)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, 'a.js', 'the file reads as inside the session directory')
  } finally {
    await host.dispose()
    await unlink(link)
    await rm(real, { recursive: true, force: true })
  }
})

test('a directory created during a shell command does not drop the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 200))

    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\n', 'utf8')

    // A build that creates a directory: reconciliation only reports files,
    // so a path that is not a file must not enter the checkpoint at all.
    await shellCall(host, host.session, 'mk', 'node mkdir.js')
    await mkdir(join(cwd, 'generated'))
    await new Promise(resolve => setTimeout(resolve, 300))
    await shellResult(host, host.session, 'mk')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended, 1)

    assert.equal(host.appended.length, 1, 'the card still appears')
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js'], 'the directory is not a change')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a path that cannot be read back is skipped, not shown as all-deleted', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\nconst b = 2\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    // The write replaced the file with a directory. Its turn-end content
    // cannot be read as text; reporting that as "every line deleted" would
    // invent a change that never happened.
    await rm(target, { force: true })
    await mkdir(target)

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(host.appended.length, 0, 'nothing to report')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an external edit between turns does not leak into a shell diff', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 150))
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(host.appended.length, 0)

    // An editor (not this turn) adds a line between the two turns.
    await writeFile(target, 'a\nb\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    // Pre-execute reconciles the turn-start state before the child runs.
    await shellCall(host, host.session, 'call-1', 'node build.js --out a.js')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 2 }, seq: 4 })
    await waitFor(host.appended, 1)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js'])
    // Only the shell's line is this turn's change; the external line is the
    // turn-start side, not a second addition.
    assert.equal(summary.added, 1)
    assert.equal(summary.deleted, 0)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', ' b', '+c'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a command whose result never arrives claims nothing in a later turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 150))
    // A long-running writer whose result never arrives (aborted / dev server).
    await shellCall(host, host.session, 'dev-1', 'node dev.js')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(host.appended.length, 0)

    // Turn two runs no shell; an external write must not be claimed by the
    // still-open checkpoint of turn one.
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    await writeFile(target, 'a\nb\n', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 200))
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 2 }, seq: 4 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'the turn-one checkpoint does not cover turn two')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a command whose result never arrives is finalized at turn end', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'out.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    await shellCall(host, host.session, 'dev-1', 'node dev.js --out out.md')
    await writeFile(target, 'a\nb\n', 'utf8')
    // The result never arrives (the command was killed or ran as a server).
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a failed file tool releases its capture and claims nothing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 100))

    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    // The tool fails; it never wrote the file.
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'edit-1', isError: true, content: [] } },
    })
    // An external process changes the file while the turn is still running.
    await writeFile(target, 'a\nb\n', 'utf8')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'a failed edit reports nothing')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('rewriting identical binary bytes lists nothing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'blob.bin')
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5])
    await writeFile(target, bytes)
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 150))

    await shellCall(host, host.session, 'call-1', 'node copy.js')
    await writeFile(target, bytes)
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'a binary touch is not a change')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool editing an oversized file lists it with the marker', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'big.bin')
    await writeFile(target, Buffer.alloc(2 * 1024 * 1024 + 4096, 7))
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 120))

    const exec = { callId: 'big-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, Buffer.alloc(2 * 1024 * 1024 + 8192, 8))

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended, 1)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].oversized, true)
    assert.equal(summary.files[0].added, 0)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.equal(diff.kind, 'oversized')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a configured build directory stays off the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'dist'), { recursive: true })
    const source = join(cwd, 'a.js')
    const built = join(cwd, 'dist', 'bundle.js')
    await writeFile(source, 'a\n', 'utf8')
    await writeFile(built, 'a\n', 'utf8')
    apply(host.ctx, { excludeDirs: ['dist'] })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 150))

    await shellCall(host, host.session, 'call-1', 'node build.js --out dist/bundle.js --out a.js')
    await writeFile(built, 'a\nb\n', 'utf8')
    await writeFile(source, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended, 1)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js'], 'the build directory never lists')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a persisted summary serves a card after the session is restored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const live = fakeHost(cwd)
  const restoredHost = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(live.ctx, undefined)
    live.emit('session/event', live.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: live.session } }
    await live.emit('tools/pre-execute', exec, async () => ({}))
    await live.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    live.handler('session/event')(live.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(live.appended, 1)

    const event = live.appended[0]
    assert.equal(Array.isArray(event.data.files), true, 'the summary rides the event')
    assert.equal(event.data.total, 1)

    // A fresh host restores the same session from its event log. The summary
    // route is served synchronously from session/created, before the client's
    // one-shot fetch; the diff sides are gone.
    apply(restoredHost.ctx, undefined)
    const restored = {
      id: 'session-restored',
      header: { cwd },
      snapshotEvents: () => [{ type: 'workspace/changes', seq: event.seq, data: event.data }],
    }
    restoredHost.emit('session/created', restored)

    const changes = restoredHost.provided.get('workspaceChanges')
    const summary = changes.summary('session-restored', event.seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, 'a.js')
    assert.equal(summary.added, 1)
    assert.equal(await changes.diff('session-restored', event.seq, 0), undefined, 'no persisted diff sides')
  } finally {
    await live.dispose()
    await restoredHost.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a built-in event without a summary payload is not restored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const restored = {
      id: 'session-builtin',
      header: { cwd },
      snapshotEvents: () => [{ type: 'workspace/changes', seq: 7, data: { turn: 1 } }],
    }
    host.emit('session/created', restored)
    assert.equal(host.provided.get('workspaceChanges').summary('session-builtin', 7), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a named inside-root path in a build directory stays off the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'dist'), { recursive: true })
    const built = join(cwd, 'dist', 'bundle.js')
    await writeFile(built, 'a\n', 'utf8')
    apply(host.ctx, { excludeDirs: ['dist'] })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 150))

    // The command names the build script by absolute path. The checkpoint
    // skips this subtree; a direct named-path capture would put it back on
    // the card, so inside-root names are left to the checkpoint.
    await shellCall(host, host.session, 'call-1', `node "${built}"`)
    await writeFile(built, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'excluded build output is not resurrected by a named path')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool delete lists the file with every line deleted', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'doomed.js')
    await writeFile(target, 'const a = 1\nconst b = 2\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const exec = { callId: 'del-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/delete-intent')({ path: target }, exec, async () => ({}))
    await unlink(target)

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1, 'a deletion is a change like any other')
    assert.equal(summary.files[0].added, 0)
    assert.equal(summary.files[0].deleted, 2)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.equal(diff.after, false, 'the file no longer exists')
    assert.deepEqual(diff.hunks[0].lines, ['-const a = 1', '-const b = 2'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool write outside the workspace still lands on the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const outside = join(tmpdir(), `turn-changes-outside-${Date.now().toString(36)}.md`)
  const host = fakeHost(cwd)
  try {
    await writeFile(outside, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const exec = { callId: 'out-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: outside }, exec, async () => ({}))
    await writeFile(outside, 'a\nb\n', 'utf8')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, outside))
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('a temp path deleted by a named shell command lands on the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const tempFile = join(tmpdir(), `turn-changes-doomed-${Date.now().toString(36)}.json`)
  const host = fakeHost(cwd)
  try {
    await writeFile(tempFile, '{"n":1}\n{"n":2}\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    // The path sits outside the checkpoint root; only the command text names
    // it, so the pre-command capture is the sole evidence of its before side.
    await shellCall(host, host.session, 'call-1', `rm "${tempFile}"`)
    await rm(tempFile)
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, tempFile))
    assert.equal(summary.files[0].added, 0)
    assert.equal(summary.files[0].deleted, 2)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(tempFile, { force: true })
  }
})

test('a quoted out-of-workspace path with spaces is captured', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const tempFile = join(tmpdir(), `turn-changes spaced ${Date.now().toString(36)}.md`)
  const host = fakeHost(cwd)
  try {
    await writeFile(tempFile, 'one\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    await shellCall(host, host.session, 'call-1', `node write.js --out "${tempFile}"`)
    await writeFile(tempFile, 'one\ntwo\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, tempFile))
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(tempFile, { force: true })
  }
})

test('a run_code call that writes through fs is a shell checkpoint', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'written.txt')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await host.emit('tools/execute', {
      callId: 'code-1',
      name: 'run_code',
      arguments: { code: "require('node:fs').writeFileSync('written.txt', 'a\\nb\\n')" },
      agent: { session: host.session },
    }, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    await host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'code-1', content: [] } },
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['written.txt'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an earlier file-tool write does not block a later command from claiming its own', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'a\n', 'utf8')
    const other = host.addSession('session-other', cwd)
    apply(host.ctx, undefined)

    // The other session's file tool writes first, and its precise claim is
    // registered before this session's command starts.
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    // Let the turn-start baseline settle; a scan that starts after the writes
    // would absorb them and have no before side to compare.
    await new Promise(resolve => setTimeout(resolve, 80))

    const theirs = { callId: 'other-1', agent: { session: other } }
    await host.emit('tools/pre-execute', theirs, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, theirs, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    // This session's command starts afterwards and writes the same file. Its
    // before side is the other session's content, so its own line must list.
    await shellCall(host, host.session, 'call-1', 'node append.js --out shared.js')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['shared.js'])
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await host.provided.get('workspaceChanges').diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', ' b', '+c'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a second file-tool write during a command still keeps the command off the path', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'a\n', 'utf8')
    const other = host.addSession('session-other', cwd)
    apply(host.ctx, undefined)
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The other session writes once before this command starts; that change is
    // part of this command's before side and its claim must not block it.
    const first = { callId: 'other-1', agent: { session: other } }
    await host.emit('tools/pre-execute', first, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, first, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    await shellCall(host, host.session, 'call-1', 'node build.js --out shared.js')
    // A second write by the same file tool, in the same turn, lands while the
    // command runs. The refreshed claim must keep the path off this card even
    // though the turn's first claim predates the checkpoint.
    const second = { callId: 'other-2', agent: { session: other } }
    await host.emit('tools/pre-execute', second, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, second, async () => ({}))
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(host.appended.length, 0, 'the other session owns the only change')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a later turn compares against the previous turn, not the turn before it', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'log.md')
    await writeFile(target, 'a\nb\n', 'utf8')
    apply(host.ctx, undefined)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    await shellCall(host, host.session, 'call-1', 'node append.js --out log.md')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended, 1)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 80))
    await shellCall(host, host.session, 'call-2', 'node append.js --out log.md')
    await writeFile(target, 'a\nb\nc\nd\n', 'utf8')
    await shellResult(host, host.session, 'call-2')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 2 }, seq: 4 })
    await waitFor(host.appended, 2)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[1].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['log.md'])
    // The cache must hold the disk as turn one left it; holding the original
    // text would report both appended lines again.
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a later foreign write does not hide this turn\'s own shell change', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'a\n', 'utf8')
    const other = host.addSession('session-other', cwd)
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node build.js --out shared.js')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    // The other session's file tool writes the path after this command ended.
    const edit = { callId: 'other-1', agent: { session: other } }
    await host.emit('tools/pre-execute', edit, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, edit, async () => ({}))
    await writeFile(target, 'a\nb\nc\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    // This turn's own line still lists; the later foreign write is neither
    // folded in nor allowed to hide it.
    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['shared.js'])
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await changes.diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', '+b'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool that creates a new file lists every line as added', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'docs'), { recursive: true })
    const fresh = join(cwd, 'docs', 'new.md')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))

    const exec = { callId: 'write-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: fresh }, exec, async () => ({}))
    await writeFile(fresh, 'one\ntwo\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'write-1', content: [] } },
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, 'docs/new.md')
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('two file-tool edits in one turn report the net change from turn start', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'twice.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    const first = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', first, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, first, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'edit-1', content: [] } },
    })

    const second = { callId: 'edit-2', agent: { session: host.session } }
    await host.emit('tools/pre-execute', second, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, second, async () => ({}))
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 3,
      data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'edit-2', content: [] } },
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await waitFor(host.appended)

    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await changes.diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', '+b', '+c'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a later foreign file-tool write does not remove this turn\'s earlier edit', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // This turn's own edit, followed by its tool result.
    const mine = { callId: 'mine-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', mine, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, mine, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 3,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'mine-1', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    // Another session writes the same path afterwards, before this turn ends.
    const theirs = { callId: 'theirs-1', agent: { session: other } }
    await host.emit('tools/pre-execute', theirs, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, theirs, async () => ({}))
    await writeFile(target, 'a\nb\nc\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await waitFor(host.appended)

    // The snapshot taken at this turn's own write is the after side: our line
    // lists, the foreign line does not, and the path is not dropped.
    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['shared.js'])
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 0)
    const diff = await changes.diff('session-test', host.appended[0].seq, 0)
    assert.deepEqual(diff.hunks[0].lines, [' a', '+b'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a second command writing the same file keeps the turn net diff', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'log.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node append-one.js --out log.md')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    // Far enough apart that the first command's window no longer covers the
    // second write: the turn must still report its own net change.
    await new Promise(resolve => setTimeout(resolve, 2300))
    await shellCall(host, host.session, 'call-2', 'node append-two.js --out log.md')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-2')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['log.md'])
    assert.equal(summary.files[0].added, 2)
    assert.equal(summary.files[0].deleted, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a shell call that is prepared but never dispatched opens no checkpoint', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'other.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The host prepared the call, then waits for approval. No dispatch follows
    // and no result arrives. A checkpoint taken at pre-execute would exist
    // here and blame this turn for the external write below.
    await host.emit('tools/pre-execute', {
      callId: 'call-1',
      name: 'bash',
      arguments: { command: 'node build.js' },
      agent: { session: host.session },
    }, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'an undelivered command owns nothing')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('all-non-string shell tools fall back to the defaults, not an empty list', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'generated.js')
    await writeFile(target, 'export const v = 1\n', 'utf8')

    // A misconfigured shellTools whose entries are all non-strings must not
    // resolve to [] — that would never checkpoint a command and silently drop
    // every child-process write.
    apply(host.ctx, { shellTools: [123, null, {}] })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node generate.js --out generated.js')
    await writeFile(target, 'export const v = 2\nexport const extra = 3\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1, 'the default bash tool still records')
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['generated.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an unnamed script output stays off the card even when an external build writes during the window', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const bundle = join(cwd, 'bundle.umd.js')
    const style = join(cwd, 'style.css')
    await writeFile(bundle, 'old bundle\n', 'utf8')
    await writeFile(style, 'a { color: red }\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The turn runs a script that names no output. The user's own build writes
    // two files while it runs: no evidence links them to this command.
    await shellCall(host, host.session, 'call-1', 'node scripts/build.js')
    await writeFile(bundle, 'a much longer bundle\n', 'utf8')
    await writeFile(style, 'a { color: blue }\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'a change inside the window is not proof of authorship')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a redirection destination lists while an externally edited file does not', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const declared = join(cwd, 'out.md')
    const foreign = join(cwd, 'other.md')
    await writeFile(declared, 'a\n', 'utf8')
    await writeFile(foreign, 'x\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node gen.js > out.md')
    await writeFile(declared, 'a\nb\n', 'utf8')
    // Something else writes an undeclared file in the same window.
    await writeFile(foreign, 'x\ny\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a directory target lists the files the command removed inside it', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'gen'), { recursive: true })
    const files = ['a.js', 'b.js'].map(name => join(cwd, 'gen', name))
    for (const path of files) await writeFile(path, 'line one\nline two\n', 'utf8')
    const source = join(cwd, 'src.js')
    await writeFile(source, 'source\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'rm -rf gen')
    await rm(join(cwd, 'gen'), { recursive: true, force: true })
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display).sort(), ['gen/a.js', 'gen/b.js'])
    for (const file of summary.files) {
      assert.equal(file.deleted, 2)
      assert.equal(file.added, 0)
    }
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a case-different spelling of an inside-root path lists once', { skip: process.platform !== 'win32' && 'Windows case-insensitive path semantics' }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'case.js')
    await writeFile(target, 'a\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The command names the file in upper case; Windows resolves it to the
    // same file, so the checkpoint must not also capture it as an outside path.
    await shellCall(host, host.session, 'call-1', `rm "${join(cwd.toUpperCase(), 'CASE.JS')}"`)
    await rm(target)
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1, 'one physical file, one row')
    assert.equal(summary.files[0].display.toLowerCase(), 'case.js')
    assert.equal(summary.files[0].deleted, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the before side is read before the intent chain can write', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const outside = join(tmpdir(), `turn-changes-race-${Date.now().toString(36)}.md`)
  const host = fakeHost(cwd)
  try {
    await writeFile(outside, 'v1\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))

    const exec = { callId: 'race-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    // The rest of the chain writes the file before it returns. The capture must
    // already hold the old content, or the two sides compare equal.
    await host.handler('fs/edit-intent')({ path: outside }, exec, async () => {
      await writeFile(outside, 'v2\n', 'utf8')
      return {}
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, outside))
    assert.equal(summary.files[0].added, 1)
    assert.equal(summary.files[0].deleted, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('a run_code comparison is not mistaken for a redirection', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const operand = join(cwd, 'limit')
    await writeFile(operand, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // `>` is a comparison in code, not a redirection into a file named `limit`.
    await host.emit('tools/execute', {
      callId: 'code-1',
      name: 'run_code',
      arguments: { code: 'const limit = 5\nif (limit > limit) { throw new Error("x") }\n' },
      agent: { session: host.session },
    }, async () => ({}))
    // An external process writes the file whose name matches the operand.
    await writeFile(operand, 'a\nb\n', 'utf8')
    await host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'code-1', content: [] } },
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'a comparison operand is not a write target')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a directory the command creates is covered by its target', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })
    const original = join(cwd, 'src', 'a.js')
    await writeFile(original, 'a\n', 'utf8')

    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The destination does not exist when the checkpoint is taken, so its
    // directory form has to be assumed.
    await shellCall(host, host.session, 'call-1', 'cp -r src gen')
    await mkdir(join(cwd, 'gen'), { recursive: true })
    const copied = join(cwd, 'gen', 'a.js')
    await writeFile(copied, 'a\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['gen/a.js'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('diff honours an abort signal at entry and after comparison', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'const a = 1\n', 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'const a = 2\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    const seq = host.appended[0].seq

    assert.equal(await changes.diff('session-test', seq, 0, { aborted: true }), undefined)
    let reads = 0
    const late = { get aborted() { reads += 1; return reads > 1 } }
    assert.equal(await changes.diff('session-test', seq, 0, late), undefined)
    assert.equal(reads, 2, 'the signal is checked at entry and again after comparison')
    const diff = await changes.diff('session-test', seq, 0, { aborted: false })
    assert.equal(diff.kind, 'text')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a binary change reports the binary diff shape', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'blob.bin')
    await writeFile(target, Buffer.from([0x00, 0x01, 0x02, 0xff]))
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, Buffer.from([0x00, 0x01, 0x03, 0xff]))
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const seq = host.appended[0].seq
    const summary = changes.summary('session-test', seq)
    assert.equal(summary.files[0].binary, true)
    assert.equal(summary.files[0].added, 0)
    assert.deepEqual(await changes.diff('session-test', seq, 0), {
      kind: 'binary',
      path: 'blob.bin',
      display: 'blob.bin',
    })
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('maxFiles truncates the listed files while totals keep all of them', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const names = ['a.js', 'b.js', 'c.js']
    for (const name of names) await writeFile(join(cwd, name), 'const x = 1\n', 'utf8')
    apply(host.ctx, { maxFiles: 2 })
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    for (const name of names) {
      const target = join(cwd, name)
      await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
      await writeFile(target, 'const x = 2\n', 'utf8')
    }
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const seq = host.appended[0].seq
    const summary = changes.summary('session-test', seq)
    assert.equal(summary.total, 3)
    assert.equal(summary.files.length, 2)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js', 'b.js'])
    assert.equal(summary.added, 3)
    assert.equal(summary.deleted, 3)
    assert.equal(host.appended[0].data.files.length, 2)
    assert.equal(host.appended[0].data.total, 3)
    const first = await changes.diff('session-test', seq, 0)
    assert.deepEqual(first.hunks[0].lines, ['-const x = 1', '+const x = 2'])
    const second = await changes.diff('session-test', seq, 1)
    assert.equal(second.display, 'b.js')
    assert.equal(await changes.diff('session-test', seq, 2), undefined, 'a truncated file has no diff side')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file exactly at maxFileBytes is compared in full', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'edge.txt')
    await writeFile(target, `${'a'.repeat(15)}\n`, 'utf8')
    apply(host.ctx, { maxFileBytes: 16 })
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, `${'b'.repeat(15)}\n`, 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const seq = host.appended[0].seq
    const summary = changes.summary('session-test', seq)
    assert.equal(summary.files[0].oversized, undefined)
    assert.equal(summary.files[0].added, 1)
    assert.equal((await changes.diff('session-test', seq, 0)).kind, 'text')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a content-budget skip warns once per root across commands', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const warnings = []
  host.ctx.logger = { warn: message => warnings.push(message) }
  try {
    await mkdir(join(cwd, 'fat'), { recursive: true })
    await writeFile(join(cwd, 'fat', 'big.js'), 'x'.repeat(2048), 'utf8')
    await writeFile(join(cwd, 'a.js'), 'a\n', 'utf8')
    apply(host.ctx, { budgetBytes: 512 })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'call-1', 'node gen.js --out a.js')
    await writeFile(join(cwd, 'a.js'), 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    await shellCall(host, host.session, 'call-2', 'node gen.js --out a.js')
    await writeFile(join(cwd, 'a.js'), 'a\nb\nc\n', 'utf8')
    await shellResult(host, host.session, 'call-2')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const budgetWarnings = warnings.filter(message => message.includes('exceed the content budget'))
    assert.equal(budgetWarnings.length, 1)
    assert.match(budgetWarnings[0], /1 subtree\(s\)/)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.files[0].display, 'a.js')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a command declaring more write targets than the cap warns', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const warnings = []
  host.ctx.logger = { warn: message => warnings.push(message) }
  try {
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    const names = Array.from({ length: 4100 }, (_, index) => `f${index}.txt`)
    await shellCall(host, host.session, 'call-1', `touch ${names.join(' ')}`)
    await shellResult(host, host.session, 'call-1')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.ok(warnings.some(message => message.includes('more write targets than one checkpoint keeps')))
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a configured shell tool is checkpointed and an unlisted one is ignored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const ignored = join(cwd, 'a.js')
    const custom = join(cwd, 'b.js')
    await writeFile(ignored, 'a\n', 'utf8')
    await writeFile(custom, 'b\n', 'utf8')
    apply(host.ctx, { shellTools: ['my_shell', 42] })
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await host.emit('tools/execute', {
      callId: 'call-1',
      name: 'bash',
      arguments: { command: 'node gen.js --out a.js' },
      agent: { session: host.session },
    }, async () => ({}))
    await writeFile(ignored, 'a\nchanged\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    await host.emit('tools/execute', {
      callId: 'call-2',
      name: 'my_shell',
      arguments: { command: 'node gen.js --out b.js' },
      agent: { session: host.session },
    }, async () => ({}))
    await writeFile(custom, 'b\nchanged\n', 'utf8')
    await shellResult(host, host.session, 'call-2')

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['b.js'])
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an empty or non-array shellTools list falls back to the defaults', async () => {
  for (const shellTools of [[], 'bash']) {
    const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
    const host = fakeHost(cwd)
    try {
      const target = join(cwd, 'generated.js')
      await writeFile(target, 'export const v = 1\n', 'utf8')
      apply(host.ctx, { shellTools })
      host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
      await new Promise(resolve => setTimeout(resolve, 80))

      await shellCall(host, host.session, 'call-1', 'node generate.js --out generated.js')
      await writeFile(target, 'export const v = 2\n', 'utf8')
      await shellResult(host, host.session, 'call-1')
      host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
      await waitFor(host.appended)

      assert.equal(host.appended.length, 1, `shellTools=${JSON.stringify(shellTools)}`)
      const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
      assert.deepEqual(summary.files.map(file => file.display), ['generated.js'])
    } finally {
      await host.dispose()
      await rm(cwd, { recursive: true, force: true })
    }
  }
})

test('restored summaries keep valid payloads and reject malformed ones', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const valid = {
      turn: 2,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0 }],
    }
    const bads = [
      { ...valid, turn: 0 },
      { ...valid, cwd: '' },
      { ...valid, total: 1.5 },
      { ...valid, added: 1.5 },
      { ...valid, deleted: '0' },
      { ...valid, files: 'none' },
      { ...valid, files: [{ path: 'a.js', added: 1, deleted: 0 }] },
      { ...valid, files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0, binary: false }] },
      { ...valid, files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0, oversized: 'yes' }] },
    ]
    const events = [
      { type: 'workspace/changes', seq: 1, data: valid },
      ...bads.map((data, at) => ({ type: 'workspace/changes', seq: at + 2, data })),
    ]
    host.emit('session/created', {
      id: 'session-mixed',
      header: { cwd },
      snapshotEvents: () => events,
    })
    const changes = host.provided.get('workspaceChanges')
    assert.equal(changes.summary('session-mixed', 1).total, 1)
    for (const event of events.slice(1)) {
      assert.equal(changes.summary('session-mixed', event.seq), undefined, `seq ${event.seq}`)
    }
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a restored subagent session does not index its own summaries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const valid = {
      turn: 1,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0 }],
    }
    host.emit('session/created', {
      id: 'session-sub',
      header: { cwd, origin: 'subagent', parentSession: 'session-parent', delegationDepth: 1 },
      snapshotEvents: () => [{ type: 'workspace/changes', seq: 1, data: valid }],
    })
    assert.equal(host.provided.get('workspaceChanges').summary('session-sub', 1), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a parentSession chain reaches the delegating root within eight hops', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'deep.js')
    await writeFile(target, 'export const n = 1\n', 'utf8')
    apply(host.ctx, undefined)
    let parent = host.session.id
    let child
    for (let depth = 1; depth <= 7; depth += 1) {
      child = host.addSession(`child-${depth}`, cwd)
      child.header = { cwd, origin: 'subagent', delegationDepth: depth, parentSession: parent }
      parent = child.id
    }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: child } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'export const n = 1\nexport const m = 2\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['deep.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a parentSession chain beyond eight hops is not attributed or recorded', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'too-deep.js')
    await writeFile(target, 'export const n = 1\n', 'utf8')
    apply(host.ctx, undefined)
    let parent = host.session.id
    let child
    for (let depth = 1; depth <= 8; depth += 1) {
      child = host.addSession(`child-${depth}`, cwd)
      child.header = { cwd, origin: 'subagent', delegationDepth: depth, parentSession: parent }
      parent = child.id
    }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: child } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'export const n = 1\nexport const m = 2\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'a chain deeper than the hop limit claims nothing')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('every default shell tool name is checkpointed', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const names = ['bash', 'win_bash', 'pwsh', 'run_code', 'shell', 'Bash']
  try {
    for (let at = 0; at < names.length; at += 1) {
      await writeFile(join(cwd, `d${at}.js`), 'const v = 1\n', 'utf8')
    }
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    for (let at = 0; at < names.length; at += 1) {
      const target = join(cwd, `d${at}.js`)
      await host.emit('tools/execute', {
        callId: `call-${at}`,
        name: names[at],
        arguments: { command: `node gen.js --out d${at}.js` },
        agent: { session: host.session },
      }, async () => ({}))
      await writeFile(target, 'const v = 1\nconst w = 2\n', 'utf8')
      await shellResult(host, host.session, `call-${at}`)
    }
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['d0.js', 'd1.js', 'd2.js', 'd3.js', 'd4.js', 'd5.js'])
    assert.equal(summary.added, 6)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('restored summaries preserve markers, reject malformed input, and tolerate a throwing snapshot', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const baseFile = { path: 'a.js', display: 'a.js', added: 1, deleted: 0 }
    const valid = {
      turn: 1,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [baseFile],
    }
    const marked = {
      turn: 2,
      cwd,
      total: 2,
      added: 0,
      deleted: 0,
      files: [
        { ...baseFile, path: 'bin.dat', display: 'bin.dat', binary: true },
        { ...baseFile, path: 'big.txt', display: 'big.txt', oversized: true },
      ],
    }
    const bads = [
      null,
      'payload',
      42,
      [],
      { ...valid, turn: 1.5 },
      { ...valid, turn: undefined },
      { ...valid, cwd: 42 },
      { ...valid, total: '1' },
      { ...valid, added: null },
      { ...valid, deleted: Infinity },
      { ...valid, files: null },
      { ...valid, files: [null] },
      { ...valid, files: ['a.js'] },
      { ...valid, files: [[]] },
      { ...valid, files: [{ ...baseFile, path: '' }] },
      { ...valid, files: [{ ...baseFile, path: 42 }] },
      { ...valid, files: [{ ...baseFile, display: 42 }] },
      { ...valid, files: [{ ...baseFile, added: 1.5 }] },
      { ...valid, files: [{ ...baseFile, deleted: undefined }] },
      { ...valid, files: [{ ...baseFile, binary: false }] },
      { ...valid, files: [{ ...baseFile, binary: 1 }] },
      { ...valid, files: [{ ...baseFile, oversized: false }] },
    ]
    const events = [
      { type: 'workspace/changes', seq: 1, data: valid },
      { type: 'workspace/changes', seq: 2, data: marked },
      ...bads.map((data, at) => ({ type: 'workspace/changes', seq: at + 3, data })),
    ]
    // A throwing snapshot reader must not escape session/created.
    host.emit('session/created', {
      id: 'session-throws',
      header: { cwd },
      snapshotEvents: () => { throw new Error('broken log') },
    })
    host.emit('session/created', {
      id: 'session-edge',
      header: { cwd },
      snapshotEvents: () => events,
    })
    const changes = host.provided.get('workspaceChanges')
    assert.deepEqual(changes.summary('session-edge', 1), valid)
    assert.deepEqual(changes.summary('session-edge', 2), marked)
    for (let at = 0; at < bads.length; at += 1) {
      assert.equal(changes.summary('session-edge', at + 3), undefined, `malformed payload ${at}`)
    }
    assert.equal(changes.summary('session-throws', 1), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('sessions listed at mount are restored, a failing or missing list is tolerated, and disposal releases history', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const missing = fakeHost(cwd)
  const failing = fakeHost(cwd)
  try {
    const valid = {
      turn: 1,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0 }],
    }
    const restored = host.addSession('session-pre', cwd)
    restored.snapshotEvents = () => [{ type: 'workspace/changes', seq: 4, data: valid }]
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    assert.deepEqual(changes.summary('session-pre', 4), valid)
    await host.emit('session/disposed', restored)
    assert.equal(changes.summary('session-pre', 4), undefined)

    // Creating another restored session and then running the plugin effect
    // disposer clears the history table as well.
    host.emit('session/created', {
      id: 'session-after',
      header: { cwd },
      snapshotEvents: () => [{ type: 'workspace/changes', seq: 5, data: { ...valid, turn: 2 } }],
    })
    assert.equal(changes.summary('session-after', 5).turn, 2)
    for (const cleanup of host.effects) cleanup()
    assert.equal(changes.summary('session-after', 5), undefined)

    delete missing.ctx.sessions.list
    assert.doesNotThrow(() => apply(missing.ctx, undefined))
    failing.ctx.sessions.list = () => { throw new Error('store offline') }
    assert.doesNotThrow(() => apply(failing.ctx, undefined))
  } finally {
    await host.dispose()
    await missing.dispose()
    await failing.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('diff reports the full text shape for an edit, a creation, and a deletion', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const edited = join(cwd, 'edit.js')
    const created = join(cwd, 'new.js')
    const deleted = join(cwd, 'gone.js')
    await writeFile(edited, 'const a = 1\n', 'utf8')
    await writeFile(deleted, 'const g = 1\nconst h = 2\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: edited }, exec, async () => ({}))
    await writeFile(edited, 'const a = 2\n', 'utf8')
    await host.handler('fs/write-intent')({ path: created }, exec, async () => ({}))
    await writeFile(created, 'const n = 1\n', 'utf8')
    await host.handler('fs/delete-intent')({ path: deleted }, exec, async () => ({}))
    await unlink(deleted)
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['edit.js', 'gone.js', 'new.js'])
    assert.equal(summary.total, 3)
    assert.equal(summary.added, 2)
    assert.equal(summary.deleted, 3)

    assert.deepEqual(await changes.diff('session-test', host.appended[0].seq, 0), {
      kind: 'text',
      path: 'edit.js',
      display: 'edit.js',
      before: true,
      after: true,
      hunks: [{
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: ['-const a = 1', '+const a = 2'],
      }],
      coarse: false,
    })
    const removal = await changes.diff('session-test', host.appended[0].seq, 1)
    assert.equal(removal.kind, 'text')
    assert.equal(removal.path, 'gone.js')
    assert.equal(removal.display, 'gone.js')
    assert.equal(removal.before, true)
    assert.equal(removal.after, false)
    assert.equal(removal.coarse, false)
    assert.deepEqual(removal.hunks[0].lines, ['-const g = 1', '-const h = 2'])
    const creation = await changes.diff('session-test', host.appended[0].seq, 2)
    assert.equal(creation.kind, 'text')
    assert.equal(creation.path, 'new.js')
    assert.equal(creation.display, 'new.js')
    assert.equal(creation.before, false)
    assert.equal(creation.after, true)
    assert.equal(creation.coarse, false)
    assert.deepEqual(creation.hunks[0].lines, ['+const n = 1'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('diff returns the oversized marker and the coarse flag when text cannot be exact', async () => {
  const bigCwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const bigHost = fakeHost(bigCwd)
  const coarseCwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const coarseHost = fakeHost(coarseCwd)
  try {
    const big = join(bigCwd, 'big.txt')
    await writeFile(big, '0123456789abcdef\n', 'utf8')
    apply(bigHost.ctx, { maxFileBytes: 16 })
    bigHost.emit('session/event', bigHost.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const bigExec = { callId: 'big-1', agent: { session: bigHost.session } }
    await bigHost.emit('tools/pre-execute', bigExec, async () => ({}))
    await bigHost.handler('fs/edit-intent')({ path: big }, bigExec, async () => ({}))
    await writeFile(big, '0123456789abcdefX\n', 'utf8')
    bigHost.handler('session/event')(bigHost.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(bigHost.appended)
    const bigChanges = bigHost.provided.get('workspaceChanges')
    const bigSummary = bigChanges.summary('session-test', bigHost.appended[0].seq)
    assert.equal(bigSummary.files[0].oversized, true)
    assert.equal(bigSummary.files[0].added, 0)
    assert.equal(bigSummary.files[0].deleted, 0)
    assert.deepEqual(await bigChanges.diff('session-test', bigHost.appended[0].seq, 0), {
      kind: 'oversized',
      path: 'big.txt',
      display: 'big.txt',
    })

    const coarse = join(coarseCwd, 'coarse.txt')
    const before = Array.from({ length: 2001 }, (_, at) => `a${at}`).join('\n')
    const after = Array.from({ length: 2001 }, (_, at) => `b${at}`).join('\n')
    await writeFile(coarse, before, 'utf8')
    apply(coarseHost.ctx, undefined)
    coarseHost.emit('session/event', coarseHost.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const coarseExec = { callId: 'coarse-1', agent: { session: coarseHost.session } }
    await coarseHost.emit('tools/pre-execute', coarseExec, async () => ({}))
    await coarseHost.handler('fs/edit-intent')({ path: coarse }, coarseExec, async () => ({}))
    await writeFile(coarse, after, 'utf8')
    coarseHost.handler('session/event')(coarseHost.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(coarseHost.appended)
    const coarseChanges = coarseHost.provided.get('workspaceChanges')
    const diff = await coarseChanges.diff('session-test', coarseHost.appended[0].seq, 0)
    assert.equal(diff.kind, 'text')
    assert.equal(diff.path, 'coarse.txt')
    assert.equal(diff.display, 'coarse.txt')
    assert.equal(diff.before, true)
    assert.equal(diff.after, true)
    assert.equal(diff.coarse, true)
    assert.equal(diff.hunks.length, 1)
    assert.equal(diff.hunks[0].oldLines, 2001)
    assert.equal(diff.hunks[0].newLines, 2001)
    assert.equal(diff.hunks[0].lines.length, 4002)
  } finally {
    await bigHost.dispose()
    await coarseHost.dispose()
    await rm(bigCwd, { recursive: true, force: true })
    await rm(coarseCwd, { recursive: true, force: true })
  }
})

test('a file tool write inside an excluded build directory still lands on the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'dist'), { recursive: true })
    const built = join(cwd, 'dist', 'bundle.js')
    apply(host.ctx, { excludeDirs: ['dist'] })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'write-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/write-intent')({ path: built }, exec, async () => ({}))
    await writeFile(built, 'console.log(1)\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['dist/bundle.js'])
    assert.equal(summary.total, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file tool delete outside the workspace still lands on the card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const outside = join(tmpdir(), `turn-changes-outside-del-${Date.now().toString(36)}.txt`)
  const host = fakeHost(cwd)
  try {
    await writeFile(outside, 'a\nb\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'del-out', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/delete-intent')({ path: outside }, exec, async () => ({}))
    await unlink(outside)
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].display, displayFor(cwd, outside))
    assert.equal(summary.files[0].added, 0)
    assert.equal(summary.files[0].deleted, 2)
    const diff = await changes.diff('session-test', host.appended[0].seq, 0)
    assert.equal(diff.kind, 'text')
    assert.equal(diff.before, true)
    assert.equal(diff.after, false)
    assert.deepEqual(diff.hunks[0].lines, ['-a', '-b'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('a file intent whose chain throws releases its capture and rethrows', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const outside = join(tmpdir(), `turn-changes-refused-${Date.now().toString(36)}.md`)
  const host = fakeHost(cwd)
  try {
    await writeFile(outside, 'one\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))

    const exec = { callId: 'refused-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await assert.rejects(
      host.handler('fs/edit-intent')({ path: outside }, exec, async () => { throw new Error('denied') }),
      /denied/,
    )
    await writeFile(outside, 'one\ntwo\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(host.appended.length, 0, 'a refused intent reports no change')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('a file intent outside any recorded execution passes straight through', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const target = join(cwd, 'a.js')
    const calls = []
    for (const intent of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
      const anonymous = await host.handler(intent)({ path: target }, undefined, async () => {
        calls.push(`${intent}:anonymous`)
        return 'ok'
      })
      assert.equal(anonymous, 'ok')
      const unrecorded = { callId: `no-pre-${intent}`, agent: { session: host.session } }
      const result = await host.handler(intent)({ path: target }, unrecorded, async () => {
        calls.push(`${intent}:unrecorded`)
        return 'ok'
      })
      assert.equal(result, 'ok')
    }
    assert.equal(calls.length, 6)
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a failed shell result still checkpoints what the command wrote', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'failed.out')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'failed-shell', 'node gen.js --out failed.out')
    await writeFile(target, 'a\nb\n', 'utf8')
    await host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'failed-shell', isError: true, content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['failed.out'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a failed file-tool call sharing a path keeps the other call capture', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    const first = { callId: 'shared-1', agent: { session: host.session } }
    const second = { callId: 'shared-2', agent: { session: host.session } }
    await host.emit('tools/pre-execute', first, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, first, async () => ({}))
    await host.emit('tools/pre-execute', second, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, second, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'shared-1', isError: true, content: [] } },
    })
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 3,
      data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'shared-2', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a failed announcement warns and the next end-of-turn hook retries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const warnings = []
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.ctx.logger = { warn: message => warnings.push(message) }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'retry-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    const append = host.session.append
    let failures = 1
    host.session.append = (type, data) => {
      if (failures > 0) {
        failures -= 1
        throw new Error('disk full')
      }
      return append(type, data)
    }
    await host.emit('agent/turn-stopping', { agent: { session: host.session }, turn: 1 })
    assert.equal(host.appended.length, 0)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /disk full/)

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a foreign file tool claim after a capture drops the path and logs the trace', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  const traces = []
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.ctx.logger = { warn: () => {}, debug: message => traces.push(message) }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))

    const mine = { callId: 'mine-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', mine, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, mine, async () => ({}))
    await new Promise(resolve => setTimeout(resolve, 5))
    const theirs = { callId: 'theirs-1', agent: { session: other } }
    await host.emit('tools/pre-execute', theirs, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, theirs, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'the later file tool owns the change')
    assert.ok(
      traces.some(message => message.includes('a foreign file tool wrote after the capture')),
      traces.join('\n'),
    )
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a writing shell command between turns opens no checkpoint', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'out.txt')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 100))

    await shellCall(host, host.session, 'between-1', 'node gen.js --out out.txt')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'between-1')
    assert.equal(host.appended.length, 0)

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 60))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 2 }, seq: 4 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0, 'a command outside a turn claims nothing')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('nested string arguments are parsed as command text and a non-string tool name is ignored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const one = join(cwd, 'one.js')
    const two = join(cwd, 'two.js')
    const ignored = join(cwd, 'ignored.js')
    for (const path of [one, two, ignored]) await writeFile(path, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await host.emit('tools/execute', {
      callId: 'nested-1',
      name: 'bash',
      arguments: { jobs: [{ command: 'node gen.js --out one.js' }, { command: 'node gen.js --out two.js' }, 7, null, true] },
      agent: { session: host.session },
    }, async () => ({}))
    await host.emit('tools/execute', {
      callId: 'odd-1',
      name: 42,
      arguments: { command: 'node gen.js --out ignored.js' },
      agent: { session: host.session },
    }, async () => ({}))
    await writeFile(one, 'a\nb\n', 'utf8')
    await writeFile(two, 'a\nb\n', 'utf8')
    await writeFile(ignored, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'nested-1')
    await shellResult(host, host.session, 'odd-1')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display).sort(), ['one.js', 'two.js'])
    assert.equal(summary.total, 2)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a broad directory target loses to an overlapping writing command from another session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    const target = join(cwd, 'gen', 'a.js')
    await mkdir(join(cwd, 'gen'), { recursive: true })
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'exact-1', 'node gen.js --out gen/a.js')
    await shellCall(host, other, 'broad-1', 'rm -rf gen')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, other, 'broad-1')
    await shellResult(host, host.session, 'exact-1')
    host.emit('session/event', other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    await new Promise(resolve => setTimeout(resolve, 150))

    assert.equal(host.appendedOf.get('session-other').length, 0, 'the broad target yields to the overlap')
    const mine = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(mine.files.map(file => file.display), ['gen/a.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('disposing a session removes its open command windows', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    const target = join(cwd, 'gen', 'a.js')
    await mkdir(join(cwd, 'gen'), { recursive: true })
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    await shellCall(host, host.session, 'left-open', 'node gen.js --out gen/a.js')
    await host.emit('session/disposed', host.session)
    await shellCall(host, other, 'after-dispose', 'rm -rf gen')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, other, 'after-dispose')
    host.emit('session/event', other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appendedOf.get('session-other'))

    const summary = host.provided.get('workspaceChanges').summary('session-other', host.appendedOf.get('session-other')[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['gen/a.js'])
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the plugin disposer clears live summaries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'dispose-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    const seq = host.appended[0].seq
    assert.equal(changes.summary('session-test', seq).total, 1)

    for (const cleanup of host.effects) cleanup()
    assert.equal(changes.summary('session-test', seq), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a hung command older than the stale window no longer blocks a broad target', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    const target = join(cwd, 'gen', 'a.js')
    await mkdir(join(cwd, 'gen'), { recursive: true })
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The other session's command starts 31 minutes ago and never returns,
    // leaving a window past STALE_WINDOW_MS behind.
    const realNow = Date.now
    try {
      const past = realNow() - 31 * 60 * 1000
      Date.now = () => past
      await shellCall(host, other, 'hung-old', 'node gen.js --out gen/a.js')
    } finally {
      Date.now = realNow
    }

    await shellCall(host, host.session, 'broad', 'rm -rf gen')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'broad')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['gen/a.js'], 'a stale window does not count as an overlap')
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the command window cap evicts finished windows before an open one', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    const target = join(cwd, 'gen', 'a.js')
    await mkdir(join(cwd, 'gen'), { recursive: true })
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))

    // The oldest window belongs to the other session and stays open.
    await shellCall(host, other, 'open-old', 'node gen.js --out gen/a.js')
    // 200 finished commands push the table past SHELLS_KEPT.
    for (let at = 0; at < 200; at += 1) {
      const id = `done-${at}`
      await shellCall(host, host.session, id, 'node gen.js --out gen/a.js')
      await host.emit('session/event', host.session, {
        type: 'tool/result',
        time: Date.now(),
        seq: 10 + at,
        data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: id, content: [] } },
      })
    }

    await shellCall(host, host.session, 'broad', 'rm -rf gen')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'broad')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(host.appended.length, 0, 'the surviving open window still makes the broad target yield')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a turn past the capture byte cap keeps its paths and drops previews', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const MIB = 1024 * 1024
    const before = 'x'.repeat(MIB)
    const after = `y${'x'.repeat(MIB - 1)}`
    const files = Array.from({ length: 33 }, (_, at) => join(cwd, `f${String(at).padStart(2, '0')}.js`))
    for (const file of files) await writeFile(file, before, 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))
    for (let at = 0; at < files.length; at += 1) {
      const exec = { callId: `big-${at}`, agent: { session: host.session } }
      await host.emit('tools/pre-execute', exec, async () => ({}))
      await host.handler('fs/edit-intent')({ path: files[at] }, exec, async () => ({}))
      await writeFile(files[at], after, 'utf8')
      host.emit('session/event', host.session, {
        type: 'tool/result',
        time: Date.now(),
        seq: 2,
        data: { turn: 1, step: at + 1, message: { role: 'tool', toolCallId: exec.callId, content: [] } },
      })
    }
    await new Promise(resolve => setTimeout(resolve, 100))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)

    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 33)
    assert.equal(summary.added, 32)
    assert.equal(summary.deleted, 32)
    const first = summary.files.find(file => file.display === 'f00.js')
    assert.equal(first.added, 1)
    assert.equal(first.deleted, 1)
    const last = summary.files.find(file => file.display === 'f32.js')
    assert.equal(last.added, 0, 'the path past CAPTURE_BYTES is still listed with zero counts')
    assert.equal(last.deleted, 0)
    assert.equal(await changes.diff('session-test', host.appended[0].seq, 0), undefined, 'the turn past SIDES_BYTES keeps numbers but no previews')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the precise claim cap evicts the least recently written path first', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const other = host.addSession('session-other', cwd)
  try {
    apply(host.ctx, undefined)
    host.handler('session/event')(host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 1 })
    host.handler('session/event')(other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await shellCall(host, other, 'claims', 'node gen.js --out p0.txt --out p1.txt')

    // 50001 distinct paths from file-tool intents push the precise-owner table
    // past PRECISE_CAP while the command window is open.
    const pending = []
    for (let at = 0; at < 50001; at += 1) {
      const exec = { callId: `claim-${at}`, agent: { session: host.session } }
      host.handler('tools/pre-execute')(exec, async () => ({}))
      pending.push(host.handler('fs/edit-intent')({ path: join(cwd, `p${at}.txt`) }, exec, async () => ({})))
    }
    await Promise.all(pending)

    await writeFile(join(cwd, 'p0.txt'), 'a\n', 'utf8')
    await writeFile(join(cwd, 'p1.txt'), 'b\n', 'utf8')
    await shellResult(host, other, 'claims')
    host.handler('session/event')(other, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    const appended = host.appendedOf.get('session-other')
    await waitFor(appended)

    const summary = host.provided.get('workspaceChanges').summary('session-other', appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['p0.txt'], 'the evicted claim no longer blocks the command; the newer claim does')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('restored history past the summary cap drops the oldest entries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const events = Array.from({ length: 1001 }, (_, at) => ({
      type: 'workspace/changes',
      seq: at + 1,
      data: { turn: at + 1, cwd, files: [], total: 0, added: 0, deleted: 0 },
    }))
    const restored = { id: 'session-many', header: { cwd }, snapshotEvents: () => events }
    host.emit('session/created', restored)
    const changes = host.provided.get('workspaceChanges')
    assert.equal(changes.summary('session-many', 1), undefined, 'the oldest restored summary is evicted')
    assert.equal(changes.summary('session-many', 2).turn, 2)
    assert.equal(changes.summary('session-many', 1001).turn, 1001)
    host.emit('session/created', {
      id: 'session-many',
      header: { cwd },
      snapshotEvents: () => [{
        type: 'workspace/changes',
        seq: 2000,
        data: { turn: 1, cwd, files: [], total: 0, added: 0, deleted: 0 },
      }],
    })
    assert.equal(changes.summary('session-many', 2000), undefined, 'a duplicate session/created is ignored')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a thousand recorded turns keep only the newest summaries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'log.md')
    await writeFile(target, 'v0\n', 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    for (let turn = 1; turn <= 1001; turn += 1) {
      host.handler('session/event')(host.session, { type: 'turn/start', data: { turn }, seq: 10 + turn })
      const exec = { callId: `turn-${turn}`, agent: { session: host.session } }
      host.handler('tools/pre-execute')(exec, async () => ({}))
      await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
      await writeFile(target, `v${turn}\n`, 'utf8')
      host.handler('session/event')(host.session, { type: 'turn/end', data: { turn }, seq: 20 + turn })
      await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn })
    }
    assert.equal(host.appended.length, 1001)
    assert.equal(changes.summary('session-test', host.appended[0].seq), undefined, 'the oldest recorded summary is evicted')
    assert.equal(changes.summary('session-test', host.appended[1].seq).turn, 2)
    assert.equal(changes.summary('session-test', host.appended[1000].seq).turn, 1001)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a delegated session is not indexed and a session without a working directory records nothing', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const delegated = host.addSession('session-delegated', cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')

    delegated.header = { cwd, delegationDepth: 1, parentSession: 'session-test' }
    delegated.snapshotEvents = () => [{
      type: 'workspace/changes',
      seq: 5,
      data: { turn: 1, cwd, files: [], total: 0, added: 0, deleted: 0 },
    }]
    host.emit('session/created', delegated)
    assert.equal(changes.summary('session-delegated', 5), undefined, 'delegation depth alone marks a subagent')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', delegated, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    const exec = { callId: 'delegated-1', agent: { session: delegated } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js'])
    assert.equal(changes.summary('session-delegated', host.appended[0].seq), undefined, 'the delegated session keeps no summaries of its own')

    const homeless = { id: 'session-homeless', header: { cwd: '' } }
    host.handler('session/event')(homeless, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const anon = { callId: 'homeless-1', agent: { session: homeless } }
    await host.emit('tools/pre-execute', anon, async () => ({}))
    let passed = 0
    await host.handler('fs/edit-intent')({ path: target }, anon, async () => { passed += 1; return 'ok' })
    assert.equal(passed, 1, 'a session with no working directory records nothing and lets the intent through')
    assert.equal(changes.summary('session-homeless', 1), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the preview byte cap evicts the oldest turn sides before the newest', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const MIB = 1024 * 1024
    const files = Array.from({ length: 9 }, (_, at) => join(cwd, `big${at}.js`))
    for (const file of files) await writeFile(file, 'x'.repeat(MIB), 'utf8')
    apply(host.ctx, undefined)
    const changes = host.provided.get('workspaceChanges')
    for (let turn = 1; turn <= 2; turn += 1) {
      host.handler('session/event')(host.session, { type: 'turn/start', data: { turn }, seq: turn * 10 })
      const after = `${turn}${'y'.repeat(MIB - 1)}`
      for (let at = 0; at < files.length; at += 1) {
        const exec = { callId: `big-${turn}-${at}`, agent: { session: host.session } }
        await host.emit('tools/pre-execute', exec, async () => ({}))
        await host.handler('fs/edit-intent')({ path: files[at] }, exec, async () => ({}))
        await writeFile(files[at], after, 'utf8')
        host.handler('session/event')(host.session, {
          type: 'tool/result',
          time: Date.now(),
          seq: turn * 10 + at + 1,
          data: { turn, step: at + 1, message: { role: 'tool', toolCallId: exec.callId, content: [] } },
        })
      }
      host.handler('session/event')(host.session, { type: 'turn/end', data: { turn }, seq: turn * 10 + 9 })
      await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn })
    }
    assert.equal(host.appended.length, 2)
    assert.equal(changes.summary('session-test', host.appended[0].seq).total, 9)
    assert.equal(await changes.diff('session-test', host.appended[0].seq, 0), undefined, 'each turn fits the preview cap but the oldest sides are evicted')
    const kept = await changes.diff('session-test', host.appended[1].seq, 0)
    assert.equal(kept.kind, 'text')
    assert.ok(kept.hunks.length > 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('unsupported before and after sides are skipped without announcing a card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const folder = join(cwd, 'folder')
    const target = join(cwd, 'swap.js')
    await mkdir(folder)
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.handler('session/event')(host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })

    const dirExec = { callId: 'dir-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', dirExec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: folder }, dirExec, async () => ({}))

    const swapExec = { callId: 'swap-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', swapExec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, swapExec, async () => ({}))
    await rm(target)
    await mkdir(target)

    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 1 })
    assert.equal(host.appended.length, 0, 'directory sides never become a summary')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('overlap detection compares nested checkpoint roots in both directions', async () => {
  for (const mainIsChild of [false, true]) {
    const parent = await mkdtemp(join(tmpdir(), 'turn-changes-'))
    const child = join(parent, 'sub')
    const host = fakeHost(mainIsChild ? child : parent)
    const other = host.addSession('session-other', mainIsChild ? parent : child)
    try {
      const target = join(child, 'gen', 'a.js')
      await mkdir(join(child, 'gen'), { recursive: true })
      await writeFile(target, 'a\n', 'utf8')
      apply(host.ctx, undefined)
      host.handler('session/event')(host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
      host.handler('session/event')(other, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
      await new Promise(resolve => setTimeout(resolve, 80))

      const exact = mainIsChild ? host.session : other
      const broad = mainIsChild ? other : host.session
      const exactId = String(exact.id)
      const broadId = String(broad.id)
      const exactCommand = 'node gen.js --out gen/a.js'
      const broadCommand = 'rm -rf sub'
      await shellCall(host, exact, 'exact', exactCommand)
      await shellCall(host, broad, 'broad', broadCommand)
      await writeFile(target, 'a\nb\n', 'utf8')
      await shellResult(host, broad, 'broad')
      await shellResult(host, exact, 'exact')
      host.handler('session/event')(exact, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
      host.handler('session/event')(broad, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
      await waitFor(host.appendedOf.get(exactId))
      await new Promise(resolve => setTimeout(resolve, 120))

      const summary = host.provided.get('workspaceChanges').summary(exactId, host.appendedOf.get(exactId)[0].seq)
      assert.deepEqual(summary.files.map(file => file.display), ['gen/a.js'])
      assert.equal(summary.files[0].added, 1)
      assert.equal(host.appendedOf.get(broadId).length, 0, 'the broad target yields across nested roots')
    } finally {
      await host.dispose()
      await rm(parent, { recursive: true, force: true })
    }
  }
})

test('a root file kept stat-only by the content budget lists as unknown with no diff', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'a.js')
    await writeFile(target, 'a\nb\nc\n', 'utf8')
    // A root's own file is considered one by one and left stat-only when it
    // exceeds the whole content budget; no subtree is marked skipped.
    apply(host.ctx, { budgetBytes: 4 })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await shellCall(host, host.session, 'call-1', 'node gen.js --out a.js')
    await writeFile(target, 'a\nb\nc\nd\n', 'utf8')
    await shellResult(host, host.session, 'call-1')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await waitFor(host.appended)

    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['a.js'])
    assert.equal(summary.files[0].added, 0)
    assert.equal(summary.files[0].deleted, 0)
    assert.equal(await changes.diff('session-test', host.appended[0].seq, 0), undefined, 'a stat-only before side has no preview')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a shell result without a numeric timestamp checkpoints and duplicate turn ends are ignored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'out.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await shellCall(host, host.session, 'call-1', 'node gen.js --out out.md')
    await writeFile(target, 'a\nb\n', 'utf8')
    // No `time` on the result event: the checkpoint falls back to the moment it runs.
    await host.emit('session/event', host.session, {
      type: 'tool/result',
      seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 1 })
    // A turn end after the turn has been recorded is a no-op.
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(host.appended.length, 1)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a failed file tool after a shell capture leaves the shell capture intact', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'shared.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    await shellCall(host, host.session, 'call-1', 'node gen.js --out shared.js')
    await writeFile(target, 'a\nb\n', 'utf8')
    await shellResult(host, host.session, 'call-1')

    // The shell checkpoint owns the path now. A later file tool that claims the
    // path and then fails must not erase that capture or the shell's owner.
    const exec = { callId: 'edit-late', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'edit-late', isError: true, content: [] } },
    })
    // An error result for a call that never captured anything is a no-op.
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 3,
      data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'missing-call', isError: true, content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await waitFor(host.appended)

    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['shared.js'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a restored session ignores non-summary events and rejects empty required fields', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const valid = {
      turn: 1,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0 }],
    }
    host.emit('session/created', {
      id: 'session-filter',
      header: { cwd },
      snapshotEvents: () => [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'workspace/changes', seq: 2, data: valid },
        { type: 'workspace/changes', seq: 3, data: { ...valid, turn: 0 } },
        { type: 'workspace/changes', seq: 4, data: { ...valid, cwd: '' } },
        { type: 'workspace/changes', seq: 5, data: { ...valid, files: [{ ...valid.files[0], display: '' }] } },
      ],
    })
    const changes = host.provided.get('workspaceChanges')
    assert.deepEqual(changes.summary('session-filter', 2), valid)
    for (const seq of [1, 3, 4, 5]) {
      assert.equal(changes.summary('session-filter', seq), undefined, `event ${seq} must not be indexed`)
    }
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('simultaneous turn stopping and turn end announce the summary once', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'out.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.handler('session/event')(host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.handler('session/event')(host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'edit-1', isError: false, content: [] } },
    })
    // Both closing hooks fire in the same tick: the second call must wait on
    // the announcement already in flight instead of recording the turn twice.
    const stopping = host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 1 })
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await stopping
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a shell capture whose after snapshot is over budget is dropped when changed after the window', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const traces = []
  try {
    const target = join(cwd, 'big.txt')
    const big = 32 * 1024 * 1024 + 1
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, { maxFileBytes: big + 1024 })
    host.ctx.logger = { warn: () => {}, debug: message => traces.push(message) }
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))
    await shellCall(host, host.session, 'big-1', 'node gen.js --out big.txt')
    await writeFile(target, 'a'.repeat(big), 'utf8')
    await shellResult(host, host.session, 'big-1')
    // The after side exceeds the whole capture budget, so no snapshot is kept
    // for the record step. An outside write after the command window ends must
    // make the fallback read drop the path instead of attributing that write.
    await new Promise(resolve => setTimeout(resolve, 2200))
    await appendFile(target, 'b')
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    for (let waited = 0; waited < 100; waited++) {
      if (traces.some(message => message.includes('changed after the command window'))) break
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    assert.equal(host.appended.length, 0, 'the later write is not attributed to the command')
    assert.ok(
      traces.some(message => message.includes('changed after the command window')),
      traces.join('\n'),
    )
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('successful tool results for unknown calls or after the turn ends are ignored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  const rejected = []
  const onRejection = reason => rejected.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const target = join(cwd, 'out.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    // A success result for a call that never captured anything is a no-op.
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'unknown-call', isError: false, content: [] } },
    })
    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    host.handler('session/event')(host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await waitFor(host.appended)
    // A late success result after the turn has ended must not touch a closed turn.
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 4,
      data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'edit-1', isError: false, content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
    assert.deepEqual(rejected, [])
  } finally {
    process.off('unhandledRejection', onRejection)
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('turn stopping for another turn or an untracked session does not announce', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'out.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'edit-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, exec, async () => ({}))
    await writeFile(target, 'a\nb\n', 'utf8')
    // A turn-stopping event for a different turn and one for an untracked
    // session must not close the active turn.
    await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 2 })
    await host.handler('agent/turn-stopping')({ agent: { session: { id: 'ghost', header: { cwd } } }, turn: 1 })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(host.appended.length, 0, 'only the active turn may be recorded')
    await host.handler('agent/turn-stopping')({ agent: { session: host.session }, turn: 1 })
    assert.equal(host.appended.length, 1)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.deepEqual(summary.files.map(file => file.display), ['out.md'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a restored session with no valid summaries does not block a later restore', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const valid = {
      turn: 1,
      cwd,
      total: 1,
      added: 1,
      deleted: 0,
      files: [{ path: 'a.js', display: 'a.js', added: 1, deleted: 0 }],
    }
    host.emit('session/created', {
      id: 'session-retry',
      header: { cwd },
      snapshotEvents: () => [{ type: 'turn/start', seq: 1, data: { turn: 1 } }],
    })
    const changes = host.provided.get('workspaceChanges')
    assert.equal(changes.summary('session-retry', 1), undefined)
    // A snapshot with nothing restorable must leave the session unindexed so a
    // later creation with the same id can still restore its summaries.
    host.emit('session/created', {
      id: 'session-retry',
      header: { cwd },
      snapshotEvents: () => [{ type: 'workspace/changes', seq: 2, data: valid }],
    })
    assert.deepEqual(changes.summary('session-retry', 2), valid)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('tool results and turn ends for an untracked session are ignored', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    const stray = host.addSession('session-stray', cwd)
    const messages = [
      { role: 'tool', toolCallId: 'shell-1', isError: false, content: [] },
      { role: 'tool', toolCallId: 'shell-2', isError: true, content: [] },
    ]
    for (const [at, message] of messages.entries()) {
      host.emit('session/event', stray, {
        type: 'tool/result', time: Date.now(), seq: at + 1,
        data: { turn: 1, step: at + 1, message },
      })
    }
    host.emit('session/event', stray, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(host.appended.length, 0)
    assert.equal(host.appendedOf.get('session-stray')?.length ?? 0, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file intent after the turn ends captures nothing and the next turn records only its own write', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'twice.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const late = { callId: 'late-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', late, async () => ({}))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    await new Promise(resolve => setTimeout(resolve, 80))

    let passed = 0
    await host.handler('fs/edit-intent')({ path: target }, late, async () => {
      passed += 1
      return 'ok'
    })
    assert.equal(passed, 1, 'an intent after the turn ended still reaches the write')
    await writeFile(target, 'late\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 3,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'late-1', content: [] } },
    })
    host.handler('session/event')(host.session, { type: 'message', data: {}, seq: 4 })
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(host.appended.length, 0, 'no capture or card belongs to the closed turn')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 2 }, seq: 5 })
    await new Promise(resolve => setTimeout(resolve, 60))
    const fresh = { callId: 'fresh-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', fresh, async () => ({}))
    await host.handler('fs/edit-intent')({ path: target }, fresh, async () => ({}))
    await writeFile(target, 'late\nnext\n', 'utf8')
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 6,
      data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'fresh-1', content: [] } },
    })
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 2 }, seq: 7 })
    await waitFor(host.appended)

    const changes = host.provided.get('workspaceChanges')
    const summary = changes.summary('session-test', host.appended[0].seq)
    assert.equal(summary.turn, 2)
    assert.deepEqual(summary.files.map(file => file.display), ['twice.js'])
    assert.equal(summary.files[0].added, 1)
    assert.equal(await changes.diff('session-test', host.appended[0].seq, 9), undefined, 'an out-of-range index has no diff')
    assert.equal(await changes.diff('session-unknown', host.appended[0].seq, 0), undefined, 'an unknown session has no diff')
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a named shell target whose change time falls outside the command window is not claimed', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'late.md')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))
    await shellCall(host, host.session, 'late-shell', 'node gen.js --out late.md')
    await new Promise(resolve => setTimeout(resolve, 2200))
    await writeFile(target, 'a\nb\n', 'utf8')
    // A result timestamp in the past clamps the window end to the command start,
    // so the write's change time is past the window even though the path is named.
    await host.emit('session/event', host.session, {
      type: 'tool/result', time: 1, seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'late-shell', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 250))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a path that cannot be opened is treated as an unknown side and dropped without a card', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const exec = { callId: 'bad-1', agent: { session: host.session } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    let passed = 0
    await host.handler('fs/edit-intent')({ path: join(cwd, 'bad\u0000name') }, exec, async () => {
      passed += 1
      return 'ok'
    })
    assert.equal(passed, 1)
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'bad-1', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 80))
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 3 })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('lifecycle and dispatch guards tolerate untracked, cwd-less, and non-shell inputs', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    let passed = 0
    await host.emit('tools/execute', {
      callId: 'no-turn', name: 'bash', arguments: { command: 'node gen.js' },
      agent: { session: host.session },
    }, async () => {
      passed += 1
      return 'ok'
    })
    host.emit('session/created', { id: 'session-bare', header: { cwd } })
    host.handler('session/event')({ id: 'session-numeric', header: { cwd: 42 } }, {
      type: 'turn/start', data: { turn: 1 }, seq: 1,
    })
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await host.emit('tools/execute', {
      callId: 'read-1', name: 'read_file', arguments: {},
      agent: { session: host.session },
    }, async () => {
      passed += 1
      return 'ok'
    })
    const disposed = host.handler('session/disposed')
    await disposed({ id: 'session-ghost', header: {} })
    await disposed({ id: 'session-idle', header: { cwd } })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(passed, 2)
    assert.equal(host.appended.length, 0)
    assert.equal(host.provided.get('workspaceChanges').summary('session-bare', 1), undefined)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('concurrent file intents for one path capture the before side once', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'same.js')
    await writeFile(target, 'a\n', 'utf8')
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    const first = { callId: 'same-1', agent: { session: host.session } }
    const second = { callId: 'same-2', agent: { session: host.session } }
    await host.emit('tools/pre-execute', first, async () => ({}))
    await host.emit('tools/pre-execute', second, async () => ({}))
    const pending = [
      host.handler('fs/edit-intent')({ path: target }, first, async () => ({})),
      host.handler('fs/edit-intent')({ path: target }, second, async () => ({})),
    ]
    await Promise.all(pending)
    await writeFile(target, 'a\nb\n', 'utf8')
    for (const [at, exec] of [first, second].entries()) {
      host.emit('session/event', host.session, {
        type: 'tool/result', time: Date.now(), seq: 2 + at,
        data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: exec.callId, content: [] } },
      })
    }
    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 4 })
    await waitFor(host.appended)
    const summary = host.provided.get('workspaceChanges').summary('session-test', host.appended[0].seq)
    assert.equal(summary.total, 1)
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an evicted open shell window still checkpoints without a window entry', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'turn-changes-'))
  const host = fakeHost(cwd)
  try {
    apply(host.ctx, undefined)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 60))
    for (let at = 0; at <= 200; at += 1) {
      await shellCall(host, host.session, `open-${at}`, 'node gen.js')
    }
    // 201 open windows push the oldest open window out of SHELLS_KEPT.
    await host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'open-0', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(host.appended.length, 0)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
