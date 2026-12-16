/*
Copyright 2015, 2016, 2019, 2023 The Matrix.org Foundation C.I.C.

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
 * Dependency-free helpers used by the sync accumulator and the IndexedDB store backend.
 *
 * Those run inside the IndexedDB store worker (`src/indexeddb-worker.ts`). `../utils.ts` imports the homoglyph table,
 * so importing these helpers from there put it into the worker bundle. This module must only import
 * other leaf modules (modules without value imports). `../utils.ts` re-exports everything here, so the public names
 * are unchanged. `spec/unit/indexeddb-worker-graph.spec.ts` checks the worker's import graph.
 *
 * This is an internal module.
 */

import { ReceiptType } from "../@types/read_receipts.ts";

/**
 * Deep copy the given object. The object MUST NOT have circular references and
 * MUST NOT have functions.
 * @param obj - The object to deep copy.
 * @returns A copy of the object without any references to the original.
 */
export function deepCopy<T>(obj: T): T {
    return JSON.parse(JSON.stringify(obj));
}

/**
 * Returns what `JSON.parse(JSON.stringify(value))` returns, without building and parsing the JSON text (3 to 4 times
 * less CPU on a saved sync). Same rules as JSON: `toJSON()` is called, `undefined`/functions/symbols are left out of
 * objects and become `null` in arrays, non-finite numbers become `null`, `-0` becomes `0`, wrapper objects are
 * unwrapped, prototypes are dropped, a `"__proto__"` key stays an own property, a BigInt or a circular structure
 * throws a `TypeError`, and a value with no JSON form at the top level throws a `SyntaxError`.
 *
 * Not covered (never present in sync data): wrapper objects from another realm and `JSON.rawJSON()` values.
 *
 * @param value - The value to copy.
 * @returns A copy of the value without any references to the original.
 */
export function deepCopyJson<T>(value: T): T {
    const out = copyJsonValue(value, "", []);
    if (out === undefined) throw new SyntaxError("deepCopyJson: the value has no JSON representation");
    return out;
}

function copyJsonValue(value: any, key: string | number, stack: object[]): any {
    if ((typeof value === "object" && value !== null) || typeof value === "bigint") {
        const toJSON = value.toJSON;
        if (typeof toJSON === "function") value = toJSON.call(value, String(key));
    }
    switch (typeof value) {
        case "string":
        case "boolean":
            return value;
        case "number":
            return Number.isFinite(value) ? value + 0 : null; // `+ 0` turns -0 into 0, as the JSON text does
        case "bigint":
            throw new TypeError("deepCopyJson: cannot copy a BigInt");
        case "undefined":
        case "function":
        case "symbol":
            return undefined;
    }
    if (value === null) return null;
    // oxlint-disable-next-line unicorn/no-instanceof-builtins -- JSON unwraps these wrapper objects
    if (value instanceof Number) return copyJsonValue(Number(value), key, stack);
    // oxlint-disable-next-line unicorn/no-instanceof-builtins
    if (value instanceof String) return String(value);
    // oxlint-disable-next-line unicorn/no-instanceof-builtins
    if (value instanceof Boolean) return value.valueOf();
    // oxlint-disable-next-line unicorn/no-instanceof-builtins
    if (value instanceof BigInt) throw new TypeError("deepCopyJson: cannot copy a BigInt");
    if (stack.includes(value)) throw new TypeError("deepCopyJson: cannot copy a circular structure");
    stack.push(value);
    let out: any;
    if (Array.isArray(value)) {
        out = [];
        const length = value.length;
        for (let i = 0; i < length; i++) {
            const item = copyJsonValue(value[i], i, stack);
            out.push(item === undefined ? null : item);
        }
    } else {
        out = {};
        for (const k of Object.keys(value)) {
            const item = copyJsonValue(value[k], k, stack);
            if (item === undefined) continue;
            if (k === "__proto__") {
                Object.defineProperty(out, k, { value: item, writable: true, enumerable: true, configurable: true });
            } else {
                out[k] = item;
            }
        }
    }
    stack.pop();
    return out;
}

export function promiseTry<T>(fn: () => T | Promise<T>): Promise<T> {
    return Promise.resolve(fn());
}

export function isSupportedReceiptType(receiptType: string): boolean {
    return [ReceiptType.Read, ReceiptType.ReadPrivate].includes(receiptType as ReceiptType);
}

function processMapToObjectValue(value: any): any {
    if (value instanceof Map) {
        // Value is a Map. Recursively map it to an object.
        return recursiveMapToObject(value);
    } else if (Array.isArray(value)) {
        // Value is an Array. Recursively map the value (e.g. to cover Array of Arrays).
        return value.map((v) => processMapToObjectValue(v));
    } else {
        return value;
    }
}

/**
 * Recursively converts Maps to plain objects.
 * Also supports sub-lists of Maps.
 */
export function recursiveMapToObject(map: Map<any, any>): Record<any, any> {
    const targetMap = new Map();

    for (const [key, value] of map) {
        targetMap.set(key, processMapToObjectValue(value));
    }

    return Object.fromEntries(targetMap.entries());
}

export class MapWithDefault<K, V> extends Map<K, V> {
    public constructor(private createDefault: () => V) {
        super();
    }

    /**
     * Returns the value if the key already exists.
     * If not, it creates a new value under that key using the ctor callback and returns it.
     */
    public getOrCreate(key: K): V {
        if (!this.has(key)) {
            this.set(key, this.createDefault());
        }

        return this.get(key)!;
    }
}
