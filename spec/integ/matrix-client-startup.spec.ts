/*
Copyright 2026 IXO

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

// Start-up request order of `startClient`: which requests run at the same time, what the first
// /sync waits for, what processing waits for, and how a remembered filter id is used and recovered.

import {
    ClientEvent,
    createClient,
    Filter,
    type IFilterDefinition,
    type MatrixClient,
    MemoryStore,
    SyncState,
    THREAD_RELATION_TYPE,
} from "../../src";
import { Thread, FeatureSupport } from "../../src/models/thread";
import { type ISavedSync } from "../../src/store";

const USER_ID = "@alice:localhost";
const FILTER_NAME = `FILTER_SYNC_${USER_ID}`;
const VERSIONS = { versions: ["v1.4"], unstable_features: {} };
const PUSH_RULES = { global: { override: [], content: [], room: [], sender: [], underride: [] } };

interface FakeRequest {
    method: string;
    path: string;
    query: URLSearchParams;
    body: any;
    respond(status: number, body: object): void;
    taken?: boolean;
}

/** A homeserver whose every response the test gives by hand, in any order. */
function fakeServer() {
    const requests: FakeRequest[] = [];
    const fetchFn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        return new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
            requests.push({
                method: init?.method ?? "GET",
                path: url.pathname.replace(/^\/_matrix\/client/, ""),
                query: url.searchParams,
                body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
                respond: (status, body) =>
                    resolve(
                        new Response(JSON.stringify(body), {
                            status,
                            headers: { "Content-Type": "application/json" },
                        }),
                    ),
            });
        });
    };
    /** The next request (not yet taken) matching `method` and `path`, waiting for it to be sent. */
    const next = async (method: string, path: string | RegExp): Promise<FakeRequest> => {
        for (let i = 0; i < 500; i++) {
            const r = requests.find(
                (x) =>
                    !x.taken && x.method === method && (typeof path === "string" ? x.path === path : path.test(x.path)),
            );
            if (r) {
                r.taken = true;
                return r;
            }
            await new Promise((res) => setTimeout(res, 1));
        }
        throw new Error(
            `${method} ${path} was not sent; sent: ${requests.map((r) => r.method + " " + r.path).join(", ")}`,
        );
    };
    const sent = (method: string, path: string | RegExp): FakeRequest[] =>
        requests.filter((x) => x.method === method && (typeof path === "string" ? x.path === path : path.test(x.path)));
    return { requests, fetchFn, next, sent };
}

/** A store that has a saved sync, as an IndexedDBStore has on a warm start. */
class SavedSyncStore extends MemoryStore {
    public constructor(
        localStorage: Storage,
        private readonly saved: ISavedSync,
    ) {
        super({ localStorage });
    }
    public getSavedSync(): Promise<ISavedSync | null> {
        return Promise.resolve(this.saved);
    }
    public getSavedSyncToken(): Promise<string | null> {
        return Promise.resolve(this.saved.nextBatch);
    }
}

function mapStorage(): Storage {
    const m = new Map<string, string>();
    return {
        getItem: (k) => m.get(k) ?? null,
        setItem: (k, v) => void m.set(k, String(v)),
        removeItem: (k) => void m.delete(k),
        clear: () => m.clear(),
        key: (i) => [...m.keys()][i] ?? null,
        get length() {
            return m.size;
        },
    };
}

function makeFilter(definition: IFilterDefinition): Filter {
    const f = new Filter(USER_ID);
    f.setDefinition(definition);
    return f;
}

const ROOM_ID = "!room:localhost";
const syncResponse = (nextBatch: string, body = "hello") => ({
    next_batch: nextBatch,
    rooms: {
        join: {
            [ROOM_ID]: {
                timeline: {
                    events: [
                        {
                            type: "m.room.message",
                            event_id: `$${nextBatch}`,
                            sender: "@bob:localhost",
                            origin_server_ts: 1,
                            content: { msgtype: "m.text", body },
                        },
                    ],
                    prev_batch: "p0",
                    limited: false,
                },
                state: { events: [] },
            },
        },
    },
});

