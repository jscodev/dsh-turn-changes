/**
 * Unit tests for the baseline: budget degradation, reconciliation, and root
 * cleanup.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Baseline } from '../../lib/baseline.js'
import { captureText, sideCost, sameSide } from '../../lib/capture.js'

test('the budget degrades a directory to stat-only entries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    await mkdir(join(cwd, 'fat'), { recursive: true })
    await mkdir(join(cwd, 'lean'), { recursive: true })
    await writeFile(join(cwd, 'fat', 'big.js'), 'x'.repeat(600), 'utf8')
    await writeFile(join(cwd, 'lean', 'small.js'), 'const ok = 1\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 400)
    await baseline.scan(cwd)

    assert.ok(baseline.stats.has(join(cwd, 'fat', 'big.js')), 'stat still records the over-budget file')
    assert.equal(baseline.contents.has(join(cwd, 'fat', 'big.js')), false, 'no content past the budget')
    assert.ok(baseline.contents.has(join(cwd, 'lean', 'small.js')), 'a lean file keeps its content')
    assert.equal(baseline.bytes, (await stat(join(cwd, 'lean', 'small.js'))).size, 'only cached bytes count')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a root made only of files still allows attribution past the budget', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    // No subdirectories: the tree's root is also a leaf. Marking it skipped
    // whole would silence every shell write in the workspace.
    const files = [0, 1, 2].map(index => join(cwd, `flat${index}.js`))
    for (const path of files) await writeFile(path, 'x'.repeat(300), 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 400)
    await baseline.scan(cwd)

    for (const path of files) {
      assert.equal(baseline.allows(path), true, 'the workspace itself is never skipped')
    }
    assert.ok(baseline.contents.size > 0, 'its files are still cached up to the budget')
    assert.ok(baseline.bytes <= 400, 'the budget still holds')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('dependency trees and git metadata are never scanned', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    await mkdir(join(cwd, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(cwd, '.git'), { recursive: true })
    await mkdir(join(cwd, 'src'), { recursive: true })
    await writeFile(join(cwd, 'node_modules', 'pkg', 'index.js'), 'x\n', 'utf8')
    await writeFile(join(cwd, '.git', 'config'), 'x\n', 'utf8')
    await writeFile(join(cwd, 'src', 'ok.js'), 'const ok = 1\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 400)
    await baseline.scan(cwd)

    assert.equal(baseline.stats.has(join(cwd, 'node_modules', 'pkg', 'index.js')), false)
    assert.equal(baseline.stats.has(join(cwd, '.git', 'config')), false)
    assert.equal(baseline.stats.has(join(cwd, 'src', 'ok.js')), true)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('reconciliation reports changed, added, and removed paths', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const keep = join(cwd, 'keep.js')
    const grow = join(cwd, 'grow.js')
    const gone = join(cwd, 'gone.js')
    await writeFile(keep, 'const k = 1\n', 'utf8')
    await writeFile(grow, 'const g = 1\n', 'utf8')
    await writeFile(gone, 'const d = 1\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024)
    await baseline.scan(cwd)

    await writeFile(grow, 'const g = 1\nconst g2 = 2\n', 'utf8')
    await writeFile(join(cwd, 'fresh.js'), 'const f = 1\n', 'utf8')
    await rm(gone)

    const report = await baseline.reconcile(cwd)
    assert.deepEqual(report.changed, [grow])
    assert.deepEqual(report.added, [join(cwd, 'fresh.js')])
    assert.deepEqual(report.removed, [gone])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('refresh keeps the cache at the last confirmed state', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const target = join(cwd, 'state.js')
    await writeFile(target, 'state one\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024)
    await baseline.scan(cwd)
    assert.equal((await baseline.sideOf(target)).text, 'state one\n')

    await writeFile(target, 'state two\n', 'utf8')
    await baseline.refresh(target)
    assert.equal((await baseline.sideOf(target)).text, 'state two\n', 'the cache follows refresh')
    const second = await baseline.reconcile(cwd)
    assert.deepEqual(second.changed, [], 'a refreshed path is no longer reported')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('dropRoot clears every entry under the root', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const nested = join(cwd, 'nested')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'file.js'), 'const n = 1\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024)
    await baseline.scan(cwd)
    baseline.dropRoot(cwd)

    assert.equal(baseline.stats.size, 0)
    assert.equal(baseline.contents.size, 0)
    assert.equal(baseline.scanned.size, 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('refreshing a path many times never inflates the budget', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const target = join(cwd, 'a.js')
    const body = 'x'.repeat(1000)
    await writeFile(target, body, 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 1024 * 1024)
    await baseline.scan(cwd)
    const settled = baseline.bytes
    assert.equal(settled, 1000, 'the scan bills one file once')

    // Every confirmed change refreshes the path. Before `forget` existed the
    // removal never credited the budget, so two hundred turns over one 1 KiB
    // file billed 200 KiB and a real repository would exhaust 64 MiB and
    // degrade to stat-only — the card would silently lose its line counts.
    for (let round = 0; round < 200; round += 1) {
      await writeFile(target, `${body}${round}\n`, 'utf8')
      await baseline.refresh(target)
    }
    assert.ok(
      baseline.bytes <= settled + 8,
      `budget stays at the file size, saw ${baseline.bytes} after 200 refreshes`,
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a deleted path returns its bytes to the budget', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const target = join(cwd, 'gone.js')
    await writeFile(target, 'y'.repeat(800), 'utf8')
    const baseline = new Baseline(2 * 1024 * 1024, 1024 * 1024)
    await baseline.scan(cwd)
    assert.equal(baseline.bytes, 800)

    await rm(target)
    await baseline.refresh(target)
    assert.equal(baseline.bytes, 0, 'nothing holds budget for a path that is gone')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a full budget recovers once the big files are gone', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const build = join(cwd, 'build-artifact.js')
    const source = join(cwd, 'source.js')
    await writeFile(build, 'x'.repeat(600), 'utf8')
    await writeFile(source, 'y'.repeat(500), 'utf8')

    // A build artifact takes the cache first; the source file does not fit.
    const baseline = new Baseline(2 * 1024 * 1024, 1000)
    await baseline.note(build)
    await baseline.note(source)
    assert.ok(baseline.contents.has(build), 'the first file is cached')
    assert.equal(baseline.contents.has(source), false, 'the second does not fit')

    // The storm passes: the artifact is deleted and its bytes come back. The
    // source file must be cacheable again — a directory-level "degraded" flag
    // would have kept it stat-only for the rest of the session.
    await rm(build)
    await baseline.refresh(build)
    assert.equal(baseline.bytes, 0, 'the artifact released its bytes')
    await baseline.refresh(source)
    assert.ok(baseline.contents.has(source), 'the source file is cached after recovery')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a concurrent batch never overshoots the budget', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const files = []
    for (let i = 0; i < 20; i += 1) {
      const path = join(cwd, `f${String(i).padStart(2, '0')}.js`)
      await writeFile(path, 'x'.repeat(200), 'utf8')
      files.push(path)
    }
    // Room for two 200-byte files. Twenty concurrent reads all see an empty
    // cache; without a reservation each would find room and the batch would
    // charge 4,000 bytes against a 500-byte cap.
    const baseline = new Baseline(2 * 1024 * 1024, 500)
    await Promise.all(files.map(path => baseline.note(path)))
    assert.ok(baseline.bytes <= 500, `budget respected, saw ${baseline.bytes}`)
    assert.ok(baseline.contents.size <= 2, `at most two files cached, saw ${baseline.contents.size}`)
    assert.ok(baseline.stats.size === 20, 'every file is still in the stat table')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a large generated subtree does not starve a source subtree', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    await mkdir(join(cwd, 'generated'), { recursive: true })
    await mkdir(join(cwd, 'src'), { recursive: true })
    for (let i = 0; i < 10; i += 1) {
      await writeFile(join(cwd, 'generated', `${i}.js`), 'x'.repeat(200), 'utf8')
    }
    const source = join(cwd, 'src', 'a.js')
    await writeFile(source, 'y'.repeat(500), 'utf8')

    // Without a subtree-aware allocator the generated tree filled the budget
    // first and the source file never got a before side.
    const baseline = new Baseline(2 * 1024 * 1024, 1000)
    await baseline.scan(cwd)

    assert.ok(baseline.contents.has(source), 'the source file is cached')
    assert.equal(baseline.contents.has(join(cwd, 'generated', '0.js')), false, 'the generated tree is stat-only')
    assert.equal(baseline.allows(join(cwd, 'generated', '0.js')), false, 'a skipped subtree claims no writes')
    assert.ok(baseline.stats.has(join(cwd, 'generated', '0.js')), 'the generated file is still in the stat table')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an excluded build directory is never scanned, cached, or reconciled', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(cwd, 'dist'), { recursive: true })
    await mkdir(join(cwd, 'packages', 'x', 'dist'), { recursive: true })
    const source = join(cwd, 'src', 'a.js')
    const built = join(cwd, 'dist', 'bundle.js')
    const nested = join(cwd, 'packages', 'x', 'dist', 'bundle.js')
    // A *file* named `dist` is not a build directory and must stay eligible.
    const named = join(cwd, 'src', 'dist')
    await writeFile(source, 'const a = 1\n', 'utf8')
    await writeFile(built, 'bundle\n', 'utf8')
    await writeFile(nested, 'bundle\n', 'utf8')
    await writeFile(named, 'not a directory\n', 'utf8')

    // A bare name matches that segment at any depth; a relative path matches
    // that subtree.
    const baseline = new Baseline(2 * 1024 * 1024, 1024 * 1024, ['dist'])
    await baseline.scan(cwd)

    assert.ok(baseline.contents.has(source), 'source is cached')
    assert.equal(baseline.contents.has(built), false, 'the top-level build dir is excluded')
    assert.equal(baseline.stats.has(built), false, 'the excluded dir is never scanned')
    assert.equal(baseline.allows(built), false, 'an excluded path claims no writes')
    assert.equal(baseline.allows(nested), false, 'a nested build dir is excluded by name')
    assert.equal(baseline.stats.has(nested), false, 'the nested build dir is never scanned')
    assert.equal(baseline.allows(named), true, 'a file named like a build dir stays eligible')
    assert.ok(baseline.contents.has(named), 'the file named dist is cached')
    assert.equal(baseline.skipped.has(join(cwd, 'dist')), false, 'configured exclusions are not over-budget skips')
    assert.equal(baseline.skipped.size, 0, 'excluded build dirs do not trigger the over-budget warning')

    const report = await baseline.reconcile(cwd)
    assert.equal(report.changed.some(path => path.includes('dist')), false, 'reconciliation skips excluded dirs')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a build directory created after the scan is still excluded', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    await mkdir(join(cwd, 'src'))
    await writeFile(join(cwd, 'src', 'a.js'), 'const a = 1\n', 'utf8')
    const baseline = new Baseline(2 * 1024 * 1024, 1024 * 1024, ['dist'])
    await baseline.scan(cwd)

    // A clean build creates `dist` after the scan; the tombstone set does not
    // know it yet, so the configured segment must decide.
    await mkdir(join(cwd, 'dist'))
    const built = join(cwd, 'dist', 'bundle.js')
    await writeFile(built, 'bundle\n', 'utf8')
    assert.equal(baseline.allows(built), false)
    await baseline.refresh(built)
    assert.equal(baseline.contents.has(built), false, 'the late build dir never caches content')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('reading a directory is unsupported, never a throw', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const dir = join(cwd, 'folder')
    await mkdir(dir)
    // On Windows `open` on a directory succeeds and only `read` raises
    // EISDIR. A named shell path can be a directory, so this reaches
    // captureText in normal operation; a throw here would abort the turn.
    const side = await captureText(dir, 1024)
    assert.equal(side.kind, 'unsupported')

    const missing = await captureText(join(cwd, 'nope.js'), 1024)
    assert.equal(missing.kind, 'absent')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('binary detection probes the first 8000 bytes and rejects invalid UTF-8', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    // NUL at index 7999 sits inside the probe window.
    const early = Buffer.alloc(10000, 0x61)
    early[7999] = 0
    await writeFile(join(cwd, 'early.bin'), early)
    const earlySide = await captureText(join(cwd, 'early.bin'), 1024 * 1024)
    assert.equal(earlySide.kind, 'file')
    assert.equal(earlySide.binary, true)
    assert.equal(earlySide.text, '')
    assert.match(earlySide.hash, /^[0-9a-f]{40}$/)

    // NUL at index 8000 is past the probe and ASCII+NUL is valid UTF-8.
    const late = Buffer.alloc(10000, 0x61)
    late[8000] = 0
    await writeFile(join(cwd, 'late.txt'), late)
    const lateSide = await captureText(join(cwd, 'late.txt'), 1024 * 1024)
    assert.equal(lateSide.kind, 'file')
    assert.equal(lateSide.binary, false)
    assert.equal(lateSide.text.length, 10000)
    assert.equal(lateSide.text.includes('\0'), true)

    // Invalid UTF-8 with no NUL is still binary.
    await writeFile(join(cwd, 'invalid.bin'), Buffer.from([0x61, 0xff, 0xfe, 0x62]))
    const invalidSide = await captureText(join(cwd, 'invalid.bin'), 1024 * 1024)
    assert.equal(invalidSide.kind, 'file')
    assert.equal(invalidSide.binary, true)
    assert.match(invalidSide.hash, /^[0-9a-f]{40}$/)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('binary metadata costs 256 bytes while text costs its bytes and oversized is free', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-'))
  try {
    const binPath = join(cwd, 'blob.bin')
    await writeFile(binPath, Buffer.from([0, 1, 2, 3]))
    const bin = await captureText(binPath, 1024)
    assert.equal(sideCost(bin), 256)

    const textPath = join(cwd, 'note.txt')
    await writeFile(textPath, 'abc', 'utf8')
    const text = await captureText(textPath, 1024)
    assert.equal(sideCost(text), 3)

    const bigPath = join(cwd, 'big.txt')
    await writeFile(bigPath, 'x'.repeat(64), 'utf8')
    const big = await captureText(bigPath, 16)
    assert.equal(big.kind, 'oversized')
    assert.equal(sideCost(big), 0)
    assert.equal(sideCost({ kind: 'absent', byteLength: 0 }), 0)
    assert.equal(sideCost(undefined), 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('sameSide compares text exactly and binary by digest', () => {
  const absent = { kind: 'absent', byteLength: 0 }
  const textA = { kind: 'file', text: 'a\n', binary: false, byteLength: 2 }
  const textB = { kind: 'file', text: 'b\n', binary: false, byteLength: 2 }
  const binA = { kind: 'file', text: '', binary: true, hash: 'h1', byteLength: 4 }
  const binB = { kind: 'file', text: '', binary: true, hash: 'h2', byteLength: 4 }
  assert.equal(sameSide(undefined, absent), false)
  assert.equal(sameSide(absent, absent), true)
  assert.equal(sameSide(absent, textA), false)
  assert.equal(sameSide(textA, textA), true)
  assert.equal(sameSide(textA, textB), false)
  assert.equal(sameSide(binA, binA), true)
  assert.equal(sameSide(binA, binB), false)
  assert.equal(sameSide(binA, textA), false)
})

test('relative excludeDirs excludes only that subtree and a file named like a directory is kept', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, ['example/public', 'dist'])
  assert.equal(baseline.isExcluded(root, join(root, 'example', 'public', 'a.js'), false), true)
  assert.equal(baseline.isExcluded(root, join(root, 'example', 'public2', 'b.js'), false), false)
  assert.equal(baseline.isExcluded(root, join(root, 'public', 'c.js'), false), false)
  assert.equal(baseline.isExcluded(root, join(root, 'dist'), true), true)
  assert.equal(baseline.isExcluded(root, join(root, 'dist'), false), false)
  const trailing = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, ['example/public/', 'dist/'])
  assert.equal(trailing.isExcluded(root, join(root, 'example', 'public', 'a.js'), false), true)
  assert.equal(trailing.isExcluded(root, join(root, 'dist', 'a.js'), false), true)
  const trailingRoot = process.platform === 'win32' ? `${root}\\` : `${root}/`
  assert.equal(baseline.isExcluded(trailingRoot, join(root, 'dist', 'a.js'), false), true)
})

test('sideCost falls back to UTF-8 text length when no byte length is stored', () => {
  assert.equal(sideCost({ kind: 'file', text: 'héllo', binary: false }), 6)
  assert.equal(sideCost({ kind: 'file', text: '', binary: false }), 0)
})

test('dropRoot bounds tombstones, empty config excludes nothing, and a missing root reconciles empty', async () => {
  const empty = new Baseline(1024, 4096, [], [])
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  assert.equal(empty.isExcluded(root, join(root, 'a.js'), false), false)
  assert.equal(empty.excludedByName(root, join(root, 'a.js'), false), false)
  const missing = await empty.reconcile(join(tmpdir(), 'turn-changes-no-such-root-5f2c'))
  assert.deepEqual(missing, { changed: [], added: [], removed: [] })
  const base = join(tmpdir(), 'turn-changes-gone')
  for (let index = 0; index < 260; index += 1) empty.dropRoot(`${base}-${index}`)
  assert.equal(empty.dropped.size, 256)
  assert.equal(empty.dropped.has(`${base}-0`), false)
  assert.equal(empty.dropped.has(`${base}-259`), true)
})

test('note marks oversized files and refuses content past the budget', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-note-'))
  try {
    const big = join(cwd, 'big.txt')
    await writeFile(big, 'x'.repeat(64), 'utf8')
    const capped = new Baseline(16, 1024, [], [])
    await capped.note(big)
    assert.equal(capped.stats.has(big), true)
    assert.equal(capped.contents.get(big)?.kind, 'oversized')

    const tight = new Baseline(1024, 8, [], [])
    await tight.note(big)
    assert.equal(tight.stats.has(big), true)
    assert.equal(tight.contents.has(big), false)
    assert.equal(tight.bytes, 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a file-level rule keeps excluded files out of the stats, cache, and reconcile report', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-rule-'))
  try {
    await mkdir(join(cwd, 'src'), { recursive: true })
    const kept = join(cwd, 'src', 'ok.js')
    const secret = join(cwd, 'secret.txt')
    await writeFile(kept, 'const ok = 1\n', 'utf8')
    await writeFile(secret, 'hidden\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, [], ['secret.txt'])
    await baseline.scan(cwd)
    assert.equal(baseline.stats.has(secret), false)
    assert.equal(baseline.contents.has(secret), false)
    assert.ok(baseline.contents.has(kept))

    await writeFile(secret, 'changed\n', 'utf8')
    const report = await baseline.reconcile(cwd)
    assert.deepEqual(report, { changed: [], added: [], removed: [] })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('sideOf caches only within budget and allows, and returns markers for oversized, unsupported, and absent paths', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-side-'))
  try {
    const target = join(cwd, 'a.txt')
    const dir = join(cwd, 'folder')
    await writeFile(target, 'abc', 'utf8')
    await mkdir(dir)

    const cached = new Baseline(1024, 1024)
    const first = await cached.sideOf(target)
    assert.equal(first.kind, 'file')
    assert.equal(first.text, 'abc')
    assert.equal(cached.contents.has(target), true)
    assert.equal(cached.bytes, 3)
    assert.equal(await cached.sideOf(target), first, 'the cached side is reused')

    const tight = new Baseline(1024, 2)
    const fresh = await tight.sideOf(target)
    assert.equal(fresh.kind, 'file')
    assert.equal(fresh.text, 'abc', 'the fresh side is still returned')
    assert.equal(tight.contents.has(target), false, 'it is not cached past the budget')
    assert.equal(tight.bytes, 0)

    const released = new Baseline(1024, 1024)
    released.dropRoot(cwd)
    const droppedSide = await released.sideOf(target)
    assert.equal(droppedSide.kind, 'file')
    assert.equal(released.contents.has(target), false, 'a released root never resurrects content')

    const capped = new Baseline(2, 1024)
    const bigPath = join(cwd, 'big.txt')
    await writeFile(bigPath, 'x'.repeat(16), 'utf8')
    const oversized = await capped.sideOf(bigPath)
    assert.equal(oversized.kind, 'oversized')
    assert.equal(oversized.size, 16)
    assert.equal(capped.contents.get(bigPath)?.kind, 'oversized')
    assert.equal(capped.bytes, 0, 'oversized markers are free')

    const unsupported = await cached.sideOf(dir)
    assert.equal(unsupported.kind, 'unsupported')
    assert.equal(cached.contents.has(dir), false)
    const broken = await cached.sideOf('bad\0name')
    assert.equal(broken.kind, 'unsupported', 'a capture failure falls back to the unsupported marker')
    assert.equal(broken.byteLength, 0)
    assert.equal(cached.contents.has('bad\0name'), false)
    const absent = await cached.sideOf(join(cwd, 'missing.txt'))
    assert.equal(absent.kind, 'absent')
    assert.equal(cached.contents.has(join(cwd, 'missing.txt')), false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('scan and reconcile apply relative path rules against the session base', async () => {
  const root = await mkdtemp(join(tmpdir(), 'baseline-base-'))
  const base = join(root, 'apps', 'web')
  try {
    await mkdir(join(root, 'src', 'gen'), { recursive: true })
    await mkdir(join(base, 'src', 'gen'), { recursive: true })
    const outside = join(root, 'src', 'gen', 'other.js')
    const inside = join(base, 'src', 'gen', 'mine.js')
    const kept = join(root, 'src', 'keep.js')
    await writeFile(outside, 'other\n', 'utf8')
    await writeFile(inside, 'mine\n', 'utf8')
    await writeFile(kept, 'keep\n', 'utf8')

    const baseline = new Baseline(2 * 1024 * 1024, 64 * 1024 * 1024, [], ['src/gen'])
    await baseline.scan(root, base)
    assert.equal(baseline.stats.has(inside), false)
    assert.equal(baseline.contents.has(inside), false)
    assert.equal(baseline.stats.has(outside), true, 'the rule is relative to base, not to the checkout root')
    assert.equal(baseline.contents.has(outside), true)
    assert.equal(baseline.stats.has(kept), true)

    await writeFile(inside, 'mine changed\n', 'utf8')
    await writeFile(outside, 'other changed\n', 'utf8')
    const report = await baseline.reconcile(root, base)
    assert.equal(report.changed.includes(inside), false)
    assert.equal(report.changed.includes(outside), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the root lifecycle shares, skips repeated scans, releases state, and rescans after dropRoot', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-life-'))
  try {
    await mkdir(join(cwd, 'fat'), { recursive: true })
    await writeFile(join(cwd, 'fat', 'big.js'), 'x'.repeat(100), 'utf8')
    const baseline = new Baseline(1024, 10)
    await Promise.all([baseline.scan(cwd), baseline.scan(cwd)])
    assert.equal(baseline.pending.size, 0)
    assert.equal(baseline.scanned.has(cwd), true)
    assert.ok(baseline.skipped.has(join(cwd, 'fat')))

    const late = join(cwd, 'late.js')
    await writeFile(late, 'late\n', 'utf8')
    await baseline.scan(cwd)
    assert.equal(baseline.stats.has(late), false, 'an already scanned root returns early')

    baseline.dropRoot(cwd)
    assert.equal(baseline.dropped.has(cwd), true)
    assert.equal(baseline.scanned.has(cwd), false)
    assert.equal(baseline.roots.has(cwd), false)
    assert.equal(baseline.skipped.size, 0)
    assert.equal(baseline.allows(late), false, 'a dropped root stays closed')

    await baseline.scan(cwd)
    assert.equal(baseline.dropped.has(cwd), false)
    assert.equal(baseline.stats.has(late), true, 'a rescan sees files added while dropped')
    assert.equal(baseline.allows(late), true)
    assert.ok(baseline.skipped.has(join(cwd, 'fat')), 'the over-budget subtree is skipped again')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('note ignores non-regular paths, reuses cached content, and forgets vanished files', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-note-'))
  try {
    const dir = join(cwd, 'folder')
    await mkdir(dir)
    const baseline = new Baseline(1024, 1024)
    await baseline.note(dir)
    assert.equal(baseline.stats.has(dir), false)
    assert.equal(baseline.contents.has(dir), false)

    const target = join(cwd, 'a.txt')
    await writeFile(target, 'abc', 'utf8')
    await baseline.note(target)
    assert.equal(baseline.contents.get(target)?.text, 'abc')
    assert.equal(baseline.bytes, 3)

    await writeFile(target, 'xyz', 'utf8')
    await baseline.note(target)
    assert.equal(baseline.contents.get(target)?.text, 'abc', 'note does not replace an already cached side')
    await baseline.refresh(target)
    assert.equal(baseline.contents.get(target)?.text, 'xyz')

    await rm(target)
    await baseline.note(target)
    assert.equal(baseline.stats.has(target), false)
    assert.equal(baseline.contents.has(target), false)
    assert.equal(baseline.bytes, 0)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('excludedByName rejects outside paths and absolute excludeDirs match only their subtree', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const absolute = join(root, 'example', 'public')
  const baseline = new Baseline(1024, 4096, [absolute])
  assert.equal(baseline.isExcluded(root, join(absolute, 'a.js'), false), true)
  assert.equal(baseline.excludedByName(root, join(absolute, 'a.js'), false), true)
  assert.equal(baseline.isExcluded(root, join(root, 'example', 'public2', 'b.js'), false), false)
  assert.equal(baseline.excludedByName(root, join(root, '..', 'outside', 'c.js'), false), false)
  assert.equal(baseline.isExcluded(root, join(root, '..', 'outside', 'c.js'), false), false)
})

test('sameSide distinguishes missing sides and non-file markers, and empty files capture as empty text', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-empty-'))
  try {
    const empty = join(cwd, 'empty.txt')
    await writeFile(empty, '', 'utf8')
    const side = await captureText(empty, 1024)
    assert.deepEqual(side, { kind: 'file', text: '', binary: false, byteLength: 0 })
    assert.equal(sideCost(side), 0)

    const unsupported = { kind: 'unsupported', byteLength: 0 }
    const unknown = { kind: 'unknown', byteLength: 0 }
    assert.equal(sameSide(undefined, undefined), false)
    assert.equal(sameSide(undefined, unsupported), false)
    assert.equal(sameSide(unsupported, unsupported), true)
    assert.equal(sameSide(unknown, unknown), true)
    assert.equal(sameSide(unsupported, unknown), false)
    const binaryNoHash = { kind: 'file', text: '', binary: true, byteLength: 2 }
    assert.equal(sameSide(binaryNoHash, { kind: 'file', text: '', binary: true, byteLength: 2 }), true)
    assert.equal(sameSide(binaryNoHash, { kind: 'file', text: '', binary: true, hash: 'h', byteLength: 2 }), false)
    await assert.rejects(() => captureText('bad\0name', 1024), error => error.code === 'ERR_INVALID_ARG_VALUE')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('cacheFile refuses a side whose size moved since the walk and stores oversized markers', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-cache-'))
  try {
    const file = join(cwd, 'a.txt')
    await writeFile(file, 'new', 'utf8')
    const baseline = new Baseline(1024, 1024)
    await baseline.cacheFile(cwd, { path: file, size: 99, oversized: false })
    assert.equal(baseline.contents.has(file), false, 'a size mismatch leaves the path stat-only')
    assert.equal(baseline.bytes, 0)
    await baseline.cacheFile(cwd, { path: file, size: 3, oversized: false })
    assert.equal(baseline.contents.get(file)?.text, 'new')
    assert.equal(baseline.bytes, 3)
    const big = join(cwd, 'big.bin')
    await baseline.cacheFile(cwd, { path: big, size: 5000, oversized: true })
    assert.equal(baseline.contents.get(big)?.kind, 'oversized')
    assert.equal(baseline.contents.get(big)?.size, 5000)
    assert.equal(baseline.bytes, 3, 'oversized markers are free')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a dangling link is skipped without aborting the scan or reconcile', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'baseline-dangling-'))
  try {
    await writeFile(join(cwd, 'a.txt'), 'a\n', 'utf8')
    await symlink(join(cwd, 'missing-target'), join(cwd, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir')
    const baseline = new Baseline(1024, 4096)
    await baseline.scan(cwd)
    assert.equal(baseline.stats.has(join(cwd, 'a.txt')), true)
    assert.equal(baseline.stats.has(join(cwd, 'dangling')), false)
    assert.deepEqual(await baseline.reconcile(cwd), { changed: [], added: [], removed: [] })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('blank excludeDirs entries are ignored while names and paths still match', () => {
  const root = process.platform === 'win32' ? 'D:\\work\\proj' : '/work/proj'
  const baseline = new Baseline(1024, 4096, ['', '   ', 'dist', join('nested', 'out')])
  assert.equal(baseline.excludeSegments.has('dist'), true)
  assert.equal(baseline.excludeSegments.size, 1)
  assert.equal(baseline.excludePaths.length, 1)
  assert.equal(baseline.excludedByName(root, join(root, 'dist', 'a.js'), false), true)
  assert.equal(baseline.excludedByName(root, join(root, 'src', 'a.js'), false), false)
})
