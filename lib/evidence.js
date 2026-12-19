/**
 * Positive evidence for shell attribution.
 *
 * A child process writes the disk directly, so the host raises no intent for
 * it. A file whose change time falls inside the command's window is *not*
 * proof that the command wrote it: the user's own build, an editor save, or a
 * second checkout can land in the same window. To keep the card exact, only
 * paths the command itself declares as write targets count:
 *
 *   - redirection targets (`> out.txt`, `2>> err.log`);
 *   - the write-side arguments of a known writing command (`rm`/`mv`/`sed -i`/
 *     `tee`/`touch`/PowerShell cmdlets…);
 *   - output flags of any command (`--out`, `-o`, `--output`, `--outdir`, …);
 *   - a literal path passed to a file-writing API (`writeFileSync('x')`,
 *     `open('x','w')`, `.to_csv('x')`);
 *   - a glob or a directory those forms name, which covers its matches.
 *
 * Anything else — a path a script computes at runtime, a file a script writes
 * without naming it on the command line — has no evidence and is never
 * attributed. That is the deliberate trade: rather miss a real dynamic write
 * than put someone else's write on the card.
 *
 * The module is pure: it resolves tokens against the current directory but
 * never touches the disk. Directory-ness and existence are decided by the
 * caller, which stats the returned paths *before* the command runs.
 *
 * @module dsh-turn-changes/lib/evidence
 */
import { isAbsolute, join } from 'node:path';
import { toPosix } from './paths.js';
const WIN = process.platform === 'win32';
/** Prefixes that only dispatch another command. */
const WRAPPERS = new Set([
    'sudo', 'doas', 'env', 'time', 'nohup', 'command', 'exec', 'nice', 'ionice',
    'timeout', 'winpty', 'xvfb-run', 'stdbuf', 'setsid', 'builtin',
    'npx', 'pnpx', 'bunx',
]);
/** Shells whose `-c` argument is itself a command line. */
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
/** Commands whose every non-flag argument is a path they mutate. */
const ALL_PATHS = new Set([
    'rm', 'del', 'erase', 'rmdir', 'rd', 'mkdir', 'md', 'touch', 'truncate',
    'unlink', 'mv', 'move', 'rename', 'ren', 'tee',
]);
/** Commands whose last non-flag argument is the destination. */
const DEST_ONLY = new Set(['cp', 'copy', 'install', 'robocopy', 'xcopy', 'scp', 'rsync', 'ln']);
/** Commands whose first argument is not a path (mode, owner, or script). */
const MODE_FIRST = new Set(['chmod', 'chown', 'chgrp']);
/** Commands that edit in place only with `-i`. */
const IN_PLACE = new Set(['sed', 'perl', 'ruby']);
/** PowerShell cmdlets that write the paths they name. */
const PWSH_ALL = new Set([
    'set-content', 'add-content', 'clear-content', 'out-file', 'export-csv',
    'export-clixml', 'remove-item', 'move-item', 'new-item', 'set-item',
]);
const PWSH_DEST = new Set(['copy-item', 'expand-archive']);
/** PowerShell switches that take no value; the next token is not theirs. */
const PWSH_SWITCHES = new Set([
    '-force', '-recurse', '-whatif', '-confirm', '-verbose', '-debug', '-passthru',
    '-nonewline', '-append', '-container', '-leaf', '-raw', '-stream', '-wait',
    '-noclobber', '-usebasicparsing', '-asplaintext', '-forcedirectory', '-followsymlink',
    '-disablecoloring', '-simulate', '-noerroraction', '-notypeinformation',
]);
/** Options of wrapper commands whose next token is a value, not a command. */
const WRAPPER_VALUE_OPTIONS = {
    sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U']),
    doas: new Set(['-u', '-C']),
    env: new Set(['-u', '-C', '-S']),
    nice: new Set(['-n']),
    ionice: new Set(['-c', '-n', '-p']),
    timeout: new Set(['-s', '-k']),
    stdbuf: new Set(['-i', '-o', '-e']),
    'xvfb-run': new Set(['-n', '-s', '-f', '-e', '-l', '-w']),
};
/** Git subcommands whose path arguments name working-tree files. `reset` and
 * `git restore --staged` only move the index, so they are not targets. */
