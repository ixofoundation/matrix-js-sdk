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

// IXO fork: `TypedEventEmitter` now extends the SDK's own `EventEmitter` instead of the `events` package (a
// devDependency now, used only here). These tests check the documented behaviour and run random operation sequences
// against both implementations, comparing every observable result.

import { createRequire } from "node:module";

import { EventEmitter } from "../../../src/models/event-emitter.ts";
import { TypedEventEmitter } from "../../../src/models/typed-event-emitter.ts";

// The `events` package (what browsers bundled), not Node's built-in `events` module, which differs in details:
// a bare `"events"` import resolves to the built-in under Node.
const EventsPackageEmitter: new () => unknown = createRequire(import.meta.url)("events/events.js");

/** A small deterministic PRNG (mulberry32), so failures are reproducible. */
function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

type AnyEmitter = {
    on(e: string | symbol, l: (...a: any[]) => unknown): unknown;
    prependListener(e: string | symbol, l: (...a: any[]) => unknown): unknown;
    once(e: string | symbol, l: (...a: any[]) => unknown): unknown;
    prependOnceListener(e: string | symbol, l: (...a: any[]) => unknown): unknown;
    off(e: string | symbol, l: (...a: any[]) => unknown): unknown;
    removeAllListeners(e?: string | symbol): unknown;
    emit(e: string | symbol, ...a: any[]): boolean;
    listeners(e: string | symbol): Function[];
    rawListeners(e: string | symbol): Function[];
    listenerCount(e: string | symbol): number;
    eventNames(): (string | symbol)[];
    setMaxListeners(n: number): unknown;
};

