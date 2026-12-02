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

import * as RustSdkCryptoJs from "@matrix-org/matrix-sdk-crypto-wasm";
import { StoreHandle } from "@matrix-org/matrix-sdk-crypto-wasm";

import { MAX_INVITE_ACCEPTANCE_MS_FOR_KEY_BUNDLE, RustCrypto } from "./rust-crypto.ts";
import { type IHttpOpts, type MatrixHttpApi } from "../http-api/index.ts";
import { type ServerSideSecretStorage } from "../secret-storage.ts";
import { type Logger } from "../logger.ts";
import { type CryptoStore, MigrationState } from "../crypto/store/base.ts";
import {
    migrateFromLegacyCrypto,
    migrateLegacyLocalTrustIfNeeded,
    migrateRoomSettingsFromLegacyCrypto,
} from "./libolm_migration.ts";
import { type CryptoCallbacks, type X509SignFn, type X509ValidityFn } from "../crypto-api/index.ts";
import { ClientStoppedError } from "../errors.ts";

/**
 * The arguments used to initialise RustCrypto, passed in to initRustCrypto.
 *
 * @internal
 */
export interface InitRustCryptoArgs {
    /** A `Logger` instance that will be used for debug output. */
    logger: Logger;

    /**
     * Low-level HTTP interface: used to make outgoing requests required by the rust SDK.
     * We expect it to set the access token, etc.
     */
    http: MatrixHttpApi<IHttpOpts & { onlyData: true }>;

    /** The local user's User ID. */
    userId: string;

    /** The local user's Device ID. */
    deviceId: string;

    /** Interface to server-side secret storage. */
    secretStorage: ServerSideSecretStorage;

    /** Crypto callbacks provided by the application. */
    cryptoCallbacks: CryptoCallbacks;

    /**
     * The prefix to use on the indexeddbs created by rust-crypto.
     * If `null`, a memory store will be used.
     */
    storePrefix: string | null;

    /**
     * A passphrase to use to encrypt the indexeddb created by rust-crypto.
     *
     * Ignored if `storePrefix` is null, or `storeKey` is set.  If neither this nor `storeKey` is set
     * (and `storePrefix` is not null), the indexeddb will be unencrypted.
     */
    storePassphrase?: string;

    /**
     * A key to use to encrypt the indexeddb created by rust-crypto.
     *
     * Ignored if `storePrefix` is null. Otherwise, if it is set, it must be a 32-byte cryptographic key, which
     * will be used to encrypt the indexeddb. See also `storePassphrase`.
     */
    storeKey?: Uint8Array;

    /** If defined, we will check if any data needs migrating from this store to the rust store. */
    legacyCryptoStore?: CryptoStore;

    /** The pickle key for `legacyCryptoStore` */
    legacyPickleKey?: string;

    /**
     * A callback which will receive progress updates on migration from `legacyCryptoStore`.
     *
     * Called with (-1, -1) to mark the end of migration.
     */
    legacyMigrationProgressListener?: (progress: number, total: number) => void;

    /**
     * Whether to enable support for encrypting state events.
     */
    enableEncryptedStateEvents?: boolean;

    /**
     * Optional PEM-formatted string that provides CA certificates. These will
     * be used to check X.509 signatures on user identities. Any user identity
     * that has a valid signature according to the supplied CAs will be
     * considered verified, without any manual verification taking place.
     */
    caCertsPem?: string;

    /**
     * Optional async function for signing some data with an X.509 certificate.
     * Used to sign the user's identity so compatible clients will recognise
     * this user as verified without manual verification taking place. If you
     * supply this you must also supply {@link InitRustCryptoArgs#x509Validity}.
     */
    x509Signer?: X509SignFn;

    /**
     * Optional function returning the validity period of the X.509 certificate
     * used for signing, as the number of milliseconds since the Unix epoch. If
     * you supply this you must also supply {@link InitRustCryptoArgs#x509Signer}.
     */
    x509Validity?: X509ValidityFn;
}

/**
 * Preload the Rust Crypto and call `initAsync` on it.
 * Enables the downstream app to improve startup performance on the large WASM asset.
 * Safe to be called at any time, since `RustCryptoJs.initAsync()` is idempotent.
 *
 * @internal
 */
