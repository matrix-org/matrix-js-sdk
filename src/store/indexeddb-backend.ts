/*
Copyright 2021 The Matrix.org Foundation C.I.C.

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

import { type ISavedSync } from "./index.ts";
import { type IEvent, type IStateEventWithRoomId, type IStoredClientOpts, type ISyncResponse } from "../matrix.ts";
import { type IndexedToDeviceBatch, type ToDeviceBatchWithTxnId } from "../models/ToDeviceMessage.ts";
import { type SyncUserProfile, type UserProfileCacheEntry, type UserProfileMetadata } from "../models/user.ts";
import { type AESEncryptedSecretStoragePayload } from "../@types/AESEncryptedSecretStoragePayload.ts";

export interface IIndexedDBBackend {
    connect(onClose?: () => void): Promise<void>;
    syncToDatabase(userTuples: UserTuple[]): Promise<void>;
    isNewlyCreated(): Promise<boolean>;
    setSyncData(syncData: ISyncResponse): Promise<void>;
    getSavedSync(): Promise<ISavedSync | null>;
    getNextBatchToken(): Promise<string>;
    clearDatabase(): Promise<void>;
    getOutOfBandMembers(roomId: string): Promise<IStateEventWithRoomId[] | null>;
    setOutOfBandMembers(roomId: string, membershipEvents: IStateEventWithRoomId[]): Promise<void>;
    clearOutOfBandMembers(roomId: string): Promise<void>;
    getUserPresenceEvents(): Promise<UserTuple[]>;
    getClientOptions(): Promise<IStoredClientOpts | undefined>;
    storeClientOptions(options: IStoredClientOpts): Promise<void>;
    saveToDeviceBatches(batches: ToDeviceBatchWithTxnId[]): Promise<void>;
    getOldestToDeviceBatch(): Promise<IndexedToDeviceBatch | null>;
    removeToDeviceBatch(id: number): Promise<void>;
    getUserProfile(userId: string): Promise<SyncUserProfile | undefined>;
    getUserProfileWithMetadata(userId: string): Promise<UserProfileCacheEntry | undefined>;
    storeUserProfiles(
        userProfiles: Map<string, SyncUserProfile>,
        metadata?: Map<string, UserProfileMetadata>,
    ): Promise<void>;
    removeUserProfiles(userIds: string[]): Promise<void>;
    getPendingEvents(roomId: string): Promise<StoredPendingEvents | undefined>;
    setPendingEvents(roomId: string, events: StoredPendingEvents): Promise<void>;
    removePendingEvents(roomId: string): Promise<void>;
    destroy(): Promise<void>;
}

/** The pending events of a room as stored: either as they are, or encrypted with the store's `pendingEventsKey`. */
export type StoredPendingEvents = Partial<IEvent>[] | AESEncryptedSecretStoragePayload;

export type UserTuple = [userId: string, presenceEvent: Partial<IEvent>];
