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
 * This is an internal module. See {@link MatrixHttpApi} for the public class.
 */

import { checkObjectHasKeys, deepCopy, encodeParams } from "../utils.ts";
import { type TypedEventEmitter } from "../models/typed-event-emitter.ts";
import { Method } from "./method.ts";
import { ConnectionError, MatrixError, TokenRefreshError } from "./errors.ts";
import {
    type BaseRequestOpts,
    HttpApiEvent,
    type HttpApiEventHandlerMap,
    type IHttpOpts,
    type IRequestOpts,
    type Body,
} from "./interface.ts";
import { anySignal, parseErrorResponse, timeoutSignal } from "./utils.ts";
import { sanitizeUrlForLogs } from "./logging.ts";
import { type QueryDict } from "../utils.ts";
import { TokenManager, TokenRefreshOutcome } from "./refresh.ts";

export class FetchHttpApi<O extends IHttpOpts> {
    private abortController = new AbortController();
    private readonly tokenManager: TokenManager;

    public constructor(
        private eventEmitter: TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>,
        public readonly opts: O,
    ) {
        checkObjectHasKeys(opts, ["baseUrl", "prefix"]);
        if (!opts.onlyData) {
            throw new Error("Constructing FetchHttpApi without `onlyData=true` is no longer supported.");
        }
        opts.useAuthorizationHeader = opts.useAuthorizationHeader ?? true;

        // Token requests share this instance's abort controller, so that `abort()` aborts
        // them along with any in-flight C-S API requests.
        this.tokenManager = new TokenManager(opts, () => this.abortController.signal);
    }

    public abort(): void {
        this.abortController.abort();
        this.abortController = new AbortController();
    }

    /**
     * Attempt to revoke the current access and refresh tokens with the OAuth2 authorization server, e.g. as
     * part of logging out an OAuth2-native session. Does nothing if `opts.oauth2ClientConfig` was not supplied.
     * @throws when discovery of the auth server metadata, or revocation of either token, fails
     */
    public async revokeOAuthTokens(): Promise<void> {
        return this.tokenManager.revokeTokens();
    }

    public fetch(resource: URL | string, options?: RequestInit): ReturnType<typeof globalThis.fetch> {
        if (this.opts.fetchFn) {
            return this.opts.fetchFn(resource, options);
        }
        return globalThis.fetch(resource, options);
    }

    /**
     * Sets the base URL for the identity server
     * @param url - The new base url
     */
    public setIdBaseUrl(url?: string): void {
        this.opts.idBaseUrl = url;
    }

    public idServerRequest<T extends object = Record<string, unknown>>(
        method: Method,
        path: string,
        params: Record<string, string | string[]> | undefined,
        prefix: string,
        accessToken?: string,
    ): Promise<T> {
        if (!this.opts.idBaseUrl) {
            throw new Error("No identity server base URL set");
        }

        let queryParams: QueryDict | undefined = undefined;
        let body: Record<string, string | string[]> | undefined = undefined;
        if (method === Method.Get) {
            queryParams = params;
        } else {
            body = params;
        }

        const fullUri = this.getUrl(path, queryParams, prefix, this.opts.idBaseUrl);

        const opts: IRequestOpts = {
            json: true,
            headers: {},
        };
        if (accessToken) {
            opts.headers!.Authorization = `Bearer ${accessToken}`;
        }

        return this.requestOtherUrl(method, fullUri, body, opts);
    }

    /**
     * Perform an authorised request to the homeserver.
     * @param method - The HTTP method e.g. "GET".
     * @param path - The HTTP path <b>after</b> the supplied prefix e.g.
     * "/createRoom".
     *
     * @param queryParams - A dict of query params (these will NOT be
     * urlencoded). If unspecified, there will be no query params.
     *
     * @param body - The HTTP JSON body.
     *
     * @param paramOpts - additional options.
     * When `paramOpts.doNotAttemptTokenRefresh` is true, token refresh will not be attempted
     * when an expired token is encountered. Used to only attempt token refresh once.
     *
     * @returns The parsed response.
     * @throws Error if a problem occurred. This includes network problems and Matrix-specific error JSON.
     */
    public authedRequest<T>(
        method: Method,
        path: string,
        queryParams: QueryDict = {},
        body?: Body,
        paramOpts: IRequestOpts = {},
    ): Promise<T> {
        return this.withTokenRefresh((accessToken) => {
            // avoid mutating paramOpts so they can be used on retry
            const opts = deepCopy(paramOpts);
            // we have to manually copy the abortSignal over as it is not a plain object
            opts.abortSignal = paramOpts.abortSignal;

            if (accessToken) {
                if (this.opts.useAuthorizationHeader) {
                    if (!opts.headers) {
                        opts.headers = {};
                    }
                    if (!opts.headers.Authorization) {
                        opts.headers.Authorization = `Bearer ${accessToken}`;
                    }
                    if (queryParams.access_token) {
                        delete queryParams.access_token;
                    }
                } else if (!queryParams.access_token) {
                    queryParams.access_token = accessToken;
                }
            }

            return this.request<T>(method, path, queryParams, body, opts);
        }, paramOpts.inhibitLogoutEmit);
    }

