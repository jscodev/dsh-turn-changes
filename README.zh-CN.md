<p align="center">
  <img src="./icon.svg" alt="dsh-turn-changes 图标" width="88" height="88" />
</p>

<h1 align="center">dsh-turn-changes</h1>

<p align="center"><strong>DeepSeek Harness 的「轮次改动」卡片。</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-turn-changes"><img alt="npm 版本" src="https://img.shields.io/npm/v/dsh-turn-changes?color=4f46e5&label=npm"></a>
  <a href="./LICENSE"><img alt="MIT 许可" src="https://img.shields.io/npm/l/dsh-turn-changes?color=16a34a"></a>
  <a href="https://nodejs.org"><img alt="Node.js >= 20" src="https://img.shields.io/badge/node-%3E%3D20-339933"></a>
  <img alt="DSH 插件" src="https://img.shields.io/badge/dsh-plugin-4f46e5">
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

---

`dsh-turn-changes` 在 DeepSeek Harness（`dsh`）里显示**本轮写入、编辑或删除了哪些文件，以及每个文件改了多少**。文件工具与 shell/脚本的写入都算，工作区内与外都算，带行数与 diff。它提供与内置卡片相同的 `workspaceChanges` 服务并发出相同的 `workspace/changes` 事件，现有卡片、悬停预览与 diff 视图无需改动。

## 目录

