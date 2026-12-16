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
 * Tests for the IXO build plugin that removes debug-level log calls from the shipped `lib/`
 * (`scripts/babel-plugin-strip-debug-logs.cjs`).
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const requireFromHere = createRequire(import.meta.url);
// Loaded at run time, not imported: the type declarations of @babel/core need packages this repo does not install.
const { transformSync } = requireFromHere("@babel/core") as {
    transformSync(code: string, options: Record<string, unknown>): { code?: string | null } | null;
};
const plugin: unknown = requireFromHere(path.join(root, "scripts/babel-plugin-strip-debug-logs.cjs"));

function strip(code: string): string {
    return transformSync(code, {
        babelrc: false,
        configFile: false,
        filename: "fixture.ts",
        presets: [["@babel/preset-typescript", {}]],
        plugins: [plugin],
    })!.code!;
}

/**
 * The same transform as the real build (`babel.config.cjs`), for one file of `src/`. Runs in a child process:
 * babel caches a static config file for the life of the process, and `babel.config.cjs` reads the environment.
 */
function buildLikeLib(relPath: string, keepDebugLogs = false): string {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.MATRIX_SDK_KEEP_DEBUG_LOGS;
    if (keepDebugLogs) env.MATRIX_SDK_KEEP_DEBUG_LOGS = "1";
    const script = `
        import { transformFileSync } from "@babel/core";
        const [filename, configFile] = process.argv.slice(1);
        process.stdout.write(transformFileSync(filename, { cwd: ${JSON.stringify(root)}, configFile }).code);
    `;
    return execFileSync(
        process.execPath,
        ["--input-type=module", "-e", script, path.join(root, "src", relPath), path.join(root, "babel.config.cjs")],
        { cwd: root, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
}

describe("strip-debug-logs babel plugin", () => {
    it.each([
        ["logger.debug", `logger.debug("x", a.getId());`],
        ["logger.log", `logger.log("x");`],
        ["logger.info", "logger.info(`room ${room.roomId}`);"],
        ["logger.trace", `logger.trace("x");`],
        ["this.logger.debug", `class A { f() { this.logger.debug("x"); } }`],
        ["this.syncOpts.logger.debug", `class A { f() { this.syncOpts.logger.debug("x", JSON.stringify(o)); } }`],
        ["this.prefixedLogger.info", `class A { f() { this.prefixedLogger.info("x"); } }`],
        ["log.debug", `function f(log) { log.debug("x"); }`],
        ["debuglog", `debuglog("x", y);`],
        ["verboseOnly", `verboseOnly(() => { if (n > 10) console.warn("x"); });`],
    ])("removes %s", (_name, code) => {
        const out = strip(code);
        expect(out).not.toMatch(/\.(debug|log|info|trace)\(|debuglog\(|verboseOnly\(/);
        expect(out).not.toContain(`"x"`);
    });

    it.each([
        ["logger.warn", `logger.warn("kept");`],
        ["logger.error", `logger.error("kept");`],
        ["this.logger.warn", `class A { f() { this.logger.warn("kept"); } }`],
        ["console.debug (not an SDK logger)", `console.debug("kept");`],
        ["other.debug (not a logger)", `other.debug("kept");`],
        ["computed access", `logger["debug"]("kept");`],
        ["used as a value", `const r = logger.debug("kept");`],
        ["returned", `function f() { return logger.debug("kept"); }`],
    ])("keeps %s", (_name, code) => {
        expect(strip(code)).toContain(`"kept"`);
    });

    it.each([
        ["an assignment", `logger.debug("kept", (x = 1));`],
        ["an increment", `logger.debug("kept", i++);`],
        ["an await", `async function f() { logger.debug("kept", await g()); }`],
        ["a delete", `logger.debug("kept", delete o.p);`],
        ["a nested assignment", `logger.debug("kept", [1, (y += 2)]);`],
    ])("keeps a call whose arguments contain %s", (_name, code) => {
        expect(strip(code)).toContain(`"kept"`);
    });

    it("ignores state changes inside a function passed as an argument (they do not run)", () => {
        expect(strip(`logger.debug("gone", () => { x = 1; });`)).not.toContain(`"gone"`);
    });

    it("handles a log call as the only statement of an if / loop / arrow body", () => {
        const out = strip(
            [
                `if (a) logger.debug("gone1"); else logger.warn("kept1");`,
                `for (const x of xs) logger.info("gone2", x);`,
                `p.catch((e) => logger.info("gone3", e));`,
                `p.then(() => logger.warn("kept2"));`,
            ].join("\n"),
        );
        expect(out).not.toMatch(/gone\d/);
        expect(out).toContain(`"kept1"`);
        expect(out).toContain(`"kept2"`);
        // the arrow function stays a function that returns undefined
        expect(out).toMatch(/p\.catch\(\(?e\)? => \{\}\)/);
        // a removed if-branch / loop body leaves a valid statement behind
        expect(out).toMatch(
            /if \(a\) \{\} else logger\.warn|if \(a\) ; else logger\.warn|if \(a\) \{\}\s*else \{?\s*logger\.warn/,
        );
        expect(out).toMatch(/for \(const x of xs\) (\{\}|;)/);
    });

    it("leaves the rest of the statement list unchanged", () => {
        const out = strip(`a(); logger.debug("gone"); b();`);
        expect(out.replace(/\s+/g, "")).toBe("a();b();");
    });

    // these run babel over real sources (one in a child process): slow on a loaded machine
    describe("on the real sources", { timeout: 60_000 }, () => {
        it("removes debug lines from sync.ts, keeps warnings and errors", () => {
            const stripped = buildLikeLib("sync.ts");
            expect(stripped).not.toContain("Got reply from saved sync");
            expect(stripped).toMatch(/\.warn\(/);
            expect(stripped).toMatch(/\.error\(/);
            expect(stripped).not.toMatch(/\.(debug|info|log|trace)\(/);
        });

        it("keeps every log call when built with MATRIX_SDK_KEEP_DEBUG_LOGS (pnpm build:verbose)", () => {
            const verbose = buildLikeLib("sync.ts", true);
            expect(verbose).toContain("Got reply from saved sync");
        });

        it("ships the event emitter's listener-leak warning in the verbose build only", () => {
            const shipped = buildLikeLib("models/event-emitter.ts");
            expect(shipped).not.toContain("Possible EventEmitter memory leak detected.");
            expect(shipped).not.toContain("console.warn");
            expect(shipped).not.toMatch(/\bverboseOnly\(\(/);
            const verbose = buildLikeLib("models/event-emitter.ts", true);
            expect(verbose).toContain("Possible EventEmitter memory leak detected.");
        });

        it("no debug-level log call in src/ has arguments that change state, so all of them are removed", () => {
            // The same rules as the plugin, applied to every source file: count calls the plugin would have to keep.
            const files: string[] = [];
            const walk = (dir: string): void => {
                for (const e of readdirSync(dir, { withFileTypes: true })) {
                    const p = path.join(dir, e.name);
                    if (e.isDirectory()) walk(p);
                    else if (p.endsWith(".ts")) files.push(p);
                }
            };
            walk(path.join(root, "src"));
            const remaining: string[] = [];
            for (const file of files) {
                const out = transformSync(readFileSync(file, "utf8"), {
                    babelrc: false,
                    configFile: false,
                    filename: file,
                    comments: false,
                    presets: [["@babel/preset-typescript", {}]],
                    plugins: [plugin],
                })!.code!;
                for (const m of out.matchAll(
                    /(?:\b(?:logger|log|prefixedLogger)|\.(?:logger|prefixedLogger))\.(?:debug|info|log|trace)\(|\b(?:debuglog|verboseOnly)\(/g,
                )) {
                    remaining.push(`${file.slice(root.length)}: ${out.slice(Math.max(0, m.index - 9), m.index + 80)}`);
                }
            }
            // Only the definitions of the `debuglog` / `verboseOnly` helpers themselves may remain.
            expect(remaining.filter((r) => !/function (?:debuglog|verboseOnly)\(|debuglog = /.test(r))).toEqual([]);
        });
    });
});
