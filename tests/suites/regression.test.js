/**
 * Regression suite for concurrent-writer isolation and the write-hint boundary.
 *
 * One session wrote 3 files while a sibling session was batch-writing 22 files
 * in the same interval. These tests replay that shape: a read-only session
 * must list only its own file-tool writes, and a batch-writing session must
 * list exactly its own batch.
 */
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { apply, name, hasWriter, WRITE_HINT } from '../../lib/index.js'
import { locate } from '../../lib/paths.js'

/** Read-only commands exercising the write-hint classifier. */
const READ_ONLY = [
  'cd /tmp/project && sed -n \'1,20p\' docs/guide.md; echo "=== entries ==="',
  'cd /tmp/project && wc -l < docs/guide.md; echo done',
  'cd /tmp/project && grep -rnE "(class|function)\\s+_[A-Za-z]" --include=*.js packages/',
  'cd /tmp/project && for n in _Worker _Scheduler; do grep -l "$n" -r packages/; done',
  'cd /tmp/project && sed -n \'12p\' notes/plan.md | cut -c1-1200',
  'cd /tmp/project && sed -n \'26p\' notes/plan.md | awk -F"|" \'{print $2}\'',
  'cd /tmp/project && sed -n \'1,10p\' lib/entities.ts',
  'cd /tmp/project && echo "=== target_value 分布 ===" && grep -rn "target_value" --include=*.js',
  'grep -rn "=>" src',
  'sed -n \'1,5p\' "docs/a>b.md"',
  'npm ls',
  'npm view react version',
  'git status --short',
  'git log --oneline -5',
  'prettier --check src',
  'eslint src',
  'black --check tools/',
  'dprint check',
]

/** Commands that do write, from the same session history. */
const WRITES = [
  'cat > /tmp/audit-tmp/toc.js <<\'EOF\'',
  'sed -i \'s/a/b/\' packages/x.js',
  'rm doomed.js',
  'node generate.js',
  'npm run build',
  'mkdir -p /tmp/audit-tmp && cd /tmp/project',
  'cp a.js b.js',
  'echo "hi" >> notes.md',
  'tee out.txt',
  'python tools/gen.py',
  './scripts/run.sh start',
  'name=value > config.env',
  'Set-Content -Path x.txt -Value y',
  'git checkout -- packages/',
  'bash -c "echo x > y"',
  'sh build.sh',
  'wsl.exe -e bash -lc "make"',
  'make build',
  'git pull',
  'pip install -r requirements.txt',
  'curl -o out.zip https://example.com/x',
  'yarn',
  'python -c "import os; os.remove(\'x\')"',
  'prettier --write packages/',
  'eslint --fix src',
  'black tools/',
  'gofmt -w main.go',
  'dprint fmt',
  'git restore packages/x.js',
  'robocopy src dest /MIR',
  'tar -czf out.tgz src',
  'zip -r out.zip src',
  '7z a out.7z src',
]

test('the write hint never calls a read-only command a writer', () => {
  for (const command of READ_ONLY) {
    assert.equal(hasWriter(command), false, `read-only command flagged: ${command}`)
  }
})

test('the write hint names every writer form in the history', () => {
  for (const command of WRITES) {
    assert.equal(hasWriter(command), true, `writer not flagged: ${command}`)
  }
})

test('hasWriter honours redirects:false for code bodies and still catches writers', () => {
  assert.equal(hasWriter('if (a > b) {}', { redirects: false }), false)
  assert.equal(hasWriter('cat > out.txt', { redirects: false }), false)
  assert.equal(hasWriter('cat > out.txt'), true)
  assert.equal(hasWriter('rm a.js', { redirects: false }), true)
})

test('hasWriter covers fd redirects, in-place flags, compound commands, and quoted text', () => {
  for (const command of [
    'echo hi 2>err.log',
    'sed --in-place \'s/a/b/\' x.js',
    'clang-format -i x.cpp',
    'npm ls && rm x.js',
    'npm config set registry https://example.com',
  ]) {
    assert.equal(hasWriter(command), true, `writer not flagged: ${command}`)
  }
  for (const command of [
    'grep "node" src',
    'echo "rm x"',
    'npm config get registry',
    'dprint fmt --check src',
  ]) {
    assert.equal(hasWriter(command), false, `read-only flagged: ${command}`)
  }
})

