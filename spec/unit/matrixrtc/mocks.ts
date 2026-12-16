/*
Copyright 2023-2026 The Matrix.org Foundation C.I.C.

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

import { EventEmitter } from "node:stream";
import { type Mocked } from "vitest";

import { EventType, type Room, RoomEvent, type MatrixEvent } from "../../../src";
import { secureRandomString } from "../../../src/randomstring";
import {
    type RtcLeftMembershipData,
    type RtcMembershipData,
    type SessionMembershipData,
} from "../../../src/matrixrtc/membershipData";
import { type EmptyObject } from "../../../src/@types/common";
import { type RtcSlotEventContent, type SlotDescription } from "../../../src/matrixrtc/types";
import { computeSlotId } from "../../../src/matrixrtc/utils";

export type MembershipData = (SessionMembershipData | RtcMembershipData | RtcLeftMembershipData | {}) & {
    user_id: string;
};

export const sessionMembershipTemplate: SessionMembershipData & { user_id: string } = {
    application: "m.call",
    call_id: "",
    user_id: "@mock:user.example",
    device_id: "AAAAAAA",
    scope: "m.room",
    focus_active: { type: "livekit", focus_selection: "multi_sfu" },
    foci_preferred: [
        {
            livekit_service_url: "https://livekit-jwt.something.io",
            type: "livekit",
        },
        {
            livekit_service_url: "https://livekit-jwt.something.dev",
            type: "livekit",
        },
    ],
};

export const rtcMembershipTemplate: RtcMembershipData & { user_id: string } = {
    user_id: "@mock:user.example",
    application: {
        type: "m.call",
    },
    member: {
        id: "IDIDID",
        user_id: "@mock:user.example",
        device_id: "AAAAAAA",
        membership: "join",
    },
    slot_id: "m.call#ROOM",
    transports: {
        published: [
            {
                type: "livekit",
                url: "wss://livekit.something.io",
            },
        ],
        can_subscribe: ["livekit"],
    },
    msc4354_sticky_key: "m.call#",
};

export function makeMockRoom(
    membershipData: MembershipData[],
    useStickyEvents = false,
    slotEvent?: MatrixEvent,
): Mocked<Room & { emitTimelineEvent: (event: MatrixEvent) => void }> {
    const roomId = secureRandomString(8);
    // Caching roomState here so it does not get recreated when calling `getLiveTimeline.getState()`
    const roomState = makeMockRoomState(useStickyEvents ? [] : membershipData, roomId, slotEvent);
    const ts = Date.now();
    const room = Object.assign(new EventEmitter(), {
        roomId: roomId,
        hasMembershipState: vi.fn().mockReturnValue(true),
        getLiveTimeline: vi.fn().mockReturnValue({
            getState: vi.fn().mockReturnValue(roomState),
        }),
        getVersion: vi.fn().mockReturnValue("default"),
        _unstable_getStickyEvents: vi
            .fn()
            .mockImplementation(() =>
                useStickyEvents ? membershipData.map((m) => mockRTCEvent(m, roomId, 10000, ts)) : [],
            ) as any,
    });
    return Object.assign(room, {
        emitTimelineEvent: (event: MatrixEvent) =>
            room.emit(RoomEvent.Timeline, event, room, undefined, false, {} as any),
    }) as unknown as Mocked<Room & { emitTimelineEvent: (event: MatrixEvent) => void }>;
}

function makeMockRoomState(membershipData: MembershipData[], roomId: string, slotEvent?: MatrixEvent) {
    const events = membershipData.map((m) => mockRTCEvent(m, roomId));
    const keysAndEvents = events.map((e) => {
        const data = e.getContent() as SessionMembershipData;
        return [`_${e.sender?.userId}_${data.device_id}`];
    });

    return {
        on: vi.fn(),
        off: vi.fn(),
        getStateEvents: (type: string, stateKey?: string) => {
            if (type === EventType.RTCSlot) {
                if (stateKey !== undefined) return slotEvent?.getStateKey() === stateKey ? slotEvent : null;
                return slotEvent ? [slotEvent] : [];
            }
            if (stateKey !== undefined) return keysAndEvents.find(([k]) => k === stateKey)?.[1];
            return events;
        },
        events:
            events.length === 0
                ? new Map()
                : new Map([
                      [
                          EventType.GroupCallMemberPrefix,
                          {
                              size: () => true,
                              has: (stateKey: string) => keysAndEvents.find(([k]) => k === stateKey),
                              get: (stateKey: string) => keysAndEvents.find(([k]) => k === stateKey)?.[1],
                              values: () => events,
                          },
                      ],
                  ]),
    };
}

export function mockRoomState(room: Room, membershipData: MembershipData[], slotEvent?: MatrixEvent): void {
    room.getLiveTimeline().getState = vi
        .fn()
        .mockReturnValue(makeMockRoomState(membershipData, room.roomId, slotEvent));
}

export function mockSlotEvent(
    slotDescription: SlotDescription,
    content: RtcSlotEventContent | EmptyObject,
    roomId: string,
): MatrixEvent {
    return makeMockEvent(
        EventType.RTCSlot,
        "@mock:user.example",
        roomId,
        content,
        undefined,
        computeSlotId(slotDescription),
    );
}

export function makeMockEvent(
    type: string,
    sender: string,
    roomId: string | undefined,
    content: any,
    timestamp?: number,
    stateKey?: string,
): MatrixEvent {
    return {
        getType: vi.fn().mockReturnValue(type),
        getContent: vi.fn().mockReturnValue(content),
        getSender: vi.fn().mockReturnValue(sender),
        getTs: vi.fn().mockReturnValue(timestamp ?? Date.now()),
        getRoomId: vi.fn().mockReturnValue(roomId),
        getId: vi.fn().mockReturnValue(secureRandomString(8)),
        getStateKey: vi.fn().mockReturnValue(stateKey),
        isDecryptionFailure: vi.fn().mockReturnValue(false),
    } as unknown as MatrixEvent;
}

export function mockRTCEvent(
    { user_id: sender, ...membershipData }: MembershipData,
    roomId: string,
    stickyDuration?: number,
    timestamp?: number,
): MatrixEvent {
    return {
        ...makeMockEvent(
            stickyDuration !== undefined ? EventType.RTCMembership : EventType.GroupCallMemberPrefix,
            sender,
            roomId,
            membershipData,
            timestamp,
            !stickyDuration && "device_id" in membershipData ? `_${sender}_${membershipData.device_id}` : "",
        ),
        unstableStickyExpiresAt: stickyDuration,
    } as unknown as MatrixEvent;
}