    /**
     * Perform an authorised `fetch` to an arbitrary URL, returning the raw {@link Response}.
     *
     * This behaves like the standard `fetch` API, other than that:
     *
     *  * The current access token is sent in an `Authorization: Bearer` header, unless `init.headers`
     *    already contains an `Authorization` header. (`opts.useAuthorizationHeader` is ignored: the token is
     *    never sent as a query parameter.) If there is no access token, the request is made without one.
     *
     *  * The access token is refreshed beforehand if it is about to expire. If the response is a 401 with
     *    a Matrix `M_UNKNOWN_TOKEN` error, the token is refreshed and the request is retried. If the token
     *    cannot be refreshed because the session is no longer valid, {@link HttpApiEvent.SessionLoggedOut}
     *    is emitted and the 401 response is returned.
     *
     *  * The request is aborted by {@link FetchHttpApi.abort} (and hence when the client is stopped), as well
     *    as by `init.signal`.
     *
     * Unlike the other request methods on this class, no other defaults are applied: non-2xx responses are
     * returned rather than thrown, network errors are not wrapped in a {@link ConnectionError}, the body is
     * not encoded or parsed, `opts.extraParams` are not added, and there is no timeout (`opts.localTimeoutMs`
     * is ignored; pass an `init.signal` to apply one).
     *
     * A `ReadableStream` request body can only be sent once, so such a request is never retried: a 401
     * response is returned as-is, without attempting to refresh the token.
     *
     * **The access token is sent to whichever server `resource` points at.** Callers are responsible for
     * ensuring that it is a server which should be trusted with the user's access token, which will normally
     * mean the user's homeserver. Bear in mind that `fetch` follows redirects by default.
     *
     * @param resource - The URL to fetch.
     * @param init - Standard `fetch` options.
     *
     * @returns The response, whatever its status code.
     * @throws if the request could not be made, as `fetch` does: e.g. a network problem, or the request was
     * aborted.
     * @throws {@link TokenRefreshError} if the access token had expired and refreshing it failed in a way
     * which does not indicate that the session is invalid.
     */
    public async authedFetch(resource: URL | string, init: RequestInit = {}): Promise<Response> {
        const urlForLogs = sanitizeUrlForLogs(resource);
        const method = init.method ?? Method.Get;
        // A stream can only be read once, so we have no way of sending it again in a retry.
        const canRetry = !(init.body instanceof ReadableStream);

        let unknownTokenError: MatrixError | undefined;
        let unknownTokenResponse: Response | undefined;

        try {
            return await this.withTokenRefresh(async (accessToken) => {
                const headers = new Headers(init.headers);
                if (accessToken && !headers.has("Authorization")) {
                    headers.set("Authorization", `Bearer ${accessToken}`);
                }

                const signals = [this.abortController.signal];
                if (init.signal) {
                    signals.push(init.signal);
                }

                this.opts.logger?.debug(`FetchHttpApi: --> ${method} ${urlForLogs}`);
                const start = Date.now();
                let res: Response;
                try {
                    // We use `AbortSignal.any` rather than `anySignal`, as the signal needs to remain
                    // connected for as long as the caller is reading the response body.
                    res = await this.fetch(resource, { ...init, headers, signal: AbortSignal.any(signals) });
                } catch (e) {
                    this.opts.logger?.debug(`FetchHttpApi: <-- ${method} ${urlForLogs} [${Date.now() - start}ms ${e}]`);
                    throw e;
                }
                this.opts.logger?.debug(
                    `FetchHttpApi: <-- ${method} ${urlForLogs} [${Date.now() - start}ms ${res.status}]`,
                );

                if (canRetry) {
                    // Throwing the error has `withTokenRefresh` refresh the token and call us again.
                    unknownTokenError = await getUnknownTokenError(res);
                    if (unknownTokenError) {
                        unknownTokenResponse = res;
                        throw unknownTokenError;
                    }
                }
                return res;
            });
        } catch (e) {
            if (unknownTokenResponse && e === unknownTokenError) {
                // The token could not be refreshed as the session is no longer valid, which the caller
                // can see for themselves from the response.
                return unknownTokenResponse;
            }
            throw e;
        }
    }

