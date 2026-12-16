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

import { type IPartialEvent } from "../@types/extensible_events.ts";
import {
    M_POLL_END,
    M_POLL_RESPONSE,
    M_POLL_START,
    type PollEndEventContent,
    type PollResponseEventContent,
    type PollStartEventContent,
} from "../@types/polls.ts";
import { type ExtensibleEvent } from "./ExtensibleEvent.ts";
import { InvalidEventError } from "./InvalidEventError.ts";
import { PollEndEvent } from "./PollEndEvent.ts";
import { PollResponseEvent } from "./PollResponseEvent.ts";
import { PollStartEvent } from "./PollStartEvent.ts";

/**
 * Parse a poll event (start, response or end, stable or unstable type) into the matching extensible event class.
 *
 * This replaces `ExtensibleEvents.parse` from `matrix-events-sdk`, which also turned text, notice and emote
 * messages into its own message classes. Only polls are parsed here: they are the only extensible events the
 * SDK itself reads (the `Poll` model reads its start event).
 *
 * Like `ExtensibleEvents.parse`, this throws a `TypeError` for a poll start event without any poll content:
 * `Room` relies on that to not create a `Poll` for it.
 *
 * @param wireFormat - the event
 * @returns the parsed event, or `null` when the event is not a poll event or is not a valid one
 * @throws TypeError for a poll start event without poll content
 */
export function parsePollEvent(wireFormat: IPartialEvent<object>): ExtensibleEvent | null {
    try {
        const { type } = wireFormat;
        if (M_POLL_START.matches(type)) {
            const event = wireFormat as IPartialEvent<PollStartEventContent>;
            if (M_POLL_START.findIn(event.content) == null) {
                throw new TypeError("A poll start event must have poll content");
            }
            return new PollStartEvent(event);
        }
        if (M_POLL_RESPONSE.matches(type)) {
            return new PollResponseEvent(wireFormat as IPartialEvent<PollResponseEventContent>);
        }
        if (M_POLL_END.matches(type)) return new PollEndEvent(wireFormat as IPartialEvent<PollEndEventContent>);
        return null;
    } catch (e) {
        if (e instanceof InvalidEventError) return null; // an invalid event: fail parsing and move on
        throw e;
    }
}
