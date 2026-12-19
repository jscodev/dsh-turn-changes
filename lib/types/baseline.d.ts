import type { Side } from './capture.js';
import type { PathRule } from './filter.js';
/** The fingerprint a table entry carries, read from one stat result. */
interface Stamp {
    size: number;
    mtimeMs: number;
    ctimeMs: number;
}
/** One file met during a walk, with its stat-only view. */
interface WalkedFile {
    path: string;
    size: number;
    oversized: boolean;
}
/** One directory of the walked tree, with its cacheable byte totals. */
interface WalkNode {
    path: string;
    files: WalkedFile[];
    children: Map<string, WalkNode>;
    own: number;
    total: number;
}
/** What one reconcile found on disk that the stat table does not hold. */
export interface ReconcileResult {
    changed: string[];
    added: string[];
    removed: string[];
}
/**
 * The baseline over one or more checkpoint roots.
 */
export declare class Baseline {
    /** Inclusive cap for a cached file's content. */
    maxFileBytes: number;
    /** Total cap on cached content across all roots. */
    budgetBytes: number;
    /** Directory names or paths configured as build output. */
    excludeDirs: string[];
    /** Configured names split into segment rules and path-prefix rules, folded once. */
    excludeSegments: Set<string>;
    /** Configured names taken as path-prefix rules. */
    excludePaths: string[];
    /** `excludePaths` compiled once: files, subtrees and globs. */
    excludeRules: PathRule[];
    /** Stat table, the always-current view. */
    stats: Map<string, Stamp>;
    /** Cached `captureText` sides by absolute path. */
    contents: Map<string, Side>;
    /** Roots already scanned. */
    scanned: Set<string>;
    /** In-flight scans by root, so consumers can await a settled baseline. */
    pending: Map<string, Promise<void>>;
    /** Bytes held by `contents`; raw text bytes plus binary metadata. */
    bytes: number;
    /** Roots currently in the domain; used to apply path-segment exclusions
     * to directories created after the scan. */
    roots: Set<string>;
    /** Roots released by the last session; reads must not resurrect them. */
    dropped: Set<string>;
    /** Directories whose subtree was too large to cache; their changes stay off cards. */
    skipped: Set<string>;
    /**
     * @param maxFileBytes - inclusive cap for a cached file's content.
     * @param budgetBytes - total cap on cached content across all roots.
     * @param excludeDirs - directory names or paths whose subtrees are build
     *   output: never scanned, never listed from a shell checkpoint.
     * @param patterns - extra path rules (`excludePaths`): single files,
     *   subtrees, absolute paths or globs, applied on top of `excludeDirs`.
     */
    constructor(maxFileBytes: number, budgetBytes: number, excludeDirs?: string[], patterns?: string[]);
    /**
     * Scan one root, filling the stat table and the content cache with whole
     * subtrees that fit the budget. Re-scans share the in-flight promise, so
     * several sessions may race one root.
     *
     * @param root - absolute directory to walk.
     * @param base - directory a relative path rule is resolved against; the
     *   session's working directory, which is not the root when the session was
     *   opened in a subdirectory of the checkout.
     */
    scan(root: string, base?: string): Promise<void>;
    /**
     * Whether a configured directory name or directory path excludes an entry.
     * A bare name (`dist`) matches that segment anywhere under the root, never in
     * the root's own path; a path with a separator (`example/public`) matches that
     * subtree, resolved against the root; an absolute path is used as is.
     *
     * @param root - checkpoint root.
     * @param absolute - candidate path.
     * @param directory - true when the path itself is a directory; false checks
     *   only its ancestors, so a *file* named `dist` is not excluded.
     */
    excludedByName(root: string, absolute: string, directory?: boolean): boolean;
    /**
     * Whether anything configured excludes a path: a directory name, a directory
     * path, or a session path rule.
     *
     * @param root - checkpoint root.
     * @param absolute - candidate path.
     * @param directory - true when the path itself is a directory.
     * @param base - directory the configured path rules are resolved against.
     */
    isExcluded(root: string, absolute: string, directory?: boolean, base?: string): boolean;
    /**
     * Walk one root into a directory tree of stat-only entries, then compute
     * each node's cacheable byte total bottom-up.
     *
     * @param root - absolute directory.
     * @param base - directory the configured path rules resolve against.
     */
    walk(root: string, base?: string): Promise<WalkNode>;
    /**
     * Allocate content from one root's tree: cache a subtree only when it fits
     * as a whole, otherwise descend into its smallest children. A leaf that
     * cannot fit is skipped, so its files never list from a shell checkpoint.
     * The root itself is never skipped: a workspace made only of files (no
     * subdirectories) must still attribute its shell writes, so its own files
     * are considered one by one instead.
     *
     * @param root - root being scanned.
     * @param node - tree node to fill.
     */
    fill(root: string, node: WalkNode): Promise<void>;
    /**
     * Cache every file under a node whose subtree already fits the budget.
     *
     * @param root - root being scanned.
     * @param node - tree node.
     */
    cacheNode(root: string, node: WalkNode): Promise<void>;
    /**
     * Read one candidate into the content cache, charging raw bytes. An
     * oversized file keeps a marker only; an unreadable file stays stat-only.
     *
     * @param root - root being scanned.
     * @param file - candidate.
     */
    cacheFile(root: string, file: WalkedFile): Promise<void>;
    /**
     * Whether a path may cache content. Paths under a released root or under a
     * skipped (over-budget) subtree stay stat-only, so a build tree can never
     * re-enter the cache through a later refresh.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    allows(absolute: string, base?: string): boolean;
    /**
     * Drop a path's cached content and give its bytes back to the budget.
     * Every removal must go through here: a cache entry dropped without
     * crediting `bytes` would keep occupying the budget forever.
     *
     * @param absolute - absolute file path.
     */
    forget(absolute: string): void;
    /**
     * Read a path's current state into the tables, respecting the budget.
     * One unreadable file is left stat-only and never aborts the caller.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    note(absolute: string, base?: string): Promise<void>;
    /**
     * The cached side of a path, or a fresh capture when only stat is held.
     * Used for before sides; never refreshes beyond what `note` recorded.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    sideOf(absolute: string, base?: string): Promise<Side>;
    /**
     * Refresh a path after a confirmed change, attributed or not, so the next
     * turn's before side holds the last confirmed state.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    refresh(absolute: string, base?: string): Promise<void>;
    /**
     * Reconcile one root against the stat table: the checkpoint's only source
     * of evidence for process writes. Every path whose disk state differs from
     * the table is reported; the caller decides which of them it caused.
     *
     * @param root - absolute directory to walk.
     * @param base - directory the configured path rules resolve against.
     * @returns paths whose disk state differs from the table.
     */
    reconcile(root: string, base?: string): Promise<ReconcileResult>;
    /**
     * Drop every entry under a root, once no session uses it anymore. A scan
     * still in flight for that root cannot put entries back: it checks
     * `dropped` before every insert.
     *
     * @param root - absolute directory being released.
     */
    dropRoot(root: string): void;
}
export {};
