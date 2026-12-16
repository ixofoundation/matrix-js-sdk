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

// IXO fork: the recovery key code has its own base58 instead of the `bs58` package (now a devDependency, used only
// here). These tests compare the two on fixed and random input, including invalid input.

import bs58 from "bs58";

import { decodeBase58, encodeBase58 } from "../../../src/crypto-api/recovery-key.ts";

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

/** What `fn` returns, or the message of the error it throws. */
function outcome<T>(fn: () => T): T | { error: string } {
    try {
        return fn();
    } catch (e) {
        return { error: (e as Error).message };
    }
}

describe("base58", () => {
    it.each([
        [[]],
        [[0]],
        [[0, 0, 0]],
        [[0, 0, 1]],
        [[255]],
        [[255, 255, 255, 255]],
        [[0x8b, 0x01, ...new Array(32).fill(0), 0x8a]],
        [new Array(100).fill(255)],
        [new Array(40).fill(0)],
    ])("encodes %j like bs58 and decodes it back", (bytes) => {
        const data = Uint8Array.from(bytes);
        const encoded = encodeBase58(data);
        expect(encoded).toBe(bs58.encode(data));
        expect(decodeBase58(encoded)).toEqual(bs58.decode(encoded));
        expect(decodeBase58(encoded)).toEqual(data);
    });

    it("encodes and decodes 5,000 random byte arrays like bs58", () => {
        const random = prng(58);
        for (let n = 0; n < 5000; n++) {
            const length = Math.floor(random() * 80);
            const data = new Uint8Array(length);
            // some leading zero bytes, which base58 encodes as leading "1"s
            const zeroes = random() < 0.3 ? Math.floor(random() * 4) : 0;
            for (let i = zeroes; i < length; i++) data[i] = Math.floor(random() * 256);
            const encoded = encodeBase58(data);
            const expected = bs58.encode(data);
            if (encoded !== expected)
                expect({ data: Array.from(data), encoded }).toEqual({ data: Array.from(data), encoded: expected });
            expect(decodeBase58(encoded)).toEqual(data);
        }
    });

    it("decodes 5,000 random strings like bs58, including invalid ones", () => {
        const random = prng(85);
        const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
        const invalid = ["0", "O", "I", "l", " ", "+", "/", "=", "é", "ı", "\u{1F600}", "\u0000"];
        let mismatch: unknown;
        for (let n = 0; n < 5000 && mismatch === undefined; n++) {
            const length = Math.floor(random() * 60);
            let text = "";
            for (let i = 0; i < length; i++) {
                text +=
                    random() < 0.03
                        ? invalid[Math.floor(random() * invalid.length)]
                        : alphabet[Math.floor(random() * alphabet.length)];
            }
            const actual = outcome(() => Array.from(decodeBase58(text)));
            const expected = outcome(() => Array.from(bs58.decode(text)));
            if (JSON.stringify(actual) !== JSON.stringify(expected)) mismatch = { text, actual, expected };
        }
        expect(mismatch).toBeUndefined();
    });

    it("throws the same error as bs58 for a non-base58 character", () => {
        expect(() => decodeBase58("abc0")).toThrow("Non-base58 character");
        expect(() => bs58.decode("abc0")).toThrow("Non-base58 character");
    });
});
