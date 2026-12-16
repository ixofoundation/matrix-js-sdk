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

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import * as barrel from "../../src/matrix";
import * as typesEntry from "../../src/entries/types";
import * as errorsEntry from "../../src/entries/errors";
import * as modelsEntry from "../../src/entries/models";
import * as clientEntry from "../../src/entries/client";
import * as storeEntry from "../../src/entries/store-indexeddb";
import { ClientEvent as ClientEventFromClient } from "../../src/client";
import { ClientEvent as ClientEventFromLeaf } from "../../src/client-constants";
import { RoomEvent as RoomEventFromRoom } from "../../src/models/room";
import { RoomEvent as RoomEventFromLeaf } from "../../src/models/room-constants";
import { THREAD_RELATION_TYPE as ThreadRelFromThread } from "../../src/models/thread";
import { THREAD_RELATION_TYPE as ThreadRelFromLeaf } from "../../src/models/thread-constants";
import { type CryptoStore } from "../../src/crypto/store/base";

/*
 * The package shape that lets bundlers drop what an app does not use:
 *  - `package.json` declares `sideEffects` (only the files that really do something at load time),
 *  - the narrow entry points (`src/entries/*`, `exports` in package.json) re-export the same objects as `matrix.ts`,
 *  - enums and constants that leaf importers want live in leaf modules, and the models do not import the client.
 * The graph tests walk value imports in the TypeScript sources, the way a bundler would.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC = path.join(ROOT, "src");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

const rel = (f: string): string => path.relative(SRC, f).replaceAll("\\", "/");
const parse = (file: string): ts.SourceFile =>
    ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** Module specifiers that `file` imports or re-exports as values (type-only imports are erased by the compiler). */
function valueImports(file: string): string[] {
    const source = parse(file);
    const specifiers: string[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const clause = node.importClause;
            const typeOnly =
                clause !== undefined &&
                (clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
                    (clause.name === undefined &&
                        clause.namedBindings !== undefined &&
                        ts.isNamedImports(clause.namedBindings) &&
                        clause.namedBindings.elements.length > 0 &&
                        clause.namedBindings.elements.every((e) => e.isTypeOnly)));
            if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
        } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier !== undefined &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            const clause = node.exportClause;
            const typeOnly =
                node.isTypeOnly ||
                (clause !== undefined &&
                    ts.isNamedExports(clause) &&
                    clause.elements.length > 0 &&
                    clause.elements.every((e) => e.isTypeOnly));
            if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
        } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length > 0 &&
            ts.isStringLiteral(node.arguments[0])
        ) {
            specifiers.push(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return specifiers;
}

/** Every SDK source file and third-party package reachable from `entry` through value imports. */
function valueImportGraph(entry: string): { files: string[]; packages: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [path.resolve(SRC, entry)];
    while (queue.length > 0) {
        const file = queue.pop()!;
        if (files.has(file)) continue;
        files.add(file);
        for (const specifier of valueImports(file)) {
            if (specifier.startsWith(".")) queue.push(path.resolve(path.dirname(file), specifier));
            else packages.add(specifier.startsWith("@") ? specifier.split("/", 2).join("/") : specifier.split("/")[0]);
        }
    }
    return { files: [...files].map(rel).sort(), packages: [...packages].sort() };
}

function sourceFiles(dir = SRC): string[] {
    return readdirSync(dir).flatMap((name) => {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) return sourceFiles(p);
        return p.endsWith(".ts") && !p.endsWith(".d.ts") ? [p] : [];
    });
}

/** Modules that must never be reached by a leaf: they load the client, the models or big tables. */
const HEAVY = [
    "client.ts",
    "matrix.ts",
    "sync.ts",
    "models/event.ts",
    "models/room.ts",
    "models/room-state.ts",
    "models/room-member.ts",
    "models/thread.ts",
    "models/event-timeline.ts",
    "models/event-timeline-set.ts",
    "models/relations.ts",
    "models/user.ts",
    "utils.ts",
    "utils/homoglyph-data.ts",
    "http-api/index.ts",
    "webrtc/call.ts",
    "matrixrtc/MatrixRTCSession.ts",
    "matrixrtc/MatrixRTCSessionManager.ts",
];

