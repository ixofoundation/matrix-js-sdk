/*
Copyright 2026 The Matrix.org Foundation C.I.C.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

/**
 * Linear-time matcher for Matrix glob patterns
 * ({@link https://spec.matrix.org/v1.18/appendices/#glob-style-matching | spec}).
 *
 * Glob patterns come from untrusted data (push rules from the homeserver, policy list events from
 * other users), so they are never turned into a `RegExp`: a backtracking engine can take exponential
 * time on patterns like `a*a*a*a*…b`. Instead the pattern is run as a non-deterministic automaton
 * whose states are the pattern positions. All live states are kept as one bit set and advanced together,
 * once per input character, with a few word-wide bit operations (a bit-parallel Thompson simulation;
 * RE2 also simulates the automaton instead of backtracking). Each input character is looked at exactly
 * once, so a test costs O(input length × ⌈pattern length / 32⌉) steps, with the pattern length capped at
 * {@link MAX_GLOB_PATTERN_LENGTH} (at most 8 words of 32 bits), and never backtracks.
 *
 * Semantics (identical to the RE2 expressions the SDK compiled from the former `utils.globToRegexp` before this module
 * existed; see `spec/unit/utils/glob.spec.ts`):
 * - `*` matches any run of characters, `?` exactly one character; every other character is a literal.
 *   Neither wildcard matches a line feed (`\n`), as `.` does not in RE2.
 * - Matching works on Unicode code points, so `?` matches a whole surrogate pair. Unpaired surrogates
 *   are single characters.
 * - Patterns longer than {@link MAX_GLOB_PATTERN_LENGTH} UTF-16 code units never match.
 * - Case-insensitive matching uses Unicode simple case folding (see {@link foldCodePoint}).
 */

import { MAX_GLOB_PATTERN_LENGTH } from "../utils.ts";

/** Where in the input a glob must match. */
export enum GlobMatch {
    /** The whole input must match the pattern. */
    Whole,
    /**
     * The pattern must match a run of the input that starts at the start of the input or after a non-word
     * character, and ends at the end of the input or before a non-word character. This is what the
     * spec asks for when a push rule matches `content.body`.
     */
    Words,
    /** The pattern may match any run of the input. */
    Anywhere,
}

export interface GlobOptions {
    /** Where the pattern must match. */
    match: GlobMatch;
    /** Compare letters with Unicode simple case folding. */
    caseInsensitive: boolean;
}

/** A compiled glob pattern. */
export interface GlobMatcher {
    /** Whether the pattern matches `input` (see {@link GlobOptions}). */
    test(input: string): boolean;
}

const LINE_FEED = 0x0a;
/** Pattern token for `*`. Literal tokens are code points, so they are never negative. */
const ANY_RUN = -1;
/** Pattern token for `?`. */
const ANY_ONE = -2;

/**
 * Where JavaScript's case mapping (lower case of upper case) and Unicode simple case folding as RE2
 * applies it disagree. Checked against RE2's orbit table for every code point in
 * `spec/unit/utils/glob.spec.ts`.
 */
const FOLD_EXCEPTIONS: ReadonlyMap<number, number> = /*#__PURE__*/ new Map([
    // LATIN SMALL LETTER DOTLESS I: upper-cases to `I`, but simple case folding keeps it apart from `i`.
    [0x0131, 0x0131],
    // GREEK SMALL LETTER IOTA WITH DIALYTIKA AND OXIA folds together with ... AND TONOS.
    [0x1fd3, 0x0390],
    // GREEK SMALL LETTER UPSILON WITH DIALYTIKA AND OXIA folds together with ... AND TONOS.
    [0x1fe3, 0x03b0],
    // LATIN SMALL LIGATURE ST folds together with LATIN SMALL LIGATURE LONG S T.
    [0xfb06, 0xfb05],
]);

/** The single code point `s` consists of, or `fallback` if it is not exactly one code point. */
function singleCodePoint(s: string, fallback: number): number {
    const cp = s.codePointAt(0)!;
    return s.length === (cp > 0xffff ? 2 : 1) ? cp : fallback;
}

