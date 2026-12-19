/**
 * One side of a change: a missing path, a path that is not a regular file, a
 * file too large to keep, or a file with its text (or, when binary, a digest).
 */
export type Side = {
    kind: 'absent';
    byteLength: number;
} | {
    kind: 'unsupported';
    byteLength: number;
} | {
    kind: 'oversized';
    size: number;
    byteLength: number;
} | {
    kind: 'file';
    text: string;
    binary: boolean;
    hash?: string;
    byteLength: number;
};
/** A side, or the marker a turn keeps for content it captured no text of. */
export type HeldSide = Side | {
    kind: 'unknown';
    byteLength: number;
};
/**
 * Read a path's current content: absent, unsupported, oversized, or a file
 * with text (or a binary digest), its byte length, and its budget cost.
 */
export declare function captureText(absolute: string, maxBytes: number): Promise<Side>;
/**
 * Budget bytes one side occupies. Text costs its raw byte length; a binary
 * side costs only its digest; absent, unsupported, and oversized sides are
 * free (oversized files are never cached).
 */
export declare function sideCost(side: HeldSide | undefined): number;
/**
 * Whether two sides hold the same content. Text compares exactly; a binary
 * side compares its digest, so rewriting identical bytes lists nothing.
 */
export declare function sameSide(a: HeldSide | undefined, b: HeldSide | undefined): boolean;
