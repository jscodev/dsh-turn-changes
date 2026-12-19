#!/usr/bin/env node
// 只读族枚举器：README 排版标准（《通用-规范.md》「对外文档红线（所有仓库）」第 45 条）。
// 成员面＝工作区内本轮标准覆盖的全部 README.md / README.zh-CN.md（正向目录枚举）。
// 违规面＝第 45 条可机械判定的版式项与 npm 徽标动态来源项；发现违规非零退出。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKSPACE = resolve(HERE, '..', '..', '..')
const FAMILIES = new Set(['R-readme-1', 'README-STANDARD'])

const isDir = (p) => {
  try { return statSync(p).isDirectory() } catch { return false }
}
const subdirs = (p) => (existsSync(p) ? readdirSync(p).filter((n) => isDir(join(p, n))).sort() : [])

const members = []
const add = (p) => { if (existsSync(p)) members.push(p) }

// npm 库：每个包的英文主手册与中文译本
for (const d of subdirs(join(WORKSPACE, 'npm库'))) {
  add(join(WORKSPACE, 'npm库', d, 'README.md'))
  add(join(WORKSPACE, 'npm库', d, 'README.zh-CN.md'))
}
// gitee 库：各仓根 README 与 simple-map-monorepo 各子包 README
for (const d of subdirs(join(WORKSPACE, 'gitee库'))) add(join(WORKSPACE, 'gitee库', d, 'README.md'))
const simpleMapPkgs = join(WORKSPACE, 'gitee库', 'simple-map-monorepo', 'packages')
for (const d of subdirs(simpleMapPkgs)) add(join(simpleMapPkgs, d, 'README.md'))
// gitlab 库
for (const d of subdirs(join(WORKSPACE, 'gitlab库'))) add(join(WORKSPACE, 'gitlab库', d, 'README.md'))
// tools
for (const d of subdirs(join(WORKSPACE, 'tools'))) add(join(WORKSPACE, 'tools', d, 'README.md'))
// aurora monorepo 根与各子包（中英双语）
const aurora = join(WORKSPACE, 'aurora-ai-monorepo')
add(join(aurora, 'README.md'))
for (const d of subdirs(join(aurora, 'packages'))) {
  add(join(aurora, 'packages', d, 'README.md'))
  add(join(aurora, 'packages', d, 'README.zh-CN.md'))
}

