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

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Invisible characters, bidi controls and unusual spaces must be written as `\u` escapes, never literally: a literal
 * bidi control can reorder how a line is displayed in editors and diff viewers ("Trojan Source", CVE-2021-42574), and
 * an invisible one hides what a string or RegExp really contains. Tab, line feed, carriage return and the plain space
 * are allowed.
 */
const INVISIBLE = /(?![ \t\n\r])[\p{Default_Ignorable_Code_Point}\p{Zs}\p{Zl}\p{Zp}\p{Cc}\u2800]/gu;

/** Upstream test files (unchanged from matrix-js-sdk 45.2.0) that use such characters as test data on purpose. */
const UPSTREAM_EXCEPTIONS = new Set([
    "spec/integ/matrix-client-syncing.spec.ts", // U+FE0F in an emoji
    "spec/test-utils/test_indexeddb_cryptostore_dump/full_account/dump.json", // U+00A0 in a dump
    "spec/unit/relations.spec.ts", // U+FE0F in emoji
    "spec/unit/room-member.spec.ts", // U+200B in a display name
    "spec/unit/utils.spec.ts", // U+200C in a display name
]);

const root = fileURLToPath(new URL("../..", import.meta.url));

function filesUnder(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split("\\").join("/"));
}

function findInvisible(files: string[]): string[] {
    const found: string[] = [];
    for (const file of files) {
        if (UPSTREAM_EXCEPTIONS.has(file)) continue;
        readFileSync(path.join(root, file), "utf8")
            .split("\n")
            .forEach((line, index) => {
                for (const [char] of line.matchAll(INVISIBLE)) {
                    const cp = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
                    found.push(`${file}:${index + 1}: U+${cp}`);
                }
            });
    }
    return found;
}

describe("source hygiene", () => {
    it.each(["src", "scripts", "spec"])("%s/ has no literal invisible or bidi-control characters", (dir) => {
        const files = filesUnder(path.join(root, dir));
        expect(files.length).toBeGreaterThan(0);
        expect(findInvisible(files)).toEqual([]);
    });

    it("recognises the characters it looks for", () => {
        const samples = ["\u202E", "\u200B", "\uFEFF", "\u061C", "\u2800", "\u2062", "\u00A0", "\u1160", "\u{E0041}"];
        for (const sample of samples) expect(`a${sample}b`.match(INVISIBLE)).toEqual([sample]);
        expect("a b\tc\r\nd é ж 😀".match(INVISIBLE)).toBeNull();
    });
});
