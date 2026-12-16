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

import { deepCopy, deepCopyJson } from "../../../src/utils/leaf";
import { SyncAccumulator, type ISyncResponse } from "../../../src/sync-accumulator";

/*
 * `deepCopyJson` replaces `JSON.parse(JSON.stringify(x))` (`deepCopy`) for the saved sync handed out on a warm start.
 * It must return exactly what the JSON round trip returns: same values, same key order, plain prototypes, own
 * `__proto__` keys, and the same exceptions.
 */

/** Strict structural equality: Object.is on primitives, same key order, plain prototypes, plain data properties. */
function sameJsonValue(a: unknown, b: unknown, path = "$"): string | null {
    if (typeof a !== typeof b) return `${path}: ${typeof a} vs ${typeof b}`;
    if (a === null || typeof a !== "object") return Object.is(a, b) ? null : `${path}: ${String(a)} vs ${String(b)}`;
    if (b === null) return `${path}: object vs null`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${path}: prototypes differ`;
    if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array vs object`;
    const ka = Reflect.ownKeys(a);
    const kb = Reflect.ownKeys(b as object);
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i]))
        return `${path}: keys ${String(ka)} vs ${String(kb)}`;
    for (const k of ka) {
        if (Array.isArray(a) && k === "length") continue;
        const da = Object.getOwnPropertyDescriptor(a, k)!;
        const db = Object.getOwnPropertyDescriptor(b, k)!;
        if (da.enumerable !== db.enumerable || da.writable !== db.writable || da.configurable !== db.configurable) {
            return `${path}.${String(k)}: descriptor differs`;
        }
        const r = sameJsonValue(da.value, db.value, `${path}.${String(k)}`);
        if (r) return r;
    }
    return null;
}

/** Outcome of a copy function: its value, or the class of the exception it threw. */
function outcome(fn: () => unknown): { value?: unknown; threw?: string } {
    try {
        return { value: fn() };
    } catch (e) {
        return { threw: (e as Error).constructor.name };
    }
}

/** null when deepCopyJson gives what the JSON round trip gives (value or exception class), else the difference. */
function differenceFromJsonRoundTrip(input: unknown): string | null {
    const expected = outcome(() => JSON.parse(JSON.stringify(input)));
    const actual = outcome(() => deepCopyJson(input));
    if (actual.threw !== expected.threw) return `threw ${actual.threw} instead of ${expected.threw}`;
    return expected.threw ? null : sameJsonValue(expected.value, actual.value);
}