    /**
     * Perform an authenticated request, ensuring that the access token is fresh before it is made, and
     * refreshing the token and retrying the request if it fails with `M_UNKNOWN_TOKEN`.
     *
     * Emits {@link HttpApiEvent.SessionLoggedOut} and {@link HttpApiEvent.NoConsent} as appropriate.
     *
     * @param request - performs the request using the given access token, and rejects with a
     *     {@link MatrixError} if the homeserver returns an error. May be called more than once.
     * @param inhibitLogoutEmit - if true, {@link HttpApiEvent.SessionLoggedOut} will not be emitted.
     * @param attempt - the number of attempts made so far, including this one. Used to back off between
     *     token refresh attempts.
     * @returns the result of `request`.
     */
    protected async withTokenRefresh<T>(
        request: (accessToken: string | undefined) => Promise<T>,
        inhibitLogoutEmit?: boolean,
        attempt = 1,
    ): Promise<T> {
        // Take a snapshot of the current token state before we start the request so we can reference it if we error
        const requestSnapshot = await this.tokenManager.prepareForRequest();

        try {
            const response = await request(requestSnapshot.accessToken);
            return response;
        } catch (error) {
            if (!(error instanceof MatrixError)) {
                throw error;
            }

            if (error.errcode === "M_UNKNOWN_TOKEN") {
                const outcome = await this.tokenManager.handleUnknownToken(requestSnapshot, attempt);
                if (outcome === TokenRefreshOutcome.Success) {
                    // if we got a new token retry the request
                    return this.withTokenRefresh(request, inhibitLogoutEmit, attempt + 1);
                }
                if (outcome === TokenRefreshOutcome.Failure) {
                    throw new TokenRefreshError(error);
                }

                if (!inhibitLogoutEmit) {
                    this.eventEmitter.emit(HttpApiEvent.SessionLoggedOut, error);
                }
            } else if (error.errcode == "M_CONSENT_NOT_GIVEN") {
                this.eventEmitter.emit(HttpApiEvent.NoConsent, error.message, error.data.consent_uri);
            }

            throw error;
        }
    }

    /**
     * Perform a request to the homeserver without any credentials.
     * @param method - The HTTP method e.g. "GET".
     * @param path - The HTTP path <b>after</b> the supplied prefix e.g.
     * "/createRoom".
     *
     * @param queryParams - A dict of query params (these will NOT be
     * urlencoded). If unspecified, there will be no query params.
     *
     * @param body - The HTTP JSON body.
     *
     * @param opts - additional options
     *
     * @returns The parsed response.
     * @throws Error if a problem occurred. This includes network problems and Matrix-specific error JSON.
     */
    public request<T = unknown>(
        method: Method,
        path: string,
        queryParams?: QueryDict,
        body?: Body,
        opts?: IRequestOpts,
    ): Promise<T> {
        const fullUri = this.getUrl(path, queryParams, opts?.prefix, opts?.baseUrl);
        return this.requestOtherUrl<T>(method, fullUri, body, opts);
    }

