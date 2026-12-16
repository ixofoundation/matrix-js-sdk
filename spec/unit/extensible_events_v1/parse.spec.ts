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

import { M_TEXT, REFERENCE_RELATION } from "../../../src/@types/extensible_events";
import { M_POLL_END, M_POLL_KIND_DISCLOSED, M_POLL_RESPONSE, M_POLL_START } from "../../../src/@types/polls";
import { NamespacedValue, UnstableValue } from "../../../src/extensible_events_v1/NamespacedValue";
import { parsePollEvent } from "../../../src/extensible_events_v1/parse";
import { PollEndEvent } from "../../../src/extensible_events_v1/PollEndEvent";
import { PollResponseEvent } from "../../../src/extensible_events_v1/PollResponseEvent";
import { PollStartEvent } from "../../../src/extensible_events_v1/PollStartEvent";
import { MatrixEvent } from "../../../src";

// Expected results are those of `ExtensibleEvents.parse` from matrix-events-sdk 0.0.1, which this replaces.
describe("parsePollEvent", () => {
    const relatesTo = { "m.relates_to": { rel_type: REFERENCE_RELATION.name, event_id: "$poll" } };
    const pollStartContent = {
        [M_POLL_START.name]: {
            question: { [M_TEXT.name]: "What?" },
            kind: M_POLL_KIND_DISCLOSED.name,
            max_selections: 1,
            answers: [
                { id: "a", [M_TEXT.name]: "A" },
                { id: "b", [M_TEXT.name]: "B" },
            ],
        },
    };

    it.each([M_POLL_START.name, M_POLL_START.altName])("parses a %s event", (type) => {
        const parsed = parsePollEvent({ type, content: pollStartContent });
        expect(parsed).toBeInstanceOf(PollStartEvent);
        const start = parsed as PollStartEvent;
        expect(start.question.text).toBe("What?");
        expect(start.kind).toBe(M_POLL_KIND_DISCLOSED);
        expect(start.answers.map((a) => [a.id, a.text])).toEqual([
            ["a", "A"],
            ["b", "B"],
        ]);
    });

    it.each([M_POLL_RESPONSE.name, M_POLL_RESPONSE.altName])("parses a %s event", (type) => {
        const parsed = parsePollEvent({ type, content: { [M_POLL_RESPONSE.name]: { answers: ["a"] }, ...relatesTo } });
        expect(parsed).toBeInstanceOf(PollResponseEvent);
        expect((parsed as PollResponseEvent).pollEventId).toBe("$poll");
    });

    it.each([M_POLL_END.name, M_POLL_END.altName])("parses a %s event", (type) => {
        const parsed = parsePollEvent({
            type,
            content: { [M_POLL_END.name]: {}, [M_TEXT.name]: "Ended", ...relatesTo },
        });
        expect(parsed).toBeInstanceOf(PollEndEvent);
        expect((parsed as PollEndEvent).closingMessage.text).toBe("Ended");
    });

    it("gives null for an invalid poll event", () => {
        const noAnswers = { [M_POLL_START.name]: { ...pollStartContent[M_POLL_START.name], answers: [] } };
        expect(parsePollEvent({ type: M_POLL_START.name, content: noAnswers })).toBeNull();
        expect(parsePollEvent({ type: M_POLL_START.name, content: { [M_POLL_START.name]: {} } })).toBeNull();
        expect(parsePollEvent({ type: M_POLL_RESPONSE.name, content: { [M_POLL_RESPONSE.name]: {} } })).toBeNull();
        expect(parsePollEvent({ type: M_POLL_END.name, content: { [M_POLL_END.name]: {} } })).toBeNull();
    });

    it("throws a TypeError for a poll start event without poll content", () => {
        expect(() => parsePollEvent({ type: M_POLL_START.name, content: {} })).toThrow(TypeError);
        expect(() => parsePollEvent({ type: M_POLL_START.name, content: { [M_POLL_START.name]: null } })).toThrow(
            TypeError,
        );
    });

    it("gives null for events that are not poll events", () => {
        // matrix-events-sdk turned these into its own message event classes; nothing in the SDK reads them.
        expect(parsePollEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" } })).toBeNull();
        expect(parsePollEvent({ type: "m.message", content: { [M_TEXT.name]: "hi" } })).toBeNull();
        expect(parsePollEvent({ type: "m.room.member", content: {} })).toBeNull();
    });

    it("is what MatrixEvent.unstableExtensibleEvent gives", () => {
        const event = new MatrixEvent({ type: M_POLL_START.name, content: pollStartContent, event_id: "$e" });
        expect(event.unstableExtensibleEvent).toBeInstanceOf(PollStartEvent);
        const message = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" } });
        expect(message.unstableExtensibleEvent).toBeUndefined();
    });
});

// The SDK used these two classes from matrix-events-sdk 0.0.1; the vendored copies must behave the same.
describe("extensible events NamespacedValue", () => {
    it("does not match a missing name", () => {
        const stableOnly = new NamespacedValue("m.stable");
        expect(stableOnly.unstable).toBeUndefined();
        expect(stableOnly.altName).toBeUndefined();
        expect(stableOnly.matches(undefined as unknown as string)).toBe(false);
        expect(stableOnly.matches("m.stable")).toBe(true);

        const unstableOnly = new NamespacedValue(null, "org.unstable");
        expect(unstableOnly.name).toBe("org.unstable");
        expect(unstableOnly.altName).toBeNull();
        expect(unstableOnly.matches(null as unknown as string)).toBe(false);
    });

    it("finds values in any object", () => {
        const value = new UnstableValue("m.stable", "org.unstable");
        expect(value.name).toBe("org.unstable");
        expect(value.altName).toBe("m.stable");
        expect(value.findIn({ "m.stable": 1 })).toBe(1);
        expect(value.findIn({ "org.unstable": 2, "m.stable": 1 })).toBe(2);
        expect(value.findIn(undefined)).toBeUndefined();
        expect(value.includedIn(["m.stable"])).toBe(true);
        expect(value.includedIn(["other"])).toBe(false);
    });

    it("needs a name", () => {
        expect(() => new NamespacedValue(null)).toThrow("One of stable or unstable values must be supplied");
        expect(() => new UnstableValue("m.stable", "")).toThrow("Unstable value must be supplied");
    });
});