export async function preloadRustCrypto(): Promise<void> {
    await RustSdkCryptoJs.initAsync();
}

/**
 * Create a new `RustCrypto` implementation
 *
 * @param args - InitRustCryptoArgs
 * @internal
 */
export async function initRustCrypto(args: InitRustCryptoArgs): Promise<RustCrypto> {
    const { logger } = args;

    // initialise the rust matrix-sdk-crypto-wasm, if it hasn't already been done
    logger.debug("Initialising Rust crypto-sdk WASM artifact");
    await RustSdkCryptoJs.initAsync();

    logger.debug("Opening Rust CryptoStore");
    let storeHandle;
    if (args.storePrefix) {
        if (args.storeKey) {
            storeHandle = await StoreHandle.openWithKey(args.storePrefix, args.storeKey, logger);
        } else {
            storeHandle = await StoreHandle.open(args.storePrefix, args.storePassphrase, logger);
        }
    } else {
        storeHandle = await StoreHandle.open(null, null, logger);
    }

    if (args.legacyCryptoStore) {
        // We have a legacy crypto store, which we may need to migrate from.
        await migrateFromLegacyCrypto({
            legacyStore: args.legacyCryptoStore,
            storeHandle,
            ...args,
        });
    }

    const rustCrypto = await initOlmMachine(args, storeHandle);

    storeHandle.free();

    logger.debug("Completed rust crypto-sdk setup");
    return rustCrypto;
}