const LEAVES = [
    "client-constants.ts",
    "sync-constants.ts",
    "models/event-constants.ts",
    "models/event-timeline-constants.ts",
    "models/relations-constants.ts",
    "models/room-constants.ts",
    "models/room-member-constants.ts",
    "models/room-state-constants.ts",
    "models/thread-constants.ts",
    "models/user-constants.ts",
    "webrtc/call-constants.ts",
    "matrixrtc/session-constants.ts",
];

describe("leaf modules", () => {
    it.each(LEAVES)("%s imports nothing but NamespacedValue", (leaf) => {
        const graph = valueImportGraph(leaf);
        expect(graph.packages).toEqual([]);
        expect(graph.files.filter((f) => f !== leaf)).toEqual(
            leaf === "models/thread-constants.ts" ? ["NamespacedValue.ts"] : [],
        );
    });

    it.each([
        // the error classes validate server responses with `@types/type-guards.ts`, which logs through `logger.ts`
        // (the SDK's own console logger since `loglevel` was removed, so no package)
        ["entries/types.ts", "@types/event.ts", []],
        ["entries/errors.ts", "http-api/errors.ts", []],
    ])("%s reaches no heavy module", (entry, expected, packages) => {
        const graph = valueImportGraph(entry);
        // guards the walker itself
        expect(graph.files).toContain(expected);
        for (const heavy of HEAVY) expect(graph.files).not.toContain(heavy);
        expect(graph.packages).toEqual(packages);
    });

    it("entries/types.ts reaches exactly the leaf modules", () => {
        // Change this list only for a small, deliberate addition: every app that imports one enum may load all of it.
        expect(valueImportGraph("entries/types.ts").files).toEqual([
            "@types/PushRules.ts",
            "@types/auth.ts",
            "@types/beacon.ts",
            "@types/event.ts",
            "@types/extensible_events.ts",
            "@types/location.ts",
            "@types/membership.ts",
            "@types/partials.ts",
            "@types/polls.ts",
            "@types/read_receipts.ts",
            "@types/requests.ts",
            "@types/retention.ts",
            "@types/search.ts",
            "@types/threepids.ts",
            "@types/topic.ts",
            "NamespacedValue.ts",
            "client-constants.ts",
            "entries/types.ts",
            "extensible_events_v1/NamespacedValue.ts",
            "extensible_events_v1/utilities.ts",
            "http-api/interface.ts",
            "http-api/method.ts",
            "http-api/prefix.ts",
            "interactive-auth.ts",
            "matrixrtc/session-constants.ts",
            "models/device.ts",
            "models/event-constants.ts",
            "models/event-status.ts",
            "models/event-timeline-constants.ts",
            "models/profile-keys.ts",
            "models/relations-constants.ts",
            "models/room-constants.ts",
            "models/room-member-constants.ts",
            "models/room-state-constants.ts",
            "models/thread-constants.ts",
            "models/user-constants.ts",
            "sync-constants.ts",
            "types.ts",
            "version-support.ts",
            "webrtc/call-constants.ts",
        ]);
    });

    it.each([
        "models/event.ts",
        "models/room.ts",
        "models/room-state.ts",
        "models/room-member.ts",
        "models/thread.ts",
        "models/event-timeline-set.ts",
        "models/relations.ts",
        "models/read-receipt.ts",
        "models/room-receipts.ts",
        "models/compare-event-ordering.ts",
        "filter.ts",
        "store/memory.ts",
        "store/indexeddb.ts",
        "entries/models.ts",
        "entries/store-indexeddb.ts",
    ])("%s does not load the client", (file) => {
        const graph = valueImportGraph(file);
        expect(graph.files).toContain(file);
        expect(graph.files).not.toContain("client.ts");
        expect(graph.files).not.toContain("matrix.ts");
    });
});

