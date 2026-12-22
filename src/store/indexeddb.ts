/*
Copyright 2017 - 2021 Vector Creations Ltd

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

import { MemoryStore, type IOpts as IBaseOpts } from "./memory.ts";
import { LocalIndexedDBStoreBackend } from "./indexeddb-local-backend.ts";
import { RemoteIndexedDBStoreBackend } from "./indexeddb-remote-backend.ts";
import { type IEvent, MatrixEvent } from "../models/event.ts";
import { logger } from "../logger.ts";
import { type ISavedSync } from "./index.ts";
import { type IIndexedDBBackend, type StoredPendingEvents } from "./indexeddb-backend.ts";
import { type ISyncResponse } from "../sync-accumulator.ts";
import { type EventEmitterEvents, TypedEventEmitter } from "../models/typed-event-emitter.ts";
import { type IStateEventWithRoomId } from "../@types/search.ts";
import { type IndexedToDeviceBatch, type ToDeviceBatchWithTxnId } from "../models/ToDeviceMessage.ts";
import { type IStoredClientOpts } from "../client.ts";
import { type SyncUserProfile, type UserProfileCacheEntry, type UserProfileMetadata } from "../models/user.ts";
import decryptAESSecretStorageItem from "../utils/decryptAESSecretStorageItem.ts";
import encryptAESSecretStorageItem from "../utils/encryptAESSecretStorageItem.ts";

/**
 * This is an internal module. See {@link IndexedDBStore} for the public class.
 */

// If this value is too small we'll be writing very often which will cause
// noticeable stop-the-world pauses. If this value is too big we'll be writing
// so infrequently that the /sync size gets bigger on reload. Writing more
// often does not affect the length of the pause since the entire /sync
// response is persisted each time.
const WRITE_DELAY_MS = 1000 * 60 * 5; // once every 5 minutes

interface IOpts extends IBaseOpts {
    /** The Indexed DB interface e.g. `window.indexedDB` */
    indexedDB?: IDBFactory;
    /** Optional database name. The same name must be used to open the same database. */
    dbName?: string;
    /** Optional factory to spin up a Worker to execute the IDB transactions within. */
    workerFactory?: () => Worker;
    /**
     * Optional secret with which to encrypt the pending events persisted to the database, such as the pickle key used
     * for the crypto store. Without it they are stored in plaintext, including those in encrypted rooms.
     */
    pendingEventsKey?: Uint8Array<ArrayBuffer>;
}

type EventHandlerMap = {
    // Fired when an IDB command fails on a degradable path, and the store falls back to MemoryStore
    // This signals the potential for data volatility.
    degraded: (e: Error) => void;
    // Fired when the IndexedDB gets closed unexpectedly, for example, if the underlying storage is removed or
    // if the user clears the database in the browser's history preferences.
    closed: () => void;
};

export class IndexedDBStore extends MemoryStore {
    public static exists(indexedDB: IDBFactory, dbName: string): Promise<boolean> {
        return LocalIndexedDBStoreBackend.exists(indexedDB, dbName);
    }

    public _backend: IIndexedDBBackend;

    private startedUp = false;
    /** The latest call to `startup()`, which pending events wait for before they use the database. */
    private startupPromise?: Promise<void>;
    private syncTs = 0;
    // Records the last-modified-time of each user at the last point we saved
    // the database, such that we can derive the set if users that have been
    // modified since we last saved.
    private userModifiedMap: Record<string, number> = {}; // user_id : timestamp
    private emitter = new TypedEventEmitter<keyof EventHandlerMap, EventHandlerMap>();
    /** The latest write of the pending events of each room, which later writes and reads wait for. */
    private pendingEventsWrites = new Map<string, Promise<void>>();

