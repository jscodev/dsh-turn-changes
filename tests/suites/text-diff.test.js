/**
 * Unit tests for the line comparison: counts, hunks, context merging, and the
 * coarse fallback.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { compareText, splitLines } from '../../lib/text-diff.js'

test('splitLines drops the trailing newline artifact', () => {
  assert.deepEqual(splitLines(''), [])
  assert.deepEqual(splitLines('a'), ['a'])
  assert.deepEqual(splitLines('a\n'), ['a'])
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b'])
})

test('a new file counts every line as added', () => {
  const compared = compareText(null, 'a\nb\n')
  assert.equal(compared.added, 2)
  assert.equal(compared.deleted, 0)
  assert.equal(compared.hunks.length, 1)
  assert.deepEqual(compared.hunks[0].lines, ['+a', '+b'])
  assert.equal(compared.hunks[0].oldLines, 0)
  assert.equal(compared.hunks[0].newLines, 2)
})

test('a removed file counts every line as deleted', () => {
  const compared = compareText('a\nb\n', null)
  assert.equal(compared.added, 0)
  assert.equal(compared.deleted, 2)
  assert.deepEqual(compared.hunks[0].lines, ['-a', '-b'])
})

test('a one-line replacement keeps context and both prefixes', () => {
  const compared = compareText('a\nb\nc\n', 'a\nx\nc\n')
  assert.equal(compared.added, 1)
  assert.equal(compared.deleted, 1)
  assert.deepEqual(compared.hunks[0].lines, [' a', '-b', '+x', ' c'])
  assert.deepEqual(
    [compared.hunks[0].oldStart, compared.hunks[0].oldLines, compared.hunks[0].newStart, compared.hunks[0].newLines],
    [1, 3, 1, 3],
  )
})

test('identical content produces no hunk and no counts', () => {
  const compared = compareText('a\nb\n', 'a\nb\n')
  assert.deepEqual([compared.added, compared.deleted, compared.hunks.length], [0, 0, 0])
})

test('distant changes stay in separate hunks', () => {
  const before = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n')
  const after = before.replace('line 2', 'line two').replace('line 19', 'line nineteen')
  const compared = compareText(before, after)
  assert.equal(compared.hunks.length, 2)
  assert.equal(compared.added, 2)
  assert.equal(compared.deleted, 2)
})

test('adjacent changes merge into one hunk', () => {
  const before = Array.from({ length: 12 }, (_, at) => `line ${at + 1}`).join('\n')
  const after = before.replace('line 5', 'line five').replace('line 7', 'line seven')
  const compared = compareText(before, after)
  assert.equal(compared.hunks.length, 1)
})

test('an oversized comparison degrades to whole-file replacement', () => {
  const before = Array.from({ length: 3000 }, (_, at) => `a${at}`).join('\n')
  const after = Array.from({ length: 3000 }, (_, at) => `b${at}`).join('\n')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, true)
  assert.equal(compared.added, 3000)
  assert.equal(compared.deleted, 3000)
  assert.equal(compared.hunks.length, 1)
})

test('a CRLF file and its LF twin compare equal', () => {
  assert.deepEqual(splitLines('a\r\nb\r\n'), ['a', 'b'])
  const compared = compareText('a\r\nb\r\nc\r\n', 'a\nb\nc\n')
  assert.deepEqual([compared.added, compared.deleted, compared.hunks.length], [0, 0, 0])
})

test('a real edit inside a CRLF file still diffs one line', () => {
  const compared = compareText('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n')
  assert.equal(compared.added, 1)
  assert.equal(compared.deleted, 1)
  assert.deepEqual(compared.hunks[0].lines, [' a', '-b', '+B', ' c'])
})

test('edits far apart in a large file stay exact instead of counting the whole file', () => {
  const before = Array.from({ length: 5000 }, (_, at) => `const value${at} = compute(${at})`).join('\n')
  const after = before
    .replace('const value7 = compute(7)', 'const value7 = compute(7, { strict: true })')
    .replace('const value4997 = compute(4997)', 'const value4997 = compute(4997, { strict: true })')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, false)
  assert.equal(compared.added, 2)
  assert.equal(compared.deleted, 2)
  assert.equal(compared.hunks.length, 2)
  assert.deepEqual(compared.hunks.map(hunk => hunk.newStart), [5, 4995])
})

test('crossing unique lines are not treated as monotonic anchors', () => {
  const lines = Array.from({ length: 2001 }, (_, at) => `line ${at}`)
  const before = lines.join('\n')
  const after = [...lines].reverse().join('\n')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, false)
  assert.equal(compared.added, 2000)
  assert.equal(compared.deleted, 2000)
})

test('an anchored comparison keeps absolute line numbers on both sides', () => {
  const lines = Array.from({ length: 3000 }, (_, at) => `line ${at + 1}`)
  const after = [...lines.slice(0, 5), 'inserted', ...lines.slice(5, 2500), ...lines.slice(2501)]
  const compared = compareText(lines.join('\n'), after.join('\n'))
  assert.equal(compared.coarse, false)
  assert.equal(compared.added, 1)
  assert.equal(compared.deleted, 1)
  const insertion = compared.hunks.find(hunk => hunk.lines.includes('+inserted'))
  const removal = compared.hunks.find(hunk => hunk.lines.includes('-line 2501'))
  assert.ok(insertion && removal)
  assert.ok(insertion.newStart <= 6 && 6 < insertion.newStart + insertion.newLines)
  assert.ok(removal.oldStart <= 2501 && 2501 < removal.oldStart + removal.oldLines)
  // Context after a change is shared, so both sides advance by it together.
  for (const hunk of compared.hunks) assert.ok(hunk.oldLines > 0 && hunk.newLines > 0)
})

test('a large file with two distant edits finishes quickly', () => {
  const before = Array.from({ length: 20000 }, (_, at) => `row-${at}-payload`).join('\n')
  const after = before.replace('row-3-payload', 'row-3-changed').replace('row-19999-payload', 'row-19999-changed')
  const started = Date.now()
  const compared = compareText(before, after)
  assert.equal(compared.added, 2)
  assert.equal(compared.deleted, 2)
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`)
})

test('empty files and missing trailing newlines compare by content lines', () => {
  const created = compareText('', 'a\n')
  assert.deepEqual([created.added, created.deleted, created.hunks.length], [1, 0, 1])
  assert.deepEqual(created.hunks[0].lines, ['+a'])

  const emptied = compareText('a\n', '')
  assert.deepEqual([emptied.added, emptied.deleted, emptied.hunks.length], [0, 1, 1])
  assert.deepEqual(emptied.hunks[0].lines, ['-a'])

  const noTail = compareText('a', 'a\n')
  assert.deepEqual([noTail.added, noTail.deleted, noTail.hunks.length], [0, 0, 0])

  const changed = compareText('a\nb', 'a\nc')
  assert.deepEqual([changed.added, changed.deleted], [1, 1])
})

test('a re-sorted file degrades to coarse with multiset counts of its middle', () => {
  const before = [...Array(1500).fill('alpha'), ...Array(1500).fill('beta')].join('\n')
  const after = [...Array(1500).fill('beta'), ...Array(1500).fill('alpha')].join('\n')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, true)
  assert.equal(compared.added, 0)
  assert.equal(compared.deleted, 0)
  assert.equal(compared.hunks.length, 1)
  assert.equal(compared.hunks[0].oldLines, 3000)
  assert.equal(compared.hunks[0].newLines, 3000)
  assert.equal(compared.hunks[0].lines.length, 6000)
})

test('hunks merge only when their three-line contexts touch', () => {
  const before = Array.from({ length: 20 }, (_, at) => `line ${at + 1}`).join('\n')
  const merged = compareText(before, before.replace('line 4', 'line four').replace('line 11', 'line eleven'))
  assert.equal(merged.hunks.length, 1, 'six unchanged lines keep the contexts touching')
  const split = compareText(before, before.replace('line 4', 'line four').replace('line 12', 'line twelve'))
  assert.equal(split.hunks.length, 2, 'seven unchanged lines separate the contexts')

  const first = compareText('a\nb\nc\nd\ne\n', 'X\nb\nc\nd\ne\n')
  assert.equal(first.hunks.length, 1)
  assert.deepEqual(first.hunks[0].lines, ['-a', '+X', ' b', ' c', ' d'])
})

test('duplicate lines on either side are skipped as anchors without losing exactness', () => {
  const base = Array.from({ length: 3000 }, (_, at) => `row-${at}`)
  const beforeDup = [...base]
  beforeDup[100] = 'dup-before'
  beforeDup[200] = 'dup-before'
  const afterDup = [...beforeDup]
  afterDup[10] = 'row-10 changed'
  afterDup[2990] = 'row-2990 changed'
  const first = compareText(beforeDup.join('\n'), afterDup.join('\n'))
  assert.equal(first.coarse, false)
  assert.equal(first.added, 2)
  assert.equal(first.deleted, 2)
  assert.equal(first.hunks.length, 2)

  const before = [...base]
  const after = [...base]
  before[100] = 'dup-after'
  after[100] = 'dup-after'
  after[200] = 'dup-after'
  after[10] = 'row-10 changed'
  after[2990] = 'row-2990 changed'
  const second = compareText(before.join('\n'), after.join('\n'))
  assert.equal(second.coarse, false)
  assert.equal(second.added, 3)
  assert.equal(second.deleted, 3)
  assert.equal(second.hunks.length, 3)
})

test('splitLines keeps interior blank lines and strips CRLF endings', () => {
  assert.deepEqual(splitLines('\n'), [''])
  assert.deepEqual(splitLines('a\n\n'), ['a', ''])
  assert.deepEqual(splitLines('\r\n'), [''])
  assert.deepEqual(splitLines('a\r\n\r\nb\r\n'), ['a', '', 'b'])
})

test('empty and pure insert/delete comparisons report hunk starts', () => {
  assert.deepEqual(compareText(null, null), { added: 0, deleted: 0, hunks: [], coarse: false })
  const inserted = compareText(null, 'a\nb\n')
  assert.deepEqual([inserted.hunks[0].oldStart, inserted.hunks[0].oldLines, inserted.hunks[0].newStart, inserted.hunks[0].newLines], [1, 0, 1, 2])
  const deleted = compareText('a\nb\n', null)
  assert.deepEqual([deleted.hunks[0].oldStart, deleted.hunks[0].oldLines, deleted.hunks[0].newStart, deleted.hunks[0].newLines], [1, 2, 1, 0])
})

test('a coarse comparison keeps its trimmed prefix offset and start line', () => {
  const head = Array.from({ length: 10 }, (_, at) => `head${at}`)
  const tail = Array.from({ length: 10 }, (_, at) => `tail${at}`)
  const before = [...head, ...Array(1600).fill('alpha'), ...Array(1600).fill('beta'), ...tail].join('\n')
  const after = [...head, ...Array(1600).fill('beta'), ...Array(1600).fill('alpha'), ...tail].join('\n')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, true)
  assert.equal(compared.added, 0)
  assert.equal(compared.deleted, 0)
  assert.equal(compared.hunks.length, 1)
  assert.equal(compared.hunks[0].oldStart, 8)
  assert.equal(compared.hunks[0].newStart, 8)
  assert.equal(compared.hunks[0].oldLines, 3206)
  assert.equal(compared.hunks[0].newLines, 3206)
  assert.equal(compared.hunks[0].lines.length, 6412)
})

test('the quadratic table boundary is exact and an unmatchable anchored middle degrades to coarse', () => {
  const exact = compareText(Array(2000).fill('x').join('\n'), Array(2000).fill('y').join('\n'))
  assert.equal(exact.coarse, false)
  assert.equal(exact.added, 2000)
  assert.equal(exact.deleted, 2000)
  const past = compareText(Array(2001).fill('x').join('\n'), Array(2001).fill('y').join('\n'))
  assert.equal(past.coarse, true)
  assert.equal(past.added, 2001)
  assert.equal(past.deleted, 2001)

  const before = `anchor\n${[...Array(1500).fill('a'), ...Array(1500).fill('b')].join('\n')}`
  const after = `anchor\n${[...Array(1500).fill('b'), ...Array(1500).fill('a')].join('\n')}`
  const anchored = compareText(before, after)
  assert.equal(anchored.coarse, true, 'a unique anchor whose remainder cannot be matched falls back as a whole')
  assert.equal(anchored.added, 0)
  assert.equal(anchored.deleted, 0)
  assert.equal(anchored.hunks[0].oldStart, 1)
  assert.equal(anchored.hunks[0].oldLines, 3001)
  assert.equal(anchored.hunks[0].newLines, 3001)
  assert.equal(anchored.hunks[0].lines.length, 6002)
})
