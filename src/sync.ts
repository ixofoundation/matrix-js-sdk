/*
Copyright 2015 - 2023 The Matrix.org Foundation C.I.C.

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

/*
 * TODO:
 * This class mainly serves to take all the syncing logic out of client.js and
 * into a separate file. It's all very fluid, and this class gut wrenches a lot
 * of MatrixClient props (e.g. http). Given we want to support WebSockets as
 * an alternative syncing API, we may want to have a proper syncing interface
 * for HTTP and WS at some point.
 */

import type { SyncCryptoCallbacks, SyncCryptoChanges } from "./common-crypto/CryptoBackend.ts";
import { type SyncUserProfile, User } from "./models/user.ts";
import { Room } from "./models/room.ts";
import { NotificationCountType, RoomEvent } from "./models/room-constants.ts";
import { deepCopy, noUnsafeEventProps, unsafeProp } from "./utils.ts";
import { Filter } from "./filter.ts";
import { EventTimeline } from "./models/event-timeline.ts";
import { logger, type Logger } from "./logger.ts";
import { type IStoredClientOpts, type MatrixClient, type ResetTimelineCallback } from "./client.ts";
import { ClientEvent, PendingEventOrdering } from "./client-constants.ts";
import {
    type IEphemeral,
    type IInvitedRoom,
    type IInviteState,
    type IJoinedRoom,
    type IKnockedRoom,
    type ILeftRoom,
    type IMinimalEvent,
    type IRoomEvent,
    type IStateEvent,
    type IStrippedState,
    type ISyncResponse,
    type ITimeline,
    type IToDeviceEvent,
    type ReceivedToDeviceMessage,
} from "./sync-accumulator.ts";
import { MatrixEvent } from "./models/event.ts";
import { type MatrixError, Method } from "./http-api/index.ts";
import { type ISavedSync } from "./store/index.ts";
import { EventType } from "./@types/event.ts";
import { type IPushRules } from "./@types/PushRules.ts";
import { type IMarkerFoundOptions } from "./models/room-state.ts";
import { RoomStateEvent } from "./models/room-state-constants.ts";
import { RoomMemberEvent } from "./models/room-member-constants.ts";
import { type IEventsResponse } from "./@types/requests.ts";
import { UNREAD_THREAD_NOTIFICATIONS } from "./@types/sync.ts";
import { Feature, ServerSupport } from "./feature.ts";
import { KnownMembership } from "./@types/membership.ts";
import { SyncState } from "./sync-constants.ts";
export { SyncState } from "./sync-constants.ts";

// /sync requests allow you to set a timeout= but the request may continue
// beyond that and wedge forever, so we need to track how long we are willing
// to keep open the connection. This constant is *ADDED* to the timeout= value
// to determine the max time we're willing to wait.
const BUFFER_PERIOD_MS = 80 * 1000;

// Number of consecutive failed syncs that will lead to a syncState of ERROR as opposed
// to RECONNECTING. This is needed to inform the client of server issues when the
// keepAlive is successful but the server /sync fails.
const FAILED_SYNC_ERROR_THRESHOLD = 3;

// Room versions where "insertion", "batch", and "marker" events are controlled
// by power-levels. MSC2716 is supported in existing room versions but they
// should only have special meaning when the room creator sends them.
const MSC2716_ROOM_VERSIONS = ["org.matrix.msc2716v3"];

function getFilterName(userId: string, suffix?: string): string {
    // scope this on the user ID because people may login on many accounts
    // and they all need to be stored!
    return `FILTER_SYNC_${userId}` + (suffix ? "_" + suffix : "");
}

/** Marks `promise` as handled (whoever awaits it still sees a rejection) and returns it unchanged. */
function markHandled<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {});
    return promise;
}

/**
 * Resolves in a new task, that is after every promise reaction that is queued now and all that those
 * queue. A message channel rather than a timer: browsers hold back the timers of a tab in the
 * background (to once a second, later once a minute), and a start-up must not wait for that.
 */
function nextTask(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof MessageChannel !== "function") {
            setTimeout(resolve, 0);
            return;
        }
        const channel = new MessageChannel();
        channel.port1.onmessage = (): void => {
            channel.port1.close();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}

/**
 * Options passed into the constructor of SyncApi by MatrixClient
 */
export interface SyncApiOptions {
    /**
     * If crypto is enabled on our client, callbacks into the crypto module
     */
    cryptoCallbacks?: SyncCryptoCallbacks;

    /**
     * The same, asked each time sync data is processed; takes the place of `cryptoCallbacks`.
     * {@link MatrixClient#startClient} builds the sync loop at once, where it used to build it after
     * a round trip to the server (`/versions`): crypto that an app sets up in that time (it should be
     * set up before `startClient` is called, or passed as still running in `cryptoReady`) still
     * receives every sync.
     */
    getCryptoCallbacks?: () => SyncCryptoCallbacks | undefined;

    /**
     * A function which is called
     * with a room ID and returns a boolean. It should return 'true' if the SDK can
     * SAFELY remove events from this room. It may not be safe to remove events if
     * there are other references to the timelines for this room.
     */
    canResetEntireTimeline?: ResetTimelineCallback;

    /** Logger instance to use for writing debug logs. */
    logger: Logger;

    /**
     * Settles once the client knows what the server supports (`/versions`, thread support), which is
     * also when {@link MatrixClient#startClient} resolves. {@link SyncApi#sync} sends its start-up
     * requests without waiting for it, but builds no default filter and processes no sync data
     * (saved or live), so reports no sync state, before it has settled and the caller of
     * `startClient` has had its turn. Must never reject.
     */
    serverSupportReady?: Promise<void>;

    /**
     * The app's crypto set-up, still running when {@link MatrixClient#startClient} was called (see
     * `IStartClientOpts.cryptoReady`). Like {@link SyncApiOptions#serverSupportReady}, it holds
     * processing (saved and live sync data) and every sync state of the start, not the requests. If
     * it rejects, the loop stops without processing anything and without reporting a state.
     */
    cryptoReady?: Promise<unknown>;
}

interface ISyncOptions {
    filter?: string;
    hasSyncedBefore?: boolean;
}

export interface ISyncStateData {
    /**
     * The matrix error if `state=ERROR`.
     */
    error?: Error;
    /**
     * The 'since' token passed to /sync.
     *    `null` for the first successful sync since this client was
     *    started. Only present if `state=PREPARED` or
     *    `state=SYNCING`.
     */
    oldSyncToken?: string;
    /**
     * The 'next_batch' result from /sync, which
     *    will become the 'since' token for the next call to /sync. Only present if
     *    `state=PREPARED</code> or <code>state=SYNCING`.
     */
    nextSyncToken?: string;
    /**
     * True if we are working our way through a
     *    backlog of events after connecting. Only present if `state=SYNCING`.
     */
    catchingUp?: boolean;
    fromCache?: boolean;
}

export enum SetPresence {
    Offline = "offline",
    Online = "online",
    Unavailable = "unavailable",
}

interface ISyncParams {
    "filter"?: string;
    "timeout": number;
    "since"?: string;
    "full_state"?: boolean;
    "set_presence"?: SetPresence;
    "_cacheBuster"?: string | number; // not part of the API itself
    "org.matrix.msc4222.use_state_after"?: boolean; // https://github.com/matrix-org/matrix-spec-proposals/pull/4222
}

type WrappedRoom<T> = T & {
    room: Room;
    isBrandNewRoom: boolean;
};

/** add default settings to an IStoredClientOpts */
export function defaultClientOpts(opts?: IStoredClientOpts): IStoredClientOpts {
    return {
        initialSyncLimit: 8,
        resolveInvitesToProfiles: false,
        pollTimeout: 30 * 1000,
        pendingEventOrdering: PendingEventOrdering.Chronological,
        threadSupport: false,
        ...opts,
    };
}

export function defaultSyncApiOpts(syncOpts: SyncApiOptions): SyncApiOptions {
    return {
        canResetEntireTimeline: (_roomId): boolean => false,
        ...syncOpts,
    };
}

export class SyncApi {
    private readonly opts: IStoredClientOpts;
    private readonly syncOpts: SyncApiOptions;

    private _peekRoom: Room | null = null;
    private currentSyncRequest?: Promise<ISyncResponse>;
    private abortController?: AbortController;
    private syncState: SyncState | null = null;
    private catchingUp = false;
    private running = false;
    private keepAliveTimer?: ReturnType<typeof setTimeout>;
    private connectionReturnedResolvers?: PromiseWithResolvers<boolean>;
    private notifEvents: MatrixEvent[] = []; // accumulator of sync events in the current sync response
    private failedSyncCount = 0; // Number of consecutive failed /sync requests
    private presence?: SetPresence;
    /** The filter whose id the sync loop uses, kept to create it again if the server rejects the id. */
    private syncFilter?: Filter;
    /** Whether {@link SyncApi#recreateRejectedFilter} has already found out, in this sync loop, if the server has the filter. */
    private rejectedFilterChecked = false;
    /** The `filter` parameter of the last /sync request sent: a filter id or an inline JSON filter. */
    private lastRequestFilter?: string;
    /** The recovery in progress after a start-up request failed, see {@link SyncApi#recoverFromSyncStartupError}. */
    private startupRecovery?: Promise<void>;
    /** Whether a start-up request (push rules, filter) has failed and been retried. */
    private startupRecovered = false;
    /** Made on first use, see {@link SyncApi#processingReady}. */
    private processingGate?: Promise<void>;
    /** Resolved by {@link SyncApi#stop}: a stopped loop does not wait for the start-up gate. */
    private readonly stopped = Promise.withResolvers<void>();
    /** Set as soon as {@link SyncApiOptions#cryptoReady} has rejected. */
    private cryptoFailed = false;

    /** The crypto module's callbacks, if crypto is enabled: see {@link SyncApiOptions#getCryptoCallbacks}. */
    private get cryptoCallbacks(): SyncCryptoCallbacks | undefined {
        return this.syncOpts.getCryptoCallbacks ? this.syncOpts.getCryptoCallbacks() : this.syncOpts.cryptoCallbacks;
    }

    /** See {@link SyncApiOptions#serverSupportReady}. */
    private get serverSupportReady(): Promise<void> {
        return this.syncOpts.serverSupportReady ?? Promise.resolve();
    }

