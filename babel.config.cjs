// IXO fork: modern output. The browser floor is the one Next.js 16 builds for by default ("baseline widely
// available", March 2023): Chrome/Edge 111, Firefox 111, Safari 16.4. At that floor every syntax feature used in
// `src/` is native (class fields, object spread/rest, optional chaining, `??`, async/await, numeric separators), so
// preset-env lowers nothing and no `@babel/runtime` helper is emitted. Class fields keep define semantics, as the
// removed `plugin-transform-class-properties` (non-loose) gave. `spec/unit/build-output.spec.ts` guards this.
// Apps that bundle `lib/` again must not lower it (Yo: esbuild `target`; Portal: Next's default browserslist).
const browserTargets = { chrome: "111", edge: "111", firefox: "111", safari: "16.4" };

module.exports = {
    sourceMaps: true,
    presets: [
        [
            "@babel/preset-env",
            {
                targets: browserTargets,
                modules: false,
            },
        ],
        [
            "@babel/preset-typescript",
            {
                rewriteImportExtensions: true,
            },
        ],
    ],
    plugins: [
        [
            "@babel/plugin-transform-typescript",
            {
                allowDeclareFields: true,
            },
        ],
        // IXO fork: debug-level log calls are left out of the shipped lib/ (`pnpm build:verbose` keeps them).
        ...(require("node:process").env.MATRIX_SDK_KEEP_DEBUG_LOGS
            ? []
            : ["./scripts/babel-plugin-strip-debug-logs.cjs"]),
    ],
};
