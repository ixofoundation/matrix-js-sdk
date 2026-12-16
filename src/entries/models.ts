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
 * Entry point `matrix-js-sdk/models`: the model classes (`MatrixEvent`, `Room`, `RoomMember`, `RoomState`,
 * timelines, threads, relations, users), without the client. The models do not import `client.ts` at run time,
 * so code that builds or inspects events (tests, renderers) does not load the client.
 *
 * @packageDocumentation
 */

export * from "../models/event.ts";
export * from "../models/event-status.ts";
export * from "../models/event-timeline.ts";
export * from "../models/event-timeline-set.ts";
export * from "../models/room.ts";
export * from "../models/room-member.ts";
export * from "../models/room-state.ts";
export * from "../models/room-summary.ts";
export * from "../models/thread.ts";
export * from "../models/user.ts";
export * from "../models/device.ts";
export * from "../models/related-relations.ts";
export * from "../models/relations.ts";
export * from "../models/relations-constants.ts";
export * from "../models/typed-event-emitter.ts";