    /**
     * What processing sync data (saved or live) waits for: the server's features being known, as
     * before the start-up requests ran side by side, and then one task more.
     *
     * The features: thread handling reads them (`Thread.hasServerSide*`, `canSupport`), and an app's
     * sync listener may.
     *
     * The task: `startClient` resolves on the same promise. An app that awaits `startClient()` and
     * only then listens for the sync state must not miss the first one, as it could not when
     * `startClient` returned before the store had been read. In a new task, the code after that
     * `await` has run, however many async functions it is wrapped in.
     *
     * And the app's crypto, when it was still being set up at `startClient` ({@link SyncApiOptions#cryptoReady}):
     * to-device messages (room keys), device lists and encrypted events go to crypto only, and the
     * rooms and their events exist only once it is ready. Rejects if the crypto set-up failed.
     */
    private get processingReady(): Promise<void> {
        const { serverSupportReady, cryptoReady } = this.syncOpts;
        if (!serverSupportReady && !cryptoReady) return Promise.resolve();
        if (!this.processingGate) {
            this.processingGate = markHandled(Promise.all([serverSupportReady, cryptoReady]).then(nextTask));
        }
        return this.processingGate;
    }

    /**
     * Waits for {@link SyncApi#processingReady}, or for the loop to be stopped, whichever comes first.
     * @returns `ready` when sync data may be processed; `stopped` when the loop was stopped (by
     * {@link SyncApi#stop}); `failed` when the crypto set-up failed, after which the loop has stopped.
     */
    private waitForProcessing(): Promise<"ready" | "stopped" | "failed"> {
        return this.waitForGate(this.processingReady);
    }

    /** {@link SyncApi#waitForProcessing} for any part of the gate: `gate` rejects when crypto failed. */
    private async waitForGate(gate: Promise<unknown>): Promise<"ready" | "stopped" | "failed"> {
        const result = await Promise.race([
            gate.then(
                () => "ready" as const,
                () => "failed" as const,
            ),
            this.stopped.promise.then(() => "stopped" as const),
        ]);
        if (result === "failed" || this.cryptoFailed) {
            if (this.running) this.syncOpts.logger.warn("Crypto set-up failed: the sync loop stops, nothing processed");
            this.stop();
            return "failed";
        }
        return this.running ? result : "stopped";
    }

    /**
     * Construct an entity which is able to sync with a homeserver.
     * @param client - The matrix client instance to use.
     * @param opts - client config options
     * @param syncOpts - sync-specific options passed by the client
     * @internal
     */
    public constructor(
        private readonly client: MatrixClient,
        opts: IStoredClientOpts | undefined,
        syncOpts: SyncApiOptions,
    ) {
        this.opts = defaultClientOpts(opts);
        this.syncOpts = defaultSyncApiOpts(syncOpts);
        // Noted at once (before `startClient`, which awaits the same promise, stops the client), so
        // the loop ends the same way however the failure and the stop interleave with its awaits.
        this.syncOpts.cryptoReady?.catch(() => {
            this.cryptoFailed = true;
        });

        if (client.getNotifTimelineSet()) {
            client.reEmitter.reEmit(client.getNotifTimelineSet()!, [RoomEvent.Timeline, RoomEvent.TimelineReset]);
        }
    }

    public createRoom(roomId: string): Room {
        const room = _createAndReEmitRoom(this.client, roomId, this.opts);

        room.on(RoomStateEvent.Marker, (markerEvent, markerFoundOptions) => {
            this.onMarkerStateEvent(room, markerEvent, markerFoundOptions);
        });

        return room;
    }

    /** When we see the marker state change in the room, we know there is some
     * new historical messages imported by MSC2716 `/batch_send` somewhere in
     * the room and we need to throw away the timeline to make sure the
     * historical messages are shown when we paginate `/messages` again.
     * @param room - The room where the marker event was sent
     * @param markerEvent - The new marker event
     * @param setStateOptions - When `timelineWasEmpty` is set
     * as `true`, the given marker event will be ignored
     */
    private onMarkerStateEvent(
        room: Room,
        markerEvent: MatrixEvent,
        { timelineWasEmpty }: IMarkerFoundOptions = {},
    ): void {
        // We don't need to refresh the timeline if it was empty before the
        // marker arrived. This could be happen in a variety of cases:
        //  1. From the initial sync
        //  2. If it's from the first state we're seeing after joining the room
        //  3. Or whether it's coming from `syncFromCache`
        if (timelineWasEmpty) {
            this.syncOpts.logger.debug(
                `MarkerState: Ignoring markerEventId=${markerEvent.getId()} in roomId=${room.roomId} ` +
                    `because the timeline was empty before the marker arrived which means there is nothing to refresh.`,
            );
            return;
        }

        const isValidMsc2716Event =
            // Check whether the room version directly supports MSC2716, in
            // which case, "marker" events are already auth'ed by
            // power_levels
            MSC2716_ROOM_VERSIONS.includes(room.getVersion()) ||
            // MSC2716 is also supported in all existing room versions but
            // special meaning should only be given to "insertion", "batch",
            // and "marker" events when they come from the room creator
            markerEvent.getSender() === room.getCreator();

        // It would be nice if we could also specifically tell whether the
        // historical messages actually affected the locally cached client
        // timeline or not. The problem is we can't see the prev_events of
        // the base insertion event that the marker was pointing to because
        // prev_events aren't available in the client API's. In most cases,
        // the history won't be in people's locally cached timelines in the
        // client, so we don't need to bother everyone about refreshing
        // their timeline. This works for a v1 though and there are use
        // cases like initially bootstrapping your bridged room where people
        // are likely to encounter the historical messages affecting their
        // current timeline (think someone signing up for Beeper and
        // importing their Whatsapp history).
        if (isValidMsc2716Event) {
            // Saw new marker event, let's let the clients know they should
            // refresh the timeline.
            this.syncOpts.logger.debug(
                `MarkerState: Timeline needs to be refreshed because ` +
                    `a new markerEventId=${markerEvent.getId()} was sent in roomId=${room.roomId}`,
            );
            room.emit(RoomEvent.HistoryImportedWithinTimeline, markerEvent, room);
        } else {
            this.syncOpts.logger.debug(
                `MarkerState: Ignoring markerEventId=${markerEvent.getId()} in roomId=${room.roomId} because ` +
                    `MSC2716 is not supported in the room version or for any room version, the marker wasn't sent ` +
                    `by the room creator.`,
            );
        }
    }

    /**
     * Peek into a room. This will result in the room in question being synced so it
     * is accessible via getRooms(). Live updates for the room will be provided.
     * @param roomId - The room ID to peek into.
     * @param limit - The number of timeline events to initially retrieve.
     * @returns A promise which resolves once the room has been added to the
     * store.
     */
    public peek(roomId: string, limit: number = 20): Promise<Room> {
        if (this._peekRoom?.roomId === roomId) {
            return Promise.resolve(this._peekRoom);
        }

        const client = this.client;
        this._peekRoom = this.createRoom(roomId);
        return this.client.roomInitialSync(roomId, limit).then((response) => {
            if (this._peekRoom?.roomId !== roomId) {
                throw new Error("Peeking aborted");
            }

            // The room may have reached the store some other way while we waited, e.g. /sync returned it because
            // we are joined to it. Replacing it would leave its listeners on a room the store no longer updates.
            const existingRoom = client.getRoom(roomId);
            if (existingRoom) {
                this.stopPeeking();
                return existingRoom;
            }

            // make sure things are init'd
            response.messages = response.messages || { chunk: [] };
            response.messages.chunk = response.messages.chunk || [];
            response.state = response.state || [];

            // FIXME: Mostly duplicated from injectRoomEvents but not entirely
            // because "state" in this API is at the BEGINNING of the chunk
            const oldStateEvents = deepCopy(response.state).map(client.getEventMapper());
            const stateEvents = response.state.map(client.getEventMapper());
            const messages = response.messages.chunk.map(client.getEventMapper());

            // XXX: copypasted from /sync until we kill off this minging v1 API stuff)
            // handle presence events (User objects)
            if (Array.isArray(response.presence)) {
                response.presence.map(client.getEventMapper()).forEach(function (presenceEvent) {
                    let user = client.store.getUser(presenceEvent.getContent().user_id);
                    if (user) {
                        user.setPresenceEvent(presenceEvent);
                    } else {
                        user = User.createUser(presenceEvent.getContent().user_id, client);
                        user.setPresenceEvent(presenceEvent);
                        client.store.storeUser(user);
                    }
                    client.emit(ClientEvent.Event, presenceEvent);
                });
            }

            // set the pagination token before adding the events in case people
            // fire off pagination requests in response to the Room.timeline
            // events.
            if (response.messages.start) {
                this._peekRoom.oldState.paginationToken = response.messages.start;
            }

            // set the state of the room to as it was after the timeline executes
            this._peekRoom.oldState.setStateEvents(oldStateEvents);
            this._peekRoom.currentState.setStateEvents(stateEvents);

            this.resolveInvites(this._peekRoom);
            this._peekRoom.recalculate();

            // roll backwards to diverge old state. addEventsToTimeline
            // will overwrite the pagination token, so make sure it overwrites
            // it with the right thing.
            this._peekRoom.addEventsToTimeline(
                messages.reverse(),
                true,
                true,
                this._peekRoom.getLiveTimeline(),
                response.messages.start,
            );

            client.store.storeRoom(this._peekRoom);
            client.emit(ClientEvent.Room, this._peekRoom);

            this.peekPoll(this._peekRoom);
            return this._peekRoom;
        });
    }

    /**
     * Stop polling for updates in the peeked room. NOPs if there is no room being
     * peeked.
     */
    public stopPeeking(): void {
        this._peekRoom = null;
    }

    /**
     * Do a peek room poll.
     * @param token - from= token
     */
    private peekPoll(peekRoom: Room, token?: string): void {
        if (this._peekRoom !== peekRoom) {
            this.syncOpts.logger.debug("Stopped peeking in room %s", peekRoom.roomId);
            return;
        }

        // FIXME: gut wrenching; hard-coded timeout values
        this.client.http
            .authedRequest<IEventsResponse>(
                Method.Get,
                "/events",
                {
                    room_id: peekRoom.roomId,
                    timeout: String(30 * 1000),
                    from: token,
                },
                undefined,
                {
                    localTimeoutMs: 50 * 1000,
                    abortSignal: this.abortController?.signal,
                },
            )
            .then(
                async (res) => {
                    if (this._peekRoom !== peekRoom) {
                        this.syncOpts.logger.debug("Stopped peeking in room %s", peekRoom.roomId);
                        return;
                    }
                    // We have a problem that we get presence both from /events and /sync
                    // however, /sync only returns presence for users in rooms
                    // you're actually joined to.
                    // in order to be sure to get presence for all of the users in the
                    // peeked room, we handle presence explicitly here. This may result
                    // in duplicate presence events firing for some users, which is a
                    // performance drain, but such is life.
                    // XXX: copypasted from /sync until we can kill this minging v1 stuff.

                    res.chunk
                        .filter(function (e) {
                            return e.type === "m.presence";
                        })
                        .map(this.client.getEventMapper())
                        .forEach((presenceEvent) => {
                            let user = this.client.store.getUser(presenceEvent.getContent().user_id);
                            if (user) {
                                user.setPresenceEvent(presenceEvent);
                            } else {
                                user = User.createUser(presenceEvent.getContent().user_id, this.client);
                                user.setPresenceEvent(presenceEvent);
                                this.client.store.storeUser(user);
                            }
                            this.client.emit(ClientEvent.Event, presenceEvent);
                        });

                    // strip out events which aren't for the given room_id (e.g presence)
                    // and also ephemeral events (which we're assuming is anything without
                    // and event ID because the /events API doesn't separate them).
                    const events = res.chunk
                        .filter(function (e) {
                            return e.room_id === peekRoom.roomId && e.event_id;
                        })
                        .map(this.client.getEventMapper());

                    await peekRoom.addLiveEvents(events, { addToState: true });
                    this.peekPoll(peekRoom, res.end);
                },
                (err) => {
                    this.syncOpts.logger.error("[%s] Peek poll failed: %s", peekRoom.roomId, err);
                    setTimeout(() => {
                        this.peekPoll(peekRoom, token);
                    }, 30 * 1000);
                },
            );
    }