/**
 * A representative of the code point's Unicode simple case folding class: two code points match
 * case-insensitively exactly when their representatives are equal. This is the relation RE2 uses for
 * case-insensitive matching (`(?i)k` matches `k`, `K` and U+212A KELVIN SIGN, but `ß` does not match
 * `ss`), built from the runtime's case mapping plus {@link FOLD_EXCEPTIONS}.
 *
 * Limitation: a JavaScript runtime with an older Unicode version than 17 does not know the case pairs
 * of letters added since, and treats them as caseless.
 *
 * Code points from {@link FOLD_TABLE_SIZE} (planes 2 to 16) are caseless: Unicode 17 and RE2's tables have no
 * case pairs there (checked for every code point in `spec/unit/utils/glob.spec.ts`). The noncharacters
 * U+FFFF and U+1FFFF are caseless by Unicode's stability policy. Answering both directly keeps them out of
 * {@link foldTable}.
 *
 * Exported for tests.
 */
export function foldCodePoint(cp: number): number {
    if (cp < 0x80) return cp >= 0x41 && cp <= 0x5a ? cp + 0x20 : cp;
    if (cp >= FOLD_TABLE_SIZE || (cp & 0xffff) === 0xffff) return cp;
    const exception = FOLD_EXCEPTIONS.get(cp);
    if (exception !== undefined) return exception;
    const upper = singleCodePoint(String.fromCodePoint(cp).toUpperCase(), cp);
    return singleCodePoint(String.fromCodePoint(upper).toLowerCase(), upper);
}

/**
 * Whether a code point counts as a word character for {@link GlobMatch.Words}: `[0-9A-Za-z_]`, the
 * ASCII definition of `\w` that both RE2 and JavaScript use. With case-insensitive matching RE2 also
 * counts U+017F LATIN SMALL LETTER LONG S and U+212A KELVIN SIGN, which fold to `s` and `k`.
 */
function isWordCodePoint(cp: number, caseInsensitive: boolean): boolean {
    return (
        (cp >= 0x30 && cp <= 0x39) ||
        (cp >= 0x41 && cp <= 0x5a) ||
        (cp >= 0x61 && cp <= 0x7a) ||
        cp === 0x5f ||
        (caseInsensitive && (cp === 0x017f || cp === 0x212a))
    );
}

const NEVER: GlobMatcher = { test: () => false };

/** {@link foldTable} covers the BMP and plane 1, the only planes with case pairs. */
const FOLD_TABLE_SIZE = 0x20000;

/**
 * {@link foldCodePoint} of the input characters below {@link FOLD_TABLE_SIZE}, filled in as they are first
 * seen, so each code point pays for the runtime's case mapping once. Entry `cp` holds the low 16 bits of
 * the folded code point plus 1, or 0 if it has not been filled in yet; the plane is the one of `cp`. A
 * folded code point in another plane, or ending in 0xFFFF, is not stored (Unicode 17 has neither). 256 KB,
 * allocated when the first non-ASCII character is folded.
 *
 * A table, not a memo of limited size: a body with more distinct letters than the memo holds (for example a
 * hostile 64 KB message) would keep emptying it and pay for the case mapping on every character.
 */
let foldTable: Uint16Array | undefined;

function foldInput(cp: number): number {
    if (cp < 0x80 || cp >= FOLD_TABLE_SIZE) return foldCodePoint(cp);
    foldTable ??= new Uint16Array(FOLD_TABLE_SIZE);
    const entry = foldTable[cp];
    if (entry !== 0) return (cp & 0x10000) | (entry - 1);
    const folded = foldCodePoint(cp);
    if (folded >>> 16 === cp >>> 16 && (folded & 0xffff) !== 0xffff) foldTable[cp] = (folded & 0xffff) + 1;
    return folded;
}

/**
 * Compile a Matrix glob pattern into a matcher that runs in time linear in the input length (see the
 * module comment).
 *
 * @param pattern - the glob; patterns longer than {@link MAX_GLOB_PATTERN_LENGTH} never match
 * @param options - where the pattern must match, and whether letter case matters
 */
