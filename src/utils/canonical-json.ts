/*
Copyright 2015 Mark Haines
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
 * Canonical JSON for signing (IXO fork: replaces the `another-json` package, 0.2.0, Apache-2.0, by Mark Haines).
 *
 * This is a port of `another-json`'s `stringify` with the same output for every input, including its quirks: object
 * keys sorted by UTF-16 code units, no whitespace, control characters other than `\b \t \n \f \r` written as
 * `\U00XX`, non-finite numbers written as `null`, and `Error("Cannot stringify: <type>")` for `undefined`, functions,
 * symbols and bigints. `spec/unit/utils/canonical-json.spec.ts` compares the two on random input.
 */

// eslint-disable-next-line no-control-regex
const ESCAPED = /[\\"\x00-\x1F]/g;

function escapeChar(c: string): string {
    switch (c) {
        case "\b":
            return "\\b";
        case "\t":
            return "\\t";
        case "\n":
            return "\\n";
        case "\f":
            return "\\f";
        case "\r":
            return "\\r";
        case '"':
            return '\\"';
        case "\\":
            return "\\\\";
        default:
            return "\\U" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
    }
}

function escapeString(value: string): string {
    return value.replace(ESCAPED, escapeChar);
}

function stringifyValue(value: unknown): string | number | boolean {
    switch (typeof value) {
        case "string":
            return '"' + escapeString(value) + '"';
        case "number":
            return isFinite(value) ? value : "null";
        case "boolean":
            return value;
        case "object": {
            if (value === null) return "null";
            // Array.from, not map: a hole must be visited (as `undefined`, which throws), as the original loop did
            if (Array.isArray(value)) return "[" + Array.from(value, stringifyValue).join(",") + "]";
            const keys = Object.keys(value).sort();
            const record = value as Record<string, unknown>;
            return (
                "{" + keys.map((key) => '"' + escapeString(key) + '":' + stringifyValue(record[key])).join(",") + "}"
            );
        }
        default:
            throw new Error("Cannot stringify: " + typeof value);
    }
}

/**
 * Serialise an object as canonical JSON, as `another-json`'s `stringify` did.
 *
 * @param obj - The object to serialise.
 */
export function canonicalJson(obj: object): string {
    return stringifyValue(obj) as string;
}
