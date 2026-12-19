/**
 * Unit tests for the write-target extractor. The integration suite proves the
 * card behaves; these pin down exactly which commands declare which paths, so
 * a parser regression is caught without a fake host.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { globRegExp, keyOf, shellTargets } from '../../lib/evidence.js'

const cwd = 'D:\\work\\proj'
const temp = 'D:\\tmp'
const home = 'D:\\home'

/**
 * Resolve the targets one command text declares.
 * @param {string} text - command text.
 * @returns {{paths: string[], globs: string[]}} resolved targets.
 */
const targets = (text) => shellTargets(text, cwd, temp, home)

/**
 * The exact target paths of one command text.
 * @param {string} text - command text.
 * @returns {string[]} absolute paths.
 */
const pathsOf = (text) => targets(text).paths

test('a runner with no declared output has no evidence', () => {
  assert.deepEqual(pathsOf('node scripts/generate.js'), [])
  assert.deepEqual(pathsOf('python tools/gen.py'), [])
  assert.deepEqual(pathsOf('npx tsc -p tsconfig.json'), [])
  assert.deepEqual(pathsOf('npm run build'), [])
})

test('an output flag declares a target for any command', () => {
  assert.deepEqual(pathsOf('node gen.js --out out.md'), [join(cwd, 'out.md')])
  assert.deepEqual(pathsOf('node gen.js --output=out.md'), [join(cwd, 'out.md')])
  assert.deepEqual(pathsOf('gcc -o app.exe main.c'), [join(cwd, 'app.exe')])
  // A read-only command with no writer never reaches the parser in practice;
  // the parser itself still separates the flag value from other arguments.
  assert.deepEqual(pathsOf('node gen.js --outdir build'), [join(cwd, 'build')])
})

test('a redirection declares its destination', () => {
  assert.deepEqual(pathsOf('cat > notes.md <<EOF'), [join(cwd, 'notes.md')])
  assert.deepEqual(pathsOf('echo hi >> "log file.txt"'), [join(cwd, 'log file.txt')])
  assert.deepEqual(pathsOf('node gen.js 2> err.log'), [join(cwd, 'err.log')])
  // A descriptor duplication is not a path.
  assert.deepEqual(pathsOf('make 2>&1'), [])
})

