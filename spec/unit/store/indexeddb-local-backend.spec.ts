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

import "fake-indexeddb/auto";

import { LocalIndexedDBStoreBackend } from "../../../src/store/indexeddb-local-backend";
import type { SyncUserProfile, UserProfileMetadata } from "../../../src/models/user";
import type { IMinimalEvent, ISyncResponse } from "../../../src/sync-accumulator";
import type { UserTuple } from "../../../src/store/indexeddb-backend";

describe("LocalIndexedDBStoreBackend", () => {
    let backend: LocalIndexedDBStoreBackend;

    beforeEach(async () => {
        backend = new LocalIndexedDBStoreBackend(indexedDB, `get-user-profile-${Date.now()}-${Math.random()}`);
        await backend.connect();
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await backend.clearDatabase();
    });

    it("stores and retrieves a user profile for the given user ID", async () => {
        const userId = "@alice:example.org";
        const profile: SyncUserProfile = {
            displayname: "Alice",
            avatar_url: "mxc://example.org/avatar",
        };

        await backend.storeUserProfiles(new Map([[userId, profile]]));

        await expect(backend.getUserProfile(userId)).resolves.toEqual(profile);
    });

    it("returns undefined for a missing user profile", async () => {
        await expect(backend.getUserProfile("@missing:example.org")).resolves.toBeUndefined();
    });

    it("returns undefined once a user profile has been removed", async () => {
        const userId = "@alice:example.org";
        const profile: SyncUserProfile = {
            displayname: "Alice",
            avatar_url: "mxc://example.org/avatar",
        };

        await backend.storeUserProfiles(new Map([[userId, profile]]));

        await expect(backend.getUserProfile(userId)).resolves.toEqual(profile);
        await backend.removeUserProfiles([userId]);
        await expect(backend.getUserProfile(userId)).resolves.toBeUndefined();
        await expect(backend.getUserProfileWithMetadata(userId)).resolves.toBeUndefined();
    });

    it("stores and retrieves user profile metadata externally from profile content", async () => {
        const userId = "@alice:example.org";
        const profile: SyncUserProfile = {
            "displayname": "Alice",
            "m.status": { text: "Online" },
        };
        const metadata: UserProfileMetadata = {
            "displayname": { timestamp: 12345, fromSync: false },
            "m.status": { timestamp: 67890, fromSync: true },
        };

        await backend.storeUserProfiles(new Map([[userId, profile]]), new Map([[userId, metadata]]));

        await expect(backend.getUserProfile(userId)).resolves.toEqual(profile);
        await expect(backend.getUserProfileWithMetadata(userId)).resolves.toEqual({ profile, metadata });
    });

    it("stores, retrieves and removes the pending events of a room", async () => {
        const roomId = "!room:example.org";
        const events = [{ type: "m.room.message", content: { body: "hello" } }];
        const encrypted = { iv: "iv", ciphertext: "ciphertext", mac: "mac" };

        await expect(backend.getPendingEvents(roomId)).resolves.toBeUndefined();
        await backend.setPendingEvents(roomId, events);
        await expect(backend.getPendingEvents(roomId)).resolves.toEqual(events);
        await expect(backend.getPendingEvents("!other:example.org")).resolves.toBeUndefined();

        await backend.setPendingEvents(roomId, encrypted);
        await expect(backend.getPendingEvents(roomId)).resolves.toEqual(encrypted);

        await backend.removePendingEvents(roomId);
        await expect(backend.getPendingEvents(roomId)).resolves.toBeUndefined();
    });

    describe("syncToDatabase", () => {
        const readPersisted = async () => {
            const reader = new LocalIndexedDBStoreBackend(indexedDB, backend["dbName"].replace(/^matrix-js-sdk:/, ""));
            await reader.connect();
            try {
                return { sync: await reader.getSavedSync(), presence: await reader.getUserPresenceEvents() };
            } finally {
                await reader.destroy();
            }
        };
        const syncResp = (nextBatch: string, events: IMinimalEvent[] = []): ISyncResponse => ({
            next_batch: nextBatch,
            rooms: { join: {}, invite: {}, leave: {}, knock: {} },
            account_data: { events },
        });
        const online: UserTuple = ["@alice:example.org", { type: "m.presence", content: { presence: "online" } }];
        const offline: UserTuple = ["@alice:example.org", { type: "m.presence", content: { presence: "offline" } }];

        it("writes no partial data on async write failure", async () => {
            await backend.setSyncData(syncResp("saved", [{ type: "m.direct", content: { v: 1 } }]));
            await backend.syncToDatabase([online]);

            const realPut = IDBObjectStore.prototype.put;
            vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
                return this.name === "accountData" ? this.add(args[0]) : realPut.apply(this, args);
            });
            await backend.setSyncData(syncResp("failed", [{ type: "m.direct", content: { v: 2 } }]));
            await expect(backend.syncToDatabase([offline])).rejects.toMatchObject({ name: "ConstraintError" });

            const { sync, presence } = await readPersisted();
            expect(sync).toMatchObject({ nextBatch: "saved", accountData: [{ type: "m.direct", content: { v: 1 } }] });
            expect(presence).toEqual([online]);
        });

        it("aborts transaction and allows future saves on synchronous throw", async () => {
            await backend.setSyncData(syncResp("saved"));
            await backend.syncToDatabase([online]);

            const realPut = IDBObjectStore.prototype.put;
            vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
                if (this.name === "sync") throw new DOMException("Not clonable.", "DataCloneError");
                return realPut.apply(this, args);
            });
            await backend.setSyncData(syncResp("thrown", [{ type: "m.direct", content: {} }]));
            await expect(backend.syncToDatabase([offline])).rejects.toMatchObject({ name: "DataCloneError" });

            const before = await readPersisted();
            expect(before.sync).toMatchObject({ nextBatch: "saved", accountData: [] });
            expect(before.presence).toEqual([online]);

            vi.restoreAllMocks();
            await backend.syncToDatabase([offline]);
            const after = await readPersisted();
            expect(after.sync?.nextBatch).toBe("thrown");
            expect(after.presence).toEqual([offline]);
        });

        it("rejects when committing transaction aborts without an error event", async () => {
            await backend.setSyncData(syncResp("saved"));
            await backend.syncToDatabase([]);

            const realPut = IDBObjectStore.prototype.put;
            vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (this: IDBObjectStore, ...args) {
                const req = realPut.apply(this, args);
                req.addEventListener("success", () => this.transaction.abort());
                return req;
            });
            await backend.setSyncData(syncResp("aborted"));
            await expect(backend.syncToDatabase([])).rejects.toMatchObject({ name: "AbortError" });
            expect((await readPersisted()).sync?.nextBatch).toBe("saved");
        });
    });
});