    /**
     * Returns the current state of this sync object
     * @see MatrixClient#event:"sync"
     */
    public getSyncState(): SyncState | null {
        return this.syncState;
    }

    public recoverFromSyncStartupError(savedSyncPromise: Promise<void> | undefined, error: Error): Promise<void> {
        // The push rules and filter requests run at the same time, so both may fail in one outage:
        // the second failure joins the recovery of the first instead of reporting the error again.
        this.startupRecovered = true;
        this.startupRecovery ??= (async (): Promise<void> => {
            // Wait for the saved sync to complete - we send the pushrules and filter requests
            // before the saved sync has finished so they can run in parallel, but only process
            // the results after the saved sync is done. Equivalently, we wait for it to finish
            // before reporting failures from these functions.
            await savedSyncPromise;
            // When the app's crypto was still being set up at `startClient`, the error waits for it too,
            // as it did when crypto had to be set up first: an app sees no sync state of a client whose
            // crypto is not ready. A loop whose crypto set-up failed (or that was stopped meanwhile)
            // reports nothing and retries nothing.
            const cryptoReady = this.syncOpts.cryptoReady;
            if (cryptoReady && (await this.waitForGate(cryptoReady)) !== "ready") throw error;
            const keepaliveProm = this.startKeepAlives();
            this.updateSyncState(SyncState.Error, { error });
            await keepaliveProm;
        })().finally(() => {
            this.startupRecovery = undefined;
        });
        return this.startupRecovery;
    }

    private shouldAbortSync(error: MatrixError): boolean {
        if (error.errcode === "M_UNKNOWN_TOKEN") {
            // The logout already happened, we just need to stop.
            this.syncOpts.logger.warn("Token no longer valid - assuming logout");
            this.stop();
            this.updateSyncState(SyncState.Error, { error });
            return true;
        }
        return false;
    }

    private getPushRules = async (): Promise<void> => {
        try {
            this.syncOpts.logger.debug("Getting push rules...");
            const result = await this.client.getPushRules();
            this.syncOpts.logger.debug("Got push rules");

            this.client.pushRules = result;
        } catch (err) {
            this.syncOpts.logger.error("Getting push rules failed", err);
            if (this.shouldAbortSync(<MatrixError>err)) return;
            // wait for saved sync to complete before doing anything else,
            // otherwise the sync state will end up being incorrect
            this.syncOpts.logger.debug("Waiting for saved sync before retrying push rules...");
            await this.recoverFromSyncStartupError(this.savedSyncPromise, <Error>err);
            return this.getPushRules(); // try again
        }
    };

    private buildDefaultFilter = (): Filter => {
        const filter = new Filter(this.client.credentials.userId);
        if (this.client.canSupport.get(Feature.ThreadUnreadNotifications) !== ServerSupport.Unsupported) {
            filter.setUnreadThreadNotifications(true);
        }
        return filter;
    };

    /**
     * Sets up the sync filter options for lazy loading if enabled,
     * (or force-disables lazy loading entirely if we're a guest).
     */
    private prepareSyncFilterLazyLoading = (): void => {
        this.syncOpts.logger.debug("Prepare lazy loading for sync...");
        if (this.client.isGuest()) {
            this.opts.lazyLoadMembers = false;
        }
        if (this.opts.lazyLoadMembers) {
            this.syncOpts.logger.debug("Enabling lazy load on sync filter...");
            if (!this.opts.filter) {
                this.opts.filter = this.buildDefaultFilter();
            }
            this.opts.filter.setLazyLoadMembers(true);
        }
    };

    /**
     * Preare sync filter options for the unstable MSC4429 user profile fields if enabled.
     */
    private prepareSyncFilterUserProfiles = async (): Promise<void> => {
        if (this.opts.unstableMSC4429SyncUserProfileFields?.length) {
            this.syncOpts.logger.debug("Enabling EXPERIMENTAL user profiles on sync filter...");
            if (!this.opts.filter) {
                this.opts.filter = this.buildDefaultFilter();
            }
            this.opts.filter.setUnstableMSC4429SyncUserProfiles(
                this.opts.unstableMSC4429SyncUserProfileFields,
                await this.client.doesServerSupportUnstableFeature("org.matrix.msc4429.stable"),
            );
        }
    };

    private storeClientOptions = async (): Promise<void> => {
        try {
            this.syncOpts.logger.debug("Storing client options...");
            await this.client.storeClientOptions();
            this.syncOpts.logger.debug("Stored client options");
        } catch (err) {
            this.syncOpts.logger.error("Storing client options failed", err);
            throw err;
        }
    };

    private getFilter = async (
        filter: Filter,
    ): Promise<{
        filterId?: string;
        filter?: Filter;
    }> => {
        this.syncOpts.logger.debug("Getting filter...");

        let filterId: string;
        try {
            filterId = await this.client.getOrCreateFilter(getFilterName(this.client.credentials.userId!), filter);
        } catch (err) {
            this.syncOpts.logger.error("Getting filter failed", err);
            if (this.shouldAbortSync(<MatrixError>err)) return {};
            // wait for saved sync to complete before doing anything else,
            // otherwise the sync state will end up being incorrect
            this.syncOpts.logger.debug("Waiting for saved sync before retrying filter...");
            await this.recoverFromSyncStartupError(this.savedSyncPromise, <Error>err);
            return this.getFilter(filter); // try again
        }
        return { filter, filterId };
    };

    private savedSyncPromise?: Promise<void>;

    /**
     * Main entry point
     */
    public async sync(): Promise<void> {
        this.running = true;
        this.abortController = new AbortController();

        globalThis.window?.addEventListener?.("online", this.onOnline, false);

        if (this.client.isGuest()) {
            // no push rules for guests, no access to POST filter for guests.
            // Processing the sync may need the server's features (thread support) and crypto.
            if ((await this.waitForProcessing()) === "failed") return;
            return this.doSync({});
        }

        // Pull the saved sync token out first, before the worker starts sending
        // all the sync data which could take a while. This will let us send our
        // first incremental sync request before we've processed our saved data.
        this.syncOpts.logger.debug("Getting saved sync token...");
        const savedSyncTokenPromise = this.client.store.getSavedSyncToken().then((tok) => {
            this.syncOpts.logger.debug("Got saved sync token");
            return tok;
        });

        this.savedSyncPromise = this.client.store
            .getSavedSync()
            .then(async (savedSync) => {
                this.syncOpts.logger.debug(`Got reply from saved sync, exists? ${!!savedSync}`);
                if (savedSync) {
                    // Reading the store did not need the server's features or crypto, processing rooms
                    // does (encrypted events in it are decrypted as they are built).
                    // Stopped while waiting (stopClient during the start), or crypto failed: a stopped
                    // loop builds no rooms and reports no state.
                    if ((await this.waitForProcessing()) !== "ready") return;
                    return this.syncFromCache(savedSync);
                }
            })
            .catch((err) => {
                this.syncOpts.logger.error("Getting saved sync failed", err);
            });

        // We need to do one-off checks before we can begin the /sync loop.
        // These are:
        //   1) We need to get push rules so we can check if events should bing as we get
        //      them from /sync.
        //   2) We need to get/create a filter which we can use for /sync.
        //   3) We need to prepare lazy loading for sync
        //   4) We need to store the client options
        // They do not depend on each other, so they run at the same time. They are needed to
        // *process* the first /sync response, not to *send* the request: an initial sync uses an
        // inline filter, and an incremental one only waits for the filter id, which is known
        // without a request when the stored id matches the definition (see getOrCreateFilter).
        // A promise awaited only later is marked as handled now, so that it rejecting in the
        // meantime is not reported as unhandled; awaiting it below still throws.
        const pushRulesPromise = markHandled(this.getPushRules());

        if (!this.opts.filter) {
            // The default filter depends on the server's features.
            await this.serverSupportReady;
            // Stopped while waiting (stopClient during the start): no filter is made and nothing
            // is sent; the loop below reports STOPPED and ends.
            if (!this.running) return this.doSync({});
        }
        this.prepareSyncFilterLazyLoading();
        await this.prepareSyncFilterUserProfiles();
        const storeOptionsPromise = markHandled(this.storeClientOptions());

        const syncFilter = this.opts.filter ?? this.buildDefaultFilter();
        this.syncFilter = syncFilter;
        const filterPromise = markHandled(this.getFilter(syncFilter));

        // Now start the first sync request: this can also take a while so if we set
        // it going now, we can wait for it to finish while we process our saved sync data.
        let firstRequestFailed = false;
        let sendFirstRequest: (() => Promise<ISyncResponse>) | undefined;
        if (!this.currentSyncRequest) {
            let firstSyncFilter: string | undefined;
            const savedSyncToken = await savedSyncTokenPromise;

            if (savedSyncToken) {
                firstSyncFilter = (await filterPromise).filterId;
                if (firstSyncFilter === undefined) return; // bail, getFilter failed
                this.syncOpts.logger.debug("Sending first sync request...");
            } else {
                this.syncOpts.logger.debug("Sending initial sync request...");
                const initialFilter = this.buildDefaultFilter();
                // A copy: the timeline limit is for this one request, not for the filter that
                // getFilter uploads at the same time for the requests after it.
                initialFilter.setDefinition(deepCopy(syncFilter.getDefinition()));
                initialFilter.setTimelineLimit(this.opts.initialSyncLimit!);
                // Use an inline filter, no point uploading it for a single usage
                firstSyncFilter = JSON.stringify(initialFilter.getDefinition());
            }

            // Send this first sync request here so we can then wait for the saved
            // sync data to finish processing before we process the results of this one.
            // Not when stopped while the token or the filter id was awaited (stopClient during the start).
            if (this.running) {
                sendFirstRequest = (): Promise<ISyncResponse> =>
                    markHandled(this.doSyncRequest({ filter: firstSyncFilter }, savedSyncToken));
                this.currentSyncRequest = sendFirstRequest();
                this.currentSyncRequest.catch(() => {
                    firstRequestFailed = true;
                });
            }
        }

        await pushRulesPromise;
        await storeOptionsPromise;
        const { filterId, filter } = await filterPromise;
        if (!filter) return; // bail, getFilter failed

        // reset the notifications timeline to prepare it to paginate from
        // the current point in time.
        // The right solution would be to tie /sync pagination tokens into
        // /notifications API somehow.
        this.client.resetNotifTimelineSet();

        // Live sync data, like the saved sync, is processed only once the server's features are known
        // and the app's crypto is ready. The first response waits in `currentSyncRequest` until then.
        // Crypto failed: the loop has stopped; the held response is dropped unprocessed (its to-device
        // messages come again, as no later `since` acknowledged them) and no state is reported.
        if ((await this.waitForProcessing()) === "failed") return;
        // Now wait for the saved sync to finish...
        this.syncOpts.logger.debug("Waiting for saved sync before starting sync processing...");
        await this.savedSyncPromise;
        // When the checks above had to recover from errors (an offline start), a first request that
        // failed meanwhile is stale: the same request is sent again at once, as it was when the request
        // was only sent after the checks, instead of going through a reconnect cycle for that old
        // error. The same request: an initial sync keeps its inline filter with the initial limit
        // (left to the loop, it would be asked with the filter id, so with the filter's own limit).
        if (firstRequestFailed && this.startupRecovered) {
            this.currentSyncRequest = this.running ? sendFirstRequest?.() : undefined;
        }
        // process the first sync request and continue syncing with the normal filterId
        return this.doSync({ filter: filterId });
    }

