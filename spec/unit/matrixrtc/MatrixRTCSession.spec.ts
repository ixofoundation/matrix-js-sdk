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

import { EventTimeline, EventType, KnownMembership, MatrixClient } from "../../../src";
import { type CallMembership, MatrixRTCSession, MatrixRTCSessionEvent } from "../../../src/matrixrtc";
import {
    makeMockRoom,
    type MembershipData,
    mockRoomState,
    mockRTCEvent,
    mockSlotEvent,
    rtcMembershipTemplate,
    sessionMembershipTemplate,
} from "./mocks";
import { RoomStickyEventsEvent, type StickyMatrixEvent } from "../../../src/models/room-sticky-events.ts";
import { RoomStateEvent } from "../../../src/models/room-state.ts";
import { type RtcSlotEventContent } from "../../../src/matrixrtc/types.ts";
import { flushPromises } from "../../test-utils/flushPromises.ts";
import {
    computeRtcIdentityRaw,
    type RtcMembershipData,
    type SessionMembershipData,
} from "../../../src/matrixrtc/membershipData/index.ts";

const callSession = { id: "ROOM", application: "m.call" };

describe("MatrixRTCSession", () => {
    let client: MatrixClient;
    let sess: MatrixRTCSession | undefined;

    beforeEach(() => {
        client = new MatrixClient({ baseUrl: "base_url" });
        client.getUserId = vi.fn().mockReturnValue("@alice:example.org");
        client.getDeviceId = vi.fn().mockReturnValue("AAAAAAA");
        client.sendEvent = vi.fn().mockResolvedValue({ event_id: "success" });
        client.decryptEventIfNeeded = vi.fn();
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        client.stopClient();
        client.matrixRTC.stop();
        if (sess) await sess.stop();
        sess = undefined;
    });

    describe.each([
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
            createWithDefaults: true, // Create MatrixRTCSession with defaults
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
        },
        {
            listenForStickyEvents: false,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: true,
            createWithDefaults: false,
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: false,
            testCreateSticky: true,
            createWithDefaults: false,
        },
    ])(
        "roomsessionForSlot listenForSticky=$listenForStickyEvents listenForMemberStateEvents=$listenForMemberStateEvents testCreateSticky=$testCreateSticky",
        (testConfig) => {
            function generateMembership(
                opts: { type: string; callId?: string; createdTs?: number; expires?: number; deviceId?: string } = {
                    type: "m.call",
                },
            ): MembershipData {
                if (testConfig.testCreateSticky) {
                    // Ignoring createdTs, expires which are legacy
                    return {
                        ...rtcMembershipTemplate,
                        member: {
                            ...rtcMembershipTemplate.member,
                            device_id: opts.deviceId ?? rtcMembershipTemplate.member.device_id,
                        },
                        slot_id: opts.callId ? `${opts.type}#${opts.callId}` : rtcMembershipTemplate.slot_id,
                        application: {
                            ...rtcMembershipTemplate.application,
                            type: opts.type,
                        },
                    } satisfies RtcMembershipData & { user_id: string };
                }

                return {
                    ...sessionMembershipTemplate,
                    application: opts.type,
                    device_id: opts.deviceId ?? sessionMembershipTemplate.device_id,
                    call_id: opts.callId ?? sessionMembershipTemplate.call_id,
                    created_ts: opts.createdTs,
                    expires: opts.expires,
                } satisfies SessionMembershipData & { user_id: string };
            }

            it(`will ${testConfig.listenForMemberStateEvents ? "" : "NOT"} throw if the room does not have any state stored`, async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue(undefined),
                } as unknown as EventTimeline);

                const warnLogSpy = vi.spyOn(console, "warn");
                warnLogSpy.mockClear();
                const stateWarningWasLogged = () =>
                    warnLogSpy.mock.calls.find((call) => (call[1] as string).includes("Couldn't get state for room"));

                const sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, testConfig);
                await sess.initialMembershipCalculated;

                if (testConfig.listenForMemberStateEvents) {
                    expect(stateWarningWasLogged()).toBeTruthy();
                } else {
                    expect(stateWarningWasLogged()).toBeFalsy();
                }
            });

            it("creates a room-scoped session from room state", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);

                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(1);
                expect(sess?.memberships[0].slotDescription.id).toEqual("ROOM");
                expect(sess?.memberships[0].scope).toEqual(testConfig.testCreateSticky ? undefined : "m.room");
                expect(sess?.memberships[0].applicationData).toEqual({ type: "m.call" });
                expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
                expect(sess?.memberships[0].isExpired()).toEqual(false);
                expect(sess?.slotDescription.id).toEqual("ROOM");
            });

            it("ignores memberships where application is not m.call", () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate, {
                    application: "not-m.call",
                });
                const mockRoom = makeMockRoom([testMembership], testConfig.testCreateSticky);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess?.memberships).toHaveLength(0);
            });

            it("ignores memberships where callId is not empty", () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate, {
                    call_id: "not-empty",
                    scope: "m.room",
                });
                const mockRoom = makeMockRoom([testMembership], testConfig.testCreateSticky);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess?.memberships).toHaveLength(0);
            });

            it("ignores expired memberships events if legacy session", async () => {
                vi.useFakeTimers();
                const expiredMembership = generateMembership({ type: "m.call", expires: 1000, deviceId: "EXPIRED" });
                const mockRoom = makeMockRoom([generateMembership(), expiredMembership], testConfig.testCreateSticky);

                vi.advanceTimersByTime(2000);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                )!;
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(testConfig.testCreateSticky ? 2 : 1);
                expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
            });

            it("ignores memberships events of members not in the room", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                mockRoom.hasMembershipState.mockImplementation((state) => state === KnownMembership.Join);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(0);
            });

            it("ignores memberships events with no sender", async () => {
                // Force the sender to be undefined.
                const mockRoom = makeMockRoom(
                    [{ ...sessionMembershipTemplate, user_id: "" }],
                    testConfig.testCreateSticky,
                );
                mockRoom.hasMembershipState.mockImplementation((state) => state === KnownMembership.Join);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(0);
            });

            it("honours created_ts", async () => {
                vi.useFakeTimers();
                vi.setSystemTime(500);
                const expiredMembership = generateMembership({ type: "m.call", createdTs: 500, expires: 1000 });
                const mockRoom = makeMockRoom([expiredMembership], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships[0].getAbsoluteExpiry()).toEqual(
                    testConfig.testCreateSticky ? undefined : 1500,
                );
            });

            it("returns empty session if no membership events are present", async () => {
                const mockRoom = makeMockRoom([], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships).toHaveLength(0);
            });

            it("safely ignores events with no memberships section", () => {
                const event = {
                    getType: vi.fn().mockReturnValue(EventType.GroupCallMemberPrefix),
                    getContent: vi.fn().mockReturnValue({}),
                    getSender: vi.fn().mockReturnValue("@mock:user.example"),
                    getTs: vi.fn().mockReturnValue(1000),
                    getLocalAge: vi.fn().mockReturnValue(0),
                };
                const mockRoom = makeMockRoom([]);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue({
                        on: vi.fn(),
                        off: vi.fn(),
                        getStateEvents: (type: string, stateKey?: string) => {
                            if (type !== EventType.GroupCallMemberPrefix) return stateKey === undefined ? [] : null;
                            return stateKey === undefined ? [event] : null;
                        },
                        events: new Map([
                            [
                                EventType.GroupCallMemberPrefix,
                                {
                                    size: () => true,
                                    has: (_stateKey: string) => true,
                                    get: (_stateKey: string) => event,
                                    values: () => [event],
                                },
                            ],
                        ]),
                    }),
                } as unknown as EventTimeline);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.memberships).toHaveLength(0);
            });

            it("safely ignores events with junk memberships section", () => {
                const event = {
                    getType: vi.fn().mockReturnValue(EventType.GroupCallMemberPrefix),
                    getContent: vi.fn().mockReturnValue({ memberships: ["i am a fish"] }),
                    getSender: vi.fn().mockReturnValue("@mock:user.example"),
                    getTs: vi.fn().mockReturnValue(1000),
                    getLocalAge: vi.fn().mockReturnValue(0),
                };
                const mockRoom = makeMockRoom([]);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue({
                        on: vi.fn(),
                        off: vi.fn(),
                        getStateEvents: (type: string, stateKey?: string) => {
                            if (type !== EventType.GroupCallMemberPrefix) return stateKey === undefined ? [] : null;
                            return stateKey === undefined ? [event] : null;
                        },
                        events: new Map([
                            [
                                EventType.GroupCallMemberPrefix,
                                {
                                    size: () => true,
                                    has: (_stateKey: string) => true,
                                    get: (_stateKey: string) => event,
                                    values: () => [event],
                                },
                            ],
                        ]),
                    }),
                } as unknown as EventTimeline);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.memberships).toHaveLength(0);
            });

            it("ignores memberships with no device_id", async () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate);
                (testMembership.device_id as string | undefined) = undefined;
                const mockRoom = makeMockRoom([testMembership]);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess.memberships).toHaveLength(0);
            });

            it("ignores memberships with no call_id", async () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate);
                (testMembership.call_id as string | undefined) = undefined;
                const mockRoom = makeMockRoom([testMembership]);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess.memberships).toHaveLength(0);
            });

            it("assigns RTC backend identities to memberships", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(1);
                // Backend identity is expected to not be hashed with a legacy (session) membership
                // which publishes a legacy (livekit_service_url) transport
                expect(sess?.memberships[0].backendIdentities).toEqual([
                    testConfig.testCreateSticky
                        ? await computeRtcIdentityRaw(
                              rtcMembershipTemplate.member.user_id,
                              rtcMembershipTemplate.member.id,
                          )
                        : "@mock:user.example:AAAAAAA",
                ]);
            });

            it("computes the right slot ID", () => {
                const mockRoom = makeMockRoom([]);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.slotId).toBe("m.call#ROOM");
            });
        },
    );

    describe("roomsessionForSlot combined state", () => {
        it("perfers sticky events when both membership and sticky events appear for the same user", async () => {
            // Create a room with identical member state and sticky state for the same user.
            const mockRoom = makeMockRoom([rtcMembershipTemplate]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        msc4354_sticky_key: `_${rtcMembershipTemplate.user_id}_${rtcMembershipTemplate.member.device_id}`,
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            // Expect for there to be one membership as the state has been merged down.
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess?.memberships.length).toEqual(1);
            expect(sess?.memberships[0].slotDescription.id).toEqual("ROOM");
            expect(sess?.memberships[0].scope).toEqual(undefined);
            expect(sess?.memberships[0].applicationData).toEqual({ type: "m.call" });
            expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
            expect(sess?.memberships[0].isExpired()).toEqual(false);
            expect(sess?.slotDescription.id).toEqual("ROOM");
        });
        it("ignores left sticky memberships", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                // Left memberships only contain the slot ID and the sticky key.
                const ev = mockRTCEvent(
                    { user_id: "@left:user.example", slot_id: "m.call#ROOM", msc4354_sticky_key: "MEMBER" },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("ignores sticky memberships with member.membership leave", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        user_id: "@left:user.example",
                        slot_id: "m.call#ROOM",
                        member: { id: "MEMBER", membership: "leave" },
                        leave_reason: { code: "leave" },
                        msc4354_sticky_key: "MEMBER",
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("ignores sticky memberships that carry member.membership leave alongside join data", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        member: { ...rtcMembershipTemplate.member, membership: "leave" },
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("accepts sticky memberships without member.membership for compatibility with older events", async () => {
            const mockRoom = makeMockRoom([]);
            const { membership: _membership, ...legacyMember } = rtcMembershipTemplate.member;
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent({ ...rtcMembershipTemplate, member: legacyMember }, mockRoom.roomId, 5000);
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships.length).toEqual(1);
            expect(sess.memberships[0].deviceId).toEqual("AAAAAAA");
        });
        it("combines sticky and membership events when both exist", async () => {
            // Create a room with identical member state and sticky state for the same user.
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            const stickyUserId = "@stickyev:user.example";
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        member: {
                            ...rtcMembershipTemplate.member,
                            user_id: stickyUserId,
                        },
                        user_id: stickyUserId,
                        msc4354_sticky_key: `_${stickyUserId}_${rtcMembershipTemplate.member.device_id}`,
                    },
                    mockRoom.roomId,
                    15000,
                    Date.now() - 1000, // Sticky event comes first.
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;

            const memberships = sess.memberships;
            expect(memberships.length).toEqual(2);
            expect(memberships[0].sender).toEqual(stickyUserId);
            expect(memberships[0].slotDescription.id).toEqual("ROOM");
            expect(memberships[0].scope).toEqual(undefined);
            expect(memberships[0].applicationData).toEqual({ type: "m.call" });
            expect(memberships[0].deviceId).toEqual("AAAAAAA");
            expect(memberships[0].isExpired()).toEqual(false);

            // Then state
            expect(memberships[1].sender).toEqual(sessionMembershipTemplate.user_id);

            expect(sess?.slotDescription.id).toEqual("ROOM");
        });
        it("handles an incoming sticky event to an existing session", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate], false);
            const stickyUserId = "@stickyev:user.example";

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships.length).toEqual(1);
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            const stickyEv = mockRTCEvent(
                {
                    ...rtcMembershipTemplate,
                    member: {
                        ...rtcMembershipTemplate.member,
                        user_id: stickyUserId,
                    },
                    user_id: stickyUserId,
                    msc4354_sticky_key: `_${stickyUserId}_${rtcMembershipTemplate.member.device_id}`,
                },
                mockRoom.roomId,
                15000,
                Date.now() - 1000, // Sticky event comes first.
            ) as StickyMatrixEvent;
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                return [stickyEv];
            });
            mockRoom.emit(RoomStickyEventsEvent.Update, [stickyEv], [], []);
            await membershipRecalculated;
            expect(sess.memberships.length).toEqual(2);
        });
    });

    describe("getConsensusIntent", () => {
        it.each([
            [undefined, undefined, undefined],
            ["audio", undefined, "m.audio"],
            ["m.audio", undefined, "m.audio"],
            ["audio", "m.audio", "m.audio"],
            ["m.video", "video", "m.video"],
            ["audio", "video", undefined],
            ["m.audio", "m.video", undefined],
            ["custom", "custom", "custom"],
        ])("gets correct consensus for %s + %s = %s (%s)", async (intentA, intentB, stable) => {
            vi.useFakeTimers();
            vi.setSystemTime(4000);
            const mockRoom = makeMockRoom([
                Object.assign({}, sessionMembershipTemplate, { "m.call.intent": intentA }),
                Object.assign({}, sessionMembershipTemplate, { "m.call.intent": intentB }),
            ]);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.getConsensusIntent()).toEqual(stable);
            vi.useRealTimers();
        });
    });

    describe("onMembershipsChanged", () => {
        it("only emit if membership changes", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // no change -> no emission
            await sess.ensureRecalculateSessionMembers();
            expect(onMembershipsChanged).not.toHaveBeenCalled();

            // no change -> emission
            mockRoomState(mockRoom, []);
            await sess.ensureRecalculateSessionMembers();
            expect(onMembershipsChanged).toHaveBeenCalled();
        });

        it("does not let an older recalculation overwrite a newer one", async () => {
            const bob = { ...sessionMembershipTemplate, user_id: "@bob:example.org", device_id: "BBBBBBB" };
            const mockRoom = makeMockRoom([sessionMembershipTemplate, bob]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(2);
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // Two membership state events land in one sync batch, so two updates are requested
            // back to back before either recalculation has run: Bob leaves, then Alice leaves.
            // Both requests have to be served by a recalculation that sees the final state,
            // otherwise members who have since left linger until the next state change.
            // `_onRTCSessionMemberUpdate` is the entry point that used to bypass the coalescing,
            // so it is what this test drives; the session manager now calls the public method.
            mockRoomState(mockRoom, [sessionMembershipTemplate]);
            const first = sess.ensureRecalculateSessionMembers();
            mockRoomState(mockRoom, []);
            const second = sess.ensureRecalculateSessionMembers();
            await Promise.all([first, second]);

            expect(sess.memberships).toHaveLength(0);
            // And the session emitted once, rather than also emitting a list still containing
            // members who had left.
            expect(onMembershipsChanged).toHaveBeenCalledTimes(1);
            const [oldMemberships, newMemberships] = onMembershipsChanged.mock.calls[0];
            expect(oldMemberships).toHaveLength(2);
            expect(newMemberships).toEqual([]);
        });

        it("serializes a recalculation requested while one is already running", async () => {
            const bob = { ...sessionMembershipTemplate, user_id: "@bob:example.org", device_id: "BBBBBBB" };
            const mockRoom = makeMockRoom([sessionMembershipTemplate, bob]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(2);
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // Same as above, but the second update is requested once the first recalculation has
            // started, so it cannot be coalesced into it and has to be chained after it instead.
            // Both recalculations are stalled so that the newer one is ready to finish first: if
            // they ran in parallel, the older one would land last and reinstate Bob.
            const aliceOnly = sess.memberships.slice(0, 1);
            const bobLeft = Promise.withResolvers<CallMembership[]>();
            const aliceLeft = Promise.withResolvers<CallMembership[]>();
            const membershipsForSlot = vi
                .spyOn(MatrixRTCSession, "sessionMembershipsForSlot")
                .mockReturnValueOnce(bobLeft.promise)
                .mockReturnValueOnce(aliceLeft.promise);
            try {
                const first = sess.ensureRecalculateSessionMembers();
                await flushPromises(); // the first recalculation is now started and stalled
                const second = sess.ensureRecalculateSessionMembers();
                aliceLeft.resolve([]);
                await flushPromises();
                bobLeft.resolve(aliceOnly);
                await Promise.all([first, second]);
            } finally {
                membershipsForSlot.mockRestore();
            }

            expect(sess.memberships).toHaveLength(0);
            expect(onMembershipsChanged).toHaveBeenLastCalledWith(expect.anything(), []);
        });

        // TODO: re-enable this test when expiry is implemented
        it.skip("emits an event at the time a membership event expires", () => {
            vi.useFakeTimers();
            try {
                const membership = Object.assign({}, rtcMembershipTemplate);
                const mockRoom = makeMockRoom([membership]);

                sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
                const membershipObject = sess.memberships[0];

                const onMembershipsChanged = vi.fn();
                sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

                vi.advanceTimersByTime(61 * 1000 * 1000);

                expect(onMembershipsChanged).toHaveBeenCalledWith([membershipObject], []);
                expect(sess?.memberships.length).toEqual(0);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe("slots", () => {
        const openSlotContent: RtcSlotEventContent = { status: "open", application: { type: "m.call" } };
        const closedSlotContent: RtcSlotEventContent = { status: "closed" };
        const closedSlotContentWithApplication: RtcSlotEventContent = {
            status: "closed",
            application: { type: "m.call" },
        };

        it("getRtcSlot/isSlotClosed/isSlotOpen return undefined when no slot event is set for a room", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.getRtcSlot()).toBeUndefined();
            expect(sess.isSlotClosed()).toBeUndefined();
            expect(sess.isSlotOpen()).toBeUndefined();
        });

        it("getRtcSlot returns the raw content and isSlotClosed is false when the slot is open", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, openSlotContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(openSlotContent);
            expect(sess.isSlotClosed()).toBe(false);
            expect(sess.isSlotOpen()).toBe(true);
        });

        it("getRtcSlot returns the raw content and isSlotClosed is true when the slot is closed", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(closedSlotContent);
            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("getRtcSlot returns the raw content and isSlotClosed is true when the slot is closed but application has been kept around", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, closedSlotContentWithApplication, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(closedSlotContentWithApplication);
            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when status is missing (malformed content)", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, {}, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when application.type does not match", () => {
            const mockRoom = makeMockRoom([], false);
            const mismatchedContent: RtcSlotEventContent = {
                status: "open",
                application: { type: "m.not_call" },
            };
            const slotEvent = mockSlotEvent(callSession, mismatchedContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when application is missing", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, { status: "open" }, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("ignores sticky RTC memberships once the slot has been closed", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("slots do not affect legacy state membership", async () => {
            const mockRoom = makeMockRoom([], false);

            // Closed slot
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [sessionMembershipTemplate], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            // Should see members in legacy mode even if slot is closed
            expect(sess.memberships).toHaveLength(1);
        });

        it("ignores sticky RTC memberships when closed even if application has been kept around", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, closedSlotContentWithApplication, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("keeps sticky RTC memberships while the slot is open", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, openSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(1);
        });

        it("recalculates memberships when a call member state event arrives", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(1);

            // The member leaves
            mockRoomState(mockRoom, [{ user_id: sessionMembershipTemplate.user_id }]);
            const roomState = mockRoom.getLiveTimeline().getState(EventTimeline.FORWARDS)!;
            const memberEvent = roomState.getStateEvents(EventType.GroupCallMemberPrefix)[0];
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            mockRoom.emit(RoomStateEvent.Events, memberEvent, roomState, null);
            await membershipRecalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("recalculates memberships when the slot is closed via a room state update", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(1);

            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            mockRoom.emit(RoomStateEvent.Events, slotEvent, {} as any, null);
            await membershipRecalculated;

            expect(sess.memberships).toHaveLength(0);
            expect(sess.isSlotClosed()).toBe(true);
        });
    });

    it("ensureRecalculateSessionMembers still runs after a rejected promise (React Native / Hermes regression)", async () => {
        // Regression test for: .finally() without an argument throws a TypeError on the
        // React Native Promise polyfill used by Hermes, permanently breaking the
        // recalculation chain. The fix uses .then(onFulfilled, onRejected) instead.
        const mockRoom = makeMockRoom([sessionMembershipTemplate]);
        sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
        await sess.initialMembershipCalculated;

        const privateSession = sess as unknown as {
            recalculateSessionMembersPromise: Promise<void>;
            membershipNeedsRecalculation: boolean;
            ensureRecalculateSessionMembers: () => Promise<void>;
        };

        // Inject a rejected promise to simulate what the Hermes TypeError would produce.
        privateSession.recalculateSessionMembersPromise = Promise.reject(new Error("simulated rejection"));
        // Reset the deduplication flag so a new recalculation is scheduled.
        privateSession.membershipNeedsRecalculation = false;

        // Must resolve (not reject) — recalculation runs regardless of prior rejection.
        await expect(privateSession.ensureRecalculateSessionMembers()).resolves.toBeUndefined();
        // Membership list is still usable after the recovery.
        expect(sess.memberships).toBeDefined();
    });
});
