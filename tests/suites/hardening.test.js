/**
 * Regression tests for the audit findings: a checkpoint that missed a rewrite,
 * an exclude rule that silenced a root, a link tree that stayed invisible, a
 * write-evidence parser that lost or invented targets, and a diff that gave up
 * on every large file.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Baseline } from '../../lib/baseline.js'
import { globRegExp, shellTargets } from '../../lib/evidence.js'
import { compareText } from '../../lib/text-diff.js'

const limits = { maxFile: 2 * 1024 * 1024, budget: 64 * 1024 * 1024 }

/** Resolve one command line as the plugin does, returning paths relative to cwd. */
function targetsOf(text, cwd = 'D:\\W') {
  const found = shellTargets(text, cwd, 'C:\\T', 'C:\\H')
  return found.paths.map(path => path.replaceAll(`${cwd}\\`, ''))
}

test('a rewrite that restores the timestamp is still a change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hard-'))
  try {
    const path = join(root, 'a.txt')
    const when = new Date('2026-01-01T00:00:00Z')
    await writeFile(path, 'aaaa\n', 'utf8')
    await utimes(path, when, when)
    const baseline = new Baseline(limits.maxFile, limits.budget)
    await baseline.scan(root)
    await writeFile(path, 'bbbb\n', 'utf8')
    await utimes(path, when, when)
    const post = await baseline.reconcile(root)
    assert.deepEqual(post.changed, [path], 'same size and mtime, different content')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an exclude name applies below the root, never to the root itself', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hard-'))
  try {
    const root = join(base, 'dist', 'proj')
    await mkdir(join(root, 'src'), { recursive: true })
    await mkdir(join(root, 'dist'), { recursive: true })
    const baseline = new Baseline(limits.maxFile, limits.budget, ['dist'])
    assert.equal(baseline.isExcluded(root, root), false, 'the root is never excluded by its own path')
    assert.equal(baseline.isExcluded(root, join(root, 'src', 'a.js'), false), false, 'a file under the root stays visible')
    assert.equal(baseline.isExcluded(root, join(root, 'dist')), true, 'a dist directory below the root is excluded')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('a file replaced by a directory is reported once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hard-'))
  try {
    const path = join(root, 'swap.js')
    await writeFile(path, 'x\n', 'utf8')
    const baseline = new Baseline(limits.maxFile, limits.budget)
    await baseline.scan(root)
    await unlink(path)
    await mkdir(path)
    assert.deepEqual((await baseline.reconcile(root)).removed, [path], 'the replacement is a removal')
    assert.deepEqual((await baseline.reconcile(root)).removed, [], 'and not a removal on every later pass')
    assert.equal(baseline.stats.has(path), false, 'the stale table entry is gone')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a linked subtree inside the root is compared and one outside is not', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hard-'))
  const outside = await mkdtemp(join(tmpdir(), 'hard-out-'))
  try {
    const root = join(base, 'root')
    const real = join(root, 'real')
    await mkdir(real, { recursive: true })
    await writeFile(join(real, 'a.txt'), 'one\n', 'utf8')
    await writeFile(join(outside, 'secret.txt'), 'x\n', 'utf8')
    await symlink(real, join(root, 'via'), 'junction')
    await symlink(root, join(root, 'loop'), 'junction')
    await symlink(outside, join(root, 'escape'), 'junction')

    const baseline = new Baseline(limits.maxFile, limits.budget)
    await baseline.scan(root)
    assert.ok(baseline.stats.has(join(root, 'via', 'a.txt')), 'the linked tree is visible')
    assert.equal(baseline.stats.has(join(root, 'escape', 'secret.txt')), false, 'a link out of the root is not followed')

    await writeFile(join(real, 'a.txt'), 'two\n', 'utf8')
    const post = await baseline.reconcile(root)
    assert.ok(post.changed.includes(join(root, 'via', 'a.txt')), 'a change through the link is reported')
  } finally {
    await rm(base, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('an escaped space and an apostrophe inside a word keep the command parseable', () => {
  assert.deepEqual(targetsOf('touch a\\ b.txt'), ['a b.txt'])
  assert.deepEqual(targetsOf("echo don't > f.txt"), ['f.txt'])
})

test('an attached and a noclobber redirection both declare their target', () => {
  assert.deepEqual(targetsOf('echo hi>out.txt'), ['out.txt'])
  assert.deepEqual(targetsOf('echo x >| out.txt'), ['out.txt'])
})

test('a quoted operator and a here-document body are not redirections', () => {
  assert.deepEqual(targetsOf('grep ">" notes.txt'), [])
  assert.deepEqual(targetsOf('cat > f.txt <<EOF\na > b\nEOF'), ['f.txt'])
})

test('a PowerShell value argument is not a path', () => {
  assert.deepEqual(targetsOf('Set-Content out.txt hello'), ['out.txt'])
  assert.deepEqual(targetsOf('Set-Content -Value:hello out.txt'), ['out.txt'])
  assert.deepEqual(targetsOf('Set-Content -Path out.txt hello'), ['out.txt'])
})

test('a here-string and attached script arguments keep the written path', () => {
  assert.deepEqual(targetsOf('cat <<< "x"\nrm -rf a.txt'), ['a.txt'])
  assert.deepEqual(targetsOf('sed -i --expression=s/a/b/ f.js'), ['f.js'])
  assert.deepEqual(targetsOf("sed -i -e's/a/b/' g.js"), ['g.js'])
})

test('a formatter value is not a path and the in-place forms are recognised', () => {
  assert.deepEqual(targetsOf('eslint --format json src'), [])
  assert.deepEqual(targetsOf('sed --in-place s/a/b/ f'), ['f'])
  assert.deepEqual(targetsOf('clang-format -i a.js'), ['a.js'])
})

test('a git ref is not a path while a cleaned path is', () => {
  assert.deepEqual(targetsOf('git switch feature-1.2'), [])
  assert.deepEqual(targetsOf('git clean -fd src'), ['src'])
  assert.deepEqual(targetsOf('git clean -fdn src'), [], 'a dry run deletes nothing')
})

test('a literal percent and a remote path', () => {
  assert.deepEqual(targetsOf('touch "100% done.txt"'), ['100% done.txt'])
  assert.deepEqual(targetsOf('scp a.txt myhost:file.txt'), [], 'host:path is not a local path')
})

test('a pathological wildcard costs polynomial time', () => {
  const pattern = globRegExp(`${'*a'.repeat(12)}b`)
  const started = process.hrtime.bigint()
  assert.equal(pattern.test(`${'a'.repeat(40)}c`), false)
  const spent = Number(process.hrtime.bigint() - started) / 1e6
  assert.ok(spent < 50, `a 12-star pattern took ${spent.toFixed(1)}ms`)
})

test('a one-line edit in a large file stays exact', () => {
  const before = `${Array.from({ length: 2500 }, (_, index) => `line ${index}`).join('\n')}\n`
  const after = before.replace('line 1000\n', 'line 1000 changed\n')
  const compared = compareText(before, after)
  assert.equal(compared.coarse, false, 'the comparison no longer degrades')
  assert.equal(compared.added, 1)
  assert.equal(compared.deleted, 1)
  assert.equal(compared.hunks.length, 1)
  assert.ok(compared.hunks[0].lines.length <= 2 * 3 + 2, 'context stays bounded')
})

test('a PowerShell rename, move, path alias, and New-Item -Name declare real write targets', () => {
  assert.deepEqual(targetsOf('Rename-Item old.txt new.txt'), ['old.txt', 'new.txt'])
  assert.deepEqual(targetsOf('Move-Item a.txt b.txt'), ['a.txt', 'b.txt'])
  assert.deepEqual(targetsOf('Set-Content -PSPath out.txt hello'), ['out.txt'])
  assert.deepEqual(targetsOf('New-Item -Name foo.txt -ItemType File'), ['foo.txt'])
})

test('git restore, tar, Bun.write, bare home, escapes, and a backslash here-doc resolve real targets', () => {
  assert.deepEqual(targetsOf('git restore README'), ['README'])
  assert.deepEqual(targetsOf('tar -cfout.tar src'), ['out.tar'])
  assert.deepEqual(targetsOf("Bun.write('out.txt', data)"), ['out.txt'])
  assert.deepEqual(targetsOf('echo hi \\> out.txt'), [])
  assert.deepEqual(targetsOf('cat > a\\ b.txt'), ['a b.txt'])
  assert.deepEqual(targetsOf('cat <<\\EOF\na > b\nEOF\nrm after.txt'), ['after.txt'])
  const home = shellTargets('cd ~ && touch a.txt', 'D:\\W', 'C:\\T', 'C:\\H')
  assert.deepEqual(home.paths, ['C:\\H\\a.txt'])
  const prefixed = shellTargets('npm --prefix sub install', 'D:\\W', 'C:\\T', 'C:\\H').paths
  assert.ok(prefixed.includes(join('D:\\W', 'sub', 'package-lock.json')))
})