    /**
     * Stops the sync object from syncing.
     */
    public stop(): void {
        this.syncOpts.logger.debug("SyncApi.stop");
        // It is necessary to check for the existance of
        // globalThis.window AND globalThis.window.removeEventListener.
        // Some platforms (e.g. React Native) register globalThis.window,
        // but do not have globalThis.window.removeEventListener.
        globalThis.window?.removeEventListener?.("online", this.onOnline, false);
        this.running = false;
        this.stopped.resolve();
        this.abortController?.abort();
        if (this.keepAliveTimer) {
            clearTimeout(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }

    /**
     * Retry a backed off syncing request immediately. This should only be used when
     * the user <b>explicitly</b> attempts to retry their lost connection.
     * @returns True if this resulted in a request being retried.
     */
    public retryImmediately(): boolean {
        if (!this.connectionReturnedResolvers) {
            return false;
        }
        this.startKeepAlives(0);
        return true;
    }
    /**
     * Process a single set of cached sync data.
     * @param savedSync - a saved sync that was persisted by a store. This
     * should have been acquired via client.store.getSavedSync().
     */
    private async syncFromCache(savedSync: ISavedSync): Promise<void> {
        this.syncOpts.logger.debug("sync(): not doing HTTP hit, instead returning stored /sync data");

        const nextSyncToken = savedSync.nextBatch;

        // Set sync token for future incremental syncing
        this.client.store.setSyncToken(nextSyncToken);

        // No previous sync, set old token to null
        const syncEventData: ISyncStateData = {
            nextSyncToken,
            catchingUp: false,
            fromCache: true,
        };

        const data: ISyncResponse = {
            next_batch: nextSyncToken,
            rooms: savedSync.roomsData,
            account_data: {
                events: savedSync.accountData,
            },
        };

        try {
            await this.processSyncResponse(syncEventData, data);
        } catch (e) {
            this.syncOpts.logger.error("Error processing cached sync", e);
        }

        this.updateSyncState(SyncState.Prepared, syncEventData);
    }

    /**
     * Invoke me to do /sync calls
     */
    private async doSync(syncOptions: ISyncOptions): Promise<void> {
        while (this.running) {
            const syncToken = this.client.store.getSyncToken();

            let data: ISyncResponse;
            try {
                if (!this.currentSyncRequest) {
                    this.currentSyncRequest = this.doSyncRequest(syncOptions, syncToken);
                }
                data = await this.currentSyncRequest;
            } catch (e) {
                if (await this.recreateRejectedFilter(<MatrixError>e, syncOptions)) continue;
                const abort = await this.onSyncError(<MatrixError>e);
                if (abort) return;
                continue;
            } finally {
                this.currentSyncRequest = undefined;
            }

            // set the sync token NOW *before* processing the events. We do this so
            // if something barfs on an event we can skip it rather than constantly
            // polling with the same token.
            this.client.store.setSyncToken(data.next_batch);

            // Reset after a successful sync
            this.failedSyncCount = 0;

            const syncEventData = {
                oldSyncToken: syncToken ?? undefined,
                nextSyncToken: data.next_batch,
                catchingUp: this.catchingUp,
            };

            try {
                await this.processSyncResponse(syncEventData, data);
            } catch (e) {
                // log the exception with stack if we have it, else fall back
                // to the plain description
                this.syncOpts.logger.error("Caught /sync error", e);

                // Emit the exception for client handling
                this.client.emit(ClientEvent.SyncUnexpectedError, <Error>e);
            }

            // Persist after processing as `unsigned` may get mutated
            // with an `org.matrix.msc4023.thread_id`
            await this.client.store.setSyncData(data);

            // update this as it may have changed
            syncEventData.catchingUp = this.catchingUp;

            // emit synced events
            if (!syncOptions.hasSyncedBefore) {
                this.updateSyncState(SyncState.Prepared, syncEventData);
                syncOptions.hasSyncedBefore = true;
            }

            // tell the crypto module to do its processing. It may block (to do a
            // /keys/changes request).
            const cryptoCallbacks = this.cryptoCallbacks;
            if (cryptoCallbacks) {
                cryptoCallbacks.onSyncCompleted(syncEventData);
            }

            // keep emitting SYNCING -> SYNCING for clients who want to do bulk updates
            this.updateSyncState(SyncState.Syncing, syncEventData);

            if (this.client.store.wantsSave()) {
                // tell databases that everything is now in a consistent state and can be saved.
                await this.client.store.save();
            }
        }

        if (!this.running) {
            this.syncOpts.logger.debug("Sync no longer running: exiting.");
            if (this.connectionReturnedResolvers) {
                this.connectionReturnedResolvers.reject();
                this.connectionReturnedResolvers = undefined;
            }
            this.updateSyncState(SyncState.Stopped);
        }
    }

    private doSyncRequest(syncOptions: ISyncOptions, syncToken: string | null): Promise<ISyncResponse> {
        const qps = this.getSyncParams(syncOptions, syncToken);
        this.lastRequestFilter = qps.filter;
        return this.client.http.authedRequest<ISyncResponse>(Method.Get, "/sync", qps as any, undefined, {
            localTimeoutMs: qps.timeout + BUFFER_PERIOD_MS,
            abortSignal: this.abortController?.signal,
        });
    }

    private getSyncParams(syncOptions: ISyncOptions, syncToken: string | null): ISyncParams {
        let timeout = this.opts.pollTimeout!;

        if (this.getSyncState() !== SyncState.Syncing || this.catchingUp) {
            // unless we are happily syncing already, we want the server to return
            // as quickly as possible, even if there are no events queued. This
            // serves two purposes:
            //
            // * When the connection dies, we want to know asap when it comes back,
            //   so that we can hide the error from the user. (We don't want to
            //   have to wait for an event or a timeout).
            //
            // * We want to know if the server has any to_device messages queued up
            //   for us. We do that by calling it with a zero timeout until it
            //   doesn't give us any more to_device messages.
            this.catchingUp = true;
            timeout = 0;
        }

        let filter = syncOptions.filter;
        if (this.client.isGuest() && !filter) {
            filter = this.getGuestFilter();
        }

        const qps: ISyncParams = {
            filter,
            timeout,
            "org.matrix.msc4222.use_state_after": true,
        };

        if (this.opts.disablePresence) {
            qps.set_presence = SetPresence.Offline;
        } else if (this.presence !== undefined) {
            qps.set_presence = this.presence;
        }

        if (syncToken) {
            qps.since = syncToken;
        } else {
            // use a cachebuster for initialsyncs, to make sure that
            // we don't get a stale sync
            // (https://github.com/vector-im/vector-web/issues/1354)
            qps._cacheBuster = Date.now();
        }

        if ([SyncState.Reconnecting, SyncState.Error].includes(this.getSyncState()!)) {
            // we think the connection is dead. If it comes back up, we won't know
            // about it till /sync returns. If the timeout= is high, this could
            // be a long time. Set it to 0 when doing retries so we don't have to wait
            // for an event or a timeout before emiting the SYNCING event.
            qps.timeout = 0;
        }

        return qps;
    }

    /**
     * An incremental start uses the stored filter id without asking the server whether it still knows
     * it (see {@link MatrixClient#getOrCreateFilter}). Synapse (1.140 and 1.165) rejects a filter id it
     * does not have with 400 `M_INVALID_PARAM` "No such filter", but gives the same status and code for
     * other bad parameters (`set_presence`, `timeout`, `full_state`). So the server is asked whether it
     * has the filter (`GET /user/{userId}/filter/{filterId}`, 404 when it does not, 400 for an id it
     * cannot parse): only then is the id forgotten, the filter created again and the request retried.
     * Once the server has answered, this is not done again in the sync loop; until then (the check
     * itself failed) it is tried again at the next such error. Every other case goes the usual way
     * ({@link SyncApi#onSyncError}).
     * @returns true if the request should be retried with `syncOptions.filter`, which was updated.
     */
    private async recreateRejectedFilter(err: MatrixError, syncOptions: ISyncOptions): Promise<boolean> {
        if (this.rejectedFilterChecked || !this.syncFilter || !this.running) return false;
        const filterParam = this.lastRequestFilter;
        if (!filterParam || filterParam.startsWith("{")) return false; // the failed request sent no filter id
        if (err?.httpStatus !== 400 && err?.httpStatus !== 404) return false;
        if (err.errcode !== "M_INVALID_PARAM" && err.errcode !== "M_NOT_FOUND") return false;

        const userId = this.client.credentials.userId!;
        try {
            await this.client.getFilter(userId, filterParam, false);
            // The server has the filter, so the request was rejected for another reason.
            this.rejectedFilterChecked = true;
            return false;
        } catch (checkErr) {
            const status = (<MatrixError>checkErr).httpStatus;
            if (status !== 404 && status !== 400) return false; // no answer: check again at the next error
        }
        if (!this.running) return false;

        this.rejectedFilterChecked = true;
        this.syncOpts.logger.warn(`/sync rejected filter ${filterParam}: creating the filter again`, err);
        this.client.store.setFilterIdByName(getFilterName(userId), undefined);
        const { filterId } = await this.getFilter(this.syncFilter);
        if (filterId === undefined) return false;
        syncOptions.filter = filterId;
        return true;
    }

    private async onSyncError(err: MatrixError): Promise<boolean> {
        if (!this.running) {
            this.syncOpts.logger.debug("Sync no longer running: exiting");
            if (this.connectionReturnedResolvers) {
                this.connectionReturnedResolvers.reject();
                this.connectionReturnedResolvers = undefined;
            }
            this.updateSyncState(SyncState.Stopped);
            return true; // abort
        }

        this.syncOpts.logger.error("/sync error %s", err);

        if (this.shouldAbortSync(err)) {
            return true; // abort
        }

        this.failedSyncCount++;
        this.syncOpts.logger.debug("Number of consecutive failed sync requests:", this.failedSyncCount);

        this.syncOpts.logger.debug("Starting keep-alive");
        // Note that we do *not* mark the sync connection as
        // lost yet: we only do this if a keepalive poke
        // fails, since long lived HTTP connections will
        // go away sometimes and we shouldn't treat this as
        // erroneous. We set the state to 'reconnecting'
        // instead, so that clients can observe this state
        // if they wish.
        const keepAlivePromise = this.startKeepAlives();

        this.currentSyncRequest = undefined;
        // Transition from RECONNECTING to ERROR after a given number of failed syncs
        this.updateSyncState(
            this.failedSyncCount >= FAILED_SYNC_ERROR_THRESHOLD ? SyncState.Error : SyncState.Reconnecting,
            { error: err },
        );

        const connDidFail = await keepAlivePromise;

        // Only emit CATCHUP if we detected a connectivity error: if we didn't,
        // it's quite likely the sync will fail again for the same reason and we
        // want to stay in ERROR rather than keep flip-flopping between ERROR
        // and CATCHUP.
        if (connDidFail && this.getSyncState() === SyncState.Error) {
            this.updateSyncState(SyncState.Catchup, {
                catchingUp: true,
            });
        }
        return false;
    }

    /**
     * Process data returned from a sync response and propagate it
     * into the model objects
     *
     * @param syncEventData - Object containing sync tokens associated with this sync
     * @param data - The response from /sync
     */
    private async processSyncResponse(syncEventData: ISyncStateData, data: ISyncResponse): Promise<void> {
        const client = this.client;

        // data looks like:
        // {
        //    next_batch: $token,
        //    presence: { events: [] },
        //    account_data: { events: [] },
        //    device_lists: { changed: ["@user:server", ... ]},
        //    to_device: { events: [] },
        //    device_one_time_keys_count: { signed_curve25519: 42 },
        //    rooms: {
        //      invite: {
        //        $roomid: {
        //          invite_state: { events: [] }
        //        }
        //      },
        //      join: {
        //        $roomid: {
        //          state: { events: [] },
        //          timeline: { events: [], prev_batch: $token, limited: true },
        //          ephemeral: { events: [] },
        //          summary: {
        //             m.heroes: [ $user_id ],
        //             m.joined_member_count: $count,
        //             m.invited_member_count: $count
        //          },
        //          account_data: { events: [] },
        //          unread_notifications: {
        //              highlight_count: 0,
        //              notification_count: 0,
        //          }
        //          "org.matrix.msc4222.state_after": { events: [] },  // only if "org.matrix.msc4222.use_state_after" is true
        //          msc4354_sticky: { events: [] }, // only if "org.matrix.msc4354.sticky" is true
        //        }
        //      },
        //      leave: {
        //        $roomid: {
        //          state: { events: [] },
        //          timeline: { events: [], prev_batch: $token }
        //        }
        //      }
        //    }
        // }

        // TODO-arch:
        // - Each event we pass through needs to be emitted via 'event', can we
        //   do this in one place?
        // - The isBrandNewRoom boilerplate is boilerplatey.

        // handle presence events (User objects)
        if (Array.isArray(data.presence?.events)) {
            data.presence.events
                .filter(noUnsafeEventProps)
                .map(client.getEventMapper())
                .forEach(function (presenceEvent) {
                    let user = client.store.getUser(presenceEvent.getSender()!);
                    if (user) {
                        user.setPresenceEvent(presenceEvent);
                    } else {
                        user = User.createUser(presenceEvent.getSender()!, client);
                        user.setPresenceEvent(presenceEvent);
                        client.store.storeUser(user);
                    }
                    client.emit(ClientEvent.Event, presenceEvent);
                });
        }

        // handle non-room account_data
        if (Array.isArray(data.account_data?.events)) {
            const events = data.account_data.events.filter(noUnsafeEventProps).map(client.getEventMapper());
            const prevEventsMap = events.reduce<Record<string, MatrixEvent | undefined>>((m, c) => {
                m[c.getType()] = client.store.getAccountData(c.getType());
                return m;
            }, {});
            client.store.storeAccountDataEvents(events);
            events.forEach(function (accountDataEvent) {
                // Honour push rules that come down the sync stream but also
                // honour push rules that were previously cached. Base rules
                // will be updated when we receive push rules via getPushRules
                // (see sync) before syncing over the network.
                if (accountDataEvent.getType() === EventType.PushRules) {
                    const rules = accountDataEvent.getContent<IPushRules>();
                    client.setPushRules(rules);
                }
                const prevEvent = prevEventsMap[accountDataEvent.getType()];
                client.emit(ClientEvent.AccountData, accountDataEvent, prevEvent);
                return accountDataEvent;
            });
        }

        // handle user profile updates (MSC4429)
        const userUpdate = data["users"] ?? data["org.matrix.msc4429.users"];
        if (typeof userUpdate === "object" && userUpdate !== null) {
            const usersToRemove: string[] = [];
            const profilesToAmend: Map<string, SyncUserProfile> = new Map();
            for (const [userId, userData] of Object.entries(userUpdate)) {
                logger.info(`Storing user profile ${userId}`, userData);
                if (userData.profile_updates) {
                    const existingProfile = await client.store.getUserProfile(userId);
                    profilesToAmend.set(userId, { ...existingProfile, ...userData.profile_updates });
                } else if (userData.profile_updates === null) {
                    usersToRemove.push(userId);
                }
            }
            if (usersToRemove.length) {
                await client.store.removeUserProfiles(usersToRemove);
            }
            if (profilesToAmend.size) {
                await client.store.storeUserProfiles(profilesToAmend);
            }

            // emit after we've update the store so that clients can get the updated profile if they want to
            for (const [userId, userData] of Object.entries(userUpdate)) {
                client.emit(ClientEvent.UserProfileUpdate, userId, userData.profile_updates ?? null);
            }
        }

        // Handle to-device events, device list changes, one-time key counts and unused fallback keys.
        //
        // These are passed to the crypto layer together, in a single call: see the documentation of
        // `SyncCryptoCallbacks.processSyncChanges` for why they must not be split up. This has to happen before we
        // process the room events, so that any room keys received in to-device messages can be used to decrypt them.
        const toDeviceEvents: IToDeviceEvent[] = Array.isArray(data.to_device?.events) ? data.to_device.events : [];

        // A cached sync (see `syncFromCache`) carries no E2EE data at all, so we skip the crypto layer for it: an
        // absent `device_one_time_keys_count` would otherwise be taken to mean that there are no one-time keys on the
        // server, triggering a spurious key upload on every restart.
        if (!syncEventData.fromCache) {
            await processSyncCryptoChanges(client, this.cryptoCallbacks, {
                toDeviceEvents,
                deviceLists: data.device_lists,
                // Per the spec, an absent `device_one_time_keys_count` means there are no one-time keys on the server.
                oneTimeKeysCounts: data.device_one_time_keys_count ?? {},
                unusedFallbackKeys:
                    data.device_unused_fallback_key_types ??
                    data["org.matrix.msc2732.device_unused_fallback_key_types"],
            });
        }

        // A cached sync says nothing about to-device events on the server. The first /sync request is
        // now sent before the cached sync is processed, so letting the cached sync answer this would
        // undo the catching-up that request began.
        if (toDeviceEvents.length === 0 && !syncEventData.fromCache) {
            // no more to-device events: we can stop polling with a short timeout.
            this.catchingUp = false;
        }

        // the returned json structure is a bit crap, so make it into a
        // nicer form (array) after applying sanity to make sure we don't fail
        // on missing keys (on the off chance)
        let inviteRooms: WrappedRoom<IInvitedRoom>[] = [];
        let joinRooms: WrappedRoom<IJoinedRoom>[] = [];
        let leaveRooms: WrappedRoom<ILeftRoom>[] = [];
        let knockRooms: WrappedRoom<IKnockedRoom>[] = [];

        if (data.rooms) {
            if (data.rooms.invite) {
                inviteRooms = this.mapSyncResponseToRoomArray(data.rooms.invite);
            }
            if (data.rooms.join) {
                joinRooms = this.mapSyncResponseToRoomArray(data.rooms.join);
            }
            if (data.rooms.leave) {
                leaveRooms = this.mapSyncResponseToRoomArray(data.rooms.leave);
            }
            if (data.rooms.knock) {
                knockRooms = this.mapSyncResponseToRoomArray(data.rooms.knock);
            }
        }

        this.notifEvents = [];

        // Handle invites
        await Promise.all(
            inviteRooms.map(async (inviteObj) => {
                const room = inviteObj.room;
                const stateEvents = this.mapSyncEventsFormat(inviteObj.invite_state, room);

                await this.injectRoomEvents(room, stateEvents, undefined);

                if (inviteObj.isBrandNewRoom) {
                    room.recalculate();
                    client.store.storeRoom(room);
                    client.emit(ClientEvent.Room, room);
                } else {
                    // Update room state for invite->reject->invite cycles
                    room.recalculate();
                }
                stateEvents.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
            }),
        );

        // Handle joins
        await Promise.all(
            joinRooms.map(async (joinObj) => {
                const room = joinObj.room;
                const stateEvents = this.mapSyncEventsFormat(joinObj.state, room);
                const stateAfterEvents = this.mapSyncEventsFormat(joinObj["org.matrix.msc4222.state_after"], room);
                // Prevent events from being decrypted ahead of time
                // this helps large account to speed up faster
                // room::decryptCriticalEvent is in charge of decrypting all the events
                // required for a client to function properly
                const timelineEvents = this.mapSyncEventsFormat(joinObj.timeline, room, false);
                const ephemeralEvents = this.mapSyncEventsFormat(joinObj.ephemeral);
                const accountDataEvents = this.mapSyncEventsFormat(joinObj.account_data);
                const stickyEvents = this.mapSyncEventsFormat(joinObj.msc4354_sticky, room);

                // If state_after is present, this is the events that form the state at the end of the timeline block and
                // regular timeline events do *not* count towards state. If it's not present, then the state is formed by
                // the state events plus the timeline events. Note mapSyncEventsFormat returns an empty array if the field
                // is absent so we explicitly check the field on the original object.
                const eventsFormingFinalState = joinObj["org.matrix.msc4222.state_after"]
                    ? stateAfterEvents
                    : stateEvents.concat(timelineEvents);

                const encrypted = this.isRoomEncrypted(room, eventsFormingFinalState);
                // We store the server-provided value first so it's correct when any of the events fire.
                if (joinObj.unread_notifications) {
                    /**
                     * We track unread notifications ourselves in encrypted rooms, so don't
                     * bother setting it here. We trust our calculations better than the
                     * server's for this case, and therefore will assume that our non-zero
                     * count is accurate.
                     * XXX: this is known faulty as the push rule for `.m.room.encrypted` may be disabled so server
                     * may issue notification counts of 0 which we wrongly trust.
                     * https://github.com/matrix-org/matrix-spec-proposals/pull/2654 would fix this
                     *
                     * @see import("./client").fixNotificationCountOnDecryption
                     */
                    if (!encrypted || joinObj.unread_notifications.notification_count === 0) {
                        // In an encrypted room, if the room has notifications enabled then it's typical for
                        // the server to flag all new messages as notifying. However, some push rules calculate
                        // events as ignored based on their event contents (e.g. ignoring msgtype=m.notice messages)
                        // so we want to calculate this figure on the client in all cases.
                        room.setUnreadNotificationCount(
                            NotificationCountType.Total,
                            joinObj.unread_notifications.notification_count ?? 0,
                        );
                    }

                    if (!encrypted || room.getUnreadNotificationCount(NotificationCountType.Highlight) <= 0) {
                        // If the locally stored highlight count is zero, use the server provided value.
                        room.setUnreadNotificationCount(
                            NotificationCountType.Highlight,
                            joinObj.unread_notifications.highlight_count ?? 0,
                        );
                    }
                }

                const unreadThreadNotifications =
                    joinObj[UNREAD_THREAD_NOTIFICATIONS.name] ?? joinObj[UNREAD_THREAD_NOTIFICATIONS.altName!];
                if (unreadThreadNotifications) {
                    // This mirrors the logic above for rooms: take the *total* notification count from
                    // the server for unencrypted rooms or is it's zero. Any threads not present in this
                    // object implicitly have zero notifications, so start by clearing the total counts
                    // for all such threads.
                    room.resetThreadUnreadNotificationCountFromSync(Object.keys(unreadThreadNotifications));
                    for (const [threadId, unreadNotification] of Object.entries(unreadThreadNotifications)) {
                        if (!encrypted || unreadNotification.notification_count === 0) {
                            room.setThreadUnreadNotificationCount(
                                threadId,
                                NotificationCountType.Total,
                                unreadNotification.notification_count ?? 0,
                            );
                        }

                        const hasNoNotifications =
                            room.getThreadUnreadNotificationCount(threadId, NotificationCountType.Highlight) <= 0;
                        if (!encrypted || (encrypted && hasNoNotifications)) {
                            room.setThreadUnreadNotificationCount(
                                threadId,
                                NotificationCountType.Highlight,
                                unreadNotification.highlight_count ?? 0,
                            );
                        }
                    }
                } else {
                    room.resetThreadUnreadNotificationCountFromSync();
                }

                joinObj.timeline = joinObj.timeline || ({} as ITimeline);

                if (joinObj.isBrandNewRoom) {
                    // set the back-pagination token. Do this *before* adding any
                    // events so that clients can start back-paginating.
                    if (joinObj.timeline.prev_batch !== null) {
                        room.getLiveTimeline().setPaginationToken(joinObj.timeline.prev_batch, EventTimeline.BACKWARDS);
                    }
                } else if (joinObj.timeline.limited) {
                    let limited = true;

                    // we've got a limited sync, so we *probably* have a gap in the
                    // timeline, so should reset. But we might have been peeking or
                    // paginating and already have some of the events, in which
                    // case we just want to append any subsequent events to the end
                    // of the existing timeline.
                    //
                    // This is particularly important in the case that we already have
                    // *all* of the events in the timeline - in that case, if we reset
                    // the timeline, we'll end up with an entirely empty timeline,
                    // which we'll try to paginate but not get any new events (which
                    // will stop us linking the empty timeline into the chain).
                    //
                    for (let i = timelineEvents.length - 1; i >= 0; i--) {
                        const eventId = timelineEvents[i].getId()!;
                        if (room.getTimelineForEvent(eventId)) {
                            this.syncOpts.logger.debug(`Already have event ${eventId} in limited sync - not resetting`);
                            limited = false;

                            // we might still be missing some of the events before i;
                            // we don't want to be adding them to the end of the
                            // timeline because that would put them out of order.
                            timelineEvents.splice(0, i);

                            // XXX: there's a problem here if the skipped part of the
                            // timeline modifies the state set in stateEvents, because
                            // we'll end up using the state from stateEvents rather
                            // than the later state from timelineEvents. We probably
                            // need to wind stateEvents forward over the events we're
                            // skipping.

                            break;
                        }
                    }

                    if (limited) {
                        room.resetLiveTimeline(
                            joinObj.timeline.prev_batch,
                            this.syncOpts.canResetEntireTimeline!(room.roomId)
                                ? null
                                : (syncEventData.oldSyncToken ?? null),
                        );

                        // We have to assume any gap in any timeline is
                        // reason to stop incrementally tracking notifications and
                        // reset the timeline.
                        client.resetNotifTimelineSet();
                    }
                }

                // process any crypto events *before* emitting the RoomStateEvent events. This
                // avoids a race condition if the application tries to send a message after the
                // state event is processed, but before crypto is enabled, which then causes the
                // crypto layer to complain.

                const cryptoCallbacks = this.cryptoCallbacks;
                if (cryptoCallbacks) {
                    for (const e of eventsFormingFinalState) {
                        if (e.isState() && e.getType() === EventType.RoomEncryption && e.getStateKey() === "") {
                            await cryptoCallbacks.onCryptoEvent(room, e);
                        }
                    }
                }

                // Proactively decrypt state events: normally we decrypt on demand, but for state
                // events we need them immediately, so we handle them here. Specifically, consumers
                // (e.g. Element Web) expect state events to be unencrypted upon receipt.
                for (const ev of timelineEvents.filter((ev) => ev.isState())) {
                    await this.client.decryptEventIfNeeded(ev);
                }

                try {
                    if ("org.matrix.msc4222.state_after" in joinObj) {
                        await this.injectRoomEvents(
                            room,
                            undefined,
                            stateAfterEvents,
                            timelineEvents,
                            syncEventData.fromCache,
                        );
                    } else {
                        await this.injectRoomEvents(
                            room,
                            stateEvents,
                            undefined,
                            timelineEvents,
                            syncEventData.fromCache,
                        );
                    }
                } catch (e) {
                    this.syncOpts.logger.error(`Failed to process events on room ${room.roomId}:`, e);
                }

                // set summary after processing events,
                // because it will trigger a name calculation
                // which needs the room state to be up to date
                if (joinObj.summary) {
                    room.setSummary(joinObj.summary);
                }

                // we deliberately don't add ephemeral events to the timeline
                room.addEphemeralEvents(ephemeralEvents);

                // we deliberately don't add accountData to the timeline
                room.addAccountData(accountDataEvents);

                // Sticky events primarily come via the `timeline` field, with the
                // sticky info field marking them as sticky.
                // If the sync is "gappy" (meaning it is skipping events to catch up) then
                // sticky events will instead come down the sticky section.
                // This ensures we collect sticky events from both places.
                const stickyEventsAndStickyEventsFromTheTimeline = stickyEvents.concat(
                    timelineEvents.filter((e) => e.unstableStickyInfo !== undefined),
                );
                // Note: We calculate sticky events before emitting `.Room` as it's nice to have
                // sticky events calculated and ready to go.
                room._unstable_addStickyEvents(stickyEventsAndStickyEventsFromTheTimeline);

                room.recalculate();
                if (joinObj.isBrandNewRoom) {
                    client.store.storeRoom(room);
                    client.emit(ClientEvent.Room, room);
                }

                this.processEventsForNotifs(room, timelineEvents);

                const emitEvent = (e: MatrixEvent): boolean => client.emit(ClientEvent.Event, e);
                // this fires a couple of times for some events. (eg state events are in the timeline and the state)
                // should this get a sync section as an additional event emission param (e, syncSection))?
                stateEvents.forEach(emitEvent);
                stateAfterEvents.forEach(emitEvent);
                // have to filter out all state events from the timeline when MSC4222 is enabled, in this case:
                // all state events are emitted by "state_after"
                // all state events in the timeline are either duplicates or are outdated and should be ignored
                const filteredTimelineEvents =
                    "org.matrix.msc4222.state_after" in joinObj
                        ? timelineEvents.filter((timelineEvent) => !timelineEvent.isState())
                        : timelineEvents;
                filteredTimelineEvents.forEach(emitEvent);
                ephemeralEvents.forEach(emitEvent);
                accountDataEvents.forEach(emitEvent);
                stickyEvents
                    .filter(
                        (stickyEvent) =>
                            // This is highly unlikey, but in the case where a sticky event
                            // has appeared in the timeline AND the sticky section, we only
                            // want to emit the event once.
                            !timelineEvents.some((timelineEvent) => timelineEvent.getId() === stickyEvent.getId()),
                    )
                    .forEach(emitEvent);
                // Decrypt only the last message in all rooms to make sure we can generate a preview
                // And decrypt all events after the recorded read receipt to ensure an accurate
                // notification count
                room.decryptCriticalEvents();
            }),
        );

        // Handle leaves (e.g. kicked rooms)
        await Promise.all(
            leaveRooms.map(async (leaveObj) => {
                const room = leaveObj.room;
                const { timelineEvents, stateEvents, stateAfterEvents } = await this.mapAndInjectRoomEvents(leaveObj);
                const accountDataEvents = this.mapSyncEventsFormat(leaveObj.account_data);

                room.addAccountData(accountDataEvents);

                room.recalculate();
                if (leaveObj.isBrandNewRoom) {
                    client.store.storeRoom(room);
                    client.emit(ClientEvent.Room, room);
                }

                this.processEventsForNotifs(room, timelineEvents);

                stateEvents?.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
                stateAfterEvents?.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
                timelineEvents.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
                accountDataEvents.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
            }),
        );

        // Handle knocks
        await Promise.all(
            knockRooms.map(async (knockObj) => {
                const room = knockObj.room;
                const stateEvents = this.mapSyncEventsFormat(knockObj.knock_state, room);

                await this.injectRoomEvents(room, stateEvents, undefined);

                if (knockObj.isBrandNewRoom) {
                    room.recalculate();
                    client.store.storeRoom(room);
                    client.emit(ClientEvent.Room, room);
                } else {
                    // Update room state for knock->leave->knock cycles
                    room.recalculate();
                }
                stateEvents.forEach(function (e) {
                    client.emit(ClientEvent.Event, e);
                });
            }),
        );

        // update the notification timeline, if appropriate.
        // we only do this for live events, as otherwise we can't order them sanely
        // in the timeline relative to ones paginated in by /notifications.
        // XXX: we could fix this by making EventTimeline support chronological
        // ordering... but it doesn't, right now.
        if (syncEventData.oldSyncToken && this.notifEvents.length) {
            this.notifEvents.sort(function (a, b) {
                return a.getTs() - b.getTs();
            });
            this.notifEvents.forEach(function (event) {
                client.getNotifTimelineSet()?.addLiveEvent(event, { addToState: true });
            });
        }
    }

    /**
     * Starts polling the connectivity check endpoint
     * @param delay - How long to delay until the first poll.
     *        defaults to a short, randomised interval (to prevent
     *        tight-looping if /versions succeeds but /sync etc. fail).
     * @returns which resolves once the connection returns
     */
    private startKeepAlives(delay?: number): Promise<boolean> {
        if (delay === undefined) {
            delay = 2000 + Math.floor(Math.random() * 5000);
        }

        if (this.keepAliveTimer !== null) {
            clearTimeout(this.keepAliveTimer);
        }
        if (delay > 0) {
            this.keepAliveTimer = setTimeout(this.pokeKeepAlive.bind(this), delay);
        } else {
            this.pokeKeepAlive();
        }
        if (!this.connectionReturnedResolvers) {
            this.connectionReturnedResolvers = Promise.withResolvers();
        }
        return this.connectionReturnedResolvers.promise;
    }

    /**
     * Make a dummy call to /_matrix/client/versions, to see if the HS is
     * reachable.
     *
     * On failure, schedules a call back to itself. On success, resolves
     * this.connectionReturnedResolvers.
     *
     * @param connDidFail - True if a connectivity failure has been detected. Optional.
     */
    private pokeKeepAlive(connDidFail = false): void {
        if (!this.running) {
            // we are in a keepAlive, retrying to connect, but the syncronization
            // was stopped, so we are stopping the retry.
            clearTimeout(this.keepAliveTimer);
            if (this.connectionReturnedResolvers) {
                this.connectionReturnedResolvers.reject("SyncApi.stop() was called");
                this.connectionReturnedResolvers = undefined;
            }
            return;
        }

        const success = (): void => {
            clearTimeout(this.keepAliveTimer);
            if (this.connectionReturnedResolvers) {
                this.connectionReturnedResolvers.resolve(connDidFail);
                this.connectionReturnedResolvers = undefined;
            }
        };

        this.client.http
            .request(
                Method.Get,
                "/_matrix/client/versions",
                undefined, // queryParams
                undefined, // data
                {
                    prefix: "",
                    localTimeoutMs: 15 * 1000,
                    abortSignal: this.abortController?.signal,
                },
            )
            .then(
                () => {
                    success();
                },
                (err) => {
                    if (err.httpStatus == 400 || err.httpStatus == 404) {
                        // treat this as a success because the server probably just doesn't
                        // support /versions: point is, we're getting a response.
                        // We wait a short time though, just in case somehow the server
                        // is in a mode where it 400s /versions responses and sync etc.
                        // responses fail, this will mean we don't hammer in a loop.
                        this.keepAliveTimer = setTimeout(success, 2000);
                    } else {
                        connDidFail = true;
                        this.keepAliveTimer = setTimeout(
                            this.pokeKeepAlive.bind(this, connDidFail),
                            5000 + Math.floor(Math.random() * 5000),
                        );
                        // A keepalive has failed, so we emit the
                        // error state (whether or not this is the
                        // first failure).
                        // Note we do this after setting the timer:
                        // this lets the unit tests advance the mock
                        // clock when they get the error.
                        this.updateSyncState(SyncState.Error, { error: err });
                    }
                },
            );
    }

    private mapSyncResponseToRoomArray<T extends ILeftRoom | IJoinedRoom | IInvitedRoom | IKnockedRoom>(
        obj: Record<string, T>,
    ): Array<WrappedRoom<T>> {
        // Maps { roomid: {stuff}, roomid: {stuff} }
        // to
        // [{stuff+Room+isBrandNewRoom}, {stuff+Room+isBrandNewRoom}]
        const client = this.client;
        return Object.keys(obj)
            .filter((k) => !unsafeProp(k))
            .map((roomId) => {
                let room = client.store.getRoom(roomId);
                let isBrandNewRoom = false;
                if (!room) {
                    room = this.createRoom(roomId);
                    isBrandNewRoom = true;
                }
                return {
                    ...obj[roomId],
                    room,
                    isBrandNewRoom,
                };
            });
    }

    private mapSyncEventsFormat(
        obj: IInviteState | ITimeline | IEphemeral | undefined,
        room?: Room,
        decrypt = true,
    ): MatrixEvent[] {
        if (!obj || !Array.isArray(obj.events)) {
            return [];
        }
        const mapper = this.client.getEventMapper({ decrypt });
        type TaggedEvent = (IStrippedState | IRoomEvent | IStateEvent | IMinimalEvent) & { room_id?: string };
        return (obj.events as TaggedEvent[]).filter(noUnsafeEventProps).map(function (e) {
            if (room) {
                e.room_id = room.roomId;
            }
            return mapper(e);
        });
    }

    /**
     */
    private resolveInvites(room: Room): void {
        if (!room || !this.opts.resolveInvitesToProfiles) {
            return;
        }
        const client = this.client;
        // For each invited room member we want to give them a displayname/avatar url
        // if they have one (the m.room.member invites don't contain this).
        room.getMembersWithMembership(KnownMembership.Invite).forEach(function (member) {
            if (member.requestedProfileInfo) return;
            member.requestedProfileInfo = true;
            // try to get a cached copy first.
            const user = client.getUser(member.userId);
            let promise;
            if (user) {
                promise = Promise.resolve({
                    avatar_url: user.avatarUrl,
                    displayname: user.displayName,
                });
            } else {
                promise = client.getProfileInfo(member.userId);
            }
            promise.then(
                function (info) {
                    // slightly naughty by doctoring the invite event but this means all
                    // the code paths remain the same between invite/join display name stuff
                    // which is a worthy trade-off for some minor pollution.
                    const inviteEvent = member.events.member;
                    if (inviteEvent?.getContent().membership !== KnownMembership.Invite) {
                        // between resolving and now they have since joined, so don't clobber
                        return;
                    }
                    inviteEvent.getContent().avatar_url = info.avatar_url;
                    inviteEvent.getContent().displayname = info.displayname;
                    // fire listeners
                    member.setMembershipEvent(inviteEvent, room.currentState);
                },
                function () {
                    // OH WELL.
                },
            );
        });
    }

    private findEncryptionEvent(events?: MatrixEvent[]): MatrixEvent | undefined {
        return events?.find((e) => e.getType() === EventType.RoomEncryption && e.getStateKey() === "");
    }

    // When processing the sync response we cannot rely on Room.hasEncryptionStateEvent we actually
    // inject the events into the room object, so we have to inspect the events themselves.
    private isRoomEncrypted(room: Room, eventsFormingFinalState: MatrixEvent[]): boolean {
        return room.hasEncryptionStateEvent() || !!this.findEncryptionEvent(eventsFormingFinalState);
    }

    private async mapAndInjectRoomEvents(wrappedRoom: WrappedRoom<ILeftRoom>): Promise<{
        timelineEvents: MatrixEvent[];
        stateEvents?: MatrixEvent[];
        stateAfterEvents?: MatrixEvent[];
    }> {
        const stateEvents = this.mapSyncEventsFormat(wrappedRoom.state, wrappedRoom.room);
        const stateAfterEvents = this.mapSyncEventsFormat(
            wrappedRoom["org.matrix.msc4222.state_after"],
            wrappedRoom.room,
        );
        const timelineEvents = this.mapSyncEventsFormat(wrappedRoom.timeline, wrappedRoom.room);

        if ("org.matrix.msc4222.state_after" in wrappedRoom) {
            await this.injectRoomEvents(wrappedRoom.room, undefined, stateAfterEvents, timelineEvents);
        } else {
            await this.injectRoomEvents(wrappedRoom.room, stateEvents, undefined, timelineEvents);
        }

        return { timelineEvents, stateEvents, stateAfterEvents };
    }

    /**
     * Injects events into a room's model.
     * @param stateEventList - A list of state events. This is the state
     * at the *START* of the timeline list if it is supplied.
     * @param stateAfterEventList - A list of state events. This is the state
     * at the *END* of the timeline list if it is supplied.
     * @param timelineEventList - A list of timeline events, including threaded. Lower index
     * is earlier in time. Higher index is later.
     * @param fromCache - whether the sync response came from cache
     *
     * No more than one of stateEventList and stateAfterEventList must be supplied. If
     * stateEventList is supplied, the events in timelineEventList are added to the state
     * after stateEventList. If stateAfterEventList is supplied, the events in timelineEventList
     * are not added to the state.
     */
    public async injectRoomEvents(
        room: Room,
        stateEventList: MatrixEvent[],
        stateAfterEventList: undefined,
        timelineEventList?: MatrixEvent[],
        fromCache?: boolean,
    ): Promise<void>;
    public async injectRoomEvents(
        room: Room,
        stateEventList: undefined,
        stateAfterEventList: MatrixEvent[],
        timelineEventList?: MatrixEvent[],
        fromCache?: boolean,
    ): Promise<void>;
    public async injectRoomEvents(
        room: Room,
        stateEventList: MatrixEvent[] | undefined,
        stateAfterEventList: MatrixEvent[] | undefined,
        timelineEventList?: MatrixEvent[],
        fromCache = false,
    ): Promise<void> {
        const eitherStateEventList = stateAfterEventList ?? stateEventList!;

        // If there are no events in the timeline yet, initialise it with
        // the given state events
        const liveTimeline = room.getLiveTimeline();
        const timelineWasEmpty = liveTimeline.getEvents().length == 0;
        if (timelineWasEmpty) {
            // Passing these events into initialiseState will freeze them, so we need
            // to compute and cache the push actions for them now, otherwise sync dies
            // with an attempt to assign to read only property.
            // XXX: This is pretty horrible and is assuming all sorts of behaviour from
            // these functions that it shouldn't be. We should probably either store the
            // push actions cache elsewhere so we can freeze MatrixEvents, or otherwise
            // find some solution where MatrixEvents are immutable but allow for a cache
            // field.

            for (const ev of eitherStateEventList) {
                this.client.getPushActionsForEvent(ev);
            }
            liveTimeline.initialiseState(eitherStateEventList, {
                timelineWasEmpty,
            });
        }

        this.resolveInvites(room);

        // recalculate the room name at this point as adding events to the timeline
        // may make notifications appear which should have the right name.
        // XXX: This looks suspect: we'll end up recalculating the room once here
        // and then again after adding events (processSyncResponse calls it after
        // calling us) even if no state events were added. It also means that if
        // one of the room events in timelineEventList is something that needs
        // a recalculation (like m.room.name) we won't recalculate until we've
        // finished adding all the events, which will cause the notification to have
        // the old room name rather than the new one.
        room.recalculate();

        // If the timeline wasn't empty, we process the state events here: they're
        // defined as updates to the state before the start of the timeline, so this
        // starts to roll the state forward.
        // XXX: That's what we *should* do, but this can happen if we were previously
        // peeking in a room, in which case we obviously do *not* want to add the
        // state events here onto the end of the timeline. Historically, the js-sdk
        // has just set these new state events on the old and new state. This seems
        // very wrong because there could be events in the timeline that diverge the
        // state, in which case this is going to leave things out of sync. However,
        // for now I think it;s best to behave the same as the code has done previously.
        if (!timelineWasEmpty) {
            // XXX: As above, don't do this...
            //room.addLiveEvents(stateEventList || []);
            // Do this instead...
            room.oldState.setStateEvents(eitherStateEventList);
            room.currentState.setStateEvents(eitherStateEventList);
        }

        // Execute the timeline events. If addToState is true the timeline has any state
        // events in it, this will continue to diverge the current state.
        // This also needs to be done before running push rules on the events as they need
        // to be decorated with sender etc.
        await room.addLiveEvents(timelineEventList || [], {
            fromCache,
            timelineWasEmpty,
            addToState: stateAfterEventList === undefined,
        });
        if (timelineEventList?.length) void this.decryptTimelineEvents(timelineEventList);
    }

    /**
     * Decrypts every encrypted event of a sync timeline batch, oldest first and one at a time, without
     * holding up sync processing (not awaited by the caller).
     *
     * Upstream (v45.2.0) did this as a side effect of the poll scan: `injectRoomEvents` ended with
     * `client.processBeaconEvents(room, timelineEventList)` → `room.processPollEvents(events)`, which
     * awaited `decryptEventIfNeeded` for every encrypted event of the batch, for live, cached (warm
     * start) and left-room batches alike. The joined-room timeline is mapped without decryption and
     * `Room.decryptCriticalEvents` only covers the events from the read receipt on (or the last one), so
     * without this the older encrypted events of a sync are never decrypted and stay `m.room.encrypted`
     * until the app decrypts them itself. Polls and beacons are gone from this fork; this keeps the
     * decryption they did, at the same point and in the same order.
     */
    private async decryptTimelineEvents(events: MatrixEvent[]): Promise<void> {
        for (const event of events) {
            if (!event.isEncrypted()) continue;
            try {
                await this.client.decryptEventIfNeeded(event);
            } catch (err) {
                this.syncOpts.logger.warn("Error decrypting timeline event", event.getId(), err);
            }
        }
    }

    /**
     * Takes a list of timelineEvents and adds and adds to notifEvents
     * as appropriate.
     * This must be called after the room the events belong to has been stored.
     *
     * @param timelineEventList - A list of timeline events. Lower index
     * is earlier in time. Higher index is later.
     */
    private processEventsForNotifs(room: Room, timelineEventList: MatrixEvent[]): void {
        // gather our notifications into this.notifEvents
        if (this.client.getNotifTimelineSet()) {
            for (const event of timelineEventList) {
                const pushActions = this.client.getPushActionsForEvent(event);
                if (pushActions?.notify && pushActions.tweaks?.highlight) {
                    this.notifEvents.push(event);
                }
            }
        }
    }

    private getGuestFilter(): string {
        // Dev note: This used to be conditional to return a filter of 20 events maximum, but
        // the condition never went to the other branch. This is now hardcoded.
        return "{}";
    }

    /**
     * Sets the sync state and emits an event to say so
     * @param newState - The new state string
     * @param data - Object of additional data to emit in the event
     */
    private updateSyncState(newState: SyncState, data?: ISyncStateData): void {
        const old = this.syncState;
        this.syncState = newState;
        this.client.emit(ClientEvent.Sync, this.syncState, old, data);
    }

    /**
     * Event handler for the 'online' event
     * This event is generally unreliable and precise behaviour
     * varies between browsers, so we poll for connectivity too,
     * but this might help us reconnect a little faster.
     */
    private onOnline = (): void => {
        this.syncOpts.logger.debug("Browser thinks we are back online");
        this.startKeepAlives(0);
    };
}

// /!\ This function is not intended for public use! It's only exported from
// here in order to share some common logic with sliding-sync-sdk.ts.
export function _createAndReEmitRoom(client: MatrixClient, roomId: string, opts: Partial<IStoredClientOpts>): Room {
    const { timelineSupport } = client;

    const room = new Room(roomId, client, client.getUserId()!, {
        lazyLoadMembers: opts.lazyLoadMembers,
        pendingEventOrdering: opts.pendingEventOrdering,
        timelineSupport,
    });

    client.reEmitter.reEmit(room, [
        RoomEvent.Name,
        RoomEvent.Redaction,
        RoomEvent.RedactionCancelled,
        RoomEvent.Receipt,
        RoomEvent.Tags,
        RoomEvent.LocalEchoUpdated,
        RoomEvent.AccountData,
        RoomEvent.MyMembership,
        RoomEvent.Timeline,
        RoomEvent.TimelineReset,
        RoomStateEvent.Events,
        RoomStateEvent.Members,
        RoomStateEvent.NewMember,
        RoomStateEvent.Update,
    ]);

    // We need to add a listener for RoomState.members in order to hook them
    // correctly.
    room.on(RoomStateEvent.NewMember, (event, state, member) => {
        member.user = client.getUser(member.userId) ?? undefined;
        client.reEmitter.reEmit(member, [
            RoomMemberEvent.Name,
            RoomMemberEvent.Typing,
            RoomMemberEvent.PowerLevel,
            RoomMemberEvent.Membership,
        ]);
    });

    return room;
}

/**
 * Pass the encryption-relevant parts of a sync response to the crypto layer, and dispatch the resulting to-device
 * messages on the client.
 *
 * `changes.toDeviceEvents` is first filtered with {@link noUnsafeEventProps}. If crypto is not enabled, the to-device
 * messages are dispatched as received.
 */
export async function processSyncCryptoChanges(
    client: MatrixClient,
    cryptoCallbacks: SyncCryptoCallbacks | undefined,
    changes: SyncCryptoChanges,
): Promise<void> {
    const toDeviceEvents = changes.toDeviceEvents.filter(noUnsafeEventProps);

    let receivedToDeviceMessages: ReceivedToDeviceMessage[];
    if (cryptoCallbacks) {
        try {
            receivedToDeviceMessages = await cryptoCallbacks.processSyncChanges({ ...changes, toDeviceEvents });
        } catch (e) {
            // Don't let a failure in the crypto layer stop the rest of the sync response from being processed: the
            // sync token has already been advanced, so the room data would otherwise be lost.
            logger.error("Error passing sync changes to the crypto layer", e);
            return;
        }
    } else {
        // Crypto is not enabled, so we just return the events.
        //
        // FIXME if we *don't* have a crypto module, we still need to invalidate the device lists. But that would
        // require a substantial bit of rework :/.
        receivedToDeviceMessages = toDeviceEvents.map((message) => ({ message, encryptionInfo: null }));
    }

    processToDeviceMessages(receivedToDeviceMessages, client);
}

/**
 * Process a list of (decrypted, where possible) received to-device events.
 *
 * Emits the appropriate {@link ClientEvent.ReceivedToDeviceMessage} event.
 * Also converts the events into `MatrixEvent`s, and emits the now deprecated {@link ClientEvent.ToDeviceEvent} events for compatibility.
 * */
export function processToDeviceMessages(toDeviceMessages: ReceivedToDeviceMessage[], client: MatrixClient): void {
    const cancelledKeyVerificationTxns: string[] = [];
    toDeviceMessages
        .map((processedMessage) => {
            // map is a cheap inline forEach
            // We want to flag m.key.verification.start events as cancelled
            // if there's an accompanying m.key.verification.cancel event, so
            // we pull out the transaction IDs from the cancellation events
            // so we can flag the verification events as cancelled in the loop
            // below.
            if (processedMessage.message.type === "m.key.verification.cancel") {
                const txnId: string = processedMessage.message.content["transaction_id"];
                if (txnId) {
                    cancelledKeyVerificationTxns.push(txnId);
                }
            }

            // as mentioned above, .map is a cheap inline forEach, so return
            // the unmodified event.
            return processedMessage;
        })
        .forEach(function (processedEvent) {
            // For backwards compatibility, we also emit the event as a `MatrixEvent` using `ClientEvent.ToDeviceEvent`.
            {
                const toDeviceEvent = processedEvent.message;
                const content = toDeviceEvent.content;
                // The message is cloned before being passed to the MatrixEvent constructor, because
                // the `makeEncrypted` method will mutate the type and content properties of the original message and will interfere
                // with the emitted event for `ReceivedToDeviceMessage`.
                const deprecatedCompatibilityEvent = new MatrixEvent(Object.assign({}, toDeviceEvent));
                if (
                    toDeviceEvent.type === "m.key.verification.start" ||
                    toDeviceEvent.type === "m.key.verification.request"
                ) {
                    const txnId = content["transaction_id"];
                    if (cancelledKeyVerificationTxns.includes(txnId)) {
                        deprecatedCompatibilityEvent.flagCancelled();
                    }
                }
                if (processedEvent.encryptionInfo) {
                    // Restore partially the legacy behavior to detect encrypted messages.
                    // Now `event.isEncrypted()` will return true.
                    deprecatedCompatibilityEvent.makeEncrypted(
                        EventType.RoomMessageEncrypted,
                        { ciphertext: "" },
                        processedEvent.encryptionInfo.senderCurve25519KeyBase64,
                        "",
                    );
                }

                client.emit(ClientEvent.ToDeviceEvent, deprecatedCompatibilityEvent);
            }

            client.emit(ClientEvent.ReceivedToDeviceMessage, processedEvent);
        });
}