    /**
     * Construct a new Indexed Database store, which extends MemoryStore.
     *
     * This store functions like a MemoryStore except it periodically persists
     * the contents of the store to an IndexedDB backend.
     *
     * All data is still kept in-memory but can be loaded from disk by calling
     * `startup()`. This can make startup times quicker as a complete
     * sync from the server is not required. This does not reduce memory usage as all
     * the data is eagerly fetched when `startup()` is called.
     * ```
     * let opts = { indexedDB: window.indexedDB, localStorage: window.localStorage };
     * let store = new IndexedDBStore(opts);
     * let client = sdk.createClient({
     *     store: store,
     * });
     * await store.startup(); // load from indexed db, must be called after createClient
     * client.startClient();
     * client.on("sync", function(state, prevState, data) {
     *     if (state === "PREPARED") {
     *         console.log("Started up, now with go faster stripes!");
     *     }
     * });
     * ```
     *
     * @param opts - Options object.
     */
    public constructor(private readonly opts: IOpts) {
        super(opts);

        if (!opts.indexedDB) {
            throw new Error("Missing required option: indexedDB");
        }

        if (opts.workerFactory) {
            this._backend = new RemoteIndexedDBStoreBackend(opts.workerFactory, opts.dbName);
        } else {
            this._backend = new LocalIndexedDBStoreBackend(opts.indexedDB, opts.dbName);
        }
    }

    /**
     * The backend instance.
     * Call through to this API if you need to perform specific indexeddb actions like deleting the database.
     */
    public get backend(): IIndexedDBBackend {
        return this._backend;
    }

    /** Re-exports `TypedEventEmitter.on` */
    public on(event: EventEmitterEvents | "degraded" | "closed", handler: (...args: any[]) => void): void {
        this.emitter.on(event, handler);
    }

    /**
     * @returns Resolved when loaded from indexed db.
     */
    public startup(): Promise<void> {
        if (this.startedUp) {
            logger.log(`IndexedDBStore.startup: already started`);
            return Promise.resolve();
        }

        logger.log(`IndexedDBStore.startup: connecting to backend`);
        this.startupPromise = this.backend
            .connect(this.onClose)
            .catch((e) => {
                if (this.opts.workerFactory) {
                    logger.log("Falling back to local indexeddb backend");
                    this._backend = new LocalIndexedDBStoreBackend(this.opts.indexedDB!, this.opts.dbName);
                    return this.backend.connect(this.onClose);
                }
                throw e;
            })
            .then(() => {
                logger.log(`IndexedDBStore.startup: loading presence events`);
                return this.backend.getUserPresenceEvents();
            })
            .then((userPresenceEvents) => {
                logger.log(`IndexedDBStore.startup: processing presence events`);
                userPresenceEvents.forEach(([userId, rawEvent]) => {
                    if (!this.createUser) {
                        throw new Error(
                            "`IndexedDBStore.startup` must be called after assigning it to the client, not before!",
                        );
                    }
                    const u = this.createUser(userId);
                    if (rawEvent) {
                        u.setPresenceEvent(new MatrixEvent(rawEvent));
                    }
                    this.userModifiedMap[u.userId] = u.getLastModifiedTime();
                    this.storeUser(u);
                });
                return this.migrateLegacyPendingEvents();
            })
            .then(() => {
                this.startedUp = true;
            });
        return this.startupPromise;
    }

    /*
     * Close the database and destroy any associated workers
     */
    public destroy(): Promise<void> {
        return this.backend.destroy();
    }

    private onClose = (): void => {
        this.emitter.emit("closed");
    };

    /**
     * @returns Promise which resolves with a sync response to restore the
     * client state to where it was at the last save, or null if there
     * is no saved sync data.
     */
    public getSavedSync = this.degradable((): Promise<ISavedSync | null> => {
        return this.backend.getSavedSync();
    }, "getSavedSync");

    /** @returns whether or not the database was newly created in this session. */
    public isNewlyCreated = this.degradable((): Promise<boolean> => {
        return this.backend.isNewlyCreated();
    }, "isNewlyCreated");

    /**
     * @returns If there is a saved sync, the nextBatch token
     * for this sync, otherwise null.
     */
    public getSavedSyncToken = this.degradable((): Promise<string | null> => {
        return this.backend.getNextBatchToken();
    }, "getSavedSyncToken");

