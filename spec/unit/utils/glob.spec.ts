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

import { readFileSync } from "node:fs";

import { compileGlob, foldCodePoint, GlobMatch, type GlobOptions } from "../../../src/utils/glob.ts";
import { MAX_GLOB_PATTERN_LENGTH } from "../../../src/utils.ts";

/** [pattern, input, expected] */
type Vector = [string, string, boolean];
type Mode = "whole" | "words" | "anywhere";

/**
 * Vectors whose expected results came from `re2js` 2.9.1 running the exact expressions matrix-js-sdk 45.2.0
 * built from a glob: `^(…)$` and `(?:^|\W)(…)(?:\W|$)` with `CASE_INSENSITIVE` for push rules (`whole` and
 * `words`), and the bare, case-sensitive expression for invite policy rules (`anywhere`). They were generated
 * (and compared against `re2js` live on 1.2 million random cases) before `re2js` was removed.
 */
const vectors: {
    edge: Record<Mode, Vector[]>;
    random: Record<Mode, Vector[]>;
    long: Record<Mode, Vector[]>;
} = JSON.parse(readFileSync(new URL("./glob-re2js-vectors.json", import.meta.url), "utf8"));

/** `re2js`' simple case folding classes (Unicode 17) with more than one member. */
const { orbits }: { orbits: number[][] } = JSON.parse(
    readFileSync(new URL("./glob-fold-orbits.json", import.meta.url), "utf8"),
);

const OPTIONS: Record<Mode, GlobOptions> = {
    whole: { match: GlobMatch.Whole, caseInsensitive: true },
    words: { match: GlobMatch.Words, caseInsensitive: true },
    anywhere: { match: GlobMatch.Anywhere, caseInsensitive: false },
};
const MODES = Object.keys(OPTIONS) as Mode[];

const matches = (mode: Mode, pattern: string, input: string): boolean =>
    compileGlob(pattern, OPTIONS[mode]).test(input);