describe("EventEmitter", () => {
    it("runs listeners in order, with `this` set to the emitter and the emitted arguments", () => {
        const emitter = new EventEmitter();
        const calls: unknown[] = [];
        emitter.on("e", function (this: unknown, ...args: unknown[]) {
            calls.push(["a", this === emitter, args]);
        });
        emitter.prependListener("e", () => calls.push(["b"]));
        expect(emitter.emit("e", 1, 2)).toBe(true);
        expect(emitter.emit("other")).toBe(false);
        expect(calls).toEqual([["b"], ["a", true, [1, 2]]]);
    });

    it("does not change who receives an emit when listeners are added or removed during it", () => {
        const emitter = new EventEmitter();
        const calls: string[] = [];
        const second = (): void => {
            calls.push("second");
        };
        emitter.on("e", () => {
            calls.push("first");
            emitter.off("e", second);
            emitter.on("e", () => calls.push("added"));
        });
        emitter.on("e", second);
        emitter.emit("e");
        expect(calls).toEqual(["first", "second"]);
        calls.length = 0;
        emitter.emit("e");
        expect(calls).toEqual(["first", "added"]);
    });

    it("calls a once listener once, and lets it be removed by the original function", () => {
        const emitter = new EventEmitter();
        const listener = vi.fn();
        emitter.once("e", listener);
        expect(emitter.listeners("e")).toEqual([listener]);
        expect(emitter.rawListeners("e")[0]).not.toBe(listener);
        emitter.emit("e", 1);
        emitter.emit("e", 2);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener).toHaveBeenCalledWith(1);

        emitter.once("e", listener);
        emitter.off("e", listener);
        emitter.emit("e");
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it("removes the most recent registration of a listener", () => {
        const emitter = new EventEmitter();
        const a = vi.fn();
        const b = vi.fn();
        emitter.on("e", a);
        emitter.on("e", b);
        emitter.on("e", a);
        emitter.off("e", a);
        expect(emitter.listeners("e")).toEqual([a, b]);
    });

    it("throws on an error event without a listener", () => {
        const emitter = new EventEmitter();
        const error = new Error("boom");
        expect(() => emitter.emit("error", error)).toThrow(error);
        expect(() => emitter.emit("error", "text")).toThrow("Unhandled error. (undefined)");
        expect(() => emitter.emit("error")).toThrow(/^Unhandled error\.$/);
        const listener = vi.fn();
        emitter.on("error", listener);
        expect(emitter.emit("error", error)).toBe(true);
        expect(listener).toHaveBeenCalledWith(error);
    });

    it("emits newListener and removeListener", () => {
        const emitter = new EventEmitter();
        const events: unknown[] = [];
        emitter.on("newListener", (name: string, l: unknown) => events.push(["new", name, l]));
        emitter.on("removeListener", (name: string, l: unknown) => events.push(["removed", name, l]));
        const listener = (): void => {};
        emitter.once("e", listener);
        emitter.off("e", listener);
        expect(events).toEqual([
            ["new", "removeListener", expect.any(Function)],
            ["new", "e", listener],
            ["removed", "e", listener],
        ]);
    });

    it("rejects a listener that is not a function", () => {
        const emitter = new EventEmitter();
        expect(() => emitter.on("e", 1 as any)).toThrow(TypeError);
        expect(() => emitter.once("e", undefined as any)).toThrow(TypeError);
        expect(() => emitter.off("e", "x" as any)).toThrow(TypeError);
    });

    it("stores the listener limit", () => {
        const emitter = new EventEmitter();
        expect(emitter.getMaxListeners()).toBe(10);
        emitter.setMaxListeners(0);
        expect(emitter.getMaxListeners()).toBe(0);
        expect(() => emitter.setMaxListeners(-1)).toThrow(RangeError);
    });

    // In the shipped lib/ this check is removed by the build (`verboseOnly`); the tests run src/, as the verbose build.
    it("warns once per event about a possible listener leak, as the events package does (verbose build)", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const messages = (emitter: AnyEmitter): string[] => {
                warn.mockClear();
                for (let i = 0; i < 12; i++) emitter.on("e", () => {});
                emitter.setMaxListeners(12);
                emitter.on("e", () => {}); // 13 > 12, but this event was already reported
                emitter.setMaxListeners(0); // no limit
                for (let i = 0; i < 12; i++) emitter.on("f", () => {});
                emitter.setMaxListeners(1);
                emitter.on("g", () => {});
                emitter.on("g", () => {});
                return warn.mock.calls.map(([w]) => String((w as Error)?.message ?? w));
            };
            const ours = messages(new EventEmitter());
            expect(ours).toEqual([
                "Possible EventEmitter memory leak detected. 11 e listeners added. Use emitter.setMaxListeners() to increase limit",
                "Possible EventEmitter memory leak detected. 2 g listeners added. Use emitter.setMaxListeners() to increase limit",
            ]);
            expect(messages(new EventsPackageEmitter() as AnyEmitter)).toEqual(ours);
        } finally {
            warn.mockRestore();
        }
    });

    it("is what TypedEventEmitter extends", () => {
        const typed = new TypedEventEmitter<"x", { x: (n: number) => void }>();
        const listener = vi.fn();
        typed.on("x", listener);
        typed.emit("x", 3);
        expect(listener).toHaveBeenCalledWith(3);
        expect(typed).toBeInstanceOf(EventEmitter);
        typed.removeAllListeners();
        expect(typed.listenerCount("x")).toBe(0);
    });

    describe("compared with the events package", () => {
        /**
         * Runs the same random sequence of operations on `emitter`, logging everything observable. Listeners are
         * identified by number; some of them change the emitter while an event is being emitted.
         */
        function run(emitter: AnyEmitter, seed: number): unknown[] {
            const random = prng(seed);
            const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
            const names: (string | symbol)[] = ["a", "b", "error", "newListener", "removeListener", Symbol.for("s")];
            const log: unknown[] = [];
            const listeners: ((...args: unknown[]) => void)[] = [];
            let depth = 0;
            // also bounds the total, or listeners that add listeners make the lists grow exponentially
            let budget = 150;
            const idOf = (f: Function): number | string => {
                const i = listeners.indexOf(f as any);
                return i === -1 ? "wrapper" : i;
            };
            const record = (what: string, f: () => unknown): void => {
                try {
                    log.push([what, f()]);
                } catch (e) {
                    log.push([what, "threw", (e as Error).message]);
                }
            };
            for (let i = 0; i < 12; i++) {
                const id = i;
                const action = random();
                const target = pick(names);
                const other = pick([0, 1, 2, 3]);
                listeners.push((...args: unknown[]) => {
                    log.push(["called", id, args.map((x) => (typeof x === "function" ? idOf(x) : x))]);
                    // some listeners change the emitter during an emit
                    // (nesting is bounded: a newListener listener that adds listeners would otherwise recurse until the
                    // stack overflows, at a depth that depends on the implementation's frame sizes)
                    const act = action < 0.15 ? "on" : action < 0.3 ? "off" : action < 0.35 ? "once" : null;
                    // Listeners only change the emitter when called for an ordinary event, not for a newListener /
                    // removeListener notification (args: name, function): nested changes from inside those notifications
                    // are not compared (no SDK or app code adds or removes listeners there).
                    if (!act || depth >= 3 || budget <= 0 || typeof args[1] === "function") return;
                    budget--;
                    log.push(["acts", id, act, String(target), other]);
                    depth++;
                    try {
                        if (act === "on") emitter.on(target, listeners[other]);
                        else if (act === "off") emitter.off(target, listeners[other]);
                        else emitter.once(target, listeners[other]);
                    } finally {
                        depth--;
                    }
                });
            }
            const ops = 60;
            for (let n = 0; n < ops; n++) {
                const name = pick(names);
                const l = pick(listeners);
                const r = random();
                if (r < 0.25)
                    record(`on ${String(name)} ${idOf(l)}`, () => {
                        emitter.on(name, l);
                        return null;
                    });
                else if (r < 0.32)
                    record(`prepend ${String(name)}`, () => {
                        emitter.prependListener(name, l);
                        return null;
                    });
                else if (r < 0.42)
                    record(`once ${String(name)}`, () => {
                        emitter.once(name, l);
                        return null;
                    });
                else if (r < 0.46)
                    record(`prependOnce ${String(name)}`, () => {
                        emitter.prependOnceListener(name, l);
                        return null;
                    });
                else if (r < 0.6)
                    record(`off ${String(name)}`, () => {
                        emitter.off(name, l);
                        return null;
                    });
                else if (r < 0.63)
                    record(`removeAll ${String(name)}`, () => {
                        emitter.removeAllListeners(name);
                        return null;
                    });
                else if (r < 0.64)
                    record("removeAll", () => {
                        emitter.removeAllListeners();
                        return null;
                    });
                else record(`emit ${String(name)}`, () => emitter.emit(name, n, "x"));
                log.push([
                    "state",
                    names.map((e) => [
                        emitter.listenerCount(e),
                        emitter.listeners(e).map(idOf),
                        emitter.rawListeners(e).map(idOf),
                    ]),
                    emitter.eventNames().map(String).sort(),
                ]);
            }
            return log;
        }

        /** {@link run}, with the listener-leak warnings (src/ = the verbose build) in the log, not on the console. */
        function runLoggingWarnings(emitter: AnyEmitter, seed: number): unknown[] {
            const warnings: string[] = [];
            const warn = vi
                .spyOn(console, "warn")
                .mockImplementation((w: unknown) => warnings.push(String((w as Error)?.message ?? w)));
            try {
                return [...run(emitter, seed), ["warnings", warnings]];
            } finally {
                warn.mockRestore();
            }
        }

        it("gives the same results on 400 random operation sequences", () => {
            let cutShort = 0;
            for (let seed = 1; seed <= 400; seed++) {
                let ours = runLoggingWarnings(new EventEmitter(), seed);
                let theirs = runLoggingWarnings(new EventsPackageEmitter() as AnyEmitter, seed);
                // Known bug of `events` (not reproduced): `removeAllListeners(name)` walks the listener array while
                // `removeListener` listeners change it, and then throws on a hole. Compare up to that point only.
                const bug = theirs.findIndex(
                    (entry) =>
                        Array.isArray(entry) &&
                        String(entry[0]).startsWith("removeAll") &&
                        entry[1] === "threw" &&
                        String(entry[2]).startsWith('The "listener" argument'),
                );
                if (bug !== -1) {
                    cutShort++;
                    ours = ours.slice(0, bug);
                    theirs = theirs.slice(0, bug);
                }
                const first = ours.findIndex((entry, i) => JSON.stringify(entry) !== JSON.stringify(theirs[i]));
                if (first !== -1 || ours.length !== theirs.length) {
                    // report the first difference, with the step before it
                    const at = first === -1 ? Math.min(ours.length, theirs.length) : first;
                    expect({ seed, at, ours: ours.slice(Math.max(0, at - 2), at + 1) }).toEqual({
                        seed,
                        at,
                        ours: theirs.slice(Math.max(0, at - 2), at + 1),
                    });
                }
            }
            // the comparison must stay meaningful: most sequences run to the end
            expect(cutShort).toBeLessThan(40);
        }, 60_000); // 800 sequences of pure CPU work: several seconds on a loaded machine
    });
});