describe("MatrixClient start-up requests", () => {
    let client: MatrixClient | undefined;
    let server: ReturnType<typeof fakeServer>;
    let states: { state: SyncState; fromCache: boolean }[];

    function makeClient(store: MemoryStore): MatrixClient {
        const c = createClient({
            baseUrl: "http://hs.localhost",
            userId: USER_ID,
            deviceId: "DEVICE",
            accessToken: "token",
            store,
            fetchFn: server.fetchFn,
        });
        c.on(ClientEvent.Sync, (state, _old, data) => states.push({ state, fromCache: !!data?.fromCache }));
        return c;
    }

    /** Store a filter id and its definition the way a previous start would have. */
    async function rememberFilter(storage: Storage, definition: IFilterDefinition, filterId: string) {
        const c = makeClient(new MemoryStore({ localStorage: storage }));
        const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
        (await server.next("POST", `/v3/user/${encodeURIComponent(USER_ID)}/filter`)).respond(200, {
            filter_id: filterId,
        });
        expect(await done).toEqual(filterId);
        server.requests.length = 0;
    }

    beforeEach(() => {
        server = fakeServer();
        states = [];
        Thread.setServerSideSupport(FeatureSupport.None);
    });

    afterEach(() => {
        client?.stopClient();
        client = undefined;
    });

    it("on a warm start with threads sends /sync at once with the remembered filter id, and processes nothing before /versions and push rules", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);

        let started = false;
        void client.startClient({ filter: makeFilter(definition), threadSupport: true }).then(() => (started = true));

        // All three go out before any of them has an answer.
        const versions = await server.next("GET", "/versions");
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")).toEqual("f1");
        expect(sync.query.get("since")).toEqual("s_saved");
        expect(server.sent("GET", /\/filter\//)).toHaveLength(0);
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);

        // The live response arrives first: nothing is processed, not even the saved sync, until
        // the server's features are known.
        sync.respond(200, syncResponse("s1"));
        await new Promise((r) => setTimeout(r, 20));
        expect(states).toEqual([]);
        expect(started).toBe(false);

        versions.respond(200, VERSIONS);
        await vi.waitFor(() => expect(states).toEqual([{ state: SyncState.Prepared, fromCache: true }]));
        expect(started).toBe(true);
        expect(Thread.hasServerSideSupport).toEqual(FeatureSupport.Stable);

        // The live response waits for the push rules.
        await new Promise((r) => setTimeout(r, 20));
        expect(states).toHaveLength(1);
        expect(client.pushRules).toBeUndefined();
        pushRules.respond(200, PUSH_RULES);
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
        expect(client.pushRules).toBeDefined();
        expect(client.getRoom(ROOM_ID)?.getLiveTimeline().getEvents()).toHaveLength(1);

        // The loop continues with the same filter id.
        const second = await server.next("GET", "/v3/sync");
        expect(second.query.get("filter")).toEqual("f1");
        expect(second.query.get("since")).toEqual("s1");
    });

    it("on a warm start without threads, too, sends /sync at once but processes nothing before startClient() has resolved", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);

        let started = false;
        void client.startClient({ filter: makeFilter(definition), threadSupport: false }).then(() => (started = true));

        const versions = await server.next("GET", "/versions");
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")).toEqual("f1");

        // Everything but /versions has answered: neither the saved sync nor the live one is shown.
        sync.respond(200, syncResponse("s1"));
        pushRules.respond(200, PUSH_RULES);
        await new Promise((r) => setTimeout(r, 20));
        expect(states).toEqual([]);
        expect(client.getRooms()).toEqual([]);
        expect(started).toBe(false);

        versions.respond(200, VERSIONS);
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
        expect(started).toBe(true);
        expect(states).toEqual([
            { state: SyncState.Prepared, fromCache: true },
            { state: SyncState.Prepared, fromCache: false },
            { state: SyncState.Syncing, fromCache: false },
        ]);
        expect(client.pushRules).toBeDefined();
    });

    // The Portal's set-up client (utils/matrix.ts) awaits startClient() and then waits, with no time
    // limit, for PREPARED. Each case answers every request before the listener can exist.
    it.each([
        ["a saved sync and a filter", true, true],
        ["a saved sync and no filter", true, false],
        ["no saved sync", false, true],
    ])(
        "lets a listener attached after `await startClient()` see every sync state: %s",
        async (_name, saved, filter) => {
            const storage = mapStorage();
            const definition = { room: { timeline: { limit: 20 } } };
            if (filter && saved) await rememberFilter(storage, definition, "f1");
            const store = saved
                ? new SavedSyncStore(storage, {
                      nextBatch: "s_saved",
                      roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
                      accountData: [],
                  })
                : new MemoryStore({ localStorage: storage });
            const c = createClient({
                baseUrl: "http://hs.localhost",
                userId: USER_ID,
                deviceId: "DEVICE",
                accessToken: "token",
                store,
                fetchFn: server.fetchFn,
            });
            client = c;

            // The app, wrapped in a few async functions as real code is.
            const seen: { state: SyncState; fromCache: boolean }[] = [];
            const start = async (): Promise<void> => {
                await c.startClient(filter ? { filter: makeFilter(definition) } : undefined);
            };
            const boot = async (): Promise<void> => {
                await start();
            };
            const app = (async (): Promise<void> => {
                await boot();
                c.on(ClientEvent.Sync, (state, _old, data) => seen.push({ state, fromCache: !!data?.fromCache }));
            })();

            // Every answer is there before /versions, the last thing startClient() waits for.
            const versions = await server.next("GET", "/versions");
            (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
            if (filter) {
                if (!saved) (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
                (await server.next("GET", "/v3/sync")).respond(200, syncResponse("s1"));
                await new Promise((r) => setTimeout(r, 20));
            }
            versions.respond(200, VERSIONS);
            if (!filter) {
                (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
                (await server.next("GET", "/v3/sync")).respond(200, syncResponse("s1"));
            }
            await app;
            await vi.waitFor(() => expect(seen.map((x) => x.state)).toContain(SyncState.Syncing));
            expect(seen).toEqual([
                ...(saved ? [{ state: SyncState.Prepared, fromCache: true }] : []),
                { state: SyncState.Prepared, fromCache: false },
                { state: SyncState.Syncing, fromCache: false },
            ]);
        },
    );

    it("processes nothing and reports no state when the client is stopped during the start", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: {
                invite: {},
                leave: {},
                knock: {},
                join: {
                    [ROOM_ID]: {
                        timeline: { events: [], prev_batch: "p0", limited: false },
                        state: { events: [] },
                    } as any,
                },
            },
            accountData: [],
        });
        client = makeClient(store);
        void client.startClient({ filter: makeFilter(definition), threadSupport: true });

        const versions = await server.next("GET", "/versions");
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const sync = await server.next("GET", "/v3/sync");
        await new Promise((r) => setTimeout(r, 20)); // the saved sync has been read and waits for /versions
        client.stopClient();

        versions.respond(200, VERSIONS);
        pushRules.respond(200, PUSH_RULES);
        sync.respond(200, syncResponse("s1"));
        await new Promise((r) => setTimeout(r, 50));
        expect(client.getRooms()).toEqual([]);
        expect(states.filter((x) => x.state !== SyncState.Stopped)).toEqual([]);
        expect(server.sent("GET", "/v3/sync")).toHaveLength(1);
    });

    it("makes no filter and sends no /sync when the client is stopped while a default filter waits for /versions", async () => {
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient();

        const versions = await server.next("GET", "/versions");
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        await new Promise((r) => setTimeout(r, 20));
        client.stopClient();
        versions.respond(200, VERSIONS);
        await new Promise((r) => setTimeout(r, 50));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);
        expect(server.sent("GET", "/v3/sync")).toHaveLength(0);
        expect(states.filter((x) => x.state !== SyncState.Stopped)).toEqual([]);
    });

    it("keeps catching up after a live sync with to-device messages, whatever the saved sync said", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);
        const data: { catchingUp?: boolean; fromCache?: boolean }[] = [];
        client.on(ClientEvent.Sync, (state, _old, d) => {
            if (state === SyncState.Syncing) data.push({ catchingUp: d?.catchingUp });
        });
        void client.startClient({ filter: makeFilter(definition) });

        // The first request is sent (and begins catching up) before the saved sync is processed.
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("timeout")).toEqual("0");
        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        await vi.waitFor(() => expect(states).toEqual([{ state: SyncState.Prepared, fromCache: true }]));

        // The server has to-device messages: there may be more, so the next request must not wait.
        sync.respond(200, {
            ...syncResponse("s1"),
            to_device: { events: [{ type: "m.dummy", sender: "@bob:localhost", content: {} }] },
        });
        const second = await server.next("GET", "/v3/sync");
        expect(second.query.get("since")).toEqual("s1");
        expect(second.query.get("timeout")).toEqual("0");
        expect(data).toEqual([{ catchingUp: true }]);

        // None left: now the long poll.
        second.respond(200, { next_batch: "s2" });
        const third = await server.next("GET", "/v3/sync");
        expect(third.query.get("timeout")).toEqual("30000");
    });

    it("gives the sync to crypto that was set up between the startClient() call and the answer to /versions", async () => {
        // The order every app should use is crypto first, then startClient. One that starts both
        // at once worked when the sync loop was only built after /versions, and must keep working.
        const calls: string[] = [];
        const crypto = {
            processSyncChanges: async (changes: { toDeviceEvents: object[] }) => {
                calls.push(`processSyncChanges:${changes.toDeviceEvents.length}`);
                return changes.toDeviceEvents.map((message) => ({ message, encryptionInfo: null }));
            },
            onSyncCompleted: () => void calls.push("onSyncCompleted"),
            onCryptoEvent: async () => {},
            stop: () => {},
        };
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 20 } } }) });
        const versions = await server.next("GET", "/versions");
        (client as unknown as { cryptoBackend: unknown }).cryptoBackend = crypto;

        versions.respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
        (await server.next("GET", "/v3/sync")).respond(200, {
            ...syncResponse("s1"),
            to_device: { events: [{ type: "m.dummy", sender: "@bob:localhost", content: {} }] },
        });
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
        expect(calls).toEqual(["processSyncChanges:1", "onSyncCompleted"]);
    });

    it("on a first start sends the initial sync with an inline filter next to POST /filter, without changing the app's filter", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        const appFilter = makeFilter(definition);
        client = makeClient(new MemoryStore({ localStorage: storage }));
        void client.startClient({ filter: appFilter, initialSyncLimit: 1 });

        const versions = await server.next("GET", "/versions");
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const post = await server.next("POST", /\/filter$/);
        const sync = await server.next("GET", "/v3/sync");

        // The uploaded filter is the app's definition; only the inline one has the initial limit.
        expect(post.body).toEqual({ room: { timeline: { limit: 20 } } });
        expect(JSON.parse(sync.query.get("filter")!)).toEqual({ room: { timeline: { limit: 1 } } });
        expect(sync.query.get("since")).toBeNull();
        expect(appFilter.getDefinition()).toEqual({ room: { timeline: { limit: 20 } } });

        sync.respond(200, syncResponse("s1"));
        versions.respond(200, VERSIONS);
        pushRules.respond(200, PUSH_RULES);
        await new Promise((r) => setTimeout(r, 20));
        // The response is processed only once the filter id for the next request is known.
        expect(states).toEqual([]);
        post.respond(200, { filter_id: "f9" });
        await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Prepared, SyncState.Syncing]));

        const second = await server.next("GET", "/v3/sync");
        expect(second.query.get("filter")).toEqual("f9");
        expect(second.query.get("since")).toEqual("s1");
        // remembered, so the next start needs no filter request
        expect(storage.getItem(`mxjssdk_memory_filter_${FILTER_NAME}`)).toEqual("f9");
        expect(JSON.parse(storage.getItem(`mxjssdk_memory_filter_${FILTER_NAME}#definition`)!)).toEqual({
            id: "f9",
            device: "DEVICE",
            definition,
        });
    });

    it("waits for /versions before building a default filter", async () => {
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient();

        const versions = await server.next("GET", "/versions");
        await server.next("GET", "/v3/pushrules/");
        await new Promise((r) => setTimeout(r, 20));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);
        expect(server.sent("GET", "/v3/sync")).toHaveLength(0);

        // v1.4 has thread notifications, so the default filter asks for them
        versions.respond(200, VERSIONS);
        const post = await server.next("POST", /\/filter$/);
        expect(post.body.room.timeline.unread_thread_notifications).toBe(true);
        await server.next("GET", "/v3/sync");
    });

    it("asks the server again when the filter definition has changed since the id was remembered", async () => {
        const storage = mapStorage();
        await rememberFilter(storage, { room: { timeline: { limit: 20 } } }, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 5 } } }) });

        const get = await server.next("GET", /\/filter\/f1$/);
        await new Promise((r) => setTimeout(r, 20));
        expect(server.sent("GET", "/v3/sync")).toHaveLength(0);
        get.respond(200, { room: { timeline: { limit: 20 } } });
        const post = await server.next("POST", /\/filter$/);
        expect(post.body).toEqual({ room: { timeline: { limit: 5 } } });
        post.respond(200, { filter_id: "f2" });
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")).toEqual("f2");
        expect(storage.getItem(`mxjssdk_memory_filter_${FILTER_NAME}`)).toEqual("f2");
    });

    it("creates the filter again, once, when /sync rejects the remembered filter id", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);
        void client.startClient({ filter: makeFilter(definition) });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")).toEqual("f1");
        // what Synapse answers for a filter id it does not have
        sync.respond(400, { errcode: "M_INVALID_PARAM", error: "No such filter" });
        // the same status and code can mean another bad parameter, so the client asks for the filter
        (await server.next("GET", /\/filter\/f1$/)).respond(404, { errcode: "M_NOT_FOUND", error: "No such filter" });

        const post = await server.next("POST", /\/filter$/);
        expect(post.body).toEqual(definition);
        post.respond(200, { filter_id: "f2" });
        const retry = await server.next("GET", "/v3/sync");
        expect(retry.query.get("filter")).toEqual("f2");
        expect(retry.query.get("since")).toEqual("s_saved");
        retry.respond(200, syncResponse("s1"));
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
        expect(states.map((s) => s.state)).not.toContain(SyncState.Error);
        expect(states.map((s) => s.state)).not.toContain(SyncState.Reconnecting);

        // A second rejection is an ordinary sync error, not another re-creation.
        const third = await server.next("GET", "/v3/sync");
        third.respond(400, { errcode: "M_INVALID_PARAM", error: "No such filter" });
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Reconnecting));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(1);
        expect(server.sent("GET", /\/filter\//)).toHaveLength(1);
    });

    it("keeps the filter when /sync rejects another parameter with the same error code", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);
        void client.startClient({ filter: makeFilter(definition) });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")).toEqual("f1");
        // what Synapse 1.140 and 1.165 answer for a bad set_presence value
        sync.respond(400, {
            errcode: "M_INVALID_PARAM",
            error: "Query parameter 'set_presence' must be one of ['offline', 'unavailable', 'online']",
        });
        // the server still has the filter, so the error is reported as it is
        (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Reconnecting));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);
        expect(storage.getItem(`mxjssdk_memory_filter_${FILTER_NAME}`)).toEqual("f1");

        // The answer is known now: the next rejection is not checked again.
        expect(client.retryImmediately()).toBe(true);
        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        const second = await server.next("GET", "/v3/sync");
        expect(second.query.get("filter")).toEqual("f1");
        second.respond(400, { errcode: "M_INVALID_PARAM", error: "No such filter" });
        await new Promise((r) => setTimeout(r, 50));
        expect(server.sent("GET", /\/filter\//)).toHaveLength(1);
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);
    });

    it("checks the filter again at the next rejection when the check itself failed", async () => {
        const storage = mapStorage();
        const definition = { room: { timeline: { limit: 20 } } };
        await rememberFilter(storage, definition, "f1");
        const store = new SavedSyncStore(storage, {
            nextBatch: "s_saved",
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
        });
        client = makeClient(store);
        void client.startClient({ filter: makeFilter(definition) });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        (await server.next("GET", "/v3/sync")).respond(400, { errcode: "M_INVALID_PARAM", error: "No such filter" });
        (await server.next("GET", /\/filter\/f1$/)).respond(502, { errcode: "M_UNKNOWN", error: "Bad gateway" });
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Reconnecting));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(0);

        expect(client.retryImmediately()).toBe(true);
        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/sync")).respond(400, { errcode: "M_INVALID_PARAM", error: "No such filter" });
        (await server.next("GET", /\/filter\/f1$/)).respond(404, { errcode: "M_NOT_FOUND", error: "No such filter" });
        const post = await server.next("POST", /\/filter$/);
        expect(post.body).toEqual(definition);
        post.respond(200, { filter_id: "f2" });
        const retry = await server.next("GET", "/v3/sync");
        expect(retry.query.get("filter")).toEqual("f2");
    });

    it("does not create the filter again when the inline initial sync is rejected", async () => {
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 20 } } }) });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
        const sync = await server.next("GET", "/v3/sync");
        expect(sync.query.get("filter")!.startsWith("{")).toBe(true);
        sync.respond(400, { errcode: "M_INVALID_PARAM", error: "Invalid filter" });

        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Reconnecting));
        expect(server.sent("POST", /\/filter$/)).toHaveLength(1);
    });

    it("reports one error when push rules and the filter both fail at start", async () => {
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 20 } } }) });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const post = await server.next("POST", /\/filter$/);
        pushRules.respond(500, { errcode: "M_UNKNOWN" });
        post.respond(500, { errcode: "M_UNKNOWN" });
        await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Error]));
        await new Promise((r) => setTimeout(r, 20));
        expect(states.map((s) => s.state)).toEqual([SyncState.Error]);
    });

    it("after an offline start, sends the same first /sync again once the checks succeed instead of reconnecting for the stale one", async () => {
        client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 20 } } }), initialSyncLimit: 1 });

        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        const pushRules = await server.next("GET", "/v3/pushrules/");
        const post = await server.next("POST", /\/filter$/);
        const firstSync = await server.next("GET", "/v3/sync");
        firstSync.respond(502, {});
        pushRules.respond(502, {});
        post.respond(502, {});
        await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Error]));

        // connection back
        expect(client.retryImmediately()).toBe(true);
        (await server.next("GET", "/versions")).respond(200, VERSIONS);
        (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
        (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
        const sync = await server.next("GET", "/v3/sync");
        // Still the initial sync: its own inline filter with the initial limit, not the filter id
        // (whose limit of 20 would make the first sync of a large account many times bigger).
        expect(JSON.parse(sync.query.get("filter")!)).toEqual({ room: { timeline: { limit: 1 } } });
        expect(sync.query.get("since")).toBeNull();
        sync.respond(200, syncResponse("s1"));
        await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
        expect(states.map((s) => s.state)).not.toContain(SyncState.Reconnecting);
        expect((await server.next("GET", "/v3/sync")).query.get("filter")).toEqual("f1");
    });

    it("still processes thread relations of the saved sync with the server's thread support", async () => {
        // The saved sync holds a thread; with threadSupport on, the thread is only built when
        // Thread.hasServerSideSupport is set, which needs /versions.
        const root = {
            type: "m.room.message",
            event_id: "$root",
            sender: "@bob:localhost",
            origin_server_ts: 1,
            content: { msgtype: "m.text", body: "root" },
            unsigned: {
                "m.relations": {
                    [THREAD_RELATION_TYPE.name]: {
                        latest_event: {
                            type: "m.room.message",
                            event_id: "$reply",
                            sender: "@bob:localhost",
                            origin_server_ts: 2,
                            content: {
                                "msgtype": "m.text",
                                "body": "reply",
                                "m.relates_to": { rel_type: THREAD_RELATION_TYPE.name, event_id: "$root" },
                            },
                        },
                        count: 1,
                        current_user_participated: false,
                    },
                },
            },
        };
        const saved: ISavedSync = {
            nextBatch: "s_saved",
            roomsData: {
                invite: {},
                leave: {},
                knock: {},
                join: {
                    [ROOM_ID]: {
                        timeline: { events: [root], prev_batch: "p0", limited: false },
                        state: { events: [] },
                    } as any,
                },
            },
            accountData: [],
        };
        const storage = mapStorage();
        await rememberFilter(storage, { room: { timeline: { limit: 20 } } }, "f1");
        client = makeClient(new SavedSyncStore(storage, saved));
        void client.startClient({ filter: makeFilter({ room: { timeline: { limit: 20 } } }), threadSupport: true });

        const versions = await server.next("GET", "/versions");
        await new Promise((r) => setTimeout(r, 20));
        expect(client.getRoom(ROOM_ID)).toBeNull();
        versions.respond(200, VERSIONS);
        await vi.waitFor(() => expect(states[0]?.state).toEqual(SyncState.Prepared));
        expect(Thread.hasServerSideSupport).toEqual(FeatureSupport.Stable);
        expect(client.getRoom(ROOM_ID)?.getThread("$root")).toBeTruthy();
    });

    describe("with crypto still being set up (cryptoReady)", () => {
        const ENC_EVENT = "$enc";
        /** A crypto backend that records every call the sync makes into it, in order. */
        function recordingCrypto(calls: string[]): unknown {
            return new Proxy(
                {},
                {
                    get: (_t, name) => {
                        if (name === "then") return undefined;
                        return (...a: any[]) => {
                            switch (name) {
                                case "processSyncChanges": {
                                    const c = a[0];
                                    calls.push(
                                        `processSyncChanges(toDevice ${c.toDeviceEvents.map((e: any) => e.content.n).join("+")}, ` +
                                            `changed ${c.deviceLists?.changed?.join(",") ?? "-"}, otk ${c.oneTimeKeysCounts?.signed_curve25519 ?? "-"})`,
                                    );
                                    return Promise.resolve(
                                        c.toDeviceEvents.map((message: object) => ({ message, encryptionInfo: null })),
                                    );
                                }
                                case "onSyncCompleted":
                                    calls.push("onSyncCompleted");
                                    return undefined;
                                case "onCryptoEvent":
                                    calls.push(`onCryptoEvent(${a[1].getType()})`);
                                    return Promise.resolve();
                                case "decryptEvent":
                                    calls.push(`decryptEvent(${a[0].getId()})`);
                                    return Promise.resolve({
                                        clearEvent: {
                                            type: "m.room.message",
                                            room_id: a[0].getRoomId(),
                                            content: { msgtype: "m.text", body: "secret" },
                                        },
                                    });
                                case "stop":
                                    return undefined;
                                default:
                                    return Promise.resolve(false);
                            }
                        };
                    },
                },
            );
        }
        const encryptedRoom = (timeline: object[] = []) => ({
            state: {
                events: [
                    {
                        type: "m.room.encryption",
                        state_key: "",
                        event_id: "$e",
                        sender: USER_ID,
                        origin_server_ts: 1,
                        content: { algorithm: "m.megolm.v1.aes-sha2" },
                    },
                ],
            },
            timeline: {
                events: [
                    {
                        type: "m.room.encrypted",
                        event_id: ENC_EVENT,
                        sender: "@bob:localhost",
                        origin_server_ts: 2,
                        content: {
                            algorithm: "m.megolm.v1.aes-sha2",
                            ciphertext: "x",
                            session_id: "s",
                            sender_key: "k",
                        },
                    },
                    ...timeline,
                ],
                prev_batch: "p0",
                limited: false,
            },
        });
        /** A first /sync with what crypto must get: a to-device message, device lists, key counts, an encrypted room. */
        const cryptoSync = (nextBatch: string, n: number) => ({
            next_batch: nextBatch,
            to_device: { events: [{ type: "m.dummy", sender: "@bob:localhost", content: { n } }] },
            device_lists: { changed: ["@bob:localhost"], left: [] },
            device_one_time_keys_count: { signed_curve25519: 50 - n },
            rooms: { join: { [ROOM_ID]: encryptedRoom() } },
        });
        const savedEncrypted = (): ISavedSync => ({
            nextBatch: "s_saved",
            roomsData: { invite: {}, leave: {}, knock: {}, join: { [ROOM_ID]: encryptedRoom() as any } },
            accountData: [],
        });
        const definition = { room: { timeline: { limit: 20 } } };
        const tick = () => new Promise((r) => setTimeout(r, 30));

        /**
         * One start, answering every request at once. `crypto`: `first` = set up before startClient
         * (the old order, the reference); `ready-late` = passed as cryptoReady, made ready only after
         * every start-up response has arrived.
         */
        async function startAndSync(crypto: "first" | "ready-late", warm: boolean) {
            const calls: string[] = [];
            const storage = mapStorage();
            if (warm) await rememberFilter(storage, definition, "f1");
            const c = makeClient(
                warm ? new SavedSyncStore(storage, savedEncrypted()) : new MemoryStore({ localStorage: storage }),
            );
            client = c;
            let ready!: () => void;
            const cryptoReady = new Promise<void>((r) => (ready = r));
            if (crypto === "first") (c as unknown as { cryptoBackend: unknown }).cryptoBackend = recordingCrypto(calls);
            let started = false;
            const lateStates: SyncState[] = [];
            void (async () => {
                await c.startClient({
                    filter: makeFilter(definition),
                    initialSyncLimit: 1,
                    ...(crypto === "ready-late" ? { cryptoReady } : {}),
                });
                started = true;
                c.on(ClientEvent.Sync, (state) => lateStates.push(state));
            })();

            (await server.next("GET", "/versions")).respond(200, VERSIONS);
            (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
            if (!warm) (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
            // The first /sync goes out without waiting for crypto.
            const first = await server.next("GET", "/v3/sync");
            first.respond(200, cryptoSync(warm ? "s2" : "s1", 1));

            if (crypto === "ready-late") {
                await tick();
                // Everything has answered: nothing is processed, reported or acknowledged yet.
                expect(states).toEqual([]);
                expect(c.getRooms()).toEqual([]);
                expect(calls).toEqual([]);
                expect(started).toBe(false);
                expect(server.sent("GET", "/v3/sync")).toHaveLength(1);
                (c as unknown as { cryptoBackend: unknown }).cryptoBackend = recordingCrypto(calls);
                ready();
            }
            await vi.waitFor(() => expect(states.map((s) => s.state)).toContain(SyncState.Syncing));
            const second = await server.next("GET", "/v3/sync");
            expect(second.query.get("since")).toEqual(warm ? "s2" : "s1");
            second.respond(200, { ...cryptoSync(warm ? "s3" : "s2", 2), rooms: {} });
            await server.next("GET", "/v3/sync");
            await vi.waitFor(() => expect(calls.filter((x) => x === "onSyncCompleted")).toHaveLength(2));
            await tick();
            const event = c.getRoom(ROOM_ID)?.findEventById(ENC_EVENT);
            return { calls, states: [...states], lateStates, started, decryptedType: event?.getType() };
        }

        it.each([
            ["a first start", false],
            ["a warm start (the saved sync holds the encrypted event)", true],
        ])(
            "on %s holds every response until crypto is ready, then gives crypto exactly what it gets when set up first",
            async (_name, warm) => {
                const reference = await startAndSync("first", warm);
                client?.removeAllListeners();
                client?.stopClient();
                server = fakeServer();
                states = [];
                const late = await startAndSync("ready-late", warm);

                expect(late.calls).toEqual(reference.calls);
                expect(late.states).toEqual(reference.states);
                expect(late.decryptedType).toEqual("m.room.message");
                // Each to-device message reached crypto exactly once, in order, with its device lists.
                expect(late.calls.filter((x) => x.startsWith("processSyncChanges"))).toEqual([
                    "processSyncChanges(toDevice 1, changed @bob:localhost, otk 49)",
                    "processSyncChanges(toDevice 2, changed @bob:localhost, otk 48)",
                ]);
                // A listener attached after `await startClient()` still sees the first PREPARED.
                expect(late.started).toBe(true);
                expect(late.lateStates[0]).toEqual(SyncState.Prepared);
            },
        );

        it("stops without processing anything when the crypto set-up fails, and startClient rejects", async () => {
            const storage = mapStorage();
            await rememberFilter(storage, definition, "f1");
            client = makeClient(new SavedSyncStore(storage, savedEncrypted()));
            let fail!: (e: Error) => void;
            const cryptoReady = new Promise<void>((_r, reject) => (fail = reject));
            const result = client.startClient({ filter: makeFilter(definition), cryptoReady }).then(
                () => "resolved",
                (e: Error) => e.message,
            );

            (await server.next("GET", "/versions")).respond(200, VERSIONS);
            (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
            (await server.next("GET", "/v3/sync")).respond(200, cryptoSync("s2", 1));
            await tick();
            fail(new Error("wrong store key"));

            expect(await result).toEqual("wrong store key");
            await tick();
            expect(states).toEqual([]);
            expect(client.getRooms()).toEqual([]);
            expect(client.getSyncState()).toBeNull();
            // The held response is not acknowledged: its to-device messages stay on the server.
            expect(server.sent("GET", "/v3/sync")).toHaveLength(1);
            expect(client.store.getSyncToken()).toBeNull();
        });

        it("processes nothing after stopClient while crypto loads, also when crypto becomes ready later", async () => {
            const calls: string[] = [];
            client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
            let ready!: () => void;
            const cryptoReady = new Promise<void>((r) => (ready = r));
            void client.startClient({ filter: makeFilter(definition), cryptoReady });
            (await server.next("GET", "/versions")).respond(200, VERSIONS);
            (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
            (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
            (await server.next("GET", "/v3/sync")).respond(200, cryptoSync("s1", 1));
            await tick();

            client.stopClient();
            await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Stopped]));
            (client as unknown as { cryptoBackend: unknown }).cryptoBackend = recordingCrypto(calls);
            ready();
            await tick();
            expect(states.map((s) => s.state)).toEqual([SyncState.Stopped]);
            expect(client.getRooms()).toEqual([]);
            expect(calls).toEqual([]);
            expect(server.sent("GET", "/v3/sync")).toHaveLength(1);
        });

        it("ends the stopped loop even if the crypto set-up never settles", async () => {
            client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
            void client.startClient({ filter: makeFilter(definition), cryptoReady: new Promise(() => {}) });
            (await server.next("GET", "/versions")).respond(200, VERSIONS);
            (await server.next("GET", "/v3/pushrules/")).respond(200, PUSH_RULES);
            (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
            await server.next("GET", "/v3/sync");
            client.stopClient();
            await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Stopped]));
        });

        it("reports a start-up error only once crypto is ready, as when crypto was set up first", async () => {
            client = makeClient(new MemoryStore({ localStorage: mapStorage() }));
            let ready!: () => void;
            const cryptoReady = new Promise<void>((r) => (ready = r));
            void client.startClient({ filter: makeFilter(definition), cryptoReady });
            (await server.next("GET", "/versions")).respond(200, VERSIONS);
            (await server.next("GET", "/v3/pushrules/")).respond(502, {});
            (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
            await tick();
            expect(states).toEqual([]);

            (client as unknown as { cryptoBackend: unknown }).cryptoBackend = recordingCrypto([]);
            ready();
            await vi.waitFor(() => expect(states.map((s) => s.state)).toEqual([SyncState.Error]));
        });
    });

    describe("getOrCreateFilter", () => {
        const ID_KEY = `mxjssdk_memory_filter_${FILTER_NAME}`;
        const DEF_KEY = `${ID_KEY}#definition`;
        const definition = { room: { timeline: { limit: 20 } } };

        it("returns the remembered id without a request when the definition is unchanged", async () => {
            const storage = mapStorage();
            await rememberFilter(storage, definition, "f1");
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            // a different object with an equal definition
            expect(await c.getOrCreateFilter(FILTER_NAME, makeFilter({ room: { timeline: { limit: 20 } } }))).toEqual(
                "f1",
            );
            expect(server.requests).toHaveLength(0);
        });

        it("checks with the server, as before, when no definition was remembered (ids stored by older versions)", async () => {
            const storage = mapStorage();
            storage.setItem(ID_KEY, "f1");
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
            expect(await done).toEqual("f1");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f1", device: "DEVICE", definition });
        });

        it("checks with the server when the remembered definition cannot be read", async () => {
            const storage = mapStorage();
            storage.setItem(ID_KEY, "f1");
            storage.setItem(DEF_KEY, "{not json");
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
            expect(await done).toEqual("f1");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f1", device: "DEVICE", definition });
        });

        it("forgets id and definition when the server no longer has the filter, then creates it", async () => {
            const storage = mapStorage();
            storage.setItem(ID_KEY, "f1");
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(404, {
                errcode: "M_NOT_FOUND",
                error: "No such filter",
            });
            await vi.waitFor(() => expect(storage.getItem(ID_KEY)).toBeNull());
            expect(storage.getItem(DEF_KEY)).toBeNull();
            const post = await server.next("POST", /\/filter$/);
            expect(post.body).toEqual(definition);
            post.respond(200, { filter_id: "f2" });
            expect(await done).toEqual("f2");
            expect(storage.getItem(ID_KEY)).toEqual("f2");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f2", device: "DEVICE", definition });
        });

        it("uploads and remembers the definition as it was when called", async () => {
            const storage = mapStorage();
            const filter = makeFilter({ room: { timeline: { limit: 20 } } });
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, filter);
            filter.setTimelineLimit(1); // changed while the request is in flight
            const post = await server.next("POST", /\/filter$/);
            expect(post.body).toEqual(definition);
            post.respond(200, { filter_id: "f3" });
            expect(await done).toEqual("f3");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f3", device: "DEVICE", definition });
        });

        it("checks with the server when the id was replaced by a build that keeps no record of the definition", async () => {
            // This build remembered f1 with its definition. Then the unmodified SDK (a rollback, or
            // another app of the same user on this origin) ran with another definition: it stored
            // its new id under the same name and left the record alone.
            const storage = mapStorage();
            await rememberFilter(storage, definition, "f1");
            storage.setItem(ID_KEY, "f2");
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            // f2 is the other definition: it must not be used for ours.
            (await server.next("GET", /\/filter\/f2$/)).respond(200, { room: { timeline: { limit: 5 } } });
            const post = await server.next("POST", /\/filter$/);
            expect(post.body).toEqual(definition);
            post.respond(200, { filter_id: "f3" });
            expect(await done).toEqual("f3");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f3", device: "DEVICE", definition });
        });

        it("checks with the server when the id was remembered for another device", async () => {
            // A new sign-in: possibly on a server that was set up again, where the same id may be
            // another filter of this user.
            const storage = mapStorage();
            await rememberFilter(storage, definition, "f1");
            const c = createClient({
                baseUrl: "http://hs.localhost",
                userId: USER_ID,
                deviceId: "DEVICE2",
                accessToken: "token2",
                store: new MemoryStore({ localStorage: storage }),
                fetchFn: server.fetchFn,
            });
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
            expect(await done).toEqual("f1");
            expect(JSON.parse(storage.getItem(DEF_KEY)!)).toEqual({ id: "f1", device: "DEVICE2", definition });
        });

        it("checks with the server when the record is the bare definition (45.2.0-ixo.1)", async () => {
            const storage = mapStorage();
            storage.setItem(ID_KEY, "f1");
            storage.setItem(DEF_KEY, JSON.stringify(definition));
            const c = makeClient(new MemoryStore({ localStorage: storage }));
            const done = c.getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
            expect(await done).toEqual("f1");
        });

        it("remembers nothing and always asks the server for a client without a device id", async () => {
            const storage = mapStorage();
            const make = (): MatrixClient =>
                createClient({
                    baseUrl: "http://hs.localhost",
                    userId: USER_ID,
                    accessToken: "token",
                    store: new MemoryStore({ localStorage: storage }),
                    fetchFn: server.fetchFn,
                });
            const created = make().getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("POST", /\/filter$/)).respond(200, { filter_id: "f1" });
            expect(await created).toEqual("f1");
            expect(storage.getItem(DEF_KEY)).toBeNull();
            const again = make().getOrCreateFilter(FILTER_NAME, makeFilter(definition));
            (await server.next("GET", /\/filter\/f1$/)).respond(200, definition);
            expect(await again).toEqual("f1");
        });
    });
});
