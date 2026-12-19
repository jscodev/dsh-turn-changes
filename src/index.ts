/**
 * dsh-turn-changes — an accurate per-turn changed-file card.
 *
 * The built-in `@deepseek-ai/dsh-workspace-changes` derives its list from git
 * working-tree snapshots, so it reports whatever happened to the repository
 * during the turn: other sessions' writes, hook scripts, editor saves. It
 * also cannot report paths git ignores, and build output floods its card.
 * The card's real question is narrower — which files did *this turn* change —
 * and DSH writes files two ways:
 *
 *   File tools (write / edit / apply_patch / delete / office):
 *     they pass through the host's filesystem service, which raises
 *     `fs/*-intent` carrying the executing session. The content a path held
 *     before the turn's first mutation is captured there, whatever directory
 *     the path sits in; attribution is exact, and subagent sessions resolve
 *     through their `parentSession` chain.
 *
 *   Process tools (bash / pwsh / run_code):
 *     a per-session terminal or a PTC child process writes the disk directly
 *     and the host sees nothing, so no intent exists to hook. Each writing
 *     command is checkpointed the way an editor's request range is: before
 *     the command runs, every change that already happened is reconciled into
 *     the baseline (the pre-command state, including each file's content);
 *     after it returns, the baseline is reconciled again and every path whose
 *     disk state moved is the command's own change. A path created and
 *     deleted inside the command is absent on both sides and never lists; a
 *     path that existed before and is gone after lists with every line
 *     deleted — a deletion is a change, and a git-derived card misses it.
 *     Absolute paths named in the command text are captured even outside the
 *     checkpoint root (a temp script, another checkout), because that write
 *     still belongs to this session's turn.
 *
 * The plugin announces the same `workspace/changes` event and serves the same
 * `workspaceChanges` service as the built-in one, so the shipped card, its
 * hover preview, and its diff view work unchanged.
 *
 * @module dsh-turn-changes
 */
