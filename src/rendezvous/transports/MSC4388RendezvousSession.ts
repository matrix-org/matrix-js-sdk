/*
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

import { type MatrixClient } from "../../client.ts";
import { ClientPrefix, ConnectionError, MatrixError, Method } from "../../http-api/index.ts";
import { logger as rootLogger } from "../../logger.ts";
import { secureRandomString } from "../../randomstring.ts";
import { RendezvousError } from "../RendezvousError.ts";
import {
    ClientRendezvousFailureReason,
    type RendezvousFailureListener,
    type RendezvousFailureReason,
} from "../RendezvousFailureReason.ts";

const logger = rootLogger.getChild("MSC4388");

/**
 * The set of identifiers used for the [MSC4388](https://github.com/matrix-org/matrix-spec-proposals/pull/4388)
 * rendezvous API and QR code format.
 */
export enum MSC4388Version {
    /** The stable identifiers: `/_matrix/client/v1/rendezvous`, `M_CONCURRENT_WRITE` and the `MATRIX` QR code prefix. */
    Stable = "stable",
    /**
     * The unstable identifiers used while MSC4388 was in development: `/_matrix/client/unstable/io.element.msc4388/rendezvous`,
     * `IO_ELEMENT_MSC4388_CONCURRENT_WRITE` and the `IO_ELEMENT_MSC4388` QR code prefix.
     */
    Unstable = "io.element.msc4388",
}

const ENDPOINTS: Record<MSC4388Version, { prefix: ClientPrefix; path: string }> = {
    [MSC4388Version.Stable]: { prefix: ClientPrefix.V1, path: "/rendezvous" },
    [MSC4388Version.Unstable]: { prefix: ClientPrefix.Unstable, path: "/io.element.msc4388/rendezvous" },
};

/**
 * The versions of the rendezvous API to try, in order of preference.
 */
const VERSION_PREFERENCE: readonly MSC4388Version[] = [MSC4388Version.Stable, MSC4388Version.Unstable];

/** How long to wait between polls of the rendezvous session, and before retrying after a transient error. */
const POLL_INTERVAL_MS = 1000;

/** How long to wait for a response to any single request before treating it as a transient failure. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * How many times to attempt to create a rendezvous session before giving up.
 *
 * Unlike a `PUT`, a `POST` is not idempotent, but retrying it is harmless: if the response to an earlier attempt was
 * lost then that session is never used and expires on the server.
 */
const MAX_CREATE_ATTEMPTS = 3;

/**
 * The length of the transaction IDs used to make `PUT` requests idempotent.
 *
 * MSC4388 scopes transaction IDs to the rendezvous session rather than the device, so they must be unlikely to collide
 * with those of the other device: 22 characters from a 62 character alphabet gives more than the required 128 bits.
 */
const TXN_ID_LENGTH = 22;

/**
 * Determine which version of the [MSC4388](https://github.com/matrix-org/matrix-spec-proposals/pull/4388) rendezvous
 * API, if any, can be used to create a rendezvous session on the homeserver that `client` is connected to.
 *
 * The discovery request is made with the client's access token, if it has one, as the homeserver can choose to only
 * allow authenticated users to create a rendezvous session.
 *
 * @param client - the client to check. It may or may not be authenticated.
 * @returns the version to use, preferring the stable one, or `undefined` if the rendezvous API is unavailable.
 */
export async function discoverMSC4388Version(client: MatrixClient): Promise<MSC4388Version | undefined> {
    for (const version of VERSION_PREFERENCE) {
        const { prefix, path } = ENDPOINTS[version];
        try {
            const response = await client.http.authedRequest<{ create_available?: unknown }>(
                Method.Get,
                path,
                undefined,
                undefined,
                { prefix, localTimeoutMs: REQUEST_TIMEOUT_MS },
            );
            if (response.create_available === true) {
                return version;
            }
            logger.info(`Rendezvous API (${version}) is available but this client cannot create a session`);
        } catch (e) {
            if (e instanceof MatrixError && e.httpStatus === 404) {
                logger.debug(`Rendezvous API (${version}) is not available`);
            } else {
                logger.warn(`Failed to discover rendezvous API (${version})`, e);
            }
        }
    }
    return undefined;
}

