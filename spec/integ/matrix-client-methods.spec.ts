/*
Copyright 2022 - 2023 The Matrix.org Foundation C.I.C.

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

import type HttpBackend from "matrix-mock-request";
import * as utils from "../test-utils/test-utils";
import { type IPublicRoomsChunkRoom, type IStoredClientOpts, MatrixClient } from "../../src/client";
import { MatrixEvent } from "../../src/models/event";
import { Filter, JoinRule, type KnockRoomOpts, MemoryStore, Method, Room } from "../../src/matrix";
import { TestClient } from "../TestClient";
import { type IFilterDefinition } from "../../src/filter";
import { KnownMembership } from "../../src/@types/membership";

describe("MatrixClient", function () {
    const userId = "@alice:localhost";
    const accessToken = "aseukfgwef";
    const idServerDomain = "identity.localhost"; // not a real server
    const identityAccessToken = "woop-i-am-a-secret";
    let client: MatrixClient;
    let httpBackend: HttpBackend;
    let store: MemoryStore;

    const defaultClientOpts: IStoredClientOpts = {
        threadSupport: false,
    };
    const setupTests = (): [MatrixClient, HttpBackend, MemoryStore] => {
        const store = new MemoryStore();

        const testClient = new TestClient(userId, "aliceDevice", accessToken, undefined, {
            store: store,
            identityServer: {
                getAccessToken: () => Promise.resolve(identityAccessToken),
            },
            idBaseUrl: `https://${idServerDomain}`,
        });

        return [testClient.client, testClient.httpBackend, store];
    };

    beforeEach(function () {
        [client, httpBackend, store] = setupTests();
    });

    afterEach(function () {
        httpBackend.verifyNoOutstandingExpectation();
        return httpBackend.stop();
    });

    describe("uploadContent", function () {
        const buf = Buffer.from("hello world");
        const file = buf;
        const opts = {
            type: "text/plain",
            name: "hi.txt",
        };

        it("should upload the file", function () {
            httpBackend
                .when("POST", "/_matrix/media/v3/upload")
                .check(function (req) {
                    expect(req.rawData).toEqual(buf);
                    expect(req.queryParams?.filename).toEqual("hi.txt");
                    expect(req.headers["Authorization"]).toBe("Bearer " + accessToken);
                    expect(req.headers["Content-Type"]).toEqual("text/plain");
                    // @ts-ignore private property
                    expect(req.opts.json).toBeFalsy();
                    // @ts-ignore private property
                    expect(req.opts.timeout).toBe(undefined);
                })
                .respond(200, '{"content_uri": "content"}', true);

            const prom = client.uploadContent(file, opts);

            expect(prom).toBeTruthy();

            const uploads = client.http["uploads"];
            expect(uploads.length).toEqual(1);
            expect(uploads[0].promise).toBe(prom);
            expect(uploads[0].loaded).toEqual(0);

            const prom2 = prom.then(function (response) {
                expect(response.content_uri).toEqual("content");

                const uploads = client.http["uploads"];
                expect(uploads.length).toEqual(0);
            });

            httpBackend.flush("");
            return prom2;
        });

        it("should parse errors into a MatrixError", function () {
            httpBackend
                .when("POST", "/_matrix/media/v3/upload")
                .check(function (req) {
                    expect(req.rawData).toEqual(buf);
                    // @ts-ignore private property
                    expect(req.opts.json).toBeFalsy();
                })
                .respond(400, {
                    errcode: "M_SNAFU",
                    error: "broken",
                });

            const prom = client.uploadContent(file, opts).then(
                function (response) {
                    throw Error("request not failed");
                },
                function (error) {
                    expect(error.httpStatus).toEqual(400);
                    expect(error.errcode).toEqual("M_SNAFU");
                    expect(error.message).toEqual("MatrixError: [400] broken");
                },
            );

            httpBackend.flush("");
            return prom;
        });

        it("should return a promise which can be cancelled", async () => {
            const prom = client.uploadContent(file, opts);

            const uploads = client.http["uploads"];
            expect(uploads.length).toEqual(1);
            expect(uploads[0].promise).toBe(prom);
            expect(uploads[0].loaded).toEqual(0);

            const r = client.cancelUpload(prom);
            expect(r).toBe(true);
            await expect(prom).rejects.toThrow("Aborted");
            expect(client.http["uploads"]).toHaveLength(0);
        });
    });

    describe("mediaConfig", function () {
        it("should get media config on unauthenticated media call", async () => {
            httpBackend.when("GET", "/_matrix/media/v3/config").respond(200, '{"m.upload.size": 50000000}', true);

            const prom = client.getMediaConfig();

            httpBackend.flushAllExpected();

            expect((await prom)["m.upload.size"]).toEqual(50000000);
        });

        it("should get media config on authenticated media call", async () => {
            httpBackend
                .when("GET", "/_matrix/client/v1/media/config")
                .respond(200, '{"m.upload.size": 50000000}', true);

            const prom = client.getMediaConfig(true);

            httpBackend.flushAllExpected();

            expect((await prom)["m.upload.size"]).toEqual(50000000);
        });
    });

    describe("joinRoom", function () {
        it("should no-op given the ID of a room you've already joined", async () => {
            const roomId = "!foo:bar";
            const room = new Room(roomId, client, userId);
            client.fetchRoomEvent = () =>
                Promise.resolve({
                    type: "test",
                    content: {},
                });
            room.addLiveEvents(
                [
                    utils.mkMembership({
                        user: userId,
                        room: roomId,
                        mship: KnownMembership.Join,
                        event: true,
                    }),
                ],
                { addToState: true },
            );
            httpBackend.verifyNoOutstandingRequests();
            store.storeRoom(room);

            const joinPromise = client.joinRoom(roomId);
            httpBackend.verifyNoOutstandingRequests();
            expect(await joinPromise).toBe(room);
        });

        it("should no-op given the alias of a room you've already joined", async () => {
            const roomId = "!roomId:server";
            const roomAlias = "#my-fancy-room:server";
            const room = new Room(roomId, client, userId);
            room.addLiveEvents(
                [
                    utils.mkMembership({
                        user: userId,
                        room: roomId,
                        mship: KnownMembership.Join,
                        event: true,
                    }),
                ],
                { addToState: true },
            );
            store.storeRoom(room);

            // The method makes a request to resolve the alias
            httpBackend.when("POST", "/join/" + encodeURIComponent(roomAlias)).respond(200, { room_id: roomId });

            const joinPromise = client.joinRoom(roomAlias);
            await httpBackend.flushAllExpected();
            expect(await joinPromise).toBe(room);
        });

        it("should send request to inviteSignUrl if specified", async () => {
            const roomId = "!roomId:server";
            const inviteSignUrl = "https://id.server/sign/this/for/me";
            const viaServers = ["a", "b", "c"];
            const signature = {
                sender: "sender",
                mxid: "@sender:foo",
                token: "token",
                signatures: {},
            };

            httpBackend
                .when("POST", inviteSignUrl)
                .check((request) => {
                    expect(request.queryParams?.mxid).toEqual(client.getUserId());
                })
                .respond(200, signature);
            httpBackend
                .when("POST", "/join/" + encodeURIComponent(roomId))
                .check((request) => {
                    expect(request.data.third_party_signed).toEqual(signature);
                })
                .respond(200, { room_id: roomId });

            const prom = client.joinRoom(roomId, {
                inviteSignUrl,
                viaServers,
            });
            await httpBackend.flushAllExpected();
            expect((await prom).roomId).toBe(roomId);
        });
    });

    describe("invite", function () {
        it("should send request to /invite", async () => {
            const roomId = "!roomId:server";
            const userId = "@user:server";

            httpBackend
                .when("POST", `/rooms/${encodeURIComponent(roomId)}/invite`)
                .check((request) => {
                    expect(request.data).toEqual({ user_id: userId });
                })
                .respond(200, {});

            const prom = client.invite(roomId, userId);
            await httpBackend.flushAllExpected();
            await prom;
            httpBackend.verifyNoOutstandingExpectation();
        });

        it("accepts a stringy reason argument", async () => {
            const roomId = "!roomId:server";
            const userId = "@user:server";

            httpBackend
                .when("POST", `/rooms/${encodeURIComponent(roomId)}/invite`)
                .check((request) => {
                    expect(request.data).toEqual({ user_id: userId, reason: "testreason" });
                })
                .respond(200, {});

            const prom = client.invite(roomId, userId, "testreason");
            await httpBackend.flushAllExpected();
            await prom;
            httpBackend.verifyNoOutstandingExpectation();
        });

        it("accepts an options object with a reason", async () => {
            const roomId = "!roomId:server";
            const userId = "@user:server";

            httpBackend
                .when("POST", `/rooms/${encodeURIComponent(roomId)}/invite`)
                .check((request) => {
                    expect(request.data).toEqual({ user_id: userId, reason: "testreason" });
                })
                .respond(200, {});

            const prom = client.invite(roomId, userId, { reason: "testreason" });
            await httpBackend.flushAllExpected();
            await prom;
            httpBackend.verifyNoOutstandingExpectation();
        });
    });

    describe("knockRoom", function () {
        const roomId = "!some-room-id:example.org";
        const reason = "some reason";
        const viaServers = "example.com";

        type TestCase = [string, KnockRoomOpts];
        const testCases: TestCase[] = [
            ["should knock a room", {}],
            ["should knock a room for a reason", { reason }],
            ["should knock a room via given servers", { viaServers }],
            ["should knock a room for a reason via given servers", { reason, viaServers }],
        ];

        it.each(testCases)("%s", async (_, opts) => {
            httpBackend
                .when("POST", "/knock/" + encodeURIComponent(roomId))
                .check((request) => {
                    expect(request.data).toEqual({ reason: opts.reason });
                    expect(request.queryParams).toEqual({ server_name: opts.viaServers, via: opts.viaServers });
                })
                .respond(200, { room_id: roomId });

            const prom = client.knockRoom(roomId, opts);
            await httpBackend.flushAllExpected();
            expect((await prom).room_id).toBe(roomId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should no-op if you've already knocked a room", function () {
            const room = new Room(roomId, client, userId);

            client.fetchRoomEvent = () =>
                Promise.resolve({
                    type: "test",
                    content: {},
                });

            room.addLiveEvents(
                [
                    utils.mkMembership({
                        user: userId,
                        room: roomId,
                        mship: KnownMembership.Knock,
                        event: true,
                    }),
                ],
                { addToState: true },
            );

            httpBackend.verifyNoOutstandingRequests();
            store.storeRoom(room);
            client.knockRoom(roomId);
            httpBackend.verifyNoOutstandingRequests();
        });

        describe("errors", function () {
            type TestCase = [number, { errcode: string; error?: string }, string];
            const testCases: TestCase[] = [
                [
                    403,
                    { errcode: "M_FORBIDDEN", error: "You don't have permission to knock" },
                    "MatrixError: [403] You don't have permission to knock",
                ],
                [500, { errcode: "INTERNAL_SERVER_ERROR" }, "MatrixError: [500] Unknown message"],
            ];

            it.each(testCases)("should handle %s error", async (code, { errcode, error }, snapshot) => {
                httpBackend.when("POST", "/knock/" + encodeURIComponent(roomId)).respond(code, { errcode, error });

                const prom = client.knockRoom(roomId);
                await Promise.all([httpBackend.flushAllExpected(), expect(prom).rejects.toThrow(snapshot)]);
            });
        });
    });

    describe("getFilter", function () {
        const filterId = "f1lt3r1d";

        it("should return a filter from the store if allowCached", async () => {
            const filter = Filter.fromJson(userId, filterId, {
                event_format: "client",
            });
            store.storeFilter(filter);
            const gotFilter = await client.getFilter(userId, filterId, true);
            expect(gotFilter).toEqual(filter);
            httpBackend.verifyNoOutstandingRequests();
        });

        it("should do an HTTP request if !allowCached even if one exists", async () => {
            const httpFilterDefinition = {
                event_format: "federation",
            };

            httpBackend
                .when("GET", "/user/" + encodeURIComponent(userId) + "/filter/" + filterId)
                .respond(200, httpFilterDefinition);

            const storeFilter = Filter.fromJson(userId, filterId, {
                event_format: "client",
            });
            store.storeFilter(storeFilter);
            const [gotFilter] = await Promise.all([client.getFilter(userId, filterId, false), httpBackend.flush("")]);
            expect(gotFilter.getDefinition()).toEqual(httpFilterDefinition);
        });

        it("should do an HTTP request if nothing is in the cache and then store it", async () => {
            const httpFilterDefinition = {
                event_format: "federation",
            };
            expect(store.getFilter(userId, filterId)).toBe(null);

            httpBackend
                .when("GET", "/user/" + encodeURIComponent(userId) + "/filter/" + filterId)
                .respond(200, httpFilterDefinition);
            const [gotFilter] = await Promise.all([client.getFilter(userId, filterId, true), httpBackend.flush("")]);
            expect(gotFilter.getDefinition()).toEqual(httpFilterDefinition);
            expect(store.getFilter(userId, filterId)).toBeTruthy();
        });
    });

    describe("createFilter", function () {
        const filterId = "f1llllllerid";

        it("should do an HTTP request and then store the filter", async () => {
            expect(store.getFilter(userId, filterId)).toBe(null);

            const filterDefinition = {
                event_format: "client" as IFilterDefinition["event_format"],
            };

            httpBackend
                .when("POST", "/user/" + encodeURIComponent(userId) + "/filter")
                .check(function (req) {
                    expect(req.data).toEqual(filterDefinition);
                })
                .respond(200, {
                    filter_id: filterId,
                });

            const [gotFilter] = await Promise.all([client.createFilter(filterDefinition), httpBackend.flush("")]);
            expect(gotFilter.getDefinition()).toEqual(filterDefinition);
            expect(store.getFilter(userId, filterId)).toEqual(gotFilter);
        });
    });

    describe("partitionThreadedEvents", function () {
        let room: Room;
        beforeEach(() => {
            room = new Room("!STrMRsukXHtqQdSeHa:matrix.org", client, userId);
        });

        it("returns empty arrays when given an empty arrays", function () {
            const events: MatrixEvent[] = [];
            const [timeline, threaded] = room.partitionThreadedEvents(events);
            expect(timeline).toEqual([]);
            expect(threaded).toEqual([]);
        });

        it("should not copy pre-thread in-timeline vote events onto both timelines", function () {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const eventPollResponseReference = buildEventPollResponseReference();
            const eventPollStartThreadRoot = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(eventPollStartThreadRoot);

            const events = [eventPollStartThreadRoot, eventMessageInThread, eventPollResponseReference];
            // Vote has no threadId yet
            // @ts-ignore private property
            expect(eventPollResponseReference.threadId).toBeFalsy();

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([
                // The message that was sent in a thread is missing
                eventPollStartThreadRoot,
                eventPollResponseReference,
            ]);

            // The vote event has been copied into the thread
            const eventRefWithThreadId = withThreadId(eventPollResponseReference, eventPollStartThreadRoot.getId()!);
            expect(eventRefWithThreadId.threadRootId).toBeTruthy();

            expect(threaded).toEqual([eventPollStartThreadRoot, eventMessageInThread]);
        });

        it("should not copy pre-thread in-timeline reactions onto both timelines", function () {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const eventPollStartThreadRoot = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(eventPollStartThreadRoot);
            const eventReaction = buildEventReaction(eventPollStartThreadRoot);

            const events = [eventPollStartThreadRoot, eventMessageInThread, eventReaction];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([eventPollStartThreadRoot, eventReaction]);

            expect(threaded).toEqual([eventPollStartThreadRoot, eventMessageInThread]);
        });

        it("should not copy post-thread in-timeline vote events onto both timelines", function () {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const eventPollResponseReference = buildEventPollResponseReference();
            const eventPollStartThreadRoot = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(eventPollStartThreadRoot);

            const events = [eventPollStartThreadRoot, eventPollResponseReference, eventMessageInThread];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([eventPollStartThreadRoot, eventPollResponseReference]);

            expect(threaded).toEqual([eventPollStartThreadRoot, eventMessageInThread]);
        });

        it("should not copy post-thread in-timeline reactions onto both timelines", function () {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const eventPollStartThreadRoot = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(eventPollStartThreadRoot);
            const eventReaction = buildEventReaction(eventPollStartThreadRoot);

            const events = [eventPollStartThreadRoot, eventMessageInThread, eventReaction];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([eventPollStartThreadRoot, eventReaction]);

            expect(threaded).toEqual([eventPollStartThreadRoot, eventMessageInThread]);
        });

        it("sends room state events to the main timeline only", function () {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };
            // This is based on recording the events in a real room:

            const eventPollStartThreadRoot = buildEventPollStartThreadRoot();
            const eventPollResponseReference = buildEventPollResponseReference();
            const eventMessageInThread = buildEventMessageInThread(eventPollStartThreadRoot);
            const eventRoomName = buildEventRoomName();
            const eventEncryption = buildEventEncryption();
            const eventGuestAccess = buildEventGuestAccess();
            const eventHistoryVisibility = buildEventHistoryVisibility();
            const eventJoinRules = buildEventJoinRules();
            const eventPowerLevels = buildEventPowerLevels();
            const eventMember = buildEventMember();
            const eventCreate = buildEventCreate();

            const events = [
                eventPollStartThreadRoot,
                eventPollResponseReference,
                eventMessageInThread,
                eventRoomName,
                eventEncryption,
                eventGuestAccess,
                eventHistoryVisibility,
                eventJoinRules,
                eventPowerLevels,
                eventMember,
                eventCreate,
            ];
            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([
                // The message that was sent in a thread is missing
                eventPollStartThreadRoot,
                eventPollResponseReference,
                eventRoomName,
                eventEncryption,
                eventGuestAccess,
                eventHistoryVisibility,
                eventJoinRules,
                eventPowerLevels,
                eventMember,
                eventCreate,
            ]);

            // Thread should contain only stuff that happened in the thread - no room state events
            expect(threaded).toEqual([eventPollStartThreadRoot, eventMessageInThread]);
        });

        it("sends redactions of reactions to thread responses to thread timeline only", () => {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const threadRootEvent = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(threadRootEvent);
            const threadedReaction = buildEventReaction(eventMessageInThread);
            const threadedReactionRedaction = buildEventRedaction(threadedReaction);

            const events = [threadRootEvent, eventMessageInThread, threadedReaction, threadedReactionRedaction];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([threadRootEvent]);

            expect(threaded).toEqual([
                threadRootEvent,
                eventMessageInThread,
                threadedReaction,
                threadedReactionRedaction,
            ]);
        });

        it("sends reply to reply to thread root outside of thread to main timeline only", () => {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const threadRootEvent = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(threadRootEvent);
            const directReplyToThreadRoot = buildEventReply(threadRootEvent);
            const replyToReply = buildEventReply(directReplyToThreadRoot);

            const events = [threadRootEvent, eventMessageInThread, directReplyToThreadRoot, replyToReply];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([threadRootEvent, directReplyToThreadRoot, replyToReply]);

            expect(threaded).toEqual([threadRootEvent, eventMessageInThread]);
        });

        it("sends reply to thread responses to main timeline only", () => {
            // @ts-ignore setting private property
            client.clientOpts = {
                ...defaultClientOpts,
                threadSupport: true,
            };

            const threadRootEvent = buildEventPollStartThreadRoot();
            const eventMessageInThread = buildEventMessageInThread(threadRootEvent);
            const replyToThreadResponse = buildEventReply(eventMessageInThread);

            const events = [threadRootEvent, eventMessageInThread, replyToThreadResponse];

            const [timeline, threaded] = room.partitionThreadedEvents(events);

            expect(timeline).toEqual([threadRootEvent]);

            expect(threaded).toEqual([threadRootEvent, eventMessageInThread, replyToThreadResponse]);
        });
    });

    describe("getPushers", () => {
        it("should hit the expected API endpoint", async () => {
            const response = {
                pushers: [],
            };

            const prom = client.getPushers();
            httpBackend.when("GET", "/_matrix/client/versions").respond(200, {});
            httpBackend.when("GET", "/pushers").respond(200, response);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("getDevices", () => {
        it("should hit the expected API endpoint", async () => {
            const response = {
                devices: [],
            };

            const prom = client.getDevices();
            httpBackend.when("GET", "/devices").respond(200, response);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("getDevice", () => {
        it("should hit the expected API endpoint", async () => {
            const response = {
                device_id: "DEADBEEF",
                display_name: "NotAPhone",
                last_seen_ip: "127.0.0.1",
                last_seen_ts: 1,
            };

            const prom = client.getDevice("DEADBEEF");
            httpBackend.when("GET", "/devices/DEADBEEF").respond(200, response);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("getThreePids", () => {
        it("should hit the expected API endpoint", async () => {
            const response = {
                threepids: [],
            };

            const prom = client.getThreePids();
            httpBackend.when("GET", "/account/3pid").respond(200, response);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("deleteAlias", () => {
        it("should hit the expected API endpoint", async () => {
            const response = {};
            const prom = client.deleteAlias("#foo:bar");
            httpBackend.when("DELETE", "/directory/room/" + encodeURIComponent("#foo:bar")).respond(200, response);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("createRoom", () => {
        it("should populate id_access_token on 3pid invites", async () => {
            const targetEmail = "gerald@example.org";
            const response = {
                room_id: "!room:localhost",
            };
            const input = {
                invite_3pid: [
                    {
                        // we intentionally exclude the access token here, so it can be populated for us
                        id_server: idServerDomain,
                        medium: "email",
                        address: targetEmail,
                    },
                ],
            };

            httpBackend
                .when("POST", "/createRoom")
                .check((req) => {
                    expect(req.data).toMatchObject({
                        invite_3pid: expect.arrayContaining([
                            {
                                ...input.invite_3pid[0],
                                id_access_token: identityAccessToken,
                            },
                        ]),
                    });
                    expect(req.data.invite_3pid.length).toBe(1);
                })
                .respond(200, response);

            const prom = client.createRoom(input);
            await httpBackend.flush("");
            expect(await prom).toStrictEqual(response);
        });
    });

    describe("logout", () => {
        it("should abort pending requests when called with stopClient=true", async () => {
            httpBackend.when("POST", "/logout").respond(200, {});
            const fn = vi.fn();
            client.http.request(Method.Get, "/test").catch(fn);
            client.logout(true);
            await httpBackend.flush(undefined);
            expect(fn).toHaveBeenCalled();
        });
    });

    describe("forget", () => {
        it("should remove from store by default", async () => {
            const room = new Room("!roomId:server", client, userId);
            client.store.storeRoom(room);
            expect(client.store.getRooms()).toContain(room);

            httpBackend.when("POST", "/forget").respond(200, {});
            await Promise.all([client.forget(room.roomId), httpBackend.flushAllExpected()]);
            expect(client.store.getRooms()).not.toContain(room);
        });
    });

    describe("getCapabilities", () => {
        it("should return cached capabilities if present", async () => {
            const capsObject = {
                "m.change_password": false,
            };

            httpBackend!.when("GET", "/versions").respond(200, {});
            httpBackend!.when("GET", "/pushrules").respond(200, {});
            httpBackend!.when("POST", "/filter").respond(200, { filter_id: "a filter id" });
            httpBackend.when("GET", "/capabilities").respond(200, {
                capabilities: capsObject,
            });

            client.startClient();
            await httpBackend!.flushAllExpected();

            expect(await client.getCapabilities()).toEqual(capsObject);
        });

        it("should fetch capabilities if cache not present", async () => {
            const capsObject = {
                "m.change_password": false,
            };

            httpBackend.when("GET", "/capabilities").respond(200, {
                capabilities: capsObject,
            });

            const capsPromise = client.getCapabilities();
            await httpBackend!.flushAllExpected();

            expect(await capsPromise).toEqual(capsObject);
        });
    });

    describe("publicRooms", () => {
        // eslint-disable-next-line @vitest/expect-expect
        it("should use GET request if no server or filter is specified", () => {
            httpBackend.when("GET", "/publicRooms").respond(200, {});
            client.publicRooms({});
            return httpBackend.flushAllExpected();
        });

        it("should use GET request if only server is specified", () => {
            httpBackend
                .when("GET", "/publicRooms")
                .check((request) => {
                    expect(request.queryParams?.server).toBe("server1");
                })
                .respond(200, {});
            client.publicRooms({ server: "server1" });
            return httpBackend.flushAllExpected();
        });

        it("should use POST request if filter is specified", () => {
            httpBackend
                .when("POST", "/publicRooms")
                .check((request) => {
                    expect(request.data.filter.generic_search_term).toBe("foobar");
                })
                .respond(200, {});
            client.publicRooms({ filter: { generic_search_term: "foobar" } });
            return httpBackend.flushAllExpected();
        });

        it("should return knock_restricted rooms", async () => {
            const room: IPublicRoomsChunkRoom = {
                room_id: "!room:example.org",
                world_readable: false,
                guest_can_join: false,
                num_joined_members: 1,
                join_rule: JoinRule.KnockRestricted,
            };
            httpBackend.when("GET", "/publicRooms").respond(200, { chunk: [room] });

            const [res] = await Promise.all([client.publicRooms({}), httpBackend.flushAllExpected()]);
            expect(res.chunk[0].join_rule).toBe(JoinRule.KnockRestricted);
        });
    });

    describe("login", () => {
        it("should persist values to the client opts", async () => {
            const token = "!token&";
            const userId = "@m:t";

            httpBackend.when("POST", "/login").respond(200, {
                access_token: token,
                user_id: userId,
            });
            const prom = client.login("fake.login", {});
            await httpBackend.flushAllExpected();
            const resp = await prom;
            expect(resp.access_token).toBe(token);
            expect(resp.user_id).toBe(userId);
            expect(client.getUserId()).toBe(userId);
            expect(client.http.opts.accessToken).toBe(token);
        });
    });

    describe("setPowerLevel", () => {
        it.each([
            {
                userId: "alice@localhost",
                powerLevel: 100,
                expectation: {
                    "alice@localhost": 100,
                },
            },
            {
                userId: ["alice@localhost", "bob@localhost"],
                powerLevel: 100,
                expectation: {
                    "alice@localhost": 100,
                    "bob@localhost": 100,
                },
            },
            {
                userId: "alice@localhost",
                powerLevel: undefined,
                expectation: {},
            },
        ])("should modify power levels of $userId correctly", async ({ userId, powerLevel, expectation }) => {
            httpBackend.when("GET", "/state/m.room.power_levels/").respond(200, {
                users: {
                    "alice@localhost": 50,
                },
            });

            httpBackend
                .when("PUT", "/state/m.room.power_levels")
                .check((req) => {
                    expect(req.data.users).toStrictEqual(expectation);
                })
                .respond(200, {});

            const prom = client.setPowerLevel("!room_id:server", userId, powerLevel);
            await httpBackend.flushAllExpected();
            await prom;
        });

        it("should use power level from room state if available", async () => {
            client.clientRunning = true;
            client.isInitialSyncComplete = () => true;
            const room = new Room("!room_id:server", client, client.getUserId()!);
            room.currentState.events.set("m.room.power_levels", new Map());
            room.currentState.events.get("m.room.power_levels")!.set(
                "",
                new MatrixEvent({
                    type: "m.room.power_levels",
                    state_key: "",
                    content: {
                        users: {
                            "@bob:localhost": 50,
                        },
                    },
                }),
            );
            client.getRoom = () => room;

            httpBackend
                .when("PUT", "/state/m.room.power_levels")
                .check((req) => {
                    expect(req.data).toStrictEqual({
                        users: {
                            "@bob:localhost": 50,
                            [userId]: 42,
                        },
                    });
                })
                .respond(200, {});

            const prom = client.setPowerLevel("!room_id:server", userId, 42);
            await httpBackend.flushAllExpected();
            await prom;
        });

        it("should throw error if state API errors", async () => {
            httpBackend.when("GET", "/state/m.room.power_levels/").respond(500, {
                errcode: "ERR_DERP",
            });

            const prom = client.setPowerLevel("!room_id:server", userId, 42);
            await Promise.all([
                expect(prom).rejects.toMatchInlineSnapshot(`[ERR_DERP: MatrixError: [500] Unknown message]`),
                httpBackend.flushAllExpected(),
            ]);
        });

        it("should not throw error if /state/ API returns M_NOT_FOUND", async () => {
            httpBackend.when("GET", "/state/m.room.power_levels/").respond(404, {
                errcode: "M_NOT_FOUND",
            });

            httpBackend
                .when("PUT", "/state/m.room.power_levels")
                .check((req) => {
                    expect(req.data).toStrictEqual({
                        users: {
                            [userId]: 42,
                        },
                    });
                })
                .respond(200, {});

            const prom = client.setPowerLevel("!room_id:server", userId, 42);
            await httpBackend.flushAllExpected();
            await prom;
        });
    });

    describe("sendTyping", () => {
        // eslint-disable-next-line @vitest/expect-expect
        it("should bail early for guests", async () => {
            client.setGuest(true);
            await client.sendTyping("!room:server", true, 100);
        });

        it("should call /typing API", async () => {
            client.setGuest(false);
            httpBackend
                .when("PUT", "/rooms/!room%3Aserver/typing/" + encodeURIComponent(client.getSafeUserId()))
                .check((req) => {
                    expect(req.data).toEqual({
                        typing: true,
                        timeout: 100,
                    });
                })
                .respond(200, {});
            await Promise.all([client.sendTyping("!room:server", true, 100), httpBackend.flushAllExpected()]);
        });
    });

    describe("searchUserDirectory", () => {
        it("should call /user_directory/search API", async () => {
            httpBackend
                .when("POST", "/user_directory/search")
                .check((req) => {
                    expect(req.data).toEqual({
                        search_term: "This is my query",
                    });
                })
                .respond(200, {});
            await Promise.all([
                client.searchUserDirectory({ term: "This is my query" }),
                httpBackend.flushAllExpected(),
            ]);
        });
    });

    describe("getFallbackAuthUrl", () => {
        it("should return fallback url", () => {
            expect(client.getFallbackAuthUrl("loginType", "authSessionId")).toMatchInlineSnapshot(
                `"http://alice.localhost.test.server/_matrix/client/v3/auth/loginType/fallback/web?session=authSessionId"`,
            );
        });
    });

    describe("getDomain", () => {
        it("should return null if no userId is set", () => {
            const client = new MatrixClient({ baseUrl: "http://localhost" });
            expect(client.getDomain()).toBeNull();
        });

        it("should return the domain of the userId", () => {
            expect(client.getDomain()).toBe("localhost");
        });
    });
});

function withThreadId(event: MatrixEvent, newThreadId: string): MatrixEvent {
    const ret = new MatrixEvent(JSON.parse(JSON.stringify(event.event)));
    ret.setThreadId(newThreadId);
    return ret;
}

const buildEventMessageInThread = (root: MatrixEvent) =>
    new MatrixEvent({
        content: {
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": "ENCRYPTEDSTUFF",
            "device_id": "XISFUZSKHH",
            "m.relates_to": {
                "event_id": root.getId(),
                "m.in_reply_to": {
                    event_id: root.getId()!,
                },
                "rel_type": "m.thread",
            },
            "sender_key": "i3N3CtG/CD2bGB8rA9fW6adLYSDvlUhf2iuU73L65Vg",
            "session_id": "Ja11R/KG6ua0wdk8zAzognrxjio1Gm/RK2Gn6lFL804",
        },
        event_id: "$W4chKIGYowtBblVLkRimeIg8TcdjETnxhDPGfi6NpDg",
        origin_server_ts: 1643815466378,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        type: "m.room.encrypted",
        unsigned: { age: 80098509 },
    });

const buildEventPollResponseReference = () =>
    new MatrixEvent({
        content: {
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": "ENCRYPTEDSTUFF",
            "device_id": "XISFUZSKHH",
            "m.relates_to": {
                event_id: "$VLS2ojbPmxb6x8ECetn45hmND6cRDcjgv-j-to9m7Vo",
                rel_type: "m.reference",
            },
            "sender_key": "i3N3CtG/CD2bGB8rA9fW6adLYSDvlUhf2iuU73L65Vg",
            "session_id": "Ja11R/KG6ua0wdk8zAzognrxjio1Gm/RK2Gn6lFL804",
        },
        event_id: "$91JvpezvsF0cKgav3g8W-uEVS4WkDHgxbJZvL3uMR1g",
        origin_server_ts: 1643815458650,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        type: "m.room.encrypted",
        unsigned: { age: 80106237 },
    });

const buildEventReaction = (event: MatrixEvent) =>
    new MatrixEvent({
        content: {
            "m.relates_to": {
                event_id: event.getId(),
                key: "🤗",
                rel_type: "m.annotation",
            },
        },
        origin_server_ts: 1643977249238,
        sender: "@andybalaam-test1:matrix.org",
        type: "m.reaction",
        unsigned: {
            age: 22598,
            transaction_id: "m1643977249073.16",
        },
        event_id: "$86B2b-x3LgE4DlV4y24b7UHnt72LIA3rzjvMysTtAfA",
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
    });

const buildEventRedaction = (event: MatrixEvent) =>
    new MatrixEvent({
        content: {},
        origin_server_ts: 1643977249239,
        sender: "@andybalaam-test1:matrix.org",
        redacts: event.getId(),
        type: "m.room.redaction",
        unsigned: {
            age: 22597,
            transaction_id: "m1643977249073.17",
        },
        event_id: "$86B2b-x3LgE4DlV4y24b7UHnt72LIA3rzjvMysTtAfB",
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
    });

const buildEventPollStartThreadRoot = () =>
    new MatrixEvent({
        content: {
            algorithm: "m.megolm.v1.aes-sha2",
            ciphertext: "ENCRYPTEDSTUFF",
            device_id: "XISFUZSKHH",
            sender_key: "i3N3CtG/CD2bGB8rA9fW6adLYSDvlUhf2iuU73L65Vg",
            session_id: "Ja11R/KG6ua0wdk8zAzognrxjio1Gm/RK2Gn6lFL804",
        },
        event_id: "$VLS2ojbPmxb6x8ECetn45hmND6cRDcjgv-j-to9m7Vo",
        origin_server_ts: 1643815456240,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        type: "m.room.encrypted",
        unsigned: { age: 80108647 },
    });

const buildEventReply = (target: MatrixEvent) =>
    new MatrixEvent({
        content: {
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": "ENCRYPTEDSTUFF",
            "device_id": "XISFUZSKHH",
            "m.relates_to": {
                "m.in_reply_to": {
                    event_id: target.getId()!,
                },
            },
            "sender_key": "i3N3CtG/CD2bGB8rA9fW6adLYSDvlUhf2iuU73L65Vg",
            "session_id": "Ja11R/KG6ua0wdk8zAzognrxjio1Gm/RK2Gn6lFL804",
        },
        event_id: target.getId()! + Math.random(),
        origin_server_ts: 1643815466378,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        type: "m.room.encrypted",
        unsigned: { age: 80098509 },
    });

const buildEventRoomName = () =>
    new MatrixEvent({
        content: {
            name: "1 poll, 1 vote, 1 thread",
        },
        event_id: "$QAdyNJtKnl1j7or2yMycbOCvb6bCgvHs5lg3ZMd5xWk",
        origin_server_ts: 1643815441638,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.name",
        unsigned: { age: 80123249 },
    });

const buildEventEncryption = () =>
    new MatrixEvent({
        content: {
            algorithm: "m.megolm.v1.aes-sha2",
        },
        event_id: "$1hGykogKQkXbHw8bVuyE3BjHnFBEJBcUWnakd0ck2K0",
        origin_server_ts: 1643815441504,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.encryption",
        unsigned: { age: 80123383 },
    });

const buildEventGuestAccess = () =>
    new MatrixEvent({
        content: {
            guest_access: "can_join",
        },
        event_id: "$4_2n-H6K9-0nPbnjjtIue2SU44tGJsnuTmi6UuSrh-U",
        origin_server_ts: 1643815441414,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.guest_access",
        unsigned: { age: 80123473 },
    });

const buildEventHistoryVisibility = () =>
    new MatrixEvent({
        content: {
            history_visibility: "shared",
        },
        event_id: "$W6kp44CTnvciOiHSPyhp8dh4n2v1_9kclUPddeaQj0E",
        origin_server_ts: 1643815441331,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.history_visibility",
        unsigned: { age: 80123556 },
    });

const buildEventJoinRules = () =>
    new MatrixEvent({
        content: {
            join_rule: KnownMembership.Invite,
        },
        event_id: "$6JDDeDp7fEc0F6YnTWMruNcKWFltR3e9wk7wWDDJrAU",
        origin_server_ts: 1643815441191,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.join_rules",
        unsigned: { age: 80123696 },
    });

const buildEventPowerLevels = () =>
    new MatrixEvent({
        content: {
            ban: 50,
            events: {
                "m.room.avatar": 50,
                "m.room.canonical_alias": 50,
                "m.room.encryption": 100,
                "m.room.history_visibility": 100,
                "m.room.name": 50,
                "m.room.power_levels": 100,
                "m.room.server_acl": 100,
                "m.room.tombstone": 100,
            },
            events_default: 0,
            historical: 100,
            invite: 0,
            kick: 50,
            redact: 50,
            state_default: 50,
            users: {
                "@andybalaam-test1:matrix.org": 100,
            },
            users_default: 0,
        },
        event_id: "$XZY2YgQhXskpc7gmJJG3S0VmS9_QjjCUVeeFTfgfC2E",
        origin_server_ts: 1643815440782,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.power_levels",
        unsigned: { age: 80124105 },
    });

const buildEventMember = () =>
    new MatrixEvent({
        content: {
            avatar_url: "mxc://matrix.org/aNtbVcFfwotudypZcHsIcPOc",
            displayname: "andybalaam-test1",
            membership: KnownMembership.Join,
        },
        event_id: "$Ex5eVmMs_ti784mo8bgddynbwLvy6231lCycJr7Cl9M",
        origin_server_ts: 1643815439608,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "@andybalaam-test1:matrix.org",
        type: "m.room.member",
        unsigned: { age: 80125279 },
    });

const buildEventCreate = () =>
    new MatrixEvent({
        content: {
            room_version: "6",
        },
        event_id: "$e7j2Gt37k5NPwB6lz2N3V9lO5pUdNK8Ai7i2FPEK-oI",
        origin_server_ts: 1643815438782,
        room_id: "!STrMRsukXHtqQdSeHa:matrix.org",
        sender: "@andybalaam-test1:matrix.org",
        state_key: "",
        type: "m.room.create",
        unsigned: { age: 80126105 },
    });