test('write commands declare their path arguments', () => {
  assert.deepEqual(pathsOf('rm -rf dist'), [join(cwd, 'dist')])
  assert.deepEqual(pathsOf('touch new.md'), [join(cwd, 'new.md')])
  assert.deepEqual(pathsOf('tee out.txt'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('mv old.js new.js'), [join(cwd, 'old.js'), join(cwd, 'new.js')])
  assert.deepEqual(pathsOf('sed -i s/a/b/ src/x.js'), [join(cwd, 'src', 'x.js')])
  assert.deepEqual(pathsOf('sed -i -e s/a/b/ src/x.js'), [join(cwd, 'src', 'x.js')])
  assert.deepEqual(pathsOf('chmod 755 script.sh'), [join(cwd, 'script.sh')])
  assert.deepEqual(pathsOf('chown user:group data.txt'), [join(cwd, 'data.txt')])
})

test('a copy declares only its destination', () => {
  assert.deepEqual(pathsOf('cp a.js b.js'), [join(cwd, 'b.js')])
  assert.deepEqual(pathsOf('cp -r src dist'), [join(cwd, 'dist')])
})

test('a git path argument is evidence only where git takes paths', () => {
  assert.deepEqual(pathsOf('git checkout -- src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('git rm doomed.js'), [join(cwd, 'doomed.js')])
  // A branch name is not a path.
  assert.deepEqual(pathsOf('git checkout main'), [])
  // A patch file is read; the files it touches are inside the patch.
  assert.deepEqual(pathsOf('git apply fix.patch'), [])
})

test('git -C resolves its paths against that directory', () => {
  assert.deepEqual(pathsOf('git -C sub checkout -- src/app.js'), [join(cwd, 'sub', 'src', 'app.js')])
})

test('an index-only git command declares no working-tree path', () => {
  assert.deepEqual(pathsOf('git restore --staged src/app.js'), [])
  assert.deepEqual(pathsOf('git reset HEAD -- src/app.js'), [])
  assert.deepEqual(pathsOf('git restore src/app.js'), [join(cwd, 'src', 'app.js')])
})

test('a PowerShell switch takes no value while a value option does', () => {
  assert.deepEqual(pathsOf('Remove-Item -Recurse gen'), [join(cwd, 'gen')])
  assert.deepEqual(pathsOf('Set-Content -Path a.txt -Value b'), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('New-Item -ItemType Directory -Path gen'), [join(cwd, 'gen')])
})

test('copies declare the destination and renames declare both sides', () => {
  assert.deepEqual(pathsOf("fs.copyFileSync('a.txt', 'b.txt')"), [join(cwd, 'b.txt')])
  assert.deepEqual(pathsOf("fs.renameSync('a.txt', 'b.txt')"), [join(cwd, 'a.txt'), join(cwd, 'b.txt')])
  assert.deepEqual(pathsOf("shutil.copy('a', 'b')"), [join(cwd, 'b')])
  assert.deepEqual(pathsOf("Deno.writeTextFile('x.txt', 'y')"), [join(cwd, 'x.txt')])
  assert.deepEqual(pathsOf("os.remove('x.txt')"), [join(cwd, 'x.txt')])
})

test('a creating archive declares the archive file, extraction does not', () => {
  assert.deepEqual(pathsOf('tar -czf out.tgz src'), [join(cwd, 'out.tgz')])
  assert.deepEqual(pathsOf('tar --create --file=out.tgz src'), [join(cwd, 'out.tgz')])
  assert.deepEqual(pathsOf('tar -xzf in.tgz -C gen'), [])
  assert.deepEqual(pathsOf('zip -r out.zip src'), [join(cwd, 'out.zip')])
  assert.deepEqual(pathsOf('7z a out.7z src'), [join(cwd, 'out.7z')])
  assert.deepEqual(pathsOf('7z x in.7z'), [])
})

test('a code body has no redirection targets', () => {
  const found = shellTargets('if (a > b) {}\nconst c = x >= y', cwd, temp, home, { redirects: false })
  assert.deepEqual(found.paths, [])
})

test('a Windows-style flag is not the copy destination', () => {
  assert.deepEqual(pathsOf('robocopy src dest /MIR'), [join(cwd, 'dest')])
})

test('a package manager install declares its lockfiles', () => {
  const found = pathsOf('npm install')
  assert.ok(found.includes(join(cwd, 'package-lock.json')))
  assert.ok(found.includes(join(cwd, 'pnpm-lock.yaml')))
  assert.deepEqual(pathsOf('npm run build'), [])
  assert.deepEqual(
    pathsOf('npm --prefix packages/app install'),
    ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
      .map(name => join(cwd, 'packages', 'app', name)),
  )
  assert.deepEqual(
    pathsOf('pnpm -C packages/lib install'),
    ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
      .map(name => join(cwd, 'packages', 'lib', name)),
  )
})

test('a formatter declares the files it rewrites, not a check-only run', () => {
  assert.deepEqual(pathsOf('prettier --write src'), [join(cwd, 'src')])
  assert.deepEqual(pathsOf('eslint --fix src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('black tools'), [join(cwd, 'tools')])
  assert.deepEqual(pathsOf('gofmt -w main.go'), [join(cwd, 'main.go')])
  assert.deepEqual(pathsOf('dprint fmt src'), [join(cwd, 'src')])
  assert.deepEqual(pathsOf('prettier --check src'), [])
  assert.deepEqual(pathsOf('black --check tools'), [])
  assert.deepEqual(pathsOf('dprint check'), [])
})

test('file-writing APIs declare their literal path', () => {
  assert.deepEqual(pathsOf("require('node:fs').writeFileSync('written.txt', 'x')"), [join(cwd, 'written.txt')])
  assert.deepEqual(pathsOf("open('out.csv', 'w').write('x')"), [join(cwd, 'out.csv')])
  // A read mode is not a write.
  assert.deepEqual(pathsOf("open('in.csv', 'r').read()"), [])
})

test('a nested shell command line is parsed as commands', () => {
  assert.deepEqual(pathsOf('bash -lc "echo x > y.txt"'), [join(cwd, 'y.txt')])
  assert.deepEqual(pathsOf('cmd /c "del y.txt"'), [join(cwd, 'y.txt')])
})

test('a pathological star run collapses instead of backtracking', () => {
  const source = globRegExp(`${'*'.repeat(500)}x`).source
  assert.ok(source.length < 100, `star run not collapsed: ${source.length}`)
})

test('cd changes what a later relative target resolves against', () => {
  assert.deepEqual(pathsOf('cd sub && rm x.js'), [join(cwd, 'sub', 'x.js')])
})

test('a wildcard target becomes a glob', () => {
  const found = targets('node gen.js --out "src/birth*.js"')
  assert.deepEqual(found.paths, [])
  assert.equal(found.globs.length, 1)
  assert.equal(globRegExp(found.globs[0]).test(join(cwd, 'src', 'birth1.js').replaceAll('\\', '/')), true)
  assert.equal(globRegExp(found.globs[0]).test(join(cwd, 'other', 'birth1.js').replaceAll('\\', '/')), false)
})

test('a recursive glob crosses directories and a single star does not', () => {
  assert.equal(globRegExp('**/*.js').test('a/b/c.js'), true)
  assert.equal(globRegExp('src/*.js').test('src/a.js'), true)
  assert.equal(globRegExp('src/*.js').test('src/deep/a.js'), false)
})

test('keyOf folds case only on Windows', () => {
  const key = keyOf('D:\\Work\\A.js')
  if (process.platform === 'win32') assert.equal(key, 'd:/work/a.js')
  else assert.equal(key, 'D:/Work/A.js')
})

test('temp and home shorthands expand before a target resolves', () => {
  const expect = (text, expected) => {
    assert.deepEqual(pathsOf(text).map(keyOf), expected.map(keyOf))
  }
  expect('touch %TEMP%/a.txt', [join(temp, 'a.txt')])
  expect('touch %TMP%\\b.txt', [join(temp, 'b.txt')])
  expect('touch $env:TEMP/c.txt', [join(temp, 'c.txt')])
  expect('touch $TEMP/d.txt', [join(temp, 'd.txt')])
  expect('touch $HOME/e.txt', [join(home, 'e.txt')])
  expect('touch ${HOME}/f.txt', [join(home, 'f.txt')])
  expect('touch $env:USERPROFILE\\g.txt', [join(home, 'g.txt')])
  expect('touch %USERPROFILE%/h.txt', [join(home, 'h.txt')])
  expect('touch ~/i.txt', [join(home, 'i.txt')])
  expect('touch ~\\j.txt', [join(home, 'j.txt')])
})

test('a Git Bash drive path maps to its Windows drive', { skip: process.platform !== 'win32' && 'Windows drive-letter path semantics' }, () => {
  assert.deepEqual(pathsOf('touch /d/work/x.js'), ['D:\\work\\x.js'])
})

test('a command at the target cap is not marked truncated', () => {
  const names = Array.from({ length: 4096 }, (_, index) => `f${index}.txt`)
  const found = targets(`touch ${names.join(' ')}`)
  assert.equal(found.truncated, false)
  assert.equal(found.paths.length, 4096)
})

test('a command past the target cap stops collecting and reports truncation', () => {
  const names = Array.from({ length: 4100 }, (_, index) => `f${index}.txt`)
  const found = targets(`touch ${names.join(' ')}`)
  assert.equal(found.truncated, true)
  assert.equal(found.paths.length, 4096)
})

test('a single-character wildcard matches one character and backslashes normalise', () => {
  assert.equal(globRegExp('a?c.js').test('abc.js'), true)
  assert.equal(globRegExp('a?c.js').test('ac.js'), false)
  assert.equal(globRegExp('a?c.js').test('abbc.js'), false)
  assert.equal(globRegExp('src\\*.js').test('src/a.js'), true)
  assert.equal(globRegExp('src/**/*.js').test('src/a/b.js'), true)
  assert.equal(globRegExp('src/**/*.js').test('src/a.js'), true)
})

test('a wrapper, leading assignment, or executable path still resolves the real command', () => {
  assert.deepEqual(pathsOf('sudo rm a.js'), [join(cwd, 'a.js')])
  assert.deepEqual(pathsOf('FOO=1 timeout 5 node gen.js --out out.md'), [join(cwd, 'out.md')])
  assert.deepEqual(pathsOf('C:\\tools\\rm.exe b.js'), [join(cwd, 'b.js')])
})

test('nested shells and stream redirections declare only real files', () => {
  assert.deepEqual(pathsOf('sh -c "rm x.js"'), [join(cwd, 'x.js')])
  assert.deepEqual(pathsOf('pwsh -Command "Set-Content -Path p.txt -Value hi"'), [join(cwd, 'p.txt')])
  assert.deepEqual(pathsOf('echo hi &> all.log'), [join(cwd, 'all.log')])
  assert.deepEqual(pathsOf('echo hi >2'), [])
  assert.deepEqual(
    pathsOf("cat > f.txt <<-'EOF'\n\t> ghost.txt\n\tEOF\nrm after.js"),
    [join(cwd, 'f.txt'), join(cwd, 'after.js')],
  )
})

test('PowerShell cmdlets take attached paths and destination parameters', () => {
  assert.deepEqual(pathsOf('Add-Content -Path:log.txt -Value "hello world"'), [join(cwd, 'log.txt')])
  assert.deepEqual(pathsOf('Out-File out.txt'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('Export-Csv -Path data.csv -NoTypeInformation'), [join(cwd, 'data.csv')])
  assert.deepEqual(pathsOf('Remove-Item -ErrorAction:SilentlyContinue -Path "a b.txt"'), [join(cwd, 'a b.txt')])
  assert.deepEqual(pathsOf('Copy-Item -Path from.txt -Destination to.txt'), [join(cwd, 'to.txt')])
  assert.deepEqual(pathsOf('Expand-Archive -Path in.zip -DestinationPath out'), [join(cwd, 'out')])
})

test('git worktree, explicit path markers, and package manager writes are declared', () => {
  assert.deepEqual(pathsOf('git mv old.js new.js'), [join(cwd, 'old.js'), join(cwd, 'new.js')])
  assert.deepEqual(pathsOf('git restore --staged --worktree src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('git checkout main -- src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('git stash push -- src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('git clean -fd'), [])
  const locks = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    .map(name => join(cwd, name))
  assert.deepEqual(pathsOf('yarn'), locks)
  assert.deepEqual(pathsOf('bun add x'), locks)
  assert.deepEqual(pathsOf('npm version patch'), [...locks, join(cwd, 'package.json')])
  assert.deepEqual(pathsOf('npm init -y'), [...locks, join(cwd, 'package.json')])
})

test('formatter defaults, check flags, and value options', () => {
  assert.deepEqual(pathsOf('stylelint --fix a.css'), [join(cwd, 'a.css')])
  assert.deepEqual(pathsOf('isort src'), [join(cwd, 'src')])
  assert.deepEqual(pathsOf('rustfmt --check a.rs'), [])
  assert.deepEqual(pathsOf('prettier --config p.json --write src'), [join(cwd, 'src')])
  assert.deepEqual(pathsOf('eslint --fix --rule x:y src'), [join(cwd, 'src')])
})

test('write and move APIs cover Python, pandas, and open modes', () => {
  assert.deepEqual(pathsOf("df.to_csv('out.csv')"), [join(cwd, 'out.csv')])
  assert.deepEqual(pathsOf("shutil.rmtree('dist')"), [join(cwd, 'dist')])
  assert.deepEqual(pathsOf("fs.mkdirSync('gen')"), [join(cwd, 'gen')])
  assert.deepEqual(pathsOf("open('log.txt', 'a')"), [join(cwd, 'log.txt')])
  assert.deepEqual(pathsOf("open('new.txt', 'x')"), [join(cwd, 'new.txt')])
  assert.deepEqual(pathsOf("open('in.txt', 'r')"), [])
  assert.deepEqual(pathsOf("shutil.move('a.js', 'b.js')"), [join(cwd, 'a.js'), join(cwd, 'b.js')])
  assert.deepEqual(pathsOf("os.rename('c', 'd')"), [join(cwd, 'c'), join(cwd, 'd')])
})

test('output flag spellings, archives, and destination-only commands', () => {
  assert.deepEqual(pathsOf('node gen.js --save-to dist/report.md'), [join(cwd, 'dist', 'report.md')])
  assert.deepEqual(pathsOf('node gen.js --dest=out.bin'), [join(cwd, 'out.bin')])
  assert.deepEqual(pathsOf('node gen.js --out='), [])
  assert.deepEqual(pathsOf('node gen.js --out --flag'), [])
  assert.deepEqual(pathsOf('tar --create --file out.tgz src'), [join(cwd, 'out.tgz')])
  assert.deepEqual(pathsOf('7z u out.7z src'), [join(cwd, 'out.7z')])
  assert.deepEqual(pathsOf('install -m 644 a.sh b.sh'), [join(cwd, 'b.sh')])
  assert.deepEqual(pathsOf('xcopy src dest /E'), [join(cwd, 'dest')])
  assert.deepEqual(pathsOf('ln -s a.txt link.txt'), [join(cwd, 'link.txt')])
  assert.deepEqual(pathsOf('rsync -a src dst'), [join(cwd, 'dst')])
})

test('symbolic chmod, chgrp, and perl/ruby in-place edits', () => {
  assert.deepEqual(pathsOf('chmod u+x run.sh'), [join(cwd, 'run.sh')])
  assert.deepEqual(pathsOf('chgrp staff data.txt'), [join(cwd, 'data.txt')])
  assert.deepEqual(pathsOf("perl -pi -e 's/a/b/' a.js"), [join(cwd, 'a.js')])
  assert.deepEqual(pathsOf("ruby -i -e 'puts 1' x.rb"), [join(cwd, 'x.rb')])
})

test('blank input, overlong paths, and unexpanded variables declare nothing', () => {
  assert.deepEqual(shellTargets('', cwd, temp, home), { paths: [], globs: [], truncated: false })
  assert.deepEqual(shellTargets(undefined, cwd, temp, home).paths, [])
  assert.deepEqual(pathsOf(`touch ${'a'.repeat(4100)}`), [])
  assert.deepEqual(pathsOf('touch $OUT'), [])
  assert.deepEqual(pathsOf('touch %OUT%'), [])
})

test('a literal path assigned in the same text resolves where its variable is used', () => {
  assert.deepEqual(pathsOf("$p = 'a.txt'\nRemove-Item -LiteralPath $p -Force"), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf("$p='a.txt'\nRemove-Item -LiteralPath:$p"), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf("$p='sub/a.txt'\nSet-Content -Path $p -Value x"), [join(cwd, 'sub', 'a.txt')])
  assert.deepEqual(pathsOf('$p = "a.txt"\nRemove-Item "$p"'), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf("$env:X='sub/a.txt'\nRemove-Item $env:X"), [join(cwd, 'sub', 'a.txt')])
  assert.deepEqual(pathsOf("cd sub\n$p='a.txt'\nrm $p"), [join(cwd, 'sub', 'a.txt')])
  assert.deepEqual(pathsOf("p=out.txt\necho hi > $p"), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf("p='a.txt'; rm ${p}"), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf("export p='sub/a.txt'; rm \"$p\""), [join(cwd, 'sub', 'a.txt')])
  assert.deepEqual(pathsOf('set "p=D:\\\\work\\\\proj\\\\x.txt" & del %p%'), ['D:\\work\\proj\\x.txt'])
  assert.deepEqual(pathsOf("$p = 'a.txt'\nsudo rm $p"), [join(cwd, 'a.txt')])
})

test('a non-literal, block-scoped, or reassigned variable is never guessed', () => {
  assert.deepEqual(pathsOf("$p = 'a.txt'\n$p = $other\nRemove-Item $p"), [])
  assert.deepEqual(pathsOf("$p = 'a.txt'\nif ($x) { $p = 'b.txt' }\nRemove-Item $p"), [])
  assert.deepEqual(pathsOf("$p = 'a.txt'\nRemove-Item $p.name"), [])
  assert.deepEqual(pathsOf("$p = 'a b.txt'\nRemove-Item $p"), [])
  assert.deepEqual(pathsOf("$p = 'dir/*.txt'\nRemove-Item $p"), [])
  assert.deepEqual(pathsOf("p='a.txt'; rm $p.txt"), [])
  assert.deepEqual(pathsOf("Remove-Item $p\n$p = 'a.txt'"), [])
  assert.deepEqual(
    pathsOf("$p = 'a.txt'\nRemove-Item $p\n$p = Get-Item b.txt\nRemove-Item $p"),
    [join(cwd, 'a.txt')],
  )
})

test('the delete of an absolute literal held in a variable is captured', () => {
  const target = 'D:\\work\\other\\cap.md'
  const backup = 'D:\\work\\proj\\.agent\\.tmp\\cap.bak.md'
  const text = [
    `$p='${target}'`,
    `$b='${backup}'`,
    "if ((Get-Content -LiteralPath $p -TotalCount 1) -notmatch 'maker=session-x') { exit 1 }",
    'Copy-Item -LiteralPath $p -Destination $b -Force',
    'Remove-Item -LiteralPath $p -Force',
    'Remove-Item -LiteralPath $b -Force',
  ].join('\n')
  assert.deepEqual(pathsOf(text).map(keyOf).sort(), [backup, target].map(keyOf).sort())
})

test('cd without target, pushd, separators, and incomplete redirections', () => {
  assert.deepEqual(pathsOf('cd && rm x.js'), [join(cwd, 'x.js')])
  assert.deepEqual(pathsOf('cd - && rm y.js'), [join(cwd, 'y.js')])
  assert.deepEqual(pathsOf('pushd sub && rm z.js'), [join(cwd, 'sub', 'z.js')])
  assert.deepEqual(pathsOf('sleep 1 & rm bg.js'), [join(cwd, 'bg.js')])
  assert.deepEqual(pathsOf('false || rm or.js'), [join(cwd, 'or.js')])
  assert.deepEqual(pathsOf('cat in.txt | tee out.txt'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('echo hi >'), [])
  assert.deepEqual(pathsOf("cat > 'a b.txt'"), [join(cwd, 'a b.txt')])
  assert.deepEqual(pathsOf('cat <<END\nrm ghost.js'), [])
  assert.deepEqual(pathsOf('touch .'), [cwd])
})

test('built-in path command aliases and local copy destinations', () => {
  assert.deepEqual(pathsOf('del a.txt'), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('erase b.txt'), [join(cwd, 'b.txt')])
  assert.deepEqual(pathsOf('rmdir dist'), [join(cwd, 'dist')])
  assert.deepEqual(pathsOf('rd dist2'), [join(cwd, 'dist2')])
  assert.deepEqual(pathsOf('mkdir gen'), [join(cwd, 'gen')])
  assert.deepEqual(pathsOf('md gen2'), [join(cwd, 'gen2')])
  assert.deepEqual(pathsOf('truncate log.txt'), [join(cwd, 'log.txt')])
  assert.deepEqual(pathsOf('unlink old.txt'), [join(cwd, 'old.txt')])
  assert.deepEqual(pathsOf('move a.js b.js'), [join(cwd, 'a.js'), join(cwd, 'b.js')])
  assert.deepEqual(pathsOf('rename c.js d.js'), [join(cwd, 'c.js'), join(cwd, 'd.js')])
  assert.deepEqual(pathsOf('ren e.js f.js'), [join(cwd, 'e.js'), join(cwd, 'f.js')])
  assert.deepEqual(pathsOf('copy a.js b.js'), [join(cwd, 'b.js')])
  assert.deepEqual(pathsOf('scp local.js user@host:/tmp/remote'), [])
  assert.deepEqual(pathsOf('scp user@host:/tmp/remote local.js'), [join(cwd, 'local.js')])
})

test('remaining PowerShell cmdlets and in-place script file exclusions', () => {
  assert.deepEqual(pathsOf('Clear-Content notes.txt'), [join(cwd, 'notes.txt')])
  assert.deepEqual(pathsOf('Set-Item -Path p.txt -Value x'), [join(cwd, 'p.txt')])
  assert.deepEqual(pathsOf('Move-Item -Path a.txt -Destination b.txt'), [join(cwd, 'b.txt'), join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('Export-Clixml -Path d.xml'), [join(cwd, 'd.xml')])
  assert.deepEqual(pathsOf('sed -i -f script.sed a.js'), [join(cwd, 'a.js')])
  assert.deepEqual(pathsOf('sed --in-place --expression s/a/b/ b.js'), [join(cwd, 'b.js')])
  assert.deepEqual(pathsOf('git clean --dry-run src/app.js'), [])
  assert.deepEqual(pathsOf('git clean -fd -- src/app.js'), [join(cwd, 'src', 'app.js')])
})

test('output flag variants and remaining package manager writes', () => {
  assert.deepEqual(pathsOf('node gen.js --output out.md'), [join(cwd, 'out.md')])
  assert.deepEqual(pathsOf('node gen.js --outdir=build'), [join(cwd, 'build')])
  assert.deepEqual(pathsOf('node gen.js --target dist'), [join(cwd, 'dist')])
  assert.deepEqual(pathsOf('node gen.js -O dir'), [join(cwd, 'dir')])
  assert.deepEqual(pathsOf('Copy-Item from.txt to.txt'), [join(cwd, 'to.txt')])
  assert.deepEqual(pathsOf('Expand-Archive in.zip outdir'), [join(cwd, 'outdir')])
  const locks = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    .map(name => join(cwd, name))
  assert.deepEqual(pathsOf('pnpm install'), locks)
  assert.deepEqual(pathsOf('npm ci'), locks)
  assert.deepEqual(pathsOf('npm dedupe'), locks)
  assert.deepEqual(pathsOf('npm prune'), locks)
  assert.deepEqual(pathsOf('npm link'), locks)
  assert.deepEqual(pathsOf('npm uninstall x'), locks)
  assert.deepEqual(pathsOf('npm update'), locks)
  assert.deepEqual(pathsOf('yarn remove x'), locks)
  assert.deepEqual(pathsOf('npm pkg set name=x'), [...locks, join(cwd, 'package.json')])
})

test('here-document headers keep same-line redirections and code bodies ignore <<', () => {
  assert.deepEqual(pathsOf('cat <<EOF > out.txt\nhello > ghost.txt\nEOF'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('cat <<EOF | tee out.txt\nhello\nEOF'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('cat <<< "x"\nrm -rf a.txt'), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('sed -i --expression=s/a/b/ f.js'), [join(cwd, 'f.js')])
  assert.deepEqual(pathsOf("sed -i -e's/a/b/' g.js"), [join(cwd, 'g.js')])
  assert.deepEqual(pathsOf('Set-Content -Value:hello out.txt'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('Set-Content -Path out.txt hello'), [join(cwd, 'out.txt')])
  const code = shellTargets(
    "x = a << 2\nrequire('fs').writeFileSync('out.txt', 'x')",
    cwd,
    temp,
    home,
    { redirects: false },
  )
  assert.deepEqual(code.paths, [join(cwd, 'out.txt')])
})

test('wrapper values, git -c, attached PowerShell destinations, switches, dprint, and chmod symbols', () => {
  assert.deepEqual(pathsOf('timeout 5 rm x.js'), [join(cwd, 'x.js')])
  assert.deepEqual(pathsOf('nice -n 5 rm y.js'), [join(cwd, 'y.js')])
  assert.deepEqual(pathsOf('sudo -u root rm z.js'), [join(cwd, 'z.js')])
  assert.deepEqual(pathsOf('env FOO=1 rm w.js'), [join(cwd, 'w.js')])
  assert.deepEqual(pathsOf('git -c core.autocrlf=false checkout -- src/app.js'), [join(cwd, 'src', 'app.js')])
  assert.deepEqual(pathsOf('Copy-Item -Path from.txt -Destination:to.txt'), [join(cwd, 'to.txt')])
  assert.deepEqual(pathsOf('Copy-Item -Path from.txt -Destination=out.txt'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('Export-Csv -NoTypeInformation -Path data.csv'), [join(cwd, 'data.csv')])
  assert.deepEqual(pathsOf('dprint format src/gen.ts'), [join(cwd, 'src', 'gen.ts')])
  assert.deepEqual(pathsOf('dprint fmt --check src/gen.ts'), [])
  assert.deepEqual(pathsOf('chmod a=rwx run.sh'), [join(cwd, 'run.sh')])
  assert.deepEqual(pathsOf('chmod u+x,g-w tool.sh'), [join(cwd, 'tool.sh')])
})

test('PowerShell rename, move, path aliases, and New-Item -Name are declared', () => {
  assert.deepEqual(pathsOf('Rename-Item old.txt new.txt'), [join(cwd, 'old.txt'), join(cwd, 'new.txt')])
  assert.deepEqual(
    pathsOf('Rename-Item -Path src/a.txt -NewName b.txt'),
    [join(cwd, 'src', 'a.txt'), join(cwd, 'src', 'b.txt')],
  )
  assert.deepEqual(pathsOf('Move-Item a.txt b.txt'), [join(cwd, 'a.txt'), join(cwd, 'b.txt')])
  assert.deepEqual(pathsOf('Move-Item a.txt -Destination b.txt'), [join(cwd, 'b.txt'), join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('Set-Content -PSPath out.txt hi'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('Set-Content -LP out.txt hi'), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('New-Item -Name foo.txt -ItemType File'), [join(cwd, 'foo.txt')])
  assert.deepEqual(
    pathsOf('New-Item -Path src -Name gen.txt'),
    [join(cwd, 'src'), join(cwd, 'src', 'gen.txt')],
  )
})

test('git restore bare paths and option values do not misattribute', () => {
  assert.deepEqual(pathsOf('git restore README'), [join(cwd, 'README')])
  assert.deepEqual(pathsOf('git restore --source HEAD README'), [join(cwd, 'README')])
  assert.deepEqual(pathsOf('git restore -s origin/main README'), [join(cwd, 'README')])
  assert.deepEqual(pathsOf('git restore --worktree README'), [join(cwd, 'README')])
  assert.deepEqual(pathsOf('git restore --staged README'), [])
})

test('tar attached archive names, Bun.write, bare home, and escaped redirections', () => {
  assert.deepEqual(pathsOf('tar -cfout.tar src'), [join(cwd, 'out.tar')])
  assert.deepEqual(pathsOf('tar -f out.tar -c src'), [join(cwd, 'out.tar')])
  assert.deepEqual(pathsOf("Bun.write('out.txt', data)"), [join(cwd, 'out.txt')])
  assert.deepEqual(pathsOf('cd ~ && touch a.txt'), [join(home, 'a.txt')])
  assert.deepEqual(pathsOf('echo hi \\> out.txt'), [])
  assert.deepEqual(pathsOf('cat > a\\ b.txt'), [join(cwd, 'a b.txt')])
})

test('a backslash-quoted here-document terminator hides its body', () => {
  assert.deepEqual(
    pathsOf('cat <<\\EOF\na > b\nEOF\nrm after.txt'),
    [join(cwd, 'after.txt')],
  )
})

test('every wrapper, nested shell, and wrapper value option still resolves the real command', () => {
  for (const [command, expected] of [
    ['doas rm a.js', 'a.js'],
    ['time rm a.js', 'a.js'],
    ['nohup rm a.js', 'a.js'],
    ['command rm a.js', 'a.js'],
    ['exec rm a.js', 'a.js'],
    ['ionice -c 2 rm a.js', 'a.js'],
    ['winpty rm a.js', 'a.js'],
    ['xvfb-run -a rm a.js', 'a.js'],
    ['stdbuf -o L rm a.js', 'a.js'],
    ['setsid rm a.js', 'a.js'],
    ['builtin rm a.js', 'a.js'],
    ['pnpx rm a.js', 'a.js'],
    ['bunx rm a.js', 'a.js'],
    ['doas -u root rm a.js', 'a.js'],
    ['zsh -c "rm a.js"', 'a.js'],
    ['dash -c "rm b.js"', 'b.js'],
    ['ksh -c "rm c.js"', 'c.js'],
    ['powershell -Command "Remove-Item d.js"', 'd.js'],
    ['bash -c "bash -c \\"rm deep.js\\""', 'deep.js'],
  ]) {
    assert.deepEqual(pathsOf(command), [join(cwd, expected)], command)
  }
  for (const [command, expected] of [
    ['sudo -C /etc/x.conf rm a.js', 'a.js'],
    ['sudo -u root rm a.js', 'a.js'],
    ['doas -C /etc/doas.conf rm a.js', 'a.js'],
    ['env -u HOME rm a.js', 'a.js'],
    ['ionice -n 5 rm b.js', 'b.js'],
    ['timeout -s KILL 5 rm c.js', 'c.js'],
    ['stdbuf -e L rm d.js', 'd.js'],
    ['xvfb-run -s "-screen 0" rm e.js', 'e.js'],
  ]) {
    assert.deepEqual(pathsOf(command), [join(cwd, expected)], command)
  }
})

test('non-in-place scripts declare nothing while fixer tables and check flags decide writes', () => {
  for (const command of [
    'sed s/a/b/ a.js',
    'perl -pe "s/a/b/" a.js',
    'ruby -e "puts 1" a.rb',
  ]) {
    assert.deepEqual(pathsOf(command), [], command)
  }
  assert.deepEqual(pathsOf('sed -i --file=script.sed a.js'), [join(cwd, 'a.js')])
  for (const [command, expected] of [
    ['biome --write src', ['src']],
    ['oxlint --fix src', ['src']],
    ['ruff --fix src', ['src']],
    ['standard --fix src', ['src']],
    ['clang-format --in-place a.cpp', ['a.cpp']],
    ['rustfmt a.rs', ['a.rs']],
    ['eslint --format json --fix src/app.js', ['src/app.js']],
    ['eslint --plugin react --fix src', ['src']],
    ['biome --write src --style space', ['src']],
  ]) {
    assert.deepEqual(pathsOf(command), expected.map(path => join(cwd, path)), command)
  }
  for (const command of [
    'black --check-only tools',
    'black --diff tools',
    'black --list-different tools',
    'isort --check-only src',
  ]) {
    assert.deepEqual(pathsOf(command), [], command)
  }
})

test('package manager write subcommands, bare invocations, and directory options resolve lockfile directories', () => {
  const locks = project => ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']
    .map(name => join(cwd, ...(project === undefined ? [] : [project]), name))
  for (const command of [
    'npm i', 'npm rm x', 'pnpm up', 'yarn upgrade x', 'pnpm', 'bun',
    'npm --silent install',
  ]) {
    assert.deepEqual(pathsOf(command), locks(), command)
  }
  for (const [command, dir] of [
    ['pnpm --dir packages/lib install', 'packages/lib'],
    ['yarn --cwd packages/ui add x', 'packages/ui'],
    ['pnpm --cwd=packages/lib install', 'packages/lib'],
    ['bun --prefix=packages/y install', 'packages/y'],
    ['npm --prefix packages/app', 'packages/app'],
  ]) {
    assert.deepEqual(pathsOf(command), locks(dir), command)
  }
})

test('file API tables cover all write, copy, move names and quote styles', () => {
  const write = [
    ['fs.writeFile("d.txt", x)', 'd.txt'],
    ['fs.appendFileSync("a.txt", x)', 'a.txt'],
    ['fs.createWriteStream("log.txt")', 'log.txt'],
    ['fs.unlink("u.txt")', 'u.txt'],
    ['fs.rm("r.txt")', 'r.txt'],
    ['fs.rmdir("rd")', 'rd'],
    ['fs.mkdir("mk")', 'mk'],
    ['fs.truncate("tr.txt")', 'tr.txt'],
    ['write_bytes("b.bin")', 'b.bin'],
    ['plt.savefig("plot.png")', 'plot.png'],
    ['model.save("m.h5")', 'm.h5'],
    ['df.to_excel("o.xlsx")', 'o.xlsx'],
    ['df.to_parquet("o.parquet")', 'o.parquet'],
    ['df.to_json("o.json")', 'o.json'],
    ['shutil.rmtree("d")', 'd'],
    ['writeFileSync(`bt.txt`, x)', 'bt.txt'],
  ]
  for (const [command, file] of write) {
    assert.deepEqual(pathsOf(command), [join(cwd, file)], command)
  }
  assert.deepEqual(pathsOf('writeFileSync(`out-${n}.txt`, x)'), [])
  assert.deepEqual(pathsOf('writeFileSync("", x)'), [])
  for (const [command, dest] of [
    ['fs.copyFileSync("a","b")', 'b'],
    ['fs.copyFile("a","b")', 'b'],
    ['fs.copySync("a","b")', 'b'],
    ['open("out.txt", "w")', 'out.txt'],
  ]) {
    assert.deepEqual(pathsOf(command), [join(cwd, dest)], command)
  }
  assert.deepEqual(pathsOf('open("r.txt","r+")'), [])
  for (const [command, from, to] of [
    ['fs.renameSync("a","b")', 'a', 'b'],
    ['fs.rename("a","b")', 'a', 'b'],
    ['fs.moveSync("a","b")', 'a', 'b'],
    ['fs.move("a","b")', 'a', 'b'],
    ['mv("a","b")', 'a', 'b'],
  ]) {
    assert.deepEqual(pathsOf(command), [join(cwd, from), join(cwd, to)], command)
  }
})

test('PowerShell attached aliases, switch lists, and value parameters declare only path targets', () => {
  for (const [command, expected] of [
    ['New-Item -Path:src -Name:gen.txt', ['src', 'src/gen.txt']],
    ['Set-Content -LiteralPath:a.txt -Value x', ['a.txt']],
    ['Set-Content -FilePath:b.txt -Value x', ['b.txt']],
    ['Set-Content -PSPath:c.txt -Value x', ['c.txt']],
    ['Set-Content -LP:d.txt -Value x', ['d.txt']],
    ['Expand-Archive -DestinationPath:out in.zip', ['out']],
    ['Remove-Item -Recurse -Force -Verbose gen', ['gen']],
    ['Move-Item -LiteralPath:a.txt -Destination:b.txt', ['a.txt', 'b.txt']],
    ['Set-Content -Path a.txt -Value b.txt', ['a.txt']],
    ['New-Item -Name nested/foo.txt', ['nested/foo.txt']],
  ]) {
    assert.deepEqual(pathsOf(command), expected.map(path => join(cwd, path)), command)
  }
})

test('git path-like arguments, explicit markers, pre-subcommand options, and shell lexical edges', () => {
  for (const [command, expected] of [
    ['git checkout .gitignore', ['.gitignore']],
    ['git checkout src/foo', ['src/foo']],
    ['git switch feature', []],
    ['git checkout main -- notes', ['notes']],
    ['git clean notes', ['notes']],
    ['git --git-dir .git checkout -- src/a.js', ['src/a.js']],
    ['git --no-pager checkout -- src/a.js', ['src/a.js']],
    ['git mv README', ['README']],
    ['(rm a.js)', ['a.js']],
    ['(cd sub && rm b.js)', ['sub/b.js']],
    ['touch ./a.txt', ['a.txt']],
    ['cd sub && touch ../x.txt', ['x.txt']],
    ['echo hi > a.txt > b.txt', ['a.txt', 'b.txt']],
    ['echo hi 2>> err.log', ['err.log']],
    ['echo hi &>> all.log', ['all.log']],
    ['echo hi >| out.txt', ['out.txt']],
    ['chmod +sx script.sh', ['script.sh']],
    ['chmod -R 755 dir', ['dir']],
    ['C:\\tools\\rm.cmd b.js', ['b.js']],
    ['C:\\tools\\rm.ps1 c.js', ['c.js']],
    ['rm.bat d.js', ['d.js']],
  ]) {
    assert.deepEqual(pathsOf(command), expected.map(path => join(cwd, ...path.split('/'))), command)
  }
  assert.deepEqual(pathsOf('touch ..'), [join(cwd, '..')])
  for (const [command, expected] of [
    ['touch $env:TMP/e.txt', join(temp, 'e.txt')],
    ['touch $TMP/f.txt', join(temp, 'f.txt')],
    ['node gen.js --out-dir build', join(cwd, 'build')],
    ['node gen.js --outfile x.txt', join(cwd, 'x.txt')],
    ['node gen.js --output-file y.txt', join(cwd, 'y.txt')],
    ['node gen.js --outputfile z.txt', join(cwd, 'z.txt')],
    ['node gen.js -o w.txt', join(cwd, 'w.txt')],
    ['node gen.js --destination dst.txt', join(cwd, 'dst.txt')],
  ]) {
    assert.deepEqual(pathsOf(command), [expected], command)
  }
})

test('glob matchers handle single-character wildcards, trailing stars, and separator normalisation', () => {
  assert.equal(globRegExp('a*').test('a'), true)
  assert.equal(globRegExp('*a').test('a'), true)
  assert.equal(globRegExp('src/*.js').test('src\\a.js'), true)
  assert.equal(globRegExp('src/a?.js').test('src/a1.js'), true)
  assert.equal(globRegExp('src/a?.js').test('src/a12.js'), false)
  const found = targets('node gen.js --out "src/a?.js"')
  assert.deepEqual(found.paths, [])
  assert.deepEqual(found.globs, [join(cwd, 'src', 'a?.js')])
  assert.equal(globRegExp(found.globs[0]).test(join(cwd, 'src', 'a1.js').replaceAll('\\', '/')), true)
})

test('every wrapper value option and numeric leading argument still reaches the real command', () => {
  const options = [
    ['sudo', ['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U']],
    ['doas', ['-u', '-C']],
    ['env', ['-u', '-C', '-S']],
    ['nice', ['-n']],
    ['ionice', ['-c', '-n', '-p']],
    ['timeout', ['-s', '-k']],
    ['stdbuf', ['-i', '-o', '-e']],
    ['xvfb-run', ['-n', '-s', '-f', '-e', '-l', '-w']],
  ]
  for (const [command, flags] of options) {
    for (const flag of flags) {
      assert.deepEqual(pathsOf(`${command} ${flag} value rm x.js`), [join(cwd, 'x.js')], `${command} ${flag}`)
    }
  }
  for (const command of [
    'timeout 5 rm x.js',
    'timeout 0.5s rm x.js',
    'nice 5 rm x.js',
    'ionice 2 rm x.js',
    'npx prettier --write src',
  ]) {
    assert.deepEqual(pathsOf(command), [join(cwd, command.startsWith('npx') ? 'src' : 'x.js')], command)
  }
})

test('every formatter value flag and every PowerShell silent switch skips its value', () => {
  const flags = [
    '--loglevel', '--log-level', '--format', '--parser', '--config', '-c',
    '--ignore-path', '--ext', '--cache-location', '--stdin-filepath', '--rule',
    '--plugin', '--print-width', '--tab-width', '--trailing-comma', '--semi',
    '--single-quote', '--no-semi', '--quote-style', '--end-of-line', '--style',
  ]
  for (const flag of flags) {
    assert.deepEqual(pathsOf(`eslint --fix ${flag} value src/app.js`), [join(cwd, 'src', 'app.js')], flag)
  }
  const switches = [
    '-Force', '-Recurse', '-WhatIf', '-Confirm', '-Verbose', '-Debug', '-Passthru',
    '-NoNewline', '-Append', '-Container', '-Leaf', '-Raw', '-Stream', '-Wait',
    '-NoClobber', '-UseBasicParsing', '-AsPlainText', '-ForceDirectory', '-FollowSymlink',
    '-DisableColoring', '-Simulate', '-NoErrorAction', '-NoTypeInformation',
  ]
  for (const sw of switches) {
    assert.deepEqual(pathsOf(`Remove-Item ${sw} x.txt`), [join(cwd, 'x.txt')], sw)
  }
  assert.deepEqual(pathsOf('clang-format -i a.cpp'), [join(cwd, 'a.cpp')])
})

test('git ref shapes separate paths from names and single-dash output flags still declare', () => {
  assert.deepEqual(pathsOf('git checkout feature-1.2'), [])
  assert.deepEqual(pathsOf('git checkout v1.2.3'), [])
  assert.deepEqual(pathsOf('git checkout a.txt'), [join(cwd, 'a.txt')])
  assert.deepEqual(pathsOf('node gen.js -out single.md'), [join(cwd, 'single.md')])
  assert.deepEqual(pathsOf('node gen.js -target=attached.md'), [join(cwd, 'attached.md')])
})