test('the write hint agrees with the target extractor on apostrophes and escaped redirects', () => {
  assert.equal(hasWriter("echo don't > f.txt"), true)
  assert.equal(hasWriter('echo hi \\> out.txt'), false)
  assert.equal(hasWriter('grep ">" notes.txt'), false)
})

/**
 * Minimal fake host for the concurrency replay.
 * @param {string} cwd - working directory.
 */
function fakeHost(cwd) {
  const listeners = new Map()
  const provided = new Map()
  const sessions = new Map()
  const appendedOf = new Map()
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
  const main = makeSession('session-read-only', cwd)
  const ctx = {
    fs: { processPath: target => target.path },
    sessions: { get: id => sessions.get(String(id)) },
    provide(service, value) { provided.set(service, value) },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect(factory) { return factory() },
  }
  return {
    ctx,
    session: main,
    appended: appendedOf.get('session-read-only'),
    appendedOf,
    provided,
    addSession: makeSession,
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      return list.reduceRight((next, handler) => () => handler(...args, next), async () => undefined)()
    },
    async dispose() {
      for (const session of sessions.values()) {
        for (const handler of listeners.get('session/disposed') ?? []) await handler(session)
      }
    },
    handler(event) {
      const list = listeners.get(event) ?? []
      assert.ok(list.length > 0, `no listener for ${event}`)
      return list[0]
    },
  }
}