describe("the moved values are the same objects as before", () => {
    it("is re-exported from the old home", () => {
        expect(ClientEventFromClient).toBe(ClientEventFromLeaf);
        expect(RoomEventFromRoom).toBe(RoomEventFromLeaf);
        // a server-controlled value: there must be one instance, whichever module the client sets it through
        expect(ThreadRelFromThread).toBe(ThreadRelFromLeaf);
    });

    it.each([
        ["types", typesEntry],
        ["errors", errorsEntry],
        ["models", modelsEntry],
        ["client", clientEntry],
        ["store-indexeddb", storeEntry],
    ] as [string, Record<string, unknown>][])("matrix-js-sdk/%s exports the main entry point's objects", (_, entry) => {
        const names = Object.keys(entry);
        expect(names.length).toBeGreaterThan(0);
        const shared = names.filter((n) => n in barrel);
        // most of every entry is also in the main entry point; all of those must be identical
        expect(shared.length).toBeGreaterThan(names.length / 2);
        for (const n of shared) expect([n, entry[n]]).toEqual([n, (barrel as Record<string, unknown>)[n]]);
        for (const n of shared) expect(entry[n] === (barrel as Record<string, unknown>)[n]).toBe(true);
    });

    it("matrix-js-sdk/types exports no class (only enums, constants and the small type guards of `@types/`)", () => {
        const classes = Object.entries(typesEntry)
            .filter(
                ([, value]) => typeof value === "function" && /^class\b/.test(Function.prototype.toString.call(value)),
            )
            .map(([name]) => name);
        expect(classes).toEqual([]);
        expect(typeof typesEntry.EventType).toBe("object");
        expect(typeof typesEntry.RoomEvent).toBe("object");
    });

    it("createClient of matrix-js-sdk/client uses the factory set through the main entry point", () => {
        const store = {} as CryptoStore;
        barrel.setCryptoStoreFactory(() => store);
        try {
            const opts = { baseUrl: "https://example.org" } as Parameters<typeof clientEntry.createClient>[0];
            const client = clientEntry.createClient(opts);
            expect(client).toBeInstanceOf(barrel.MatrixClient);
            expect(opts.cryptoStore).toBe(store);
            client.stopClient();
        } finally {
            barrel.setCryptoStoreFactory(() => new barrel.MemoryCryptoStore());
        }
    });
});

describe("side effects", () => {
    /** Top-level statements that run code at load time (anything but declarations, imports and exports). */
    function loadTimeStatements(file: string): string[] {
        return parse(file)
            .statements.filter(
                (st) =>
                    !ts.isImportDeclaration(st) &&
                    !ts.isExportDeclaration(st) &&
                    !ts.isImportEqualsDeclaration(st) &&
                    !ts.isInterfaceDeclaration(st) &&
                    !ts.isTypeAliasDeclaration(st) &&
                    !ts.isFunctionDeclaration(st) &&
                    !ts.isEnumDeclaration(st) &&
                    !ts.isModuleDeclaration(st) &&
                    !ts.isClassDeclaration(st) &&
                    !ts.isVariableStatement(st) &&
                    !ts.isEmptyStatement(st),
            )
            .map((st) => st.getText().slice(0, 60));
    }

    /** `new` and calls in module-scope initialisers that a bundler cannot drop because they are not marked pure. */
    function unmarkedInitialisers(file: string): string[] {
        const source = parse(file);
        const text = source.getFullText();
        const out: string[] = [];
        const check = (e: ts.Expression): void => {
            while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e))
                e = e.expression;
            if (ts.isConditionalExpression(e)) {
                check(e.whenTrue);
                check(e.whenFalse);
                return;
            }
            if (
                (ts.isNewExpression(e) || ts.isCallExpression(e)) &&
                !/[#@]__PURE__/.test(text.slice(e.getFullStart(), e.getStart(source)))
            ) {
                out.push(e.getText(source).slice(0, 60));
            }
        };
        for (const st of source.statements) {
            if (ts.isVariableStatement(st)) {
                for (const d of st.declarationList.declarations) if (d.initializer) check(d.initializer);
            } else if (ts.isClassDeclaration(st)) {
                for (const m of st.members) {
                    const isStatic = ts
                        .getModifiers?.(m as ts.HasModifiers)
                        ?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
                    if (ts.isPropertyDeclaration(m) && isStatic && m.initializer) check(m.initializer);
                }
            }
        }
        return out;
    }

    const declared = (pkg.sideEffects as string[]).filter((p) => p.startsWith("./src/")).map((p) => p.slice(6));

    it("package.json lists exactly the source files that run code at load time", () => {
        const withEffects = sourceFiles()
            .filter((f) => loadTimeStatements(f).length > 0)
            .map(rel)
            .sort();
        expect(withEffects).toEqual([...declared].sort());
    });

    it("lists every such file in both src/ and lib/", () => {
        const libs = (pkg.sideEffects as string[]).filter((p) => p.startsWith("./lib/")).map((p) => p.slice(6));
        expect(libs.sort()).toEqual(declared.map((p) => p.replace(/\.ts$/, ".js")).sort());
    });

    it("marks module-scope constructions as pure outside those files", () => {
        const found: string[] = [];
        for (const f of sourceFiles()) {
            if (declared.includes(rel(f))) continue;
            for (const s of unmarkedInitialisers(f)) found.push(`${rel(f)}: ${s}`);
        }
        expect(found).toEqual([]);
    });

    it("keeps the main entry point a pure re-export module", () => {
        const statements = parse(path.join(SRC, "matrix.ts")).statements;
        expect(statements.every((st) => ts.isExportDeclaration(st) || ts.isImportDeclaration(st))).toBe(true);
    });
});

