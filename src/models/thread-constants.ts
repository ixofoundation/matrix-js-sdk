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
 * The `ThreadEvent` enum and the thread relation and filter names of `models/thread.ts`, re-exported from there.
 * This is a leaf module (it imports nothing that loads the client), so apps and models can import these values
 * without pulling in the module that re-exports them.
 */

import { ServerControlledNamespacedValue } from "../NamespacedValue.ts";

export enum ThreadEvent {
    New = "Thread.new",
    Update = "Thread.update",
    NewReply = "Thread.newReply",
    ViewThread = "Thread.viewThread",
    Delete = "Thread.delete",
}

export const FILTER_RELATED_BY_SENDERS = /*#__PURE__*/ new ServerControlledNamespacedValue(
    "related_by_senders",
    "io.element.relation_senders",
);
export const FILTER_RELATED_BY_REL_TYPES = /*#__PURE__*/ new ServerControlledNamespacedValue(
    "related_by_rel_types",
    "io.element.relation_types",
);
export const THREAD_RELATION_TYPE = /*#__PURE__*/ new ServerControlledNamespacedValue("m.thread", "io.element.thread");