test('a subagent shell command reports into the delegating turn', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'regress-'))
  const host = fakeHost(cwd)
  try {
    const target = join(cwd, 'delegated.sh.out')
    await writeFile(target, 'before\n', 'utf8')
    apply(host.ctx, undefined)

    const child = {
      id: 'session-child',
      header: { cwd, origin: 'subagent', parentSession: 'session-read-only', delegationDepth: 1 },
      append() { throw new Error('a subagent session must not record its own summary') },
    }
    const parentGet = host.ctx.sessions.get
    host.ctx.sessions.get = id => (id === 'session-child' ? child : parentGet(id))

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 100))

    // The delegated work runs a shell that writes.
    await host.emit('tools/execute', {
      callId: 'child-1', name: 'bash', arguments: { command: 'node child-gen.js --out delegated.sh.out' }, agent: { session: child },
    }, async () => ({}))
    await writeFile(target, 'before\nafter\n', 'utf8')
    host.emit('session/event', child, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'child-1', content: [] } },
    })
    await new Promise(resolve => setTimeout(resolve, 300))

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    for (let attempt = 0; attempt < 100 && host.appended.length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const summary = host.provided.get('workspaceChanges').summary('session-read-only', host.appended[0].seq)
    assert.deepEqual(summary.files.map(f => f.display), ['delegated.sh.out'])
    assert.equal(summary.files[0].added, 1)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the write hint covers every command family, API, open mode, and redirect spelling', () => {
  assert.ok(WRITE_HINT instanceof RegExp)
  for (const command of [
    './script.sh',
    'bash -lc "echo x > y"',
    'sh build.sh',
    'node gen.js',
    'python3.12 tools/gen.py',
    'pwsh Get-ChildItem',
    'git apply fix.patch', 'git checkout main', 'git reset --hard', 'git clean -fd',
    'git mv a b', 'git rm a', 'git restore a', 'git pull', 'git merge x', 'git rebase main',
    'git stash', 'git switch dev', 'git cherry-pick abc', 'git am patch',
    'Set-Content -Path x -Value y', 'Add-Content x y', 'Out-File x', 'New-Item x',
    'Copy-Item a b', 'Move-Item a b', 'Remove-Item a', 'Rename-Item a b',
    'Export-Csv x', 'Export-Clixml x', 'Expand-Archive a b',
    'make', 'cmake -S .', 'ninja', 'gradle build', 'mvn package', 'msbuild x',
    'dotnet build', 'cargo build', 'bun install', 'deno run x', 'ruby x.rb',
    'php x.php', 'perl x.pl', 'Rscript x.R',
    'go build ./...', 'go install ./...', 'go run .', 'go generate ./...', 'go test ./...',
    'pip install x', 'uv sync', 'conda create -n x', 'poetry add x',
    'composer install', 'gem update',
    'curl -o out.zip https://x', 'curl -O https://x/y', 'wget https://x/y',
    'tar -czf out.tgz src', 'unzip a.zip', 'zip -r out.zip src', '7z a out.7z src',
    'robocopy a b', 'xcopy a b', 'del a', 'erase a', 'rmdir a', 'move a b',
    'writeFile("x")', 'appendFile("x")', 'createWriteStream("x")', 'copyFile("a","b")',
    'renameSync("a","b")', 'unlinkSync("x")', 'rmSync("x")', 'mkdirSync("x")',
    'os.remove("x")', 'shutil.rmtree("x")', '.to_csv("x")', '.to_excel("x")',
    '.to_parquet("x")', 'savefig("x")', 'model.save("x")', 'writeTextFile("x")',
    'Bun.write("x", y)', 'open("x", "w")', 'open("x", "a")', 'open("x", "x")',
  ]) {
    assert.equal(hasWriter(command), true, `writer not flagged: ${command}`)
  }
  for (const command of [
    '',
    'grep "=>" src',
    "echo 'rm x'",
    'echo "node" src',
    'open("x", "r")',
    'open("x", "r+")',
    'clang-format src.cpp',
    'npm ls', 'pnpm list', 'yarn view react', 'npm outdated', 'npm help',
    'npm --version', 'npm -v', 'npm config get registry', 'npm config list', 'npm config ls',
    'dprint fmt --check src', 'prettier --check src', 'eslint src', 'rustfmt --check a.rs',
  ]) {
    assert.equal(hasWriter(command), false, `read-only command flagged: ${command}`)
  }
  for (const command of [
    'echo hi > a.txt', 'echo hi >> a.txt', 'echo hi 2> err.txt', 'echo hi >| a.txt',
    'echo hi &> all.txt', 'sed -i s/a/b/ x.js', 'clang-format -i x.cpp',
    'clang-format --in-place x.cpp', 'dprint fmt src', 'dprint format src',
  ]) {
    assert.equal(hasWriter(command), true, `redirect or formatter not flagged: ${command}`)
  }
  for (const value of [undefined, null, 7, {}]) {
    assert.equal(hasWriter(value), false, `non-string ${String(value)} is not a writer`)
  }
  assert.equal(hasWriter('echo hi > a.txt', { redirects: false }), false)
  assert.equal(hasWriter('sed -i s/a/b/ x.js', { redirects: false }), true)
})

test('a sibling checkout never appears on this card', async () => {
  const base = await mkdtemp(join(tmpdir(), 'regress-'))
  const cwdA = join(base, 'repo-a', 'app')
  const cwdB = join(base, 'repo-b', 'app')
  const host = fakeHost(cwdA)
  try {
    await mkdir(join(base, 'repo-a', '.git'), { recursive: true })
    await mkdir(cwdA, { recursive: true })
    await mkdir(join(base, 'repo-b', '.git'), { recursive: true })
    await mkdir(cwdB, { recursive: true })
    const foreign = join(base, 'repo-b', 'b.js')
    await writeFile(foreign, 'export const b = 1\n', 'utf8')

    apply(host.ctx, undefined)
    const sibling = host.addSession('session-sibling', cwdB)
    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', sibling, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 120))

    // This session runs a write-capable shell in its own checkout.
    await host.emit('tools/execute', {
      callId: 'a-1', name: 'bash', arguments: { command: 'node build.js' }, agent: { session: host.session },
    }, async () => ({}))
    // The sibling writes inside its own checkout.
    const exec = { agent: { session: sibling } }
    await host.emit('tools/pre-execute', exec, async () => ({}))
    await host.handler('fs/edit-intent')({ path: foreign }, exec, async () => ({}))
    await writeFile(foreign, 'export const b = 2\n', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 300))
    host.emit('session/event', host.session, {
      type: 'tool/result', time: Date.now(), seq: 2,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'a-1', content: [] } },
    })

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', sibling, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    for (let attempt = 0; attempt < 100 && host.appendedOf.get('session-sibling').length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 150))

    // The sibling's own file tool wrote it; this session's card stays empty.
    assert.equal(host.appended.length, 0, 'another checkout\'s write belongs to its own session')
    const theirs = host.provided.get('workspaceChanges').summary('session-sibling', host.appendedOf.get('session-sibling')[0].seq)
    assert.deepEqual(
      theirs.files.map(f => f.display),
      [locate(realpathSync.native(cwdB), foreign, realpathSync.native(homedir())).display],
    )
  } finally {
    await host.dispose()
    await rm(base, { recursive: true, force: true })
  }
})