const GIT_PATHS = new Set(['checkout', 'restore', 'rm', 'mv', 'switch', 'stash', 'clean']);
/** Package managers whose install-ish subcommands rewrite a lockfile. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const PACKAGE_WRITES = new Set([
    'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade',
    'dedupe', 'prune', 'ci', 'version', 'init', 'pkg', 'link',
]);
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
/** Formatters/linters that rewrite the files they are given. */
const FIXERS = new Set(['eslint', 'prettier', 'stylelint', 'biome', 'oxlint', 'ruff', 'black', 'isort', 'clang-format', 'gofmt', 'rustfmt', 'dprint', 'standard']);
const FIX_FLAGS = new Set(['--fix', '--write', '-w', '--in-place']);
/** Fixers whose in-place switch is `-i`/`--in-place` rather than a `--fix`. */
const IN_PLACE_FIXERS = new Set(['clang-format']);
/** Options whose next token is a value, never a path this command writes. */
const VALUE_FLAGS = new Set([
    '--loglevel', '--log-level', '--format', '--parser', '--config', '-c',
    '--ignore-path', '--ext', '--cache-location', '--stdin-filepath', '--rule',
    '--plugin', '--print-width', '--tab-width', '--trailing-comma', '--semi',
    '--single-quote', '--no-semi', '--quote-style', '--end-of-line', '--style',
]);
/** Formatters that rewrite in place without a flag; a check flag turns them read-only. */
const DEFAULT_WRITERS = new Set(['black', 'isort', 'rustfmt']);
const CHECK_FLAGS = new Set(['--check', '--check-only', '--diff', '--list-different']);
/** Output flags whose value is a written path, for any command. */
const OUT_FLAG = /^(--?)(?:out|output|outdir|out-dir|outfile|output-file|outputfile|dest|destination|target|save-to)$/i;
/** Targets one command may declare; a pathological arg list stops here. */
const MAX_TARGETS = 4096;
/** File-writing APIs whose first literal argument is a written path. */
const WRITE_API = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|unlink|rmSync|rm|rmdirSync|rmdir|mkdirSync|mkdir|truncateSync|truncate|write_text|write_bytes|savefig|save|to_csv|to_excel|to_parquet|to_json|remove|rmtree|writeTextFile|Bun\.write)\s*\(\s*(?:'([^']*)'|"([^"]*)"|`([^`$]*)`)/g;
/** Copies name their destination second; the source is only read. */
const COPY_API = /\b(?:copyFileSync|copyFile|copySync|copy)\s*\(\s*(?:'[^']*'|"[^"]*"|`[^`$]*`)\s*,\s*(?:'([^']*)'|"([^"]*)"|`([^`$]*)`)/g;
/** Renames/moves change both operands: the source is removed, the target written. */
const MOVE_API = /\b(?:renameSync|rename|moveSync|move|mv)\s*\(\s*(?:'([^']*)'|"([^"]*)"|`([^`$]*)`)\s*,\s*(?:'([^']*)'|"([^"]*)"|`([^`$]*)`)/g;
/** `open(path, 'w'|'a'|'x')` — the mode decides whether the path is written. */
const OPEN_API = /\bopen\s*\(\s*(?:'([^']*)'|"([^"]*)")\s*,\s*(?:'([^'"]*)'|"([^'"]*)")/g;
/**
 * Expand the environment shorthands the old named-path extractor handled:
 * temp and home directory references in every shell spelling.
 */
function expand(text, temp, home) {
    // A shorthand glues its value to whatever follows, and the trailing
    // separator may be the other platform's (`$env:TMP/e.txt`): fold it into the
    // replacement so the resolved path has one spelling, not a mixed
    // `D:\tmp/e.txt`.
    const swap = (body, from, value) => {
        const native = WIN ? value.replaceAll('/', '\\') : value;
        return WIN
            ? body
                .replaceAll(`${from}/`, `${native}\\`)
                .replaceAll(`${from}\\`, `${native}\\`)
                .replaceAll(from, native)
            : body
                .replaceAll(`${from}\\`, `${native}/`)
                .replaceAll(`${from}/`, `${native}/`)
                .replaceAll(from, native);
    };
    const substitute = [
        ['$env:TEMP', temp], ['$env:TMP', temp], ['$env:USERPROFILE', home],
        ['%TEMP%', temp], ['%TMP%', temp], ['%USERPROFILE%', home],
        ['${HOME}', home], ['$HOME', home], ['$TEMP', temp], ['$TMP', temp],
    ];
    let body = substitute.reduce((acc, [from, value]) => swap(acc, from, value), text);
    const nativeHome = WIN ? home.replaceAll('/', '\\') : home;
    if (WIN) {
        body = body.replaceAll('~/', `${nativeHome}\\`).replaceAll('~\\', `${nativeHome}\\`);
    }
    else {
        body = body.replaceAll('~\\', `${nativeHome}/`).replaceAll('~/', `${nativeHome}/`);
    }
    return body.replace(/(^|[\s"'=;|&(<])~(?=$|[\s"';&|)])/g, (_, before) => `${before}${nativeHome}`);
}
/**
 * Whether a backslash escapes the next character here. A Windows path is full
 * of them (`C:\src\a.txt`), so an escape is only a backslash that a shell
 * would consume: before whitespace, a quote, `$`, a backtick, `>`, or another
 * backslash.
 */
function escapesAt(text, index) {
    if (text[index] !== '\\')
        return false;
    const next = text[index + 1];
    if (next === undefined)
        return false;
    return /[\s"'$`\\>]/.test(next);
}
/**
 * Whether a quote character opens a quoted region here. A quote inside a word
 * — `don't`, `it's` — is a literal character: only a shell that treats it as a
 * quote would fail on it, while `cmd`/`PowerShell` write the file happily, and
 * swallowing the whole command line over one apostrophe loses a real write.
 */
function opensQuote(text, index) {
    if (index === 0)
        return true;
    return /[\s;|&(=<>]/.test(text[index - 1]);
}
/**
 * Read a here-document header at a `<<` position: the terminator word and the
 * index just past the header.
 */
function heredocAt(text, index) {
    const match = /^<<-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/.exec(text.slice(index, index + 128));
    const word = match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
    if (match === null || word === undefined || word === '')
        return undefined;
    return { word, end: index + match[0].length };
}
/**
 * Skip a here-document body: those lines are data the command receives on
 * stdin, so parsing them as commands would invent write targets that never
 * happen (`cat > f.txt <<EOF` with a `a > b` line).
 *
 * Returns the index of the terminator's newline, or the text end.
 */
function skipHeredoc(text, from, word) {
    let index = from;
    while (index < text.length) {
        const lineEnd = text.indexOf('\n', index);
        const stop = lineEnd === -1 ? text.length : lineEnd;
        if (text.slice(index, stop).trim() === word)
            return stop;
        if (lineEnd === -1)
            return text.length;
        index = lineEnd + 1;
    }
    return text.length;
}
/**
 * Split a command line into simple commands on `;`, `&&`, `||`, `|`, and
 * newlines, respecting quotes and escapes so a separator inside a string stays
 * put.
 */
function splitSegments(text, heredocs = true) {
    const segments = [];
    let current = '';
    let quote = '';
    let heredocWord = '';
    for (let index = 0; index < text.length; index += 1) {
        const char = text[index];
        if (quote !== '') {
            current += char;
            if (escapesAt(text, index)) {
                current += text[index + 1];
                index += 1;
                continue;
            }
            if (char === quote)
                quote = '';
            continue;
        }
        if (escapesAt(text, index)) {
            current += char + text[index + 1];
            index += 1;
            continue;
        }
        if ((char === '"' || char === "'") && opensQuote(text, index)) {
            quote = char;
            current += char;
            continue;
        }
        // `>|` is the noclobber redirection, not a pipe.
        if (char === '|' && current.endsWith('>')) {
            current += char;
            continue;
        }
        if (heredocs && char === '<' && text[index + 1] === '<'
            && text[index - 1] !== '<' && text[index + 2] !== '<') {
            const header = heredocAt(text, index);
            if (header !== undefined) {
                // Keep scanning the rest of the header line: a redirection or a pipe
                // after `<<WORD` is still command syntax, not part of the here-doc.
                current += text.slice(index, header.end);
                index = header.end - 1;
                heredocWord = header.word;
                continue;
            }
        }
        if (char === ';' || char === '\n' || char === '|' || char === '&') {
            segments.push(current);
            current = '';
            if ((char === '|' || char === '&') && text[index + 1] === char)
                index += 1;
            if (char === '\n' && heredocWord !== '') {
                index = skipHeredoc(text, index + 1, heredocWord);
                heredocWord = '';
            }
            continue;
        }
        current += char;
    }
    segments.push(current);
    return segments.map(part => part.trim()).filter(Boolean);
}
/**
 * Split one segment into tokens, removing quotes and keeping quoted spaces.
 */
function tokenize(segment) {
    const tokens = [];
    let current = '';
    let quote = '';
    let started = false;
    for (let index = 0; index < segment.length; index += 1) {
        const char = segment[index];
        if (quote !== '') {
            if (escapesAt(segment, index)) {
                current += segment[index + 1];
                index += 1;
                continue;
            }
            if (char === quote) {
                quote = '';
                continue;
            }
            current += char;
            continue;
        }
        if (escapesAt(segment, index)) {
            current += segment[index + 1];
            index += 1;
            started = true;
            continue;
        }
        if ((char === '"' || char === "'") && opensQuote(segment, index)) {
            quote = char;
            started = true;
            continue;
        }
        if (/\s/.test(char)) {
            if (started) {
                tokens.push(current);
                current = '';
                started = false;
            }
            continue;
        }
        current += char;
        started = true;
    }
    if (started)
        tokens.push(current);
    return tokens;
}
/**
 * Take the redirections out of one segment: their targets are evidence, and
 * their text must not reach the token list, where `>` would look like an
 * argument (`echo hi>out.txt` carries no `hi>out.txt` argument).
 *
 * Returns the segment without its redirections, and the declared destinations.
 */
function stripRedirects(segment) {
    const targets = [];
    let body = '';
    let quote = '';
    for (let index = 0; index < segment.length; index += 1) {
        const char = segment[index];
        if (quote !== '') {
            body += char;
            if (escapesAt(segment, index)) {
                body += segment[index + 1];
                index += 1;
                continue;
            }
            if (char === quote)
                quote = '';
            continue;
        }
        if (escapesAt(segment, index)) {
            body += char + segment[index + 1];
            index += 1;
            continue;
        }
        if ((char === '"' || char === "'") && opensQuote(segment, index)) {
            quote = char;
            body += char;
            continue;
        }
        if (char !== '>') {
            body += char;
            continue;
        }
        // An fd prefix (`2>`) and a stream merge (`&>`) belong to the operator.
        const fd = /(?:^|\s)(\d{1,2})$/.exec(body);
        if (fd !== null)
            body = body.slice(0, body.length - fd[1].length);
        if (body.endsWith('&'))
            body = body.slice(0, -1);
        index += 1;
        while (segment[index] === '>' || segment[index] === '|')
            index += 1;
        let duplicate = false;
        if (segment[index] === '&') {
            duplicate = true;
            index += 1;
        }
        let cursor = index;
        while (cursor < segment.length && /[ \t]/.test(segment[cursor]))
            cursor += 1;
        let operand = '';
        if (cursor < segment.length) {
            const opening = segment[cursor];
            if ((opening === '"' || opening === "'") && opensQuote(segment, cursor)) {
                cursor += 1;
                while (cursor < segment.length && segment[cursor] !== opening) {
                    operand += segment[cursor];
                    cursor += 1;
                }
                cursor += 1;
            }
            else {
                while (cursor < segment.length && !/[\s;|&()]/.test(segment[cursor])) {
                    if (escapesAt(segment, cursor)) {
                        operand += segment[cursor + 1];
                        cursor += 2;
                        continue;
                    }
                    operand += segment[cursor];
                    cursor += 1;
                }
            }
        }
        // `>&1`, `2>&1`, and `>2` name a descriptor or an fd, not a file.
        if (!duplicate && operand !== '' && !operand.startsWith('&') && !/^\d+$/.test(operand)) {
            targets.push(operand);
        }
        body += ' ';
        index = cursor - 1;
    }
    return { body, targets };
}
/**
 * Resolve one token to an absolute path, or undefined when it is not a path.
 */
function resolve(token, cwd) {
    // A subshell keeps its parentheses attached to the first and last token.
    const value = token.replace(/^\(+/, '').replace(/\)+$/, '').trim();
    if (value === '' || value === '-' || value === '--')
        return undefined;
    if (value.startsWith('-') || value.startsWith('&') || value.startsWith('>'))
        return undefined;
    // An unexpanded variable is not a path. A literal `%` is: `touch "100% done.txt"`
    // writes a real file, and dropping it hides a write.
    if (value.includes('$') || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value))
        return undefined;
    // `user@host:path` and `host:path` name a file on another machine. A
    // single-letter prefix is a Windows drive and stays resolved.
    if (/^[^\\/]+@[^\\/]*:/.test(value) || /^[A-Za-z0-9_.-]{2,}:/.test(value))
        return undefined;
    if (WIN) {
        // Git Bash spells `D:\work\x` as `/d/work/x`.
        const drive = /^\/([a-zA-Z])\/(.*)$/.exec(value);
        if (drive)
            return `${drive[1].toUpperCase()}:\\${drive[2].replaceAll('/', '\\')}`;
    }
    if (isAbsolute(value))
        return value;
    if (value === '.' || value === './')
        return cwd;
    return join(cwd, value);
}
/**
 * Whether a token looks like a path rather than a bare word such as a git ref.
 */
function pathLike(token) {
    if (token === '.' || token === '..')
        return true;
    if (token.includes('/') || token.includes('\\'))
        return true;
    if (/^\.{0,2}[/\\]/.test(token))
        return true;
    if (/^[A-Za-z]:[/\\]/.test(token))
        return true;
    // A dot makes a path only when a real extension follows it: `a.txt` and
    // `.gitignore` are paths, while `feature-1.2` and `v1.2.3` are git refs.
    if (/^\.[^./\\]+$/.test(token))
        return true;
    return /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(token);
}
/**
 * The value a variable binding may hold: one clean path token, with nothing a
 * shell would expand, split, or glob. Anything else stays unbound, so a
 * substitution can never name a path the shell would not write.
 */
function literalPath(value) {
    if (value === '' || value.startsWith('-') || !pathLike(value))
        return undefined;
    if (/[\s"'`$&|;<>(){}*?\[\]=]/.test(value))
        return undefined;
    return value;
}
/** Binding keys of one variable name across the shells the parser reads. */
function bindingKeys(name) {
    return [`local:${name}`, `env:${name}`, `cmd:${name.toLowerCase()}`];
}
/**
 * The pure assignment statement a segment is, if it is one: `$p='x'`,
 * `$p = 'x'`, `$env:X='x'`, `p=x`, `export p=x`, `set "p=x"`. Each pair holds
 * the binding key and the literal value; an undefined value clears the name,
 * so a non-literal assignment never leaves an older literal behind.
 */
function assignmentsOf(tokens) {
    if (tokens.length === 1) {
        const ps = /^\$(env:)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/is.exec(tokens[0]);
        if (ps !== null) {
            return [[`${ps[1] === undefined ? 'local' : 'env'}:${ps[2]}`, literalPath(ps[3])]];
        }
        const sh = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(tokens[0]);
        if (sh !== null)
            return [[`local:${sh[1]}`, literalPath(sh[2])]];
        return undefined;
    }
    // `$p = 'x'` and `$env:X = 'x'`.
    if (tokens.length === 3 && tokens[1] === '=') {
        const ps = /^\$(env:)?([A-Za-z_][A-Za-z0-9_]*)$/i.exec(tokens[0]);
        if (ps !== null) {
            return [[`${ps[1] === undefined ? 'local' : 'env'}:${ps[2]}`, literalPath(tokens[2])]];
        }
    }
    // `export p=x`, `local p=x`, `set "p=x"`.
    if (tokens.length === 2 && /^(?:export|local|set)$/i.test(tokens[0])) {
        const sh = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(tokens[1]);
        if (sh !== null) {
            const cmd = /^set$/i.test(tokens[0]);
            return [[`${cmd ? 'cmd' : 'local'}:${cmd ? sh[1].toLowerCase() : sh[1]}`, literalPath(sh[2])]];
        }
    }
    return undefined;
}
/**
 * Names a segment assigns outside a pure statement (`if ($x) { $p='b' }`, a
 * loop, `$p += …`). Their bindings are cleared: what the shell holds after
 * such a segment is no longer the literal that was read earlier.
 */
function assignedKeys(tokens) {
    const keys = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const ps = /^\$(env:)?([A-Za-z_][A-Za-z0-9_]*)(.*)$/is.exec(token);
        if (ps !== null) {
            const next = tokens[index + 1];
            const writing = ps[3] === ''
                ? next !== undefined && /^[+\-*/]?=$/.test(next)
                : /^[+\-*/]?=/.test(ps[3]);
            if (writing)
                keys.push(...bindingKeys(ps[2]));
            continue;
        }
        const sh = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
        if (sh !== null)
            keys.push(...bindingKeys(sh[1]));
    }
    return keys;
}
/**
 * Substitute a bound variable reference with its literal path. Unbound
 * references stay for `resolve` to drop, and a reference the shell would
 * dereference further (`$p.name`, `$p[0]`, `$p(...)`, `$p:…`) stays too: it
 * is an expression on the value, not the value.
 */
function resolveVars(token, bindings) {
    if (!token.includes('$') && !token.includes('%'))
        return token;
    let out = '';
    let index = 0;
    while (index < token.length) {
        const rest = token.slice(index);
        const ps = /^\$(?:\{(env:)?([A-Za-z_][A-Za-z0-9_]*)\}|(env:)?([A-Za-z_][A-Za-z0-9_]*))/i.exec(rest);
        if (ps !== null) {
            const env = (ps[1] ?? ps[3]) !== undefined;
            const name = ps[2] ?? ps[4];
            const value = bindings.get(`${env ? 'env' : 'local'}:${name}`);
            const after = token[index + ps[0].length];
            if (value !== undefined && !(after !== undefined && /[.[(:]/.test(after))) {
                out += value;
                index += ps[0].length;
                continue;
            }
        }
        const percent = /^%([A-Za-z_][A-Za-z0-9_]*)%/.exec(rest);
        if (percent !== null) {
            const value = bindings.get(`cmd:${percent[1].toLowerCase()}`);
            if (value !== undefined) {
                out += value;
                index += percent[0].length;
                continue;
            }
        }
        out += token[index];
        index += 1;
    }
    return out;
}
/**
 * The effective command of a token list: skip assignments and wrappers.
 */
function commandOf(tokens) {
    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
            index += 1;
            continue;
        }
        const name = token
            .replace(/^\(+/, '')
            .replace(/\)+$/, '')
            .replace(/^.*[\\/]/, '')
            .replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '')
            .toLowerCase();
        if (WRAPPERS.has(name)) {
            index += 1;
            const valueOptions = WRAPPER_VALUE_OPTIONS[name];
            while (index < tokens.length) {
                const token = tokens[index];
                if (!token.startsWith('-')) {
                    if ((name === 'timeout' || name === 'nice' || name === 'ionice')
                        && /^\d+(?:\.\d+)?[smhd]?$/.test(token)) {
                        index += 1;
                        continue;
                    }
                    if (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
                        index += 1;
                        continue;
                    }
                    break;
                }
                if (valueOptions?.has(token) && index + 1 < tokens.length)
                    index += 2;
                else
                    index += 1;
            }
            continue;
        }
        return { name, index };
    }
    return undefined;
}
/**
 * Collect every declared write target from one command text.
 *
 * `options.redirects: false` marks a code body, where `>` is a comparison and
 * never a redirection.
 */
export function shellTargets(text, cwd, temp, home, options = {}) {
    const found = new Set();
    if (typeof text !== 'string' || text === '')
        return { paths: [], globs: [], truncated: false };
    let truncated = false;
    const add = (token, base) => {
        if (found.size >= MAX_TARGETS) {
            truncated = true;
            return;
        }
        const value = resolve(token, base);
        if (value === undefined)
            return;
        if (value.length > 4096)
            return;
        found.add(value);
    };
    const collect = (source, base, depth) => {
        // `cd` persists across the segments of one command line.
        let segmentCwd = base;
        // Literal variable bindings of this text, so `$p='x'; rm $p` names the
        // file it deletes. A binding lives only while the variable holds one clean
        // literal path; a later non-literal or block-scoped assignment clears it.
        const bindings = new Map();
        for (const raw of splitSegments(source, options.redirects !== false)) {
            // Redirections first: their destinations are evidence, and the rest of
            // the segment is tokenized without them. `redirects: false` is a code
            // body, where `>` is a comparison and never a redirection.
            const redirect = options.redirects === false
                ? { body: raw, targets: [] }
                : stripRedirects(raw);
            for (const target of redirect.targets)
                add(resolveVars(target, bindings), segmentCwd);
            const segment = redirect.body;
            const rawTokens = tokenize(segment);
            if (rawTokens.length === 0)
                continue;
            const assigned = assignmentsOf(rawTokens);
            if (assigned !== undefined) {
                for (const [key, value] of assigned) {
                    if (value === undefined)
                        bindings.delete(key);
                    else
                        bindings.set(key, value);
                }
            }
            else {
                for (const key of assignedKeys(rawTokens))
                    bindings.delete(key);
            }
            const tokens = rawTokens.map(token => resolveVars(token, bindings));
            // Literal paths passed to a file-writing API in the command text.
            for (const match of segment.matchAll(WRITE_API)) {
                const value = match[1] ?? match[2] ?? match[3];
                if (value !== undefined && value !== '')
                    add(value, segmentCwd);
            }
            for (const match of segment.matchAll(COPY_API)) {
                const value = match[1] ?? match[2] ?? match[3];
                if (value !== undefined && value !== '')
                    add(value, segmentCwd);
            }
            for (const match of segment.matchAll(MOVE_API)) {
                for (const value of [match[1] ?? match[2] ?? match[3], match[4] ?? match[5] ?? match[6]]) {
                    if (value !== undefined && value !== '')
                        add(value, segmentCwd);
                }
            }
            for (const match of segment.matchAll(OPEN_API)) {
                const value = match[1] ?? match[2];
                const mode = match[3] ?? match[4] ?? '';
                if (value !== undefined && /[wax]/.test(mode))
                    add(value, segmentCwd);
            }
            const command = commandOf(tokens);
            if (command === undefined)
                continue;
            const rest = tokens.slice(command.index + 1);
            const name = command.name;
            if (name === 'cd' || name === 'pushd') {
                const target = rest.find(token => !token.startsWith('-'));
                const next = target === undefined ? undefined : resolve(target, segmentCwd);
                if (next !== undefined)
                    segmentCwd = next;
                continue;
            }
            const plain = rest.filter(token => !token.startsWith('-') && token !== '--');
            // `--out path`, `--output=path`, `-o path` on any command.
            for (let index = 0; index < rest.length; index += 1) {
                const token = rest[index];
                const attached = /^([^=]+)=(.*)$/.exec(token);
                if (attached !== null && OUT_FLAG.test(attached[1])) {
                    if (attached[2] !== '' && !attached[2].startsWith('-'))
                        add(attached[2], segmentCwd);
                    continue;
                }
                const isShort = /^-o$/i.test(token);
                if (isShort || OUT_FLAG.test(token)) {
                    const next = rest[index + 1];
                    if (next !== undefined && !next.startsWith('-'))
                        add(next, segmentCwd);
                }
            }
            // A nested shell command line (`bash -c "…"`, `cmd /c "…"`) is a
            // command set again.
            if (SHELLS.has(name) && depth > 0) {
                for (let index = 0; index < rest.length; index += 1) {
                    const flag = rest[index];
                    if (!/^-[A-Za-z]*c$/i.test(flag) && !/^-(?:command|c)$/i.test(flag) && !/^\/c$/i.test(flag))
                        continue;
                    const inner = rest[index + 1];
                    if (inner !== undefined)
                        collect(inner, segmentCwd, depth - 1);
                }
                continue;
            }
            if (PACKAGE_MANAGERS.has(name)) {
                let base = segmentCwd;
                let sub;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    const dirAttached = /^--(?:prefix|cwd|dir)=(.+)$/i.exec(token);
                    if (dirAttached !== null) {
                        const value = resolve(dirAttached[1], base);
                        if (value !== undefined)
                            base = value;
                        continue;
                    }
                    if (/^--(?:prefix|cwd|dir)$/i.test(token) || token === '-C') {
                        const next = rest[index + 1];
                        if (next !== undefined && !next.startsWith('-')) {
                            const value = resolve(next, base);
                            if (value !== undefined)
                                base = value;
                            index += 1;
                        }
                        continue;
                    }
                    if (token.startsWith('-'))
                        continue;
                    if (sub === undefined)
                        sub = token.toLowerCase();
                }
                // A bare `yarn`/`pnpm`/`bun` is an install too.
                if (sub === undefined || PACKAGE_WRITES.has(sub)) {
                    for (const lock of LOCKFILES)
                        add(lock, base);
                    if (sub === 'version' || sub === 'init' || sub === 'pkg')
                        add('package.json', base);
                }
                continue;
            }
            if (FIXERS.has(name)) {
                const flagged = rest.some(token => FIX_FLAGS.has(token) || token.startsWith('--write'))
                    || (IN_PLACE_FIXERS.has(name) && rest.some(token => token === '-i' || token.startsWith('--in-place')));
                const checking = rest.some(token => CHECK_FLAGS.has(token));
                const inPlace = DEFAULT_WRITERS.has(name) && !checking;
                const subcommand = name === 'dprint'
                    && (plain[0]?.toLowerCase() === 'fmt' || plain[0]?.toLowerCase() === 'format')
                    && !checking;
                if (!flagged && !inPlace && !subcommand)
                    continue;
                // A flag value (`--format json`) is never a path this command writes.
                const values = new Set();
                for (let index = 0; index < rest.length; index += 1) {
                    if (VALUE_FLAGS.has(rest[index]))
                        values.add(rest[index + 1]);
                }
                const args = subcommand ? plain.slice(1) : plain;
                for (const token of args) {
                    if (token === undefined || values.has(token))
                        continue;
                    add(token, segmentCwd);
                }
                continue;
            }
            if (name === 'tar') {
                // Only a creating archive is an output; the same `-f` names the input
                // when extracting, which must not be captured as a write.
                const creating = rest.some(token => /^-[A-Za-z]*c/.test(token) || /^--create$/i.test(token));
                if (!creating)
                    continue;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    const attached = /^--file=(.+)$/i.exec(token);
                    if (attached !== null) {
                        add(attached[1], segmentCwd);
                        continue;
                    }
                    if (/^--file$/i.test(token)) {
                        if (rest[index + 1] !== undefined)
                            add(rest[index + 1], segmentCwd);
                        continue;
                    }
                    if (/^-[A-Za-z]+/.test(token)) {
                        const f = token.indexOf('f', 1);
                        if (f !== -1 && /^[A-Za-z]+$/.test(token.slice(1, f + 1))) {
                            const attached = token.slice(f + 1);
                            if (attached !== '')
                                add(attached, segmentCwd);
                            else if (rest[index + 1] !== undefined)
                                add(rest[index + 1], segmentCwd);
                        }
                    }
                }
                continue;
            }
            if (name === 'zip') {
                if (plain[0] !== undefined)
                    add(plain[0], segmentCwd);
                continue;
            }
            if (name === '7z') {
                const sub = plain[0]?.toLowerCase();
                if ((sub === 'a' || sub === 'u') && plain[1] !== undefined)
                    add(plain[1], segmentCwd);
                continue;
            }
            if (name === 'git') {
                // Skip options that take a value before the subcommand (`-C dir`,
                // `--git-dir=…`), so a checkout path is never mistaken for the verb.
                let subIndex = 0;
                while (subIndex < rest.length) {
                    const token = rest[subIndex];
                    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'].includes(token)) {
                        subIndex += 2;
                        continue;
                    }
                    if (token.startsWith('-')) {
                        subIndex += 1;
                        continue;
                    }
                    break;
                }
                const sub = rest[subIndex]?.toLowerCase();
                if (sub === undefined || !GIT_PATHS.has(sub))
                    continue;
                // `git restore --staged` writes the index only.
                if (sub === 'restore' && rest.includes('--staged') && !rest.includes('--worktree'))
                    continue;
                // `git -C dir` resolves its paths against that directory.
                let base = segmentCwd;
                for (let index = 0; index < subIndex; index += 1) {
                    if (rest[index] !== '-C')
                        continue;
                    const value = resolve(rest[index + 1] ?? '', segmentCwd);
                    if (value !== undefined)
                        base = value;
                }
                if (sub === 'clean') {
                    // A dry run deletes nothing; a real one deletes every untracked path
                    // the arguments name, and `-fd` alone names none. A bare word is a
                    // path here, whatever its shape.
                    if (rest.some(token => token === '--dry-run' || /^-[A-Za-z]*n/.test(token)))
                        continue;
                    for (let index = subIndex + 1; index < rest.length; index += 1) {
                        const token = rest[index];
                        if (token.startsWith('-') || token === '--')
                            continue;
                        add(token, base);
                    }
                    continue;
                }
                // `git rm`/`git mv`/`git restore` take paths only; other subcommands
                // also accept branch names, so a bare word counts only after an
                // explicit `--`.
                const marker = rest.indexOf('--', subIndex + 1);
                for (let index = subIndex + 1; index < rest.length; index += 1) {
                    const token = rest[index];
                    if (sub === 'restore' && (token === '--source' || token === '-s' || token === '--pathspec-from-file')) {
                        index += 1;
                        continue;
                    }
                    if (token.startsWith('-') || token === '--')
                        continue;
                    const forced = marker !== -1 && index > marker;
                    if (sub === 'rm' || sub === 'mv' || sub === 'restore' || forced || pathLike(token))
                        add(token, base);
                }
                continue;
            }
            if (name === 'rename-item') {
                const consumed = new Set();
                let oldPath;
                let newName;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    const attachedPath = /^-(?:path|literalpath|filepath|pspath|lp)[:=](.+)$/i.exec(token);
                    if (attachedPath !== null) {
                        oldPath = attachedPath[1];
                        continue;
                    }
                    const attachedName = /^-newname[:=](.+)$/i.exec(token);
                    if (attachedName !== null) {
                        newName = attachedName[1];
                        continue;
                    }
                    if (!token.startsWith('-'))
                        continue;
                    if (PWSH_SWITCHES.has(token.toLowerCase()))
                        continue;
                    if (/^-(?:confirm|whatif|erroraction|warningaction|informationaction):/i.test(token))
                        continue;
                    // Another colon- or equals-attached parameter value is part of this
                    // token and must not consume the following positional path.
                    if (/^-[A-Za-z][A-Za-z0-9_-]*[:=].+$/i.test(token))
                        continue;
                    const next = rest[index + 1];
                    if (next === undefined || next.startsWith('-'))
                        continue;
                    consumed.add(index + 1);
                    if (/^-(?:path|literalpath|filepath|pspath|lp)$/i.test(token))
                        oldPath = next;
                    else if (/^-newname$/i.test(token))
                        newName = next;
                }
                const positionals = [];
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    if (token.startsWith('-') || consumed.has(index))
                        continue;
                    positionals.push(token);
                }
                if (oldPath === undefined) {
                    oldPath = positionals[0];
                    if (newName === undefined)
                        newName = positionals[1];
                }
                else if (newName === undefined) {
                    newName = positionals[0];
                }
                if (oldPath !== undefined) {
                    add(oldPath, segmentCwd);
                    if (newName !== undefined) {
                        let target = newName;
                        if (!/[/\\]/.test(newName) && !/^[A-Za-z]:/.test(newName)) {
                            const cut = Math.max(oldPath.lastIndexOf('/'), oldPath.lastIndexOf('\\'));
                            if (cut !== -1)
                                target = oldPath.slice(0, cut + 1) + newName;
                        }
                        add(target, segmentCwd);
                    }
                }
                continue;
            }
            if (PWSH_ALL.has(name)) {
                // Values of options that are not paths must not become targets, and a
                // switch (`-Recurse`) takes no value at all.
                const consumed = new Set();
                let explicitPath = false;
                let itemName;
                let namedPath;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    if (name === 'new-item') {
                        const attachedName = /^-name[:=](.+)$/i.exec(token);
                        if (attachedName !== null) {
                            itemName = attachedName[1];
                            continue;
                        }
                    }
                    const attached = /^-(path|literalpath|filepath|pspath|lp|destination|destinationpath)[:=](.+)$/i.exec(token);
                    if (attached !== null) {
                        explicitPath = true;
                        if (name === 'new-item' && /^(?:path|literalpath|filepath|pspath|lp)$/i.test(attached[1]))
                            namedPath = attached[2];
                        add(attached[2], segmentCwd);
                        continue;
                    }
                    if (!token.startsWith('-'))
                        continue;
                    if (PWSH_SWITCHES.has(token.toLowerCase()))
                        continue;
                    if (/^-(?:confirm|whatif|erroraction|warningaction|informationaction):/i.test(token))
                        continue;
                    // Another colon- or equals-attached parameter value is part of this
                    // token and must not consume the following positional path.
                    if (/^-[A-Za-z][A-Za-z0-9_-]*[:=].+$/i.test(token))
                        continue;
                    const next = rest[index + 1];
                    if (next === undefined || next.startsWith('-'))
                        continue;
                    if (name === 'new-item' && /^-name$/i.test(token)) {
                        itemName = next;
                        consumed.add(index + 1);
                        continue;
                    }
                    consumed.add(index + 1);
                    const flag = /^-(path|literalpath|filepath|pspath|lp|destination|destinationpath)$/i.exec(token);
                    if (flag !== null) {
                        explicitPath = true;
                        if (name === 'new-item' && /^(?:path|literalpath|filepath|pspath|lp)$/i.test(flag[1]))
                            namedPath = next;
                        add(next, segmentCwd);
                    }
                }
                if (name === 'new-item' && itemName !== undefined) {
                    add(namedPath !== undefined ? join(namedPath, itemName) : itemName, segmentCwd);
                }
                if (name === 'move-item') {
                    for (let index = 0; index < rest.length; index += 1) {
                        const token = rest[index];
                        if (token.startsWith('-') || consumed.has(index))
                            continue;
                        add(token, segmentCwd);
                    }
                }
                else if (!explicitPath) {
                    let positional = 0;
                    for (let index = 0; index < rest.length; index += 1) {
                        const token = rest[index];
                        if (token.startsWith('-') || consumed.has(index))
                            continue;
                        // Only the first positional is the path: the next one is content
                        // (`Set-Content out.txt hello` writes `hello` into out.txt, and
                        // `hello` is not a file).
                        if (positional > 0)
                            continue;
                        positional += 1;
                        add(token, segmentCwd);
                    }
                }
                continue;
            }
            if (PWSH_DEST.has(name)) {
                let target;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    const attached = /^-(?:destination|destinationpath)[:=](.+)$/i.exec(token);
                    if (attached !== null) {
                        target = attached[1];
                        continue;
                    }
                    if (/^-(?:destination|destinationpath)$/i.test(token)) {
                        const next = rest[index + 1];
                        if (next !== undefined && !next.startsWith('-')) {
                            target = next;
                            index += 1;
                        }
                    }
                }
                if (target === undefined)
                    target = plain.at(-1);
                if (target !== undefined)
                    add(target, segmentCwd);
                continue;
            }
            if (ALL_PATHS.has(name)) {
                for (const token of plain)
                    add(token, segmentCwd);
                continue;
            }
            if (IN_PLACE.has(name)) {
                if (!rest.some(token => /^-[A-Za-z]*i/.test(token) || token.startsWith('--in-place')))
                    continue;
                const values = new Set();
                let scriptGiven = false;
                for (let index = 0; index < rest.length; index += 1) {
                    const token = rest[index];
                    if (/^-(?:e|f)$/.test(token) || /^--(?:expression|file)$/.test(token)) {
                        scriptGiven = true;
                        values.add(rest[index + 1]);
                        index += 1;
                    }
                    else if (/^(?:-[ef]|--(?:expression|file)=)/.test(token)) {
                        scriptGiven = true;
                    }
                }
                const candidates = plain.filter(token => !values.has(token));
                const paths = scriptGiven ? candidates : candidates.slice(1);
                for (const token of paths)
                    add(token, segmentCwd);
                continue;
            }
            if (MODE_FIRST.has(name)) {
                if (name === 'chmod') {
                    for (const token of plain) {
                        const symbolic = token.split(',').every(part => /^[ugoa]*[+-=][rwxXst]*$/.test(part));
                        if (/^[0-7]{3,4}$/.test(token) || symbolic)
                            continue;
                        add(token, segmentCwd);
                    }
                }
                else {
                    // The first argument is always owner[:group].
                    for (const token of plain.slice(1))
                        add(token, segmentCwd);
                }
                continue;
            }
            if (DEST_ONLY.has(name)) {
                // A Windows-style flag (`/E`, `/MIR`) is not the destination.
                const target = [...plain].reverse().find(token => !/^\/[A-Za-z]{1,6}$/.test(token));
                if (target !== undefined && !/^[^\\/]+@[^\\/]+:/.test(target))
                    add(target, segmentCwd);
            }
        }
    };
    collect(expand(text, temp, home), cwd, 2);
    const paths = [];
    const globs = [];
    for (const value of found) {
        if (value.includes('*') || value.includes('?'))
            globs.push(value);
        else
            paths.push(value);
    }
    return { paths, globs, truncated };
}
/**
 * Match one path segment against one pattern segment. `*` is any run of
 * characters and `?` is exactly one; the loop keeps a single backtrack point,
 * so a pattern of alternating stars costs polynomial time instead of the
 * exponential blow-up a regular expression suffers.
 */
