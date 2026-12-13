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

import fetchMock from "@fetch-mock/vitest";
import { type Mocked, type MockedFunction } from "vitest";

import { FetchHttpApi } from "../../../src/http-api/fetch";
import { TypedEventEmitter } from "../../../src/models/typed-event-emitter";
import {
    ClientPrefix,
    HttpApiEvent,
    type HttpApiEventHandlerMap,
    IdentityPrefix,
    type IHttpOpts,
    MatrixError,
    Method,
    TokenRefreshError,
} from "../../../src";
import { emitPromise } from "../../test-utils/test-utils";
import { type QueryDict, sleep } from "../../../src/utils";
import { type Logger } from "../../../src/logger";
import { makeDelegatedAuthMetadata } from "../../test-utils/auth";

// setupTests mocks `timeoutSignal` due to hanging timers
vi.unmock("../../../src/http-api/utils");

function makeTokenResponse(
    accessToken: string,
    refreshToken?: string,
    expiresIn?: number,
): { access_token: string; refresh_token?: string; token_type: string; expires_in?: number } {
    return {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: "Bearer",
        expires_in: expiresIn,
    };
}

describe("FetchHttpApi", () => {
    const baseUrl = "http://baseUrl";
    const idBaseUrl = "http://idBaseUrl";
    const prefix = ClientPrefix.V3;
    const tokenInactiveError = new MatrixError({ errcode: "M_UNKNOWN_TOKEN", error: "Token is not active" }, 401);

    /** The URL a `fetch` was called with, as a string. The SDK only ever passes a `URL` or a string. */
    const requestUrl = (resource: RequestInfo | URL): string => (resource as URL | string).toString();

    /**
     * Wraps a mocked `fetchFn` so that it only sees requests to the homeserver: requests to any other origin,
     * i.e. the authorization server, are handed to `fetchMock` instead. The SDK makes its authorization server
     * requests via `fetchFn` too, so this lets a test stub the homeserver with a simple mock whilst stubbing the
     * authorization server with `fetchMock` routes.
     */
    function homeserverOnly(fetchFn: MockedFunction<Window["fetch"]>): typeof globalThis.fetch {
        const homeserverOrigin = new URL(baseUrl).origin;
        return (resource, init) =>
            new URL(requestUrl(resource)).origin === homeserverOrigin
                ? fetchFn(resource, init)
                : fetchMock.fetchHandler(resource, init);
    }

    /**
     * Makes a `fetchFn` whose response to a request never resolves, but rejects with an `AbortError` if the
     * request's signal is aborted, in the same way as a real `fetch` would. Requests to any other origin get
     * `homeserverResponse`.
     */
    function makeHangingAuthServerFetchFn(homeserverResponse: unknown): MockedFunction<Window["fetch"]> {
        const homeserverOrigin = new URL(baseUrl).origin;
        return vi.fn((resource: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
            if (new URL(requestUrl(resource)).origin === homeserverOrigin) {
                return Promise.resolve(homeserverResponse as Response);
            }
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
            });
        });
    }

    beforeEach(() => {
        vi.useRealTimers();
    });

    it("should support aborting multiple times", () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });

        api.request(Method.Get, "/foo");
        api.request(Method.Get, "/baz");
        expect((fetchFn.mock.calls[0][0] as URL).href.endsWith("/foo")).toBeTruthy();
        expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBeFalsy();
        expect((fetchFn.mock.calls[1][0] as URL).href.endsWith("/baz")).toBeTruthy();
        expect(fetchFn.mock.calls[1][1]?.signal?.aborted).toBeFalsy();

        api.abort();
        expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBeTruthy();
        expect(fetchFn.mock.calls[1][1]?.signal?.aborted).toBeTruthy();

        api.request(Method.Get, "/bar");
        expect((fetchFn.mock.calls[2][0] as URL).href.endsWith("/bar")).toBeTruthy();
        expect(fetchFn.mock.calls[2][1]?.signal?.aborted).toBeFalsy();

        api.abort();
        expect(fetchFn.mock.calls[2][1]?.signal?.aborted).toBeTruthy();
    });

    it.each([
        ["localTimeoutMs", "json", true, {}],
        ["abortSignal", "json", true, {}],
        ["api.abort()", "json", true, {}],
        ["api.abort()", "blob", true, { rawResponseBody: true }],
        ["api.abort()", "text", true, { json: false }],
        ["api.abort()", "text", false, {}],
    ] as const)("should abort stalled body read on %s (%s, ok=%s)", async (source, reader, ok, extraOpts) => {
        const bodyStarted = Promise.withResolvers<void>();
        const fetchFn: MockedFunction<Window["fetch"]> = vi
            .fn()
            .mockResolvedValueOnce({
                ok,
                [reader]: () => {
                    bodyStarted.resolve();
                    return new Promise((_resolve, reject) => {
                        fetchFn.mock.calls[0][1]?.signal?.addEventListener("abort", () =>
                            reject(new DOMException("Aborted", "AbortError")),
                        );
                    });
                },
            })
            .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({}) });
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });
        const caller = new AbortController();
        if (source === "localTimeoutMs") vi.useFakeTimers();

        const stalled = api.request(Method.Get, "/foo", undefined, undefined, {
            ...extraOpts,
            localTimeoutMs: source === "localTimeoutMs" ? 1000 : undefined,
            abortSignal: source === "abortSignal" ? caller.signal : undefined,
        });
        stalled.catch(() => {});
        await bodyStarted.promise;

        if (source === "localTimeoutMs") await vi.advanceTimersByTimeAsync(1000);
        else if (source === "abortSignal") caller.abort();
        else api.abort();

        expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
        await expect(stalled).rejects.toMatchObject({ name: "AbortError" });

        if (source === "localTimeoutMs") {
            // Once the body has been read, abort listeners should be removed.
            const after = new AbortController();
            await api.request(Method.Get, "/bar", undefined, undefined, { abortSignal: after.signal });
            after.abort();
            api.abort();
            expect(fetchFn.mock.calls[1][1]?.signal?.aborted).toBe(false);
        }
    });

    it("should fall back to global fetch if fetchFn not provided", () => {
        const spy = (globalThis.fetch = vi.fn());
        expect(spy).not.toHaveBeenCalled();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, onlyData: true });
        api.fetch("test");
        expect(spy).toHaveBeenCalled();
    });

    it("should update identity server base url", () => {
        const api = new FetchHttpApi<IHttpOpts>(new TypedEventEmitter<any, any>(), { baseUrl, prefix, onlyData: true });
        expect(api.opts.idBaseUrl).toBeUndefined();
        api.setIdBaseUrl("https://id.foo.bar");
        expect(api.opts.idBaseUrl).toBe("https://id.foo.bar");
    });

    describe("idServerRequest", () => {
        it("should throw if no idBaseUrl", () => {
            const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, onlyData: true });
            expect(() => api.idServerRequest(Method.Get, "/test", {}, IdentityPrefix.V2)).toThrow(
                "No identity server base URL set",
            );
        });

        it("should send params as query string for GET requests", () => {
            const fetchFn = makeMockFetchFn();
            const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
                baseUrl,
                idBaseUrl,
                prefix,
                fetchFn,
                onlyData: true,
            });
            api.idServerRequest(Method.Get, "/test", { foo: "bar", via: ["a", "b"] }, IdentityPrefix.V2);
            expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("foo")).toBe("bar");
            expect((fetchFn.mock.calls[0][0] as URL).searchParams.getAll("via")).toEqual(["a", "b"]);
        });

        it("should send params as body for non-GET requests", () => {
            const fetchFn = makeMockFetchFn();
            const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
                baseUrl,
                idBaseUrl,
                prefix,
                fetchFn,
                onlyData: true,
            });
            const params = { foo: "bar", via: ["a", "b"] };
            api.idServerRequest(Method.Post, "/test", params, IdentityPrefix.V2);
            expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("foo")).not.toBe("bar");
            expect(JSON.parse(fetchFn.mock.calls[0][1]!.body as string)).toStrictEqual(params);
        });

        it("should add Authorization header if token provided", () => {
            const fetchFn = makeMockFetchFn();
            const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
                baseUrl,
                idBaseUrl,
                prefix,
                fetchFn,
                onlyData: true,
            });
            api.idServerRequest(Method.Post, "/test", {}, IdentityPrefix.V2, "token");
            expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>).Authorization).toBe("Bearer token");
        });
    });

    it("should complain if constructed without `onlyData: true`", async () => {
        expect(
            () =>
                new FetchHttpApi(new TypedEventEmitter<any, any>(), {
                    baseUrl,
                    prefix,
                }),
        ).toThrow("Constructing FetchHttpApi without `onlyData=true` is no longer supported.");
    });

    it("should set an Accept header, and parse the response as JSON, by default", async () => {
        const result = { a: 1 };
        const fetchFn = vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue(result) });
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });
        await expect(api.requestOtherUrl(Method.Get, "http://url")).resolves.toBe(result);
        expect(fetchFn.mock.calls[0][1].headers.Accept).toBe("application/json");
    });

    it("should not set an Accept header, and should return text if json=false", async () => {
        const text = "418 I'm a teapot";
        const fetchFn = vi.fn().mockResolvedValue({ ok: true, text: vi.fn().mockResolvedValue(text) });
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });
        await expect(
            api.requestOtherUrl(Method.Get, "http://url", undefined, {
                json: false,
            }),
        ).resolves.toBe(text);
        expect(fetchFn.mock.calls[0][1].headers.Accept).not.toBeDefined();
    });

    it("should not set an Accept header, and should return a blob, if rawResponseBody is true", async () => {
        const blob = new Blob(["blobby"]);
        const fetchFn = vi.fn().mockResolvedValue({ ok: true, blob: vi.fn().mockResolvedValue(blob) });
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });
        await expect(
            api.requestOtherUrl(Method.Get, "http://url", undefined, {
                rawResponseBody: true,
            }),
        ).resolves.toBe(blob);
        expect(fetchFn.mock.calls[0][1].headers.Accept).not.toBeDefined();
    });

    it("should throw an error if both `json` and `rawResponseBody` are defined", async () => {
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn: vi.fn(),
            onlyData: true,
        });
        await expect(
            api.requestOtherUrl(Method.Get, "http://url", undefined, { rawResponseBody: false, json: true }),
        ).rejects.toThrow("Invalid call to `FetchHttpApi`");
    });

    it("should send token via query params if useAuthorizationHeader=false", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            useAuthorizationHeader: false,
            onlyData: true,
        });
        await api.authedRequest(Method.Get, "/path");
        expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("access_token")).toBe("token");
    });

    it("should send token via headers by default", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            onlyData: true,
        });
        await api.authedRequest(Method.Get, "/path");
        expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>)["Authorization"]).toBe("Bearer token");
    });

    it("should not send a token if not calling `authedRequest`", () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            onlyData: true,
        });
        api.request(Method.Get, "/path");
        expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("access_token")).toBeFalsy();
        expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>)["Authorization"]).toBeFalsy();
    });

    it("should ensure no token is leaked out via query params if sending via headers", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            useAuthorizationHeader: true,
            onlyData: true,
        });
        await api.authedRequest(Method.Get, "/path", { access_token: "123" });
        expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("access_token")).toBeFalsy();
        expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>)["Authorization"]).toBe("Bearer token");
    });

    it("should not override manually specified access token via query params", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            useAuthorizationHeader: false,
            onlyData: true,
        });
        await api.authedRequest(Method.Get, "/path", { access_token: "RealToken" });
        expect((fetchFn.mock.calls[0][0] as URL).searchParams.get("access_token")).toBe("RealToken");
    });

    it("should not override manually specified access token via header", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            accessToken: "token",
            useAuthorizationHeader: true,
            onlyData: true,
        });
        await api.authedRequest(Method.Get, "/path", undefined, undefined, {
            headers: { Authorization: "Bearer RealToken" },
        });
        expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>)["Authorization"]).toBe("Bearer RealToken");
    });

    it("should not override Accept header", async () => {
        const fetchFn = makeMockFetchFn();
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), { baseUrl, prefix, fetchFn, onlyData: true });
        await api.authedRequest(Method.Get, "/path", undefined, undefined, {
            headers: { Accept: "text/html" },
        });
        expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>)["Accept"]).toBe("text/html");
    });

    it("should emit NoConsent when given errcode=M_CONTENT_NOT_GIVEN", async () => {
        const fetchFn = vi.fn().mockResolvedValue({
            ok: false,
            headers: {
                get(name: string): string | null {
                    return name === "Content-Type" ? "application/json" : null;
                },
            },
            text: vi.fn().mockResolvedValue(
                JSON.stringify({
                    errcode: "M_CONSENT_NOT_GIVEN",
                    error: "Ye shall ask for consent",
                }),
            ),
        });
        const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
        const api = new FetchHttpApi(emitter, { baseUrl, prefix, fetchFn, onlyData: true });

        await Promise.all([
            emitPromise(emitter, HttpApiEvent.NoConsent),
            expect(api.authedRequest(Method.Get, "/path")).rejects.toThrow("Ye shall ask for consent"),
        ]);
    });

    describe("authedRequest", () => {
        it("should not include token if unset", async () => {
            const fetchFn = makeMockFetchFn();
            const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
            const api = new FetchHttpApi(emitter, { baseUrl, prefix, fetchFn, onlyData: true });
            await api.authedRequest(Method.Post, "/account/password");
            expect((fetchFn.mock.calls[0][1]!.headers as Record<string, any>).Authorization).toBeUndefined();
        });

        describe("with refresh token", () => {
            const accessToken = "test-access-token";
            const refreshToken = "test-refresh-token";
            const clientId = "test-client-id";
            const redirectUri = "https://test.org";
            const authMetadata = makeDelegatedAuthMetadata("https://issuer.org/");
            const oauth2ClientConfig = {
                clientId,
                redirectUri,
            };

            describe("when an unknown token error is encountered", () => {
                const unknownTokenErrBody = {
                    errcode: "M_UNKNOWN_TOKEN",
                    error: "Token is not active",
                    soft_logout: false,
                };
                const unknownTokenErr = new MatrixError(
                    unknownTokenErrBody,
                    401,
                    undefined,
                    undefined,
                    expect.anything(),
                );
                const unknownTokenResponse = {
                    ok: false,
                    status: 401,
                    headers: {
                        get(name: string): string | null {
                            return name === "Content-Type" ? "application/json" : null;
                        },
                    },
                    text: vi.fn().mockResolvedValue(JSON.stringify(unknownTokenErrBody)),
                };
                const okayResponse = {
                    ok: true,
                    status: 200,
                    json: vi.fn().mockResolvedValue({ x: 1 }),
                };

                describe("without an oauth2ClientConfig", () => {
                    it("should emit logout and throw", async () => {
                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);
                        const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
                        vi.spyOn(emitter, "emit");
                        const api = new FetchHttpApi(emitter, {
                            baseUrl,
                            prefix,
                            fetchFn,
                            accessToken,
                            refreshToken,
                            onlyData: true,
                        });
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrow(
                            unknownTokenErr,
                        );
                        expect(emitter.emit).toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });
                });

                describe("with an oauth2ClientConfig", () => {
                    const makeOAuthApi = (
                        fetchFn: typeof globalThis.fetch,
                        extraOpts: Partial<IHttpOpts> = {},
                    ): { api: FetchHttpApi<any>; emitter: TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap> } => {
                        const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
                        vi.spyOn(emitter, "emit");
                        const api = new FetchHttpApi(emitter, {
                            baseUrl,
                            prefix,
                            fetchFn,
                            oauth2ClientConfig,
                            authMetadataCallback: () => Promise.resolve(authMetadata),
                            accessToken,
                            refreshToken,
                            onlyData: true,
                            ...extraOpts,
                        });
                        return { api, emitter };
                    };

                    it("should emit logout and throw when token refresh fails", async () => {
                        fetchMock.post(authMetadata.token_endpoint, {
                            status: 400,
                            body: {
                                // These fields mean the error is interpreted as an OAuth error which
                                // is what would be thrown: the client doesn't log out on general errors.
                                error: "failed",
                                error_description: "It didn't work",
                                error_uri: "http://fail.dummy/dunwork",
                            },
                        });
                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);
                        const { api, emitter } = makeOAuthApi(homeserverOnly(fetchFn));
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrow(
                            unknownTokenErr,
                        );
                        expect(fetchMock).toHaveFetched(authMetadata.token_endpoint);
                        expect(emitter.emit).toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });

                    it("should not emit logout but still throw when token refresh fails with a regular MatrixError", async () => {
                        fetchMock.post(authMetadata.token_endpoint, {
                            status: 400,
                            headers: { "Content-Type": "application/json" },
                            body: {
                                // A Matrix-style error body rather than an OAuth one, so this is
                                // a regular MatrixError which should not cause a logout.
                                errcode: "M_UNKNOWN",
                                error: "Something went wrong",
                            },
                        });
                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);
                        const { api, emitter } = makeOAuthApi(homeserverOnly(fetchFn));
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrow(
                            new TokenRefreshError(unknownTokenErr),
                        );
                        expect(fetchMock).toHaveFetched(authMetadata.token_endpoint);
                        expect(emitter.emit).not.toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });

                    it("should not emit logout but still throw when token refresh fails due to transitive fault", async () => {
                        fetchMock.post(authMetadata.token_endpoint, { throws: new Error("transitive fault") });
                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);
                        const { api, emitter } = makeOAuthApi(homeserverOnly(fetchFn));
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrow(
                            new TokenRefreshError(unknownTokenErr),
                        );
                        expect(fetchMock).toHaveFetched(authMetadata.token_endpoint);
                        expect(emitter.emit).not.toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });

                    it("should refresh token and retry request", async () => {
                        const newAccessToken = "new-access-token";
                        const newRefreshToken = "new-refresh-token";
                        fetchMock.post(authMetadata.token_endpoint, {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                            body: makeTokenResponse(newAccessToken, newRefreshToken),
                        });
                        const fetchFn = vi
                            .fn()
                            .mockResolvedValueOnce(unknownTokenResponse)
                            .mockResolvedValueOnce(okayResponse);
                        const { api, emitter } = makeOAuthApi(homeserverOnly(fetchFn));
                        const result = await api.authedRequest(Method.Post, "/account/password", undefined, undefined, {
                            headers: {},
                        });
                        expect(result).toEqual({ x: 1 });
                        expect(fetchMock).toHaveFetchedTimes(1, authMetadata.token_endpoint);

                        expect(fetchFn).toHaveBeenCalledTimes(2);
                        // uses new access token
                        expect(fetchFn.mock.calls[1][1].headers.Authorization).toEqual("Bearer new-access-token");
                        expect(emitter.emit).not.toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });

                    it("should use the configured logger for requests to the authorization server", async () => {
                        fetchMock.post(authMetadata.token_endpoint, {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                            body: makeTokenResponse("new-access-token", "new-refresh-token"),
                        });
                        const fetchFn = vi
                            .fn()
                            .mockResolvedValueOnce(unknownTokenResponse)
                            .mockResolvedValueOnce(okayResponse);
                        const logger = {
                            debug: vi.fn(),
                            warn: vi.fn(),
                            error: vi.fn(),
                        } as unknown as Mocked<Logger>;
                        const { api } = makeOAuthApi(homeserverOnly(fetchFn), { logger });

                        await api.authedRequest(Method.Post, "/account/password");

                        expect(logger.debug).toHaveBeenCalledWith(`OAuth2: --> POST ${authMetadata.token_endpoint}`);
                    });

                    it("should not try to refresh the token if it has plenty of time left before expiry", async () => {
                        // We can't specify an expiry for the initial token, so this should:
                        // * Try once, fail
                        // * Attempt a refresh, get a token that's not expired
                        // * Try again, still fail
                        // * Not refresh the token because it's not expired
                        // ...which is TWO attempts and ONE refresh (which doesn't really
                        // count because it's only to get a token with an expiry)
                        const newAccessToken = "new-access-token";
                        const newRefreshToken = "new-refresh-token";
                        fetchMock.post(authMetadata.token_endpoint, {
                            status: 200,
                            headers: { "Content-Type": "application/json" },
                            // This needs to be sufficiently high that it's over the threshold for
                            // 'plenty of time' (which is a minute in practice).
                            body: makeTokenResponse(newAccessToken, newRefreshToken, 5 * 60),
                        });

                        // fetch doesn't like our new or old tokens
                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);

                        const { api, emitter } = makeOAuthApi(homeserverOnly(fetchFn));
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrowError(
                            unknownTokenErr,
                        );

                        // tried to refresh the token once (to get the one with an expiry)
                        expect(fetchMock).toHaveFetchedTimes(1, authMetadata.token_endpoint);

                        expect(fetchFn).toHaveBeenCalledTimes(2);
                        // uses new access token on retry
                        expect(fetchFn.mock.calls[1][1].headers.Authorization).toEqual("Bearer new-access-token");

                        // logged out after refreshed access token is rejected
                        expect(emitter.emit).toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, unknownTokenErr);
                    });

                    it("should try to refresh the token if it will expire soon", { timeout: 20_000 }, async () => {
                        const newAccessToken = "new-access-token";
                        const newRefreshToken = "new-refresh-token";

                        // first two refreshes return a token that will expire 'soon'; the third
                        // returns one with adequate time left so it stops retrying and fails the request.
                        fetchMock
                            .postOnce(authMetadata.token_endpoint, {
                                status: 200,
                                headers: { "Content-Type": "application/json" },
                                body: makeTokenResponse(newAccessToken, newRefreshToken, 1),
                            })
                            .postOnce(authMetadata.token_endpoint, {
                                status: 200,
                                headers: { "Content-Type": "application/json" },
                                body: makeTokenResponse(newAccessToken, newRefreshToken, 1),
                            })
                            .postOnce(authMetadata.token_endpoint, {
                                status: 200,
                                headers: { "Content-Type": "application/json" },
                                body: makeTokenResponse(newAccessToken, newRefreshToken, 5 * 60),
                            });

                        const fetchFn = vi.fn().mockResolvedValue(unknownTokenResponse);

                        const { api } = makeOAuthApi(homeserverOnly(fetchFn));
                        await expect(api.authedRequest(Method.Post, "/account/password")).rejects.toThrowError(
                            unknownTokenErr,
                        );

                        // We should have seen the 3 token refreshes, as above.
                        expect(fetchMock).toHaveFetchedTimes(3, authMetadata.token_endpoint);
                    });

                    it("should make token refresh requests via fetchFn", async () => {
                        const homeserverResponses = [unknownTokenResponse, okayResponse];
                        const fetchFn = vi.fn((resource: URL | RequestInfo): Promise<Response> => {
                            if (requestUrl(resource) === authMetadata.token_endpoint) {
                                return Promise.resolve(
                                    new Response(JSON.stringify(makeTokenResponse("new-access-token", "new-refresh")), {
                                        status: 200,
                                        headers: { "Content-Type": "application/json" },
                                    }),
                                );
                            }
                            return Promise.resolve(homeserverResponses.shift() as unknown as Response);
                        });
                        const { api } = makeOAuthApi(fetchFn);

                        await expect(api.authedRequest(Method.Get, "/path")).resolves.toEqual({ x: 1 });

                        expect(fetchFn).toHaveBeenCalledWith(
                            authMetadata.token_endpoint,
                            expect.objectContaining({ method: "POST", signal: expect.any(AbortSignal) }),
                        );
                        expect(fetchMock).not.toHaveFetched(authMetadata.token_endpoint);
                        expect(api.opts.accessToken).toBe("new-access-token");
                        expect(api.opts.refreshToken).toBe("new-refresh");
                    });

                    it("should abort an in-flight token refresh request when abort() is called", async () => {
                        const fetchFn = makeHangingAuthServerFetchFn(unknownTokenResponse);
                        const { api, emitter } = makeOAuthApi(fetchFn);

                        const prom = api.authedRequest(Method.Get, "/path");
                        // wait for the homeserver request to fail and the token request to be made
                        await vi.waitFor(() =>
                            expect(fetchFn).toHaveBeenCalledWith(authMetadata.token_endpoint, expect.anything()),
                        );
                        const tokenRequestSignal = fetchFn.mock.calls.at(-1)![1]!.signal!;
                        expect(tokenRequestSignal.aborted).toBe(false);

                        api.abort();

                        await expect(prom).rejects.toThrow(TokenRefreshError);
                        expect(tokenRequestSignal.aborted).toBe(true);
                        // an aborted refresh is not evidence that the session is invalid
                        expect(emitter.emit).not.toHaveBeenCalledWith(HttpApiEvent.SessionLoggedOut, expect.anything());
                    });
                });
            });
        });
    });

    describe("getUrl()", () => {
        const localBaseUrl = "http://baseurl";
        const baseUrlWithTrailingSlash = "http://baseurl/";
        const makeApi = (thisBaseUrl = baseUrl): FetchHttpApi<any> => {
            const fetchFn = vi.fn();
            const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
            return new FetchHttpApi(emitter, { baseUrl: thisBaseUrl, prefix, fetchFn, onlyData: true });
        };

        type TestParams = {
            path: string;
            queryParams?: QueryDict;
            prefix?: string;
            baseUrl?: string;
        };
        type TestCase = [TestParams, string];
        const queryParams: QueryDict = {
            test1: 99,
            test2: ["a", "b"],
        };
        const testPrefix = "/just/testing";
        const testUrl = "http://justtesting.com";
        const testUrlWithTrailingSlash = "http://justtesting.com/";

        const testCases: TestCase[] = [
            [{ path: "/terms" }, `${localBaseUrl}${prefix}/terms`],
            [{ path: "/terms", queryParams }, `${localBaseUrl}${prefix}/terms?test1=99&test2=a&test2=b`],
            [{ path: "/terms", prefix: testPrefix }, `${localBaseUrl}${testPrefix}/terms`],
            [{ path: "/terms", baseUrl: testUrl }, `${testUrl}${prefix}/terms`],
            [{ path: "/terms", baseUrl: testUrlWithTrailingSlash }, `${testUrl}${prefix}/terms`],
            [
                { path: "/terms", queryParams, prefix: testPrefix, baseUrl: testUrl },
                `${testUrl}${testPrefix}/terms?test1=99&test2=a&test2=b`,
            ],
        ];
        const runTests = (fetchBaseUrl: string) => {
            it.each<TestCase>(testCases)(
                "creates url with params %s => %s",
                ({ path, queryParams, prefix, baseUrl }, expected) => {
                    const api = makeApi(fetchBaseUrl);

                    const result = api.getUrl(path, queryParams, prefix, baseUrl);
                    // we only check the stringified URL, to avoid having the test depend on the internals of URL.
                    expect(result.toString()).toEqual(expected);
                },
            );
        };

        describe("when fetch.opts.baseUrl does not have a trailing slash", () => {
            runTests(localBaseUrl);
        });
        describe("when fetch.opts.baseUrl does have a trailing slash", () => {
            runTests(baseUrlWithTrailingSlash);
        });

        describe("extraParams handling", () => {
            const makeApiWithExtraParams = (extraParams: QueryDict): FetchHttpApi<any> => {
                const fetchFn = vi.fn();
                const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
                return new FetchHttpApi(emitter, {
                    baseUrl: localBaseUrl,
                    prefix,
                    fetchFn,
                    onlyData: true,
                    extraParams,
                });
            };

            const userId = "@rsb-tbg:localhost";
            const encodedUserId = encodeURIComponent(userId);

            it("should include extraParams in URL when no queryParams provided", () => {
                const extraParams = { user_id: userId, version: "1.0" };
                const api = makeApiWithExtraParams(extraParams);

                const result = api.getUrl("/test");
                expect(result.toString()).toBe(`${localBaseUrl}${prefix}/test?user_id=${encodedUserId}&version=1.0`);
            });

            it("should merge extraParams with queryParams", () => {
                const extraParams = { user_id: userId, version: "1.0" };
                const api = makeApiWithExtraParams(extraParams);

                const queryParams = { userId: "123", filter: "active" };
                const result = api.getUrl("/test", queryParams);

                expect(result.searchParams.get("user_id")!).toBe(userId);
                expect(result.searchParams.get("version")!).toBe("1.0");
                expect(result.searchParams.get("userId")!).toBe("123");
                expect(result.searchParams.get("filter")!).toBe("active");
            });

            it("should allow queryParams to override extraParams", () => {
                const extraParams = { user_id: "@default:localhost", version: "1.0" };
                const api = makeApiWithExtraParams(extraParams);

                const queryParams = { user_id: "@override:localhost", userId: "123" };
                const result = api.getUrl("/test", queryParams);

                expect(result.searchParams.get("user_id")).toBe("@override:localhost");
                expect(result.searchParams.get("version")!).toBe("1.0");
                expect(result.searchParams.get("userId")!).toBe("123");
            });

            it("should handle empty extraParams", () => {
                const extraParams = {};
                const api = makeApiWithExtraParams(extraParams);

                const queryParams = { userId: "123" };
                const result = api.getUrl("/test", queryParams);

                expect(result.searchParams.get("userId")!).toBe("123");
                expect(result.searchParams.has("user_id")).toBe(false);
            });

            it("should work when extraParams is undefined", () => {
                const fetchFn = vi.fn();
                const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
                const api = new FetchHttpApi(emitter, { baseUrl: localBaseUrl, prefix, fetchFn, onlyData: true });

                const queryParams = { userId: "123" };
                const result = api.getUrl("/test", queryParams);

                expect(result.searchParams.get("userId")!).toBe("123");
                expect(result.toString()).toBe(`${localBaseUrl}${prefix}/test?userId=123`);
            });

            it("should work when queryParams is undefined", () => {
                const extraParams = { user_id: userId, version: "1.0" };
                const api = makeApiWithExtraParams(extraParams);

                const result = api.getUrl("/test");

                expect(result.searchParams.get("user_id")!).toBe(userId);
                expect(result.toString()).toBe(`${localBaseUrl}${prefix}/test?user_id=${encodedUserId}&version=1.0`);
            });
        });
    });

    it("should not log query parameters", async () => {
        vi.useFakeTimers();
        const responseResolvers = Promise.withResolvers<Response>();
        const fetchFn = vi.fn().mockReturnValue(responseResolvers.promise);
        const mockLogger = {
            debug: vi.fn(),
        } as unknown as Mocked<Logger>;
        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn,
            logger: mockLogger,
            onlyData: true,
        });
        const prom = api.requestOtherUrl(Method.Get, "https://server:8448/some/path?query=param#fragment");
        vi.advanceTimersByTime(1234);
        responseResolvers.resolve({ ok: true, status: 200, json: () => Promise.resolve("RESPONSE") } as Response);
        await prom;
        expect(mockLogger.debug).not.toHaveBeenCalledWith("fragment");
        expect(mockLogger.debug).not.toHaveBeenCalledWith("query");
        expect(mockLogger.debug).not.toHaveBeenCalledWith("param");
        expect(mockLogger.debug).toHaveBeenCalledTimes(2);
        expect(mockLogger.debug.mock.calls[0]).toMatchInlineSnapshot(`
            [
              "FetchHttpApi: --> GET https://server:8448/some/path?query=xxx",
            ]
        `);
        expect(mockLogger.debug.mock.calls[1]).toMatchInlineSnapshot(`
            [
              "FetchHttpApi: <-- GET https://server:8448/some/path?query=xxx [1234ms 200]",
            ]
        `);
    });

    const makeUnknownTokenRefreshSetup = (issuer: string) => {
        const authMetadata = makeDelegatedAuthMetadata(issuer);
        const oauth2ClientConfig = {
            clientId: "test-client-id",
            redirectUri: "https://test.org",
        };
        const deferredTokenRefresh = Promise.withResolvers<Parameters<typeof fetchMock.post>[1]>();
        fetchMock.post(authMetadata.token_endpoint, () => deferredTokenRefresh.promise);

        const fetchFn = vi.fn().mockResolvedValue({
            ok: false,
            status: tokenInactiveError.httpStatus,
            async text() {
                return JSON.stringify(tokenInactiveError.data);
            },
            async json() {
                return tokenInactiveError.data;
            },
            headers: {
                get: vi.fn().mockReturnValue("application/json"),
            },
        });

        const api = new FetchHttpApi(new TypedEventEmitter<any, any>(), {
            baseUrl,
            prefix,
            fetchFn: homeserverOnly(fetchFn),
            oauth2ClientConfig,
            authMetadataCallback: () => Promise.resolve(authMetadata),
            accessToken: "ACCESS_TOKEN",
            refreshToken: "REFRESH_TOKEN",
            onlyData: true,
        });

        return { authMetadata, deferredTokenRefresh, fetchFn, api };
    };

    const makeSuccessFetchResponse = () => ({
        ok: true,
        status: 200,
        async text() {
            return "{}";
        },
        async json() {
            return {};
        },
        headers: {
            get: vi.fn().mockReturnValue("application/json"),
        },
    });

    it("should not make multiple concurrent refresh token requests", async () => {
        const { authMetadata, deferredTokenRefresh, fetchFn, api } = makeUnknownTokenRefreshSetup(
            "https://issuer-concurrent.org/",
        );

        const prom1 = api.authedRequest(Method.Get, "/path1");
        const prom2 = api.authedRequest(Method.Get, "/path2");

        await sleep(0); // wait for requests to fire
        expect(fetchFn).toHaveBeenCalledTimes(2);
        fetchFn.mockResolvedValue(makeSuccessFetchResponse());
        deferredTokenRefresh.resolve({
            status: 200,
            headers: { "Content-Type": "application/json" },
            body: makeTokenResponse("NEW_ACCESS_TOKEN", "NEW_REFRESH_TOKEN"),
        });

        await prom1;
        await prom2;
        expect(fetchFn).toHaveBeenCalledTimes(4); // 2 original calls + 2 retries
        expect(fetchMock).toHaveFetchedTimes(1, authMetadata.token_endpoint);
        expect(api.opts.accessToken).toBe("NEW_ACCESS_TOKEN");
        expect(api.opts.refreshToken).toBe("NEW_REFRESH_TOKEN");
    });

    it("should use newly refreshed token if request starts mid-refresh", async () => {
        const { authMetadata, deferredTokenRefresh, fetchFn, api } = makeUnknownTokenRefreshSetup(
            "https://issuer-midrefresh.org/",
        );

        const prom1 = api.authedRequest(Method.Get, "/path1");
        await sleep(0); // wait for request to fire

        const prom2 = api.authedRequest(Method.Get, "/path2");
        await sleep(0); // wait for request to fire

        deferredTokenRefresh.resolve({
            status: 200,
            headers: { "Content-Type": "application/json" },
            body: makeTokenResponse("NEW_ACCESS_TOKEN", "NEW_REFRESH_TOKEN"),
        });
        fetchFn.mockResolvedValue(makeSuccessFetchResponse());

        await prom1;
        await prom2;
        expect(fetchFn).toHaveBeenCalledTimes(3); // 2 original calls + 1 retry
        expect(fetchFn.mock.calls[0][1]).toEqual(
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer ACCESS_TOKEN" }) }),
        );
        expect(fetchFn.mock.calls[2][1]).toEqual(
            expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer NEW_ACCESS_TOKEN" }) }),
        );
        expect(fetchMock).toHaveFetchedTimes(1, authMetadata.token_endpoint);
        expect(api.opts.accessToken).toBe("NEW_ACCESS_TOKEN");
        expect(api.opts.refreshToken).toBe("NEW_REFRESH_TOKEN");
    });

    describe("authedFetch", () => {
        const accessToken = "test-access-token";
        const otherUrl = "https://other.example.org/some/path?foo=bar";
        const unknownTokenErrBody = { errcode: "M_UNKNOWN_TOKEN", error: "Token is not active" };

        const makeJsonResponse = (status: number, body: unknown): Response =>
            new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

        const makeApi = (
            fetchFn: typeof globalThis.fetch,
            extraOpts: Partial<IHttpOpts> = {},
        ): { api: FetchHttpApi<any>; emitter: TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap> } => {
            const emitter = new TypedEventEmitter<HttpApiEvent, HttpApiEventHandlerMap>();
            vi.spyOn(emitter, "emit");
            const api = new FetchHttpApi(emitter, {
                baseUrl,
                prefix,
                fetchFn,
                accessToken,
                onlyData: true,
                ...extraOpts,
            });
            return { api, emitter };
        };

        const sentHeaders = (fetchFn: MockedFunction<Window["fetch"]>, call = 0): Headers =>
            fetchFn.mock.calls[call][1]!.headers as Headers;

        it("should send the access token to an arbitrary URL and return the raw response", async () => {
            const response = makeJsonResponse(200, { x: 1 });
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            const { api } = makeApi(fetchFn, { extraParams: { extra: "param" } });

            await expect(api.authedFetch(otherUrl)).resolves.toBe(response);

            expect(fetchFn).toHaveBeenCalledTimes(1);
            // The URL is passed through untouched
            expect(fetchFn.mock.calls[0][0]).toBe(otherUrl);
            expect(sentHeaders(fetchFn).get("Authorization")).toEqual(`Bearer ${accessToken}`);
        });

        it("should pass through standard fetch options", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn);

            await api.authedFetch(otherUrl, {
                method: "PUT",
                body: "some body",
                headers: { "Content-Type": "text/plain", "X-Custom": "custom" },
                cache: "no-store",
                redirect: "error",
            });

            expect(fetchFn.mock.calls[0][1]).toEqual(
                expect.objectContaining({ method: "PUT", body: "some body", cache: "no-store", redirect: "error" }),
            );
            const headers = sentHeaders(fetchFn);
            expect(headers.get("Content-Type")).toEqual("text/plain");
            expect(headers.get("X-Custom")).toEqual("custom");
            expect(headers.get("Authorization")).toEqual(`Bearer ${accessToken}`);
        });

        it("should throw without making a request if given an Authorization header", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn);

            await expect(api.authedFetch(otherUrl, { headers: { authorization: "Bearer custom" } })).rejects.toThrow(
                "Invalid call to `authedFetch` sets an `Authorization` header",
            );

            expect(fetchFn).not.toHaveBeenCalled();
        });

        it("should not mutate the given options", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn);
            const headers = new Headers({ "X-Custom": "custom" });
            const init: RequestInit = { headers };

            await api.authedFetch(otherUrl, init);

            expect(init).toEqual({ headers });
            expect(headers.has("Authorization")).toBe(false);
        });

        it("should not send a token if there is none", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn, { accessToken: undefined });

            await api.authedFetch(otherUrl);

            expect(sentHeaders(fetchFn).has("Authorization")).toBe(false);
        });

        it("should send the token in a header even if useAuthorizationHeader=false", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn, { useAuthorizationHeader: false });

            await api.authedFetch(otherUrl);

            expect(fetchFn.mock.calls[0][0]).toBe(otherUrl);
            expect(sentHeaders(fetchFn).get("Authorization")).toEqual(`Bearer ${accessToken}`);
        });

        it("should return error responses rather than throwing", async () => {
            const errBody = { errcode: "M_NOT_FOUND", error: "Not found" };
            const response = makeJsonResponse(404, errBody);
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            const { api, emitter } = makeApi(fetchFn);

            const result = await api.authedFetch(otherUrl);

            expect(result).toBe(response);
            expect(result.status).toEqual(404);
            await expect(result.json()).resolves.toEqual(errBody);
            expect(emitter.emit).not.toHaveBeenCalled();
        });

        it("should not wrap network errors", async () => {
            const error = new TypeError("fetch failed");
            const fetchFn = vi.fn<Window["fetch"]>().mockRejectedValue(error);
            const { api } = makeApi(fetchFn);

            await expect(api.authedFetch(otherUrl)).rejects.toBe(error);
        });

        it("should abort the request on abort()", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn);

            await api.authedFetch(otherUrl);
            const signal = fetchFn.mock.calls[0][1]!.signal!;
            expect(signal.aborted).toBe(false);

            api.abort();
            expect(signal.aborted).toBe(true);
        });

        it("should abort the request when the given signal is aborted", async () => {
            const fetchFn = makeMockFetchFn();
            const { api } = makeApi(fetchFn);
            const abortController = new AbortController();

            await api.authedFetch(otherUrl, { signal: abortController.signal });
            const signal = fetchFn.mock.calls[0][1]!.signal!;
            expect(signal.aborted).toBe(false);

            // The signal remains connected after the response headers have arrived, so that it also
            // aborts reading the body.
            abortController.abort();
            expect(signal.aborted).toBe(true);
        });

        it("should not log the access token or query parameters", async () => {
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(makeJsonResponse(200, {}));
            const mockLogger = { debug: vi.fn() } as unknown as Mocked<Logger>;
            const { api } = makeApi(fetchFn, { logger: mockLogger });

            await api.authedFetch(otherUrl, { method: "POST" });

            expect(mockLogger.debug).toHaveBeenCalledTimes(2);
            expect(mockLogger.debug.mock.calls[0][0]).toEqual(
                "FetchHttpApi: --> POST https://other.example.org/some/path?foo=xxx",
            );
            expect(mockLogger.debug.mock.calls[1][0]).toMatch(
                /^FetchHttpApi: <-- POST https:\/\/other\.example\.org\/some\/path\?foo=xxx \[\d+ms 200\]$/,
            );
        });

        it("should return a 401 which is not an unknown token error", async () => {
            const response = new Response("Go away", { status: 401, headers: { "Content-Type": "text/plain" } });
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            const { api, emitter } = makeApi(fetchFn);

            const result = await api.authedFetch(otherUrl);

            expect(result).toBe(response);
            await expect(result.text()).resolves.toEqual("Go away");
            expect(fetchFn).toHaveBeenCalledTimes(1);
            expect(emitter.emit).not.toHaveBeenCalled();
        });

        it("should return a 401 with a malformed body", async () => {
            const response = new Response("{not json", {
                status: 401,
                headers: { "Content-Type": "application/json" },
            });
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            const { api, emitter } = makeApi(fetchFn);

            await expect(api.authedFetch(otherUrl)).resolves.toBe(response);
            expect(emitter.emit).not.toHaveBeenCalled();
        });

        it("should hand an unknown token error to the token refresh logic, and return the response if it gives up", async () => {
            const response = makeJsonResponse(401, unknownTokenErrBody);
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            // There is no refresh token, so the token refresh logic gives up and reports a logout.
            const { api, emitter } = makeApi(fetchFn);

            const result = await api.authedFetch(otherUrl);

            expect(emitter.emit).toHaveBeenCalledWith(
                HttpApiEvent.SessionLoggedOut,
                expect.objectContaining({ errcode: "M_UNKNOWN_TOKEN", httpStatus: 401 }),
            );
            expect(result).toBe(response);
            // The body has not been consumed
            await expect(result.json()).resolves.toEqual(unknownTokenErrBody);
        });

        it("should send the same request with the new token when retried", async () => {
            const okResponse = makeJsonResponse(200, { x: 1 });
            const fetchFn = vi
                .fn<Window["fetch"]>()
                .mockResolvedValueOnce(makeJsonResponse(401, unknownTokenErrBody))
                .mockResolvedValueOnce(okResponse);
            const { api } = makeApi(fetchFn);
            // Stand in for a successful token refresh, which is tested via `authedRequest`.
            vi.spyOn(api as any, "withTokenRefresh").mockImplementation(async (request: any) => {
                await expect(request("old-token")).rejects.toMatchObject({ errcode: "M_UNKNOWN_TOKEN" });
                return request("new-token");
            });

            const result = await api.authedFetch(otherUrl, { method: "POST", body: "some body" });

            expect(result).toBe(okResponse);
            expect(fetchFn).toHaveBeenCalledTimes(2);
            expect(sentHeaders(fetchFn, 0).get("Authorization")).toEqual("Bearer old-token");
            expect(sentHeaders(fetchFn, 1).get("Authorization")).toEqual("Bearer new-token");
            expect(fetchFn.mock.calls[1][0]).toBe(otherUrl);
            expect(fetchFn.mock.calls[1][1]).toEqual(expect.objectContaining({ method: "POST", body: "some body" }));
        });

        it("should not hand an unknown token error to the token refresh logic when the body is a stream", async () => {
            const response = makeJsonResponse(401, unknownTokenErrBody);
            const fetchFn = vi.fn<Window["fetch"]>().mockResolvedValue(response);
            const { api, emitter } = makeApi(fetchFn);
            const body = new ReadableStream({
                start(controller): void {
                    controller.enqueue(new TextEncoder().encode("some body"));
                    controller.close();
                },
            });

            const result = await api.authedFetch(otherUrl, { method: "POST", body, duplex: "half" } as RequestInit);

            expect(result).toBe(response);
            expect(fetchFn).toHaveBeenCalledTimes(1);
            expect(emitter.emit).not.toHaveBeenCalled();
        });
    });
});

function makeMockFetchFn(): MockedFunction<Window["fetch"]> {
    return vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({}) });
}