async function initOlmMachine(
    {
        logger,
        http,
        userId,
        deviceId,
        secretStorage,
        cryptoCallbacks,
        legacyCryptoStore,
        enableEncryptedStateEvents,
        caCertsPem,
        x509Signer,
        x509Validity,
    }: InitRustCryptoArgs,
    storeHandle: StoreHandle,
): Promise<RustCrypto> {
    logger.debug("Init OlmMachine");

    /* If we are given an x509Signer, we will need to wrap it, to pass in a utility class */
    let wrappedX509Signer: RustSdkCryptoJs.X509SignFn | undefined;
    if (x509Signer) {
        wrappedX509Signer = (msg): Promise<RustSdkCryptoJs.X509SignerResult> => x509Signer(msg, { certMatchesUserId });
    }

    const olmMachine = await RustSdkCryptoJs.OlmMachine.initFromStore(
        new RustSdkCryptoJs.UserId(userId),
        new RustSdkCryptoJs.DeviceId(deviceId),
        storeHandle,
        logger,
        caCertsPem,
        wrappedX509Signer,
        x509Validity,
    );

    // A final migration step, now that we have an OlmMachine.
    if (legacyCryptoStore) {
        await migrateRoomSettingsFromLegacyCrypto({
            logger,
            legacyStore: legacyCryptoStore,
            olmMachine,
        });
    }

    // Disable room key requests, per https://github.com/vector-im/element-web/issues/26524.
    olmMachine.roomKeyRequestsEnabled = false;

    const rustCrypto = new RustCrypto(
        logger,
        olmMachine,
        http,
        userId,
        deviceId,
        secretStorage,
        cryptoCallbacks,
        enableEncryptedStateEvents,
    );

    olmMachine.registerRoomKeyUpdatedCallback((sessions: RustSdkCryptoJs.RoomKeyInfo[]) =>
        rustCrypto.onRoomKeysUpdated(sessions),
    );
    olmMachine.registerRoomKeysWithheldCallback((withheld: RustSdkCryptoJs.RoomKeyWithheldInfo[]) =>
        rustCrypto.onRoomKeysWithheld(withheld),
    );
    olmMachine.registerUserIdentityUpdatedCallback((userId: RustSdkCryptoJs.UserId) =>
        rustCrypto.onUserIdentityUpdated(userId),
    );
    olmMachine.registerDevicesUpdatedCallback((userIds: string[]) => rustCrypto.onDevicesUpdated(userIds));

    const checkSecrets = (name: string): Promise<void> =>
        rustCrypto.checkSecrets(name).catch((e) => {
            if (e instanceof ClientStoppedError) {
                logger.debug("Secret check aborted by stop", e);
            } else {
                logger.error("Error checking secrets", e);
            }
        });

    // Check if there are any key backup secrets pending processing. There may be multiple secrets to process if several devices have gossiped them.
    // The `registerReceiveSecretCallback` function will only be triggered for new secrets. If the client is restarted before processing them, the secrets will need to be manually handled.
    void checkSecrets("m.megolm_backup.v1");

    // Register a callback to be notified when a new secret is received, as for now only the key backup secret is supported (the cross signing secrets are handled automatically by the OlmMachine)
    olmMachine.registerReceiveSecretCallback((name: string, _value: string) =>
        // Instead of directly checking the secret value, we poll the inbox to get all values for that secret type.
        // Once we have all the values, we can safely clear the secret inbox.
        checkSecrets(name),
    );

    // Tell the OlmMachine to think about its outgoing requests before we hand control back to the application.
    //
    // This is primarily a fudge to get it to correctly populate the `users_for_key_query` list, so that future
    // calls to getIdentity (etc) block until the key queries are performed.
    //
    // Note that we don't actually need to *make* any requests here; it is sufficient to tell the Rust side to think
    // about them.
    //
    // XXX: find a less hacky way to do this.
    await olmMachine.outgoingRequests();

    if (legacyCryptoStore && (await legacyCryptoStore.containsData())) {
        const migrationState = await legacyCryptoStore.getMigrationState();
        if (migrationState < MigrationState.INITIAL_OWN_KEY_QUERY_DONE) {
            logger.debug(`Performing initial key query after migration`);
            // We need to do an initial keys query so that the rust stack can properly update trust of
            // the user device and identity from the migrated private keys.
            // If not done, there is a short period where the own device/identity trust will be undefined after migration.
            let initialKeyQueryDone = false;
            while (!initialKeyQueryDone) {
                try {
                    await rustCrypto.userHasCrossSigningKeys(userId);
                    initialKeyQueryDone = true;
                } catch (e) {
                    // If the initial key query fails, we retry until it succeeds.
                    logger.error("Failed to check for cross-signing keys after migration, retrying", e);
                }
            }

            // If the private master cross-signing key was not cached in the legacy store, the rust session
            // will not be able to establish the trust of the user identity.
            // That means that after migration the session could revert to unverified.
            // In order to avoid asking the users to re-verify their sessions, we need to migrate the legacy local trust
            // (if the legacy session was already verified) to the new session.
            await migrateLegacyLocalTrustIfNeeded({ legacyCryptoStore, rustCrypto, logger });

            await legacyCryptoStore.setMigrationState(MigrationState.INITIAL_OWN_KEY_QUERY_DONE);
        }
    }

    // If we have any recently-joined rooms, see if we have a pending key bundle for them.
    for (const pendingDetails of await olmMachine.getAllRoomsPendingKeyBundles()) {
        const roomId = pendingDetails.roomId.toString();
        if (Date.now() - pendingDetails.inviteAcceptedAtMillis <= MAX_INVITE_ACCEPTANCE_MS_FOR_KEY_BUNDLE) {
            logger.info(
                `Checking for pending key bundle for recently-joined room ${roomId} (joined ${new Date(pendingDetails.inviteAcceptedAtMillis).toISOString()})`,
            );
            // Launch `maybeAcceptKeyBundle` without awaiting it so it cannot block crypto initialisation.
            // Failed or interrupted key queries/downloads leave the pending marker for a later startup to retry.
            rustCrypto.maybeAcceptKeyBundle(roomId, pendingDetails.inviterId.toString()).catch((err) => {
                logger.error("Error attempting to download a pending room key bundle", err);
            });
        } else {
            logger.info(
                `Clearing pending-key-bundle flag for room ${roomId} (too old: joined ${new Date(pendingDetails.inviteAcceptedAtMillis).toISOString()})`,
            );
            await olmMachine.clearRoomPendingKeyBundle(new RustSdkCryptoJs.RoomId(roomId));
        }
    }

    return rustCrypto;
}

/**
 * Parse the given PEM-encoded certificate, and determine if it matches the
 * given User ID.
 *
 * Returns `false` for unparseable certificates.
 */
function certMatchesUserId(userId: string, certificatePem: string): boolean {
    const wrappedUser = new RustSdkCryptoJs.UserId(userId);
    return RustSdkCryptoJs.x509CertMatchesUserId(wrappedUser, certificatePem);
}