- [这是什么](#这是什么)
- [功能亮点](#功能亮点)
- [截图](#截图)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [配置](#配置)
- [路径过滤](#路径过滤)
- [设置卡片](#设置卡片)
- [服务与事件契约](#服务与事件契约)
- [行为与边界](#行为与边界)
- [告警](#告警)
- [文档](#文档)
- [许可](#许可)

## 这是什么

`dsh-turn-changes` 按轮归属改动：只统计本轮对话自己写入、编辑或删除的文件。其他会话、编辑器保存、钩子和构建产物不计入。

它提供与内置卡片相同的 `workspaceChanges` 服务与 `workspace/changes` 事件，现有卡片、悬停预览与 diff 视图照常工作。

## 功能亮点

- **按轮归属** — 只有本轮自己写入、编辑或删除的文件上卡；别的会话、编辑器保存、钩子和构建产物都不算。子代理的写入归到委派它的那一轮，只被读取的文件不上卡。
- **重启后恢复** — 客户端重启后，卡片从会话历史恢复本轮的文件列表与行数。
- **文件工具与脚本** — `write`、`edit`、`apply_patch`、删除、Office 文档，以及 shell/脚本命令点名的写入目标：重定向、`rm`/`mv`/`sed -i`/`tee`/PowerShell cmdlet、`prettier --write`/`eslint --fix`、`tar`/`zip`、`--out`/`-o`、`writeFileSync('x')` 等写法。
- **工作区内外** — 临时文件、兄弟工程和别的盘，只要本轮把路径点名为写入目标就会列出；`%TEMP%`、`~`、带空格的引号路径、Git Bash 的 `/d/...` 都能解析。
- **行数与 diff** — 新增、修改、删除分别列出，带统一 diff 的 hunk；二进制与超大文件有明确标记，读不出来的文件不会报成「整篇删除」，过大改写的降级结果带 `coarse` 标记。
- **多次写入与中断** — 同一文件被文件工具和 shell 多次写入时合并成一份「轮初 → 轮末」diff；命令被杀或结果没回来，轮末仍列出它已经写下的内容；没运行（被拒/取消）的命令不归属。
- **路径与大小过滤** — 默认排除构建产物和临时目录，可追加包含/排除路径过滤，并可设置单文件字节、单卡文件数与单轮内容预算上限；内容完全相同的重写不列。
- **内容留在内存** — 为比对读取的文件内容只留在内存里，不写盘、不上传，会话结束时释放。
- **告警** — 子树超出预算、单条命令点名超过 4096 个写目标时给出告警，并只列前 4096 个目标。
- **卡片兼容** — 与内置卡片使用相同的 `workspaceChanges` 服务、`workspace/changes` 事件与卡片界面，悬停 diff 预览与审阅面板照常工作。
- **设置卡片** — 类别开关、记录上限与路径过滤在插件页里直接修改，profile 里自定义过的字段会标出「已自定义」并可恢复默认。

## 截图

**轮次改动卡片** — 本轮写入、编辑、删除的文件与行数统计。

![轮次改动卡片](./assets/screenshots/zh/changes-card.png)

**悬停 diff 预览** — 单文件改动的逐行对比。

![悬停 diff 预览](./assets/screenshots/zh/diff-preview.png)

**设置卡片** — 类别开关、记录上限与路径过滤。

![设置卡片](./assets/screenshots/zh/settings-card.png)

## 环境要求

| 要求 | 版本 |
| --- | --- |
| DeepSeek Harness（`dsh`） | `>=0.2.1-rc.5 <0.4.0-0 \|\| >=0.2.2-0 <0.4.0-0 \|\| >=0.2.3-0 <0.4.0-0 \|\| >=0.3.0-0 <0.4.0-0` |
| Node.js | `>=20` |

## 快速开始

### 1. 安装

**命令行**

```bash
dsh plugin add dsh-turn-changes                              # 从 npm 安装
dsh plugin add git+https://github.com/<owner>/dsh-turn-changes  # 从 git 安装
dsh plugin add ./path/to/dsh-turn-changes                    # 从本地目录安装
dsh plugin remove dsh-turn-changes                           # 卸载
```

**桌面版** — 打开侧边栏的 **Plugins**，选择「Install third-party plugin」，填入 npm 包名、git 地址或本地目录。与命令行是同一机制。

**手动接线（离线或开发）**

```cmd
mklink /J <profile-dir>\node_modules\dsh-turn-changes <local-plugin-dir>
```

```bash
ln -s <local-plugin-dir> <profile-dir>/node_modules/dsh-turn-changes
```

再把这个包加进 profile 的 `dsh.profile.bundles` 列表（位于 profile 的 `package.json`）。

插件自己的 bundle 行是 `id: turn-changes`、`name: dsh-turn-changes`，由包内的 `cordis.patch.yml` 提供。包内 `cordis.patch.yml` 还会按 id 把内置的 `workspace-changes` 那一行设为 `disabled: true`，不需要手工改 profile。

### 2. 重启客户端

改完组合后重启客户端，后续轮次的卡片就由本插件提供。

内置卡片不需要手工停用。如果 profile 的 `dsh.profile.bundles` 把这个包排在内置层之前，或 profile 的 `cordis.patch.yml` 重新启用了内置行，本插件检测到 `workspaceChanges` 已有提供者后会打一条日志说明要停用哪一行，然后让位；此时在 profile 的 `cordis.patch.yml` 里停用内置那一行（`id: workspace-changes`、`name: "@deepseek-ai/dsh-workspace-changes"`、`disabled: true`）即可。

## 配置

在 profile 的 `cordis.patch.yml` 里配置 `turn-changes` 这一行。所有字段都可省略，下面写的是默认值：

```yaml
- id: turn-changes
  name: dsh-turn-changes
  config:
    maxFileBytes: 2097152
    maxFiles: 500
    budgetBytes: 67108864
    shellTools: [bash, win_bash, pwsh, run_code, shell, Bash]
    excludeDirs: [dist, build, out, coverage, .next, .nuxt, .output, umd, .agent/tmp, .agent/.tmp, .agent/.state]
    excludePaths: []
    includePaths: []
    showAdded: true
    showModified: true
    showDeleted: true
    showOutside: true
    showBinary: true
    showOversized: true
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `maxFileBytes` | `number` | `2097152`（2 MiB） | 逐行比对的单文件大小上限。更大的文件在 `showOversized` 开启时仍会列出，标记为 `oversized`，不带 diff。正整数。 |
| `maxFiles` | `number` | `500` | 单张卡片最多列出的文件数。`total`、`added`、`deleted` 仍统计全部上卡文件。正整数。 |
| `budgetBytes` | `number` | `67108864`（64 MiB） | 内容预算（字节）。放不下的目录子树会整棵跳过，其中的 shell 变更不上卡。正整数。 |
| `shellTools` | `string[]` | `['bash', 'win_bash', 'pwsh', 'run_code', 'shell', 'Bash']` | 可能通过 shell 或子进程写文件的工具名。空列表会回落到默认值。 |
| `excludeDirs` | `string[]` | `['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', 'umd', '.agent/tmp', '.agent/.tmp', '.agent/.state']` | 要排除的目录。裸名字匹配所处 Git 检出根（没有 `.git` 时是会话目录）之下任意深度的同名目录；带分隔符的相对路径（`example/public`）按同一根解析；绝对路径原样使用。传空数组会关闭全部默认排除。 |
| `excludePaths` | `string[]` | `[]` | 在 `excludeDirs` 之外追加的排除项：一个文件（`public/big.json`）、一棵目录子树、一条绝对路径，或一个 glob（`**/*.map`）。见[路径过滤](#路径过滤)。 |
| `includePaths` | `string[]` | `[]` | 白名单。非空时只列出匹配的路径。写法与 `excludePaths` 相同。 |
| `showAdded` | `boolean` | `true` | 列出本轮新增的文件。 |
| `showModified` | `boolean` | `true` | 列出内容被原地修改的文件。 |
| `showDeleted` | `boolean` | `true` | 列出本轮删除的文件。 |
| `showOutside` | `boolean` | `true` | 列出会话工作目录之外的改动。 |
| `showBinary` | `boolean` | `true` | 列出二进制文件；它们没有行数，也没有 diff。 |
| `showOversized` | `boolean` | `true` | 列出超过 `maxFileBytes` 的文件；标记为 `oversized`，不带 diff。 |

- **不可用的值保留默认。** 数值字段必须是正整数，列表字段必须是数组，`show*` 开关只认真正的布尔值（`true` 或 `false`）。`"false"` 这类字符串、`null`、数组或对象都不会改变默认值。
- **分类开关只隐藏，不抹去记录。** 关掉的类别不上卡、不计入 `total`、不提供 diff 预览，效果等同于那一轮从未碰过这些文件。事后改开关不会改变之前那一轮已经记录的卡片。六个开关全部关掉时，该轮不产生卡片。
- **`excludeDirs` 的作用范围。** 裸名字匹配所处 Git 检出根（没有 `.git` 时是会话目录）之下的目录，根自身路径段不参与匹配。Windows 上大小写不敏感，macOS 与 Linux 上按原样匹配。被排除的目录不扫描，其中的 shell 变更不上卡；文件工具显式写进去的文件仍会列出。`node_modules` 与 `.git` 在扫描时跳过。
- **内容不出本机。** 为比对读取的文件内容只留在内存里，不写盘、不上传，会话结束时释放。

### 路径过滤

`excludePaths` 与 `includePaths` 每行一条（或列表一项），可用写法：

- 文件：`public/big.json`
- 目录子树：`generated`
- 绝对路径
- glob：`**/*.map`；不带 `/` 的 glob 只匹配文件名、任意深度，所以 `*.snap` 不用写 `**`。

相对条目按会话工作目录（卡片上显示的路径）解析；反斜杠可作为分隔符，空白条目会被忽略。`excludePaths` 在 `excludeDirs` 之外生效，匹配的路径无论被谁写入都不会上卡。`includePaths` 非空时是白名单：只有匹配的路径能上卡。排除优先于包含，所以被排除目录里的文件即使用 `includePaths` 点名也不会出现。

## 设置卡片

在 **Plugins** 页打开本插件自己的页面，即可在界面上修改主要设置。卡片分三组：

- **显示哪些类别** — 六个 `show*` 开关。
- **记录上限** — `maxFiles`（个），以及 `maxFileBytes`、`budgetBytes`（按 MiB 编辑，按字节写回）。
- **路径过滤** — `excludePaths` 与 `includePaths` 两个文本域，一行一条，失焦时提交。

凡是 profile 覆盖过的字段都会标出「已自定义」，并提供「恢复默认」。清空路径列表会移除覆盖值而不是写入空列表，字段重新继承 profile 或默认值。数值字段在失焦或按回车时提交；空值或非正数不会写入。

卡片改的就是上面那份 profile 配置：在这里改一个值与在 `cordis.patch.yml` 里写是同一件事。所有取值都从宿主读取，卡片不会凭空编造默认值。宿主尚未回答时，开关显示默认的开启状态，数值字段显示占位，路径列表为空。配置不可写、保存失败，或宿主没有暴露本插件的配置入口时，卡片会给出提示并禁用控件。一次编辑只产生一次写入。

## 服务与事件契约

本插件提供与内置卡片相同的 `workspaceChanges` 服务，并发出相同的 `workspace/changes` 会话事件。同一时刻只能启用一个 `workspaceChanges` 提供者；包内 `cordis.patch.yml` 默认停用内置行，见[快速开始](#快速开始)。

```ts
summary(sessionId: string | number, seq: number): ChangesSummary | undefined
diff(sessionId: string | number, seq: number, index: number, signal?: AbortSignal): Promise<ChangesDiff | undefined>
```

`summary` 返回 `seq` 处 `workspace/changes` 事件所公告的摘要；会话或序号不存在时返回 `undefined`。事件载荷与返回值形状相同：

```ts
{
  turn: number
  cwd: string
  files: Array<{
    path: string
    display: string
    added: number
    deleted: number
    binary?: true
    oversized?: true
  }>
  total: number
  added: number
  deleted: number
}
```

- `files` 受 `maxFiles` 截断；`total`、`added`、`deleted` 统计全部上卡文件。
- `cwd` 是会话工作目录；卡片按它解析差异预览。
- `binary` 与 `oversized` 标出没有行级 diff 的文件。

`diff` 比较 `seq` 对应摘要里的第 `index` 个文件，返回下列形状之一或 `undefined`：

```ts
{ kind: 'text', path: string, display: string, before: boolean, after: boolean, hunks: DiffHunk[], coarse: boolean }
{ kind: 'binary', path: string, display: string }
{ kind: 'oversized', path: string, display: string }
```

- 文本差异里，`before` 与 `after` 是布尔值，表示文件在改动那一侧是否存在：新文件的 `before` 为 `false`，被删除文件的 `after` 为 `false`。
- 每个 hunk 为 `{ oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[] }`。`lines` 中每一行以 `+`、`-` 或空格开头；`oldStart` 与 `newStart` 是 before/after 文本中的绝对行号。
- `coarse: true` 表示该文件的比较走了降级形态：文件过大或改写过多，无法给出精确的逐行 diff。计数与 hunk 仍描述改动区域，但不一定是最小编辑。
- 会话、序号或索引不存在，任意一侧未知或不可得（例如重启后，或文件读不出来），或调用被取消时，`diff` 返回 `undefined`。
- `signal` 在比较开始前和结束时各检查一次；已取消的调用返回 `undefined`。

## 行为与边界

### 会上卡的内容

- **文件工具** — 本轮调用 `write`、`edit`、`apply_patch`、删除与 Office 文档操作产生的改动。子代理的写入归到委派它的那一轮。`showOutside` 开启时，工作目录之外的文件工具写入也会列出。
- **shell 与脚本** — 工具名在 `shellTools` 里，且命令把路径点名为写入目标。可识别的形式包括：
  - 重定向目标（`> out.txt`）
  - 写类命令的参数（`rm`、`mv`、`sed -i`、`tee`、`touch`、PowerShell cmdlet）
  - 同一条命令文本里先以字面量赋值、再用变量点名的路径（`$p='out.md'; rm $p`、`p=out.md; rm ${p}`、`set p=out.md & del %p%`）
  - 会改写的格式化命令（`prettier --write`、`eslint --fix`、`black`）
  - 创建归档（`tar -czf out.tgz`、`zip -r out.zip`、`7z a out.7z`）
  - 输出参数（`--out`、`-o`、`--outdir`）
  - 文件写入 API 的字面路径（`writeFileSync('x')`、`open('x','w')`、`.to_csv('x')`）
  - 上述形式点名的通配与目录（`generated/*.js`、`rm -rf dist`）
- **工作区之外** — 被点名为写入目标的路径，即使在工作目录之外也会列出，包括临时文件、兄弟工程和别的盘。`%TEMP%`、`$env:TEMP`、`$HOME`、`~`、带空格的引号路径以及 Git Bash 的盘符路径（`/d/...`）都能解析。只被读取的路径（脚本本身、输入文件）不会列出。
- **删除与重写** — 命令前存在、命令后消失的文件按删除列出，每一行都计为删除。同一条命令里创建又删除的文件不列。内容完全相同的重写不列。`run_code` 代码体里的 `>` 是大于比较，不是重定向。只检查不改写的格式化命令（`prettier --check`、`black --check`）不算写入。

### 不上卡的内容

- **未声明的产物** — 命令没有点名为写入目标的路径不上卡：`node gen.js` 的输出、循环里拼出来的名字、容器内的路径。这是刻意的取舍：宁可漏报，不去猜。
- **其他写者** — 别的会话、编辑器、钩子或后台构建改的文件，只要不是本轮自己的工具写的，就不列。
- **MCP 与外部进程** — 外部进程或 MCP 工具的写入不归属到本轮。
- **第三方 native 文件工具** — 内置集合（`write`、`edit`、`apply_patch`、删除、Office）之外的文件工具不在覆盖范围。进程类 shell 工具可以加进 `shellTools`；native 文件工具需要走官方文件工具。
- **目录与通配目标** — `rm -rf dist`、`prettier --write src`、`git checkout -- .` 只点名目录或模式，不点名单个文件。如果别的会话的写命令在同一时刻重叠，而本命令没有精确点名，这些路径就不列出。同一窗口里外部进程写进同一目录，也无法与命令自身的写入区分。
- **限制** — 二进制文件只列名，不带行数与 diff。超过 `maxFileBytes` 的文件标记为 `oversized`，不带 diff。被排除目录或路径里的 shell 变更不上卡；文件工具显式写进 `excludeDirs` 条目的文件仍会列出，而 `excludePaths` 命中的路径无论来源都不列。文件在轮初的内容不可得时（例如所在子树超出预算，或文件读不出来），只列文件、不计行数，不报错误的计数。

### 多个写入与同一文件

- 归属粒度是**文件，不是 hunk**。别的会话在本轮最后一次写入之后又写了同一文件，卡片仍按「轮初状态 → 本轮自己的结果」显示本轮改动。外部写入发生在自己最后一次写入之前时，会并进该文件的 diff。
- shell 与文件工具在同一轮都写同一个文件时，两次写入合并成一份「轮初 → 轮末结果」的 diff。
- 命令被杀、结果没回来，轮末仍会把它已经写下的内容列出。根本没运行的命令（审批被拒或取消）不归属任何改动。

### 会话恢复

- 客户端重启后，卡片会从会话历史恢复文件列表与行数。悬停 diff 预览与右侧审阅面板的差异预览重启后不可用。
- 只有 `{ turn }` 的事件（旧版本或内置插件写入的）没有文件摘要，无法恢复。

## 告警

降级与限制按下列方式报告：

- 目录子树超出 `budgetBytes` 时整棵跳过，每个检出根告警一次；其中的 shell 变更不上卡。
- 单条命令点名超过 4096 个写目标时告警一次，只列出前 4096 个目标。
- 读不出来的文件不会被报成「整篇删除」：`diff` 返回 `undefined`、行数保持 0；结束侧内容读不出来时整条跳过。
- `workspaceChanges` 已有其他提供者（profile 重新启用了内置行，或 `dsh.profile.bundles` 把本包排在内置层之前）时打一条日志说明要停用的行并让位，不注册本插件。

## 文档

- [变更日志](./CHANGELOG.zh-CN.md) — 各版本的发布说明。

## 许可

[MIT](./LICENSE)
