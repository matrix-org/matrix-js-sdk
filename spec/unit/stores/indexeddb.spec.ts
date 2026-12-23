/*
Copyright 2022 The Matrix.org Foundation C.I.C.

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
 * @vitest-environment happy-dom
 */

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";

import { IndexedDBStore, type IStateEventWithRoomId, MatrixEvent, MemoryStore, User, UserEvent } from "../../../src";
import type { ISyncResponse } from "../../../src/sync-accumulator";
import { emitPromise } from "../../test-utils/test-utils";
import { LocalIndexedDBStoreBackend } from "../../../src/store/indexeddb-local-backend";
import { RemoteIndexedDBStoreBackend } from "../../../src/store/indexeddb-remote-backend";
import encryptAESSecretStorageItem from "../../../src/utils/encryptAESSecretStorageItem";

describe("IndexedDBStore", () => {
    afterEach(() => {
        vi.clearAllMocks();
    });

    const roomId = "!room:id";
    it("should degrade to MemoryStore on IDB errors", async () => {
        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
        });
        await store.startup();

        const member1: IStateEventWithRoomId = {
            room_id: roomId,
            event_id: "!ev1:id",
            sender: "@user1:id",
            state_key: "@user1:id",
            type: "m.room.member",
            origin_server_ts: 123,
            content: {},
        };
        const member2: IStateEventWithRoomId = {
            room_id: roomId,
            event_id: "!ev2:id",
            sender: "@user2:id",
            state_key: "@user2:id",
            type: "m.room.member",
            origin_server_ts: 123,
            content: {},
        };

        expect(await store.getOutOfBandMembers(roomId)).toBe(null);
        await store.setOutOfBandMembers(roomId, [member1]);
        expect(await store.getOutOfBandMembers(roomId)).toHaveLength(1);

        // Simulate a broken IDB
        (store.backend as LocalIndexedDBStoreBackend)["db"]!.transaction = (): IDBTransaction => {
            const err = new Error(
                "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
            );
            err.name = "InvalidStateError";
            throw err;
        };

        expect(await store.getOutOfBandMembers(roomId)).toHaveLength(1);
        await Promise.all([
            emitPromise(store["emitter"], "degraded"),
            store.setOutOfBandMembers(roomId, [member1, member2]),
        ]);
        expect(await store.getOutOfBandMembers(roomId)).toHaveLength(2);
    });

    it("should degrade to local IDB backend if remote worker fails to start", async () => {
        const store = new IndexedDBStore({
            workerFactory: () => {
                const w = {
                    postMessage: vi.fn(),
                } as unknown as Worker;
                setTimeout(() => {
                    w.onerror!({ error: "IndexedDB worker failed to connect" } as ErrorEvent);
                }, 100);
                return w;
            },
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
        });

        expect(store.backend).toBeInstanceOf(RemoteIndexedDBStoreBackend);
        await store.startup();
        expect(store.backend).toBeInstanceOf(LocalIndexedDBStoreBackend);
    });

    it("should handle failed queries", async () => {
        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
        });
        await store.startup();

        // Simulate a failed query
        let txn: IDBRequest;
        (store.backend as LocalIndexedDBStoreBackend)["db"]!.transaction = (): IDBTransaction => {
            return {
                objectStore: (name: string) =>
                    ({
                        name,
                        openCursor: (query: unknown) => {
                            return (txn = {
                                error: new DOMException("Expected error"),
                            } as IDBRequest);
                        },
                    }) as IDBObjectStore,
            } as IDBTransaction;
        };

        // Call backend directly as otherwise the error is masked.
        const promise = store.backend.getClientOptions();
        // The function uses a Promise.then(() => trick to delay execution
        // so we need to wait before we can call the txn onerror handler.
        process.nextTick(() => {
            txn!.onerror!(new Event("we-ignore-this"));
        });

        await expect(() => promise).rejects.toThrow("selectQuery failed for client_options");
    });

    it("should clear the database and start afresh if the stored data cannot be read", async () => {
        const indexedDB = new IDBFactory();
        const dbName = "unreadable";

        // 1. Create a store with some saved sync data
        const firstStore = new IndexedDBStore({ indexedDB, dbName, localStorage });
        await firstStore.startup();
        await firstStore.setSyncData({ next_batch: "batch1", rooms: {} } as any);
        await firstStore.save(true);
        await firstStore.destroy();

        // 2. Make the saved sync data unreadable, as Chromium does when a large value's blob file is missing
        const loadSyncData = vi
            .spyOn(LocalIndexedDBStoreBackend.prototype as any, "loadSyncData")
            .mockRejectedValueOnce(new Error("selectQuery failed for sync"));
        onTestFinished(() => loadSyncData.mockRestore());

        // 3. Startup should succeed on a fresh database instead of failing every time
        const store = new IndexedDBStore({ indexedDB, dbName, localStorage });
        await store.startup();
        expect(loadSyncData).toHaveBeenCalledTimes(2);
        expect(store.backend).toBeInstanceOf(LocalIndexedDBStoreBackend);
        expect(await store.getSavedSync()).toBeNull();
        expect(await store.isNewlyCreated()).toBe(true);

        // 4. The fresh database is usable
        await store.setSyncData({ next_batch: "batch2", rooms: {} } as any);
        await store.save(true);
        expect(await store.getSavedSyncToken()).toBe("batch2");
    });

    it("should fail startup if the stored data still cannot be read after clearing", async () => {
        const indexedDB = new IDBFactory();
        const loadSyncData = vi
            .spyOn(LocalIndexedDBStoreBackend.prototype as any, "loadSyncData")
            .mockRejectedValue(new Error("selectQuery failed for sync"));
        onTestFinished(() => loadSyncData.mockRestore());

        const store = new IndexedDBStore({ indexedDB, dbName: "always-unreadable", localStorage });
        await expect(store.startup()).rejects.toThrow("selectQuery failed for sync");
        expect(loadSyncData).toHaveBeenCalledTimes(2);
    });

    it("Should load presence events on startup", async () => {
        // 1. Create idb database
        const indexedDB = new IDBFactory();
        const setupResolvers = Promise.withResolvers<Event>();
        const req = indexedDB.open("matrix-js-sdk:db3", 1);
        let db: IDBDatabase;
        req.onupgradeneeded = () => {
            db = req.result;
            db.createObjectStore("users", { keyPath: ["userId"] });
            db.createObjectStore("accountData", { keyPath: ["type"] });
            db.createObjectStore("sync", { keyPath: ["clobber"] });
        };
        req.onsuccess = setupResolvers.resolve;
        await setupResolvers.promise;

        // 2. Fill in user presence data
        const writeResolvers = Promise.withResolvers<Event>();
        const transaction = db!.transaction(["users"], "readwrite");
        const objectStore = transaction.objectStore("users");
        const request = objectStore.put({
            userId: "@alice:matrix.org",
            event: {
                content: {
                    presence: "online",
                },
                sender: "@alice:matrix.org",
                type: "m.presence",
            },
        });
        request.onsuccess = writeResolvers.resolve;
        await writeResolvers.promise;

        // 3. Close database
        req.result.close();

        // 2. Check if the code loads presence events
        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "db3",
            localStorage,
        });
        let userCreated = false;
        let presenceEventEmitted = false;
        store.setUserCreator((id: string) => {
            userCreated = true;
            const user = new User(id);
            user.on(UserEvent.Presence, () => {
                presenceEventEmitted = true;
            });
            return user;
        });
        await store.startup();
        expect(userCreated).toBe(true);
        expect(presenceEventEmitted).toBe(true);
    });

    describe("pending events", () => {
        const events = [{ type: "m.room.message", content: { body: "secret" } }];
        let dbName: string;
        let dbCount = 0;

        beforeEach(() => {
            // a database of its own for each test
            dbName = `pending-events-${dbCount++}`;
        });

        afterEach(() => {
            localStorage.clear();
        });

        async function startStore(pendingEventsKey?: Uint8Array<ArrayBuffer>): Promise<IndexedDBStore> {
            const store = new IndexedDBStore({ indexedDB, dbName, localStorage, pendingEventsKey });
            await store.startup();
            return store;
        }

        it("keeps them in memory if it is not started up", async () => {
            vi.spyOn(MemoryStore.prototype, "setPendingEvents");
            vi.spyOn(MemoryStore.prototype, "getPendingEvents");
            const store = new IndexedDBStore({ indexedDB, dbName });

            await store.setPendingEvents(roomId, events);
            expect(MemoryStore.prototype.setPendingEvents).toHaveBeenCalledWith(roomId, events);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
            expect(MemoryStore.prototype.getPendingEvents).toHaveBeenCalledWith(roomId);
        });

        it("waits for a startup which is under way, rather than missing those in the database", async () => {
            const persisted = await startStore();
            await persisted.setPendingEvents(roomId, events);
            const later = [{ type: "m.room.message", content: { body: "later" } }];
            localStorage.setItem("mx_pending_events_!other:id", JSON.stringify(later));

            // as a room created while the store is starting up would
            const store = new IndexedDBStore({ indexedDB, dbName, localStorage });
            const startup = store.startup();
            const read = store.getPendingEvents(roomId);
            const migratedRead = store.getPendingEvents("!other:id");
            const write = store.setPendingEvents("!new:id", later);
            await startup;

            await expect(read).resolves.toEqual(events);
            await expect(migratedRead).resolves.toEqual(later);
            await write;
            await expect(store.backend.getPendingEvents("!new:id")).resolves.toEqual(later);
        });

        it("keeps them in memory if startup fails", async () => {
            const store = new IndexedDBStore({ indexedDB, dbName });
            vi.spyOn(store.backend, "connect").mockRejectedValue(new Error("no database for you"));

            await expect(store.startup()).rejects.toThrow("no database for you");
            await store.setPendingEvents(roomId, events);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
        });

        it("persists them to the database, without needing localStorage", async () => {
            vi.spyOn(MemoryStore.prototype, "setPendingEvents");
            const store = new IndexedDBStore({ indexedDB, dbName });
            await store.startup();

            await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
            await store.setPendingEvents(roomId, events);
            expect(MemoryStore.prototype.setPendingEvents).not.toHaveBeenCalled();
            await expect(store.backend.getPendingEvents(roomId)).resolves.toEqual(events);

            // a new store, as after a reload
            const reloaded = new IndexedDBStore({ indexedDB, dbName });
            await reloaded.startup();
            await expect(reloaded.getPendingEvents(roomId)).resolves.toEqual(events);

            await store.setPendingEvents(roomId, []);
            await expect(store.backend.getPendingEvents(roomId)).resolves.toBeUndefined();
            await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
        });

        it("are deleted along with the rest of the data", async () => {
            const store = await startStore();
            await store.setPendingEvents(roomId, events);

            await store.deleteAllData();
            const reloaded = await startStore();
            await expect(reloaded.getPendingEvents(roomId)).resolves.toEqual([]);
        });

        it("applies writes in the order they were made", async () => {
            const store = await startStore(new TextEncoder().encode("pickle key"));
            const later = [{ type: "m.room.message", content: { body: "later" } }];
            void store.setPendingEvents(roomId, events);
            void store.setPendingEvents(roomId, later);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual(later);

            void store.setPendingEvents(roomId, events);
            void store.setPendingEvents(roomId, []);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
            await expect(store.backend.getPendingEvents(roomId)).resolves.toBeUndefined();
        });

        describe("with a pending events key", () => {
            const pendingEventsKey = new TextEncoder().encode("pickle key");

            it("encrypts them", async () => {
                const store = await startStore(pendingEventsKey);

                await store.setPendingEvents(roomId, events);
                const stored = await store.backend.getPendingEvents(roomId);
                expect(JSON.stringify(stored)).not.toContain("secret");
                expect(Object.keys(stored!).sort()).toEqual(["ciphertext", "iv", "mac"]);

                // a new store with the same key, as after a reload
                const reloaded = await startStore(pendingEventsKey);
                await expect(reloaded.getPendingEvents(roomId)).resolves.toEqual(events);
            });

            it("cannot read them with the wrong key, or without one", async () => {
                const store = await startStore(pendingEventsKey);
                await store.setPendingEvents(roomId, events);

                const wrongKey = await startStore(new TextEncoder().encode("another pickle key"));
                await expect(wrongKey.getPendingEvents(roomId)).resolves.toEqual([]);
                const noKey = await startStore();
                await expect(noKey.getPendingEvents(roomId)).resolves.toEqual([]);
            });

            it("reads those which were persisted without encryption", async () => {
                const store = await startStore();
                await store.setPendingEvents(roomId, events);

                const withKey = await startStore(pendingEventsKey);
                await expect(withKey.getPendingEvents(roomId)).resolves.toEqual(events);
            });
        });

        describe("persisted to localStorage, as they were before", () => {
            const legacyKey = "mx_pending_events_" + roomId;

            it("moves them to the database on startup", async () => {
                localStorage.setItem(legacyKey, JSON.stringify(events));
                localStorage.setItem("unrelated", "value");

                const store = await startStore();
                expect(localStorage.getItem(legacyKey)).toBeNull();
                expect(localStorage.getItem("unrelated")).toBe("value");
                await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);

                // and do not come back once they are gone
                await store.setPendingEvents(roomId, []);
                const reloaded = await startStore();
                await expect(reloaded.getPendingEvents(roomId)).resolves.toEqual([]);
            });

            it("moves those which were encrypted, and can still decrypt them", async () => {
                const pendingEventsKey = new TextEncoder().encode("pickle key");
                localStorage.setItem(
                    legacyKey,
                    JSON.stringify(
                        await encryptAESSecretStorageItem(JSON.stringify(events), pendingEventsKey, legacyKey),
                    ),
                );

                const store = await startStore(pendingEventsKey);
                expect(localStorage.getItem(legacyKey)).toBeNull();
                await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
            });

            it("leaves them in localStorage if they cannot be moved", async () => {
                localStorage.setItem(legacyKey, "not json");

                const store = await startStore();
                expect(localStorage.getItem(legacyKey)).toBe("not json");
                await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
            });
        });
    });

    it("should resolve isNewlyCreated to true if no database existed initially", async () => {
        const store = new IndexedDBStore({
            indexedDB,
            dbName: "db1",
            localStorage,
        });
        await store.startup();

        await expect(store.isNewlyCreated()).resolves.toBeTruthy();
    });

    it("should resolve isNewlyCreated to false if database existed already", async () => {
        let store = new IndexedDBStore({
            indexedDB,
            dbName: "db2",
            localStorage,
        });
        await store.startup();

        store = new IndexedDBStore({
            indexedDB,
            dbName: "db2",
            localStorage,
        });
        await store.startup();

        await expect(store.isNewlyCreated()).resolves.toBeFalsy();
    });

    it("should resolve isNewlyCreated to false if database existed already but needs upgrade", async () => {
        const requestSuccessResolvers = Promise.withResolvers<Event>();
        // seed db3 to Version 1 so it forces a migration
        const req = indexedDB.open("matrix-js-sdk:db3", 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            db.createObjectStore("users", { keyPath: ["userId"] });
            db.createObjectStore("accountData", { keyPath: ["type"] });
            db.createObjectStore("sync", { keyPath: ["clobber"] });
        };
        req.onsuccess = requestSuccessResolvers.resolve;
        await requestSuccessResolvers.promise;
        req.result.close();

        const store = new IndexedDBStore({
            indexedDB,
            dbName: "db3",
            localStorage,
        });
        await store.startup();

        await expect(store.isNewlyCreated()).resolves.toBeFalsy();
    });

    it("should emit 'closed' if database is unexpectedly closed", async () => {
        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
        });
        await store.startup();

        const storeClosedResolvers = Promise.withResolvers<void>();
        store.on("closed", storeClosedResolvers.resolve);

        // @ts-ignore - private field access
        (store.backend as LocalIndexedDBStoreBackend).db!.onclose!({} as Event);
        await expect(storeClosedResolvers.promise).resolves.toBeUndefined();
    });

    it("should use remote backend if workerFactory passed", async () => {
        const workerPostMessageResolvers = Promise.withResolvers<void>();
        class MockWorker {
            postMessage(data: any) {
                if (data.command === "setupWorker") {
                    workerPostMessageResolvers.resolve();
                }
            }
        }

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
            workerFactory: () => new MockWorker() as Worker,
        });
        store.startup();
        await expect(workerPostMessageResolvers.promise).resolves.toBeUndefined();
    });

    it("remote worker should pass closed event", async () => {
        const worker = new (class MockWorker {
            postMessage(data: any) {}
        })() as Worker;

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
            workerFactory: () => worker,
        });
        store.startup();

        const storeClosedResolvers = Promise.withResolvers<void>();
        store.on("closed", storeClosedResolvers.resolve);
        (worker as any).onmessage({ data: { command: "closed" } });
        await expect(storeClosedResolvers.promise).resolves.toBeUndefined();
    });

    it("remote worker should pass command failures", async () => {
        const worker = new (class MockWorker {
            private onmessage!: (data: any) => void;
            postMessage(data: any) {
                if (data.command === "setupWorker" || data.command === "connect") {
                    this.onmessage({
                        data: {
                            command: "cmd_success",
                            seq: data.seq,
                        },
                    });
                    return;
                }

                this.onmessage({
                    data: {
                        command: "cmd_fail",
                        seq: data.seq,
                        error: new Error("Test"),
                    },
                });
            }
        })() as unknown as Worker;

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
            workerFactory: () => worker,
        });
        await expect(store.startup()).rejects.toThrow("Test");
    });

    it("remote worker should terminate upon destroy call", async () => {
        const terminate = vi.fn();
        const worker = new (class MockWorker {
            private onmessage!: (data: any) => void;
            postMessage(data: any) {
                this.onmessage({
                    data: {
                        command: "cmd_success",
                        seq: data.seq,
                        result: [],
                    },
                });
            }
            public terminate = terminate;
        })() as unknown as Worker;

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
            workerFactory: () => worker,
        });
        await store.startup();
        await store.destroy();
        expect(terminate).toHaveBeenCalled();
    });

    describe("sync save failures", () => {
        let factory: IDBFactory;
        let store: IndexedDBStore;
        const degraded = vi.fn();
        const syncResponse = (nextBatch: string): ISyncResponse => ({
            next_batch: nextBatch,
            rooms: { join: {}, invite: {}, leave: {}, knock: {} },
            account_data: { events: [] },
        });

        const openStore = async () => {
            const store = new IndexedDBStore({ indexedDB: factory });
            onTestFinished(() => store.destroy());
            store.setUserCreator((userId) => new User(userId));
            await store.startup();
            return store;
        };

        const abortNextPut = () => {
            const put = IDBObjectStore.prototype.put;
            const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (
                this: IDBObjectStore,
                ...args
            ) {
                const request = put.apply(this, args);
                request.addEventListener("success", () => this.transaction.abort());
                return request;
            });
            onTestFinished(() => spy.mockRestore());
        };

        beforeEach(async () => {
            factory = new IDBFactory();
            store = await openStore();
            store.on("degraded", degraded);
            await store.setSyncData(syncResponse("saved"));
            await store.save(true);
        });

        it("keeps the saved token on abort and retries sync data and presence on the next save", async () => {
            const user = new User("@bob:example.org");
            user.setPresenceEvent(
                new MatrixEvent({ type: "m.presence", sender: user.userId, content: { presence: "online" } }),
            );
            store.storeUser(user);

            await store.setSyncData(syncResponse("aborted"));
            abortNextPut();
            await store.save(true);

            expect(degraded).not.toHaveBeenCalled();
            expect(await (await openStore()).getSavedSyncToken()).toBe("saved");

            await store.save(true);
            const reader = await openStore();
            expect(await reader.getSavedSyncToken()).toBe("aborted");
            expect(reader.getUser(user.userId)?.events.presence?.getContent()).toEqual({ presence: "online" });
        });

        it("degrades on a non-abort sync save failure", async () => {
            const error = new DOMException("The database connection is closing", "InvalidStateError");
            const db = (store.backend as LocalIndexedDBStoreBackend)["db"]!;
            const transaction = vi.spyOn(db, "transaction").mockImplementationOnce(() => {
                throw error;
            });
            onTestFinished(() => transaction.mockRestore());
            await store.save(true);

            expect(degraded).toHaveBeenCalledWith(error);
            expect(await (await openStore()).getSavedSyncToken()).toBeUndefined();
        });

        it.each(["before", "after"])("keeps the saved token when a save fails %s the close event", async (when) => {
            const db = (store.backend as LocalIndexedDBStoreBackend)["db"]!;
            const fireClose = () => db.onclose!(new Event("close"));
            const error = new DOMException("Connection to Indexed Database server lost", "UnknownError");
            if (when === "before") {
                const transaction = vi.spyOn(db, "transaction").mockImplementationOnce(() => {
                    db.close();
                    throw error;
                });
                onTestFinished(() => transaction.mockRestore());
            } else {
                db.close();
                fireClose();
            }

            await store.save(true);
            if (when === "before") fireClose();
            expect(degraded).toHaveBeenCalledWith(when === "before" ? error : expect.any(Error));
            expect(await (await openStore()).getSavedSyncToken()).toBe("saved");
        });

        it("degrades on an aborted client options write", async () => {
            await store.storeClientOptions({ lazyLoadMembers: true });
            abortNextPut();
            await store.storeClientOptions({ lazyLoadMembers: false });

            expect(degraded).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }));
            expect(await (await openStore()).getClientOptions()).toBeUndefined();
        });
    });
});