/** Small deterministic PRNG (mulberry32), so failures can be reproduced. */
function prng(seed: number): () => number {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A deterministic sync response with the shapes a real one has (state, timeline, ephemeral, account data, ...). */
function makeSync(random: () => number, rooms: number): ISyncResponse {
    const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
    const names = ["Alice", "Bob", "Ⓒarol", "Dave\u200B", "Eve 🦊", "Мэллори", "\ud800lone", "Ünïcödé", '"quoted"\\'];
    const join: Record<string, any> = {};
    let ts = 1_700_000_000_000;
    for (let r = 0; r < rooms; r++) {
        const roomId = `!room${r}:hs.example`;
        const members = Array.from(
            { length: 1 + Math.floor(random() * 6) },
            (_, i) => `@u${(r * 7 + i) % 50}:hs.example`,
        );
        const state = members.map((m) => ({
            type: "m.room.member",
            state_key: m,
            sender: m,
            event_id: `$m${r}${m}`,
            origin_server_ts: ts++,
            content: {
                membership: "join",
                displayname: pick(names),
                avatar_url: random() < 0.5 ? undefined : "mxc://a/b",
            },
            unsigned: { age: Math.floor(random() * 1e6) },
        }));
        const timeline = Array.from({ length: Math.floor(random() * 20) }, (_, i) => ({
            type: random() < 0.1 ? "m.reaction" : "m.room.message",
            sender: pick(members),
            event_id: `$e${r}_${i}`,
            origin_server_ts: ts++,
            content:
                random() < 0.1
                    ? { "m.relates_to": { rel_type: "m.annotation", event_id: `$e${r}_0`, key: "👍" } }
                    : {
                          "msgtype": "m.text",
                          "body": `${pick(names)} says ${random()}`,
                          "m.mentions": {},
                          "n": -0,
                          "big": 1e21,
                      },
            unsigned:
                random() < 0.2 ? { "m.relations": { "m.thread": { count: 2 } }, "transaction_id": undefined } : {},
        }));
        join[roomId] = {
            summary: { "m.heroes": members.slice(0, 5), "m.joined_member_count": members.length },
            state: { events: state },
            timeline: { events: timeline, limited: random() < 0.5, prev_batch: `p${r}` },
            ephemeral: {
                events: [
                    {
                        type: "m.receipt",
                        content: Object.fromEntries(
                            timeline.slice(-2).map((e) => [e.event_id, { "m.read": { [e.sender]: { ts: ts++ } } }]),
                        ),
                    },
                ],
            },
            account_data: { events: [{ type: "m.fully_read", content: { event_id: timeline[0]?.event_id ?? "$x" } }] },
            unread_notifications: { notification_count: Math.floor(random() * 5), highlight_count: 0 },
        };
    }
    return {
        next_batch: "s1",
        rooms: { join, invite: {}, leave: {}, knock: {} },
        account_data: { events: [{ type: "m.direct", content: { "@u1:hs.example": ["!room1:hs.example"] } }] },
    };
}

describe("deepCopyJson", () => {
    it("copies a saved sync exactly as the JSON round trip does", () => {
        const acc = new SyncAccumulator();
        const random = prng(0x5a7ed);
        acc.accumulate(makeSync(random, 200));
        const saved = acc.getJSON();
        expect(differenceFromJsonRoundTrip(saved)).toBeNull();
        const copy = deepCopyJson(saved);
        expect(copy).not.toBe(saved);
        expect(sameJsonValue(copy, deepCopy(saved))).toBeNull();
        // no shared objects with the original: changing the copy leaves the accumulator alone
        (copy.roomsData.join["!room1:hs.example"].timeline.events[0] as any).room_id = "changed";
        expect((acc.getJSON().roomsData.join["!room1:hs.example"].timeline.events[0] as any).room_id).toBeUndefined();
    });

    it("copies a raw sync response exactly as the JSON round trip does", () => {
        expect(differenceFromJsonRoundTrip(makeSync(prng(42), 100))).toBeNull();
    });

    it("follows the JSON rules for special values", () => {
        class Point {
            public constructor(
                public x: number,
                public y: number,
            ) {}
        }
        const withProtoKey = JSON.parse('{"a":1,"__proto__":{"polluted":true},"b":[{"__proto__":null}]}');
        const cases: unknown[] = [
            {},
            [],
            "",
            0,
            -0,
            [-0, 0, NaN, Infinity, -Infinity, 1e21, 5e-324, Number.MAX_VALUE],
            { a: undefined, b: () => 1, c: Symbol("s"), d: null, e: [undefined, () => 1, Symbol("t")] },
            Object.assign(new Array(4), { 1: 1, 3: 2 }), // holes
            { 2: "two", 1: "one", "b": "b", "a": "a", "-1": "minus" }, // integer keys first, then insertion order
            withProtoKey,
            { date: new Date(0), nested: { toJSON: (key: string) => `key:${key}` } },
            [{ toJSON: (key: string) => `index:${key}` }],
            { toJSON: () => undefined },
            new Map([[1, 2]]),
            new Set([1]),
            new Uint8Array([1, 2, 3]),
            new Point(1, 2),
            Object.create({ inherited: 1 }),
            Object.defineProperty({ visible: 1 }, "hidden", { value: 2, enumerable: false }),
            { [Symbol("k")]: 1, s: "x" },
            {
                get g() {
                    return { deep: [1, "2"] };
                },
            },
            [new Number(3), new String("s"), new Boolean(false), new Number(NaN)],
            "𐀀\ud800 lone surrogates \udfff",
            '\u0000\u001f"\\/\u2028\u2029',
            { emoji: "🦊", rtl: "\u202E", zw: "\u200B" },
            // these throw (TypeError) or have no JSON form (SyntaxError on JSON.parse(undefined))
            1n,
            { a: [2n] },
            undefined,
            () => 1,
            Symbol("top"),
        ];
        expect(cases.map((c, i) => [i, differenceFromJsonRoundTrip(c)]).filter(([, d]) => d)).toEqual([]);
    });

    it("throws a TypeError on circular structures, as JSON.stringify does", () => {
        const a: any = { b: { c: [] } };
        a.b.c.push(a);
        expect(differenceFromJsonRoundTrip(a)).toBeNull();
        // the same object twice, not circular, is fine and becomes two copies
        const shared = { x: 1 };
        const twice = { a: shared, b: [shared, shared] };
        expect(differenceFromJsonRoundTrip(twice)).toBeNull();
        const copy = deepCopyJson(twice);
        expect(copy.a).not.toBe(copy.b[0]);
    });

    it("matches the JSON round trip on random values", { timeout: 60_000 }, () => {
        const random = prng(0xdeec0);
        const leaf = (): unknown => {
            const r = random();
            if (r < 0.15) return Math.floor(random() * 2e6) - 1e6;
            if (r < 0.25) return random() * 1e300 * (random() < 0.5 ? -1 : 1);
            if (r < 0.3) return [NaN, -0, Infinity, undefined, null, true, false][Math.floor(random() * 7)];
            if (r < 0.9) {
                let s = "";
                const n = Math.floor(random() * 12);
                for (let i = 0; i < n; i++) s += String.fromCharCode(Math.floor(random() * 0x10000));
                return s;
            }
            return random() < 0.5 ? new Date(Math.floor(random() * 1e12)) : () => 0;
        };
        const value = (depth: number): unknown => {
            if (depth > 5 || random() < 0.35) return leaf();
            const n = Math.floor(random() * 6);
            if (random() < 0.4) return Array.from({ length: n }, () => value(depth + 1));
            const o: Record<string, unknown> = {};
            for (let i = 0; i < n; i++) {
                const k =
                    random() < 0.1
                        ? "__proto__"
                        : random() < 0.2
                          ? String(Math.floor(random() * 20))
                          : `k${Math.floor(random() * 1e4)}`;
                if (k === "__proto__")
                    Object.defineProperty(o, k, {
                        value: value(depth + 1),
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    });
                else o[k] = value(depth + 1);
            }
            return o;
        };
        const differences: string[] = [];
        for (let i = 0; i < 3000; i++) {
            const d = differenceFromJsonRoundTrip(value(0));
            if (d) differences.push(`#${i} ${d}`);
        }
        expect(differences).toEqual([]);
    });
});
