/**
 * Line comparison for the changed-file card: counts and unified hunks with a
 * fixed number of context lines. Pure functions, no dependencies, so the
 * behaviour is unit-testable without a Host.
 *
 * @module dsh-turn-changes/lib/text-diff
 */
/** Context lines kept on both sides of every change in a hunk. */
export const CONTEXT_LINES = 3;
/**
 * Line ceiling for the quadratic table. A range larger than this is first cut
 * at unique-line anchors (see {@link scriptOf}); only a range with no anchors
 * at all — a genuine rewrite — falls back to a whole-range replacement.
 */
const MAX_CELLS = 4_000_000;
/**
 * Split text into lines for comparison. A final newline does not create an
 * extra empty line, so `"a\n"` and `"a"` compare equal — the card counts
 * content lines, not file endings.
 *
 * A trailing carriage return is stripped too, so a CRLF file and its
 * LF-normalised twin compare equal: an end-of-line conversion must not read
 * as a full-file rewrite (N deletions + N insertions over one real change).
 */
export function splitLines(text) {
    if (text === '')
        return [];
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '')
        lines.pop();
    return lines.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
}
/**
 * Compute one edit script through the longest common subsequence of both line
 * arrays.
 *
 * @param headBefore - lines dropped from the front of the old side, so the
 *   reported line numbers stay absolute.
 * @param headAfter - the same shift on the new side; the two differ once an
 *   anchor has matched a line at unequal positions.
 * @returns one entry per line, or null when the table would exceed {@link MAX_CELLS}.
 */
function editScript(before, after, headBefore = 0, headAfter = 0) {
    const n = before.length;
    const m = after.length;
    if (n * m > MAX_CELLS)
        return null;
    const width = m + 1;
    const table = new Int32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            table[i * width + j] = before[i] === after[j]
                ? table[(i + 1) * width + j + 1] + 1
                : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (before[i] === after[j]) {
            ops.push({ kind: 'equal', text: before[i], beforeLine: headBefore + i + 1, afterLine: headAfter + j + 1 });
            i += 1;
            j += 1;
        }
        else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
            ops.push({ kind: 'delete', text: before[i], beforeLine: headBefore + i + 1, afterLine: headAfter + j + 1 });
            i += 1;
        }
        else {
            ops.push({ kind: 'insert', text: after[j], beforeLine: headBefore + i + 1, afterLine: headAfter + j + 1 });
            j += 1;
        }
    }
    while (i < n) {
        ops.push({ kind: 'delete', text: before[i], beforeLine: headBefore + i + 1, afterLine: headAfter + m + 1 });
        i += 1;
    }
    while (j < m) {
        ops.push({ kind: 'insert', text: after[j], beforeLine: headBefore + n + 1, afterLine: headAfter + j + 1 });
        j += 1;
    }
    return ops;
}
/**
 * Count added and deleted lines without an edit script: every line the two
 * sides do not share counts once. It ignores moves, which the exact script
 * would pair up, but it never claims a whole file was rewritten when the
 * comparison is too large to decide.
 */
function sharedCount(before, after) {
    const counts = new Map();
    for (const line of before)
        counts.set(line, (counts.get(line) ?? 0) + 1);
    let matched = 0;
    for (const line of after) {
        const left = counts.get(line) ?? 0;
        if (left === 0)
            continue;
        counts.set(line, left - 1);
        matched += 1;
    }
    return { added: after.length - matched, deleted: before.length - matched };
}
/** Deepest anchor nesting before a range is treated as unmatchable. */
const MAX_ANCHOR_DEPTH = 24;
/**
 * Lines that occur exactly once on each side, as an increasing chain of
 * positions: they are the places the two texts demonstrably agree on, so the
 * ranges between them can be compared on their own.
 *
 * The chain is the longest strictly increasing subsequence by new-side index,
 * which keeps the anchors monotonic — a crossing pair would order the output
 * wrongly.
 */
function anchorPairs(before, after) {
    const onceBefore = new Map();
    const twiceBefore = new Set();
    before.forEach((line, at) => {
        if (onceBefore.has(line))
            twiceBefore.add(line);
        else
            onceBefore.set(line, at);
    });
    const onceAfter = new Map();
    const twiceAfter = new Set();
    after.forEach((line, at) => {
        if (onceAfter.has(line))
            twiceAfter.add(line);
        else
            onceAfter.set(line, at);
    });
    const candidates = [];
    for (let atBefore = 0; atBefore < before.length; atBefore += 1) {
        const line = before[atBefore];
        if (twiceBefore.has(line))
            continue;
        const atAfter = onceAfter.get(line);
        if (atAfter === undefined || twiceAfter.has(line))
            continue;
        candidates.push([atBefore, atAfter]);
    }
    // Longest increasing subsequence on the new-side index, O(n log n).
    const tails = [];
    const previous = new Array(candidates.length).fill(-1);
    for (let at = 0; at < candidates.length; at += 1) {
        const value = candidates[at][1];
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (candidates[tails[mid]][1] < value)
                low = mid + 1;
            else
                high = mid;
        }
        if (low > 0)
            previous[at] = tails[low - 1];
        tails[low] = at;
    }
    const pairs = [];
    for (let at = tails.length === 0 ? -1 : tails[tails.length - 1]; at !== -1; at = previous[at]) {
        pairs.push(candidates[at]);
    }
    return pairs.reverse();
}
/**
 * One edit script for a range, split at unique-line anchors when the quadratic
 * table is too small to hold it.
 *
 * A file edited in a few places far apart leaves a middle that spans the whole
 * file even though only a handful of lines moved; the table refuses that size
 * and the whole file used to be reported as rewritten. Anchors cut such a range
 * into pieces that each fit, and only a genuine whole-file rewrite has none.
 *
 * @returns the script, or null when no decomposition fits the budget.
 */
