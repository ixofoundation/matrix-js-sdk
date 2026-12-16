/*
Copyright 2025 The Matrix.org Foundation C.I.C.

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

import { DebugLogger, logger } from "../../src/logger.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

describe("logger", () => {
    it("should log to console by default", () => {
        vi.spyOn(console, "debug").mockReturnValue(undefined);
        logger.debug("test1");
        logger.log("test2");

        expect(console.debug).toHaveBeenCalledWith("test1");
        expect(console.debug).toHaveBeenCalledWith("test2");
    });

    it("should allow creation of child loggers which add a prefix", () => {
        vi.spyOn(console, "debug").mockReturnValue(undefined);

        const childLogger = logger.getChild("[prefix1]");
        childLogger.debug("test1");
        expect(console.debug).toHaveBeenCalledWith("[prefix1]", "test1");

        const grandchildLogger = childLogger.getChild("[prefix2]");
        grandchildLogger.debug("test2");
        expect(console.debug).toHaveBeenCalledWith("[prefix1][prefix2]", "test2");
    });

    // The IXO fork replaced `loglevel` with a small console logger. These tests pin the behaviour that `loglevel`
    // had with the configuration the SDK gave it (level DEBUG, `log` as `debug`, console looked up per call).
    it("sends info, warn and error to the matching console method, with the prefix", () => {
        const info = vi.spyOn(console, "info").mockReturnValue(undefined);
        const warn = vi.spyOn(console, "warn").mockReturnValue(undefined);
        const error = vi.spyOn(console, "error").mockReturnValue(undefined);
        const child = logger.getChild("[p]");

        logger.info("i1", 1);
        child.info("i2");
        logger.warn("w1");
        child.warn("w2", { a: 1 });
        logger.error("e1");
        child.error("e2");

        expect(info.mock.calls).toEqual([
            ["i1", 1],
            ["[p]", "i2"],
        ]);
        expect(warn.mock.calls).toEqual([["w1"], ["[p]", "w2", { a: 1 }]]);
        expect(error.mock.calls).toEqual([["e1"], ["[p]", "e2"]]);
    });

    it("prints nothing for trace (the SDK logger runs at debug level)", () => {
        const trace = vi.spyOn(console, "trace").mockReturnValue(undefined);
        const debug = vi.spyOn(console, "debug").mockReturnValue(undefined);
        const log = vi.spyOn(console, "log").mockReturnValue(undefined);
        logger.trace("t");
        logger.getChild("[c]").trace("t");
        expect(trace).not.toHaveBeenCalled();
        expect(debug).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
    });

    it("looks up the console method on every call, not once at creation", () => {
        const child = logger.getChild("[late]");
        const replacement = vi.fn();
        const original = console.warn;
        console.warn = replacement;
        try {
            child.warn("after replacement");
        } finally {
            console.warn = original;
        }
        expect(replacement).toHaveBeenCalledWith("[late]", "after replacement");
    });

    it("does not add an empty prefix", () => {
        const debug = vi.spyOn(console, "debug").mockReturnValue(undefined);
        logger.getChild("").debug("x");
        expect(debug).toHaveBeenCalledWith("x");
    });

    it("prefixes lines when a method is called detached from its logger", () => {
        const debug = vi.spyOn(console, "debug").mockReturnValue(undefined);
        const detached = logger.getChild("[d]").debug;
        detached("x");
        expect(debug).toHaveBeenCalledWith("[d]", "x");
    });
});

describe("DebugLogger", () => {
    it("should handle empty log messages", () => {
        const mockTarget = vi.fn();
        const logger = new DebugLogger(mockTarget as any);
        logger.info();
        expect(mockTarget).toHaveBeenCalledTimes(1);
        expect(mockTarget).toHaveBeenCalledWith("[INFO] ");
    });

    it("should handle logging an Error", () => {
        const mockTarget = vi.fn();
        const logger = new DebugLogger(mockTarget as any);

        // If there is a stack and a message, we use the stack.
        const error = new Error("I am an error");
        logger.error(error);
        expect(mockTarget).toHaveBeenCalledTimes(1);
        expect(mockTarget).toHaveBeenCalledWith(expect.stringMatching(/^\[ERROR\] Error: I am an error\n\s*at/));

        mockTarget.mockClear();

        // If there is only a message, we use that.
        error.stack = undefined;
        logger.error(error);
        expect(mockTarget).toHaveBeenCalledTimes(1);
        expect(mockTarget).toHaveBeenCalledWith("[ERROR] I am an error");
    });

    it("should handle logging an object", () => {
        const mockTarget = vi.fn();
        const logger = new DebugLogger(mockTarget as any);

        const obj = { a: 1 };
        logger.warn(obj);
        expect(mockTarget).toHaveBeenCalledTimes(1);
        expect(mockTarget).toHaveBeenCalledWith("[WARN] %O", obj);
    });
});
