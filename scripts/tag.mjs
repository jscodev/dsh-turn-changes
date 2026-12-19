// 按 package.json 的 version 在当前提交创建 v<version> 标签并推送到 origin。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (!version) {
  console.error('package.json 缺少 version 字段')
  process.exit(1)
}

const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })

if (git(['status', '--porcelain']).trim()) {
  console.error('工作区有未提交改动，请先提交后再创建 tag')
  process.exit(1)
}

const tag = `v${version}`
if (git(['tag', '--list', tag]).trim()) {
  console.error(`tag ${tag} 已存在`)
  process.exit(1)
}

execFileSync('git', ['tag', '-a', tag, '-m', version], { cwd: root, stdio: 'inherit' })
try {
  execFileSync('git', ['push', 'origin', tag], { cwd: root, stdio: 'inherit' })
} catch {
  execFileSync('git', ['tag', '-d', tag], { cwd: root, stdio: 'inherit' })
  console.error(`推送 tag ${tag} 失败，已删除本地 tag`)
  process.exit(1)
}
console.log(`已创建并推送 tag ${tag}`)