import { homedir, tmpdir } from 'node:os'
import { existsSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { captureText, sameSide, sideCost } from './capture.js'
import type { HeldSide, Side } from './capture.js'
import { globRegExp, keyOf, shellTargets } from './evidence.js'
import { matchesPath, pathRules } from './filter.js'
import type { PathRule } from './filter.js'
import { locate } from './paths.js'
import { compareText } from './text-diff.js'
import type { DiffHunk } from './text-diff.js'
import { Baseline } from './baseline.js'
import z from '@deepseek-ai/schemastery'

/** Stable Loader identity. */
export const name = 'turn-changes'

/** Services used to resolve mutation targets and delegation lineage. */
export const inject = ['fs', 'sessions']

/** Switches that decide which change categories a card lists. */
type FlagKey = 'showAdded' | 'showModified' | 'showDeleted' | 'showOutside' | 'showBinary' | 'showOversized'

/** Effective capture bounds and the tool names they apply to. */
interface Limits {
  /** Bytes a file may hold to be captured and compared. */
  maxFileBytes: number
  /** Files carried by one summary; `total` still counts every file. */
  maxFiles: number
  /** Total bytes of cached baseline content across all roots. */
  budgetBytes: number
  /** Tool names whose executions may write through child processes. */
  shellTools: string[]
  /** Build-output directories: never cached, never listed from a shell
   * command. A bare name matches at any depth; a path matches that subtree. */
  excludeDirs: string[]
  /** Extra path rules: a single file, a subtree, an absolute path, or a glob
   * such as `*.map` with a leading `**` for depth. Applied on top of
   * `excludeDirs`. */
  excludePaths: string[]
  /** When non-empty, only matching paths are listed: a whitelist. */
  includePaths: string[]
  /** List files created by this turn. */
  showAdded: boolean
  /** List files whose content changed in place. */
  showModified: boolean
  /** List files a turn removed. */
  showDeleted: boolean
  /** List changes outside the session working directory. */
  showOutside: boolean
  /** List files compared as binary (digest only, no line counts). */
  showBinary: boolean
  /** List files past `maxFileBytes`, carried without a diff. */
  showOversized: boolean
}

/** Bounds applied when the profile passes no config. */
const DEFAULTS: Limits = {
  maxFileBytes: 2 * 1024 * 1024,
  maxFiles: 500,
  budgetBytes: 64 * 1024 * 1024,
  shellTools: ['bash', 'win_bash', 'pwsh', 'run_code', 'shell', 'Bash'],
  excludeDirs: [
    'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', 'umd',
    '.agent/tmp', '.agent/.tmp', '.agent/.state',
  ],
  excludePaths: [],
  includePaths: [],
  showAdded: true,
  showModified: true,
  showDeleted: true,
  showOutside: true,
  showBinary: true,
  showOversized: true,
}

/**
 * Profile-facing configuration. Every field is normalised again by `bounds()`,
 * so a missing object, a partial one, or an unusable value keeps `DEFAULTS`.
 *
 * The six `show*` switches decide what a card lists. A file hidden by a switch
 * is not listed, not counted in `total`, and offered no diff: switching a
 * category off makes the card behave as if the turn never touched that file.
 * The capture itself still happens, so flipping a switch never changes what
 * the recorded turn can show afterward.
 */
export const Config = z.object({
  maxFileBytes: z.number().min(1).default(DEFAULTS.maxFileBytes)
    .description('Largest file compared line by line. A larger file is still listed, marked oversized, and carries no diff.'),
  maxFiles: z.number().min(1).default(DEFAULTS.maxFiles)
    .description('Files listed on one card. `total` keeps counting every listed file.'),
  budgetBytes: z.number().min(1).default(DEFAULTS.budgetBytes)
    .description('Total bytes of cached file content across every root; a subtree past it is skipped whole and shell changes inside it stay off the card.'),
  shellTools: z.array(z.string()).default(DEFAULTS.shellTools)
    .description('Tool names whose executions may write through a child process. An empty list keeps the default: a silent empty list would drop every shell write.'),
  excludeDirs: z.array(z.string()).default(DEFAULTS.excludeDirs)
    .description('Build-output directories: excluded subtrees are neither cached nor listed. A bare name matches any directory of that name below the root; a path (with a separator) matches that subtree. An explicit empty list turns the defaults off.'),
  excludePaths: z.array(z.string()).default(DEFAULTS.excludePaths)
    .description('Extra exclusions, applied on top of `excludeDirs`: a file (`public/big.json`), a subtree, an absolute path, or a glob (`**/*.map`). A glob without a separator matches the file name at any depth.'),
  includePaths: z.array(z.string()).default(DEFAULTS.includePaths)
    .description('A whitelist: when non-empty, only matching paths are listed. Same forms as `excludePaths`, relative to the session working directory. Exclusions still win.'),
  showAdded: z.boolean().default(DEFAULTS.showAdded)
    .description('List files this turn created.'),
  showModified: z.boolean().default(DEFAULTS.showModified)
    .description('List files whose content changed in place.'),
  showDeleted: z.boolean().default(DEFAULTS.showDeleted)
    .description('List files this turn removed.'),
  showOutside: z.boolean().default(DEFAULTS.showOutside)
    .description('List changes to files outside the session working directory (sibling projects, the home directory, other drives).'),
  showBinary: z.boolean().default(DEFAULTS.showBinary)
    .description('List files detected as binary; they are compared by digest and carry no line counts.'),
  showOversized: z.boolean().default(DEFAULTS.showOversized)
    .description('List files past `maxFileBytes`; they are marked oversized and carry no diff.'),
})

/** One listed file on a card. */
interface ChangeFile {
  path: string
  display: string
  added: number
  deleted: number
  binary?: true
  oversized?: true
}

/** The summary one turn announced. */
interface Summary {
  turn: number
  cwd: string
  files: ChangeFile[]
  total: number
  added: number
  deleted: number
}

/** One listed file with the two sides its diff preview needs. */
interface SideEntry {
  file: ChangeFile
  before: HeldSide
  after: HeldSide
}

/** One writing shell command awaiting its post-command checkpoint. */
interface CommandState {
  turn: TurnState
  at: number
  /** Case-folded exact targets the command declared. */
  files: Set<string>
  /** Case-folded directory prefixes the command named, each ending in `/`. */
  dirs: string[]
  /** Compiled wildcard targets the command named. */
  globs: { source: string, test: (value: string) => boolean }[]
}

/** A file-tool claim on a path: the owning session and when it was claimed. */
interface Claim {
  owner: string
  at: number
}

/** A writing command's window, shared so a checkpoint sees concurrent writers. */
interface Window {
  session: string
  root: string
  at: number
  end: number | undefined
}

/** The tables one plugin instance shares across its recorders. */
interface Environment {
  /** path -> claim: a file tool already captured this path, so a shell
   * checkpoint for the same path must not take it from that session. */
  precise: Map<string, Claim>
  /** command id -> window: writing commands, shared so a checkpoint can see
   * which other sessions were writing at the same time. */
  shells: Map<string, Window>
  /** Roots whose over-budget subtrees were already reported, once each. */
  reported: Set<string>
  baseline: Baseline
  /** Host logger, so failures land in the session log rather than a console. */
  warn: (message: string) => void
  /** Debug-only attribution trace: why a captured path was dropped. */
  trace: (message: string) => void
}

/** What the plugin reads from a session. */
interface Session {
  id: string | number
  header?: {
    /** Working directory the host reports. */
    cwd?: string
    origin?: string
    delegationDepth?: number
    parentSession?: string
  }
  /** Append an event to the session log. */
  append: (type: string, data: Record<string, unknown>) => { seq: number }
  /** Synchronous snapshot of the events already on disk. */
  snapshotEvents?: () => { type: string, seq: number, data: unknown }[]
}

/** One session event, as the host hands it to a hook. */
interface SessionEvent {
  type: string
  time?: number
  seq: number
  /** Only the field the event's own type defines is set. */
  data: {
    /** Turn number, on `turn/start`. */
    turn: number
    /** Result message, on `tool/result`. */
    message?: { toolCallId?: string | number, isError?: boolean }
  }
}

/** One tool execution, as the host hands it to a hook. */
interface ToolExecution {
  name: string
  callId: string | number
  arguments: unknown
  agent?: { session?: Session }
}

/** The host surface this plugin uses. */
interface HostContext {
  logger?: { warn: (message: string) => void, debug?: (message: string) => void }
  reflect?: { get?: (name: string, strict: boolean) => unknown }
  fs: { processPath: (target: unknown) => string }
  sessions: { get: (id: string) => Session | undefined, list?: () => Session[] }
  provide: (name: string, value: unknown) => void
  effect: (factory: () => () => void) => void
  on(event: 'session/created', handler: (session: Session) => void): void
  on(event: 'session/disposed', handler: (session: Session) => void): void
  on(event: 'session/event', handler: (session: Session, event: SessionEvent) => void): void
  on(
    event: 'agent/turn-stopping',
    handler: (input: { agent: { session: Session }, turn: number }) => Promise<void> | void,
  ): void
  on(
    event: 'tools/pre-execute' | 'tools/execute',
    handler: (exec: ToolExecution, next: () => Promise<unknown>) => Promise<unknown>,
    options?: { prepend: boolean },
  ): void
  on(
    event: 'fs/write-intent' | 'fs/edit-intent' | 'fs/delete-intent',
    handler: (target: unknown, actor: ToolExecution | undefined, next: () => Promise<unknown>) => Promise<unknown>,
    options?: { prepend: boolean },
  ): void
}

/** A parsed row config, read only through these helpers. */
function fieldsOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/**
 * Normalise the profile config into concrete bounds.
 */
function bounds(config: unknown): Limits {
  const source = fieldsOf(config)
  const pick = (key: 'maxFileBytes' | 'maxFiles' | 'budgetBytes'): number => {
    const value = source[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : DEFAULTS[key]
  }
  const list = (key: 'shellTools'): string[] => {
    const value = source[key]
    if (!Array.isArray(value)) return DEFAULTS[key]
    const strings = value.filter((x: unknown): x is string => typeof x === 'string')
    // An array whose entries are all non-strings must not silence shell
    // attribution: an empty shell-tool list would never checkpoint a command,
    // dropping every child-process write without a trace.
    return strings.length > 0 ? strings : DEFAULTS[key]
  }
  const dirs = (key: 'excludeDirs'): string[] => {
    const value = source[key]
    if (!Array.isArray(value)) return DEFAULTS[key]
    // An explicit empty list turns the default build-dir exclusion off.
    return value.filter((x: unknown): x is string => typeof x === 'string')
  }
  // Path rules keep an explicit empty list as "no rules"; entries are trimmed
  // and separators normalised once here, so matching never re-parses them.
  const paths = (key: 'excludePaths' | 'includePaths'): string[] => {
    const value = source[key]
    if (!Array.isArray(value)) return DEFAULTS[key]
    const cleaned: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim().replace(/\\/g, '/')
      if (trimmed !== '') cleaned.push(trimmed)
    }
    return cleaned
  }
  // Only a real boolean switches a category off; a config that spells it
  // `"false"` or drops the key keeps the default (everything listed).
  const flag = (key: FlagKey): boolean => {
    const value = source[key]
    return typeof value === 'boolean' ? value : DEFAULTS[key]
  }
  return {
    maxFileBytes: pick('maxFileBytes'),
    maxFiles: pick('maxFiles'),
    budgetBytes: pick('budgetBytes'),
    shellTools: list('shellTools'),
    excludeDirs: dirs('excludeDirs'),
    excludePaths: paths('excludePaths'),
    includePaths: paths('includePaths'),
    showAdded: flag('showAdded'),
    showModified: flag('showModified'),
    showDeleted: flag('showDeleted'),
    showOutside: flag('showOutside'),
    showBinary: flag('showBinary'),
    showOversized: flag('showOversized'),
  }
}

/**
 * True when `absolute` is the working directory or sits below it. Comparison
 * folds case on Windows, so a drive letter spelled either way still matches.
 */
function inside(root: string, absolute: string): boolean {
  const base = keyOf(root).replace(/\/+$/, '')
  const path = keyOf(absolute)
  return path === base || path.startsWith(`${base}/`)
}

/**
 * Which category a change falls in, read off the two sides it was captured
 * with: a side that was absent is a creation or a removal, anything else
 * (including a side captured only as a marker) is an in-place change.
 */
function categoryOf(before: HeldSide, after: HeldSide): 'added' | 'deleted' | 'modified' {
  const had = before.kind !== 'absent'
  const has = after.kind !== 'absent'
  if (!had && has) return 'added'
  if (had && !has) return 'deleted'
  return 'modified'
}


/**
 * Summaries a session keeps. Each is a few hundred bytes (paths, counts,
 * flags), so a thousand of them is well under a megabyte; past that the
 * oldest card numbers stop resolving, which no one scrolls back to.
 */
const SUMMARIES_KEPT = 1000



/**
 * Turns whose two full-text sides stay available for diff previews. A card's
 * diff matters while the turn is fresh; keeping every turn's before/after
 * texts would make a long session grow without bound.
 */
const SIDES_KEPT = 30

/** Bytes of diff sides one session keeps across all turns. */
const SIDES_BYTES = 32 * 1024 * 1024

/** Bytes of before content one turn may hold across every capture. A bulk
 * edit beyond this keeps only the paths, so a pathological turn cannot pin
 * gigabytes of text until it ends. */
const CAPTURE_BYTES = 32 * 1024 * 1024

/** Precise-owner claims kept before the oldest are dropped; bounds a storm's RAM. */
const PRECISE_CAP = 50000

/** Milliseconds a filesystem change time may sit outside a command's window:
 * the clock, the filesystem's timestamp granularity, and a delayed close all
 * move the stamp slightly. */
const WINDOW_SLACK_MS = 2000

/** Writing-command windows kept for cross-session ambiguity checks. */
const SHELLS_KEPT = 200

/** A command still running this long stops blocking other sessions' unnamed
 * changes: a hung call must not silence attribution across the whole client. */
const STALE_WINDOW_MS = 30 * 60 * 1000

/** A redirection writes the disk; it is tested on command text with quoted
 * strings removed, so `grep "=>"` is not mistaken for a writer. */
const REDIRECT_HINT = /(?:^|[^<>*-])>/

/** A package manager invocation that only reads, end to end. */
const READ_ONLY_PACKAGE = /^\s*(?:npm|pnpm|yarn)\s+(?:ls|list|view|info|outdated|help|--version|-v|config\s+(?:get|list|ls))\b[^;&|\n<>]*$/i

/** A package manager invocation that is not one of the read-only forms. */
const PACKAGE_WRITER = /\b(?:npm|pnpm|yarn|npx)\b(?!\s+(?:ls|list|view|info|outdated|config\s+(?:get|list|ls)|help|--version|-v)\b)/i

/** Formatters that rewrite their path arguments when given a write flag. */
const FORMAT_WRITE = /\b(?:eslint|prettier|stylelint|biome|oxlint|ruff|clang-format|gofmt|standard)\b[^\n]*?(?:--fix|--write|--in-place|(?:\s)-w(?:\s|$))/
const CLANG_IN_PLACE = /\bclang-format\b[^\n]*?(?:\s)-i(?:\s|$)/i
const SED_IN_PLACE = /\bsed\b[^\n]*?(?:\s(?:-[A-Za-z]*i|--in-place)\b)/i

/** Formatters that rewrite in place by default. */
const FORMAT_DEFAULT = /\b(?:black|isort|rustfmt)\b/

/** A check-style flag makes a formatter read-only. */
const FORMAT_CHECK = /--(?:check|check-only|diff|list-different)\b/

/** Commands and APIs that write the disk even without a redirection. Kept
 * broad on purpose: naming a writer only enables attribution, while missing
 * one silently drops a turn's shell writes. */
export const WRITE_HINT = /(?<![\w./-])\.\/[^\s"'`|;&]+|sed\s+-i|\btee\b|\b(?:rm|cp|mv|mkdir|touch|chmod|ln|bash|sh)\b|\bnode\b|\bpython[0-9.]*\b|\bpwsh\b|\bgit\s+(?:apply|checkout|reset|clean|mv|rm|restore|pull|merge|rebase|stash|switch|cherry-pick|am)\b|Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Remove-Item|Rename-Item|Export-Csv|Export-Clixml|Expand-Archive|\b(?:make|cmake|ninja|gradle|mvn|msbuild|dotnet|cargo|bun|deno|ruby|php|perl|Rscript)\b|\bgo\s+(?:build|install|run|generate|test)\b|\b(?:pip|uv|conda|poetry|composer|gem)\s+(?:install|uninstall|sync|add|create|update)\b|\bcurl\b[^\n]*\s-[oO]\b|\bwget\b|\b(?:tar|unzip|zip|7z|robocopy|xcopy)\b|\b(?:del|erase|rmdir|move)\b|writeFile|appendFile|createWriteStream|copyFile|renameSync|unlinkSync|rmSync|mkdirSync|os\.remove|shutil\.|\.to_csv|\.to_excel|\.to_parquet|savefig|\.save\(|writeTextFile|Bun\.write|open\s*\(\s*(?:'[^']*'|"[^"]*"|[^,]*)\s*,\s*['"][wax]/i

/**
 * Remove the contents of single- and double-quoted strings, keeping the
 * quote characters. Redirection inside a quoted argument is text, not a
 * write; a writer such as `bash -lc "echo x > y"` still names `bash` outside
 * the quotes and is caught by {@link WRITE_HINT}. An apostrophe inside a word
 * and a backslash-escaped shell character follow the target extractor's rules,
 * so the classifier and the extractor agree on `don't` and `\>`.
 */
function unquoted(text: string): string {
  let result = ''
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = ''
      continue
    }
    if (char === '\\' && index + 1 < text.length && /[\s"'$`\\>]/.test(text[index + 1])) {
      index += 1
      continue
    }
    if ((char === '"' || char === "'") && (index === 0 || /[\s;|&(=<>]/.test(text[index - 1]))) {
      quote = char
      result += char
      continue
    }
    result += char
  }
  return result
}

/**
 * Whether a shell command may write the disk. A read-only command opens no
 * checkpoint at all: this is the fix for a read-only turn absorbing another
 * session's batch writes.
 *
 * `options.redirects: false` marks a code body, where `>` is a comparison
 * rather than a redirection.
 */
export function hasWriter(text: string, options: { redirects?: boolean } = {}): boolean {
  if (typeof text !== 'string' || text === '') return false
  const bare = unquoted(text)
  if (options.redirects !== false && REDIRECT_HINT.test(bare)) return true
  if (READ_ONLY_PACKAGE.test(text)) return false
  if (PACKAGE_WRITER.test(bare)) return true
  // Formatters: some write only with a flag, some by default; `--check` and
  // friends make even a default writer read-only.
  if (/\bdprint\s+(?:fmt|format)\b/.test(bare) && !FORMAT_CHECK.test(bare)) return true
  if (FORMAT_DEFAULT.test(bare) && !FORMAT_CHECK.test(bare)) return true
  if (FORMAT_WRITE.test(bare) || CLANG_IN_PLACE.test(bare) || SED_IN_PLACE.test(bare)) return true
  // `open(path, mode)`: the mode decides, and only the mode's own quote may
  // feed the class — `open("x", "r")` must stay read-only.
  if (/\bopen\s*\(\s*(?:'[^']*'|"[^"]*"|[^,]*)\s*,\s*['"][wax]/.test(text)) return true
  return WRITE_HINT.test(bare)
}

/**
 * Every string leaf of a JSON value, joined; tool arguments arrive as one
 * JSON string and paths hide in command text, code bodies, or file fields.
 */
function stringLeaves(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return ''
  const parts: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') parts.push(node)
    else if (Array.isArray(node)) node.forEach(walk)
    else if (node !== null && typeof node === 'object') {
      const bag = fieldsOf(node)
      for (const key of Object.keys(bag)) walk(bag[key])
    }
  }
  walk(value)
  return parts.join('\n')
}

/**
 * Validate the summary fields this plugin persisted in a `workspace/changes`
 * event. The event type is shared with the built-in plugin, whose payload is
 * only `{ turn }`, so a missing or malformed block is simply not restored.
 */
function restoredSummary(data: unknown): Summary | undefined {
  if (data === null || typeof data !== 'object') return undefined
  const source = fieldsOf(data)
  const { turn, cwd, files, total, added, deleted } = source
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1) return undefined
  if (typeof cwd !== 'string' || cwd === '') return undefined
  if (typeof total !== 'number' || !Number.isSafeInteger(total)) return undefined
  if (typeof added !== 'number' || !Number.isSafeInteger(added)) return undefined
  if (typeof deleted !== 'number' || !Number.isSafeInteger(deleted)) return undefined
  if (!Array.isArray(files)) return undefined
  for (const file of files) {
    if (file === null || typeof file !== 'object') return undefined
    const entry = fieldsOf(file)
    const { path, display, added: fileAdded, deleted: fileDeleted, binary, oversized } = entry
    if (typeof path !== 'string' || path === '') return undefined
    if (typeof display !== 'string' || display === '') return undefined
    if (typeof fileAdded !== 'number' || !Number.isSafeInteger(fileAdded)) return undefined
    if (typeof fileDeleted !== 'number' || !Number.isSafeInteger(fileDeleted)) return undefined
    if (binary !== undefined && binary !== true) return undefined
    if (oversized !== undefined && oversized !== true) return undefined
  }
  return { turn, cwd, files, total, added, deleted }
}

/**
 * Whether a side is the marker kept for content no capture could read.
 */
function isUnknownSide(side: HeldSide): boolean {
  return side.kind === 'unknown'
}

/**
 * One turn's state.
 */
class TurnState {
  /** Turn number. */
  turn: number
  /** Absolute path -> the content the path held before this turn first
   * touched it (a file-tool capture or a command-pre checkpoint side). */
  captures: Map<string, HeldSide>
  /** Bytes held by `captures`; bounded by CAPTURE_BYTES. */
  capturesBytes: number
  /** Absolute path -> the content this turn's own last write left behind,
   * read at that write's end. Diffing before against this side keeps a later
   * foreign write from hiding — or folding into — this turn's change. */
  afterSides: Map<string, Side>
  /** Bytes held by `afterSides`; bounded by CAPTURE_BYTES. */
  afterBytes: number
  /** Paths with a file-tool write whose result has not arrived yet, so their
   * after side is not trustworthy and record must read the disk instead. */
  pendingAfter: Set<string>
  /** Absolute path -> when its before side was taken, so a later foreign
   * file-tool write can keep the path off this card. */
  captureAt: Map<string, number>
  /** Absolute path -> the end of the shell command that captured it; a
   * change time past it means someone wrote the file again afterwards. */
  captureEnd: Map<string, number>
  /** Whether a summary was already announced for this turn. */
  recorded: boolean

  constructor(turn: number) {
    this.turn = turn
    this.captures = new Map<string, HeldSide>()
    this.capturesBytes = 0
    this.afterSides = new Map<string, Side>()
    this.afterBytes = 0
    this.pendingAfter = new Set<string>()
    this.captureAt = new Map<string, number>()
    this.captureEnd = new Map<string, number>()
    this.recorded = false
  }
}

/**
 * Per-session recorder: captures file-tool mutations, checkpoints each
 * writing shell command, and serves the summaries it announced while the
 * session lives.
 */
class Recorder {
  /** The session whose turns are recorded. */
  session: Session
  /** The session working directory. */
  cwd: string
  /** Capture bounds. */
  limits: Limits
  /** `limits.excludePaths` compiled once for this recorder. */
  excludeRules: PathRule[]
  /** `limits.includePaths` compiled once; empty means no whitelist. */
  includeRules: PathRule[]
  /** The user's home directory. */
  home: string
  /** The user's temp directory, for `$TEMP` expansion. */
  temp: string
  /** The checkpoint root this session resolves to. */
  root: string
  /** Shared precise-owner table and baseline. */
  environment: Environment
  /** The open turn, when one is being recorded. */
  turn: TurnState | null
  /** Announced summaries, keyed by the announcing event's sequence. Each is
   * small — paths, counts, flags — and lives as long as the session. */
  summaries: Map<number, Summary>
  /** The full-text sides behind the newest summaries, keyed the same way.
   * Bounded by SUMMARIES_KEPT: these hold two copies of each changed file. */
  sides: Map<number, SideEntry[]>
  /** Bytes held by `sides`; bounded by SIDES_BYTES. */
  sidesBytes: number
  /** Paths each file-tool call captured, so a failed call can release them. */
  calls: Map<string, Set<string>>
  /** Whether a capture belongs to a file-tool call or to a shell command. */
  owners: Map<string, string>
  /** Writing shell commands awaiting their post-command checkpoint. */
  commands: Map<string, CommandState>
  /** Serialises captures so a tool cannot write ahead of its own capture. */
  chain: Promise<void>
  /** The in-flight announcement, so a second hook waits for it. */
  recording: Promise<void> | undefined

  constructor(
    session: Session,
    cwd: string,
    limits: Limits,
    home: string,
    temp: string,
    root: string,
    environment: Environment,
  ) {
    this.session = session
    this.cwd = cwd
    this.limits = limits
    this.excludeRules = pathRules(limits.excludePaths)
    this.includeRules = pathRules(limits.includePaths)
    this.home = home
    this.temp = temp
    this.root = root
    this.environment = environment
    this.turn = null
    this.summaries = new Map<number, Summary>()
    this.sides = new Map<number, SideEntry[]>()
    this.sidesBytes = 0
    this.calls = new Map<string, Set<string>>()
    this.owners = new Map<string, string>()
    this.commands = new Map<string, CommandState>()
    this.chain = Promise.resolve()
    this.recording = undefined
  }

  /**
   * Queue one task behind every earlier one; resolves after the work settles,
   * never rejecting.
   */
  enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(async () => {
      try {
        await task()
      } catch (error) {
        // A capture or comparison failure must not break the tool call or the turn.
        this.warn(error)
      }
    })
    this.chain = run
    return run
  }

  /**
   * Record a failure without throwing into the host's hook chain.
   */
  warn(error: unknown): void {
    const stack: unknown = error !== null && typeof error === 'object' && 'stack' in error
      ? error.stack
      : undefined
    const message = stack ? String(stack) : String(error)
    this.environment.warn(`turn-changes: ${message}`)
  }

  /**
   * Open a turn.
   */
  start(turn: number): void {
    // A command left over from the previous turn (a record that failed) must
    // not keep its window open: every later checkpoint in this workspace would
    // treat it as an active concurrent writer and drop unnamed paths.
    for (const key of this.commands.keys()) {
      this.environment.shells.delete(`${String(this.session.id)}\u0000${key}`)
    }
    this.turn = new TurnState(turn)
    this.calls = new Map<string, Set<string>>()
    this.owners = new Map<string, string>()
    this.commands = new Map<string, CommandState>()
  }

  /**
   * Capture the content a path holds before this turn's first write to it.
   * The write is also recorded in the precise-owner table: when another
   * session's file tool writes the same path during a shell command, that
   * change belongs to the other session, not to this one.
   *
   * The capture is charged against a per-turn byte cap. Past the cap the path
   * is still listed (with zero counts) instead of pinning an unbounded amount
   * of text until the turn ends.
   *
   * @param absolute - absolute path the tool is about to mutate.
   * @param callId - the tool call that owns the capture.
   */
  capture(absolute: string, callId?: string | number): void {
    const key = callId === undefined ? undefined : String(callId)
    const at = Date.now()
    // The claim outlives a missing turn (a session restored mid-turn still owns
    // its writes), but content can only be charged to a turn.
    const turn = this.turn
    if (key !== undefined) {
      // Only a file tool's own write is precise evidence. A named shell path
      // is speculative (the command may not write it), so it must not block
      // another session's checkpoint from claiming a real change.
      //
      // The claim is refreshed on every intent, not just the turn's first
      // write to the path: a file tool may write the same file again while
      // another session's command runs, and that later write must still keep
      // the command off the path. Re-inserting also makes eviction drop the
      // least recently written path instead of the first one ever seen.
      this.environment.precise.delete(absolute)
      this.environment.precise.set(absolute, { owner: String(this.session.id), at })
      if (this.environment.precise.size > PRECISE_CAP) {
        const oldest = this.environment.precise.keys().next().value
        if (oldest !== undefined) this.environment.precise.delete(oldest)
      }
      let paths = this.calls.get(key)
      if (paths === undefined) {
        paths = new Set<string>()
        this.calls.set(key, paths)
      }
      paths.add(absolute)
      // This file tool is the newest writer, so an earlier shell command's
      // end-of-window bound no longer applies to the path.
      turn?.captureEnd.delete(absolute)
      // Until the tool reports back, the stored after side predates this write.
      turn?.pendingAfter.add(absolute)
    }
    if (turn === null) return
    if (turn.captures.has(absolute)) return
    void this.enqueue(async () => {
      if (turn.captures.has(absolute)) return
      let side: HeldSide
      try {
        side = await captureText(absolute, this.limits.maxFileBytes)
      } catch {
        side = { kind: 'unknown', byteLength: 0 }
      }
      if (turn.captures.has(absolute)) return
      const cost = sideCost(side)
      if (turn.capturesBytes + cost > CAPTURE_BYTES) {
        turn.captures.set(absolute, { kind: 'unknown', byteLength: 0 })
        turn.captureAt.set(absolute, at)
        // Keep the owner even for a path kept as a marker: a failed tool must
        // still be able to release it and its claim.
        if (callId !== undefined) this.owners.set(absolute, String(callId))
        return
      }
      turn.captures.set(absolute, side)
      turn.captureAt.set(absolute, at)
      turn.capturesBytes += cost
      if (callId !== undefined) this.owners.set(absolute, String(callId))
    })
  }

  /**
   * Read the side this turn's own write left behind, right after the write
   * finished. The record step diffs the turn-start side against this snapshot,
   * so a file another session writes afterwards neither hides this turn's
   * change nor gets folded into its diff.
   */
  async snapshotAfter(absolute: string, turn: TurnState): Promise<void> {
    let side: Side
    try {
      side = await captureText(absolute, this.limits.maxFileBytes)
    } catch {
      return
    }
    turn.pendingAfter.delete(absolute)
    const cost = sideCost(side)
    const previous = turn.afterSides.get(absolute)
    if (previous !== undefined) turn.afterBytes -= sideCost(previous)
    if (turn.afterBytes + cost > CAPTURE_BYTES) {
      // Past the cap: keep the turn-start side only and fall back to the
      // record-time read, which is still gated.
      turn.afterSides.delete(absolute)
      if (turn.afterBytes < 0) turn.afterBytes = 0
      return
    }
    turn.afterSides.set(absolute, side)
    turn.afterBytes += cost
    if (turn.afterBytes < 0) turn.afterBytes = 0
  }

  /**
   * Snapshot the after side of every path one successful file-tool call wrote.
   * Queued so it runs before the turn's record step.
   */
  captureAfter(callId: string | number | undefined): Promise<void> {
    const key = String(callId)
    const turn = this.turn
    const paths = this.calls.get(key)
    if (turn === null || paths === undefined) return Promise.resolve()
    return this.enqueue(async () => {
      for (const path of paths) {
        if (!turn.captures.has(path)) continue
        await this.snapshotAfter(path, turn)
      }
    })
  }

  /**
   * Checkpoint one writing shell command before it runs. The reconciliation
   * absorbs every change that happened before the command, so the diff after
   * the command belongs to the command alone. The baseline scan is lazy: a
   * session that never runs a writing shell command never scans its root.
   *
   * The checkpoint is queued, not run in place: a still-queued `finishShell`
   * of the previous command must reconcile first, or this checkpoint would
   * absorb that command's writes before they were attributed.
   *
   * `options` is passed to {@link shellTargets}.
   */
  prepareShell(callId: string | number, text: string, options: { redirects?: boolean } = {}): Promise<void> {
    const turn = this.turn
    if (turn === null) return Promise.resolve()
    const key = String(callId)
    return this.enqueue(async () => {
      const { baseline, shells } = this.environment
      // Wait for the fill to finish, not for a timer: an incomplete content
      // cache turns a before side into `unknown` and loses its line counts.
      // The tree walk is still proportional to the tree; content capture stops
      // at the budget.
      await baseline.scan(this.root, this.cwd).catch(error => this.warn(error))
      // A subtree whose content did not fit the budget is skipped whole: shell
      // changes inside it stay off the card. Say so once per root instead of
      // letting the card look merely empty.
      if (baseline.skipped.size > 0 && !this.environment.reported.has(keyOf(this.root))) {
        this.environment.reported.add(keyOf(this.root))
        const sample = [...baseline.skipped].slice(0, 3).join(', ')
        this.warn(new Error(
          `turn-changes: ${baseline.skipped.size} subtree(s) under ${this.root} exceed the content budget `
          + `and shell changes inside them are left off the card (${sample}${baseline.skipped.size > 3 ? ', …' : ''})`,
        ))
      }
      const pre = await baseline.reconcile(this.root, this.cwd)
      for (const path of [...pre.changed, ...pre.added, ...pre.removed]) await baseline.refresh(path, this.cwd)
      // The instant the command actually starts: after the pre-command walk.
      const at = Date.now()
      // Evidence is resolved now, before the command runs, so a target the
      // command deletes (`rm -rf dist`) is still recognisable as a directory.
      const targets = shellTargets(text, this.cwd, this.temp, this.home, options)
      if (targets.truncated) {
        this.warn(new Error('a shell command declared more write targets than one checkpoint keeps; the rest are not attributed'))
      }
      const files = new Set<string>()
      const dirs: string[] = []
      for (const path of targets.paths) {
        const target = keyOf(path)
        try {
          if ((await stat(path)).isDirectory()) dirs.push(`${target}/`)
          else files.add(target)
        } catch {
          // Absent before the command: it may be a new file or a new directory
          // the command creates. Registering both spellings is harmless for a
          // file (a path cannot be a file and a directory at once) and lets
          // `cp -r src newdir` cover the files it creates inside `newdir`.
          files.add(target)
          dirs.push(`${target}/`)
        }
      }
      const globs = targets.globs.map(pattern => globRegExp(pattern))
      this.commands.set(key, { turn, at, files, dirs, globs })
      const id = `${String(this.session.id)}\u0000${key}`
      shells.delete(id)
      shells.set(id, { session: String(this.session.id), root: this.root, at, end: undefined })
      while (shells.size > SHELLS_KEPT) {
        // Drop a finished window first: evicting an open one would hide a
        // concurrent writer and let a checkpoint claim its change.
        let victim: string | undefined
        for (const [candidate, entry] of shells) {
          if (entry.end !== undefined) {
            victim = candidate
            break
          }
        }
        const oldest = victim ?? shells.keys().next().value
        if (oldest !== undefined) shells.delete(oldest)
      }
    })
  }

  /**
   * Checkpoint one shell command after it returns. Reconciliation finds the
   * paths this command changed; their pre-command content is still cached, so
   * the first touch of each path keeps the turn-start side. A path created and
   * deleted inside the command is absent on both sides and never enters the
   * card; a path that existed before and is gone now enters with every line
   * deleted.
   *
   * A path is this command's only when it is a declared write target: a
   * redirection destination, a write-command argument, an output flag, a
   * file-writing API's literal path, or a directory/glob target that covers it.
   * A change time inside the command's window, no file tool of another session
   * claiming it, and — when another writing command of another session
   * overlapped — an exact target are the remaining conditions. A path that
   * merely changed inside the window is dropped: it may be someone else's build.
   *
   * The changed paths are folded into the cache at the next checkpoint rather
   * than here, so the next command compares against the disk as it is now.
   *
   * @param callId - the shell tool call.
   * @param endedAt - the host's timestamp of the result event; a tighter window
   *   end than the moment this queued checkpoint happens to run.
   */
  async finishShell(callId: string | number | undefined, endedAt?: number): Promise<void> {
    const key = String(callId)
    if (!this.commands.has(key)) return
    await this.enqueue(() => this.checkpointPost(key, endedAt))
  }

  /**
   * The queued half of {@link finishShell}; also called at turn end for a
   * command whose result never arrived (killed, aborted), so what it already
   * wrote still reaches the card.
   */
  async checkpointPost(key: string, endedAt?: number): Promise<void> {
    const command = this.commands.get(key)
    if (command === undefined) return
    this.commands.delete(key)
    const { baseline, precise, shells } = this.environment
    const turn = command.turn
    const mine = String(this.session.id)
    const rootKey = keyOf(this.root)
    // The window closes at the result event, not at the end of the walk below:
    // a write performed while the post-walk runs belongs to whatever ran after
    // the command, and must not enter this window. The queue may delay this
    // checkpoint, so the result time is the tighter and truer bound; a missing
    // or skewed timestamp falls back to now, never before dispatch.
    const end = endedAt === undefined
      ? Date.now()
      : Math.max(command.at, Math.min(endedAt, Date.now()))
    const post = await baseline.reconcile(this.root, this.cwd)
    const window = shells.get(`${mine}\u0000${key}`)
    if (window !== undefined) window.end = end
    const removed = new Set(post.removed)
    const candidates = [...post.changed, ...post.added, ...post.removed]
    for (const path of candidates) {
      try {
        if (!baseline.allows(path, this.cwd)) continue
        // Positive evidence only: a path merely changed inside the window may
        // be the user's own build or another external writer. It counts only
        // when this command declared it — a write target, a named directory, or
        // a matched glob.
        const target = keyOf(path)
        const named = command.files.has(target)
          || command.dirs.some(prefix => target.startsWith(prefix))
          || command.globs.some(pattern => pattern.test(target))
        if (!named) continue
        if (turn.captures.has(path)) {
          // A later command of this turn wrote the path again: its end is the
          // newest bound, and its own result is the newest after side, so the
          // turn reports the net change and a later foreign write cannot hide it.
          turn.captureEnd.set(path, end)
          await this.snapshotAfter(path, turn)
          continue
        }
        const claim = precise.get(path)
        // A file tool that captured this path while the command was running
        // owns the change; one that captured it earlier is already part of
        // the before side and does not block this command's claim.
        if (claim !== undefined && claim.owner !== mine && claim.at >= command.at) continue
        let stamp: number | undefined
        if (!removed.has(path)) {
          try {
            stamp = (await stat(path)).ctimeMs
          } catch {
            continue
          }
          // A filesystem that reports no usable change time falls back to the
          // conservative overlap rule below instead of claiming every path.
          if (!Number.isFinite(stamp) || stamp <= 0) stamp = undefined
          // A change time outside the command's window is not this command's:
          // it happened while the pre-walk ran or after the result arrived
          // (another session's write, an editor save).
          if (stamp !== undefined && (stamp < command.at - WINDOW_SLACK_MS || stamp > end + WINDOW_SLACK_MS)) continue
        }
        const overlapped = [...shells.values()].some(other => {
          if (other.session === mine) return false
          // Another checkout cannot have written this file: only a window
          // whose root contains this one, or sits inside it, is a candidate.
          const otherKey = keyOf(other.root)
          const shared = otherKey === rootKey
            || otherKey.startsWith(`${rootKey}/`)
            || rootKey.startsWith(`${otherKey}/`)
          if (!shared) return false
          const otherEnd = other.end ?? Date.now()
          if (other.end === undefined && otherEnd - other.at > STALE_WINDOW_MS) return false
          if (stamp === undefined) return other.at <= end && otherEnd >= command.at
          return other.at <= stamp + WINDOW_SLACK_MS && otherEnd >= stamp - WINDOW_SLACK_MS
        })
        // A broad target (a directory or a glob) cannot prove which file the
        // command touched when another session's writing command overlapped;
        // only an exact target survives that tie.
        if (overlapped && !command.files.has(target)) continue
        let before: HeldSide
        if (baseline.contents.has(path)) before = await baseline.sideOf(path, this.cwd)
        else if (baseline.stats.has(path)) before = { kind: 'unknown', byteLength: 0 }
        else before = { kind: 'absent', byteLength: 0 }
        const cost = sideCost(before)
        if (turn.capturesBytes + cost > CAPTURE_BYTES) {
          turn.captures.set(path, { kind: 'unknown', byteLength: 0 })
          this.owners.set(path, 'shell')
        } else {
          turn.captures.set(path, before)
          turn.capturesBytes += cost
          this.owners.set(path, 'shell')
        }
        turn.captureAt.set(path, end)
        turn.captureEnd.set(path, end)
        // Keep the side this command's own write left, read at its end.
        await this.snapshotAfter(path, turn)
        // The cache is deliberately left stale: the next checkpoint
        // reconciles the same change again and refreshes it.
      } catch (error) {
        this.warn(error)
      }
    }
  }

  /**
   * Release the captures and precise claims of a file-tool call that failed.
   * A failed edit must not claim a concurrent shell checkpoint's change, and
   * must not report an external edit that happened while it was failing.
   */
  failCall(callId: string | number | undefined): void {
    const key = String(callId)
    const paths = this.calls.get(key)
    if (paths === undefined) return
    for (const path of paths) {
      let shared = false
      for (const [other, set] of this.calls) {
        if (other !== key && set.has(path)) {
          shared = true
          break
        }
      }
      if (shared) continue
      // A shell command may already own the capture of this turn for the same
      // path; a failed file tool must not erase it.
      if (this.owners.get(path) !== key) continue
      const side = this.turn?.captures.get(path)
      if (side !== undefined && this.turn !== null) {
        this.turn.captures.delete(path)
        this.turn.capturesBytes -= sideCost(side)
        if (this.turn.capturesBytes < 0) this.turn.capturesBytes = 0
      }
      this.turn?.captureAt.delete(path)
      this.turn?.captureEnd.delete(path)
      this.turn?.pendingAfter.delete(path)
      const snapshot = this.turn?.afterSides.get(path)
      if (snapshot !== undefined && this.turn !== null) {
        this.turn.afterSides.delete(path)
        this.turn.afterBytes -= sideCost(snapshot)
        if (this.turn.afterBytes < 0) this.turn.afterBytes = 0
      }
      this.owners.delete(path)
      const claim = this.environment.precise.get(path)
      if (claim !== undefined && claim.owner === String(this.session.id)) this.environment.precise.delete(path)
    }
    this.calls.delete(key)
  }

  /**
   * Wait for every queued capture.
   */
  settled(): Promise<void> {
    return this.chain
  }

  /**
   * Compare the captured sides with the files as they stand and announce the
   * turn's summary.
   */
  record(): Promise<void> {
    // Captured here, not inside the queued task. The queue may still hold
    // captures when the next turn starts, and `start` replaces `this.turn`
    // synchronously — reading it inside the task would then record the new,
    // empty turn and silently drop this one's changes.
    const turn = this.turn
    if (turn === null) return Promise.resolve()
    // The second hook (turn-stopping, then turn/end) must wait for the first
    // announcement instead of resolving at once: the host treats a resolved
    // record as "this turn is on disk" and may move on.
    if (turn.recorded) return this.recording ?? Promise.resolve()
    turn.recorded = true
    const run = this.enqueue(async () => {
      try {
        // A command whose result never arrived (killed, aborted, a dev server)
        // still wrote whatever is on disk now; finalize its checkpoint here so
        // the work it did reaches this turn's card instead of being lost.
        for (const key of [...this.commands.keys()]) await this.checkpointPost(key)
        const listed = new Map<string, SideEntry>()
        for (const [absolute, before] of turn.captures) {
          if (before.kind === 'unsupported') continue
          let after: HeldSide | undefined = turn.pendingAfter.has(absolute) ? undefined : turn.afterSides.get(absolute)
          if (after === undefined) {
            // No trustworthy snapshot (a write whose result never arrived, an
            // out-of-root named path, or one past the byte cap): read now and
            // fall back to the conservative gates.
            try {
              after = await captureText(absolute, this.limits.maxFileBytes)
            } catch {
              // A path that cannot be read is not a change to report (a locked
              // file, a read error); skipping it keeps the rest of the card.
              continue
            }
            // A foreign file tool that wrote the path after this capture owns
            // it; a shell-captured path whose change time is past that command's
            // end was written again afterwards. Either way the fallback cannot
            // tell our change from theirs, so the path is dropped.
            const capturedAt = turn.captureAt.get(absolute) ?? 0
            const claim = this.environment.precise.get(absolute)
            if (claim !== undefined && claim.owner !== String(this.session.id) && claim.at > capturedAt) {
              this.environment.trace?.(`turn-changes: dropped ${absolute} (a foreign file tool wrote after the capture)`)
              continue
            }
            const shellEnd = turn.captureEnd.get(absolute)
            if (shellEnd !== undefined) {
              try {
                const changed = (await stat(absolute)).ctimeMs
                if (Number.isFinite(changed) && changed > shellEnd + WINDOW_SLACK_MS) {
                  this.environment.trace?.(`turn-changes: dropped ${absolute} (changed after the command window)`)
                  continue
                }
              } catch {
                // Unreadable or removed: compare the captured sides.
              }
            }
          }
          if (after.kind === 'unsupported') continue
          const unknown = isUnknownSide(before) || isUnknownSide(after)
          const oversized = before.kind === 'oversized' || after.kind === 'oversized'
          // A file tool's write is itself the evidence: an oversized pair is
          // listed with the marker even though its content cannot be compared.
          if (!unknown && !oversized && sameSide(before, after)) continue
          // A switched-off category behaves as if this turn never touched the
          // file: it is not listed, not counted in `total`, and gets no diff.
          if (!this.limits.showOutside && !inside(this.cwd, absolute)) continue
          // Path rules read relative entries from the session working
          // directory, which is the path the card prints; an entry that names a
          // subdirectory session's own files therefore works without the root.
          if (matchesPath(this.excludeRules, this.cwd, absolute)) continue
          if (this.includeRules.length > 0 && !matchesPath(this.includeRules, this.cwd, absolute)) continue
          const category = categoryOf(before, after)
          if (category === 'added' && !this.limits.showAdded) continue
          if (category === 'deleted' && !this.limits.showDeleted) continue
          if (category === 'modified' && !this.limits.showModified) continue
          const label = locate(this.cwd, absolute, this.home)
          const binary = (before.kind === 'file' && before.binary) || (after.kind === 'file' && after.binary)
          if (binary && !this.limits.showBinary) continue
          if (oversized && !this.limits.showOversized) continue
          const file: ChangeFile = {
            path: label.path,
            display: label.display,
            added: 0,
            deleted: 0,
          }
          if (binary) file.binary = true
          else if (oversized) file.oversized = true
          else if (!unknown) {
            const compared = compareText(
              before.kind === 'file' ? before.text : null,
              after.kind === 'file' ? after.text : null,
            )
            file.added = compared.added
            file.deleted = compared.deleted
          }
          listed.set(absolute, { file, before, after })
        }
        if (listed.size === 0) return
        const ordered = [...listed.values()]
          .sort((left, right) => left.file.display.localeCompare(right.file.display, 'en'))
        const files = ordered.map(entry => entry.file)
        const kept = files.slice(0, this.limits.maxFiles)
        const summary: Summary = {
          turn: turn.turn,
          cwd: this.cwd,
          files: kept,
          total: files.length,
          added: files.reduce((sum, file) => sum + file.added, 0),
          deleted: files.reduce((sum, file) => sum + file.deleted, 0),
        }
        // The summary rides the event so a session restored from disk can
        // serve its cards again. The built-in plugin appends only `{ turn }`,
        // which is why a built-in card cannot survive a restart.
        const event = this.session.append('workspace/changes', {
          turn: summary.turn,
          cwd: summary.cwd,
          files: summary.files,
          total: summary.total,
          added: summary.added,
          deleted: summary.deleted,
        })
        this.summaries.set(event.seq, summary)
        while (this.summaries.size > SUMMARIES_KEPT) {
          const oldest = this.summaries.keys().next().value
          if (oldest === undefined) break
          this.summaries.delete(oldest)
        }
        const keptSides = ordered.slice(0, this.limits.maxFiles)
        const sideBytes = keptSides.reduce(
          (sum, entry) => sum + sideCost(entry.before) + sideCost(entry.after),
          0,
        )
        // A pathological turn (hundreds of large text files) keeps its numbers
        // but no previews instead of pinning the full texts.
        if (sideBytes <= SIDES_BYTES) {
          this.sides.set(event.seq, keptSides)
          this.sidesBytes += sideBytes
        }
        while (this.sides.size > SIDES_KEPT || this.sidesBytes > SIDES_BYTES) {
          const oldest = this.sides.keys().next().value
          if (oldest === undefined) break
          const entries = this.sides.get(oldest)
          if (entries === undefined) break
          this.sidesBytes -= entries.reduce(
            (sum, entry) => sum + sideCost(entry.before) + sideCost(entry.after),
            0,
          )
          this.sides.delete(oldest)
        }
        if (this.sides.size === 0) this.sidesBytes = 0
        else if (this.sidesBytes < 0) this.sidesBytes = 0
      } catch (error) {
        // Let `turn/end` retry a failed announcement instead of losing the card.
        turn.recorded = false
        throw error
      } finally {
        // The captures hold the turn's full before texts. Release them once
        // the turn is announced; a failed attempt keeps them so `turn/end`
        // can retry instead of losing the card.
        if (this.turn === turn && turn.recorded) {
          this.turn = null
          this.calls.clear()
          this.owners.clear()
          this.commands.clear()
        }
      }
    })
    this.recording = run
    void run.finally(() => {
      if (this.recording === run) this.recording = undefined
    })
    return run
  }
}

/**
 * Mount the plugin on the host.
 *
 * @param ctx - host context carrying `fs`.
 * @param config - optional profile configuration; every field is optional and an
 *   unusable value keeps its default.
 */
export function apply(ctx: HostContext, config?: unknown): void {
  // The built-in @deepseek-ai/dsh-workspace-changes provides the same service,
  // and cordis rejects a second provider by throwing — this plugin would fail
  // to load while the built-in card kept showing its own numbers, reading to
  // the user as "the new plugin is broken". Detect the occupant first and
  // stand down with a message that names the actual fix.
  const log = (message: string): void => {
    const logger = ctx.logger
    if (typeof logger?.warn === 'function') logger.warn(message)
    else console.warn(message)
  }
  const occupant = ctx.reflect?.get?.('workspaceChanges', false)
  if (occupant !== undefined) {
    log(
      'turn-changes: workspaceChanges is already provided, most likely by the built-in '
      + '@deepseek-ai/dsh-workspace-changes. Set `disabled: true` on its row in the profile\'s '
      + 'cordis.patch.yml and restart. Standing down; nothing was registered.',
    )
    return
  }
  const limits = bounds(config)
  const canonical = (value: string): string => {
    try {
      return realpathSync.native(value)
    } catch {
      return value
    }
  }
  const home = canonical(homedir())
  const temp = canonical(tmpdir())
  /** Recorders by session id. */
  const recorders = new Map<string, Recorder>()
  /** Restored summaries: session id -> announcing seq -> summary. */
  const history = new Map<string, Map<number, Summary>>()
  /** Tool executions that belong to a recorded session, so their file intents resolve to it. */
  const byExecution = new WeakMap<ToolExecution, Recorder>()
  /** Shared shell-checkpoint state: the precise claims and the baseline. */
  const trace = (message: string): void => {
    const logger = ctx.logger
    const debug = logger?.debug
    if (logger !== undefined && typeof debug === 'function') debug.call(logger, message)
  }
  const environment: Environment = {
    precise: new Map<string, Claim>(),
    shells: new Map<string, Window>(),
    reported: new Set<string>(),
    baseline: new Baseline(limits.maxFileBytes, limits.budgetBytes, limits.excludeDirs, limits.excludePaths),
    /** Host logger, so failures land in the session log rather than a console. */
    warn: log,
    /** Debug-only attribution trace: why a captured path was dropped. */
    trace,
  }
  /** Checkpoint roots with their session counts, so the last session out drops them. */
  const rootRefs = new Map<string, { sessions: Set<string> }>()
  /** Resolved cwd -> root, each resolved once. */
  const rootCache = new Map<string, { base: string, root: string }>()
  const cwdOf = (session: Session | undefined): string | undefined => session?.header?.cwd

  /**
   * Resolve a session's working directory and its checkpoint root, once.
   *
   * The official fs service keys every path by `realpath`, so a cwd that
   * differs only in drive-letter case (`d:\proj` vs `D:\proj`) or reaches the
   * project through a junction would key the same file two different ways:
   * a file tool would capture it under the real path while the checkpoint
   * recorded it under the given one, showing one file twice and breaking the
   * ownership lookup that keeps a sibling session off this card.
   */
  const baseOf = (cwd: string): { base: string, root: string } => {
    const cached = rootCache.get(cwd)
    if (cached !== undefined) return cached
    let base = cwd
    try {
      base = realpathSync.native(cwd)
    } catch {
      // A missing directory keeps its given form; the root walk still decides.
    }
    // The root is the enclosing checkout; with none, the directory itself.
    // The walk must not leave `dir` at the drive root, or every path on the
    // volume would look like it sits inside the checkpoint root.
    let root = base
    let dir = base
    for (let hops = 0; hops < 12; hops++) {
      if (existsSync(join(dir, '.git'))) {
        root = dir
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    const entry = { base, root }
    rootCache.set(cwd, entry)
    return entry
  }

  /**
   * Retain one root for a session, scanning its baseline on first use.
   */
  const retainRoot = (root: string, sessionId: string, base: string): void => {
    let entry = rootRefs.get(root)
    if (entry === undefined) {
      entry = { sessions: new Set<string>() }
      rootRefs.set(root, entry)
      // A scan failure must never become an unhandled rejection: the next
      // checkpoint (or a reload) retries with the same root.
      void environment.baseline.scan(root, base).catch(error => environment.warn(error))
    }
    entry.sessions.add(sessionId)
  }

  /**
   * Release one session's hold on a root, dropping it when none remain.
   * Idempotent: a duplicate `session/disposed` for the same session must not
   * decrement another session's hold and drop a baseline still in use.
   */
  const releaseRoot = (root: string, sessionId: string): void => {
    const entry = rootRefs.get(root)
    if (entry === undefined) return
    if (!entry.sessions.delete(sessionId)) return
    if (entry.sessions.size > 0) return
    rootRefs.delete(root)
    environment.baseline.dropRoot(root)
  }

  /**
   * Whether this session is recorded: subagent sessions report through their
   * parent, matching the built-in plugin's scope.
   */
  const eligible = (session: Session | undefined): boolean => (session?.header?.origin === 'subagent' || (session?.header?.delegationDepth ?? 0) > 0) === false

  /**
   * Index the summaries persisted in a session's `workspace/changes` events,
   * so a session restored from disk serves its cards again. The read is
   * synchronous by necessity: the client fetches a summary once, treats a 404
   * as final, and has no retry. Bounded per session and across sessions.
   */
  const remember = (session: Session): void => {
    if (!eligible(session)) return
    const key = String(session.id)
    if (history.has(key)) return
    let events: { type: string, seq: number, data: unknown }[]
    try {
      // The synchronous snapshot reader is deprecated in favour of an async
      // service, but the card route cannot wait: a late answer is a missing card.
      events = session.snapshotEvents?.() ?? []
    } catch {
      return
    }
    const summaries = new Map<number, Summary>()
    for (const event of events) {
      if (event.type !== 'workspace/changes') continue
      const summary = restoredSummary(event.data)
      if (summary === undefined) continue
      summaries.set(event.seq, summary)
      while (summaries.size > SUMMARIES_KEPT) {
        const oldest = summaries.keys().next().value
        if (oldest === undefined) break
        summaries.delete(oldest)
      }
    }
    if (summaries.size === 0) return
    history.set(key, summaries)
  }

  /**
   * The recorder a tool execution reports to. A subagent session keeps no
   * recorder of its own: the files it writes belong to the turn of the session
   * that delegated the work, so the `parentSession` chain is followed until a
   * recorded ancestor is found. Without this the card silently drops every
   * file written by delegated work.
   */
  const recorderFor = (session: Session | undefined): Recorder | undefined => {
    let cursor: Session | undefined = session
    for (let hop = 0; cursor !== undefined && hop < 8; hop++) {
      if (eligible(cursor)) return recorders.get(String(cursor.id))
      const parentId = cursor.header?.parentSession
      cursor = parentId === undefined ? undefined : ctx.sessions.get(parentId)
    }
    return undefined
  }

  /**
   * The recorder for one session, created on first use.
   */
  const recorderOf = (session: Session, cwd: string): Recorder => {
    const key = String(session.id)
    let recorder = recorders.get(key)
    if (recorder === undefined) {
      const { base, root } = baseOf(cwd)
      retainRoot(root, key, base)
      // The recorder labels paths relative to `base`, not the given cwd, so a
      // symlinked cwd does not turn every file into a `../real-…` label.
      recorder = new Recorder(session, base, limits, home, temp, root, environment)
      recorders.set(key, recorder)
    }
    return recorder
  }

  ctx.provide('workspaceChanges', {
    /**
     * The summary announced by one `workspace/changes` event.
     */
    summary(sessionId: string | number, seq: number): Summary | undefined {
      const key = String(sessionId)
      return recorders.get(key)?.summaries.get(seq) ?? history.get(key)?.get(seq)
    },
    /**
     * Compare one listed file's turn-start and turn-end content.
     *
     * @param signal - the client's cancel signal: a comparison nobody waits for
     *   any more must not run at all.
     */
    async diff(
      sessionId: string | number,
      seq: number,
      index: number,
      signal?: AbortSignal,
    ): Promise<
      | { kind: 'binary', path: string, display: string }
      | { kind: 'oversized', path: string, display: string }
      | {
        kind: 'text'
        path: string
        display: string
        before: boolean
        after: boolean
        hunks: DiffHunk[]
        coarse: boolean
      }
      | undefined
    > {
      const aborted = (): boolean => signal?.aborted === true
      if (aborted()) return undefined
      const sides = recorders.get(String(sessionId))?.sides.get(seq)
      const entry = sides?.[index]
      if (entry === undefined) return undefined
      const { file, before, after } = entry
      if (file.binary === true) return { kind: 'binary', path: file.path, display: file.display }
      if (file.oversized === true) return { kind: 'oversized', path: file.path, display: file.display }
      if (before.kind === 'unknown' || after.kind === 'unknown') return undefined
      const compared = compareText(
        before.kind === 'file' ? before.text : null,
        after.kind === 'file' ? after.text : null,
      )
      if (aborted()) return undefined
      return {
        kind: 'text',
        path: file.path,
        display: file.display,
        before: before.kind === 'file',
        after: after.kind === 'file',
        hunks: compared.hunks,
        coarse: compared.coarse,
      }
    },
  })

  ctx.on('session/created', (session) => remember(session))

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      if (eligible(session)) {
        const cwd = cwdOf(session)
        if (typeof cwd === 'string' && cwd !== '') recorderOf(session, cwd).start(event.data.turn)
      }
      return
    }
    if (event.type === 'tool/result') {
      const id = event.data?.message?.toolCallId
      const recorder = recorderFor(session)
      if (recorder !== undefined) {
        // A writing shell command is checkpointed after it returns, success or
        // failure: a half-run command may still have written half a file. The
        // event's own timestamp bounds the command window, not the moment the
        // queued checkpoint gets to run.
        if (recorder.commands.has(String(id))) {
          void recorder.finishShell(id, typeof event.time === 'number' ? event.time : undefined)
        }
        if (event.data?.message?.isError === true) {
          // A failed file tool releases its captures and its precise claim: it
          // must not report, or claim, a change it never made.
          recorder.failCall(id)
        } else if (recorder.calls.has(String(id))) {
          // A successful file tool: snapshot the content its own write left,
          // before another session can write the same path and hide it.
          void recorder.captureAfter(id)
        }
      }
      return
    }
    const recorder = recorders.get(String(session.id))
    if (recorder === undefined) return
    if (event.type === 'turn/end') void recorder.record()
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const recorder = recorders.get(String(agent.session.id))
    if (recorder !== undefined && recorder.turn?.turn === turn) await recorder.record()
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    // Map the execution for the file-tool intents its body will raise. The
    // shell checkpoint waits for `tools/execute`: pre-execute runs before an
    // approval prompt, and a checkpoint taken then would attribute whatever
    // happened while the user decided to a command that had not started.
    const recorder = recorderFor(exec.agent?.session)
    if (recorder !== undefined) byExecution.set(exec, recorder)
    return next()
  })

  ctx.on('tools/execute', async (exec, next) => {
    const recorder = recorderFor(exec.agent?.session)
    if (recorder !== undefined) {
      const name = exec.name
      if (typeof name === 'string' && limits.shellTools.includes(name)) {
        // Dispatch is the last hook that still runs before the child process:
        // approval has happened, so the checkpoint covers the command alone.
        // The reconciliation absorbs everything earlier; write targets outside
        // the checkpoint root are captured now, so the before side can never
        // read the write itself.
        const text = stringLeaves(exec.arguments)
        // A code body has no shell redirection: `>` there is a comparison, and
        // treating the right operand as a path would attribute an unrelated
        // file that happens to share the variable's name.
        const options = { redirects: name !== 'run_code' }
        if (hasWriter(text, options)) {
          await recorder.prepareShell(exec.callId, text, options)
          // A path inside the root is covered by the checkpoint (or, for build
          // output, deliberately excluded). Only declared write targets are
          // captured: a file the command merely reads is not its output. The
          // comparison is case-folded, as the filesystem is on Windows.
          const rootKey = `${keyOf(recorder.root)}/`
          for (const path of shellTargets(text, recorder.cwd, temp, home, options).paths) {
            if (!keyOf(path).startsWith(rootKey)) recorder.capture(path)
          }
        }
        await recorder.settled()
      } else {
        await recorder.settled()
      }
    }
    return next()
  }, { prepend: true })

  /**
   * Capture a path a file tool is about to mutate, before the write runs.
   *
   * @param target - the filesystem target of the intent.
   * @param actor - the tool execution that raised it.
   * @param next - the rest of the intent chain.
   */
  const captureIntent = async (
    target: unknown,
    actor: ToolExecution | undefined,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const recorder = actor === undefined ? undefined : byExecution.get(actor)
    if (recorder === undefined || actor === undefined) return next()
    // Read the before side before the chain authorises the write. If the read
    // raced the write (a large file, a busy queue), it would capture the
    // post-write content; the two sides would compare equal and a real change
    // would silently drop off the card.
    recorder.capture(ctx.fs.processPath(target), actor.callId)
    await recorder.settled()
    try {
      return await next()
    } catch (error) {
      // The chain refused or failed, so no write happened: release the capture
      // and its precise claim instead of leaving a phantom owner behind.
      recorder.failCall(actor.callId)
      throw error
    }
  }
  ctx.on('fs/write-intent', captureIntent, { prepend: true })
  ctx.on('fs/edit-intent', captureIntent, { prepend: true })
  ctx.on('fs/delete-intent', captureIntent, { prepend: true })

  ctx.on('session/disposed', (session) => {
    const key = String(session.id)
    // A disposed session's open windows would read as live concurrent writers.
    for (const [id, entry] of environment.shells) {
      if (entry.session === key) environment.shells.delete(id)
    }
    const recorder = recorders.get(key)
    if (recorder !== undefined) {
      releaseRoot(recorder.root, key)
      recorders.delete(key)
    }
    history.delete(key)
    // The cwd mapping is one short string pair per session; dropping it keeps
    // a long-lived client from carrying every directory it ever opened.
    const cwd = cwdOf(session)
    if (typeof cwd === 'string') rootCache.delete(cwd)
  })
  // Sessions restored before this plugin mounted still deserve their cards.
  try {
    for (const session of ctx.sessions.list?.() ?? []) remember(session)
  } catch {
    // A store without a list surface simply waits for session/created.
  }
  ctx.effect(() => () => {
    recorders.clear()
    history.clear()
    // Shared tables would otherwise outlive the plugin instance (a reload
    // keeps the module-level closure alive), holding the last turn's paths.
    environment.precise.clear()
    environment.shells.clear()
    rootRefs.clear()
    rootCache.clear()
  })
}
