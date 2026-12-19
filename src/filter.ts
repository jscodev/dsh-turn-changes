import { isAbsolute } from 'node:path'
import { globRegExp, keyOf } from './evidence.js'

/** Characters that turn a configured path into a glob. */
const GLOB = /[*?[]/

/** One configured path rule, ready to test a candidate. */
export interface PathRule {
  /** @param relative - path below the root, POSIX separators, case folded.
   * @param absolute - the same path folded, for absolute patterns. */
  test(relative: string, absolute: string): boolean
}

/**
 * Compile one configured entry: an absolute path, a relative path (a file or
 * a directory subtree) or a glob. A glob without a separator matches the file
 * name at any depth, so `*.map` needs no `**`.
 *
 * @param pattern - one entry from `excludePaths` / `includePaths`.
 */
function ruleOf(pattern: string): PathRule | undefined {
  const clean = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (clean === '') return undefined
  if (isAbsolute(clean)) {
    const folded = keyOf(clean)
    return {
      test: (_relative, absolute) => absolute === folded || absolute.startsWith(`${folded}/`),
    }
  }
  if (GLOB.test(clean)) {
    const glob = globRegExp(clean)
    const scoped = clean.includes('/')
    return {
      test: (relative) => {
        if (relative === '') return false
        const name = scoped ? relative : relative.slice(relative.lastIndexOf('/') + 1)
        return glob.test(name)
      },
    }
  }
  const folded = keyOf(clean)
  return {
    test: (relative) => relative === folded || relative.startsWith(`${folded}/`),
  }
}

/**
 * Compile a config list into rules, dropping empties.
 *
 * @param patterns - entries as spelled in the profile.
 */
export function pathRules(patterns: string[]): PathRule[] {
  const rules: PathRule[] = []
  for (const pattern of patterns) {
    const rule = ruleOf(pattern)
    if (rule !== undefined) rules.push(rule)
  }
  return rules
}

/**
 * Path below `root`, POSIX separators and case folded, or the empty string when
 * the path sits outside the root.
 *
 * @param root - checkpoint root.
 * @param absolute - candidate path.
 */
export function relativeTo(root: string, absolute: string): string {
  const base = keyOf(root).replace(/\/+$/, '')
  const target = keyOf(absolute)
  if (target === base || !target.startsWith(`${base}/`)) return ''
  return target.slice(base.length + 1)
}

/**
 * Whether any rule matches the candidate.
 *
 * @param rules - compiled rules.
 * @param root - checkpoint root.
 * @param absolute - candidate path.
 */
export function matchesPath(rules: PathRule[], root: string, absolute: string): boolean {
  if (rules.length === 0) return false
  const relative = relativeTo(root, absolute)
  const target = keyOf(absolute)
  return rules.some(rule => rule.test(relative, target))
}