const rel = (p) => relative(WORKSPACE, p).split('\\').join('/')
const slugify = (text) => text.trim().replace(/`/g, '').toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-')

const checkFile = (file) => {
  const out = []
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const push = (line, kind, msg) => out.push({ file: rel(file), line, kind, msg })
  const body = []
  let inFence = false
  let fenceStart = 0
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const m = /^```(.*)$/.exec(line)
    if (m) {
      if (!inFence) {
        inFence = true
        fenceStart = i + 1
        if (m[1].trim() === '') push(i + 1, '代码围栏', '起始围栏未标注语言')
      } else {
        inFence = false
        if (m[1].trim() !== '') push(i + 1, '代码围栏', '结束围栏后带内容')
      }
      continue
    }
    if (!inFence) body.push([i + 1, line])
  }
  if (inFence) push(fenceStart, '代码围栏', '代码围栏未闭合')

  if (!lines.some((l) => l.includes('<h1 align="center">'))) push(1, '居中头部', '缺少居中 h1 头部')
  if (!body.some(([, l]) => /^## (Contents|目录)\s*$/.test(l))) push(1, '目录', '缺少 Contents/目录 二级标题')
  if (!body.some(([, l]) => /^## (许可证|许可|License)\s*$/.test(l))) push(1, '许可证章节', '缺少许可证/许可章节')

  // 目录覆盖全部二级标题，锚点可解析
  const tocHrefs = new Set()
  let inToc = false
  for (const [, l] of body) {
    if (/^## (Contents|目录)\s*$/.test(l)) { inToc = true; continue }
    if (inToc && /^## /.test(l)) inToc = false
    if (!inToc) continue
    for (const m of l.matchAll(/\[[^\]]+\]\(#([^)]+)\)/g)) tocHrefs.add(m[1])
  }
  for (const [ln, l] of body) {
    const h = /^## (.+)$/.exec(l)
    if (!h || /^(Contents|目录)$/.test(h[1].trim())) continue
    const slug = slugify(h[1])
    if (!tocHrefs.has(slug)) push(ln, '目录覆盖', `二级标题「${h[1].trim()}」未在目录中列出或锚点不可解析`)
  }

  // 标题不带序号；快速开始的步骤标题按第 45 条固定用 ### 1. 起
  for (const [ln, l] of body) {
    if (/^#{1,6}\s+\d+[.、]\s*/.test(l) && !/^### \d+\.\s/.test(l)) push(ln, '标题序号', '标题带序号')
  }

  // 表格列数一致（按连续表格块）
  let block = null
  const flush = () => {
    if (!block) return
    const cols = block.rows[0][1]
    for (const [ln, n] of block.rows) if (n !== cols) push(ln, '表格列数', `该行 ${n} 列，表头 ${cols} 列`)
    block = null
  }
  for (const [ln, l] of body) {
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const cells = l.trim().slice(1, -1).split(/(?<!\\)\|/).length
      if (!block) block = { rows: [[ln, cells]] }
      else block.rows.push([ln, cells])
    } else flush()
  }
  flush()

  // 本地链接与相对路径存在
  for (const [ln, l] of body) {
    for (const m of l.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const raw = m[1]
      if (/^(?:https?:|mailto:|#)/i.test(raw)) continue
      const target = decodeURIComponent(raw.split('#')[0])
      if (target === '') continue
      if (!existsSync(resolve(dirname(file), target))) push(ln, '本地链接', `链接目标不存在：${raw}`)
    }
    for (const m of l.matchAll(/href="([^"]+)"/g)) {
      const raw = m[1]
      if (/^(?:https?:|mailto:|#)/i.test(raw)) continue
      const target = decodeURIComponent(raw.split('#')[0])
      if (target === '') continue
      if (!existsSync(resolve(dirname(file), target))) push(ln, '本地链接', `href 目标不存在：${raw}`)
    }
  }

  // 发布到 npmjs 的包：版本与许可证徽标必须动态读取 registry 元数据
  const pkgMatch = /www\.npmjs\.com\/package\/([^)"'\s<>]+)/.exec(lines.join('\n'))
  if (pkgMatch) {
    const pkg = pkgMatch[1]
    const text = lines.join('\n')
    if (!text.includes(`https://img.shields.io/npm/v/${pkg}`)) push(1, 'npm徽标', `缺少动态版本徽标 npm/v/${pkg}`)
    if (!text.includes(`https://img.shields.io/npm/l/${pkg}`)) push(1, 'npm徽标', `缺少动态许可证徽标 npm/l/${pkg}`)
    for (let i = 0; i < lines.length; i += 1) {
      if (/img\.shields\.io\/badge\/(?:license|version)-/i.test(lines[i])) {
        push(i + 1, 'npm徽标', '发布到 npmjs 的包使用静态版本/许可证徽标')
      }
    }
  }

  // 对外文档内容边界（高置信度工程/内部痕迹）
  for (const [ln, l] of body) {
    if (/[A-Za-z]:\\workspace|C:\\Users\\/i.test(l)) push(ln, '内容边界', '出现绝对工作区路径')
    if (/\bnpm (?:run )?(?:test|typecheck|build|prerelease|release|publish)\b/i.test(l)) push(ln, '内容边界', '出现工程流水线命令')
    if (/handoff\/|\bgate\.md\b|\bconstraints\.json\b/.test(l)) push(ln, '内容边界', '出现内部机制路径')
    if (/\bcheckpoint\b|待实机验证/.test(l)) push(ln, '内容边界', '出现内部实现/流程痕迹')
  }
  return out
}

const id = process.argv[2]
if (!id || !FAMILIES.has(id)) {
  process.stderr.write(`未知族：${id || '（缺参数）'}；已登记：${[...FAMILIES].join('、')}\n`)
  process.exit(1)
}

if (process.argv.includes('--members')) {
  process.stdout.write(`[family-scan] 族=${id} 成员面=1\n成员清单：\n`)
  for (const m of members) process.stdout.write(`  ${rel(m)}\n`)
  process.stdout.write(`成员=${members.length}\n`)
  process.exit(0)
}

const violations = []
for (const m of members) violations.push(...checkFile(m))
process.stdout.write(`[family-scan] 族=${id} 成员面=1 违规面=10 文件=${members.length}\n`)
if (violations.length > 0) {
  for (const v of violations) process.stdout.write(`  违规 ${v.file}:${v.line} [${v.kind}] ${v.msg}\n`)
}
process.stdout.write(`命中=${members.length} 违规=${violations.length}\n`)
if (violations.length > 0) process.exit(1)
