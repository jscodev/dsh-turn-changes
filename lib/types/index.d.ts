import z from '@deepseek-ai/schemastery';
/** Stable Loader identity. */
export declare const name = "turn-changes";
/** Services used to resolve mutation targets and delegation lineage. */
export declare const inject: string[];
/**
 * Profile-facing configuration. Every field is normalised again by `bounds()`,
 * so a missing object, a partial one, or an unusable value keeps `DEFAULTS`.
 *
 * The six `show*` switches decide what a card lists. A file hidden by a switch
 * is not listed, not counted in `total`, and offered no diff: switching a
 * category off makes the card behave as if the turn never touched that file.
 * The capture itself still happens, so flipping a switch never changes what
 * the recorded turn can show afterward.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    maxFileBytes: z<number, number, "defined">;
    maxFiles: z<number, number, "defined">;
    budgetBytes: z<number, number, "defined">;
    shellTools: z<string[], string[], "defined">;
    excludeDirs: z<string[], string[], "defined">;
    excludePaths: z<string[], string[], "defined">;
    includePaths: z<string[], string[], "defined">;
    showAdded: z<boolean, boolean, "defined">;
    showModified: z<boolean, boolean, "defined">;
    showDeleted: z<boolean, boolean, "defined">;
    showOutside: z<boolean, boolean, "defined">;
    showBinary: z<boolean, boolean, "defined">;
    showOversized: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    maxFileBytes: z<number, number, "defined">;
    maxFiles: z<number, number, "defined">;
    budgetBytes: z<number, number, "defined">;
    shellTools: z<string[], string[], "defined">;
    excludeDirs: z<string[], string[], "defined">;
    excludePaths: z<string[], string[], "defined">;
    includePaths: z<string[], string[], "defined">;
    showAdded: z<boolean, boolean, "defined">;
    showModified: z<boolean, boolean, "defined">;
    showDeleted: z<boolean, boolean, "defined">;
    showOutside: z<boolean, boolean, "defined">;
    showBinary: z<boolean, boolean, "defined">;
    showOversized: z<boolean, boolean, "defined">;
}>>, "plain">;
/** What the plugin reads from a session. */
interface Session {
    id: string | number;
    header?: {
        /** Working directory the host reports. */
        cwd?: string;
        origin?: string;
        delegationDepth?: number;
        parentSession?: string;
    };
    /** Append an event to the session log. */
    append: (type: string, data: Record<string, unknown>) => {
        seq: number;
    };
    /** Synchronous snapshot of the events already on disk. */
    snapshotEvents?: () => {
        type: string;
        seq: number;
        data: unknown;
    }[];
}
/** One session event, as the host hands it to a hook. */
interface SessionEvent {
    type: string;
    time?: number;
    seq: number;
    /** Only the field the event's own type defines is set. */
    data: {
        /** Turn number, on `turn/start`. */
        turn: number;
        /** Result message, on `tool/result`. */
        message?: {
            toolCallId?: string | number;
            isError?: boolean;
        };
    };
}
/** One tool execution, as the host hands it to a hook. */
interface ToolExecution {
    name: string;
    callId: string | number;
    arguments: unknown;
    agent?: {
        session?: Session;
    };
}
/** The host surface this plugin uses. */
interface HostContext {
    logger?: {
        warn: (message: string) => void;
        debug?: (message: string) => void;
    };
    reflect?: {
        get?: (name: string, strict: boolean) => unknown;
    };
    fs: {
        processPath: (target: unknown) => string;
    };
    sessions: {
        get: (id: string) => Session | undefined;
        list?: () => Session[];
    };
    provide: (name: string, value: unknown) => void;
    effect: (factory: () => () => void) => void;
    on(event: 'session/created', handler: (session: Session) => void): void;
    on(event: 'session/disposed', handler: (session: Session) => void): void;
    on(event: 'session/event', handler: (session: Session, event: SessionEvent) => void): void;
    on(event: 'agent/turn-stopping', handler: (input: {
        agent: {
            session: Session;
        };
        turn: number;
    }) => Promise<void> | void): void;
    on(event: 'tools/pre-execute' | 'tools/execute', handler: (exec: ToolExecution, next: () => Promise<unknown>) => Promise<unknown>, options?: {
        prepend: boolean;
    }): void;
    on(event: 'fs/write-intent' | 'fs/edit-intent' | 'fs/delete-intent', handler: (target: unknown, actor: ToolExecution | undefined, next: () => Promise<unknown>) => Promise<unknown>, options?: {
        prepend: boolean;
    }): void;
}
/** Commands and APIs that write the disk even without a redirection. Kept
 * broad on purpose: naming a writer only enables attribution, while missing
 * one silently drops a turn's shell writes. */
export declare const WRITE_HINT: RegExp;
/**
 * Whether a shell command may write the disk. A read-only command opens no
 * checkpoint at all: this is the fix for a read-only turn absorbing another
 * session's batch writes.
 *
 * `options.redirects: false` marks a code body, where `>` is a comparison
 * rather than a redirection.
 */
export declare function hasWriter(text: string, options?: {
    redirects?: boolean;
}): boolean;
/**
 * Mount the plugin on the host.
 *
 * @param ctx - host context carrying `fs`.
 * @param config - optional profile configuration; every field is optional and an
 *   unusable value keeps its default.
 */
export declare function apply(ctx: HostContext, config?: unknown): void;
export {};