test('the concurrent-writer incident does not repeat: 3 versus 20 stays 3 versus 22', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'regress-'))
  const host = fakeHost(cwd)
  try {
    await mkdir(join(cwd, 'generated'), { recursive: true })
    apply(host.ctx, undefined)

    // The batch-writing sibling: 22 file-tool writes.
    const batch = host.addSession('session-batch', cwd)
    const batchFiles = Array.from({ length: 22 }, (_, i) => join(cwd, 'generated', `g${i}.md`))
    for (const path of batchFiles) await writeFile(path, 'old\n', 'utf8')

    // The session under test: three of its own edits and a read-only shell.
    const mine = [join(cwd, 'generated', 'a.md'), join(cwd, 'generated', 'b.md'), join(cwd, 'generated', 'c.md')]
    for (const path of mine) await writeFile(path, 'old\n', 'utf8')

    host.emit('session/event', host.session, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    host.emit('session/event', batch, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    await new Promise(resolve => setTimeout(resolve, 100))

    // Read-only shell commands for the session under test: no checkpoint.
    for (let i = 0; i < READ_ONLY.length; i++) {
      await host.emit('tools/execute', {
        callId: `ro-${i}`, name: 'win_bash', arguments: { command: READ_ONLY[i] }, agent: { session: host.session },
      }, async () => ({}))
    }
    // Its own three edits, through the file-tool intents (exact ownership).
    for (const path of mine) {
      const exec = { agent: { session: host.session } }
      await host.emit('tools/pre-execute', exec, async () => ({}))
      await host.handler('fs/edit-intent')({ path }, exec, async () => ({}))
      await writeFile(path, 'mine\n', 'utf8')
    }
    // The sibling batch-writes all 22 files while the read-only commands run.
    for (const path of batchFiles) {
      const exec = { agent: { session: batch } }
      await host.emit('tools/pre-execute', exec, async () => ({}))
      await host.handler('fs/write-intent')({ path }, exec, async () => ({}))
      await writeFile(path, 'batch\n', 'utf8')
    }
    for (let i = 0; i < READ_ONLY.length; i++) {
      host.emit('session/event', host.session, {
        type: 'tool/result', time: Date.now(), seq: 2,
        data: { turn: 1, step: i + 1, message: { role: 'tool', toolCallId: `ro-${i}`, content: [] } },
      })
    }
    await new Promise(resolve => setTimeout(resolve, 300))

    host.emit('session/event', host.session, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    host.emit('session/event', batch, { type: 'turn/end', data: { turn: 1 }, seq: 2 })
    for (let attempt = 0; attempt < 100 && host.appended.length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    for (let attempt = 0; attempt < 100 && host.appendedOf.get('session-batch').length === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const changes = host.provided.get('workspaceChanges')
    const mineSummary = changes.summary('session-read-only', host.appended[0].seq)
    const batchSummary = changes.summary('session-batch', host.appendedOf.get('session-batch')[0].seq)
    assert.equal(mineSummary.total, 3, `the read-only session lists its own three, got ${mineSummary.total}`)
    assert.deepEqual(mineSummary.files.map(f => f.display).sort(), ['generated/a.md', 'generated/b.md', 'generated/c.md'])
    assert.equal(batchSummary.total, 22, `the batch session lists its 22, got ${batchSummary.total}`)
  } finally {
    await host.dispose()
    await rm(cwd, { recursive: true, force: true })
  }
})
