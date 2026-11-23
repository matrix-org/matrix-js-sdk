/*
Copyright 2024 The Matrix.org Foundation C.I.C.
Copyright 2026 Element Creations Ltd.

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

import {
    type EstablishedHpkeChannel,
    HpkeRecipientChannel,
    type QrCodeIntent,
    type UnidirectionalRecipientChannel,
} from "@matrix-org/matrix-sdk-crypto-wasm";

import { decodeBase64 } from "../../base64.ts";
import { logger as rootLogger } from "../../logger.ts";
import { RendezvousError } from "../RendezvousError.ts";
import {
    ClientRendezvousFailureReason,
    type RendezvousFailureListener,
    type RendezvousFailureReason,
} from "../RendezvousFailureReason.ts";
import {
    encodeStringAsBytes8,
    type MSC4388RendezvousSession,
    MSC4388Version,
} from "../transports/MSC4388RendezvousSession.ts";

const logger = rootLogger.getChild("MSC4388");

const QR_CODE_PREFIX: Record<MSC4388Version, string> = {
    [MSC4388Version.Stable]: "MATRIX",
    [MSC4388Version.Unstable]: "IO_ELEMENT_MSC4388",
};

/** The QR code type byte that identifies the MSC4388 format. */
const QR_CODE_TYPE = 0x03;

const CURVE25519_PUBLIC_KEY_LENGTH = 32;

const LOGIN_INITIATE_MESSAGE = "MATRIX_QR_CODE_LOGIN_INITIATE";
const LOGIN_OK_MESSAGE = "MATRIX_QR_CODE_LOGIN_OK";

/**
 * Encode the data for a QR code in the format defined by MSC4388.
 *
 * @param version - which set of identifiers to use for the prefix.
 * @param intent - the intent of the device generating the QR code.
 * @param publicKey - the ephemeral Curve25519 public key of the device generating the QR code.
 * @param rendezvousId - the ID of the rendezvous session.
 * @param baseUrl - the base URL of the homeserver that the rendezvous session is on, which is encoded exactly as given.
 * @returns the binary data to encode in the QR code.
 * @internal
 */