function scriptOf(before, after, headBefore, headAfter, depth = 0) {
    const direct = editScript(before, after, headBefore, headAfter);
    if (direct !== null)
        return direct;
    if (depth >= MAX_ANCHOR_DEPTH)
        return null;
    const pairs = anchorPairs(before, after);
    if (pairs.length === 0)
        return null;
    const ops = [];
    let atBefore = 0;
    let atAfter = 0;
    for (const [anchorBefore, anchorAfter] of pairs) {
        const piece = scriptOf(before.slice(atBefore, anchorBefore), after.slice(atAfter, anchorAfter), headBefore + atBefore, headAfter + atAfter, depth + 1);
        if (piece === null)
            return null;
        ops.push(...piece);
        ops.push({
            kind: 'equal',
            text: before[anchorBefore],
            beforeLine: headBefore + anchorBefore + 1,
            afterLine: headAfter + anchorAfter + 1,
        });
        atBefore = anchorBefore + 1;
        atAfter = anchorAfter + 1;
    }
    const rest = scriptOf(before.slice(atBefore), after.slice(atAfter), headBefore + atBefore, headAfter + atAfter, depth + 1);
    if (rest === null)
        return null;
    return ops.concat(rest);
}
/**
 * Group the changed lines of an edit script into hunks, keeping
 * {@link CONTEXT_LINES} unchanged lines around each change and merging hunks
 * whose context overlaps.
 */
function hunksOf(ops) {
    const ranges = [];
    ops.forEach((op, at) => {
        if (op.kind === 'equal')
            return;
        const start = Math.max(0, at - CONTEXT_LINES);
        const end = Math.min(ops.length - 1, at + CONTEXT_LINES);
        const last = ranges[ranges.length - 1];
        if (last !== undefined && start <= last[1] + 1)
            last[1] = Math.max(last[1], end);
        else
            ranges.push([start, end]);
    });
    return ranges.map(([start, end]) => {
        const slice = ops.slice(start, end + 1);
        const beforeLines = slice.filter(op => op.kind !== 'insert');
        const afterLines = slice.filter(op => op.kind !== 'delete');
        return {
            oldStart: beforeLines.length === 0 ? Math.max(1, slice[0].beforeLine) : beforeLines[0].beforeLine,
            oldLines: beforeLines.length,
            newStart: afterLines.length === 0 ? Math.max(1, slice[0].afterLine) : afterLines[0].afterLine,
            newLines: afterLines.length,
            lines: slice.map(op => `${op.kind === 'equal' ? ' ' : op.kind === 'delete' ? '-' : '+'}${op.text}`),
        };
    });
}
/**
 * Compare two sides of one path.
 *
 * @param before - turn-start text, null when the file was absent.
 * @param after - turn-end text, null when the file is gone.
 * @returns added and deleted line counts, hunks, and whether the comparison degraded.
 */
export function compareText(before, after) {
    const oldLines = before === null ? [] : splitLines(before);
    const newLines = after === null ? [] : splitLines(after);
    // Drop the equal head and tail first. A one-line edit in a large file then
    // compares two tiny ranges instead of a full matrix, so the card stays exact
    // where the quadratic table used to give up and call the whole file changed.
    let head = 0;
    while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head])
        head += 1;
    let tail = 0;
    while (tail < oldLines.length - head
        && tail < newLines.length - head
        && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail])
        tail += 1;
    // Keep the context lines the hunk format needs: trimming them away would
    // leave a diff without its surrounding unchanged lines.
    const from = head - Math.min(CONTEXT_LINES, head);
    const to = tail - Math.min(CONTEXT_LINES, tail);
    const oldMiddle = oldLines.slice(from, oldLines.length - to);
    const newMiddle = newLines.slice(from, newLines.length - to);
    const ops = scriptOf(oldMiddle, newMiddle, from, from);
    if (ops === null) {
        // No decomposition fitted the budget: every line of the range counts as
        // changed, and the single hunk states that plainly.
        const lines = [
            ...oldMiddle.map(line => `-${line}`),
            ...newMiddle.map(line => `+${line}`),
        ];
        const counted = sharedCount(oldMiddle, newMiddle);
        const start = from + 1;
        return {
            added: counted.added,
            deleted: counted.deleted,
            hunks: lines.length === 0 ? [] : [{
                    oldStart: start, oldLines: oldMiddle.length, newStart: start, newLines: newMiddle.length, lines,
                }],
            coarse: true,
        };
    }
    const added = ops.filter(op => op.kind === 'insert').length;
    const deleted = ops.filter(op => op.kind === 'delete').length;
    return { added, deleted, hunks: hunksOf(ops), coarse: false };
}
