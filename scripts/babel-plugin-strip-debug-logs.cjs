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
 * Babel plugin (IXO fork): removes debug-level log calls, and the strings they build, from the shipped `lib/`.
 *
 * Removed: expression statements (and arrow-function expression bodies) that call `debug`, `log`, `info` or `trace`
 * on a logger (`logger`, `log`, `prefixedLogger`, or any `<expr>.logger` / `<expr>.prefixedLogger`), calls to
 * the local `debuglog(...)` helpers, and calls to local `verboseOnly(...)` helpers (checks that only the verbose
 * build makes, such as the event emitter's listener-leak warning). `warn` and `error` calls are always kept.
 *
 * A call is left alone when one of its arguments could change state (assignment, `++`/`--`, `await`, `yield`,
 * `delete`): removing it would change behaviour. `spec/unit/build/strip-debug-logs.spec.ts` asserts that no such
 * call exists in `src/` today, so every debug-level call is in fact removed.
 *
 * The source is unchanged, so upstream merges stay easy, and the tests (which run against `src/`) still see the
 * calls. `pnpm build:verbose` builds a `lib/` with all log calls kept, for debugging.
 */

"use strict";

const STRIPPED_LEVELS = new Set(["debug", "log", "info", "trace"]);
const LOGGER_NAMES = new Set(["logger", "log", "prefixedLogger"]);
const LOGGER_PROPERTIES = new Set(["logger", "prefixedLogger"]);
const DEBUGLOG_HELPERS = new Set(["debuglog", "verboseOnly"]);

/** Whether `node` (the object a log method is called on) is a logger. */
function isLoggerReceiver(t, node) {
    if (t.isIdentifier(node)) return LOGGER_NAMES.has(node.name);
    if (t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.property)) {
        return LOGGER_PROPERTIES.has(node.property.name);
    }
    return false;
}

/** Whether `node` is a call of a debug-level log method or of a `debuglog` helper. */
function isDebugLogCall(t, node) {
    if (!t.isCallExpression(node)) return false;
    const callee = node.callee;
    if (t.isIdentifier(callee)) return DEBUGLOG_HELPERS.has(callee.name);
    return (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property) &&
        STRIPPED_LEVELS.has(callee.property.name) &&
        isLoggerReceiver(t, callee.object)
    );
}

/** Whether any argument of `callPath` contains an expression that changes state. */
function argumentsChangeState(callPath) {
    let found = false;
    const visitor = {
        "AssignmentExpression|UpdateExpression|AwaitExpression|YieldExpression"(path) {
            found = true;
            path.stop();
        },
        "UnaryExpression"(path) {
            if (path.node.operator === "delete") {
                found = true;
                path.stop();
            }
        },
        // A nested function's body does not run when the arguments are evaluated.
        "Function"(path) {
            path.skip();
        },
    };
    for (const arg of callPath.get("arguments")) {
        if (arg.isFunction()) continue;
        arg.traverse(visitor);
        if (found) return true;
        if (
            arg.isAssignmentExpression() ||
            arg.isUpdateExpression() ||
            arg.isAwaitExpression() ||
            arg.isYieldExpression() ||
            (arg.isUnaryExpression() && arg.node.operator === "delete")
        ) {
            return true;
        }
    }
    return false;
}

module.exports = function stripDebugLogs({ types: t }) {
    return {
        name: "ixo-strip-debug-logs",
        visitor: {
            ExpressionStatement(path) {
                const expression = path.get("expression");
                if (isDebugLogCall(t, expression.node) && !argumentsChangeState(expression)) {
                    path.remove();
                }
            },
            ArrowFunctionExpression(path) {
                const body = path.get("body");
                if (isDebugLogCall(t, body.node) && !argumentsChangeState(body)) {
                    body.replaceWith(t.blockStatement([]));
                }
            },
        },
    };
};