    /**
     * Perform a request to an arbitrary URL.
     * @param method - The HTTP method e.g. "GET".
     * @param url - The HTTP URL object.
     *
     * @param body - The HTTP JSON body.
     *
     * @param opts - additional options
     *
     * @returns The parsed response.
     * @throws Error if a problem occurred. This includes network problems and Matrix-specific error JSON.
     */
    public async requestOtherUrl<T>(
        method: Method,
        url: URL | string,
        body?: Body,
        opts: BaseRequestOpts = {},
    ): Promise<T> {
        if (opts.json !== undefined && opts.rawResponseBody !== undefined) {
            throw new Error("Invalid call to `FetchHttpApi` sets both `opts.json` and `opts.rawResponseBody`");
        }

        const urlForLogs = sanitizeUrlForLogs(url);

        this.opts.logger?.debug(`FetchHttpApi: --> ${method} ${urlForLogs}`);

        const headers = Object.assign({}, opts.headers || {});

        const jsonResponse = !opts.rawResponseBody && opts.json !== false;
        if (jsonResponse) {
            if (!headers["Accept"]) {
                headers["Accept"] = "application/json";
            }
        }

        const timeout = opts.localTimeoutMs ?? this.opts.localTimeoutMs;
        const keepAlive = opts.keepAlive ?? false;
        const signals = [this.abortController.signal];
        if (timeout !== undefined) {
            signals.push(timeoutSignal(timeout));
        }
        if (opts.abortSignal) {
            signals.push(opts.abortSignal);
        }

        // If the body is an object, encode it as JSON and set the `Content-Type` header,
        // unless that has been explicitly inhibited by setting `opts.json: false`.
        // We can't use getPrototypeOf here as objects made in other contexts e.g. over postMessage won't have same ref
        let data: BodyInit;
        if (opts.json !== false && body?.constructor?.name === Object.name) {
            data = JSON.stringify(body);
            if (!headers["Content-Type"]) {
                headers["Content-Type"] = "application/json";
            }
        } else {
            data = body as BodyInit;
        }

        const { signal, cleanup } = anySignal(signals);

        // Set cache mode based on presence of Authorization header.
        // Browsers/proxies do not cache responses to requests with Authorization headers.
        // So specifying "no-cache" is redundant, and actually prevents caching
        // of preflight requests in CORS scenarios. As such, we only set "no-cache"
        // when there is no Authorization header.
        const cacheMode = "Authorization" in headers ? undefined : "no-cache";

        let res: Response;
        const start = Date.now();
        try {
            res = await this.fetch(url, {
                signal,
                method,
                body: data,
                headers,
                mode: "cors",
                redirect: "follow",
                referrer: "",
                referrerPolicy: "no-referrer",
                cache: cacheMode,
                credentials: "omit", // we send credentials via headers
                keepalive: keepAlive,
                priority: opts.priority,
            });

            this.opts.logger?.debug(
                `FetchHttpApi: <-- ${method} ${urlForLogs} [${Date.now() - start}ms ${res.status}]`,
            );
        } catch (e) {
            this.opts.logger?.debug(`FetchHttpApi: <-- ${method} ${urlForLogs} [${Date.now() - start}ms ${e}]`);
            if ((<Error>e).name === "AbortError") {
                throw e;
            }
            throw new ConnectionError("fetch failed", <Error>e);
        } finally {
            cleanup();
        }

        if (!res.ok) {
            throw parseErrorResponse(res, await res.text());
        }

        if (opts.rawResponseBody) {
            return (await res.blob()) as T;
        } else if (jsonResponse) {
            return await res.json();
        } else {
            return (await res.text()) as T;
        }
    }

    /**
     * Form and return a homeserver request URL based on the given path params and prefix.
     * @param path - The HTTP path <b>after</b> the supplied prefix e.g. "/createRoom".
     * @param queryParams - A dict of query params (these will NOT be urlencoded).
     * @param prefix - The full prefix to use e.g. "/_matrix/client/v2_alpha", defaulting to this.opts.prefix.
     * @param baseUrl - The baseUrl to use e.g. "https://matrix.org", defaulting to this.opts.baseUrl.
     * @returns URL
     */
    public getUrl(path: string, queryParams?: QueryDict, prefix?: string, baseUrl?: string): URL {
        const baseUrlWithFallback = baseUrl ?? this.opts.baseUrl;
        const baseUrlWithoutTrailingSlash = baseUrlWithFallback.endsWith("/")
            ? baseUrlWithFallback.slice(0, -1)
            : baseUrlWithFallback;
        const url = new URL(baseUrlWithoutTrailingSlash + (prefix ?? this.opts.prefix) + path);
        // If there are any params, encode and append them to the URL.
        if (this.opts.extraParams || queryParams) {
            const mergedParams = { ...this.opts.extraParams, ...queryParams };
            encodeParams(mergedParams, url.searchParams);
        }

        return url;
    }
}

/**
 * Check whether a response is a Matrix `M_UNKNOWN_TOKEN` error, without consuming its body.
 *
 * @param res - the response to check
 * @returns the error, or undefined if the response is anything else.
 */
async function getUnknownTokenError(res: Response): Promise<MatrixError | undefined> {
    if (res.status !== 401) return undefined;

    let error: Error;
    try {
        error = parseErrorResponse(res, await res.clone().text());
    } catch {
        // Not something we can make sense of, so not a Matrix error.
        return undefined;
    }
    return error instanceof MatrixError && error.errcode === "M_UNKNOWN_TOKEN" ? error : undefined;
}