    /**
     * Delete all data from this store.
     * @returns Promise which resolves if the data was deleted from the database.
     */
    public deleteAllData = this.degradable((): Promise<void> => {
        super.deleteAllData();
        return this.backend.clearDatabase().then(
            () => {
                logger.log("Deleted indexeddb data.");
            },
            (err) => {
                logger.error(`Failed to delete indexeddb data: ${err}`);
                throw err;
            },
        );
    }, null);

    /**
     * Whether this store would like to save its data
     * Note that obviously whether the store wants to save or
     * not could change between calling this function and calling
     * save().
     *
     * @returns True if calling save() will actually save
     *     (at the time this function is called).
     */
    public wantsSave(): boolean {
        const now = Date.now();
        return now - this.syncTs > WRITE_DELAY_MS;
    }

    /**
     * Possibly write data to the database.
     *
     * @param force - True to force a save to happen
     * @returns Promise resolves after the write completes
     *     (or immediately if no write is performed)
     */
    public save(force = false): Promise<void> {
        if (force || this.wantsSave()) {
            return this.reallySave();
        }
        return Promise.resolve();
    }

    private reallySave = this.degradable(() => this.saveToDatabase(), null, true);

    private saveToDatabase(): Promise<void> {
        this.syncTs = Date.now(); // set now to guard against multi-writes

        // work out changed users (this doesn't handle deletions but you
        // can't 'delete' users as they are just presence events).
        const userTuples: [userId: string, presenceEvent: Partial<IEvent>][] = [];
        for (const u of this.getUsers()) {
            if (this.userModifiedMap[u.userId] === u.getLastModifiedTime()) continue;
            if (!u.events.presence) continue;

            userTuples.push([u.userId, u.events.presence.event]);

            // note that we've saved this version of the user
            this.userModifiedMap[u.userId] = u.getLastModifiedTime();
        }

        return this.backend.syncToDatabase(userTuples).catch((e) => {
            // Retry presence that was not saved.
            for (const [userId] of userTuples) delete this.userModifiedMap[userId];
            throw e;
        });
    }

    public setSyncData = this.degradable((syncData: ISyncResponse): Promise<void> => {
        return this.backend.setSyncData(syncData);
    }, "setSyncData");

    /**
     * Returns the out-of-band membership events for this room that
     * were previously loaded.
     * @returns the events, potentially an empty array if OOB loading didn't yield any new members
     * @returns in case the members for this room haven't been stored yet
     */
    public getOutOfBandMembers = this.degradable((roomId: string): Promise<IStateEventWithRoomId[] | null> => {
        return this.backend.getOutOfBandMembers(roomId);
    }, "getOutOfBandMembers");

    /**
     * Stores the out-of-band membership events for this room. Note that
     * it still makes sense to store an empty array as the OOB status for the room is
     * marked as fetched, and getOutOfBandMembers will return an empty array instead of null
     * @param membershipEvents - the membership events to store
     * @returns when all members have been stored
     */
    public setOutOfBandMembers = this.degradable(
        (roomId: string, membershipEvents: IStateEventWithRoomId[]): Promise<void> => {
            super.setOutOfBandMembers(roomId, membershipEvents);
            return this.backend.setOutOfBandMembers(roomId, membershipEvents);
        },
        "setOutOfBandMembers",
    );

    public clearOutOfBandMembers = this.degradable((roomId: string) => {
        super.clearOutOfBandMembers(roomId);
        return this.backend.clearOutOfBandMembers(roomId);
    }, "clearOutOfBandMembers");

    public getClientOptions = this.degradable((): Promise<IStoredClientOpts | undefined> => {
        return this.backend.getClientOptions();
    }, "getClientOptions");

    public storeClientOptions = this.degradable((options: IStoredClientOpts): Promise<void> => {
        super.storeClientOptions(options);
        return this.backend.storeClientOptions(options);
    }, "storeClientOptions");

