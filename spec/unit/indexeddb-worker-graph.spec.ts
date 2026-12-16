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

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/*
 * The IndexedDB store worker (`src/indexeddb-worker.ts`) is bundled by apps into its own Web Worker script. A single
 * value import of a heavy module from anything it reaches (for example `models/event.ts`, which reaches the client,
 * or `utils.ts`, which carries the homoglyph table) puts a second copy of most of the SDK into that script. These
 * tests walk the worker's value-import graph from the TypeScript sources, the way a bundler would.
 */

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));

/** Module specifiers that `file` imports or re-exports as values (type-only imports are erased by the compiler). */
function valueImports(file: string): string[] {
    const source = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        false,
        ts.ScriptKind.TS,
    );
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
            if (specifier.startsWith(".")) {
                queue.push(path.resolve(path.dirname(file), specifier));
            } else {
                packages.add(specifier.startsWith("@") ? specifier.split("/", 2).join("/") : specifier.split("/")[0]);
            }
        }
    }
    return {
        files: [...files].map((f) => path.relative(SRC, f).replaceAll("\\", "/")).sort(),
        packages: [...packages].sort(),
    };
}

describe("IndexedDB store worker import graph", () => {
    const graph = valueImportGraph("indexeddb-worker.ts");

    it("reaches the store backend and the sync accumulator", () => {
        // guards the walker itself: if it found nothing, the assertions below would pass trivially
        expect(graph.files).toEqual(
            expect.arrayContaining([
                "indexeddb-worker.ts",
                "store/indexeddb-store-worker.ts",
                "store/indexeddb-local-backend.ts",
                "sync-accumulator.ts",
                "receipt-accumulator.ts",
            ]),
        );
    });

    it.each([
        "client.ts",
        "matrix.ts",
        "models/event.ts",
        "models/room.ts",
        "models/thread.ts",
        "utils.ts",
        "utils/homoglyph.ts",
        "utils/homoglyph-data.ts",
        "@types/event.ts",
        "http-api/index.ts",
        "crypto-api/index.ts",
    ])("does not reach %s", (file) => {
        expect(graph.files).not.toContain(file);
    });

    it("uses no third-party package other than loglevel", () => {
        expect(graph.packages).toEqual(["loglevel"]);
    });

    it("reaches exactly these files", () => {
        // Change this list only for a small, deliberate addition: everything here ends up in the worker bundle.
        expect(graph.files).toEqual([
            "@types/read_receipts.ts",
            "@types/sync.ts",
            "NamespacedValue.ts",
            "indexeddb-helpers.ts",
            "indexeddb-worker.ts",
            "logger.ts",
            "models/sticky.ts",
            "receipt-accumulator.ts",
            "store/indexeddb-local-backend.ts",
            "store/indexeddb-store-worker.ts",
            "sync-accumulator.ts",
            "utils/leaf.ts",
        ]);
    });
});