function matchSegment(pattern, value) {
    let p = 0;
    let v = 0;
    let star = -1;
    let mark = 0;
    while (v < value.length) {
        if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
            p += 1;
            v += 1;
            continue;
        }
        if (p < pattern.length && pattern[p] === '*') {
            star = p;
            p += 1;
            mark = v;
            continue;
        }
        if (star === -1)
            return false;
        p = star + 1;
        mark += 1;
        v = mark;
    }
    while (p < pattern.length && pattern[p] === '*')
        p += 1;
    return p === pattern.length;
}
/**
 * Match a whole path against a wildcard pattern. A `**` segment crosses
 * directories; every other segment matches exactly one.
 */
function globMatch(pattern, value) {
    const segments = pattern.split('/').filter(part => part !== '');
    const parts = value.split('/').filter(part => part !== '');
    const seen = new Set();
    const walk = (pi, vi) => {
        const key = `${pi},${vi}`;
        if (seen.has(key))
            return false;
        seen.add(key);
        if (pi === segments.length)
            return vi === parts.length;
        const segment = segments[pi];
        if (segment === '**') {
            for (let skip = vi; skip <= parts.length; skip += 1) {
                if (walk(pi + 1, skip))
                    return true;
            }
            return false;
        }
        if (vi === parts.length)
            return false;
        if (!matchSegment(segment, parts[vi]))
            return false;
        return walk(pi + 1, vi + 1);
    };
    return walk(0, 0);
}
/**
 * Compile a wildcard target into a matcher. `**` crosses separators, `*` stays
 * within one segment, `?` is one character. The result is not a `RegExp`: a
 * pathological target (`*a*a*a…b`) makes the equivalent regexp backtrack
 * exponentially, and this matcher is called for every candidate path of every
 * checkpoint.
 */
export function globRegExp(pattern) {
    const source = toPosix(pattern).replace(/\*{2,}/g, '**');
    const folded = WIN ? source.toLowerCase() : source;
    return {
        source,
        test: (value) => globMatch(folded, WIN ? toPosix(value).toLowerCase() : toPosix(value)),
    };
}
/**
 * Case-folded comparison key for a path on this platform.
 */
export function keyOf(value) {
    const posix = toPosix(value);
    return WIN ? posix.toLowerCase() : posix;
}
