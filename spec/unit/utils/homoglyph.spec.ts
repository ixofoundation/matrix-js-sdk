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
import { createRequire } from "node:module";
import unhomoglyph from "unhomoglyph";

import { removeHiddenChars } from "../../../src/utils/homoglyph";
import * as utils from "../../../src/utils";

/*
 * `removeHiddenChars` used the `unhomoglyph` package (a RegExp over a 6,311-entry table) until the SDK replaced it with
 * a packed table and a code-point loop. These tests compare the two on every code point and on many mixed strings.
 * The table is regenerated with `scripts/generate-homoglyph-table.ts`.
 */

// The implementation as it was in matrix-js-sdk 45.2.0, verbatim, as the reference.
// eslint-disable-next-line no-misleading-character-class
const removeHiddenCharsRegex = /[ -‏‪- ̀-ͯ﻿؜⠀⁢-⁣\s]/g;
function referenceRemoveHiddenChars(str: string): string {
    if (typeof str === "string") {
        return unhomoglyph(str.normalize("NFD").replace(removeHiddenCharsRegex, ""));
    }
    return "";
}

const requireHere = createRequire(import.meta.url);
const table = JSON.parse(readFileSync(requireHere.resolve("unhomoglyph/data.json"), "utf8")) as Record<string, string>;
const tableKeys = Object.keys(table);

/** Inputs whose results differ, with both results, at most `limit` of them. */
function mismatches(inputs: Iterable<string>, limit = 10): [string, string, string][] {
    const out: [string, string, string][] = [];
    for (const input of inputs) {
        const expected = referenceRemoveHiddenChars(input);
        const actual = removeHiddenChars(input);
        if (actual !== expected) {
            out.push([input, expected, actual]);
            if (out.length >= limit) break;
        }
    }
    return out;
}

function* allCodePoints(): Generator<string> {
    // includes lone surrogates (U+D800-U+DFFF), which JavaScript strings can hold
    for (let cp = 0; cp <= 0x10ffff; cp++) yield String.fromCodePoint(cp);
}

/** Small deterministic PRNG (mulberry32), so failures can be reproduced. */
function prng(seed: number): () => number {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe("removeHiddenChars (homoglyph folding)", () => {
    it("is the function utils.ts exports", () => {
        expect(utils.removeHiddenChars).toBe(removeHiddenChars);
    });

    it("folds look-alikes", () => {
        // Latin, Greek, Cyrillic, Cherokee, Canadian syllabics and Lisu capital A
        expect(removeHiddenChars("AΑАᎪᗅꓮ")).toBe("AAAAAA");
        expect(removeHiddenChars("m")).toBe("rn");
    });

    it("returns an empty string for non-strings, as before", () => {
        expect(removeHiddenChars(undefined as unknown as string)).toBe("");
        expect(removeHiddenChars(null as unknown as string)).toBe("");
        expect(removeHiddenChars(42 as unknown as string)).toBe("");
    });

    it("gives the same result as before for every key of the unhomoglyph table, alone and in context", () => {
        expect(tableKeys.length).toBe(6311);
        const inputs = tableKeys.flatMap((k) => [
            k,
            `a${k}b`,
            `${k}${k}`,
            `${k}́`, // followed by a combining mark (stripped)
            `​${k} ${k}﻿`, // surrounded by hidden characters and a space (stripped)
            `${k}\ud83d`, // followed by a lone high surrogate
            k.toUpperCase(),
            k.toLowerCase(),
        ]);
        expect(mismatches(inputs)).toEqual([]);
    });

    it("gives the same result as before for every code point U+0000 to U+10FFFF, one at a time", () => {
        expect(mismatches(allCodePoints())).toEqual([]);
    });

    it("gives the same result as before for all code points in one string", () => {
        expect(mismatches([[...allCodePoints()].join("")])).toEqual([]);
    });

    it("gives the same result as before for random mixed strings", () => {
        const random = prng(0x5eed);
        const pick = <T>(xs: ArrayLike<T>): T => xs[Math.floor(random() * xs.length)];
        const sources: (() => string)[] = [
            () => pick(tableKeys),
            () => pick(tableKeys).normalize("NFD"),
            () => String.fromCharCode(0x20 + Math.floor(random() * 0x5f)), // printable ASCII
            () => String.fromCodePoint(0x300 + Math.floor(random() * 0x70)), // combining marks
            () => pick(["​", "‎", "‮", "؜", "⠀", "⁢", "﻿", " ", "\t", " "]),
            () => String.fromCodePoint(Math.floor(random() * 0x110000)), // anything, incl. lone surrogates
            () => String.fromCodePoint(0xd800 + Math.floor(random() * 0x800)), // lone surrogates
            () => String.fromCodePoint(0x1d400 + Math.floor(random() * 0x400)), // mathematical alphanumerics
            () => String.fromCodePoint(0xac00 + Math.floor(random() * 0x2c00)), // Hangul syllables (decompose)
            () => String.fromCodePoint(0xc0 + Math.floor(random() * 0x190)), // Latin-1 and Latin Extended
        ];
        const inputs: string[] = [];
        for (let i = 0; i < 20000; i++) {
            let s = "";
            const length = Math.floor(random() * 24);
            for (let j = 0; j < length; j++) s += pick(sources)();
            inputs.push(s);
        }
        expect(mismatches(inputs)).toEqual([]);
    });
});
