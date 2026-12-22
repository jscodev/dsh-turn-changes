<p align="center">
  <img src="./icon.svg" alt="dsh-turn-changes icon" width="88" height="88" />
</p>

<h1 align="center">dsh-turn-changes</h1>

<p align="center"><strong>The turn-changes card for DeepSeek Harness.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-turn-changes"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-turn-changes?color=4f46e5&label=npm"></a>
  <a href="./LICENSE"><img alt="MIT license" src="https://img.shields.io/npm/l/dsh-turn-changes?color=16a34a"></a>
  <a href="https://nodejs.org"><img alt="Node.js >= 20" src="https://img.shields.io/badge/node-%3E%3D20-339933"></a>
  <img alt="DSH plugin" src="https://img.shields.io/badge/dsh-plugin-4f46e5">
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

---

`dsh-turn-changes` shows **which files the current turn wrote, edited, or deleted — and how** — in DeepSeek Harness (`dsh`). It lists file-tool and shell/script writes alike, inside and outside the working directory, with line counts and diffs. It provides the same `workspaceChanges` service and `workspace/changes` event as the built-in card, so the existing card, hover preview, and diff view work unchanged.

## Contents

- [What this is](#what-this-is)
- [Highlights](#highlights)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Path filters](#path-filters)
- [Settings card](#settings-card)
- [Service and event contract](#service-and-event-contract)
- [Behavior and limits](#behavior-and-limits)
- [Warnings](#warnings)
- [Documentation](#documentation)
- [License](#license)

## What this is

`dsh-turn-changes` attributes changes per turn: it counts only files this session's turn wrote, edited, or deleted. Other sessions, editor saves, hooks, and build output are not included.

It provides the same `workspaceChanges` service and `workspace/changes` event as the built-in card, so the existing card, hover preview, and diff view work unchanged.

## Highlights

- **Per-turn attribution** — only files this turn wrote, edited, or deleted appear; other sessions, editor saves, hooks, and build output stay off the card. A subagent's writes belong to the turn that delegated the work, and files that were only read do not appear.
- **Restored after a restart** — after a client restart, the card restores the turn's file list and line counts from session history.
- **File tools and scripts** — `write`, `edit`, `apply_patch`, delete, Office documents, and the write targets named by shell/script commands: redirections, `rm`/`mv`/`sed -i`/`tee`/PowerShell cmdlets, `prettier --write`/`eslint --fix`, `tar`/`zip`, `--out`/`-o`, `writeFileSync('x')`, and more.
- **Inside and outside the workspace** — temporary files, sibling checkouts, and other drives are listed when this turn names them as write targets; `%TEMP%`, `~`, quoted paths with spaces, and Git Bash `/d/...` paths resolve.
- **Line counts and diffs** — added, modified, and deleted files with unified diff hunks; binary and oversized files are marked, an unreadable file is not reported as a whole-file deletion, and degraded comparisons carry a `coarse` flag.
- **Repeated writes and interrupts** — several writes to the same file (file tools and shell) merge into one before → after diff; a command that was killed or lost its result still lists what it wrote; commands that did not run (denied or cancelled) count for nothing.
- **Path and size filters** — default exclusions for build output and scratch directories, extra include/exclude path filters, and per-file bytes, files per turn, and per-turn content budget limits; a rewrite with identical content is not listed.
- **Content stays in memory** — file content read for comparison stays in memory only; nothing is written to disk or uploaded, and it is released when the session ends.
- **Warnings** — a subtree past the budget or a command naming more than 4096 targets raises a warning and keeps only the first 4096 targets.
- **Card compatibility** — the same `workspaceChanges` service, `workspace/changes` event, and card UI as the built-in provider; hover diff previews and the review panel keep working.
- **Settings card** — the category switches, recording limits, and path filters can be edited from the Plugins page; fields overridden in the profile are marked "Customized" and can be restored to default.

## Screenshots

**Turn change card** — files written, edited, or deleted this turn, with line counts.

![Turn-changes card](./assets/screenshots/en/changes-card.png)

**Hover diff preview** — line-by-line changes for a single file.

![Hover diff preview](./assets/screenshots/en/diff-preview.png)

**Settings card** — category switches, recording limits, and path filters.

![Settings card](./assets/screenshots/en/settings-card.png)

## Requirements

| Requirement | Version |
| --- | --- |
| DeepSeek Harness (`dsh`) | `>=0.2.1-rc.5 <0.4.0-0 \|\| >=0.2.2-0 <0.4.0-0 \|\| >=0.2.3-0 <0.4.0-0 \|\| >=0.3.0-0 <0.4.0-0` |
| Node.js | `>=20` |

## Quick start

### 1. Install

**CLI**

```bash
dsh plugin add dsh-turn-changes                              # from npm
dsh plugin add git+https://github.com/<owner>/dsh-turn-changes  # from git
dsh plugin add ./path/to/dsh-turn-changes                    # from a local directory
dsh plugin remove dsh-turn-changes                           # uninstall
```

**Desktop app** — open **Plugins** in the sidebar, choose *Install third-party plugin*, and enter the npm package name, a git URL, or a local directory. This uses the same mechanism as the CLI.

**Manual wiring (offline or development)**

```cmd
mklink /J <profile-dir>\node_modules\dsh-turn-changes <local-plugin-dir>
```

```bash
ln -s <local-plugin-dir> <profile-dir>/node_modules/dsh-turn-changes
```

Then add `dsh-turn-changes` to the profile's `dsh.profile.bundles` list in its `package.json`.

The plugin's own bundle row is `id: turn-changes`, `name: dsh-turn-changes`, provided by its `cordis.patch.yml`. The package's `cordis.patch.yml` also disables the built-in `workspace-changes` row by id, so there is no profile edit to make by hand.

### 2. Restart the client

Restart the client after changing the composition. Turn cards now come from this plugin.

There is no need to disable the built-in card by hand. If the profile's `dsh.profile.bundles` puts this package before the built-in layers, or the profile's `cordis.patch.yml` re-enables the built-in row, this plugin detects the existing `workspaceChanges` provider, logs which row to disable, and stands down; in that case disable the built-in row in the profile's `cordis.patch.yml` (`id: workspace-changes`, `name: "@deepseek-ai/dsh-workspace-changes"`, `disabled: true`).

## Configuration

Configure the plugin on the `turn-changes` row in the profile's `cordis.patch.yml`. Every field is optional; the values below are the defaults:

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

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxFileBytes` | `number` | `2097152` (2 MiB) | Largest file that receives a line-by-line diff. A larger file is still listed when `showOversized` is on, marked `oversized`, with no diff. Positive integer. |
| `maxFiles` | `number` | `500` | Maximum files listed on one card. `total`, `added`, and `deleted` still cover every listed file. Positive integer. |
| `budgetBytes` | `number` | `67108864` (64 MiB) | Content budget in bytes. A directory subtree that does not fit is skipped and shell changes inside it are not listed. Positive integer. |
| `shellTools` | `string[]` | `['bash', 'win_bash', 'pwsh', 'run_code', 'shell', 'Bash']` | Tool names whose executions may write files through a shell or child process. An empty list falls back to the default. |
| `excludeDirs` | `string[]` | `['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', 'umd', '.agent/tmp', '.agent/.tmp', '.agent/.state']` | Directories to exclude. A bare name matches any directory with that name below the enclosing Git checkout root (the session directory when there is no `.git`); a relative path with a separator (`example/public`) resolves against the same root; an absolute path is used as is. An empty list disables all default exclusions. |
| `excludePaths` | `string[]` | `[]` | Extra exclusions applied on top of `excludeDirs`: a file (`public/big.json`), a directory subtree, an absolute path, or a glob (`**/*.map`). See [Path filters](#path-filters). |
| `includePaths` | `string[]` | `[]` | Whitelist. When non-empty, only matching paths are listed. Accepts the same forms as `excludePaths`. |
| `showAdded` | `boolean` | `true` | List files created this turn. |
| `showModified` | `boolean` | `true` | List files whose content changed in place. |
| `showDeleted` | `boolean` | `true` | List files deleted this turn. |
| `showOutside` | `boolean` | `true` | List changes outside the session working directory. |
| `showBinary` | `boolean` | `true` | List binary files. They have no line counts and no diff. |
| `showOversized` | `boolean` | `true` | List files above `maxFileBytes`. They are marked `oversized` and have no diff. |

- **Unusable values keep the default.** Numeric fields must be positive integers, list fields must be arrays, and only a real boolean (`true` or `false`) changes a `show*` switch. A string such as `"false"`, `null`, an array, or an object leaves the default in place.
- **Category switches hide, they do not forget.** A category switched off is not listed, not counted in `total`, and has no diff preview; the card behaves as if the turn did not touch that file. Changing a switch later does not change the card recorded for an earlier turn. Turning all six off announces no card for that turn.
- **`excludeDirs` scope.** Bare names match directories below the enclosing Git checkout root (or the session directory when there is no `.git`); the root's own path segments do not match. Matching is case-insensitive on Windows and exact on macOS and Linux. Excluded directories are not scanned and shell changes inside them are not listed; an explicit file-tool write inside one is still listed. `node_modules` and `.git` are skipped during scanning.
- **Content stays local.** File content read for comparison stays in memory, is not written to disk or uploaded, and is released when the session ends.

### Path filters

`excludePaths` and `includePaths` accept one entry per line or list item:

- a file: `public/big.json`
- a directory subtree: `generated`
- an absolute path
- a glob: `**/*.map`; a glob without `/` matches the file name at any depth, so `*.snap` needs no `**`.

Relative entries resolve against the session working directory (the path shown on the card); backslashes are accepted as separators and blank entries are ignored. `excludePaths` applies on top of `excludeDirs`, and matching paths are not listed, whatever wrote them. `includePaths`, when non-empty, is a whitelist: only matching paths reach the card. An exclusion takes precedence over an inclusion, so a file inside an excluded directory stays off the card even if `includePaths` names it.

## Settings card

Open this plugin's own page in **Plugins** to edit the main settings in the UI. The card has three groups:

- **Categories shown** — the six `show*` switches.
- **Recording limits** — `maxFiles` (files), `maxFileBytes` and `budgetBytes` (edited in MiB and written back as bytes).
- **Path filters** — `excludePaths` and `includePaths` as text areas, one entry per line, committed when the field loses focus.

Every field the profile overrides is marked **Customized** and has a **Restore default** control. Clearing a path list removes the override instead of writing an empty list, so the field inherits the profile or default value again. A numeric field is committed on blur or Enter; empty or non-positive input is not written.

The card edits the same profile configuration shown above: changing a value here is the same edit as writing it in `cordis.patch.yml`. It reads every value from the host and does not invent defaults. While the host has not answered, switches show their default on state, size fields show placeholders, and path lists are empty. When the configuration is not writable, when saving fails, or when the host exposes no configuration surface for the plugin, the card says so and disables its controls. A single edit produces a single write.

## Service and event contract

The plugin provides the same `workspaceChanges` service and announces the same `workspace/changes` session event as the built-in card. Only one provider of `workspaceChanges` may be enabled at a time; the package's `cordis.patch.yml` disables the built-in row by default (see [Quick start](#quick-start)).

```ts
summary(sessionId: string | number, seq: number): ChangesSummary | undefined
diff(sessionId: string | number, seq: number, index: number, signal?: AbortSignal): Promise<ChangesDiff | undefined>
```

`summary` returns the summary announced by the `workspace/changes` event at `seq`, or `undefined` when the session or sequence is unknown. The event payload has the same shape as the return value:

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

- `files` is capped at `maxFiles`; `total`, `added`, and `deleted` cover every listed file.
- `cwd` is the session working directory; the card resolves diff previews against it.
- `binary` and `oversized` mark files that have no line diff.

`diff` compares the file at `index` in the summary for `seq`. It resolves to one of these shapes, or `undefined`:

```ts
{ kind: 'text', path: string, display: string, before: boolean, after: boolean, hunks: DiffHunk[], coarse: boolean }
{ kind: 'binary', path: string, display: string }
{ kind: 'oversized', path: string, display: string }
```

- For a text diff, `before` and `after` are booleans that say whether the file existed on that side of the change: `before` is `false` for a new file, and `after` is `false` for a deleted file.
- Each hunk is `{ oldStart: number, oldLines: number, newStart: number, newLines: number, lines: string[] }`. Every entry in `lines` starts with `+`, `-`, or a space; `oldStart` and `newStart` are absolute line numbers in the before and after text.
- `coarse: true` marks a fallback comparison for a file that is too large or too heavily rewritten for a precise line diff. The counts and hunks still describe the changed region, but may not be minimal.
- `diff` resolves to `undefined` when the session, sequence, or index does not exist; when either side is unknown or unavailable (for example after a restart, or when the file cannot be read); or when the call is aborted.
- `signal` is checked before the comparison and again when it finishes; an aborted call resolves to `undefined`.

## Behavior and limits

### What gets listed

- **File tools** — `write`, `edit`, `apply_patch`, delete, and Office document operations made in the turn. A subagent's writes count toward the turn that delegated the work. A file-tool write outside the session working directory is listed when `showOutside` is on.
- **Shell and scripts** — writes from tools named in `shellTools` when the command names the path as a write target. Recognized forms include:
  - redirection destinations (`> out.txt`)
  - arguments of write commands (`rm`, `mv`, `sed -i`, `tee`, `touch`, PowerShell cmdlets)
  - a path assigned as a literal to a variable in the same command text and then used through it (`$p='out.md'; rm $p`, `p=out.md; rm ${p}`, `set p=out.md & del %p%`)
  - rewriting formatters (`prettier --write`, `eslint --fix`, `black`)
  - archive creation (`tar -czf out.tgz`, `zip -r out.zip`, `7z a out.7z`)
  - output flags (`--out`, `-o`, `--outdir`)
  - literal paths in file-writing APIs (`writeFileSync('x')`, `open('x','w')`, `.to_csv('x')`)
  - wildcards and directories named by those forms (`generated/*.js`, `rm -rf dist`)
- **Outside the workspace** — a path named as a write target is listed even when it sits outside the working directory, including temporary files, sibling checkouts, and other drives. `%TEMP%`, `$env:TEMP`, `$HOME`, `~`, quoted paths with spaces, and Git Bash drive paths (`/d/...`) are resolved. Paths that are only read (the script itself, input files) are not listed.
- **Deletions and rewrites** — a file that exists before a command and is gone after it is listed as deleted, with every line counted as deleted. A file created and deleted within the same command is not listed. A rewrite with identical content is not listed. In `run_code` bodies, `>` is a comparison, not a redirect. Check-only formatters (`prettier --check`, `black --check`) are not treated as writes.

### What stays off the card

- **Undeclared output** — a path the command does not name as a write target stays off the card: `node gen.js` output, names built in a loop, paths inside a container. This is deliberate: miss a write rather than guess.
- **Other writers** — files changed by another session, an editor, a hook, or a background build are not listed unless this turn's own tools wrote them.
- **MCP and external processes** — writes made by external processes or MCP tools are not attributed to the turn.
- **Third-party native file tools** — file tools outside the built-in set (`write`, `edit`, `apply_patch`, delete, Office) are not covered. Process-based shell tools can be added to `shellTools`; native file tools need to go through the official file tools.
- **Directory and glob targets** — `rm -rf dist`, `prettier --write src`, and `git checkout -- .` name a directory or pattern, not individual files. If another session's writing command overlaps and the command named no exact file, those paths are left out. An external process writing into the same directory in the same window cannot be separated from the command's own write.
- **Limits** — binary files are listed without line counts and have no diff. Files over `maxFileBytes` are listed as `oversized` without a diff. Shell changes inside an excluded directory or path are not listed; an explicit file-tool write inside an `excludeDirs` entry is still listed, while `excludePaths` excludes the path from all sources. If a file's start-of-turn content is unavailable — for example, the subtree was over the budget or the file could not be read — the file is listed without line counts rather than reporting wrong counts.

### Multiple writers and same-file edits

- Attribution is **per file, not per hunk**. If another session writes a file after this turn's last write, the card still shows the change from the start of the turn to this turn's result. A write by another process interleaved before this turn's last write is merged into that file's diff.
- If a shell command and a file tool both write the same file in one turn, the two writes appear as one diff from the start of the turn to the end-of-turn result.
- A shell command killed before it finishes still lists what it wrote by the end of the turn. A command that did not run (approval denied or cancelled) contributes nothing.

### Session restore

- After a client restart, the card restores the file list and line counts from the session history. Hover diff previews and the review panel's diff previews are not available after a restart.
- Events that carry only `{ turn }` — written by older versions or by the built-in plugin — have no file summary and cannot be restored.

## Warnings

Fallbacks and limits are reported as follows:

- A directory subtree that exceeds `budgetBytes` is skipped whole, and one warning is logged per checkout root. Shell changes inside it are not listed.
- A single command that names more than 4096 write targets logs one warning; only the first 4096 targets are listed.
- An unreadable file is not reported as "every line deleted": `diff` resolves to `undefined` and line counts stay zero, or the path is skipped when its end content cannot be read.
- When another provider already supplies `workspaceChanges` (the profile re-enabled the built-in row, or `dsh.profile.bundles` puts this package before the built-in layers), the plugin logs which row to disable and stands down without registering.

## Documentation

- [Changelog](./CHANGELOG.md) — release notes for each version.

## License

[MIT](./LICENSE)
