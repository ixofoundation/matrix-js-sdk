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

// IXO fork: `parseMediaType` replaces `parse(header).type` of the `content-type` package (now a devDependency,
// used only here). These tests compare the two on fixed and on random input.

import { parse } from "content-type";

import { parseMediaType } from "../../../src/http-api/utils.ts";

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

describe("parseMediaType", () => {
    it.each([
        "application/json",
        "application/json; charset=utf-8",
        "Application/JSON;charset=UTF-8",
        "  text/plain  ",
        "\ttext/plain\t; a=b",
        "text/plain ;",
        ";",
        "",
        " ",
        "a",
        "TEXT/HTML, application/json",
        'multipart/form-data; boundary="a;b"',
        "text/plain\u00A0",
        "\u00A0text/plain",
        "text/plain\n",
        "İ/x",
        "K/x",
        "a b/c d ; e",
    ])("gives the same media type as content-type for %j", (header) => {
        expect(parseMediaType(header)).toBe(parse(header).type);
    });

    it("gives the same media type as content-type on 20,000 random headers", () => {
        const alphabet = [" ", "\t", ";", ",", "=", '"', "\\", "/", "a", "Z", "j", "S", "O", "N", "-", "+", "0"];
        alphabet.push("É", "İ", "K", "ß", "\n", "\r", "\u00A0", "\u3000", "😀");
        const random = prng(4242);
        for (let i = 0; i < 20000; i++) {
            const length = Math.floor(random() * 30);
            let header = "";
            for (let j = 0; j < length; j++) header += alphabet[Math.floor(random() * alphabet.length)];
            const expected = parse(header).type;
            if (parseMediaType(header) !== expected) {
                // report the failing input rather than just a boolean
                expect({ header, actual: parseMediaType(header) }).toEqual({ header, actual: expected });
            }
        }
    });

    it("is linear on hostile input (long runs of spaces and tabs)", () => {
        const hostile = "a" + " \t".repeat(500_000) + "b" + " ".repeat(500_000) + ";" + "x".repeat(100_000);
        const started = performance.now();
        const result = parseMediaType(hostile);
        expect(performance.now() - started).toBeLessThan(1000);
        expect(result).toBe(parse(hostile).type);
    });
});
