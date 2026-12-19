/**
 * Line comparison for the changed-file card: counts and unified hunks with a
 * fixed number of context lines. Pure functions, no dependencies, so the
 * behaviour is unit-testable without a Host.
 *
 * @module dsh-turn-changes/lib/text-diff
 */
/** Context lines kept on both sides of every change in a hunk. */
export declare const CONTEXT_LINES = 3;
/** One line of an edit script. */
export type DiffKind = 'equal' | 'delete' | 'insert';
export interface DiffOp {
    kind: DiffKind;
    text: string;
    beforeLine: number;
    afterLine: number;
}
export interface DiffHunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
}
export interface TextComparison {
    added: number;
    deleted: number;
    hunks: DiffHunk[];
    coarse: boolean;
}
/**
 * Split text into lines for comparison. A final newline does not create an
 * extra empty line, so `"a\n"` and `"a"` compare equal — the card counts
 * content lines, not file endings.
 *
 * A trailing carriage return is stripped too, so a CRLF file and its
 * LF-normalised twin compare equal: an end-of-line conversion must not read
 * as a full-file rewrite (N deletions + N insertions over one real change).
 */
export declare function splitLines(text: string): string[];
/**
 * Compare two sides of one path.
 *
 * @param before - turn-start text, null when the file was absent.
 * @param after - turn-end text, null when the file is gone.
 * @returns added and deleted line counts, hunks, and whether the comparison degraded.
 */
export declare function compareText(before: string | null, after: string | null): TextComparison;
