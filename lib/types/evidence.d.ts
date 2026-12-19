/**
 * Collect every declared write target from one command text.
 *
 * `options.redirects: false` marks a code body, where `>` is a comparison and
 * never a redirection.
 */
export declare function shellTargets(text: string, cwd: string, temp: string, home: string, options?: {
    redirects?: boolean;
}): {
    paths: string[];
    globs: string[];
    truncated: boolean;
};
/**
 * Compile a wildcard target into a matcher. `**` crosses separators, `*` stays
 * within one segment, `?` is one character. The result is not a `RegExp`: a
 * pathological target (`*a*a*a…b`) makes the equivalent regexp backtrack
 * exponentially, and this matcher is called for every candidate path of every
 * checkpoint.
 */
export declare function globRegExp(pattern: string): {
    source: string;
    test: (value: string) => boolean;
};
/**
 * Case-folded comparison key for a path on this platform.
 */
export declare function keyOf(value: string): string;