    /**
     * All member functions of `IndexedDBStore` that access the backend use this wrapper to
     * watch for failures after initial store startup, including `QuotaExceededError` as
     * free disk space changes, etc.
     *
     * When IndexedDB fails via any of these paths, we degrade this back to a `MemoryStore`
     * in place so that the current operation and all future ones are in-memory only.
     *
     * @param func - The degradable work to do.
     * @param fallback - The method name for fallback.
     * @param keepOnAbort - Keep the previous sync data and retry on the next save.
     * @returns A wrapped member function.
     */
    private degradable<A extends Array<any>, F extends keyof MemoryStore | null, R = void>(
        func: DegradableFn<A, R>,
        fallback: F,
        keepOnAbort = false,
    ): DegradableFn<A, F extends string ? R : void> {
        const fallbackFn = fallback ? (super[fallback] as (...args: A) => Promise<R>) : null;

        return (async (...args) => {
            try {
                return await func.call(this, ...args);
            } catch (e) {
                if (keepOnAbort && (e as Error | null)?.name === "AbortError") {
                    logger.warn("IndexedDB sync save aborted; keeping saved data", e);
                    return;
                }
                logger.error("IndexedDBStore failure, degrading to MemoryStore", e);
                this.emitter.emit("degraded", e as Error);
                try {
                    // We try to delete IndexedDB after degrading since this store is only a
                    // cache (the app will still function correctly without the data).
                    // It's possible that deleting repair IndexedDB for the next app load,
                    // potentially by making a little more space available.
                    logger.log("IndexedDBStore trying to delete degraded data");
                    await this.backend.clearDatabase();
                    logger.log("IndexedDBStore delete after degrading succeeded");
                } catch (e) {
                    logger.warn("IndexedDBStore delete after degrading failed", e);
                }
                // Degrade the store from being an instance of `IndexedDBStore` to instead be
                // an instance of `MemoryStore` so that future API calls use the memory path
                // directly and skip IndexedDB entirely. This should be safe as
                // `IndexedDBStore` already extends from `MemoryStore`, so we are making the
                // store become its parent type in a way. The mutator methods of
                // `IndexedDBStore` also maintain the state that `MemoryStore` uses (many are
                // not overridden at all).
                if (fallbackFn) {
                    return fallbackFn.call(this, ...args);
                }
            }
        }) as DegradableFn<A, F extends string ? R : void>;
    }

