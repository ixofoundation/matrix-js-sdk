# IXO fork of matrix-js-sdk (45.2.0-ixo.4)

This branch is a slimmed copy of matrix-js-sdk **v45.2.0**, made for two IXO apps. It keeps the npm name
`matrix-js-sdk` so the apps need no code change, but it is **not** a general-purpose SDK: a large part of the
upstream public API is removed.

- Upstream: https://github.com/matrix-org/matrix-js-sdk, tag `v45.2.0` (Apache-2.0, see `LICENSE`).
- This fork: https://github.com/ixofoundation/matrix-js-sdk, branch `v45.2.0-ixo`, release tag `v45.2.0-ixo.4`.
- The crypto wasm it is meant to run with: https://github.com/ixofoundation/matrix-sdk-crypto-wasm, release
  `v18.9.2-ixo.1` (same JS API as the published 18.9.2; see that repository's `IXO-FORK.md`).

## Why the fork exists

The IXO Portal and the Yo wallet ship this SDK to browsers. Upstream 45.2.0 carries many subsystems neither app
uses (legacy calls, sliding sync, OAuth, widgets, polls, ...) and several dependencies, so it costs a lot of download
and start-up time. Measured on 12 Dec 2026 (esbuild, gzip):

| Bundle                        | upstream 45.2.0 | this fork | change |
| ----------------------------- | --------------: | --------: | -----: |
| Portal main SDK graph         |        278.2 KB |  100.1 KB |  -64 % |
| Portal IndexedDB store worker |        235.3 KB |    5.8 KB |  -98 % |
| Yo People engine (real build) |        222.7 KB |  120.5 KB |  -46 % |

Sync processing uses 25 to 41 % less CPU than wave 1 of the fork, and the first live sync comes about one round trip
after start instead of four.

## Who may use it

Only the **IXO Portal**, the **Yo wallet** and **Jambo** (ixofoundation/jambo, since 45.2.0-ixo.4, Dec 2026). Every
removal was checked against the source of the Portal and Yo, `@ixo/matrix-crdt` and the Portal's editor package. For
Jambo, every SDK method it calls was checked to exist in the fork, and its browser suite (sign-in, Data Store,
encrypted chat, reload) passed on it. Any other consumer must do the same check first (see "Restoring a removed
feature"). Do not publish this package to npm under the name `matrix-js-sdk`.

## Browser floor

`lib/` is native ES2022 for **Chrome/Edge 111, Firefox 111 and Safari 16.4** (no `@babel/runtime`, class fields
not lowered). Next 16's default browserslist is exactly that. An app that bundles `lib/` again must not lower it
(Yo: esbuild `target`; Portal: no browserslist older than Chrome 91 / Safari 14.1 / Firefox 90). Older browsers fail
to parse the code (Yo shows "Chats with people need a newer browser").

Jambo (Next 12, which does not compile `node_modules`) ships `lib/` as it is to Chrome 85 / Safari 14.1 /
Firefox 79. That works because `lib/` uses no syntax newer than class fields, static fields and `??=` (checked for
45.2.0-ixo.4). Jambo adds `Promise.withResolvers` itself. A release that uses newer syntax (`#private`, static
blocks, regex lookbehind) breaks Jambo: tell its maintainers first.

## What was removed

Restore any of these by copying the files back from the tag (see "Restoring a removed feature").

| Group                             | What is gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedded widget client            | `embedded.ts`, `createRoomWidgetClient` (the apps host widgets with their own `matrix-widget-api`; `MatrixError.asWidgetApiErrorData()` stays)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Sliding sync                      | `sliding-sync.ts`, `sliding-sync-sdk.ts`, the `slidingSync` option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| QR sign-in                        | `rendezvous/**`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| OAuth / OIDC                      | `oauth/**`, token refresh through OAuth, `getAuthMetadata`, the OAuth branch of `logout`. Without an OAuth config the token handling is unchanged: an unknown token logs out                                                                                                                                                                                                                                                                                                                                                                                                              |
| File trees (MSC3089)              | `MSC3089TreeSpace`, `MSC3089Branch` and their client methods                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Legacy WebRTC calls               | 1:1 and group `MatrixCall`/`GroupCall`, call event handlers, media handler, call stats. Kept: TURN polling (`getTurnServers`, `checkTurnServers`, `TurnServers*` events), `supportsMatrixCall()`, `CallErrorCode` (`lib/webrtc/call`), the call event content types. `forceTURN`, `iceCandidatePoolSize`, `fallbackICEServerAllowed` are accepted and ignored                                                                                                                                                                                                                             |
| MatrixRTC join side               | `MembershipManager`, encryption managers, key transports, join/leave of `MatrixRTCSession`. Kept: the read side (`matrixRTC.getRoomSession(room).memberships`, `MembershipsChanged`, `MatrixRTCSessionManager`, `CallMembership`, LiveKit transport types), `sendRtcDecline`, delayed and sticky events                                                                                                                                                                                                                                                                                   |
| Invites ignorer, retention        | `client.ignoredInvites`, `models/invites-ignorer.ts`, message retention (MSC1763)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Unused classes                    | `TimelineWindow`, `InteractiveAuth` (types and `AuthType` kept), `RoomHierarchy`, `AutoDiscovery.findClientConfig`/`fromDiscoveryConfig` (`getRawClientConfig` kept)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Polls, beacons, extensible events | `models/poll.ts`, `models/beacon.ts`, `extensible_events_v1/**` parsers, `Room.polls`, `RoomState.beacons`, `MatrixEvent.unstableExtensibleEvent`. The event type constants stay; `RoomStateEvent.BeaconLiveness` stays as a value (never emitted) because the Portal mirrors that enum                                                                                                                                                                                                                                                                                                   |
| Dead members                      | 227 members neither app uses, among them: identity server / 3PID, extended profiles, mutual rooms, server-side `search`, SSO/CAS/login-token helpers, Synapse admin, third-party lookups, tag helpers, presence setters, legacy send helpers, room upgrade helpers, `syncLeftRooms`, delayed-event management, `getRefreshToken`, `getTurnServersExpiry`, `Room.getDefaultRoomName`, 17 `RustCrypto` members (`setDeviceVerified`, `crossSignDevice`, `resetEncryption`, ...), legacy `MatrixEvent` key getters. The full list is in the commit "Slim fork wave 2" (diff against the tag) |
| Glob helpers                      | `PushProcessor.getPushRuleGlobRegex` (deprecated, backtracking `RegExp`) and `utils.globToRegexp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| MSC fall-backs                    | threads, thread notifications, relations recursion and intentional mentions use the stable names only (servers need Matrix v1.4+; Synapse 1.140 and 1.165 advertise up to v1.12 / v1.17)                                                                                                                                                                                                                                                                                                                                                                                                  |
| Root exports                      | `LocalStorageCryptoStore` is no longer exported from the package root (the deep path still works); `matrix-js-sdk/src/*` is no longer an export path                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Replaced dependencies

The only runtime dependency left is `@matrix-org/matrix-sdk-crypto-wasm` (pinned `18.9.2`; the apps override it with
the IXO build, see "How the apps install it").

| Upstream dependency                                    | Now                                                                                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `re2js`                                                | `src/utils/glob.ts`: linear bit-parallel glob matcher for push rules; same results as re2js on 3.6 M random and hostile cases and on every code point for case folding |
| `matrix-events-sdk`                                    | `NamespacedValue`/`UnstableValue` copied; poll parsing removed with polls                                                                                              |
| `unhomoglyph`                                          | packed table in `src/utils/homoglyph-data.ts` (generated by `scripts/generate-homoglyph-table.ts`; dev dependency only)                                                |
| `events` (arrived through `matrix-widget-api`)         | `src/models/event-emitter.ts` (compared with `events` on 400 random operation sequences)                                                                               |
| `loglevel`                                             | a small console logger in `src/logger.ts` (debug level, prefix per child logger)                                                                                       |
| `another-json`                                         | `src/utils/canonical-json.ts` (all quirks kept)                                                                                                                        |
| `bs58`                                                 | base58 for the recovery key in `src/crypto-api/recovery-key.ts`                                                                                                        |
| `content-type`                                         | `parseMediaType` in `src/http-api/utils.ts`                                                                                                                            |
| `p-retry`                                              | removed with its only (unused) caller                                                                                                                                  |
| `@babel/runtime`, `matrix-widget-api`, `sdp-transform` | not needed any more                                                                                                                                                    |

The replaced packages stay as dev dependencies where the comparison tests use them.

## Behaviour differences an app can notice

- **No SDK `debug`/`log`/`info`/`trace` lines** in the shipped `lib/`: the build strips them
  (`scripts/babel-plugin-strip-debug-logs.cjs`). `warn` and `error` stay. Use the verbose build to get them back.
- The "possible EventEmitter memory leak" console warning exists only in the verbose build. `setMaxListeners` still
  works. Where `events` threw a `TypeError` from `removeAllListeners(name)` after a `removeListener` listener changed
  the list, the own emitter does not.
- Start-up requests (`/versions`, push rules, filter, capabilities, first `/sync`) go out in parallel. The order in
  which data is processed and events are emitted is unchanged (proven by an ordering harness, see "Tests").
- The sync filter id is remembered per user, device and definition (`{ id, device, definition }`), so a cold start
  reuses it without a `GET /filter`.
- The libolm-to-Rust crypto migration and the legacy crypto stores load on demand (only when the legacy store passed
  in holds data).
- Case-insensitive push-rule matching uses the browser's Unicode case tables (re2js carried Unicode 17 tables). On a
  browser with an older Unicode version, letters added since then match only their exact case.
- On hostile push-rule input the glob matcher is linear but up to about 26 times slower than re2js (about 10 ms per
  keyword rule for a 64 KB hostile message).
- With the IXO crypto wasm, passing X.509 options (`caCertsPem`, `x509Signer`, `x509Validity`) to crypto set-up
  rejects. Neither app passes them.

## New option: `cryptoReady`

`startClient({ cryptoReady })` takes the app's crypto set-up promise (the running `initRustCrypto(...)`). The
start-up requests and the first `/sync` go out at once, while the crypto wasm loads; nothing returned is processed
(no room built, no to-device message handed to crypto, no event decrypted, no sync state reported) until the
promise resolves. Crypto then sees every sync exactly as if it had been set up first. If the promise rejects, the
client stops without processing anything and `startClient` rejects with that error. Without the option the start is
as before. The start then takes about max(wasm load, network) instead of wasm load + network. Yo uses it; the Portal
can adopt it (described in `results/sdk-wave2-integration.md` of the bundle-slim report, section 8).

## Entry points

`exports` in `package.json` (the package is `"sideEffects"`-marked, so bundlers drop what is not imported):

| Import                                        | What                                                           |
| --------------------------------------------- | -------------------------------------------------------------- |
| `matrix-js-sdk`                               | everything kept (browser: `lib/browser-index.js`)              |
| `matrix-js-sdk/client`                        | `createClient`, `MatrixClient`, start options                  |
| `matrix-js-sdk/types`                         | event types, enums and other type-only modules                 |
| `matrix-js-sdk/models`                        | `Room`, `MatrixEvent`, `RoomMember`, ... and their event enums |
| `matrix-js-sdk/errors`                        | `MatrixError`, `ConnectionError`, ...                          |
| `matrix-js-sdk/store-indexeddb`               | `IndexedDBStore`, `IndexedDBCryptoStore`                       |
| `matrix-js-sdk/crypto-api`                    | the crypto API types and helpers                               |
| `matrix-js-sdk/worker`                        | the IndexedDB store worker                                     |
| `matrix-js-sdk/content-repo`                  | `getHttpUriForMxc`                                             |
| `matrix-js-sdk/lib/*` (with or without `.js`) | every built module, as before                                  |

## Build, test, check

Needs Node 22+ and **pnpm 12.18.0 exactly** (`devEngines`). If your pnpm is another version:

```sh
mkdir -p ~/tools/pnpm12 && (cd ~/tools/pnpm12 && npm init -y && npm i pnpm@12.18.0)
export PATH="$HOME/tools/pnpm12/node_modules/.bin:$PATH"
```

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build            # lib/ without debug logs (what is released)
pnpm build:verbose    # lib/ with every log call and the listener-leak warning, for debugging only
pnpm lint:types       # tsc
pnpm lint:js          # oxlint + oxfmt --check
pnpm lint:knip        # unused files, exports and dependencies
pnpm test             # vitest: 113 files, 2,472 tests pass at 45.2.0-ixo.4
pnpm pack             # matrix-js-sdk-<version>.tgz, the release asset
```

Tests worth knowing:

- `spec/unit/utils/glob.spec.ts`: the glob matcher against re2js vectors, hostile patterns with a time bound.
- `spec/integ/matrix-client-startup.spec.ts`: parallel start-up and `cryptoReady`.
- `spec/integ/crypto/crypto.spec.ts` "decrypts every encrypted event of a sync timeline": the decrypt regression
  guard (live sync, cold start, warm start from the saved sync).
- `spec/unit/indexeddb-worker-graph.spec.ts`: the worker may import only its 12 files.
- `spec/unit/package-shape.spec.ts`: `sideEffects` list, entry points, exports.
- `spec/unit/build-output.spec.ts`: `lib/` keeps modern syntax.
- Some tests are at their 5 s limit on a loaded machine (`matrix-client.spec.ts` well-known and TURN polling). Run a
  failing file alone before treating it as a failure.

The start-up ordering harness (`startup-order.mjs`, kept with the bundle-slim report, not in this repository) runs
hundreds of response orders against `lib/` and checks that processing order and final state equal upstream's. Run it
after any change to `client.ts` start-up or `sync.ts`.

## Lesson: removed code can carry side effects (two decrypt regressions)

Twice, deleting unused features silently stopped decryption:

1. Wave 1 removed the legacy VoIP call event handler. In browsers it decrypted every timeline event after each live
   sync, only to look for call events.
2. Wave 2 removed polls. `Room.processPollEvents`, called for every sync timeline batch, decrypted every encrypted
   event while looking for polls.

The SDK's own lazy path (`Room.decryptCriticalEvents`) only decrypts from the user's read receipt on. With both side
effects gone, older messages (your own first) stayed "waiting for keys" after a reload. 45.2.0-ixo.4 restores the
behaviour on purpose: `SyncApi.decryptTimelineEvents` walks each sync timeline batch oldest first and awaits
`decryptEventIfNeeded` per encrypted event, where upstream did. The Portal's room view hid the bug because its
pagination handler decrypts the whole timeline itself.

So, before removing anything: search the removed code for `decryptEventIfNeeded`, `attemptDecryption`, crypto
calls, `.on(`/`.once(` listeners, timers and emitted events, and ask what else relied on them. A test that refuses
`/messages` (so nothing paginates) is needed to see decryption bugs in the Portal.

## Restoring a removed feature

1. Find what was removed: `git diff v45.2.0 v45.2.0-ixo.4 --stat`, then `git show v45.2.0:src/<file>` for a deleted
   file, or `git diff v45.2.0 v45.2.0-ixo.4 -- src/<file>` for removed members.
2. Copy the files or members back from the tag on a branch from `v45.2.0-ixo`, with their tests from `spec/`.
3. Re-add any dependency it needs to `package.json` and run `pnpm install` (the lockfile changes).
4. Check the side effects (previous section), run every check above, and bump the version (`45.2.0-ixo.5`).

## Moving to a newer upstream version

1. `git fetch upstream --tags`; create the new version branch at the new tag:
   `git switch -c v<NEW>-ixo v<NEW>` and push it, so pull requests show only IXO's changes.
2. On a work branch from it, replay the IXO commits (`git cherry-pick` the commits of `v45.2.0..v45.2.0-ixo.4`, or
   apply `git diff v45.2.0 v45.2.0-ixo.4`) and resolve conflicts file by file. Most conflicts come from upstream
   changes inside removed code: keep the removal.
3. Look at what upstream added since 45.2.0: new subsystems, new dependencies (each one adds size), new callers of
   removed code, and new side effects in code we remove.
4. Upstream may want a newer crypto wasm (newer matrix-js-sdk versions depend on wasm 19.x). Then rebuild the IXO
   wasm from that version first (see the wasm repository's `IXO-FORK.md`).
5. Re-run the safety checks: type-check both apps against the new `lib/`, the name scan of removed names in both
   apps, the side-effect search, every check in "Build, test, check" and the ordering harness, then the apps' own
   e2e suites (Yo `test/e2e-people-synapse.mjs`, the Portal rig incl. `portal-matrix-reload-decrypt`).
6. Version `<NEW>-ixo.1`, release as below.

## How the apps install it

No npm package: the apps install the release asset of the GitHub release by URL, and override the crypto wasm with
the IXO build so there is exactly one copy of each package. The lockfiles record the sha512 of each file.

Portal (pnpm 11), `package.json` dependency and `pnpm-workspace.yaml` `overrides` (the override also covers
`packages/editor` and `@ixo/matrix-crdt`):

```yaml
overrides:
    matrix-js-sdk: https://github.com/ixofoundation/matrix-js-sdk/releases/download/v45.2.0-ixo.4/matrix-js-sdk-45.2.0-ixo.4.tgz
    "@matrix-org/matrix-sdk-crypto-wasm": https://github.com/ixofoundation/matrix-sdk-crypto-wasm/releases/download/v18.9.2-ixo.1/matrix-org-matrix-sdk-crypto-wasm-18.9.2-ixo.1.tgz
```

Yo wallet (npm), `package.json`:

```json
"dependencies": {
    "@matrix-org/matrix-sdk-crypto-wasm": "https://github.com/ixofoundation/matrix-sdk-crypto-wasm/releases/download/v18.9.2-ixo.1/matrix-org-matrix-sdk-crypto-wasm-18.9.2-ixo.1.tgz",
    "matrix-js-sdk": "https://github.com/ixofoundation/matrix-js-sdk/releases/download/v45.2.0-ixo.4/matrix-js-sdk-45.2.0-ixo.4.tgz"
},
"overrides": { "@matrix-org/matrix-sdk-crypto-wasm": "$@matrix-org/matrix-sdk-crypto-wasm" }
```

Jambo (yarn 1), `package.json`: the same two URLs under `dependencies` and again under `resolutions`.

The fork's own dependency on the wasm stays the registry version `18.9.2`: without the override an app still gets a
working (stock) wasm, and no URL sub-dependency is needed.

## How to release

1. Work on a branch from `v45.2.0-ixo`; open a pull request into `v45.2.0-ixo` in `ixofoundation/matrix-js-sdk`
   (never into `develop`, never into matrix-org). Check `gh auth status` shows the IXO work account first.
2. Bump `version` in `package.json` (`45.2.0-ixo.N`) in the pull request; all checks above must pass.
3. Merge the pull request. On the merged commit: `pnpm install --frozen-lockfile --ignore-scripts && pnpm build &&
   pnpm pack`, note the sha256 of the `.tgz`.
4. Tag the merged commit `v45.2.0-ixo.N` (signed) and push the tag.
5. Create the GitHub release for the tag with the `.tgz` attached and its sha256 in the notes.
6. Install from the release URL in a scratch copy of each app (frozen lockfile, clean store), then update the apps.

GitHub Actions are switched off for this repository (the upstream workflows would otherwise try to run without
upstream's secrets). No workflow publishes to npm on a tag. Keep Actions off unless the workflows are reviewed.