/**
 * Implements `EncodeStringAsBytes8` from MSC4388: one byte giving the length in bytes of the UTF-8 encoding of the
 * input, followed by the UTF-8 encoding of the input.
 *
 * @param input - the string to encode, which must be at most 255 bytes when UTF-8 encoded
 * @returns the MSC4388 `EncodeStringAsBytes8` encoding of the input.
 * @internal
 */
export function encodeStringAsBytes8(input: string): Uint8Array {
    const utf8 = new TextEncoder().encode(input);
    if (utf8.length > 255) {
        throw new Error(`Cannot encode a string of ${utf8.length} bytes in a single length byte`);
    }
    const result = new Uint8Array(1 + utf8.length);
    result[0] = utf8.length;
    result.set(utf8, 1);
    return result;
}

/**
 * Whether a failed request says nothing about the state of the rendezvous session, and so should be retried.
 *
 * MSC4388 requires that rate limiting, server errors, network errors and timeouts are not treated as a deviation from
 * the expected protocol.
 */
function isTransientError(e: unknown): boolean {
    if (e instanceof MatrixError) {
        return e.httpStatus === 429 || (e.httpStatus !== undefined && e.httpStatus >= 500);
    }
    // a request which exceeded REQUEST_TIMEOUT_MS is aborted
    return e instanceof ConnectionError || (e instanceof Error && e.name === "AbortError");
}