describe("package.json exports", () => {
    /** lib/x.js -> src/x.ts, lib/x.d.ts -> src/x.ts */
    const srcOf = (libPath: string): string =>
        path.join(
            ROOT,
            libPath
                .replace(/^\.\/lib\//, "src/")
                .replace(/\.d\.ts$/, ".ts")
                .replace(/\.js$/, ".ts"),
        );

    const exportsMap = pkg.exports as Record<string, string | Record<string, string>>;

    it.each(Object.entries(exportsMap).filter(([k]) => !k.includes("*")))(
        "%s points at a module that exists",
        (key, target) => {
            const targets = typeof target === "string" ? [target] : Object.values(target);
            for (const t of targets) {
                if (t === "./package.json") expect(existsSync(path.join(ROOT, "package.json"))).toBe(true);
                else expect([key, existsSync(srcOf(t))]).toEqual([key, true]);
            }
        },
    );

    it("gives TypeScript's node10 resolution the same declarations through typesVersions", () => {
        const subpaths = Object.entries(exportsMap).filter(
            ([k]) => k !== "." && !k.startsWith("./lib/") && !k.startsWith("./src/") && k !== "./package.json",
        );
        const typesVersions = pkg.typesVersions["*"] as Record<string, string[]>;
        expect(Object.keys(typesVersions).sort()).toEqual(subpaths.map(([k]) => k.slice(2)).sort());
        for (const [key, target] of subpaths) {
            expect(typesVersions[key.slice(2)]).toEqual([(target as Record<string, string>).types]);
        }
    });

    it("keeps every deep import working: lib/*, lib/*.js and the directory indexes", () => {
        expect(exportsMap["./lib/*.js"]).toEqual({ types: "./lib/*.d.ts", default: "./lib/*.js" });
        expect(exportsMap["./lib/*"]).toEqual({ types: "./lib/*.d.ts", default: "./lib/*.js" });
        const indexDirs = sourceFiles()
            .filter((f) => path.basename(f) === "index.ts" && path.dirname(f) !== SRC)
            .map((f) => rel(path.dirname(f)));
        for (const dir of indexDirs) {
            expect([dir, exportsMap[`./lib/${dir}`]]).toEqual([
                dir,
                { types: `./lib/${dir}/index.d.ts`, default: `./lib/${dir}/index.js` },
            ]);
        }
    });

    it("keeps the root entry point as it was (browser build in browsers)", () => {
        expect(exportsMap["."]).toEqual({
            types: "./lib/index.d.ts",
            browser: "./lib/browser-index.js",
            default: "./lib/index.js",
        });
        expect(pkg.main).toBe("./lib/index.js");
        expect(pkg.browser).toBe("./lib/browser-index.js");
    });
});
