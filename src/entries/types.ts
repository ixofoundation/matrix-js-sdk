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
 * Entry point `matrix-js-sdk/types`: every public type of the SDK, plus the enums and constants, and nothing else.
 *
 * Every value exported here comes from a leaf module (enum objects and `NamespacedValue` constants with no
 * dependencies that load the client or the models), so an app can import event types, event names and
 * membership values on any page without loading the client. Classes (`MatrixClient`, `Room`, `MatrixEvent`, ...)
 * are available here as types only: import them as values from `matrix-js-sdk/client` or `matrix-js-sdk/models`.
 *
 * Module-level code: none. Safe for `"sideEffects": false`.
 *
 * @packageDocumentation
 */

// All types of the main entry point (`matrix.ts`). Type-only: this line emits no JavaScript.
export type * from "../matrix.ts";

// `lib/types`: content types, `VerificationMethod`, `KnownMembership`.
export * from "../types.ts";

// Protocol enums and namespaced constants.
export * from "../@types/event.ts";
export * from "../@types/PushRules.ts";
export * from "../@types/partials.ts";
export * from "../@types/requests.ts";
export * from "../@types/search.ts";
export * from "../@types/beacon.ts";
export * from "../@types/topic.ts";
export * from "../@types/location.ts";
export * from "../@types/threepids.ts";
export * from "../@types/auth.ts";
export * from "../@types/polls.ts";
export * from "../@types/retention.ts";
export * from "../@types/read_receipts.ts";
export * from "../@types/extensible_events.ts";
export * from "../@types/membership.ts";

// Event names emitted by the client and the models, and other enums of heavy modules, from their leaf modules.
export * from "../client-constants.ts";
export * from "../sync-constants.ts";
export * from "../models/event-constants.ts";
export * from "../models/event-timeline-constants.ts";
export * from "../models/relations-constants.ts";
export * from "../models/room-constants.ts";
export * from "../models/room-member-constants.ts";
export * from "../models/room-state-constants.ts";
export * from "../models/thread-constants.ts";
export * from "../models/user-constants.ts";
export * from "../models/event-status.ts";
export * from "../webrtc/call-constants.ts";
export * from "../matrixrtc/session-constants.ts";

// Small enums of modules that have no heavy dependencies.
export { HttpApiEvent } from "../http-api/interface.ts";
export * from "../http-api/method.ts";
export * from "../http-api/prefix.ts";
export { DeviceVerification } from "../models/device.ts";
export { AuthType } from "../interactive-auth.ts";
export * from "../models/profile-keys.ts";
export { MAXIMUM_MATRIX_VERSION, MINIMUM_MATRIX_VERSION, SUPPORTED_MATRIX_VERSIONS } from "../version-support.ts";
