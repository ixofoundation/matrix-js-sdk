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

/**
 * A small event emitter with the semantics of Node's `EventEmitter` (IXO fork: replaces the `events` package, the
 * browser port of Node's emitter that `TypedEventEmitter` used to extend).
 *
 * Same behaviour as `events` 3.3.0 for everything the SDK and its users call:
 * - `on`/`addListener`, `prependListener`, `once`, `prependOnceListener`, `off`/`removeListener`,
 *   `removeAllListeners`, `emit`, `listeners`, `rawListeners`, `listenerCount`, `eventNames`,
 *   `setMaxListeners`, `getMaxListeners`;
 * - listeners run in order with `this` set to the emitter; listeners added or removed while an event is being emitted
 *   do not change who receives that emit;
 * - `removeListener` removes the most recently added registration of that listener, also when it was added by `once`;
 * - `emit("error")` without an `error` listener throws the error (or an `Error("Unhandled error. (…)")`);
 * - the `newListener` and `removeListener` events are emitted.
 *
 * Differences: the "possible EventEmitter memory leak" console warning (more than `getMaxListeners()` listeners for one
 * event) is printed only by the verbose build (`pnpm build:verbose`): the shipped `lib/` does not count, so it has no
 * cost there (the build's strip plugin removes the `verboseOnly(...)` call); and where `events` throws a TypeError from
 * `removeAllListeners(name)` because a `removeListener` listener changed the list meanwhile, this class just removes
 * them. `spec/unit/models/event-emitter.spec.ts` runs random operation sequences against both this class and
 * `events` and compares every result (listeners that add or remove listeners from inside a `newListener` or
 * `removeListener` notification are not part of that comparison).
 */

type Listener = (...args: any[]) => unknown;

/** A `once` registration: the wrapper that is stored, with the user's listener on `.listener`. */
interface OnceWrapper extends Listener {
    listener: Listener;
}

const DEFAULT_MAX_LISTENERS = 10;

/**
 * Runs `check`. Calls of this function are removed from the shipped `lib/` by
 * `scripts/babel-plugin-strip-debug-logs.cjs` (kept by `pnpm build:verbose` and in the tests, which run `src/`).
 */
function verboseOnly(check: () => void): void {
    check();
}

function checkListener(listener: unknown): asserts listener is Listener {
    if (typeof listener !== "function") {
        throw new TypeError(`The "listener" argument must be of type Function. Received type ${typeof listener}`);
    }
}

/** The user's listener of a registration (unwraps `once`). */
function unwrap(registered: Listener): Listener {
    return (registered as Partial<OnceWrapper>).listener ?? registered;
}

export class EventEmitter {
    /**
     * Registered listeners per event. Arrays are replaced, never changed in place (copy on write), so `emit` can run
     * the array it started with while listeners are added or removed. Created on first use: most emitters (every
     * `MatrixEvent`) never get a listener.
     */
    declare private emitterListeners?: Map<string | symbol, Listener[]>;
    declare private emitterMaxListeners?: number;
    /** Verbose build only: the events for which the listener-leak warning was printed (once per event, as `events`). */
    declare private emitterLeakWarned?: Set<string | symbol>;

    public addListener(event: string | symbol, listener: Listener): this {
        return this.addRegistration(event, listener, listener, false);
    }

    public on(event: string | symbol, listener: Listener): this {
        return this.addRegistration(event, listener, listener, false);
    }

    public prependListener(event: string | symbol, listener: Listener): this {
        return this.addRegistration(event, listener, listener, true);
    }

    public once(event: string | symbol, listener: Listener): this {
        checkListener(listener);
        return this.addRegistration(event, this.onceWrapper(event, listener), listener, false);
    }

    public prependOnceListener(event: string | symbol, listener: Listener): this {
        checkListener(listener);
        return this.addRegistration(event, this.onceWrapper(event, listener), listener, true);
    }

