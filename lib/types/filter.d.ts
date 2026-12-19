/** One configured path rule, ready to test a candidate. */
export interface PathRule {
    /** @param relative - path below the root, POSIX separators, case folded.
     * @param absolute - the same path folded, for absolute patterns. */
    test(relative: string, absolute: string): boolean;
}
/**
 * Compile a config list into rules, dropping empties.
 *
 * @param patterns - entries as spelled in the profile.
 */
export declare function pathRules(patterns: string[]): PathRule[];
/**
 * Path below `root`, POSIX separators and case folded, or the empty string when
 * the path sits outside the root.
 *
 * @param root - checkpoint root.
 * @param absolute - candidate path.
 */
export declare function relativeTo(root: string, absolute: string): string;
/**
 * Whether any rule matches the candidate.
 *
 * @param rules - compiled rules.
 * @param root - checkpoint root.
 * @param absolute - candidate path.
 */
export declare function matchesPath(rules: PathRule[], root: string, absolute: string): boolean;
