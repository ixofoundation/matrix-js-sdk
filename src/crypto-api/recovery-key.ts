/*
 * Copyright 2024 The Matrix.org Foundation C.I.C.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// picked arbitrarily but to try & avoid clashing with any bitcoin ones
// (which are also base58 encoded, but bitcoin's involve a lot more hashing)
const OLM_RECOVERY_KEY_PREFIX = [0x8b, 0x01];
const KEY_SIZE = 32;

/**
 * Encode a recovery key using the Matrix {@link https://spec.matrix.org/v1.11/appendices/#cryptographic-key-representation | Cryptographic key representation}
 * @param key
 */
export function encodeRecoveryKey(key: ArrayLike<number>): string | undefined {
    const buf = new Uint8Array(OLM_RECOVERY_KEY_PREFIX.length + key.length + 1);
    buf.set(OLM_RECOVERY_KEY_PREFIX, 0);
    buf.set(key, OLM_RECOVERY_KEY_PREFIX.length);

    let parity = 0;
    for (let i = 0; i < buf.length - 1; ++i) {
        parity ^= buf[i];
    }
    buf[buf.length - 1] = parity;
    const base58key = encodeBase58(buf);

    return base58key.match(/.{1,4}/g)?.join(" ");
}

/**
 * Decode a recovery key encoded with the Matrix {@link https://spec.matrix.org/v1.11/appendices/#cryptographic-key-representation | Cryptographic key representation} encoding.
 * @param recoveryKey
 */
export function decodeRecoveryKey(recoveryKey: string): Uint8Array<ArrayBuffer> {
    const result = decodeBase58(recoveryKey.replace(/ /g, ""));

    let parity = 0;
    for (const b of result) {
        parity ^= b;
    }
    if (parity !== 0) {
        throw new Error("Incorrect parity");
    }

    for (let i = 0; i < OLM_RECOVERY_KEY_PREFIX.length; ++i) {
        if (result[i] !== OLM_RECOVERY_KEY_PREFIX[i]) {
            throw new Error("Incorrect prefix");
        }
    }

    if (result.length !== OLM_RECOVERY_KEY_PREFIX.length + KEY_SIZE + 1) {
        throw new Error("Incorrect length");
    }

    return Uint8Array.from(result.slice(OLM_RECOVERY_KEY_PREFIX.length, OLM_RECOVERY_KEY_PREFIX.length + KEY_SIZE));
}

// IXO fork: base58 (Bitcoin alphabet) without the `bs58` / `base-x` packages. This is the algorithm of `base-x` 5.0.1
// (MIT, (c) base-x contributors) for this one alphabet, with the same results and the same error message for input
// that is not base58. `spec/unit/crypto-api/base58.spec.ts` compares it with `bs58` on random input.

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = /* @__PURE__ */ ((): Uint8Array => {
    const map = new Uint8Array(256).fill(255);
    for (let i = 0; i < BASE58_ALPHABET.length; i++) map[BASE58_ALPHABET.charCodeAt(i)] = i;
    return map;
})();

/**
 * Base58-encode bytes.
 *
 * Exported for tests.
 *
 * @internal
 */
export function encodeBase58(source: Uint8Array): string {
    if (source.length === 0) return "";
    let zeroes = 0;
    while (zeroes < source.length && source[zeroes] === 0) zeroes++;
    // log(256) / log(58), rounded up
    const size = ((source.length - zeroes) * (Math.log(256) / Math.log(58)) + 1) >>> 0;
    const digits = new Uint8Array(size);
    let length = 0;
    for (let p = zeroes; p < source.length; p++) {
        let carry = source[p];
        let i = 0;
        for (let it = size - 1; (carry !== 0 || i < length) && it !== -1; it--, i++) {
            carry += 256 * digits[it];
            digits[it] = carry % 58;
            carry = (carry / 58) >>> 0;
        }
        length = i;
    }
    let it = size - length;
    while (it !== size && digits[it] === 0) it++;
    let result = "1".repeat(zeroes);
    for (; it < size; ++it) result += BASE58_ALPHABET.charAt(digits[it]);
    return result;
}

/**
 * Decode a base58 string.
 *
 * @throws Error("Non-base58 character") if the string contains a character outside the alphabet.
 * Exported for tests.
 *
 * @internal
 */
export function decodeBase58(source: string): Uint8Array {
    if (source.length === 0) return new Uint8Array();
    let p = 0;
    let zeroes = 0;
    while (source[p] === "1") {
        zeroes++;
        p++;
    }
    // log(58) / log(256), rounded up
    const size = ((source.length - p) * (Math.log(58) / Math.log(256)) + 1) >>> 0;
    const bytes = new Uint8Array(size);
    let length = 0;
    for (; p < source.length; p++) {
        const code = source.charCodeAt(p);
        let carry = code > 255 ? 255 : BASE58_MAP[code];
        if (carry === 255) throw new Error("Non-base58 character");
        let i = 0;
        for (let it = size - 1; (carry !== 0 || i < length) && it !== -1; it--, i++) {
            carry += 58 * bytes[it];
            bytes[it] = carry % 256;
            carry = (carry / 256) >>> 0;
        }
        length = i;
    }
    let it = size - length;
    while (it !== size && bytes[it] === 0) it++;
    const result = new Uint8Array(zeroes + (size - it));
    let j = zeroes;
    while (it !== size) result[j++] = bytes[it++];
    return result;
}
