/*
Copyright 2018 New Vector Ltd
Copyright 2019, 2022 The Matrix.org Foundation C.I.C.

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

import MockHttpBackend from "matrix-mock-request";

import { AutoDiscovery } from "../../src/autodiscovery";

// keep to reset the fetch function after using MockHttpBackend
// @ts-ignore private property
const realAutoDiscoveryFetch: typeof globalThis.fetch = AutoDiscovery.fetchFn;

describe("AutoDiscovery", function () {
    const getHttpBackend = (): MockHttpBackend => {
        const httpBackend = new MockHttpBackend();
        AutoDiscovery.setFetchFn(httpBackend.fetchFn as typeof globalThis.fetch);
        return httpBackend;
    };

    afterAll(() => {
        AutoDiscovery.setFetchFn(realAutoDiscoveryFetch);
    });

    // ixo fork: what MatrixClient.getClientWellKnown() relies on (via wellKnownCachedValue.ts).
    describe("getRawClientConfig", () => {
        it.each([undefined, "", null, true])("rejects when the domain is %s", async (domain) => {
            getHttpBackend();
            await expect(AutoDiscovery.getRawClientConfig(domain as any)).rejects.toThrow(
                "'domain' must be a string of non-zero length",
            );
        });

        it("returns the raw .well-known content, non-standard keys included", async () => {
            const httpBackend = getHttpBackend();
            const wellKnown = {
                "m.homeserver": { base_url: "https://example.org" },
                "org.matrix.msc4143.rtc_foci": [{ type: "livekit", livekit_service_url: "https://lk.example.org" }],
            };
            httpBackend.when("GET", "/.well-known/matrix/client").respond(200, wellKnown);
            const [, config] = await Promise.all([
                httpBackend.flushAllExpected(),
                AutoDiscovery.getRawClientConfig("example.org"),
            ]);
            expect(config).toEqual(wellKnown);
        });

        it("requests https://<domain>/.well-known/matrix/client through the configured fetch function", async () => {
            const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ a: 1 }), { status: 200 }));
            AutoDiscovery.setFetchFn(fetchFn);
            await expect(AutoDiscovery.getRawClientConfig("example.org")).resolves.toEqual({ a: 1 });
            expect(fetchFn).toHaveBeenCalledWith(
                "https://example.org/.well-known/matrix/client",
                expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }),
            );
        });

        it.each([404, 400, 500])("returns an empty object when .well-known returns %s", async (status) => {
            const httpBackend = getHttpBackend();
            httpBackend.when("GET", "/.well-known/matrix/client").respond(status, { "m.homeserver": {} });
            const [, config] = await Promise.all([
                httpBackend.flushAllExpected(),
                AutoDiscovery.getRawClientConfig("example.org"),
            ]);
            expect(config).toEqual({});
        });

        it("returns an empty object for invalid JSON", async () => {
            const httpBackend = getHttpBackend();
            httpBackend.when("GET", "/.well-known/matrix/client").respond(200, "<html>", true);
            const [, config] = await Promise.all([
                httpBackend.flushAllExpected(),
                AutoDiscovery.getRawClientConfig("example.org"),
            ]);
            expect(config).toEqual({});
        });

        it.each([
            ["connection errors", undefined],
            ["fetch errors", new Error("CORS or something")],
        ])("returns an empty object for %s", async (_name, error) => {
            const httpBackend = getHttpBackend();
            httpBackend.when("GET", "/.well-known/matrix/client").fail(0, error!);
            const [, config] = await Promise.all([
                httpBackend.flushAllExpected(),
                AutoDiscovery.getRawClientConfig("example.org"),
            ]);
            expect(config).toEqual({});
        });
    });
});
