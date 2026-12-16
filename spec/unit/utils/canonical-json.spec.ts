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

// IXO fork: `canonicalJson` replaces `another-json` (a devDependency now, still used by other tests). These tests
// compare the two on fixed and random input, including the inputs `another-json` refuses.

import anotherjson from "another-json";

import { canonicalJson } from "../../../src/utils/canonical-json.ts";

/** A small deterministic PRNG (mulberry32), so failures are reproducible. */
function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The result of `fn`, or the message of the error it throws. */
function outcome(fn: () => string): string | { error: string } {
    try {
        return fn();
    } catch (e) {
        return { error: (e as Error).message };
    }
}

describe("canonicalJson", () => {
    it.each<[string, object]>([
        ["an empty object", {}],
        ["an empty array", []],
        ["sorted keys", { b: 1, a: 2, c: { z: [], y: {} } }],
        ["key order by UTF-16 code unit", { "é": 1, "z": 2, "Z": 3, "\u{1F600}": 4, "￿": 5, "": 6, "10": 7, "9": 8 }],
        ["strings needing escapes", { s: 'a"b\\c\n\r\t\b\f\u0000\u0001\u001f\u007f\u2028\u2029' }],
        ["control characters in keys", { "\u0002k\u001e": "v" }],
        ["numbers", { a: 0, b: -0, c: 1.5, d: -1e-7, e: 1e21, f: 123456789012345680000, g: Number.MAX_VALUE }],
        ["non-finite numbers", { a: NaN, b: Infinity, c: -Infinity, d: [NaN] }],
        ["booleans and null", { a: true, b: false, c: null, d: [true, null, false] }],
        ["nested arrays", [[[]], [1, [2, [3]]]]],
        [
            "a signable device key",
            { algorithms: ["m.olm.v1"], device_id: "D", keys: { "ed25519:D": "x" }, user_id: "@a:b" },
        ],
        ["undefined value (refused)", { a: undefined }],
        ["function value (refused)", { a: (): void => {} }],
        ["bigint value (refused)", { a: BigInt(1) }],
        ["symbol value (refused)", { a: Symbol("s") }],
        // eslint-disable-next-line no-sparse-arrays
        ["array with a hole (refused)", [1, , 2]],
        ["array with undefined (refused)", [undefined]],
    ])("matches another-json for %s", (_name, value) => {
        expect(outcome(() => canonicalJson(value))).toEqual(outcome(() => anotherjson.stringify(value)));
    });

    it("matches another-json on 3,000 random JSON-like values", () => {
        const random = prng(1729);
        const chars = ["a", "Z", "0", " ", '"', "\\", "/", "\n", "\u0000", "\u001f", "é", "\u2028", "\ud83d", "\ude00"];
        const randomString = (): string => {
            let s = "";
            const length = Math.floor(random() * 6);
            for (let i = 0; i < length; i++) s += chars[Math.floor(random() * chars.length)];
            return s;
        };
        const randomValue = (depth: number): unknown => {
            const r = random();
            if (depth > 3 || r < 0.15) return randomString();
            if (r < 0.25) return Math.floor(random() * 2e6) - 1e6;
            if (r < 0.3) return (random() - 0.5) * 10 ** Math.floor(random() * 40 - 20);
            if (r < 0.33) return [NaN, Infinity, -0][Math.floor(random() * 3)];
            if (r < 0.38) return random() < 0.5;
            if (r < 0.41) return null;
            if (r < 0.65) return Array.from({ length: Math.floor(random() * 4) }, () => randomValue(depth + 1));
            const o: Record<string, unknown> = {};
            const n = Math.floor(random() * 5);
            for (let i = 0; i < n; i++) o[randomString()] = randomValue(depth + 1);
            return o;
        };
        for (let n = 0; n < 3000; n++) {
            const value = { root: randomValue(0) };
            const actual = outcome(() => canonicalJson(value));
            const expected = outcome(() => anotherjson.stringify(value));
            if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                expect({ value, result: actual }).toEqual({ value, result: expected });
            }
        }
    });
});