export function encodeMSC4388QrCode(
    version: MSC4388Version,
    intent: QrCodeIntent,
    publicKey: Uint8Array,
    rendezvousId: string,
    baseUrl: string,
): Uint8Array {
    if (publicKey.length !== CURVE25519_PUBLIC_KEY_LENGTH) {
        throw new Error(`Invalid public key length ${publicKey.length}`);
    }
    const parts = [
        new TextEncoder().encode(QR_CODE_PREFIX[version]),
        Uint8Array.of(QR_CODE_TYPE, intent),
        publicKey,
        encodeStringAsBytes8(rendezvousId),
        encodeStringAsBytes8(baseUrl),
    ];
    const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

enum State {
    /** {@link MSC4388SecureChannel.connect} has not been called. */
    New,
    /** Waiting for the other device to scan the QR code and send LoginInitiateMessage. */
    Connecting,
    /** LoginOkMessage has been sent and the user must enter the check code shown on the other device. */
    AwaitingCheckCode,
    /** The user has entered the correct check code. */
    Secure,
    /** The channel has failed, been cancelled or been closed. */
    Closed,
}

/**
 * The secure channel from [MSC4388](https://github.com/matrix-org/matrix-spec-proposals/pull/4388), for use by the
 * device that generates the QR code ("Device G").
 *
 * The channel is established by {@link connect} once the other device has scanned the QR code. Payloads can be received
 * as soon as it is established, but nothing can be sent until the user has entered the check code shown on the other
 * device and it has been checked with {@link verifyCheckCode}.
 *
 * The channel fails closed: if anything is received that could have been written by a third party then the rendezvous
 * session is cancelled, the key material is discarded and a {@link RendezvousError} with reason
 * {@link ClientRendezvousFailureReason.InsecureChannelDetected} is thrown.
 *
 * Imports `@matrix-org/matrix-sdk-crypto-wasm` so should be async-imported to avoid bundling the WASM into the main
 * bundle.
 */
export class MSC4388SecureChannel {
    private state = State.New;
    private recipientChannel?: HpkeRecipientChannel;
    private establishedChannel?: EstablishedHpkeChannel;
    private code?: Uint8Array;

    /**
     * @param rendezvousSession - the rendezvous session to communicate over.
     * @param intent - the intent to encode in the QR code.
     */
    public constructor(
        private readonly rendezvousSession: MSC4388RendezvousSession,
        public readonly intent: QrCodeIntent,
    ) {
        this.recipientChannel = new HpkeRecipientChannel();
    }

    /**
     * Called when the channel fails, expires or is cancelled.
     */
    public get onFailure(): RendezvousFailureListener | undefined {
        return this.rendezvousSession.onFailure;
    }

    public set onFailure(listener: RendezvousFailureListener | undefined) {
        this.rendezvousSession.onFailure = listener;
    }

    /**
     * Generate the data for the QR code. The rendezvous session must already have been created.
     *
     * @returns the binary data to encode in the QR code.
     */
    public async generateCode(): Promise<Uint8Array> {
        if (this.code) {
            return this.code;
        }
        const { id, baseUrl, version } = this.rendezvousSession;
        if (id === undefined) {
            throw new Error("Rendezvous session has not been created");
        }
        if (!this.recipientChannel) {
            throw new Error("Channel closed");
        }
        const publicKey = decodeBase64(this.recipientChannel.publicKey.toBase64());
        this.code = encodeMSC4388QrCode(version, this.intent, publicKey, id, baseUrl);
        return this.code;
    }

    /**
     * The check code for the user to compare with the other device, or `undefined` if the channel is not established.
     */
    public getCheckCode(): string | undefined {
        const checkCode = this.establishedChannel?.checkCode;
        if (!checkCode) {
            return undefined;
        }
        try {
            // MSC4388 ensures that the first digit is never 0 so this is always two digits
            return String(checkCode.to_digit());
        } finally {
            checkCode.free();
        }
    }

    /**
     * Wait for the other device to scan the QR code, and establish the secure channel with it.
     *
     * The QR code must have been generated first. MSC4388 permits only one attempt to establish the channel per
     * rendezvous session, so this can only be called once.
     *
     * @throws RendezvousError if the channel could not be established.
     */
    public async connect(): Promise<void> {
        if (this.state === State.Closed) {
            throw new Error("Channel closed");
        }
        if (this.state !== State.New) {
            throw new Error("Channel has already been connected");
        }
        if (!this.code || !this.recipientChannel) {
            throw new Error("QR code has not been generated");
        }
        this.state = State.Connecting;

        try {
            logger.info("Waiting for LoginInitiateMessage");
            const loginInitiateMessage = await this.rendezvousSession.receive();

            // Step 5: the first new payload must be LoginInitiateMessage, bound to this rendezvous session.
            // MSC4388 requires that our ephemeral secret key is discarded as soon as it has been used, so that a
            // second LoginInitiateMessage can never be processed.
            const recipientChannel = this.recipientChannel;
            this.recipientChannel = undefined;
            let unidirectionalChannel: UnidirectionalRecipientChannel;
            let plaintext: string;
            try {
                ({ channel: unidirectionalChannel, message: plaintext } = recipientChannel.establishChannel(
                    loginInitiateMessage,
                    this.rendezvousSession.getAdditionalAuthenticationDataForReceive(),
                ));
            } catch (e) {
                logger.warn("Failed to open LoginInitiateMessage", e);
                return await this.failClosed("Invalid LoginInitiateMessage received");
            } finally {
                recipientChannel.free();
            }

            if (plaintext !== LOGIN_INITIATE_MESSAGE) {
                unidirectionalChannel.free();
                return await this.failClosed("Invalid LoginInitiateMessage received");
            }

            const { channel, initialResponse } = unidirectionalChannel.establishBidirectionalChannel(
                LOGIN_OK_MESSAGE,
                this.rendezvousSession.getAdditionalAuthenticationDataForSend(),
            );
            unidirectionalChannel.free();
            this.establishedChannel = channel;

            logger.info("Sending LoginOkMessage");
            await this.rendezvousSession.send(initialResponse);
            this.state = State.AwaitingCheckCode;
        } catch (e) {
            await this.cancel(e instanceof RendezvousError ? e.code : ClientRendezvousFailureReason.Unknown);
            throw e;
        }
    }

    /**
     * Check the code that the user entered on this device against the check code of the channel.
     *
     * This is step 7 of MSC4388, and nothing can be sent over the channel until it has succeeded. If it fails then the
     * user may try again.
     *
     * @param enteredCode - the code that the user entered, as shown on the other device.
     * @returns whether the code matched.
     */
    public verifyCheckCode(enteredCode: string): boolean {
        if (this.state === State.Secure) {
            return true;
        }
        if (this.state !== State.AwaitingCheckCode) {
            throw new Error("Channel is not connected");
        }
        if (enteredCode !== this.getCheckCode()) {
            logger.info("Entered check code does not match");
            return false;
        }
        this.state = State.Secure;
        return true;
    }

    /**
     * Encrypt and send a payload to the other device.
     *
     * @param plaintext - the payload to send.
     * @throws Error if the check code has not yet been verified with {@link verifyCheckCode}.
     */
    public async secureSend(plaintext: string): Promise<void> {
        if (this.state === State.AwaitingCheckCode) {
            throw new Error("Cannot send until the check code has been verified");
        }
        if (this.state !== State.Secure || !this.establishedChannel) {
            throw new Error("Channel is not connected");
        }
        const ciphertext = this.establishedChannel.seal(
            plaintext,
            this.rendezvousSession.getAdditionalAuthenticationDataForSend(),
        );
        await this.rendezvousSession.send(ciphertext);
    }

    /**
     * Receive and decrypt a payload from the other device.
     *
     * This is permitted before the check code has been verified, as the other device has already verified the channel.
     *
     * @returns the decrypted payload.
     * @throws RendezvousError if the payload could not be decrypted, or the rendezvous session fails.
     */
    public async secureReceive(): Promise<string> {
        if ((this.state !== State.AwaitingCheckCode && this.state !== State.Secure) || !this.establishedChannel) {
            throw new Error("Channel is not connected");
        }
        const ciphertext = await this.rendezvousSession.receive();
        try {
            return this.establishedChannel.open(
                ciphertext,
                this.rendezvousSession.getAdditionalAuthenticationDataForReceive(),
            );
        } catch (e) {
            // indistinguishable from a payload written by a third party
            logger.warn("Failed to open payload", e);
            return await this.failClosed("Invalid payload received");
        }
    }

    /**
     * Close the channel once it is no longer needed, discarding the key material.
     *
     * The rendezvous session is not deleted, as the other device might not yet have read our last payload.
     */
    public async close(): Promise<void> {
        this.discardKeys();
        await this.rendezvousSession.close();
    }

    /**
     * Cancel the channel, discarding the key material and deleting the rendezvous session.
     *
     * @param reason - the reason for the cancellation.
     */
    public async cancel(reason: RendezvousFailureReason): Promise<void> {
        this.discardKeys();
        await this.rendezvousSession.cancel(reason);
    }

    /**
     * Whether the rendezvous session has been cancelled, including because it expired.
     */
    public get cancelled(): boolean {
        return this.rendezvousSession.cancelled;
    }

    private async failClosed(message: string): Promise<never> {
        await this.cancel(ClientRendezvousFailureReason.InsecureChannelDetected);
        throw new RendezvousError(message, ClientRendezvousFailureReason.InsecureChannelDetected);
    }

    private discardKeys(): void {
        this.state = State.Closed;
        this.recipientChannel?.free();
        this.recipientChannel = undefined;
        this.establishedChannel?.free();
        this.establishedChannel = undefined;
    }
}