    /**
     * Moves the pending events persisted to `localStorage`, where they were kept before they were kept in the database,
     * into the database.
     */
    private async migrateLegacyPendingEvents(): Promise<void> {
        const localStorage = this.localStorage;
        if (!localStorage) return;

        const keys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key?.startsWith(LEGACY_PENDING_EVENTS_PREFIX)) keys.push(key);
        }
        for (const key of keys) {
            const roomId = key.slice(LEGACY_PENDING_EVENTS_PREFIX.length);
            try {
                const serialized = localStorage.getItem(key);
                if (serialized) {
                    // as they were stored: if they were encrypted, it was with the name they are encrypted with now
                    await this.backend.setPendingEvents(roomId, JSON.parse(serialized));
                }
                localStorage.removeItem(key);
            } catch (e) {
                logger.error(`Could not migrate the persisted pending events of ${roomId}`, e);
            }
        }
    }

    /**
     * Whether pending events are persisted to the database, which they are once `startup()` has succeeded. If it is
     * under way this waits for it, so that pending events are neither read before those in the database have been
     * migrated to it, nor written to memory only to be lost.
     */
    private async persistsPendingEvents(): Promise<boolean> {
        if (!this.startupPromise) return false;
        try {
            await this.startupPromise;
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Pending events are persisted to the database as soon as they change, not with the rest of the data on `save()`,
     * so that they are not lost if the app is closed before then. If `startup()` has not been called they are kept in
     * memory only.
     */
    public async getPendingEvents(roomId: string): Promise<Partial<IEvent>[]> {
        await this.pendingEventsWrites.get(roomId);
        if (!(await this.persistsPendingEvents())) return super.getPendingEvents(roomId);

        try {
            const stored = await this.backend.getPendingEvents(roomId);
            if (!stored) return [];
            // stored without encryption, by a store without a key or before encryption was supported
            if (Array.isArray(stored)) return stored;

            if (!this.opts.pendingEventsKey) {
                logger.warn("Cannot read persisted pending events, as they are encrypted and we have no key");
                return [];
            }
            const decrypted = await decryptAESSecretStorageItem(
                stored,
                this.opts.pendingEventsKey,
                pendingEventsName(roomId),
            );
            return JSON.parse(decrypted);
        } catch (e) {
            logger.error("Could not read persisted pending events", e);
        }
        return [];
    }

    public setPendingEvents(roomId: string, events: Partial<IEvent>[]): Promise<void> {
        // Waiting for startup and encrypting are asynchronous, so chain the writes for each room to apply them in the
        // order they were made.
        const write: Promise<void> = (this.pendingEventsWrites.get(roomId) ?? Promise.resolve())
            .then(async () => {
                if (await this.persistsPendingEvents()) {
                    await this.writePendingEvents(roomId, events);
                } else {
                    await super.setPendingEvents(roomId, events);
                }
            })
            .catch((e) => logger.error("Could not persist pending events", e))
            .finally(() => {
                if (this.pendingEventsWrites.get(roomId) === write) this.pendingEventsWrites.delete(roomId);
            });
        this.pendingEventsWrites.set(roomId, write);
        return write;
    }

    private async writePendingEvents(roomId: string, events: Partial<IEvent>[]): Promise<void> {
        if (events.length === 0) {
            await this.backend.removePendingEvents(roomId);
            return;
        }

        let stored: StoredPendingEvents = events;
        if (this.opts.pendingEventsKey) {
            stored = await encryptAESSecretStorageItem(
                JSON.stringify(events),
                this.opts.pendingEventsKey,
                pendingEventsName(roomId),
            );
        }
        await this.backend.setPendingEvents(roomId, stored);
    }

    public saveToDeviceBatches(batches: ToDeviceBatchWithTxnId[]): Promise<void> {
        return this.backend.saveToDeviceBatches(batches);
    }

    public getOldestToDeviceBatch(): Promise<IndexedToDeviceBatch | null> {
        return this.backend.getOldestToDeviceBatch();
    }

    public removeToDeviceBatch(id: number): Promise<void> {
        return this.backend.removeToDeviceBatch(id);
    }

    public async getUserProfile(userId: string): Promise<SyncUserProfile | undefined> {
        return this.backend.getUserProfile(userId);
    }

    public async getUserProfileWithMetadata(userId: string): Promise<UserProfileCacheEntry | undefined> {
        return this.backend.getUserProfileWithMetadata(userId);
    }

    public async storeUserProfiles(
        userProfiles: Map<string, SyncUserProfile>,
        metadata?: Map<string, UserProfileMetadata>,
    ): Promise<void> {
        return metadata !== undefined
            ? this.backend.storeUserProfiles(userProfiles, metadata)
            : this.backend.storeUserProfiles(userProfiles);
    }

    public async removeUserProfiles(userIds: string[]): Promise<void> {
        return this.backend.removeUserProfiles(userIds);
    }
}

/** The prefix of the `localStorage` keys pending events were persisted under before they were kept in the database. */
const LEGACY_PENDING_EVENTS_PREFIX = "mx_pending_events_";

/**
 * @param roomId - ID of the room
 * @returns The name the pending events of the room are encrypted with, which is the `localStorage` key they were
 *     persisted under before they were kept in the database, so that those which were encrypted then can be migrated
 */
function pendingEventsName(roomId: string): string {
    return LEGACY_PENDING_EVENTS_PREFIX + roomId;
}

type DegradableFn<A extends Array<any>, T> = (...args: A) => Promise<T>;
