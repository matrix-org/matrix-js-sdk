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

    it("should use MemoryStore methods for pending events if no localStorage", async () => {
        vi.spyOn(MemoryStore.prototype, "setPendingEvents");
        vi.spyOn(MemoryStore.prototype, "getPendingEvents");

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage: undefined,
        });

        const events = [{ type: "test" }];
        await store.setPendingEvents(roomId, events);
        expect(MemoryStore.prototype.setPendingEvents).toHaveBeenCalledWith(roomId, events);
        await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
        expect(MemoryStore.prototype.getPendingEvents).toHaveBeenCalledWith(roomId);
    });

    it("should persist pending events to localStorage if available", async () => {
        vi.spyOn(MemoryStore.prototype, "setPendingEvents");
        vi.spyOn(MemoryStore.prototype, "getPendingEvents");

        const store = new IndexedDBStore({
            indexedDB: indexedDB,
            dbName: "database",
            localStorage,
        });

        await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
        const events = [{ type: "test" }];
        await store.setPendingEvents(roomId, events);
        expect(MemoryStore.prototype.setPendingEvents).not.toHaveBeenCalled();
        await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
        expect(MemoryStore.prototype.getPendingEvents).not.toHaveBeenCalled();
        expect(localStorage.getItem("mx_pending_events_" + roomId)).toBe(JSON.stringify(events));
        await store.setPendingEvents(roomId, []);
        expect(localStorage.getItem("mx_pending_events_" + roomId)).toBeNull();
    });

    describe("with a pending events key", () => {
        const pendingEventsKey = new TextEncoder().encode("pickle key");
        const events = [{ type: "m.room.message", content: { body: "secret" } }];

        afterEach(() => {
            localStorage.clear();
        });

        it("encrypts the pending events persisted to localStorage", async () => {
            const store = new IndexedDBStore({ indexedDB, dbName: "database", localStorage, pendingEventsKey });

            await store.setPendingEvents(roomId, events);
            const stored = localStorage.getItem("mx_pending_events_" + roomId)!;
            expect(stored).not.toContain("secret");
            expect(Object.keys(JSON.parse(stored)).sort()).toEqual(["ciphertext", "iv", "mac"]);

            // a new store with the same key, as after a reload
            const reloaded = new IndexedDBStore({ indexedDB, dbName: "database", localStorage, pendingEventsKey });
            await expect(reloaded.getPendingEvents(roomId)).resolves.toEqual(events);

            await store.setPendingEvents(roomId, []);
            expect(localStorage.getItem("mx_pending_events_" + roomId)).toBeNull();
        });

        it("cannot read the pending events with the wrong key, or without one", async () => {
            const store = new IndexedDBStore({ indexedDB, dbName: "database", localStorage, pendingEventsKey });
            await store.setPendingEvents(roomId, events);

            const otherKey = new TextEncoder().encode("another pickle key");
            const wrongKey = new IndexedDBStore({
                indexedDB,
                dbName: "database",
                localStorage,
                pendingEventsKey: otherKey,
            });
            await expect(wrongKey.getPendingEvents(roomId)).resolves.toEqual([]);
            const noKey = new IndexedDBStore({ indexedDB, dbName: "database", localStorage });
            await expect(noKey.getPendingEvents(roomId)).resolves.toEqual([]);
        });

        it("reads pending events which were persisted without encryption", async () => {
            localStorage.setItem("mx_pending_events_" + roomId, JSON.stringify(events));
            const store = new IndexedDBStore({ indexedDB, dbName: "database", localStorage, pendingEventsKey });
            await expect(store.getPendingEvents(roomId)).resolves.toEqual(events);
        });

        it("applies writes in the order they were made", async () => {
            const store = new IndexedDBStore({ indexedDB, dbName: "database", localStorage, pendingEventsKey });
            const later = [{ type: "m.room.message", content: { body: "later" } }];
            void store.setPendingEvents(roomId, events);
            void store.setPendingEvents(roomId, later);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual(later);

            void store.setPendingEvents(roomId, events);
            void store.setPendingEvents(roomId, []);
            await expect(store.getPendingEvents(roomId)).resolves.toEqual([]);
            expect(localStorage.getItem("mx_pending_events_" + roomId)).toBeNull();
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

        it("degrades on an aborted client options write", async () => {
            await store.storeClientOptions({ lazyLoadMembers: true });
            abortNextPut();
            await store.storeClientOptions({ lazyLoadMembers: false });

            expect(degraded).toHaveBeenCalledWith(expect.objectContaining({ name: "AbortError" }));
            expect(await (await openStore()).getClientOptions()).toBeUndefined();
        });
    });
});