function retryDelayMs(e: unknown): number {
    if (e instanceof MatrixError && e.httpStatus === 429) {
        return e.getRetryAfterMs() ?? POLL_INTERVAL_MS;
    }
    return POLL_INTERVAL_MS;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function isValidExpiry(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The insecure rendezvous session from [MSC4388](https://github.com/matrix-org/matrix-spec-proposals/pull/4388),
 * for use by the device that generates the QR code.
 *
 * It provides a single payload slot on the homeserver that two devices take turns to write to, and does not provide
 * any confidentiality or integrity itself: see {@link MSC4388SecureChannel} for that.
 */
export class MSC4388RendezvousSession {
    /**
     * Called when the rendezvous session fails, expires or is cancelled.
     */
    public onFailure?: RendezvousFailureListener;

    /**
     * The base URL of the homeserver that the rendezvous session is created on, exactly as it is to be encoded in the
     * QR code.
     */
    public readonly baseUrl: string;

    /**
     * The version of the rendezvous API in use.
     */
    public readonly version: MSC4388Version;

    private readonly client: MatrixClient;
    private readonly abortController = new AbortController();
    private _id?: string;
    /**
     * The sequence token of the payload currently in the rendezvous session as far as we know: from our last `POST` or
     * `PUT`, or the last `GET` that returned a new payload. It is the compare-and-swap token for our next `PUT`.
     */
    private sequenceToken?: string;
    /**
     * The value of {@link sequenceToken} immediately before the last `GET` that returned a new payload, i.e. the token
     * of the payload that the received payload replaced.
     */
    private sequenceTokenBeforeLastReceive?: string;
    private expiresAt?: number;
    private expiryTimer?: ReturnType<typeof setTimeout>;
    private cancelReason?: RendezvousFailureReason;
    private closed = false;

    /**
     * @param client - the client whose homeserver to create the rendezvous session on. It may or may not be
     *   authenticated. The access token, if any, is only sent when creating the session.
     * @param version - the version of the rendezvous API to use, from {@link discoverMSC4388Version}.
     * @param onFailure - called when the rendezvous session fails, expires or is cancelled.
     */
    public constructor({
        client,
        version,
        onFailure,
    }: {
        client: MatrixClient;
        version: MSC4388Version;
        onFailure?: RendezvousFailureListener;
    }) {
        this.client = client;
        this.version = version;
        this.onFailure = onFailure;
        this.baseUrl = client.baseUrl;
    }

    /**
     * The ID of the rendezvous session, once it has been created by the first call to {@link send}.
     */
    public get id(): string | undefined {
        return this._id;
    }

    /**
     * Whether the rendezvous session has been created and can be used.
     */
    public get ready(): boolean {
        return this._id !== undefined && !this.cancelled && !this.closed;
    }

    /**
     * Whether the rendezvous session has been cancelled, including because it expired.
     */
    public get cancelled(): boolean {
        return this.cancelReason !== undefined;
    }

    /**
     * Write a payload to the rendezvous session, creating the session on the first call.
     *
     * Transient failures are retried, reusing the same transaction ID so that the server does not apply the payload
     * twice, until the request succeeds or the session expires or is cancelled.
     *
     * If the server reports that the session no longer exists, or that another payload was written since we last
     * read the session, then the session is cancelled as the protocol cannot safely continue.
     *
     * @param data - the payload to write.
     * @throws RendezvousError if the session has been cancelled, or is cancelled as a result of the request.
     */
    public async send(data: string): Promise<void> {
        this.assertUsable();
        if (this._id === undefined) {
            await this.create(data);
        } else {
            await this.update(this._id, data);
        }
    }

    private async create(data: string): Promise<void> {
        const { path } = ENDPOINTS[this.version];
        let response: { id?: unknown; sequence_token?: unknown; expires_in_ms?: unknown };
        for (let attempt = 1; ; attempt++) {
            try {
                response = await this.client.http.authedRequest(Method.Post, path, undefined, { data }, this.opts());
                break;
            } catch (e) {
                this.assertUsable();
                if (attempt < MAX_CREATE_ATTEMPTS && isTransientError(e)) {
                    logger.warn(`Failed to create rendezvous session, retrying (attempt ${attempt})`, e);
                    await this.wait(retryDelayMs(e));
                    this.assertUsable();
                    continue;
                }
                throw e;
            }
        }

        const { id, sequence_token: sequenceToken, expires_in_ms: expiresInMs } = response;
        if (!isNonEmptyString(id) || !isNonEmptyString(sequenceToken) || !isValidExpiry(expiresInMs)) {
            throw new RendezvousError(
                "Invalid response when creating rendezvous session",
                ClientRendezvousFailureReason.Unknown,
            );
        }
        this._id = id;
        this.sequenceToken = sequenceToken;
        this.setExpiry(expiresInMs);
        logger.info(`Created rendezvous session using ${this.version} API, expiring in ${expiresInMs}ms`);
    }

    private async update(id: string, data: string): Promise<void> {
        const { path } = ENDPOINTS[this.version];
        // a retry must reuse the same transaction ID, sequence token and data
        const txnId = secureRandomString(TXN_ID_LENGTH);
        const body = { sequence_token: this.sequenceToken, data };
        while (true) {
            let response: { sequence_token?: unknown };
            try {
                response = await this.client.http.request(
                    Method.Put,
                    `${path}/${encodeURIComponent(id)}/${txnId}`,
                    undefined,
                    body,
                    this.opts(),
                );
            } catch (e) {
                this.assertUsable();
                if (e instanceof MatrixError && e.httpStatus === 404) {
                    return this.fail(ClientRendezvousFailureReason.Unknown, "Rendezvous session no longer exists");
                }
                if (e instanceof MatrixError && e.httpStatus === 409) {
                    // MSC4388: the other device would not write before reading our previous payload, so this is
                    // indistinguishable from a third party writing to the session and we must fail closed.
                    logger.warn(`Concurrent write to rendezvous session (${e.errcode})`);
                    return this.fail(
                        ClientRendezvousFailureReason.InsecureChannelDetected,
                        "Rendezvous session was written to concurrently",
                    );
                }
                if (isTransientError(e)) {
                    logger.warn("Failed to write to rendezvous session, retrying", e);
                    await this.wait(retryDelayMs(e));
                    this.assertUsable();
                    continue;
                }
                throw e;
            }

            if (!isNonEmptyString(response.sequence_token)) {
                return this.fail(ClientRendezvousFailureReason.Unknown, "Invalid response when writing payload");
            }
            this.sequenceToken = response.sequence_token;
            return;
        }
    }

    /**
     * Wait for the other device to write a new payload to the rendezvous session.
     *
     * A payload is new if its sequence token differs from the one we last knew about, so this will not return a
     * payload that we wrote ourselves.
     *
     * @returns the new payload.
     * @throws RendezvousError if the session expires or is cancelled before a new payload is available.
     */
    public async receive(): Promise<string> {
        this.assertUsable();
        const id = this._id;
        if (id === undefined) {
            throw new Error("Rendezvous session has not been created");
        }
        const { path } = ENDPOINTS[this.version];

        while (true) {
            let response: { data?: unknown; sequence_token?: unknown; expires_in_ms?: unknown };
            try {
                response = await this.client.http.request(
                    Method.Get,
                    `${path}/${encodeURIComponent(id)}`,
                    undefined,
                    undefined,
                    this.opts(),
                );
            } catch (e) {
                this.assertUsable();
                if (e instanceof MatrixError && e.httpStatus === 404) {
                    return this.fail(ClientRendezvousFailureReason.Unknown, "Rendezvous session no longer exists");
                }
                if (isTransientError(e)) {
                    logger.debug("Failed to poll rendezvous session, retrying", e);
                    await this.wait(retryDelayMs(e));
                    this.assertUsable();
                    continue;
                }
                logger.warn("Unexpected error polling rendezvous session", e);
                return this.fail(ClientRendezvousFailureReason.Unknown, "Failed to poll rendezvous session");
            }

            const { data, sequence_token: sequenceToken, expires_in_ms: expiresInMs } = response;
            if (typeof data !== "string" || !isNonEmptyString(sequenceToken)) {
                return this.fail(ClientRendezvousFailureReason.Unknown, "Invalid response when polling");
            }
            if (isValidExpiry(expiresInMs)) {
                this.setExpiry(expiresInMs);
            }

            if (sequenceToken !== this.sequenceToken) {
                this.sequenceTokenBeforeLastReceive = this.sequenceToken;
                this.sequenceToken = sequenceToken;
                return data;
            }

            await this.wait(POLL_INTERVAL_MS);
            this.assertUsable();
        }
    }

    /**
     * Cancel the rendezvous session.
     *
     * Any request in progress is aborted, {@link onFailure} is called and, unless the session has expired, the session
     * is deleted from the server so that the other device also fails promptly.
     *
     * Has no effect if the session has already been cancelled or closed.
     *
     * @param reason - the reason for the cancellation. {@link ClientRendezvousFailureReason.Unknown} is replaced with
     *   {@link ClientRendezvousFailureReason.Expired} if the session has expired.
     */
    public async cancel(reason: RendezvousFailureReason): Promise<void> {
        if (this.cancelled || this.closed) return;
        if (
            reason === ClientRendezvousFailureReason.Unknown &&
            this.expiresAt !== undefined &&
            Date.now() >= this.expiresAt
        ) {
            reason = ClientRendezvousFailureReason.Expired;
        }
        this.cancelReason = reason;
        this.stop();
        this.onFailure?.(reason);

        if (reason !== ClientRendezvousFailureReason.Expired) {
            await this.delete();
        }
    }

    /**
     * Close the rendezvous session once it is no longer needed, aborting any request in progress.
     *
     * The session is not deleted from the server, as the other device might not yet have read our last payload. It
     * will expire on the server instead.
     */
    public async close(): Promise<void> {
        this.closed = true;
        this.stop();
    }

    /**
     * The additional authentication data to use when sealing a payload to send over the secure channel.
     *
     * MSC4388 binds each payload to the sequence token of the payload that it replaces, which for a send is the
     * compare-and-swap token that will be sent in the body of the `PUT`.
     */
    public getAdditionalAuthenticationDataForSend(): Uint8Array {
        if (this.sequenceToken === undefined) {
            throw new Error("Rendezvous session has not been created");
        }
        return this.buildAdditionalAuthenticationData(this.sequenceToken);
    }

    /**
     * The additional authentication data to use when opening the payload most recently returned by {@link receive}.
     *
     * MSC4388 binds each payload to the sequence token of the payload that it replaces, which for a receive is the
     * token that we held before the `GET` that returned it.
     */
    public getAdditionalAuthenticationDataForReceive(): Uint8Array {
        if (this.sequenceTokenBeforeLastReceive === undefined) {
            throw new Error("No payload has been received");
        }
        return this.buildAdditionalAuthenticationData(this.sequenceTokenBeforeLastReceive);
    }

    /**
     * `EncodeStringAsBytes8(BaseUrl) || EncodeStringAsBytes8(RendezvousId) || EncodeStringAsBytes8(SequenceToken)`
     */
    private buildAdditionalAuthenticationData(sequenceToken: string): Uint8Array {
        if (this._id === undefined) {
            throw new Error("Rendezvous session has not been created");
        }
        const parts = [this.baseUrl, this._id, sequenceToken].map(encodeStringAsBytes8);
        const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
        let offset = 0;
        for (const part of parts) {
            result.set(part, offset);
            offset += part.length;
        }
        return result;
    }

    private opts(): { prefix: ClientPrefix; localTimeoutMs: number; abortSignal: AbortSignal } {
        return {
            prefix: ENDPOINTS[this.version].prefix,
            localTimeoutMs: REQUEST_TIMEOUT_MS,
            abortSignal: this.abortController.signal,
        };
    }

    private assertUsable(): void {
        if (this.cancelReason !== undefined) {
            throw new RendezvousError("Rendezvous session cancelled", this.cancelReason);
        }
        if (this.closed) {
            throw new Error("Rendezvous session closed");
        }
    }

    private async fail(reason: RendezvousFailureReason, message: string): Promise<never> {
        logger.warn(`Rendezvous session failed: ${message}`);
        await this.cancel(reason);
        throw new RendezvousError(message, this.cancelReason ?? reason);
    }

    /**
     * Set the time at which the session expires.
     *
     * The expiry is fixed when the session is created, so a later report from the server can bring it forward (e.g.
     * to correct for clock drift) but never postpone it.
     */
    private setExpiry(expiresInMs: number): void {
        const expiresAt = Date.now() + expiresInMs;
        if (this.expiresAt !== undefined && expiresAt >= this.expiresAt) {
            return;
        }
        if (this.expiryTimer !== undefined) {
            clearTimeout(this.expiryTimer);
        }
        this.expiresAt = expiresAt;
        this.expiryTimer = setTimeout(() => {
            this.expiryTimer = undefined;
            void this.cancel(ClientRendezvousFailureReason.Expired);
        }, expiresInMs);
    }

    private stop(): void {
        if (this.expiryTimer !== undefined) {
            clearTimeout(this.expiryTimer);
            this.expiryTimer = undefined;
        }
        this.abortController.abort();
    }

    private wait(ms: number): Promise<void> {
        const signal = this.abortController.signal;
        return new Promise((resolve) => {
            if (signal.aborted) {
                resolve();
                return;
            }
            const done = (): void => {
                clearTimeout(timer);
                signal.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            signal.addEventListener("abort", done);
        });
    }

    private async delete(): Promise<void> {
        if (this._id === undefined) return;
        const { prefix, path } = ENDPOINTS[this.version];
        try {
            // not using this.opts() as the abort signal has already fired
            await this.client.http.request(
                Method.Delete,
                `${path}/${encodeURIComponent(this._id)}`,
                undefined,
                undefined,
                {
                    prefix,
                    localTimeoutMs: REQUEST_TIMEOUT_MS,
                },
            );
        } catch (e) {
            logger.debug("Failed to delete rendezvous session", e);
        }
    }
}