export function compileGlob(pattern: string, options: GlobOptions): GlobMatcher {
    if (pattern.length > MAX_GLOB_PATTERN_LENGTH) return NEVER;
    const { match, caseInsensitive } = options;

    // Tokens: one per pattern code point, with runs of `*` collapsed (`**` is the same as `*`).
    const tokens: number[] = [];
    for (let i = 0; i < pattern.length;) {
        const cp = pattern.codePointAt(i)!;
        i += cp > 0xffff ? 2 : 1;
        if (cp === 0x2a /* * */) {
            if (tokens[tokens.length - 1] !== ANY_RUN) tokens.push(ANY_RUN);
        } else if (cp === 0x3f /* ? */) {
            tokens.push(ANY_ONE);
        } else {
            tokens.push(caseInsensitive ? foldCodePoint(cp) : cp);
        }
    }

    // State s (0 ≤ s ≤ tokens.length) means "tokens[0..s) have matched the input so far"; the last one
    // accepts. A set of states is a bit set over 32-bit words: state s is bit (s % 32) of word ⌊s / 32⌋.
    const accept = tokens.length;
    const words = (accept >>> 5) + 1;
    const acceptWord = accept >>> 5;
    const acceptBit = 1 << (accept & 31);
    const runStates = new Uint32Array(words); // states whose token is `*`
    const oneStates = new Uint32Array(words); // states whose token is `?`
    const literalStates = new Map<number, Uint32Array>(); // (folded) code point -> states whose token is it
    const noStates = new Uint32Array(words);
    tokens.forEach((token, state) => {
        const word = state >>> 5;
        const bit = 1 << (state & 31);
        if (token === ANY_RUN) {
            runStates[word] |= bit;
        } else if (token === ANY_ONE) {
            oneStates[word] |= bit;
        } else {
            let states = literalStates.get(token);
            if (!states) literalStates.set(token, (states = new Uint32Array(words)));
            states[word] |= bit;
        }
    });
    // The same for ASCII input characters, by index, to skip the map lookup for most text.
    const asciiLiteralStates: Uint32Array[] = [];
    for (let cp = 0; cp < 0x80; cp++) {
        asciiLiteralStates.push(literalStates.get(caseInsensitive ? foldCodePoint(cp) : cp) ?? noStates);
    }
    // A match starts in state 0, and so in state 1 too if the first token is `*` (which may match nothing).
    const startStates = accept > 0 && tokens[0] === ANY_RUN ? 0b11 : 0b01;

    return {
        test(input: string): boolean {
            let states = new Uint32Array(words);
            let next = new Uint32Array(words);
            let previous = -1; // the code point before the current position, -1 at the start
            for (let i = 0; ;) {
                const atEnd = i >= input.length;
                const cp = atEnd ? -1 : input.codePointAt(i)!;

                // May a match start here?
                if (
                    match === GlobMatch.Anywhere ||
                    i === 0 ||
                    (match === GlobMatch.Words && !isWordCodePoint(previous, caseInsensitive))
                ) {
                    states[0] |= startStates;
                }
                // Has a match ended here?
                if (
                    (states[acceptWord] & acceptBit) !== 0 &&
                    (atEnd ||
                        match === GlobMatch.Anywhere ||
                        (match === GlobMatch.Words && !isWordCodePoint(cp, caseInsensitive)))
                ) {
                    return true;
                }
                if (atEnd) return false;

                // Advance all states over `cp` at once.
                const wildcard = cp !== LINE_FEED; // `*` and `?` match any character but a line feed
                const literal =
                    cp < 0x80
                        ? asciiLiteralStates[cp]
                        : (literalStates.get(caseInsensitive ? foldInput(cp) : cp) ?? noStates);
                let shiftCarry = 0;
                let skipCarry = 0;
                let live = 0;
                for (let w = 0; w < words; w++) {
                    const current = states[w];
                    // A literal or `?` that matches `cp` moves its state on to the next one...
                    const moving = current & (literal[w] | (wildcard ? oneStates[w] : 0));
                    let reached = (moving << 1) | shiftCarry;
                    shiftCarry = moving >>> 31;
                    // ... and a `*` consumes `cp` and stays where it is.
                    if (wildcard) reached |= current & runStates[w];
                    // Being at a `*` also means being past it, as it may match nothing. The state after a `*`
                    // is never a `*` itself (runs were collapsed), so one step is enough.
                    const runs = reached & runStates[w];
                    reached |= (runs << 1) | skipCarry;
                    skipCarry = runs >>> 31;
                    next[w] = reached;
                    live |= reached;
                }
                // A whole-input match cannot start again after position 0, so no live state means no match.
                if (live === 0 && match === GlobMatch.Whole) return false;
                const done = states;
                states = next;
                next = done;
                previous = cp;
                i += cp > 0xffff ? 2 : 1;
            }
        },
    };
}
