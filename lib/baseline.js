import { readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { captureText, sideCost } from './capture.js';
import { matchesPath, pathRules } from './filter.js';
/** Directories that are never scanned: dependency trees and git metadata. */
const PRUNE = new Set(['node_modules', '.git']);
/** Case-fold a path on the platforms whose filesystem is case-insensitive. */
const FOLD = process.platform === 'win32'
    ? (value) => value.toLowerCase()
    : (value) => value;
/** Whether a resolved path stays inside a root, so a link cannot escape it. */
function under(root, path) {
    const base = FOLD(root).replace(/[\\/]+$/, '');
    const value = FOLD(path);
    return value === base || value.startsWith(base + sep);
}
/**
 * The fingerprint a table entry carries. `mtimeMs` alone is spoofable — a
 * rewrite that restores the timestamp leaves size and mtime untouched — so
 * `ctimeMs` is part of it: no process can set the change time back.
 */
function stamp(current) {
    return { size: current.size, mtimeMs: current.mtimeMs, ctimeMs: current.ctimeMs };
}
/** Whether a table entry still matches the disk. */
function same(known, current) {
    return known.size === current.size && known.mtimeMs === current.mtimeMs && known.ctimeMs === current.ctimeMs;
}
/**
 * Resolve one directory entry to `file`, `directory`, or `skip`. A symbolic
 * link or junction is followed only when it resolves inside the root and its
 * target was not already visited, so a linked tree stays visible without a
 * cycle and without escaping the checkpoint root.
 *
 * @param visited - folded real paths already followed.
 */
async function kindOf(root, path, entry, visited) {
    if (entry.isFile())
        return 'file';
    if (entry.isDirectory())
        return 'directory';
    if (!entry.isSymbolicLink())
        return 'skip';
    let real;
    try {
        real = await realpath(path);
    }
    catch {
        return 'skip';
    }
    if (!under(root, real))
        return 'skip';
    const key = FOLD(real);
    if (visited.has(key))
        return 'skip';
    let target;
    try {
        target = await stat(path);
    }
    catch {
        return 'skip';
    }
    if (!target.isFile() && !target.isDirectory())
        return 'skip';
    visited.add(key);
    return target.isDirectory() ? 'directory' : 'file';
}
/** Yield to the event loop every N paths so a scan never blocks long. */
const BREATH_EVERY = 64;
/** Files read concurrently inside one fitting subtree. */
const READ_BATCH = 8;
/**
 * The baseline over one or more checkpoint roots.
 */
export class Baseline {
    /** Inclusive cap for a cached file's content. */
    maxFileBytes;
    /** Total cap on cached content across all roots. */
    budgetBytes;
    /** Directory names or paths configured as build output. */
    excludeDirs;
    /** Configured names split into segment rules and path-prefix rules, folded once. */
    excludeSegments;
    /** Configured names taken as path-prefix rules. */
    excludePaths;
    /** `excludePaths` compiled once: files, subtrees and globs. */
    excludeRules;
    /** Stat table, the always-current view. */
    stats;
    /** Cached `captureText` sides by absolute path. */
    contents;
    /** Roots already scanned. */
    scanned;
    /** In-flight scans by root, so consumers can await a settled baseline. */
    pending;
    /** Bytes held by `contents`; raw text bytes plus binary metadata. */
    bytes;
    /** Roots currently in the domain; used to apply path-segment exclusions
     * to directories created after the scan. */
    roots;
    /** Roots released by the last session; reads must not resurrect them. */
    dropped;
    /** Directories whose subtree was too large to cache; their changes stay off cards. */
    skipped;
    /**
     * @param maxFileBytes - inclusive cap for a cached file's content.
     * @param budgetBytes - total cap on cached content across all roots.
     * @param excludeDirs - directory names or paths whose subtrees are build
     *   output: never scanned, never listed from a shell checkpoint.
     * @param patterns - extra path rules (`excludePaths`): single files,
     *   subtrees, absolute paths or globs, applied on top of `excludeDirs`.
     */
    constructor(maxFileBytes, budgetBytes, excludeDirs = [], patterns = []) {
        this.maxFileBytes = maxFileBytes;
        this.budgetBytes = budgetBytes;
        this.excludeDirs = excludeDirs;
        this.excludeSegments = new Set();
        this.excludePaths = [];
        this.excludeRules = pathRules(patterns);
        for (const raw of excludeDirs) {
            const trimmed = raw.trim();
            const dir = trimmed.replace(/[\\/]+$/, '');
            if (dir === '')
                continue;
            if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\'))
                this.excludePaths.push(dir);
            else
                this.excludeSegments.add(FOLD(dir));
        }
        this.stats = new Map();
        this.contents = new Map();
        this.scanned = new Set();
        this.pending = new Map();
        this.bytes = 0;
        this.roots = new Set();
        this.dropped = new Set();
        this.skipped = new Set();
    }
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
    async scan(root, base = root) {
        const inFlight = this.pending.get(root);
        if (inFlight !== undefined)
            return inFlight;
        if (this.scanned.has(root))
            return;
        this.dropped.delete(root);
        this.roots.add(root);
        for (const dir of [...this.skipped]) {
            if (under(root, dir))
                this.skipped.delete(dir);
        }
        const walk = (async () => {
            const tree = await this.walk(root, base);
            if (this.dropped.has(root))
                return;
            await this.fill(root, tree);
            if (!this.dropped.has(root))
                this.scanned.add(root);
        })();
        this.pending.set(root, walk);
        try {
            await walk;
        }
        finally {
            if (this.pending.get(root) === walk)
                this.pending.delete(root);
        }
    }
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
    excludedByName(root, absolute, directory = true) {
        if (this.excludeSegments.size === 0 && this.excludePaths.length === 0)
            return false;
        if (!under(root, absolute))
            return false;
        const target = FOLD(absolute);
        const base = FOLD(root).replace(/[\\/]+$/, '');
        if (this.excludeSegments.size > 0) {
            const relative = target.slice(base.length + 1);
            if (relative !== '') {
                const parts = relative.split(sep);
                const scope = directory ? parts : parts.slice(0, -1);
                for (const part of scope) {
                    if (this.excludeSegments.has(part))
                        return true;
                }
            }
        }
        for (const dir of this.excludePaths) {
            const prefix = FOLD(normalize(isAbsolute(dir) ? dir : join(root, dir))).replace(/[\\/]+$/, '');
            if (target === prefix || target.startsWith(prefix + sep))
                return true;
        }
        return false;
    }
    /**
     * Whether anything configured excludes a path: a directory name, a directory
     * path, or a session path rule.
     *
     * @param root - checkpoint root.
     * @param absolute - candidate path.
     * @param directory - true when the path itself is a directory.
     * @param base - directory the configured path rules are resolved against.
     */
    isExcluded(root, absolute, directory = true, base = root) {
        if (this.excludeSegments.size === 0 && this.excludePaths.length === 0 && this.excludeRules.length === 0) {
            return false;
        }
        if (!under(root, absolute))
            return false;
        if (this.excludedByName(root, absolute, directory))
            return true;
        // Rules are checked on the path itself, so a single file can be excluded
        // without excluding its directory. They resolve against `base`, never
        // against the root: a session opened in `apps/web` means `src/generated`
        // there, not the checkout's own `src/generated`.
        return matchesPath(this.excludeRules, base, absolute);
    }
    /**
     * Walk one root into a directory tree of stat-only entries, then compute
     * each node's cacheable byte total bottom-up.
     *
     * @param root - absolute directory.
     * @param base - directory the configured path rules resolve against.
     */
    async walk(root, base = root) {
        const tree = { path: root, files: [], children: new Map(), own: 0, total: 0 };
        let steps = 0;
        const visited = new Set();
        try {
            visited.add(FOLD(await realpath(root)));
        }
        catch {
            return tree;
        }
        const visit = async (dir, node) => {
            let entries;
            try {
                entries = await readdir(dir, { withFileTypes: true });
            }
            catch {
                return;
            }
            for (const entry of entries) {
                if (this.dropped.has(root))
                    return;
                if (PRUNE.has(entry.name))
                    continue;
                const path = join(dir, entry.name);
                const kind = await kindOf(root, path, entry, visited);
                if (kind === 'directory') {
                    // A configured name or path is a property of the tree: skip the
                    // directory here. `allows()` re-checks the configured rules for
                    // directories created after the scan, so it does not enter `skipped`
                    // (which tracks over-budget content only). A session path rule is a
                    // property of *this* session's config, so it stays out of `skipped`
                    // as well — another session sharing the root may not have it.
                    if (this.excludedByName(root, path)) {
                        continue;
                    }
                    if (matchesPath(this.excludeRules, base, path))
                        continue;
                    const child = { path, files: [], children: new Map(), own: 0, total: 0 };
                    node.children.set(entry.name, child);
                    await visit(path, child);
                }
                else if (kind === 'file') {
                    if (this.excludedByName(root, path, false) || matchesPath(this.excludeRules, base, path))
                        continue;
                    if (++steps % BREATH_EVERY === 0)
                        await new Promise(resolve => { setImmediate(resolve); });
                    let current;
                    try {
                        current = await stat(path);
                    }
                    catch {
                        this.stats.delete(path);
                        this.forget(path);
                        continue;
                    }
                    if (!current.isFile())
                        continue;
                    if (this.dropped.has(root))
                        return;
                    this.stats.set(path, stamp(current));
                    const oversized = current.size > this.maxFileBytes;
                    node.files.push({ path, size: current.size, oversized });
                    if (!oversized)
                        node.own += current.size;
                }
            }
        };
        await visit(root, tree);
        const total = (node) => {
            let sum = node.own;
            for (const child of node.children.values())
                sum += total(child);
            node.total = sum;
            return sum;
        };
        total(tree);
        return tree;
    }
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
    async fill(root, node) {
        if (this.dropped.has(root))
            return;
        const remaining = () => this.budgetBytes - this.bytes;
        if (node.total <= remaining()) {
            await this.cacheNode(root, node);
            return;
        }
        if (node.children.size === 0 && node.path !== root) {
            if (node.total > 0)
                this.skipped.add(node.path);
            else
                await this.cacheNode(root, node);
            return;
        }
        const own = [...node.files].sort((left, right) => left.size - right.size);
        for (const file of own) {
            if (this.dropped.has(root))
                return;
            if (file.oversized) {
                await this.cacheFile(root, file);
                continue;
            }
            if (file.size > remaining())
                continue;
            await this.cacheFile(root, file);
        }
        const children = [...node.children.values()]
            .sort((left, right) => left.total - right.total || (left.path < right.path ? -1 : 1));
        for (const child of children) {
            if (this.dropped.has(root))
                return;
            if (child.total <= remaining())
                await this.cacheNode(root, child);
            else
                await this.fill(root, child);
        }
    }
    /**
     * Cache every file under a node whose subtree already fits the budget.
     *
     * @param root - root being scanned.
     * @param node - tree node.
     */
    async cacheNode(root, node) {
        // A subtree that fits is read in bounded parallel batches; the per-file
        // budget check still keeps the total inside the cap.
        for (let index = 0; index < node.files.length; index += READ_BATCH) {
            if (this.dropped.has(root))
                return;
            await Promise.all(node.files.slice(index, index + READ_BATCH).map(file => this.cacheFile(root, file)));
        }
        for (const child of node.children.values()) {
            if (this.dropped.has(root))
                return;
            await this.cacheNode(root, child);
        }
    }
    /**
     * Read one candidate into the content cache, charging raw bytes. An
     * oversized file keeps a marker only; an unreadable file stays stat-only.
     *
     * @param root - root being scanned.
     * @param file - candidate.
     */
    async cacheFile(root, file) {
        if (this.dropped.has(root) || this.contents.has(file.path))
            return;
        if (file.oversized) {
            this.contents.set(file.path, { kind: 'oversized', size: file.size, byteLength: 0 });
            return;
        }
        let side;
        try {
            side = await captureText(file.path, this.maxFileBytes);
        }
        catch {
            return;
        }
        // The file changed between the walk and this read (a command wrote it, a
        // refresh already noted the new state): caching this side would pin an
        // older content under the newer stat, and the next turn's before side
        // would be stale. Leave the path stat-only; the caller's refresh decides.
        if (side.kind === 'file' && side.byteLength !== file.size)
            return;
        if (side.kind === 'file') {
            const cost = sideCost(side);
            if (this.bytes + cost > this.budgetBytes)
                return;
            this.contents.set(file.path, side);
            this.bytes += cost;
        }
        else if (side.kind === 'oversized') {
            this.contents.set(file.path, side);
        }
    }
    /**
     * Whether a path may cache content. Paths under a released root or under a
     * skipped (over-budget) subtree stay stat-only, so a build tree can never
     * re-enter the cache through a later refresh.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    allows(absolute, base) {
        for (const root of this.dropped) {
            if (under(root, absolute))
                return false;
        }
        // A build directory created after the scan is not in `skipped` yet; the
        // configured names still decide it.
        for (const root of this.roots) {
            if (!under(root, absolute))
                continue;
            if (this.isExcluded(root, absolute, false, base ?? root))
                return false;
        }
        for (const dir of this.skipped) {
            if (under(dir, absolute))
                return false;
        }
        return true;
    }
    /**
     * Drop a path's cached content and give its bytes back to the budget.
     * Every removal must go through here: a cache entry dropped without
     * crediting `bytes` would keep occupying the budget forever.
     *
     * @param absolute - absolute file path.
     */
    forget(absolute) {
        const side = this.contents.get(absolute);
        if (side === undefined)
            return;
        this.contents.delete(absolute);
        this.bytes -= sideCost(side);
        if (this.bytes < 0)
            this.bytes = 0;
    }
    /**
     * Read a path's current state into the tables, respecting the budget.
     * One unreadable file is left stat-only and never aborts the caller.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    async note(absolute, base) {
        let current;
        try {
            current = await stat(absolute);
        }
        catch {
            this.stats.delete(absolute);
            this.forget(absolute);
            return;
        }
        if (!current.isFile())
            return;
        this.stats.set(absolute, stamp(current));
        if (!this.allows(absolute, base))
            return;
        if (this.contents.has(absolute))
            return;
        if (current.size > this.maxFileBytes) {
            this.contents.set(absolute, { kind: 'oversized', size: current.size, byteLength: 0 });
            return;
        }
        if (this.bytes + current.size > this.budgetBytes)
            return;
        let side;
        try {
            side = await captureText(absolute, this.maxFileBytes);
        }
        catch {
            return;
        }
        if (side.kind === 'file') {
            const cost = sideCost(side);
            if (this.bytes + cost > this.budgetBytes)
                return;
            this.contents.set(absolute, side);
            this.bytes += cost;
        }
        else if (side.kind === 'oversized') {
            this.contents.set(absolute, side);
        }
    }
    /**
     * The cached side of a path, or a fresh capture when only stat is held.
     * Used for before sides; never refreshes beyond what `note` recorded.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    async sideOf(absolute, base) {
        const cached = this.contents.get(absolute);
        if (cached !== undefined)
            return cached;
        let side;
        try {
            side = await captureText(absolute, this.maxFileBytes);
        }
        catch {
            return { kind: 'unsupported', byteLength: 0 };
        }
        if (this.allows(absolute, base)) {
            if (side.kind === 'file') {
                const cost = sideCost(side);
                if (this.bytes + cost <= this.budgetBytes) {
                    this.contents.set(absolute, side);
                    this.bytes += cost;
                }
            }
            else if (side.kind === 'oversized') {
                this.contents.set(absolute, side);
            }
        }
        return side;
    }
    /**
     * Refresh a path after a confirmed change, attributed or not, so the next
     * turn's before side holds the last confirmed state.
     *
     * @param absolute - absolute file path.
     * @param base - directory the configured path rules resolve against.
     */
    async refresh(absolute, base) {
        this.forget(absolute);
        await this.note(absolute, base);
    }
    /**
     * Reconcile one root against the stat table: the checkpoint's only source
     * of evidence for process writes. Every path whose disk state differs from
     * the table is reported; the caller decides which of them it caused.
     *
     * @param root - absolute directory to walk.
     * @param base - directory the configured path rules resolve against.
     * @returns paths whose disk state differs from the table.
     */
    async reconcile(root, base = root) {
        const changed = [];
        const added = [];
        const removed = [];
        const seen = new Set();
        const unreadable = new Set();
        const visited = new Set();
        try {
            visited.add(FOLD(await realpath(root)));
        }
        catch {
            return { changed, added, removed };
        }
        let steps = 0;
        const walk = async (dir) => {
            let entries;
            try {
                entries = await readdir(dir, { withFileTypes: true });
            }
            catch {
                unreadable.add(dir);
                return;
            }
            for (const entry of entries) {
                if (PRUNE.has(entry.name))
                    continue;
                const path = join(dir, entry.name);
                const kind = await kindOf(root, path, entry, visited);
                if (kind === 'directory') {
                    if (this.isExcluded(root, path, true, base))
                        continue;
                    await walk(path);
                }
                else if (kind === 'file') {
                    if (this.isExcluded(root, path, false, base))
                        continue;
                    if (++steps % BREATH_EVERY === 0)
                        await new Promise(resolve => { setImmediate(resolve); });
                    if (!under(root, path))
                        continue;
                    let current;
                    try {
                        current = await stat(path);
                    }
                    catch {
                        unreadable.add(path);
                        continue;
                    }
                    if (!current.isFile())
                        continue;
                    seen.add(path);
                    const known = this.stats.get(path);
                    if (known === undefined)
                        added.push(path);
                    else if (!same(known, current))
                        changed.push(path);
                }
            }
        };
        await walk(root);
        // A reported removal also clears its table entry: a path that is gone (or
        // became a directory) must not be reported missing again on every later
        // reconcile. Content sides stay, so the turn that noticed the removal can
        // still show the before side; paths that only failed to stat are kept.
        const unreadableWithin = (path) => {
            if (unreadable.has(path))
                return true;
            for (const dir of unreadable) {
                if (path.startsWith(dir + sep))
                    return true;
            }
            return false;
        };
        for (const [path] of this.stats) {
            if (!under(root, path))
                continue;
            if (seen.has(path) || unreadableWithin(path))
                continue;
            removed.push(path);
            this.stats.delete(path);
        }
        return { changed, added, removed };
    }
    /**
     * Drop every entry under a root, once no session uses it anymore. A scan
     * still in flight for that root cannot put entries back: it checks
     * `dropped` before every insert.
     *
     * @param root - absolute directory being released.
     */
    dropRoot(root) {
        const isUnderRoot = (path) => under(root, path);
        for (const path of [...this.contents.keys()]) {
            if (isUnderRoot(path))
                this.forget(path);
        }
        for (const path of this.stats.keys()) {
            if (isUnderRoot(path))
                this.stats.delete(path);
        }
        for (const dir of [...this.skipped]) {
            if (isUnderRoot(dir))
                this.skipped.delete(dir);
        }
        this.scanned.delete(root);
        this.pending.delete(root);
        this.roots.delete(root);
        this.dropped.add(root);
        // A long-lived client can open many distinct roots; keep the tombstone
        // set bounded. A re-scan removes its own entry, and a very old tombstone
        // can only matter to a disposed session's stale work.
        if (this.dropped.size > 256) {
            const oldest = this.dropped.values().next().value;
            if (oldest !== undefined)
                this.dropped.delete(oldest);
        }
    }
}
