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
 * Test-only replacements for `CryptoApi.setDeviceVerified` and `CryptoApi.storeSessionBackupPrivateKey`.
 *
 * The IXO fork removed both methods from the public API (neither app calls them), but many tests of kept
 * behaviour (key backup trust, backup restore, decryption failure codes) used them to set up local state.
 * These helpers do exactly what the removed methods did, through the same internal objects.
 */

import * as RustSdkCryptoJs from "@matrix-org/matrix-sdk-crypto-wasm";

import { type CryptoApi } from "../../src/crypto-api/index.ts";
import { type RustCrypto } from "../../src/rust-crypto/rust-crypto.ts";
import { encodeBase64 } from "../../src/base64.ts";

/** Mark (or unmark) a device as locally verified, as the removed `CryptoApi.setDeviceVerified` did. */
export async function setDeviceVerified(
    crypto: CryptoApi | undefined,
    userId: string,
    deviceId: string,
    verified = true,
): Promise<void> {
    const olmMachine = (crypto as RustCrypto)["olmMachine"];
    const device: RustSdkCryptoJs.Device | undefined = await olmMachine.getDevice(
        new RustSdkCryptoJs.UserId(userId),
        new RustSdkCryptoJs.DeviceId(deviceId),
    );
    if (!device) {
        throw new Error(`Unknown device ${userId}|${deviceId}`);
    }
    try {
        await device.setLocalTrust(verified ? RustSdkCryptoJs.LocalTrust.Verified : RustSdkCryptoJs.LocalTrust.Unset);
    } finally {
        device.free();
    }
}

/** Store a backup decryption key locally, as the removed `CryptoApi.storeSessionBackupPrivateKey` did. */
export async function storeSessionBackupPrivateKey(
    crypto: CryptoApi | undefined,
    key: Uint8Array,
    version?: string,
): Promise<void> {
    if (!version) {
        throw new Error("storeSessionBackupPrivateKey: version is required");
    }
    await (crypto as RustCrypto)["backupManager"].saveBackupDecryptionKey(
        RustSdkCryptoJs.BackupDecryptionKey.fromBase64(encodeBase64(key)),
        version,
    );
}
