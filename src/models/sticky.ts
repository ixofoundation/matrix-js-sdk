/*
Copyright 2025 The Matrix.org Foundation C.I.C.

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
 * Sticky event (MSC4354) limits and validators.
 *
 * This is a leaf module: it must not import anything. It is used by the sync accumulator, which runs inside the
 * IndexedDB store worker; importing these from `./event.ts` pulled the whole client into the worker bundle.
 * `./event.ts` re-exports everything here, so the public names are unchanged.
 */

export const MAX_STICKY_DURATION_MS = 3600000;

/**
 * Check whether a value is a valid sticky duration, i.e. a strictly positive integer.
 * Values above {@link MAX_STICKY_DURATION_MS} are permitted. Callers should clamp them
 * separately.
 * @param value The sticky duration as set by the sender in milliseconds.
 *
 * @experimental Part of MSC4354.
 */
export function isValidStickyDuration(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) > 0;
}

/**
 * Check whether a value is a valid sticky TTL, i.e. a non-negative integer.
 * Values above {@link MAX_STICKY_DURATION_MS} are permitted. Callers should clamp them
 * separately.
 * @param value The remaining sticky duration computed by the HS on sync (`unsigned`) in milliseconds.
 *
 * @experimental Part of MSC4354.
 */
export function isValidStickyTtl(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= 0;
}