describe("compileGlob", () => {
    describe("gives the same results as the re2js expressions it replaced", () => {
        for (const set of ["edge", "random", "long"] as const) {
            for (const mode of MODES) {
                it(`${set} vectors, ${mode} (${vectors[set][mode].length})`, () => {
                    const wrong = vectors[set][mode].filter(([pattern, input, expected]) => {
                        return matches(mode, pattern, input) !== expected;
                    });
                    expect(wrong).toEqual([]);
                });
            }
        }

        it("has vectors that match and vectors that do not", () => {
            for (const mode of MODES) {
                const results = vectors.random[mode].map(([, , expected]) => expected);
                expect(results.filter(Boolean).length).toBeGreaterThan(500);
                expect(results.filter((r) => !r).length).toBeGreaterThan(500);
            }
        });
    });

    describe("semantics", () => {
        it.each<[Mode, string, string, boolean]>([
            // `*` is any run, `?` is one character, `**` is `*`
            ["whole", "a*b", "ab", true],
            ["whole", "a*b", "axxxb", true],
            ["whole", "a**b", "axb", true],
            ["whole", "a?b", "axb", true],
            ["whole", "a?b", "ab", false],
            ["whole", "a?b", "axxb", false],
            // everything else is a literal, including RegExp syntax and backslashes
            ["whole", "a.b", "axb", false],
            ["whole", "a.b", "a.b", true],
            ["whole", "[ab]", "a", false],
            ["whole", "(a|b)", "(a|b)", true],
            ["whole", "a\\*", "a\\xyz", true],
            ["whole", "a\\*", "a*", false],
            // wildcards do not match a line feed (only a line feed)
            ["whole", "a*b", "a\nb", false],
            ["whole", "a?b", "a\nb", false],
            ["whole", "a?b", "a\rb", true],
            ["whole", "a\nb", "a\nb", true],
            // code points, not UTF-16 code units
            ["whole", "?", "😀", true],
            ["whole", "??", "😀", false],
            ["whole", "?", "\ud800", true],
            // whole input for push rules on other keys
            ["whole", "foo", "prefix foo suffix", false],
            // word boundaries for push rules on content.body
            ["words", "he", "the", false],
            ["words", "he", "the he!", true],
            ["words", "he", "he", true],
            ["words", "he", "_he", false],
            ["words", "he", "éhe", true],
            ["words", "h?llo", "hello there", true],
            ["words", "@room", "hi @room!", true],
            ["words", "@room", "hi@room", false], // the match must start after a non-word character
            ["words", "", "a b", false],
            ["words", "", "a  b", true],
            // RE2 quirk kept on purpose: with case folding, `\W` excludes the Kelvin sign and long s
            ["words", "he", "Khe", false],
            ["words", "he", "ſhe", false],
            // anywhere in the input for invite policy rules, and letter case matters there
            ["anywhere", "*:example.org", "@bob:example.org", true],
            ["anywhere", "example.org", "evil-example.org.uk", true],
            ["anywhere", "*:example.org", "@bob:EXAMPLE.org", false],
            ["anywhere", "a*c", "ab\nabc", true],
            ["anywhere", "a*c", "a\nc", false],
            ["anywhere", "", "", true],
        ])("%s: %j against %j is %s", (mode, pattern, input, expected) => {
            expect(matches(mode, pattern, input)).toBe(expected);
        });

        it.each<[string, string, boolean]>([
            ["hello", "HeLLo", true],
            ["k", "K", true], // KELVIN SIGN
            ["s", "ſ", true], // LATIN SMALL LETTER LONG S
            ["σ", "ς", true], // sigma, final sigma
            ["Σ", "ς", true],
            ["ß", "ẞ", true], // sharp s, capital sharp s
            ["ss", "ß", false], // simple folding only: no one-to-many folds
            ["i", "ı", false], // dotless i is not folded
            ["i", "İ", false], // nor is capital I with dot above
            ["ΐ", "ΐ", true],
            ["ΰ", "ΰ", true],
            ["ﬅ", "ﬆ", true],
            ["\u{10400}", "\u{10428}", true], // Deseret, outside the BMP
            ["café", "CAFÉ", true],
        ])("case-insensitively, %j matches %j: %s", (pattern, input, expected) => {
            expect(matches("whole", pattern, input)).toBe(expected);
            expect(matches("whole", input, pattern)).toBe(expected);
        });

        it("compares letters exactly when case-sensitive", () => {
            expect(matches("anywhere", "abc", "ABC")).toBe(false);
            expect(matches("anywhere", "k", "K")).toBe(false);
        });

        it("never matches a pattern longer than MAX_GLOB_PATTERN_LENGTH", () => {
            for (const mode of MODES) {
                const atLimit = "a".repeat(MAX_GLOB_PATTERN_LENGTH);
                expect(matches(mode, atLimit, atLimit)).toBe(true);
                const overLimit = "a".repeat(MAX_GLOB_PATTERN_LENGTH + 1);
                expect(matches(mode, overLimit, overLimit)).toBe(false);
                // the limit counts UTF-16 code units of the pattern as written, before `**` collapses
                expect(matches(mode, "*".repeat(MAX_GLOB_PATTERN_LENGTH + 1), "x")).toBe(false);
                expect(matches(mode, "😀".repeat(128), "😀".repeat(128))).toBe(false);
            }
        });

        it("can be used many times", () => {
            const glob = compileGlob("a*b", OPTIONS.whole);
            expect(glob.test("ab")).toBe(true);
            expect(glob.test("ac")).toBe(false);
            expect(glob.test("axb")).toBe(true);
        });
    });

    describe("foldCodePoint", () => {
        // A runtime with an older Unicode version than re2js' tables (17) does not know some letters; only
        // compare the classes whose members this runtime knows.
        const assigned = /^\p{Assigned}$/u;
        const known = orbits.filter((orbit) => orbit.every((cp) => assigned.test(String.fromCodePoint(cp))));

        it("puts each re2js case folding class together", () => {
            expect(known.length).toBeGreaterThan(1400);
            const split = known.filter((orbit) => new Set(orbit.map(foldCodePoint)).size !== 1);
            expect(split).toEqual([]);
        });

        it("keeps re2js case folding classes apart, from each other and from all other code points", () => {
            const classOf = new Map<number, number>(); // fold key -> index of the class it belongs to
            known.forEach((orbit, index) => classOf.set(foldCodePoint(orbit[0]), index));
            expect(classOf.size).toBe(known.length);

            const inAnOrbit = new Set(orbits.flat());
            const wronglyFolded: number[] = [];
            for (let cp = 0; cp <= 0x10ffff; cp++) {
                if (!inAnOrbit.has(cp) && classOf.has(foldCodePoint(cp))) wronglyFolded.push(cp);
            }
            expect(wronglyFolded).toEqual([]);
        });
    });

    describe("hostile patterns run in linear time", () => {
        // Patterns that make a backtracking RegExp take exponential time. A backtracking engine would not
        // finish any of these in our lifetime; the bound is loose so a slow CI machine cannot flake it.
        const LIMIT_MS = 1000;
        const longInput = (unit: string): string => unit.repeat(Math.ceil(200_000 / unit.length));
        const hostile: [string, string][] = [
            ["a*".repeat(127) + "b", longInput("a")],
            ["*a".repeat(127) + "b", longInput("a")],
            ["*?".repeat(127) + "b", longInput("a")],
            ["?".repeat(MAX_GLOB_PATTERN_LENGTH), longInput("a")],
            ["a".repeat(254) + "b", longInput("a")],
            ["ж*".repeat(127) + "b", longInput("Ж")],
            ["a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", longInput("a ")],
            ["*K*".repeat(85), longInput("k\n")],
        ];

        for (const mode of MODES) {
            it.each(hostile.map(([pattern, input]) => [pattern.slice(0, 24), pattern, input]))(
                `${mode}: %s…`,
                (_, pattern, input) => {
                    const glob = compileGlob(pattern, OPTIONS[mode]);
                    const start = performance.now();
                    glob.test(input);
                    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
                },
            );
        }
    });

    describe("case folding of input characters", () => {
        // A 64 KB body made of more distinct letters than a small memo holds: 12,000 BMP code points from U+0100
        // (no surrogates) and 4,000 from plane 1, so each one's case folding is needed again only after many others.
        const distinct: string[] = [];
        for (let cp = 0x100; distinct.length < 12_000; cp++) {
            if (cp < 0xd800 || cp > 0xdfff) distinct.push(String.fromCodePoint(cp));
        }
        for (let cp = 0x10000; cp < 0x10000 + 4_000; cp++) distinct.push(String.fromCodePoint(cp));
        const N = 65_536;
        const hostileBody = distinct.join("").repeat(4).slice(0, N);
        const asciiBody = "ab cd_".repeat(Math.ceil(N / 6)).slice(0, N);
        const pattern = "*?".repeat(127) + "*";

        it("uses the runtime's case mapping at most once per input code point", () => {
            const glob = compileGlob(pattern, OPTIONS.whole);
            expect(glob.test(hostileBody)).toBe(true);
            const upper = vi.spyOn(String.prototype, "toUpperCase");
            const lower = vi.spyOn(String.prototype, "toLowerCase");
            try {
                expect(glob.test(hostileBody)).toBe(true);
                expect(upper).not.toHaveBeenCalled();
                expect(lower).not.toHaveBeenCalled();
            } finally {
                upper.mockRestore();
                lower.mockRestore();
            }
        });

        it("is about as fast on a body of distinct non-ASCII letters as on ASCII text", () => {
            // Same pattern, same length: the automaton does the same work, so the folding is the difference. With
            // the folding memoised in a small cache that is emptied when full, the hostile body was 5 to 6 times
            // slower (fastest of many runs); with the table it is about 1.1 times. The bound is loose so a loaded
            // machine cannot flake it; each side takes its fastest of several interleaved runs.
            const glob = compileGlob(pattern, OPTIONS.whole);
            const time = (input: string): number => {
                const start = performance.now();
                glob.test(input);
                return performance.now() - start;
            };
            let hostile = Infinity;
            let ascii = Infinity;
            for (let i = 0; i < 9; i++) {
                hostile = Math.min(hostile, time(hostileBody));
                ascii = Math.min(ascii, time(asciiBody));
            }
            expect(hostile).toBeLessThan(4 * ascii);
        });
    });
});
