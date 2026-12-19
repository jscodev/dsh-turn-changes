/**
 * Path labels for the changed-file card: the relative path inside the session
 * working directory, a `../` path for a sibling, a `~` path under the home
 * directory, otherwise the absolute path. Slash-separated on every platform.
 *
 * @module dsh-turn-changes/lib/paths
 */
import { isAbsolute, relative, sep } from 'node:path'

/** A file named for the card: the link path and the sort label. */
export interface Located {
  path: string
  display: string
}

/** Convert a platform path to slash form. */
export function toPosix(value: string): string {
  return value.replace(/\\/g, '/')
}

/** Whether `absolute` is inside `root`. */
function isInside(root: string, absolute: string): boolean {
  const rel = relative(root, absolute)
  const outside = rel === '..' || rel.startsWith(`..${sep}`)
  return rel !== '' && !outside && !isAbsolute(rel)
}

/**
 * Name one file for the card: the label the client shows and the path its
 * preview links resolve.
 */
export function locate(cwd: string, absolute: string, home: string): Located {
  if (isInside(cwd, absolute)) {
    const rel = toPosix(relative(cwd, absolute))
    return { path: rel, display: rel }
  }
  if (isInside(home, absolute)) {
    return { path: toPosix(absolute), display: `~/${toPosix(relative(home, absolute))}` }
  }
  const rel = relative(cwd, absolute)
  if (!isAbsolute(rel)) {
    // A sibling of the working directory shows `../`, but its durable path is
    // absolute: resolving `../` against a junction cwd would leave the project
    // through the link's parent, not the real one.
    return { path: toPosix(absolute), display: toPosix(rel) }
  }
  return { path: toPosix(absolute), display: toPosix(absolute) }
}
