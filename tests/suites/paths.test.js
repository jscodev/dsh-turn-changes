/**
 * Unit tests for the path labels the card shows.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { locate, toPosix } from '../../lib/paths.js'

const cwd = process.platform === 'win32' ? 'D:\\work\\repo' : '/work/repo'
const home = process.platform === 'win32' ? 'C:\\Users\\u' : '/home/u'
const join = (...parts) => parts.join(process.platform === 'win32' ? '\\' : '/')

test('a file inside the working directory is relative', () => {
  assert.deepEqual(locate(cwd, join(cwd, 'src', 'a.js'), home), { path: 'src/a.js', display: 'src/a.js' })
})

test('a sibling of the working directory keeps its ../ display but an absolute path', () => {
  const sibling = join(cwd, '..', 'notes', 'a.md')
  assert.deepEqual(locate(cwd, sibling, home), { path: toPosix(sibling), display: '../notes/a.md' })
})

test('a file under the home directory outside the workspace shows ~', () => {
  const result = locate(cwd, join(home, '.dsh', 'profile.yml'), home)
  assert.equal(result.display, '~/.dsh/profile.yml')
  assert.equal(toPosix(result.path).endsWith('/.dsh/profile.yml'), true)
})

test('a home path sharing the filesystem root or drive with cwd still shows ~', () => {
  const root = process.platform === 'win32' ? 'C:\\' : '/'
  const sameCwd = join(root, 'work', 'repo')
  const sameHome = join(root, 'home', 'u')
  const result = locate(sameCwd, join(sameHome, '.dsh', 'profile.yml'), sameHome)
  assert.equal(result.display, '~/.dsh/profile.yml')
})

test('toPosix normalises separators', () => {
  assert.equal(toPosix('a\\b\\c'), 'a/b/c')
})

test('a path on another drive outside cwd and home keeps its absolute display', { skip: process.platform !== 'win32' && 'Windows drive-letter path semantics' }, () => {
  const outside = 'E:\\archive\\a.txt'
  assert.deepEqual(locate(cwd, outside, home), { path: 'E:/archive/a.txt', display: 'E:/archive/a.txt' })
})

test('a sibling directory sharing the cwd prefix is not inside the working directory', () => {
  const sibling = join(cwd, '..', 'repo2', 'a.js')
  assert.deepEqual(locate(cwd, sibling, home), { path: toPosix(sibling), display: '../repo2/a.js' })
})

test('a dot-dot-prefixed child inside the cwd is still inside', () => {
  const inside = join(cwd, '..hidden', 'a.js')
  assert.deepEqual(locate(cwd, inside, home), { path: '..hidden/a.js', display: '..hidden/a.js' })
})

test('the working directory parent shows .. while a nested cwd prefers relative labels over ~', () => {
  const parent = join(cwd, '..')
  assert.deepEqual(locate(cwd, parent, home), { path: toPosix(parent), display: '..' })
  const nestedCwd = join(home, 'work', 'repo')
  const inside = join(nestedCwd, 'src', 'a.js')
  assert.deepEqual(locate(nestedCwd, inside, home), { path: 'src/a.js', display: 'src/a.js' })
  const homeFile = join(home, '.dsh', 'profile.yml')
  assert.equal(locate(nestedCwd, homeFile, home).display, '~/.dsh/profile.yml')
})