    public removeListener(event: string | symbol, listener: Listener): this {
        checkListener(listener);
        const list = this.emitterListeners?.get(event);
        if (!list) return this;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i] === listener || (list[i] as Partial<OnceWrapper>).listener === listener) {
                const removed = list[i];
                if (list.length === 1) {
                    this.emitterListeners!.delete(event);
                } else {
                    this.emitterListeners!.set(event, [...list.slice(0, i), ...list.slice(i + 1)]);
                }
                // As `events`, whose warned mark lives on the listener array: it is gone once one listener is left.
                verboseOnly(() => {
                    if (this.listenerCount(event) <= 1) this.emitterLeakWarned?.delete(event);
                });
                if (this.emitterListeners!.has("removeListener")) {
                    this.emit("removeListener", event, unwrap(removed));
                }
                break;
            }
        }
        return this;
    }

    public off(event: string | symbol, listener: Listener): this {
        return this.removeListener(event, listener);
    }

    public removeAllListeners(event?: string | symbol): this {
        const all = this.emitterListeners;
        if (!all) return this;
        if (!all.has("removeListener")) {
            if (event === undefined) all.clear();
            else all.delete(event);
            verboseOnly(() => {
                if (event === undefined) this.emitterLeakWarned?.clear();
                else this.emitterLeakWarned?.delete(event);
            });
            return this;
        }
        // With `removeListener` listeners, remove one by one (latest first) so that each removal is reported.
        if (event === undefined) {
            // as `events`: string-named events only; symbol-named ones are dropped by the `clear()` below, unreported
            for (const name of Array.from(all.keys())) {
                if (typeof name === "string" && name !== "removeListener") this.removeAllListeners(name);
            }
            this.removeAllListeners("removeListener");
            all.clear();
            verboseOnly(() => this.emitterLeakWarned?.clear());
            return this;
        }
        const list = all.get(event);
        if (list) {
            for (let i = list.length - 1; i >= 0; i--) this.removeListener(event, list[i]);
        }
        return this;
    }

    public emit(event: string | symbol, ...args: any[]): boolean {
        const list = this.emitterListeners?.get(event);
        if (!list) {
            if (event === "error") {
                const error = args[0];
                if (error instanceof Error) throw error;
                const unhandled = new Error("Unhandled error." + (error ? ` (${error.message})` : ""));
                (unhandled as Error & { context?: unknown }).context = error;
                throw unhandled;
            }
            return false;
        }
        // `list` is never changed in place (see `emitterListeners`), so this runs exactly the listeners registered
        // when the emit started.
        for (const listener of list) {
            Reflect.apply(listener, this, args);
        }
        return true;
    }

    public listeners(event: string | symbol): Listener[] {
        return (this.emitterListeners?.get(event) ?? []).map(unwrap);
    }

    public rawListeners(event: string | symbol): Listener[] {
        return [...(this.emitterListeners?.get(event) ?? [])];
    }

    public listenerCount(event: string | symbol): number {
        return this.emitterListeners?.get(event)?.length ?? 0;
    }

    public eventNames(): (string | symbol)[] {
        return [...(this.emitterListeners?.keys() ?? [])];
    }

    public setMaxListeners(n: number): this {
        if (typeof n !== "number" || n < 0 || Number.isNaN(n)) {
            throw new RangeError(
                `The value of "n" is out of range. It must be a non-negative number. Received ${String(n)}.`,
            );
        }
        this.emitterMaxListeners = n;
        return this;
    }

    public getMaxListeners(): number {
        return this.emitterMaxListeners ?? DEFAULT_MAX_LISTENERS;
    }

    private addRegistration(event: string | symbol, registered: Listener, listener: Listener, prepend: boolean): this {
        checkListener(listener);
        this.emitterListeners ??= new Map();
        if (this.emitterListeners.has("newListener")) {
            this.emit("newListener", event, unwrap(registered));
        }
        const list = this.emitterListeners.get(event);
        if (!list) this.emitterListeners.set(event, [registered]);
        else this.emitterListeners.set(event, prepend ? [registered, ...list] : [...list, registered]);
        // The warning of `events` 3.3.0 (`_addListener`): more than `getMaxListeners()` listeners (0 = no limit).
        // Verbose build only: the whole call, check included, is removed from the shipped `lib/`.
        verboseOnly(() => {
            const max = this.getMaxListeners();
            const count = this.listenerCount(event);
            if (max > 0 && count > max && !this.emitterLeakWarned?.has(event)) {
                (this.emitterLeakWarned ??= new Set()).add(event);
                // oxlint-disable-next-line no-console -- the console, as the `events` package warned
                console.warn(
                    `Possible EventEmitter memory leak detected. ${count} ${String(event)} listeners added. ` +
                        "Use emitter.setMaxListeners() to increase limit",
                );
            }
        });
        return this;
    }

    private onceWrapper(event: string | symbol, listener: Listener): OnceWrapper {
        let fired = false;
        const wrapper = ((...args: any[]): unknown => {
            if (fired) return undefined;
            this.removeListener(event, wrapper);
            fired = true;
            return Reflect.apply(listener, this, args);
        }) as OnceWrapper;
        wrapper.listener = listener;
        return wrapper;
    }
}
