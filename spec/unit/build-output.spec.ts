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

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/*
 * `lib/` is built with `babel.config.cjs` for a modern browser floor, so that class fields, object spread,
 * optional chaining and async functions stay native: the Babel helpers (`_defineProperty`, `_objectSpread2`, ...)
 * cost measurable CPU during sync processing. These tests compile the real sources with the real config and fail
 * if anything gets lowered again (a new syntax feature, a changed target, a re-added plugin).
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
// typed by hand: the @babel/core type declarations need @types packages the SDK does not install
const babel = require("@babel/core") as {
    transformSync(code: string, options: object): { code?: string | null } | null;
};

function compile(code: string, filename: string): string {
    const out = babel.transformSync(code, {
        cwd: ROOT,
        root: ROOT,
        configFile: path.join(ROOT, "babel.config.cjs"),
        babelrc: false,
        filename,
        sourceMaps: false,
    });
    return out!.code!;
}

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return sourceFiles(p);
        return e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") ? [p] : [];
    });
}

// Names of the helpers Babel emits when it lowers syntax (inlined when `@babel/plugin-transform-runtime` is absent).
const HELPER =
    /\b_(?:defineProperty|objectSpread2?|objectWithoutProperties(?:Loose)?|asyncToGenerator|classPrivate\w+|regenerator\w*|toPropertyKey|toPrimitive|classCallCheck|createClass|inherits|callSuper|wrapNativeSuper|asyncIterator|awaitAsyncGenerator|wrapAsyncGenerator|applyDecs\w*|decorate|extends)\b|\bregeneratorRuntime\b/;

describe("build output (babel.config.cjs)", () => {
    it("keeps modern syntax native", () => {
        const code = compile(
            [
                "class A { x = 1; static y = 2; constructor(private readonly z: number) { this.w = this.z; } w: number; }",
                "class B extends A { q = this.x + 1; }",
                "const o = { ...{ a: 1 }, b: 2 }; const { a, ...rest } = o;",
                "const n = 1_000; const v = o?.a ?? n; let m: number | undefined; m ??= 3;",
                "async function f() { await Promise.resolve(1); for await (const x of [] as any[]) void x; }",
                "export { A, B, rest, v, m, f };",
            ].join("\n"),
            path.join(ROOT, "src", "fixture.ts"),
        );
        expect(code).not.toMatch(HELPER);
        expect(code).not.toContain("@babel/runtime");
        expect(code).toMatch(/^\s*x = 1;$/m);
        expect(code).toMatch(/^\s*static y = 2;$/m);
        expect(code).toMatch(/^\s*q = this\.x \+ 1;$/m);
        expect(code).toContain("...rest");
        expect(code).toContain("?.a ?? n");
        expect(code).toContain("m ??= 3");
        expect(code).toContain("1_000");
        expect(code).toContain("async function f()");
        // Parameter properties are assigned in the constructor body, after the field initialisers: the same order
        // the old `plugin-transform-class-properties` output had.
        expect(code).toMatch(/constructor\(z\) \{\s*this\.z = z;\s*this\.w = this\.z;/);
    });

    it("emits no Babel helper and no @babel/runtime import for any file in src/", { timeout: 180_000 }, () => {
        const offenders: string[] = [];
        for (const file of sourceFiles(path.join(ROOT, "src"))) {
            const code = compile(readFileSync(file, "utf8"), file);
            if (HELPER.test(code) || code.includes("@babel/runtime")) offenders.push(path.relative(ROOT, file));
        }
        expect(offenders).toEqual([]);
    });
});
