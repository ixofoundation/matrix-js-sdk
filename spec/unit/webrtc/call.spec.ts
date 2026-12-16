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

// ixo fork: legacy calls were removed, but `supportsMatrixCall()` stays: it decides whether a client polls for TURN
// servers, which apps hand to an embedded call (the Portal's Element Call widget). Other specs mock it; these do not.

import { ClientEvent, createClient, type ITurnServer, type MatrixClient } from "../../../src";
import { supportsMatrixCall } from "../../../src/webrtc/call";

/** A browser-like global scope with WebRTC (the test environment is Node, which has no `window` or `document`). */
function stubBrowserWithWebRTC(): void {
    vi.stubGlobal("window", { RTCPeerConnection: class {} });
    vi.stubGlobal("document", {});
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

// From matrix-js-sdk 45.2.0's spec/unit/webrtc/call.spec.ts, with the WebRTC mocks of the deleted test utilities
// replaced by the minimum the function reads.
describe("supportsMatrixCall", () => {
    it("should return true when the environment is right", () => {
        stubBrowserWithWebRTC();
        expect(supportsMatrixCall()).toBe(true);
    });

    it("should return false if window or document are undefined", () => {
        stubBrowserWithWebRTC();
        vi.stubGlobal("window", undefined);
        expect(supportsMatrixCall()).toBe(false);
        stubBrowserWithWebRTC();
        vi.stubGlobal("document", undefined);
        expect(supportsMatrixCall()).toBe(false);
    });

    it("should return false if RTCPeerConnection throws", () => {
        stubBrowserWithWebRTC();
        const window = {};
        Object.defineProperty(window, "RTCPeerConnection", {
            get: () => {
                throw Error("Secure mode, naaah!");
            },
        });
        vi.stubGlobal("window", window);
        expect(supportsMatrixCall()).toBe(false);
    });

    it(
        "should return false if RTCPeerConnection & RTCSessionDescription " +
            "& RTCIceCandidate & mediaDevices are unavailable",
        () => {
            stubBrowserWithWebRTC();
            vi.stubGlobal("window", {
                RTCPeerConnection: undefined,
                RTCSessionDescription: undefined,
                RTCIceCandidate: undefined,
            });
            vi.stubGlobal("navigator", { mediaDevices: undefined });
            expect(supportsMatrixCall()).toBe(false);
        },
    );

    it("should return true if only navigator.mediaDevices is available", () => {
        stubBrowserWithWebRTC();
        vi.stubGlobal("window", {});
        vi.stubGlobal("navigator", { mediaDevices: {} });
        expect(supportsMatrixCall()).toBe(true);
    });
});

describe("TURN server polling", () => {
    let client: MatrixClient | undefined;

    afterEach(() => {
        client?.stopClient();
        client = undefined;
    });

    /** A homeserver that answers `GET /voip/turnServer` and leaves every other request pending until aborted. */
    function turnServerOnly(response: () => { status: number; body: object }) {
        const turnRequests: string[] = [];
        const fetchFn = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.pathname === "/_matrix/client/v3/voip/turnServer") {
                turnRequests.push(init?.method ?? "GET");
                const { status, body } = response();
                return Promise.resolve(
                    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
                );
            }
            return new Promise<Response>((_, reject) => {
                init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
            });
        };
        return { fetchFn, turnRequests };
    }

    function makeClient(fetchFn: typeof fetch): MatrixClient {
        return createClient({
            baseUrl: "http://hs.localhost",
            userId: "@alice:localhost",
            deviceId: "DEVICE",
            accessToken: "token",
            fetchFn,
        });
    }

    it("fetches TURN servers at start and every 10 minutes when the environment supports WebRTC, until stopped", async () => {
        vi.useFakeTimers();
        stubBrowserWithWebRTC();
        let n = 0;
        const server = turnServerOnly(() => {
            n++;
            return {
                status: 200,
                body: { uris: [`turn:turn${n}.localhost`], username: `user${n}`, password: `pass${n}`, ttl: 60 },
            };
        });
        client = makeClient(server.fetchFn);
        expect(client.supportsVoip()).toBe(true);
        const emitted: ITurnServer[][] = [];
        client.on(ClientEvent.TurnServers, (servers) => emitted.push(servers));

        const startedAt = Date.now();
        void client.startClient(); // start-up requests stay pending: only TURN is answered
        await vi.waitFor(() => expect(emitted).toHaveLength(1));
        expect(client.pollingTurnServers).toBe(true);
        expect(server.turnRequests).toEqual(["GET"]);
        expect(client.getTurnServers()).toEqual([
            { urls: ["turn:turn1.localhost"], username: "user1", credential: "pass1" },
        ]);
        // the TTL is in seconds (the fork has no public getter for the expiry any more)
        expect(client["turnServersExpiry"]).toBeGreaterThanOrEqual(startedAt + 60_000);
        expect(client["turnServersExpiry"]).toBeLessThanOrEqual(Date.now() + 60_000);

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        await vi.waitFor(() => expect(emitted).toHaveLength(2));
        expect(client.getTurnServers()).toEqual([
            { urls: ["turn:turn2.localhost"], username: "user2", credential: "pass2" },
        ]);

        client.stopClient();
        expect(client.pollingTurnServers).toBe(false);
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(server.turnRequests).toHaveLength(2);
    });

    it("stops polling when the server refuses TURN for the account (403)", async () => {
        vi.useFakeTimers();
        stubBrowserWithWebRTC();
        const server = turnServerOnly(() => ({ status: 403, body: { errcode: "M_FORBIDDEN", error: "No TURN" } }));
        client = makeClient(server.fetchFn);
        const fatal: boolean[] = [];
        client.on(ClientEvent.TurnServersError, (_error, isFatal) => fatal.push(isFatal));

        void client.startClient(); // start-up requests stay pending: only TURN is answered
        await vi.waitFor(() => expect(fatal).toEqual([true]));
        expect(client.pollingTurnServers).toBe(false);
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(server.turnRequests).toHaveLength(1);
    });

    it("does not poll without WebRTC (as in Node)", async () => {
        const server = turnServerOnly(() => ({ status: 200, body: {} }));
        client = makeClient(server.fetchFn);
        expect(client.supportsVoip()).toBe(false);
        void client.startClient(); // start-up requests stay pending: only TURN is answered
        expect(client.pollingTurnServers).toBe(false);
        expect(server.turnRequests).toHaveLength(0);
    });
});
