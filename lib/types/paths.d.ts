/** A file named for the card: the link path and the sort label. */
export interface Located {
    path: string;
    display: string;
}
/** Convert a platform path to slash form. */
export declare function toPosix(value: string): string;
/**
 * Name one file for the card: the label the client shows and the path its
 * preview links resolve.
 */
export declare function locate(cwd: string, absolute: string, home: string): Located;
