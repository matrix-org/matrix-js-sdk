/*
Copyright 2022 - 2023 The Matrix.org Foundation C.I.C.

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

import fetchMock from "@fetch-mock/vitest";
import { type Mocked, type MockInstance } from "vitest";

import { logger } from "../../src/logger";
import {
    ClientEvent,
    EXTENDED_PROFILE_CACHE_TTL_MS,
    type IClientWellKnown,
    type IMatrixClientCreateOpts,
    type IServerVersions,
    type ITurnServerResponse,
    MatrixClient,
    type Store,
} from "../../src/client";
import { Filter } from "../../src/filter";
import { DEFAULT_TREE_POWER_LEVELS_TEMPLATE } from "../../src/models/MSC3089TreeSpace";
import {
    EventType,
    MsgType,
    RelationType,
    RoomCreateTypeField,
    RoomType,
    UNSTABLE_MSC3088_ENABLED,
    UNSTABLE_MSC3088_PURPOSE,
    UNSTABLE_MSC3089_TREE_SUBTYPE,
} from "../../src/@types/event";
import { EventStatus, MatrixEvent } from "../../src/models/event";
import { Preset } from "../../src/@types/partials";
import { type ISendEventResponse } from "../../src/@types/requests";
import { ReceiptType } from "../../src/@types/read_receipts";
import * as testUtils from "../test-utils/test-utils";
import { flushPromises } from "../test-utils/flushPromises";
import { makeBeaconInfoContent } from "../../src/content-helpers";
import { M_BEACON_INFO } from "../../src/@types/beacon";
import {
    AutoDiscovery,
    ClientPrefix,
    ConditionKind,
    ContentHelpers,
    createClient,
    Direction,
    EventTimeline,
    EventTimelineSet,
    getHttpUriForMxc,
    type ICreateRoomOpts,
    type IPushRule,
    type IRequestOpts,
    MatrixError,
    type MatrixHttpApi,
    type MatrixScheduler,
    Method,
    PushRuleActionName,
    Room,
    RuleId,
    TweakName,
    UpdateDelayedEventAction,
} from "../../src";
import { supportsMatrixCall } from "../../src/webrtc/call";
import { makeBeaconEvent } from "../test-utils/beacon";
import {
    IGNORE_INVITES_ACCOUNT_EVENT_KEY,
    POLICIES_ACCOUNT_EVENT_TYPE,
    PolicyRecommendation,
    PolicyScope,
} from "../../src/models/invites-ignorer";
import { type QueryDict } from "../../src/utils";
import { type SyncState } from "../../src/sync";
import { StubStore } from "../../src/store/stub";
import { type ServerSideSecretStorageImpl } from "../../src/secret-storage";
import { KnownMembership } from "../../src/@types/membership";
import { type RoomMessageEventContent } from "../../src/@types/events";
import { makeDelegatedAuthMetadata } from "../test-utils/auth.ts";
import { type CryptoBackend } from "../../src/common-crypto/CryptoBackend";
import { SyncResponder } from "../test-utils/SyncResponder.ts";
import { mockInitialApiRequests } from "../test-utils/mockEndpoints.ts";
import {
    type LivekitDelegateDelayedLeaveRequest,
    type LivekitGetTokenRequest,
    type LivekitGetTokenResponse,
    type Transport,
} from "../../src/matrixrtc/index.ts";

vi.useFakeTimers();

vi.mock("../../src/webrtc/call", async () => ({
    ...(await vi.importActual("../../src/webrtc/call")),
    supportsMatrixCall: vi.fn(() => false),
}));

// Utility function to ease the transition from our QueryDict type to a Map
// which we can use to build a URLSearchParams
function convertQueryDictToMap(queryDict?: QueryDict): Map<string, string> {
    if (!queryDict) {
        return new Map();
    }

    return new Map(Object.entries(queryDict).map(([k, v]) => [k, String(v)]));
}

declare module "../../src/@types/event" {
    interface AccountDataEvents {
        "im.vector.test": {};
    }
}

type HttpLookup = {
    method: string;
    path: string;
    prefix?: string;
    data?: Record<string, any> | Record<string, any>[];
    error?: object;
    expectBody?: Record<string, any>;
    expectQueryParams?: QueryDict;
    thenCall?: () => void;
};

interface Options extends ICreateRoomOpts {
    _roomId?: string;
}

type WrappedRoom = Room & {
    _options: Options;
    _state: Map<string, any>;
};

beforeEach(() => {
    // anything that we don't have a specific matcher for silently returns a 404
    fetchMock.catch(404);
});

afterEach(async () => {
    vi.restoreAllMocks();
});

describe("convertQueryDictToMap", () => {
    it("returns an empty map when dict is undefined", () => {
        expect(convertQueryDictToMap(undefined)).toEqual(new Map());
    });

    it("converts an empty QueryDict to an empty map", () => {
        expect(convertQueryDictToMap({})).toEqual(new Map());
    });

    it("converts a QueryDict of strings to the equivalent map", () => {
        expect(convertQueryDictToMap({ a: "b", c: "d" })).toEqual(
            new Map([
                ["a", "b"],
                ["c", "d"],
            ]),
        );
    });

    it("converts the values of the supplied QueryDict to strings", () => {
        expect(convertQueryDictToMap({ arr: ["b", "c"], num: 45, boo: true, und: undefined })).toEqual(
            new Map([
                ["arr", "b,c"],
                ["num", "45"],
                ["boo", "true"],
                ["und", "undefined"],
            ]),
        );
    });

    it("produces sane URLSearchParams conversions", () => {
        expect(new URLSearchParams(Array.from(convertQueryDictToMap({ a: "b", c: "d" }))).toString()).toEqual(
            "a=b&c=d",
        );
    });
});

describe("MatrixClient", function () {
    const userId = "@alice:bar";
    const identityServerUrl = "https://identity.server";
    const identityServerDomain = "identity.server";

    /**
     * @deprecated this is hard to use correctly; better to create a regular client with {@link createClient}
     * and use fetch-mock.
     */
    let client: MatrixClient;
    let store: Store;
    let scheduler: MatrixScheduler;

    const KEEP_ALIVE_PATH = "/_matrix/client/versions";

    const PUSH_RULES_RESPONSE: HttpLookup = {
        method: "GET",
        path: "/pushrules/",
        data: {},
    };

    const RTC_TRANSPORT_RESPONSE: HttpLookup = {
        method: "GET",
        path: "/rtc/transports",
        data: { rtc_transports: [] },
    };

    const FILTER_PATH = "/user/" + encodeURIComponent(userId) + "/filter";

    const FILTER_RESPONSE: HttpLookup = {
        method: "POST",
        path: FILTER_PATH,
        data: { filter_id: "f1lt3r" },
    };

    const SYNC_DATA = {
        next_batch: "s_5_3",
        presence: { events: [] },
        rooms: {},
    };

    const SYNC_RESPONSE: HttpLookup = {
        method: "GET",
        path: "/sync",
        data: SYNC_DATA,
    };

    let unstableFeatures: Record<string, boolean> = {};

    // items are popped off when processed and block if no items left.
    let httpLookups: HttpLookup[] = [];
    let acceptKeepalives: boolean;
    let pendingLookup: {
        promise: Promise<any>;
        method: string;
        path: string;
    } | null = null;
    function httpReq(
        method: Method,
        path: string,
        queryParams?: QueryDict,
        body?: Body,
        requestOpts: IRequestOpts = {},
    ) {
        const { prefix } = requestOpts;
        if (path === KEEP_ALIVE_PATH && acceptKeepalives) {
            return Promise.resolve({
                unstable_features: unstableFeatures,
                versions: ["v1.1"],
            });
        }
        const next = httpLookups.shift();
        const logLine =
            "MatrixClient[UT] RECV " +
            method +
            " " +
            path +
            "  " +
            "EXPECT " +
            (next ? next.method : next) +
            " " +
            (next ? next.path : next);
        logger.log(logLine);

        if (!next) {
            // no more things to return
            if (pendingLookup) {
                if (pendingLookup.method === method && pendingLookup.path === path) {
                    return pendingLookup.promise;
                }
                // >1 pending thing, and they are different, whine.
                expect(false).toBe(true);
            }
            pendingLookup = {
                promise: new Promise(() => {}),
                method: method,
                path: path,
            };
            return pendingLookup.promise;
        }
        // Either we don't care about the prefix if it wasn't defined in the expected
        // lookup or it should match.
        const doesMatchPrefix = !next.prefix || next.prefix === prefix;
        if (doesMatchPrefix && next.path === path && next.method === method) {
            logger.log("MatrixClient[UT] Matched. Returning " + (next.error ? "BAD" : "GOOD") + " response");
            if (next.expectBody) {
                expect(body).toEqual(next.expectBody);
            }
            if (next.expectQueryParams) {
                Object.keys(next.expectQueryParams).forEach(function (k) {
                    expect(queryParams?.[k]).toEqual(next.expectQueryParams![k]);
                });
            }

            if (next.thenCall) {
                process.nextTick(next.thenCall, 0); // next tick so we return first.
            }

            if (next.error) {
                return Promise.reject(
                    new MatrixError(
                        {
                            errcode: (<MatrixError>next.error).errcode,
                            name: (<MatrixError>next.error).errcode,
                            message: "Expected testing error",
                            data: next.error,
                        },
                        (<MatrixError>next.error).httpStatus,
                    ),
                );
            }
            return Promise.resolve(next.data);
        }

        const receivedRequestQueryString = new URLSearchParams(
            Array.from(convertQueryDictToMap(queryParams)),
        ).toString();
        const receivedRequestDebugString = `${method} ${prefix}${path}${receivedRequestQueryString}`;
        const expectedQueryString = new URLSearchParams(
            Array.from(convertQueryDictToMap(next.expectQueryParams)),
        ).toString();
        const expectedRequestDebugString = `${next.method} ${next.prefix ?? ""}${next.path}${expectedQueryString}`;
        // If you're seeing this then you forgot to handle at least 1 pending request.
        throw new Error(
            `A pending request was not handled: ${receivedRequestDebugString} ` +
                `(next request expected was ${expectedRequestDebugString})\n` +
                `Check your tests to ensure your number of expectations lines up with your number of requests ` +
                `made, and that those requests match your expectations.`,
        );
    }

    function makeClient(opts?: Partial<IMatrixClientCreateOpts>) {
        client = new MatrixClient({
            baseUrl: "https://my.home.server",
            idBaseUrl: identityServerUrl,
            accessToken: "my.access.token",
            fetchFn: function () {} as any, // NOP
            store: store,
            scheduler: scheduler,
            userId: userId,
            ...opts,
        });
        // FIXME: We shouldn't be yanking http like this.
        client.http = (["authedRequest", "request", "uploadContent", "idServerRequest"] as const).reduce((r, k) => {
            r[k] = vi.fn();
            return r;
        }, {} as MatrixHttpApi<any>);
        vi.mocked(client.http.authedRequest).mockImplementation(httpReq as any);
        vi.mocked(client.http.request).mockImplementation(httpReq as any);
    }

    beforeEach(function () {
        scheduler = (["getQueueForEvent", "queueEvent", "removeEventFromQueue", "setProcessFunction"] as const).reduce(
            (r, k) => {
                r[k] = vi.fn();
                return r;
            },
            {} as MatrixScheduler,
        );
        store = (
            [
                "getRoom",
                "getRooms",
                "getUser",
                "getSyncToken",
                "scrollback",
                "save",
                "wantsSave",
                "setSyncToken",
                "storeEvents",
                "storeRoom",
                "storeUser",
                "getFilterIdByName",
                "setFilterIdByName",
                "getFilter",
                "storeFilter",
                "startup",
                "deleteAllData",
                "setUserCreator",
                "storeUserProfiles",
            ] as const
        ).reduce((r, k) => {
            r[k] = vi.fn();
            return r;
        }, {} as Store);
        store.getSavedSync = vi.fn().mockReturnValue(Promise.resolve(null));
        store.getSavedSyncToken = vi.fn().mockReturnValue(Promise.resolve(null));
        store.setSyncData = vi.fn().mockReturnValue(Promise.resolve(null));
        store.getClientOptions = vi.fn().mockReturnValue(Promise.resolve(null));
        store.storeClientOptions = vi.fn().mockReturnValue(Promise.resolve(null));
        store.isNewlyCreated = vi.fn().mockReturnValue(Promise.resolve(true));
        store.getUserProfile = vi.fn().mockReturnValue(undefined);
        store.getUserProfileWithMetadata = vi.fn().mockResolvedValue(undefined);

        // set unstableFeatures to a defined state before each test
        unstableFeatures = {
            "org.matrix.msc3440.stable": true,
            "org.matrix.msc4143.stable": true,
        };

        makeClient();

        // set reasonable working defaults
        acceptKeepalives = true;
        pendingLookup = null;
        httpLookups = [];
        httpLookups.push(PUSH_RULES_RESPONSE);
        httpLookups.push(RTC_TRANSPORT_RESPONSE);
        httpLookups.push(FILTER_RESPONSE);
        httpLookups.push(SYNC_RESPONSE);
    });

    afterEach(function () {
        // need to re-stub the requests with NOPs because there are no guarantees
        // clients from previous tests will be GC'd before the next test. This
        // means they may call /events and then fail an expect() which will fail
        // a DIFFERENT test (pollution between tests!) - we return unresolved
        // promises to stop the client from continuing to run.
        vi.mocked(client.http.authedRequest).mockImplementation(function () {
            return new Promise(() => {});
        });
    });

    describe("stopClient", () => {
        it("should stop serverCapabilitiesService and retentionPolicyService", () => {
            const serverCapsSpy = vi.spyOn((client as any).serverCapabilitiesService, "stop");
            const retentionSpy = vi.spyOn(client.retentionPolicyService, "stop");
            (client as any).clientRunning = true;

            client.stopClient();

            expect(serverCapsSpy).toHaveBeenCalled();
            expect(retentionSpy).toHaveBeenCalled();
        });
    });

    describe("mxcUrlToHttp", () => {
        it("should call getHttpUriForMxc", () => {
            const mxc = "mxc://server/example";
            expect(client.mxcUrlToHttp(mxc)).toBe(getHttpUriForMxc(client.baseUrl, mxc));
            expect(client.mxcUrlToHttp(mxc, 32)).toBe(getHttpUriForMxc(client.baseUrl, mxc, 32));
            expect(client.mxcUrlToHttp(mxc, 32, 46)).toBe(getHttpUriForMxc(client.baseUrl, mxc, 32, 46));
            expect(client.mxcUrlToHttp(mxc, 32, 46, "scale")).toBe(
                getHttpUriForMxc(client.baseUrl, mxc, 32, 46, "scale"),
            );
            expect(client.mxcUrlToHttp(mxc, 32, 46, "scale", false, true)).toBe(
                getHttpUriForMxc(client.baseUrl, mxc, 32, 46, "scale", false, true),
            );
            expect(client.mxcUrlToHttp(mxc, 32, 46, "scale", false, true, true)).toBe(
                getHttpUriForMxc(client.baseUrl, mxc, 32, 46, "scale", false, true, true),
            );
        });
    });

    describe("timestampToEvent", () => {
        const roomId = "!room:server.org";
        const eventId = "$eventId:example.org";
        const unstableMSC3030Prefix = "/_matrix/client/unstable/org.matrix.msc3030";

        async function assertRequestsMade(
            responses: {
                prefix?: string;
                error?: { httpStatus: number; errcode: string };
                data?: { event_id: string };
            }[],
            expectRejects = false,
        ) {
            const queryParams = {
                ts: "0",
                dir: "f",
            };
            const path = `/rooms/${encodeURIComponent(roomId)}/timestamp_to_event`;
            // Set up the responses we are going to send back
            httpLookups = responses.map((res) => {
                return {
                    method: "GET",
                    path,
                    expectQueryParams: queryParams,
                    ...res,
                };
            });

            // When we ask for the event timestamp (this is what we are testing)
            const answer = client.timestampToEvent(roomId, 0, Direction.Forward);

            if (expectRejects) {
                await expect(answer).rejects.toBeDefined();
            } else {
                await answer;
            }

            // Then the number of requests me made matches our expectation
            const calls = vi.mocked(client.http.authedRequest).mock.calls;
            expect(calls.length).toStrictEqual(responses.length);

            // And each request was as we expected
            let i = 0;
            for (const call of calls) {
                const response = responses[i];
                const [callMethod, callPath, callQueryParams, , callOpts] = call;
                const callPrefix = callOpts?.prefix;

                expect(callMethod).toStrictEqual("GET");
                if (response.prefix) {
                    expect(callPrefix).toStrictEqual(response.prefix);
                }
                expect(callPath).toStrictEqual(path);
                expect(callQueryParams).toStrictEqual(queryParams);
                i++;
            }
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("should call stable endpoint", async () => {
            await assertRequestsMade([
                {
                    data: { event_id: eventId },
                },
            ]);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should fallback to unstable endpoint when stable endpoint 400s", async () => {
            await assertRequestsMade([
                {
                    prefix: ClientPrefix.V1,
                    error: {
                        httpStatus: 400,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    prefix: unstableMSC3030Prefix,
                    data: { event_id: eventId },
                },
            ]);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should fallback to unstable endpoint when stable endpoint 404s", async () => {
            await assertRequestsMade([
                {
                    prefix: ClientPrefix.V1,
                    error: {
                        httpStatus: 404,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    prefix: unstableMSC3030Prefix,
                    data: { event_id: eventId },
                },
            ]);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should fallback to unstable endpoint when stable endpoint 405s", async () => {
            await assertRequestsMade([
                {
                    prefix: ClientPrefix.V1,
                    error: {
                        httpStatus: 405,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    prefix: unstableMSC3030Prefix,
                    data: { event_id: eventId },
                },
            ]);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not fallback to unstable endpoint when stable endpoint returns an error (500)", async () => {
            await assertRequestsMade(
                [
                    {
                        prefix: ClientPrefix.V1,
                        error: {
                            httpStatus: 500,
                            errcode: "Fake response error",
                        },
                    },
                ],
                true,
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not fallback to unstable endpoint when stable endpoint is rate-limiting (429)", async () => {
            await assertRequestsMade(
                [
                    {
                        prefix: ClientPrefix.V1,
                        error: {
                            httpStatus: 429,
                            errcode: "M_UNRECOGNIZED", // Still refuses even if the errcode claims unrecognised
                        },
                    },
                ],
                true,
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not fallback to unstable endpoint when stable endpoint says bad gateway (502)", async () => {
            await assertRequestsMade(
                [
                    {
                        prefix: ClientPrefix.V1,
                        error: {
                            httpStatus: 502,
                            errcode: "Fake response error",
                        },
                    },
                ],
                true,
            );
        });
    });

    describe("getSafeUserId()", () => {
        it("returns the logged in user id", () => {
            expect(client.getSafeUserId()).toEqual(userId);
        });

        it("throws when there is not logged in user", () => {
            const notLoggedInClient = new MatrixClient({
                baseUrl: "https://my.home.server",
                idBaseUrl: identityServerUrl,
                fetchFn: function () {} as any, // NOP
                store: store,
                scheduler: scheduler,
            });
            expect(() => notLoggedInClient.getSafeUserId()).toThrow("Expected logged in user but found none.");
        });
    });

    describe("reportRoom", function () {
        const roomId = "!foo:bar";
        const reason = "rubbish room";

        it("should send an invite HTTP POST", async function () {
            httpLookups = [
                {
                    method: "POST",
                    path: "/rooms/!foo%3Abar/report",
                    data: {},
                    expectBody: {
                        reason,
                    },
                },
            ];
            await client.reportRoom(roomId, reason);
            expect(httpLookups.length).toEqual(0);
        });
    });

    describe("sendRtcDecline", () => {
        const roomId = "!room:example.org";
        const notificationEventId = "$notification:example.org";
        const expectedContent = {
            "m.relates_to": { event_id: notificationEventId, rel_type: RelationType.Reference },
            "msc4354_sticky_key": notificationEventId,
        };

        const txnId = "txn";
        const path = `/rooms/${encodeURIComponent(roomId)}/send/${EventType.RTCDecline}/${txnId}`;

        beforeEach(() => {
            unstableFeatures["org.matrix.msc4354"] = true;
            vi.spyOn(client, "makeTxnId").mockReturnValue(txnId);
        });

        it("sends the decline as a sticky event keyed on the notification", async () => {
            const eventId = "$decline:example.org";
            httpLookups = [
                {
                    method: "PUT",
                    path,
                    data: { event_id: eventId },
                    expectBody: expectedContent,
                    expectQueryParams: { "org.matrix.msc4354.sticky_duration_ms": 120000 },
                },
            ];

            await expect(client.sendRtcDecline(roomId, notificationEventId)).resolves.toEqual({ event_id: eventId });
            expect(httpLookups.length).toEqual(0);
        });

        it("uses the given sticky duration", async () => {
            httpLookups = [
                {
                    method: "PUT",
                    path,
                    data: { event_id: "$decline:example.org" },
                    expectBody: expectedContent,
                    expectQueryParams: { "org.matrix.msc4354.sticky_duration_ms": 30000 },
                },
            ];

            await client.sendRtcDecline(roomId, notificationEventId, 30_000);
            expect(httpLookups.length).toEqual(0);
        });

        it("falls back to a regular event when the server doesn't support sticky events", async () => {
            unstableFeatures["org.matrix.msc4354"] = false;
            const eventId = "$decline:example.org";
            httpLookups = [
                {
                    method: "PUT",
                    path,
                    data: { event_id: eventId },
                    expectBody: expectedContent,
                    // The event is sent without a sticky duration, i.e. as a regular event.
                    expectQueryParams: { "org.matrix.msc4354.sticky_duration_ms": undefined },
                },
            ];

            await expect(client.sendRtcDecline(roomId, notificationEventId)).resolves.toEqual({ event_id: eventId });
            expect(httpLookups.length).toEqual(0);
        });

        it("does not fall back when sending the sticky event fails for another reason", async () => {
            const error = new Error("network go boom");
            vi.spyOn(client, "_unstable_sendStickyEvent").mockRejectedValue(error);
            const sendEvent = vi.spyOn(client, "sendEvent");

            await expect(client.sendRtcDecline(roomId, notificationEventId)).rejects.toThrow(error);
            expect(sendEvent).not.toHaveBeenCalled();
        });
    });

    describe("sticky events", () => {
        const roomId = "!room:example.org";

        beforeEach(() => {
            unstableFeatures["org.matrix.msc4140"] = true;
            unstableFeatures["org.matrix.msc4354"] = true;
        });

        it.each([0, -1000, 1.5, NaN, Infinity])("rejects a sticky duration of %s", async (duration) => {
            httpLookups = [];
            await expect(
                client._unstable_sendStickyEvent(roomId, duration, null, EventType.RoomMessage, {
                    body: "hi",
                    msgtype: MsgType.Text,
                }),
            ).rejects.toThrow("Sticky duration must be a positive integer");
            await expect(
                client._unstable_sendStickyDelayedEvent(roomId, duration, 1000, null, EventType.RoomMessage, {
                    body: "hi",
                    msgtype: MsgType.Text,
                }),
            ).rejects.toThrow("Sticky duration must be a positive integer");
        });
    });

    describe("_unstable_sendStickyEvent ordering", () => {
        const roomId = "!room:example.org";
        let sends: Array<{ key?: string; content: any; resolve: () => void; reject: (e: Error) => void }>;

        beforeEach(() => {
            // This file runs on fake timers throughout.
            sends = [];
            vi.spyOn(client, "doesServerSupportUnstableFeature").mockResolvedValue(true);
            vi.spyOn(client as any, "sendCompleteEvent").mockImplementation((params: any) => {
                const { promise, resolve, reject } = Promise.withResolvers<ISendEventResponse>();
                sends.push({
                    key: params.eventObject.content.msc4354_sticky_key,
                    content: params.eventObject.content,
                    resolve: () => resolve({ event_id: "$event" }),
                    reject,
                });
                return promise;
            });
        });

        function send(stickyKey?: string, extraContent: object = {}): Promise<ISendEventResponse> {
            const content: any = { ...extraContent };
            if (stickyKey !== undefined) content.msc4354_sticky_key = stickyKey;
            return client._unstable_sendStickyEvent(roomId, 60000, null, EventType.RTCMembershipStable, content);
        }

        it("keeps the call order even if the server support check for the first call takes longer", async () => {
            // The first call pays for fetching /versions: getVersions() makes it wait for the feature map while
            // later calls get the cached promise back directly. One extra tick is enough to reproduce that.
            vi.mocked(client.doesServerSupportUnstableFeature).mockImplementationOnce(async () => {
                await Promise.resolve();
                return true;
            });
            void send("key", { n: 1 });
            void send("key", { n: 2 });
            await vi.advanceTimersByTimeAsync(0);
            expect(sends.map((s) => s.content.n)).toEqual([1]);

            sends[0].resolve();
            await vi.advanceTimersByTimeAsync(1);
            expect(sends.map((s) => s.content.n)).toEqual([1, 2]);
        });

        it("sends events with the same sticky key one after the other, at least 1ms apart", async () => {
            const first = send("key");
            const second = send("key");
            await vi.advanceTimersByTimeAsync(0);
            expect(sends).toHaveLength(1);

            sends[0].resolve();
            await first;
            await vi.advanceTimersByTimeAsync(0);
            // The first send has completed, but the 1ms gap hasn't passed yet.
            expect(sends).toHaveLength(1);

            await vi.advanceTimersByTimeAsync(1);
            expect(sends).toHaveLength(2);
            sends[1].resolve();
            await expect(second).resolves.toEqual({ event_id: "$event" });
        });

        it("sends three or more events with the same sticky key one after the other", async () => {
            void send("key", { n: 1 });
            void send("key", { n: 2 });
            void send("key", { n: 3 });
            await vi.advanceTimersByTimeAsync(0);
            expect(sends.map((s) => s.content.n)).toEqual([1]);

            sends[0].resolve();
            await vi.advanceTimersByTimeAsync(1);
            expect(sends.map((s) => s.content.n)).toEqual([1, 2]);

            sends[1].resolve();
            await vi.advanceTimersByTimeAsync(1);
            expect(sends.map((s) => s.content.n)).toEqual([1, 2, 3]);
        });

        it("still sends the next event if an earlier one with the same sticky key failed", async () => {
            const first = send("key");
            const second = send("key");
            await vi.advanceTimersByTimeAsync(0);
            sends[0].reject(new Error("boom"));
            await expect(first).rejects.toThrow("boom");

            await vi.advanceTimersByTimeAsync(1);
            expect(sends).toHaveLength(2);
            sends[1].resolve();
            await expect(second).resolves.toEqual({ event_id: "$event" });
        });

        it("doesn't hold back events with a different or no sticky key", async () => {
            void send("key1");
            void send("key2");
            void send();
            void send();
            await vi.advanceTimersByTimeAsync(0);
            expect(sends.map((s) => s.key)).toEqual(["key1", "key2", undefined, undefined]);
        });

        it("doesn't wait once the gap after the previous send has passed", async () => {
            const first = send("key");
            await vi.advanceTimersByTimeAsync(0);
            sends[0].resolve();
            await first;
            await vi.advanceTimersByTimeAsync(5);

            void send("key");
            await vi.advanceTimersByTimeAsync(0);
            expect(sends).toHaveLength(2);
        });
    });

    describe("sendEvent", () => {
        const roomId = "!room:example.org";
        const body = "This is the body";
        const content = { body, msgtype: MsgType.Text } satisfies RoomMessageEventContent;

        // eslint-disable-next-line @vitest/expect-expect
        it("overload without threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                    data: { event_id: eventId },
                    expectBody: content,
                },
            ];

            await client.sendEvent(roomId, EventType.RoomMessage, { ...content }, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("overload with null threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                    data: { event_id: eventId },
                    expectBody: content,
                },
            ];

            await client.sendEvent(roomId, null, EventType.RoomMessage, { ...content }, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("overload with threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            const threadId = "$threadId:server";
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                    data: { event_id: eventId },
                    expectBody: {
                        ...content,
                        "m.relates_to": {
                            event_id: threadId,
                            is_falling_back: true,
                            rel_type: "m.thread",
                        },
                    },
                },
            ];

            await client.sendEvent(roomId, threadId, EventType.RoomMessage, { ...content }, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should add thread relation if threadId is passed and the relation is missing", async () => {
            const eventId = "$eventId:example.org";
            const threadId = "$threadId:server";
            const txnId = client.makeTxnId();

            const room = new Room(roomId, client, userId);
            vi.mocked(store.getRoom).mockReturnValue(room);

            const rootEvent = new MatrixEvent({ event_id: threadId });
            room.createThread(threadId, rootEvent, [rootEvent], false);

            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                    data: { event_id: eventId },
                    expectBody: {
                        ...content,
                        "m.relates_to": {
                            "m.in_reply_to": {
                                event_id: threadId,
                            },
                            "event_id": threadId,
                            "is_falling_back": true,
                            "rel_type": "m.thread",
                        },
                    },
                },
            ];

            await client.sendEvent(roomId, threadId, EventType.RoomMessage, { ...content }, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should add thread relation if threadId is passed and the relation is missing with reply", async () => {
            const eventId = "$eventId:example.org";
            const threadId = "$threadId:server";
            const txnId = client.makeTxnId();

            const content = {
                body,
                "msgtype": MsgType.Text,
                "m.relates_to": {
                    "m.in_reply_to": {
                        event_id: "$other:event",
                    },
                },
            } satisfies RoomMessageEventContent;

            const room = new Room(roomId, client, userId);
            vi.mocked(store.getRoom).mockReturnValue(room);

            const rootEvent = new MatrixEvent({ event_id: threadId });
            room.createThread(threadId, rootEvent, [rootEvent], false);

            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                    data: { event_id: eventId },
                    expectBody: {
                        ...content,
                        "m.relates_to": {
                            "m.in_reply_to": {
                                event_id: "$other:event",
                            },
                            "event_id": threadId,
                            "is_falling_back": false,
                            "rel_type": "m.thread",
                        },
                    },
                },
            ];

            await client.sendEvent(roomId, threadId, EventType.RoomMessage, { ...content }, txnId);
        });
    });

    describe("_unstable_sendDelayedEvent", () => {
        const unstableMSC4140Prefix = `${ClientPrefix.Unstable}/org.matrix.msc4140`;

        const roomId = "!room:example.org";
        const body = "This is the body";
        const content = { body, msgtype: MsgType.Text } satisfies RoomMessageEventContent;
        const delayMs = 2000;
        const delayOpts = { delay: delayMs };
        const realDelayOpts = { "org.matrix.msc4140.delay": 2000 };
        const delayData = { delay_id: "did" };

        beforeEach(() => {
            unstableFeatures["org.matrix.msc4140"] = true;
        });

        it("throws when unsupported by server", async () => {
            unstableFeatures["org.matrix.msc4140"] = false;
            const errorMessage = "Server does not support";

            await expect(
                client._unstable_sendDelayedEvent(
                    roomId,
                    delayMs,
                    null,
                    EventType.RoomMessage,
                    { ...content },
                    client.makeTxnId(),
                ),
            ).rejects.toThrow(errorMessage);

            await expect(
                client._unstable_sendDelayedStateEvent(roomId, delayMs, EventType.RoomTopic, {
                    topic: "topic",
                }),
            ).rejects.toThrow(errorMessage);

            await expect(client._unstable_getDelayedEvents()).rejects.toThrow(errorMessage);
            await expect(client._unstable_getDelayedEvent("anyDelayId")).rejects.toThrow(errorMessage);

            await expect(
                client._unstable_updateDelayedEvent("anyDelayId", UpdateDelayedEventAction.Send),
            ).rejects.toThrow(errorMessage);

            await expect(client._unstable_cancelScheduledDelayedEvent("anyDelayId")).rejects.toThrow(errorMessage);
            await expect(client._unstable_restartScheduledDelayedEvent("anyDelayId")).rejects.toThrow(errorMessage);
            await expect(client._unstable_sendScheduledDelayedEvent("anyDelayId")).rejects.toThrow(errorMessage);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it.each([delayMs, delayOpts])("can send a delayed message event", async (delayMsOrOpts) => {
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4140Prefix,
                    path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId}`,
                    data: delayData,
                    expectBody: { delay_ms: 2000, content },
                },
            ];

            await client._unstable_sendDelayedEvent(
                roomId,
                delayMsOrOpts,
                null,
                EventType.RoomMessage,
                { ...content },
                txnId,
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("works with non-null threadId", async () => {
            const threadId = "$threadId:server";
            const expectBody = {
                ...content,
                "m.relates_to": {
                    event_id: threadId,
                    is_falling_back: true,
                    rel_type: "m.thread",
                },
            };

            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4140Prefix,
                    path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId}`,
                    data: delayData,
                    expectBody: { delay_ms: 2000, content: expectBody },
                },
            ];

            await client._unstable_sendDelayedEvent(
                roomId,
                delayMs,
                threadId,
                EventType.RoomMessage,
                { ...content },
                txnId,
            );
        });

        describe("in an encrypted room", () => {
            const encryptedContent = { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "ciphertext" };
            let mockRoom: Mocked<Pick<Room, "hasEncryptionStateEvent" | "updatePendingEvent">>;
            let mockCrypto: Mocked<CryptoBackend>;

            beforeEach(() => {
                mockRoom = {
                    hasEncryptionStateEvent: vi.fn().mockReturnValue(true),
                    updatePendingEvent: vi.fn(),
                };
                client.getRoom = (getRoomId) => {
                    expect(getRoomId).toEqual(roomId);
                    return mockRoom as unknown as Room;
                };
                mockCrypto = {
                    encryptEvent: vi.fn().mockImplementation(async (event: MatrixEvent) => {
                        event.makeEncrypted(EventType.RoomMessageEncrypted, encryptedContent, "", "");
                    }),
                    stop: vi.fn(),
                } as unknown as Mocked<CryptoBackend>;
                client["cryptoBackend"] = mockCrypto;
            });

            it("encrypts a delayed message event", async () => {
                const txnId = client.makeTxnId();
                httpLookups = [
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.encrypted/${txnId}`,
                        data: delayData,
                        expectBody: { delay_ms: 2000, content: encryptedContent },
                    },
                ];

                await expect(
                    client._unstable_sendDelayedEvent(
                        roomId,
                        delayMs,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        txnId,
                    ),
                ).resolves.toEqual(delayData);
                expect(httpLookups).toHaveLength(0);
                expect(mockCrypto.encryptEvent).toHaveBeenCalledTimes(1);
                expect(mockCrypto.encryptEvent.mock.calls[0][0].getContent()).toEqual(content);
                // Delayed events are not pending events of the room, so no local echo status is updated.
                expect(mockRoom.updatePendingEvent).not.toHaveBeenCalled();
            });

            it("encrypts a sticky delayed event", async () => {
                unstableFeatures["org.matrix.msc4354"] = true;
                const txnId = client.makeTxnId();
                httpLookups = [
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.encrypted/${txnId}`,
                        data: delayData,
                        expectBody: {
                            "delay_ms": 2000,
                            "org.matrix.msc4354.sticky_duration_ms": 5000,
                            "content": encryptedContent,
                        },
                    },
                ];

                await expect(
                    client._unstable_sendStickyDelayedEvent(
                        roomId,
                        5000,
                        delayMs,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        txnId,
                    ),
                ).resolves.toEqual(delayData);
                expect(httpLookups).toHaveLength(0);
                expect(mockCrypto.encryptEvent).toHaveBeenCalledTimes(1);
                expect(mockRoom.updatePendingEvent).not.toHaveBeenCalled();
            });

            it("does not schedule the event when encryption fails", async () => {
                const error = new Error("encryption failed");
                mockCrypto.encryptEvent.mockRejectedValue(error);
                httpLookups = [];

                await expect(
                    client._unstable_sendDelayedEvent(
                        roomId,
                        delayMs,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        client.makeTxnId(),
                    ),
                ).rejects.toThrow(error);
            });
        });

        async function testThreadRelation(
            content: RoomMessageEventContent,
            inReplyTo: string,
            threadId: string,
            isFallingBack: boolean,
        ): Promise<void> {
            const expectBody = {
                ...content,
                "m.relates_to": {
                    "m.in_reply_to": {
                        event_id: inReplyTo,
                    },
                    "event_id": threadId,
                    "is_falling_back": isFallingBack,
                    "rel_type": "m.thread",
                },
            };

            const room = new Room(roomId, client, userId);
            vi.mocked(store.getRoom).mockReturnValue(room);

            const rootEvent = new MatrixEvent({ event_id: threadId });
            room.createThread(threadId, rootEvent, [rootEvent], false);

            const timeoutDelayTxnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4140Prefix,
                    path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${timeoutDelayTxnId}`,
                    data: delayData,
                    expectBody: { delay_ms: 2000, content: expectBody },
                },
            ];

            await client._unstable_sendDelayedEvent(
                roomId,
                delayMs,
                threadId,
                EventType.RoomMessage,
                { ...content },
                timeoutDelayTxnId,
            );
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("should add thread relation if threadId is passed and the relation is missing", async () => {
            const threadId = "$threadId:server";
            await testThreadRelation(content, threadId, threadId, true);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should add thread relation if threadId is passed and the relation is missing with reply", async () => {
            await testThreadRelation(
                {
                    body,
                    "msgtype": MsgType.Text,
                    "m.relates_to": {
                        "m.in_reply_to": {
                            event_id: "$other:event",
                        },
                    },
                },
                "$other:event",
                "@threadId:server",
                false,
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it.each([
            ["without a state key (delay ms)", undefined, "", delayMs],
            ["with a state key (delay ms)", "@alice:bar", "@alice:bar", delayMs],
            ["without a state key (delay opts)", undefined, "", delayOpts],
            ["with a state key (delay opts)", "@alice:bar", "@alice:bar", delayOpts],
        ])("can send a delayed state event %s", async (_name, stateKey, expectedStateKey, delayMsOrOpts) => {
            const content = { topic: "The year 2000" };
            const txnId = client.makeTxnId();

            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4140Prefix,
                    path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.topic/${txnId}`,
                    data: delayData,
                    expectBody: { delay_ms: 2000, state_key: expectedStateKey, content },
                },
            ];

            await client._unstable_sendDelayedStateEvent(
                roomId,
                delayMsOrOpts,
                EventType.RoomTopic,
                { ...content },
                stateKey,
                {},
                txnId,
            );
        });

        describe("parent_delay_id", () => {
            const error = new Error("Scheduling a delayed event with a parent_delay_id is no longer supported");

            it.each([{}, delayOpts])(
                "rejects sending a delayed message event with a parent_delay_id",
                async (delayOpts) => {
                    await expect(
                        client._unstable_sendDelayedEvent(
                            roomId,
                            { parent_delay_id: "d0", ...delayOpts },
                            null,
                            EventType.RoomMessage,
                            { ...content },
                        ),
                    ).rejects.toThrow(error);
                },
            );

            it.each([{}, delayOpts])(
                "rejects sending a delayed state event with a parent_delay_id",
                async (delayOpts) => {
                    const error = new Error("Scheduling a delayed event with a parent_delay_id is no longer supported");
                    const content = { topic: "The year 2000" };
                    await expect(
                        client._unstable_sendDelayedStateEvent(
                            roomId,
                            { parent_delay_id: "d0", ...delayOpts },
                            EventType.RoomTopic,
                            { ...content },
                        ),
                    ).rejects.toThrow(error);
                },
            );

            it.each([{}, delayOpts])("prevents subclasses from using a parent_delay_id", async (delayOpts) => {
                class Subclass extends MatrixClient {
                    async sendCompleteEventWithParentDelayId() {
                        return this.sendCompleteEvent({
                            roomId,
                            threadId: null,
                            eventObject: {},
                            delayOpts: { parent_delay_id: "d0", ...delayOpts },
                        });
                    }
                }
                Object.setPrototypeOf(client, Subclass.prototype);
                await expect((client as Subclass).sendCompleteEventWithParentDelayId()).rejects.toThrow(error);
            });
        });

        it.each([delayMs, delayOpts])("sends the sticky duration in the request body", async (delayMsOrOpts) => {
            unstableFeatures["org.matrix.msc4354"] = true;
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4140Prefix,
                    path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId}`,
                    expectQueryParams: { "org.matrix.msc4354.sticky_duration_ms": undefined },
                    data: { delay_id: "id1" },
                    expectBody: { "delay_ms": 2000, "org.matrix.msc4354.sticky_duration_ms": 5000, content },
                },
            ];

            await expect(
                client._unstable_sendStickyDelayedEvent(
                    roomId,
                    5000,
                    delayMsOrOpts,
                    null,
                    EventType.RoomMessage,
                    { ...content },
                    txnId,
                ),
            ).resolves.toEqual({ delay_id: "id1" });
            expect(httpLookups).toHaveLength(0);
        });

        it("prevents subclasses from sending a delayed state event with a sticky duration", async () => {
            class Subclass extends MatrixClient {
                async sendStickyDelayedStateEvent() {
                    return this.sendCompleteEvent({
                        roomId,
                        threadId: null,
                        eventObject: { type: EventType.RoomTopic, state_key: "", content: { topic: "The year 2000" } },
                        queryDict: { "org.matrix.msc4354.sticky_duration_ms": 5000 },
                        delayMs: 2000,
                    });
                }
            }
            Object.setPrototypeOf(client, Subclass.prototype);
            httpLookups = [];
            await expect((client as Subclass).sendStickyDelayedStateEvent()).rejects.toThrow(
                new Error("A delayed state event cannot have a sticky duration"),
            );
        });

        describe.each([delayMs, delayOpts])("without dedicated endpoint support", (delayMsOrOpts) => {
            const unrecognised = { httpStatus: 404, errcode: "M_UNRECOGNIZED" };

            it("falls back to the query parameter, and only tries the dedicated endpoint once", async () => {
                const txnId1 = client.makeTxnId();
                const txnId2 = client.makeTxnId();
                httpLookups = [
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId1}`,
                        error: unrecognised,
                    },
                    {
                        method: "PUT",
                        path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId1}`,
                        expectQueryParams: realDelayOpts,
                        data: { delay_id: "id1" },
                        expectBody: content,
                    },
                    {
                        method: "PUT",
                        path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId2}`,
                        expectQueryParams: realDelayOpts,
                        data: { delay_id: "id2" },
                        expectBody: content,
                    },
                    {
                        method: "PUT",
                        path: `/rooms/${encodeURIComponent(roomId)}/state/m.room.topic/`,
                        expectQueryParams: realDelayOpts,
                        data: { delay_id: "id3" },
                        expectBody: { topic: "topic" },
                    },
                ];

                for (const [txnId, delayId] of [
                    [txnId1, "id1"],
                    [txnId2, "id2"],
                ]) {
                    await expect(
                        client._unstable_sendDelayedEvent(
                            roomId,
                            delayMsOrOpts,
                            null,
                            EventType.RoomMessage,
                            { ...content },
                            txnId,
                        ),
                    ).resolves.toEqual({ delay_id: delayId });
                }
                await expect(
                    client._unstable_sendDelayedStateEvent(roomId, delayMsOrOpts, EventType.RoomTopic, {
                        topic: "topic",
                    }),
                ).resolves.toEqual({ delay_id: "id3" });
                expect(httpLookups).toHaveLength(0);
            });

            it("falls back for sticky events", async () => {
                unstableFeatures["org.matrix.msc4354"] = true;
                const txnId = client.makeTxnId();
                httpLookups = [
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId}`,
                        error: unrecognised,
                    },
                    {
                        method: "PUT",
                        path: `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${txnId}`,
                        expectQueryParams: {
                            ...realDelayOpts,
                            "org.matrix.msc4354.sticky_duration_ms": 5000,
                        },
                        data: { delay_id: "id1" },
                        expectBody: content,
                    },
                ];

                await expect(
                    client._unstable_sendStickyDelayedEvent(
                        roomId,
                        5000,
                        delayMsOrOpts,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        txnId,
                    ),
                ).resolves.toEqual({ delay_id: "id1" });
                expect(httpLookups).toHaveLength(0);
            });

            it("does not fall back on other errors", async () => {
                const txnId1 = client.makeTxnId();
                const txnId2 = client.makeTxnId();
                httpLookups = [
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId1}`,
                        error: { httpStatus: 400, errcode: "M_INVALID_PARAM" },
                    },
                    {
                        method: "PUT",
                        prefix: unstableMSC4140Prefix,
                        path: `/rooms/${encodeURIComponent(roomId)}/delayed_event/m.room.message/${txnId2}`,
                        data: { delay_id: "id2" },
                    },
                ];

                await expect(
                    client._unstable_sendDelayedEvent(
                        roomId,
                        delayMsOrOpts,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        txnId1,
                    ),
                ).rejects.toMatchObject({ errcode: "M_INVALID_PARAM" });

                // The dedicated endpoint is still the one in use afterwards
                await expect(
                    client._unstable_sendDelayedEvent(
                        roomId,
                        delayMsOrOpts,
                        null,
                        EventType.RoomMessage,
                        { ...content },
                        txnId2,
                    ),
                ).resolves.toEqual({ delay_id: "id2" });
                expect(httpLookups).toHaveLength(0);
            });
        });

        describe("lookups", () => {
            const statuses = [undefined, "scheduled" as const, "finalised" as const];
            const delayIds = [undefined, "dxyz", ["d123"], ["d456", "d789"]];
            const inputs = statuses.flatMap((status) =>
                delayIds.map((delayId) => [status, delayId] as [(typeof statuses)[0], (typeof delayIds)[0]]),
            );
            // eslint-disable-next-line @vitest/expect-expect
            it.each(inputs)("can look up delayed events (status = %s, delayId = %s)", async (status, delayId) => {
                httpLookups = [
                    {
                        method: "GET",
                        prefix: unstableMSC4140Prefix,
                        path: "/delayed_events",
                        expectQueryParams: {
                            status,
                            delay_id: delayId,
                        },
                        data: [],
                    },
                ];

                await client._unstable_getDelayedEvents(status, delayId);
            });

            // eslint-disable-next-line @vitest/expect-expect
            it("can look up a single delayed event", async () => {
                const delayId = "id";
                httpLookups = [
                    {
                        method: "GET",
                        prefix: unstableMSC4140Prefix,
                        path: `/delayed_events/${encodeURIComponent(delayId)}`,
                    },
                ];

                await client._unstable_getDelayedEvent(delayId);
            });
        });

        // eslint-disable-next-line @vitest/expect-expect
        it.each([UpdateDelayedEventAction.Cancel, UpdateDelayedEventAction.Restart, UpdateDelayedEventAction.Send])(
            "can %s scheduled delayed events (action in request body)",
            async (action: UpdateDelayedEventAction) => {
                const delayId = "id";
                httpLookups = [
                    {
                        method: "POST",
                        prefix: unstableMSC4140Prefix,
                        path: `/delayed_events/${encodeURIComponent(delayId)}`,
                        data: {
                            action,
                        },
                    },
                ];

                await client._unstable_updateDelayedEvent(delayId, action);
            },
        );

        // eslint-disable-next-line @vitest/expect-expect
        it.each([UpdateDelayedEventAction.Cancel, UpdateDelayedEventAction.Restart, UpdateDelayedEventAction.Send])(
            "can %s scheduled delayed events (action in request body fallback when auth required)",
            async (action: UpdateDelayedEventAction) => {
                const delayId = "id";
                const baseLookup = {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}`,
                };
                httpLookups = [
                    {
                        ...baseLookup,
                        error: {
                            httpStatus: 401,
                            errcode: "M_MISSING_TOKEN",
                        },
                    },
                    {
                        ...baseLookup,
                        data: {
                            action,
                        },
                    },
                ];

                await client._unstable_updateDelayedEvent(delayId, action);
            },
        );

        // eslint-disable-next-line @vitest/expect-expect
        it("can cancel scheduled delayed events (action in request path)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/cancel`,
                },
            ];

            await client._unstable_cancelScheduledDelayedEvent(delayId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("can restart scheduled delayed events (action in request path)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/restart`,
                },
            ];

            await client._unstable_restartScheduledDelayedEvent(delayId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("can send scheduled delayed events (action in request path)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/send`,
                },
            ];

            await client._unstable_sendScheduledDelayedEvent(delayId);
        });

        it("can cancel scheduled delayed events (action in request path fallback when unsupported)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/cancel`,
                    error: {
                        httpStatus: 400,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}`,
                    data: {
                        action: UpdateDelayedEventAction.Cancel,
                    },
                },
            ];

            await client._unstable_cancelScheduledDelayedEvent(delayId);
            expect(httpLookups).toHaveLength(0);
        });

        it("can restart scheduled delayed events (action in request path fallback when unsupported)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/restart`,
                    error: {
                        httpStatus: 400,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}`,
                    data: {
                        action: UpdateDelayedEventAction.Restart,
                    },
                },
            ];

            await client._unstable_restartScheduledDelayedEvent(delayId);
            expect(httpLookups).toHaveLength(0);
        });

        it("can send scheduled delayed events (action in request path fallback when unsupported)", async () => {
            const delayId = "id";
            httpLookups = [
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}/send`,
                    error: {
                        httpStatus: 400,
                        errcode: "M_UNRECOGNIZED",
                    },
                },
                {
                    method: "POST",
                    prefix: unstableMSC4140Prefix,
                    path: `/delayed_events/${encodeURIComponent(delayId)}`,
                    data: {
                        action: UpdateDelayedEventAction.Send,
                    },
                },
            ];

            await client._unstable_sendScheduledDelayedEvent(delayId);
            expect(httpLookups).toHaveLength(0);
        });
    });

    describe("extended profiles", () => {
        const unstableMSC4133Prefix = `${ClientPrefix.Unstable}/uk.tcpip.msc4133`;
        const userId = "@profile_user:example.org";

        beforeEach(() => {
            unstableFeatures["uk.tcpip.msc4133"] = true;
        });

        it("throws when unsupported by server", async () => {
            unstableFeatures["uk.tcpip.msc4133"] = false;
            const errorMessage = "Server does not support extended profiles";

            await expect(client.doesServerSupportExtendedProfiles()).resolves.toEqual(false);

            await expect(client.getExtendedProfile(userId)).rejects.toThrow(errorMessage);
            await expect(client.getExtendedProfileProperty(userId, "test_key")).rejects.toThrow(errorMessage);
            await expect(client.setExtendedProfileProperty("test_key", "foo")).rejects.toThrow(errorMessage);
            await expect(client.deleteExtendedProfileProperty("test_key")).rejects.toThrow(errorMessage);
            await expect(client.patchExtendedProfile({ test_key: "foo" })).rejects.toThrow(errorMessage);
            await expect(client.setExtendedProfile({ test_key: "foo" })).rejects.toThrow(errorMessage);
        });

        it("can fetch a extended user profile", async () => {
            const testProfile = {
                test_key: "foo",
            };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId),
                    data: testProfile,
                },
            ];
            await expect(client.getExtendedProfile(userId)).resolves.toEqual(testProfile);
            expect(httpLookups).toHaveLength(0);
        });

        it("can fetch a property from a extended user profile", async () => {
            const testProfile = {
                test_key: "foo",
            };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: testProfile,
                },
            ];
            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("foo");
            expect(httpLookups).toHaveLength(0);
        });

        it("can fetch a property from an extended user profile with a cached profile", async () => {
            const testProfile = {
                test_key: "foo",
            };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockImplementation(async (requestedUserId) => {
                expect(requestedUserId).toEqual(userId);
                return {
                    profile: testProfile,
                    metadata: { test_key: { timestamp: Date.now(), fromSync: false } },
                };
            });
            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("foo");
        });

        it("resolves to undefined if the property is not set on the extended profile", async () => {
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    error: { errcode: "M_NOT_FOUND", httpStatus: 404 },
                },
            ];
            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toBeUndefined();
            expect(httpLookups).toHaveLength(0);
        });

        it("rethrows other errors when fetching a property from an extended profile", async () => {
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    error: { errcode: "M_FORBIDDEN", httpStatus: 403 },
                },
            ];
            await expect(client.getExtendedProfileProperty(userId, "test_key")).rejects.toThrow(MatrixError);
            expect(httpLookups).toHaveLength(0);
        });

        it("preserves previously cached keys and metadata when writing through the profile cache", async () => {
            const storedProfile = { other_key: "bar" };
            const storedMetadata = { other_key: { timestamp: 100, fromSync: true } };
            const testProfile = { test_key: "foo" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockImplementation(async (requestedUserId) => {
                expect(requestedUserId).toEqual(userId);
                return { profile: storedProfile, metadata: storedMetadata };
            });
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: testProfile,
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("foo");

            expect(client.store.storeUserProfiles).toHaveBeenCalledWith(
                new Map([[userId, { ...storedProfile, ...testProfile }]]),
                new Map([
                    [
                        userId,
                        {
                            ...storedMetadata,
                            test_key: { timestamp: expect.any(Number), fromSync: false },
                        },
                    ],
                ]),
            );
        });

        it("returns cached property if not expired within TTL", async () => {
            httpLookups = [];
            const cachedProfile = { test_key: "cached_foo" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: cachedProfile,
                metadata: { test_key: { timestamp: Date.now() - 1000, fromSync: false } },
            });

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("cached_foo");
            expect(client.store.storeUserProfiles).not.toHaveBeenCalled();
            expect(httpLookups).toHaveLength(0);

            vi.advanceTimersByTime(EXTENDED_PROFILE_CACHE_TTL_MS - 2000);
            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("cached_foo");
            expect(httpLookups).toHaveLength(0);
        });

        it("expires cached property immediately on startup if persisted timestamp is past TTL", async () => {
            const storedProfile = { test_key: "stale_foo" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: storedProfile,
                metadata: {
                    test_key: { timestamp: Date.now() - EXTENDED_PROFILE_CACHE_TTL_MS - 1000, fromSync: false },
                },
            });

            const freshProfile = { test_key: "fresh_foo" };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: freshProfile,
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("fresh_foo");
            expect(httpLookups).toHaveLength(0);
            expect(client.store.storeUserProfiles).toHaveBeenCalledWith(
                new Map([[userId, { ...storedProfile, ...freshProfile }]]),
                new Map([[userId, { test_key: { timestamp: expect.any(Number), fromSync: false } }]]),
            );
        });

        it("expires cached property immediately on startup if no metadata timestamp exists", async () => {
            delete client.store.getUserProfileWithMetadata;
            const storedProfile = { test_key: "legacy_stale" };
            vi.mocked(client.store.getUserProfile).mockResolvedValue(storedProfile);

            const freshProfile = { test_key: "fresh_foo" };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: freshProfile,
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("fresh_foo");
            expect(httpLookups).toHaveLength(0);
        });

        it("refetches property from server once TTL elapses", async () => {
            httpLookups = [];
            const storedProfile = { test_key: "stale_foo" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: storedProfile,
                metadata: { test_key: { timestamp: Date.now(), fromSync: false } },
            });

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("stale_foo");
            expect(httpLookups).toHaveLength(0);

            vi.advanceTimersByTime(EXTENDED_PROFILE_CACHE_TTL_MS + 1000);

            const freshProfile = { test_key: "fresh_foo" };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: freshProfile,
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key")).resolves.toEqual("fresh_foo");
            expect(httpLookups).toHaveLength(0);
        });

        it("ignores TTL for profile fields received from sync when sync is enabled for the field", async () => {
            httpLookups = [];
            (client as any).clientOpts = { unstableMSC4429SyncUserProfileFields: ["synced_key"] };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: { synced_key: "synced_val" },
                metadata: { synced_key: { timestamp: Date.now() - 24 * 3600 * 1000, fromSync: true } },
            });

            await expect(client.getExtendedProfileProperty(userId, "synced_key")).resolves.toEqual("synced_val");
            expect(httpLookups).toHaveLength(0);
        });

        it("ignores TTL for profile fields configured via custom sync filter", async () => {
            httpLookups = [];
            const filter = new Filter(userId);
            filter.setUnstableMSC4429SyncUserProfiles(["synced_key"], false);
            (client as any).clientOpts = { filter };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: { synced_key: "synced_val" },
                metadata: { synced_key: { timestamp: Date.now() - 24 * 3600 * 1000, fromSync: true } },
            });

            await expect(client.getExtendedProfileProperty(userId, "synced_key")).resolves.toEqual("synced_val");
            expect(httpLookups).toHaveLength(0);
        });

        it("expires previously synced fields past TTL if sync for that field is not enabled", async () => {
            (client as any).clientOpts = { unstableMSC4429SyncUserProfileFields: ["other_key"] };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: { synced_key: "stale_synced" },
                metadata: {
                    synced_key: { timestamp: Date.now() - EXTENDED_PROFILE_CACHE_TTL_MS - 1000, fromSync: true },
                },
            });
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/synced_key",
                    data: { synced_key: "fresh_val" },
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "synced_key")).resolves.toEqual("fresh_val");
            expect(httpLookups).toHaveLength(0);
        });

        it("still expires fetched entries past TTL even if sync is enabled for that field", async () => {
            (client as any).clientOpts = { unstableMSC4429SyncUserProfileFields: ["synced_key"] };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: { synced_key: "stale_fetched" },
                metadata: {
                    synced_key: { timestamp: Date.now() - EXTENDED_PROFILE_CACHE_TTL_MS - 1000, fromSync: false },
                },
            });
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/synced_key",
                    data: { synced_key: "fresh_val" },
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "synced_key")).resolves.toEqual("fresh_val");
            expect(httpLookups).toHaveLength(0);
        });

        it("forces refetch when maxAgeMs is 0 even for synced fields", async () => {
            (client as any).clientOpts = { unstableMSC4429SyncUserProfileFields: ["test_key"] };
            const cachedProfile = { test_key: "cached_foo" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: cachedProfile,
                metadata: { test_key: { timestamp: Date.now(), fromSync: true } },
            });
            const freshProfile = { test_key: "fresh_foo" };
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    data: freshProfile,
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key", 0)).resolves.toEqual("fresh_foo");
            expect(httpLookups).toHaveLength(0);
        });

        it("cleans up cached property and metadata when server returns 404 M_NOT_FOUND", async () => {
            const storedProfile = {
                other_key: "bar",
                test_key: "old_val",
            };
            const storedMetadata = {
                other_key: { timestamp: 100, fromSync: true },
                test_key: { timestamp: 100, fromSync: false },
            };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: storedProfile,
                metadata: storedMetadata,
            });
            httpLookups = [
                {
                    method: "GET",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(userId) + "/test_key",
                    error: { errcode: "M_NOT_FOUND", httpStatus: 404 },
                },
            ];

            await expect(client.getExtendedProfileProperty(userId, "test_key", 0)).resolves.toBeUndefined();
            expect(httpLookups).toHaveLength(0);
            expect(client.store.storeUserProfiles).toHaveBeenCalledWith(
                new Map([[userId, { other_key: "bar" }]]),
                new Map([[userId, { other_key: { timestamp: 100, fromSync: true } }]]),
            );
        });

        it("does not interfere if profile contains a _profile_timestamps property", async () => {
            const storedProfile = { _profile_timestamps: "user_value" };
            vi.mocked(client.store.getUserProfileWithMetadata!).mockResolvedValue({
                profile: storedProfile,
                metadata: { _profile_timestamps: { timestamp: Date.now(), fromSync: false } },
            });

            await expect(client.getExtendedProfileProperty(userId, "_profile_timestamps")).resolves.toEqual(
                "user_value",
            );
        });

        it("can set a property in our extended profile", async () => {
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(client.credentials.userId!) + "/test_key",
                    expectBody: {
                        test_key: "foo",
                    },
                },
            ];
            await expect(client.setExtendedProfileProperty("test_key", "foo")).resolves.toEqual(undefined);
            expect(httpLookups).toHaveLength(0);
        });

        it("can delete a property in our extended profile", async () => {
            httpLookups = [
                {
                    method: "DELETE",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(client.credentials.userId!) + "/test_key",
                },
            ];
            await expect(client.deleteExtendedProfileProperty("test_key")).resolves.toEqual(undefined);
            expect(httpLookups).toHaveLength(0);
        });

        it("can patch our extended profile", async () => {
            const testProfile = {
                test_key: "foo",
            };
            const patchedProfile = {
                existing: "key",
                test_key: "foo",
            };
            httpLookups = [
                {
                    method: "PATCH",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(client.credentials.userId!),
                    data: patchedProfile,
                    expectBody: testProfile,
                },
            ];
            await expect(client.patchExtendedProfile(testProfile)).resolves.toEqual(patchedProfile);
        });

        it("can replace our extended profile", async () => {
            const testProfile = {
                test_key: "foo",
            };
            httpLookups = [
                {
                    method: "PUT",
                    prefix: unstableMSC4133Prefix,
                    path: "/profile/" + encodeURIComponent(client.credentials.userId!),
                    data: testProfile,
                    expectBody: testProfile,
                },
            ];
            await expect(client.setExtendedProfile(testProfile)).resolves.toEqual(undefined);
        });
    });

    it("should create (unstable) file trees", async () => {
        const userId = "@test:example.org";
        const roomId = "!room:example.org";
        const roomName = "Test Tree";
        const mockRoom = {} as unknown as Room;
        const fn = vi.fn().mockImplementation((opts) => {
            expect(opts).toMatchObject({
                name: roomName,
                preset: Preset.PrivateChat,
                power_level_content_override: {
                    ...DEFAULT_TREE_POWER_LEVELS_TEMPLATE,
                    users: {
                        [userId]: 100,
                    },
                },
                creation_content: {
                    [RoomCreateTypeField]: RoomType.Space,
                },
                initial_state: [
                    {
                        // We use `unstable` to ensure that the code is actually using the right identifier
                        type: UNSTABLE_MSC3088_PURPOSE.unstable,
                        state_key: UNSTABLE_MSC3089_TREE_SUBTYPE.unstable,
                        content: {
                            [UNSTABLE_MSC3088_ENABLED.unstable!]: true,
                        },
                    },
                    {
                        type: EventType.RoomEncryption,
                        state_key: "",
                        content: {
                            algorithm: "m.megolm.v1.aes-sha2",
                        },
                    },
                ],
            });
            return { room_id: roomId };
        });
        client.getUserId = () => userId;
        client.createRoom = fn;
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return mockRoom;
        };
        const tree = await client.unstableCreateFileTree(roomName);
        expect(tree).toBeDefined();
        expect(tree.roomId).toEqual(roomId);
        expect(tree.room).toBe(mockRoom);
        expect(fn.mock.calls.length).toBe(1);
    });

    it("should get (unstable) file trees with valid state", async () => {
        const roomId = "!room:example.org";
        const mockRoom = {
            getMyMembership: () => KnownMembership.Join,
            currentState: {
                getStateEvents: (eventType, stateKey) => {
                    if (eventType === EventType.RoomCreate) {
                        expect(stateKey).toEqual("");
                        return new MatrixEvent({
                            content: {
                                [RoomCreateTypeField]: RoomType.Space,
                            },
                        });
                    } else if (eventType === UNSTABLE_MSC3088_PURPOSE.unstable) {
                        // We use `unstable` to ensure that the code is actually using the right identifier
                        expect(stateKey).toEqual(UNSTABLE_MSC3089_TREE_SUBTYPE.unstable);
                        return new MatrixEvent({
                            content: {
                                [UNSTABLE_MSC3088_ENABLED.unstable!]: true,
                            },
                        });
                    } else {
                        throw new Error("Unexpected event type or state key");
                    }
                },
            } as Room["currentState"],
        } as unknown as Room;
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return mockRoom;
        };
        const tree = client.unstableGetFileTreeSpace(roomId);
        expect(tree).toBeDefined();
        expect(tree!.roomId).toEqual(roomId);
        expect(tree!.room).toBe(mockRoom);
    });

    it("should not get (unstable) file trees if not joined", async () => {
        const roomId = "!room:example.org";
        const mockRoom = {
            getMyMembership: () => KnownMembership.Leave, // "not join"
        } as unknown as Room;
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return mockRoom;
        };
        const tree = client.unstableGetFileTreeSpace(roomId);
        expect(tree).toBeFalsy();
    });

    it("should not get (unstable) file trees for unknown rooms", async () => {
        const roomId = "!room:example.org";
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return null; // imply unknown
        };
        const tree = client.unstableGetFileTreeSpace(roomId);
        expect(tree).toBeFalsy();
    });

    it("should not get (unstable) file trees with invalid create contents", async () => {
        const roomId = "!room:example.org";
        const mockRoom = {
            getMyMembership: () => KnownMembership.Join,
            currentState: {
                getStateEvents: (eventType, stateKey) => {
                    if (eventType === EventType.RoomCreate) {
                        expect(stateKey).toEqual("");
                        return new MatrixEvent({
                            content: {
                                [RoomCreateTypeField]: "org.example.not_space",
                            },
                        });
                    } else if (eventType === UNSTABLE_MSC3088_PURPOSE.unstable) {
                        // We use `unstable` to ensure that the code is actually using the right identifier
                        expect(stateKey).toEqual(UNSTABLE_MSC3089_TREE_SUBTYPE.unstable);
                        return new MatrixEvent({
                            content: {
                                [UNSTABLE_MSC3088_ENABLED.unstable!]: true,
                            },
                        });
                    } else {
                        throw new Error("Unexpected event type or state key");
                    }
                },
            } as Room["currentState"],
        } as unknown as Room;
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return mockRoom;
        };
        const tree = client.unstableGetFileTreeSpace(roomId);
        expect(tree).toBeFalsy();
    });

    it("should not get (unstable) file trees with invalid purpose/subtype contents", async () => {
        const roomId = "!room:example.org";
        const mockRoom = {
            getMyMembership: () => KnownMembership.Join,
            currentState: {
                getStateEvents: (eventType, stateKey) => {
                    if (eventType === EventType.RoomCreate) {
                        expect(stateKey).toEqual("");
                        return new MatrixEvent({
                            content: {
                                [RoomCreateTypeField]: RoomType.Space,
                            },
                        });
                    } else if (eventType === UNSTABLE_MSC3088_PURPOSE.unstable) {
                        expect(stateKey).toEqual(UNSTABLE_MSC3089_TREE_SUBTYPE.unstable);
                        return new MatrixEvent({
                            content: {
                                [UNSTABLE_MSC3088_ENABLED.unstable!]: false,
                            },
                        });
                    } else {
                        throw new Error("Unexpected event type or state key");
                    }
                },
            } as Room["currentState"],
        } as unknown as Room;
        client.getRoom = (getRoomId) => {
            expect(getRoomId).toEqual(roomId);
            return mockRoom;
        };
        const tree = client.unstableGetFileTreeSpace(roomId);
        expect(tree).toBeFalsy();
    });

    it("should not POST /filter if a matching filter already exists", async function () {
        httpLookups = [PUSH_RULES_RESPONSE, RTC_TRANSPORT_RESPONSE, SYNC_RESPONSE];
        const filterId = "ehfewf";
        vi.mocked(store.getFilterIdByName).mockReturnValue(filterId);
        const filter = new Filter("0", filterId);
        filter.setDefinition({ room: { timeline: { limit: 8 } } });
        vi.mocked(store.getFilter).mockReturnValue(filter);
        const syncPromise = new Promise<void>((resolve, reject) => {
            client.on(ClientEvent.Sync, function syncListener(state) {
                if (state === "SYNCING") {
                    expect(httpLookups.length).toEqual(0);
                    client.removeListener(ClientEvent.Sync, syncListener);
                    resolve();
                } else if (state === "ERROR") {
                    reject(new Error("sync error"));
                }
            });
        });
        await client.startClient({ filter });
        await syncPromise;
    });

    describe("getSyncState", function () {
        it("should return null if the client isn't started", function () {
            expect(client.getSyncState()).toBe(null);
        });

        it("should return the same sync state as emitted sync events", async function () {
            const syncingPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, function syncListener(state) {
                    expect(state).toEqual(client.getSyncState());
                    if (state === "SYNCING") {
                        client.removeListener(ClientEvent.Sync, syncListener);
                        resolve();
                    }
                });
            });
            await client.startClient();
            await syncingPromise;
        });
    });

    describe("getOrCreateFilter", function () {
        // eslint-disable-next-line @vitest/expect-expect
        it("should POST createFilter if no id is present in localStorage", function () {});
        // eslint-disable-next-line @vitest/expect-expect
        it("should use an existing filter if id is present in localStorage", function () {});
        it("should handle localStorage filterId missing from the server", async () => {
            function getFilterName(userId: string, suffix?: string) {
                // scope this on the user ID because people may login on many accounts
                // and they all need to be stored!
                return "FILTER_SYNC_" + userId + (suffix ? "_" + suffix : "");
            }
            const invalidFilterId = "invalidF1lt3r";
            httpLookups = [];
            httpLookups.push({
                method: "GET",
                path: FILTER_PATH + "/" + invalidFilterId,
                error: {
                    errcode: "M_UNKNOWN",
                    name: "M_UNKNOWN",
                    message: "No row found",
                    data: { errcode: "M_UNKNOWN", error: "No row found" },
                    httpStatus: 404,
                },
            });
            httpLookups.push(FILTER_RESPONSE);
            vi.mocked(store.getFilterIdByName).mockReturnValue(invalidFilterId);

            const filterName = getFilterName(client.credentials.userId!);
            client.store.setFilterIdByName(filterName, invalidFilterId);
            const filter = new Filter(client.credentials.userId);

            const filterId = await client.getOrCreateFilter(filterName, filter);
            expect(filterId).toEqual(!Array.isArray(FILTER_RESPONSE.data) && FILTER_RESPONSE.data?.filter_id);
        });
    });

    describe("retryImmediately", function () {
        it("should return false if there is no request waiting", async function () {
            httpLookups = [];
            await client.startClient();
            expect(client.retryImmediately()).toBe(false);
        });

        it("should work on /filter", async () => {
            httpLookups = [];
            httpLookups.push(PUSH_RULES_RESPONSE);
            httpLookups.push({
                method: "POST",
                path: FILTER_PATH,
                error: { errcode: "NOPE_NOPE_NOPE" },
            });
            httpLookups.push(FILTER_RESPONSE);
            httpLookups.push(SYNC_RESPONSE);

            const wasPreparedPromise = new Promise((resolve) => {
                client.on(ClientEvent.Sync, function syncListener(state) {
                    if (state === "ERROR" && httpLookups.length > 0) {
                        expect(httpLookups.length).toEqual(2);
                        expect(client.retryImmediately()).toBe(true);
                        vi.advanceTimersByTime(1);
                    } else if (state === "PREPARED" && httpLookups.length === 0) {
                        client.removeListener(ClientEvent.Sync, syncListener);
                        resolve(null);
                    } else {
                        // unexpected state transition!
                        expect(state).toEqual(null);
                    }
                });
            });
            await client.startClient();
            await wasPreparedPromise;
        });

        it("should work on /sync", async () => {
            httpLookups.push(RTC_TRANSPORT_RESPONSE);
            httpLookups.push({
                method: "GET",
                path: "/sync",
                error: { errcode: "NOPE_NOPE_NOPE" },
            });
            httpLookups.push({
                method: "GET",
                path: "/sync",
                data: SYNC_DATA,
            });

            const isSyncingPromise = new Promise((resolve) => {
                client.on(ClientEvent.Sync, function syncListener(state) {
                    if (state === "ERROR" && httpLookups.length > 0) {
                        expect(httpLookups.length).toEqual(1);
                        expect(client.retryImmediately()).toBe(true);
                        vi.advanceTimersByTime(1);
                    } else if (state === "RECONNECTING" && httpLookups.length > 0) {
                        vi.advanceTimersByTime(10000);
                    } else if (state === "SYNCING" && httpLookups.length === 0) {
                        client.removeListener(ClientEvent.Sync, syncListener);
                        resolve(null);
                    }
                });
            });
            await client.startClient();
            await isSyncingPromise;
        });

        it("should work on /pushrules", async () => {
            httpLookups = [];
            httpLookups.push({
                method: "GET",
                path: "/pushrules/",
                error: { errcode: "NOPE_NOPE_NOPE" },
            });
            httpLookups.push(RTC_TRANSPORT_RESPONSE);
            httpLookups.push(PUSH_RULES_RESPONSE);
            httpLookups.push(FILTER_RESPONSE);
            httpLookups.push(SYNC_RESPONSE);

            const wasPreparedPromise = new Promise((resolve) => {
                client.on(ClientEvent.Sync, function syncListener(state) {
                    if (state === "ERROR" && httpLookups.length > 0) {
                        // RTC discovery may still be waiting for the /versions support check.
                        expect(httpLookups.filter((lookup) => lookup !== RTC_TRANSPORT_RESPONSE)).toHaveLength(3);
                        expect(client.retryImmediately()).toBe(true);
                        vi.advanceTimersByTime(1);
                    } else if (state === "PREPARED" && httpLookups.length === 0) {
                        client.removeListener(ClientEvent.Sync, syncListener);
                        resolve(null);
                    } else {
                        // unexpected state transition!
                        expect(state).toEqual(null);
                    }
                });
            });
            await client.startClient();
            await wasPreparedPromise;
        });
    });

    describe("emitted sync events", function () {
        function syncChecker(expectedStates: [string, string | null][], done: () => void) {
            return function syncListener(state: SyncState, old: SyncState | null) {
                const expected = expectedStates.shift();
                logger.log("'sync' curr=%s old=%s EXPECT=%s", state, old, expected);
                if (!expected) {
                    done();
                    return;
                }
                expect(state).toEqual(expected[0]);
                expect(old).toEqual(expected[1]);
                if (expectedStates.length === 0) {
                    client.removeListener(ClientEvent.Sync, syncListener);
                    done();
                }
                // standard retry time is 5 to 10 seconds
                vi.advanceTimersByTime(10000);
            };
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("should transition null -> PREPARED after the first /sync", async () => {
            const expectedStates: [string, string | null][] = [];
            expectedStates.push(["PREPARED", null]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should transition null -> ERROR after a failed /filter", async () => {
            const expectedStates: [string, string | null][] = [];
            httpLookups = [];
            httpLookups.push(PUSH_RULES_RESPONSE);
            httpLookups.push(RTC_TRANSPORT_RESPONSE);
            httpLookups.push({
                method: "POST",
                path: FILTER_PATH,
                error: { errcode: "NOPE_NOPE_NOPE" },
            });
            expectedStates.push(["ERROR", null]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        // Disabled because now `startClient` makes a legit call to `/versions`
        // And those tests are really unhappy about it... Not possible to figure
        // out what a good resolution would look like
        it.skip("should transition ERROR -> CATCHUP after /sync if prev failed", async () => {
            const expectedStates: [string, string | null][] = [];
            acceptKeepalives = false;
            httpLookups = [];
            httpLookups.push(PUSH_RULES_RESPONSE);
            httpLookups.push(FILTER_RESPONSE);
            httpLookups.push({
                method: "GET",
                path: "/sync",
                error: { errcode: "NOPE_NOPE_NOPE" },
            });
            httpLookups.push({
                method: "GET",
                path: KEEP_ALIVE_PATH,
                error: { errcode: "KEEPALIVE_FAIL" },
            });
            httpLookups.push({
                method: "GET",
                path: KEEP_ALIVE_PATH,
                data: {},
            });
            httpLookups.push({
                method: "GET",
                path: "/sync",
                data: SYNC_DATA,
            });

            expectedStates.push(["RECONNECTING", null]);
            expectedStates.push(["ERROR", "RECONNECTING"]);
            expectedStates.push(["CATCHUP", "ERROR"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should transition PREPARED -> SYNCING after /sync", async () => {
            const expectedStates: [string, string | null][] = [];
            expectedStates.push(["PREPARED", null]);
            expectedStates.push(["SYNCING", "PREPARED"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        it.skip("should transition SYNCING -> ERROR after a failed /sync", async () => {
            acceptKeepalives = false;
            const expectedStates: [string, string | null][] = [];
            httpLookups.push({
                method: "GET",
                path: "/sync",
                error: { errcode: "NONONONONO" },
            });
            httpLookups.push({
                method: "GET",
                path: KEEP_ALIVE_PATH,
                error: { errcode: "KEEPALIVE_FAIL" },
            });

            expectedStates.push(["PREPARED", null]);
            expectedStates.push(["SYNCING", "PREPARED"]);
            expectedStates.push(["RECONNECTING", "SYNCING"]);
            expectedStates.push(["ERROR", "RECONNECTING"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        it.skip("should transition ERROR -> SYNCING after /sync if prev failed", async () => {
            const expectedStates: [string, string | null][] = [];
            httpLookups.push({
                method: "GET",
                path: "/sync",
                error: { errcode: "NONONONONO" },
            });
            httpLookups.push(SYNC_RESPONSE);

            expectedStates.push(["PREPARED", null]);
            expectedStates.push(["SYNCING", "PREPARED"]);
            expectedStates.push(["ERROR", "SYNCING"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should transition SYNCING -> SYNCING on subsequent /sync successes", async () => {
            const expectedStates: [string, string | null][] = [];
            httpLookups.push(SYNC_RESPONSE);
            httpLookups.push(SYNC_RESPONSE);

            expectedStates.push(["PREPARED", null]);
            expectedStates.push(["SYNCING", "PREPARED"]);
            expectedStates.push(["SYNCING", "SYNCING"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });

        it.skip("should transition ERROR -> ERROR if keepalive keeps failing", async () => {
            acceptKeepalives = false;
            const expectedStates: [string, string | null][] = [];
            httpLookups.push({
                method: "GET",
                path: "/sync",
                error: { errcode: "NONONONONO" },
            });
            httpLookups.push({
                method: "GET",
                path: KEEP_ALIVE_PATH,
                error: { errcode: "KEEPALIVE_FAIL" },
            });
            httpLookups.push({
                method: "GET",
                path: KEEP_ALIVE_PATH,
                error: { errcode: "KEEPALIVE_FAIL" },
            });

            expectedStates.push(["PREPARED", null]);
            expectedStates.push(["SYNCING", "PREPARED"]);
            expectedStates.push(["RECONNECTING", "SYNCING"]);
            expectedStates.push(["ERROR", "RECONNECTING"]);
            expectedStates.push(["ERROR", "ERROR"]);
            const didSyncPromise = new Promise<void>((resolve) => {
                client.on(ClientEvent.Sync, syncChecker(expectedStates, resolve));
            });
            await client.startClient();
            await didSyncPromise;
        });
    });

    describe("inviteByEmail", function () {
        const roomId = "!foo:bar";

        it("should send an invite HTTP POST", function () {
            httpLookups = [
                {
                    method: "POST",
                    path: "/rooms/!foo%3Abar/invite",
                    data: {},
                    expectBody: {
                        id_server: identityServerDomain,
                        medium: "email",
                        address: "alice@gmail.com",
                    },
                },
            ];
            client.inviteByEmail(roomId, "alice@gmail.com");
            expect(httpLookups.length).toEqual(0);
        });
    });

    describe("guest rooms", function () {
        it("should only do /sync calls (without filter/pushrules)", async function () {
            httpLookups = []; // no /pushrules or /filter
            httpLookups.push({
                method: "GET",
                path: "/sync",
                data: SYNC_DATA,
            });
            client.setGuest(true);
            await client.startClient();
            expect(httpLookups.length).toBe(0);
        });

        it.skip("should be able to peek into a room using peekInRoom", function () {});
    });

    describe("getPresence", function () {
        it("should send a presence HTTP GET", function () {
            httpLookups = [
                {
                    method: "GET",
                    path: `/presence/${encodeURIComponent(userId)}/status`,
                    data: {
                        presence: "unavailable",
                        last_active_ago: 420845,
                    },
                },
            ];
            client.getPresence(userId);
            expect(httpLookups.length).toEqual(0);
        });
    });

    describe("redactEvent", () => {
        const roomId = "!room:example.org";
        let mockRoom: Room;

        beforeEach(() => {
            mockRoom = {
                getMyMembership: () => KnownMembership.Join,
                currentState: {
                    getStateEvents: (eventType, stateKey) => {
                        if (eventType === EventType.RoomEncryption) {
                            expect(stateKey).toEqual("");
                            return new MatrixEvent({ content: {} });
                        } else {
                            throw new Error("Unexpected event type or state key");
                        }
                    },
                } as Room["currentState"],
                getThread: vi.fn(),
                addPendingEvent: vi.fn(),
                updatePendingEvent: vi.fn(),
                reEmitter: {
                    reEmit: vi.fn(),
                },
            } as unknown as Room;

            client.getRoom = (getRoomId) => {
                expect(getRoomId).toEqual(roomId);
                return mockRoom;
            };
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("overload without threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${txnId}`,
                    data: { event_id: eventId },
                },
            ];

            await client.redactEvent(roomId, eventId, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("overload with null threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${txnId}`,
                    data: { event_id: eventId },
                },
            ];

            await client.redactEvent(roomId, null, eventId, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("overload with threadId works", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${txnId}`,
                    data: { event_id: eventId },
                },
            ];

            await client.redactEvent(roomId, "$threadId:server", eventId, txnId);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("does not get wrongly encrypted", async () => {
            const eventId = "$eventId:example.org";
            const txnId = client.makeTxnId();
            const reason = "This is the redaction reason";
            httpLookups = [
                {
                    method: "PUT",
                    path: `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${txnId}`,
                    expectBody: { reason }, // NOT ENCRYPTED
                    data: { event_id: eventId },
                },
            ];

            await client.redactEvent(roomId, eventId, txnId, { reason });
        });

        describe("when calling with 'with_rel_types'", () => {
            const eventId = "$event42:example.org";

            it("should raise an error if the server has no support for relation based redactions", async () => {
                // load supported features
                await client.getVersions();

                const txnId = client.makeTxnId();

                expect(() => {
                    client.redactEvent(roomId, eventId, txnId, {
                        with_rel_types: [RelationType.Reference],
                    });
                }).toThrow(
                    new Error(
                        "Server does not support relation based redactions " +
                            `roomId ${roomId} eventId ${eventId} txnId: ${txnId} threadId null`,
                    ),
                );
            });

            // eslint-disable-next-line @vitest/expect-expect
            it("and the server has unstable support for relation based redactions, it should send 'org.matrix.msc3912.with_relations' in the request body", async () => {
                unstableFeatures["org.matrix.msc3912"] = true;
                // load supported features
                await client.getVersions();

                const txnId = client.makeTxnId();

                httpLookups = [
                    {
                        method: "PUT",
                        path:
                            `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}` +
                            `/${encodeURIComponent(txnId)}`,
                        expectBody: {
                            reason: "redaction test",
                            ["org.matrix.msc3912.with_relations"]: ["m.reference"],
                        },
                        data: { event_id: eventId },
                    },
                ];

                await client.redactEvent(roomId, eventId, txnId, {
                    reason: "redaction test",
                    with_rel_types: [RelationType.Reference],
                });
            });
        });
    });

    describe("cancelPendingEvent", () => {
        const roomId = "!room:server";
        const txnId = "m12345";

        const mockRoom = {
            getMyMembership: () => KnownMembership.Join,
            updatePendingEvent: (event: MatrixEvent, status: EventStatus) => event.setStatus(status),
            hasEncryptionStateEvent: vi.fn().mockReturnValue(true),
            getPendingAssociations: () => [],
        } as unknown as Room;

        let mockCrypto: Mocked<CryptoBackend>;

        let event: MatrixEvent;
        beforeEach(async () => {
            event = new MatrixEvent({
                event_id: "~" + roomId + ":" + txnId,
                sender: client.credentials.userId!,
                room_id: roomId,
                origin_server_ts: new Date().getTime(),
            });
            event.setTxnId(txnId);

            client.getRoom = (getRoomId) => {
                expect(getRoomId).toEqual(roomId);
                return mockRoom;
            };
            mockCrypto = {
                isEncryptionEnabledInRoom: vi.fn().mockResolvedValue(true),
                encryptEvent: vi.fn(),
                stop: vi.fn(),
            } as unknown as Mocked<CryptoBackend>;
            client["cryptoBackend"] = mockCrypto;
        });

        function assertCancelled() {
            expect(event.status).toBe(EventStatus.CANCELLED);
            expect(client.scheduler?.removeEventFromQueue(event)).toBeFalsy();
            expect(httpLookups.filter((h) => h.path.includes("/send/")).length).toBe(0);
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("should cancel an event which is queued", () => {
            event.setStatus(EventStatus.QUEUED);
            client.scheduler?.queueEvent(event);
            client.cancelPendingEvent(event);
            assertCancelled();
        });

        it("should cancel an event which is encrypting", async () => {
            const encryptEventResolvers = Promise.withResolvers<void>();
            mockCrypto.encryptEvent.mockReturnValue(encryptEventResolvers.promise);

            const statusPromise = testUtils.emitPromise(event, "Event.status");
            // @ts-ignore protected method access
            const encryptAndSendPromise = client.encryptAndSendEvent(mockRoom, event);
            await statusPromise;
            expect(event.status).toBe(EventStatus.ENCRYPTING);
            client.cancelPendingEvent(event);
            assertCancelled();

            // now let the encryption complete, and check that the message is not sent.
            encryptEventResolvers.resolve();
            await encryptAndSendPromise;
            assertCancelled();
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should cancel an event which is not sent", () => {
            event.setStatus(EventStatus.NOT_SENT);
            client.cancelPendingEvent(event);
            assertCancelled();
        });

        it("should error when given any other event status", () => {
            event.setStatus(EventStatus.SENDING);
            expect(() => client.cancelPendingEvent(event)).toThrow("cannot cancel an event with status sending");
            expect(event.status).toBe(EventStatus.SENDING);
        });
    });

    describe("threads", () => {
        it.each([
            { startOpts: {}, hasThreadSupport: false },
            { startOpts: { threadSupport: true }, hasThreadSupport: true },
            { startOpts: { threadSupport: false }, hasThreadSupport: false },
        ])("enabled thread support for the SDK instance", async ({ startOpts, hasThreadSupport }) => {
            await client.startClient(startOpts);
            expect(client.supportsThreads()).toBe(hasThreadSupport);
        });

        it("partitions root events to room timeline and thread timeline", () => {
            const supportsThreads = client.supportsThreads;
            client.supportsThreads = () => true;
            const room = new Room("!room1:matrix.org", client, userId);

            const rootEvent = new MatrixEvent({
                content: {},
                origin_server_ts: 1,
                room_id: "!room1:matrix.org",
                sender: "@alice:matrix.org",
                type: "m.room.message",
                unsigned: {
                    "m.relations": {
                        "m.thread": {
                            latest_event: {},
                            count: 33,
                            current_user_participated: false,
                        },
                    },
                },
                event_id: "$ev1",
            });

            expect(rootEvent.isThreadRoot).toBe(true);

            const [roomEvents, threadEvents] = room.partitionThreadedEvents([rootEvent]);
            expect(roomEvents).toHaveLength(1);
            expect(threadEvents).toHaveLength(1);

            // Restore method
            client.supportsThreads = supportsThreads;
        });
    });

    describe("read-markers and read-receipts", () => {
        it("setRoomReadMarkers", () => {
            client.setRoomReadMarkersHttpRequest = vi.fn();
            const room = {
                hasPendingEvent: vi.fn().mockReturnValue(false),
                addLocalEchoReceipt: vi.fn(),
            } as unknown as Room;
            const rrEvent = new MatrixEvent({ event_id: "read_event_id" });
            const rpEvent = new MatrixEvent({ event_id: "read_private_event_id" });
            client.getRoom = () => room;

            client.setRoomReadMarkers("room_id", "read_marker_event_id", rrEvent, rpEvent);

            expect(client.setRoomReadMarkersHttpRequest).toHaveBeenCalledWith(
                "room_id",
                "read_marker_event_id",
                "read_event_id",
                "read_private_event_id",
            );
            expect(room.addLocalEchoReceipt).toHaveBeenCalledTimes(2);
            expect(room.addLocalEchoReceipt).toHaveBeenNthCalledWith(
                1,
                client.credentials.userId,
                rrEvent,
                ReceiptType.Read,
            );
            expect(room.addLocalEchoReceipt).toHaveBeenNthCalledWith(
                2,
                client.credentials.userId,
                rpEvent,
                ReceiptType.ReadPrivate,
            );
        });
    });

    describe("beacons", () => {
        const roomId = "!room:server.org";
        const content = makeBeaconInfoContent(100, true);

        beforeEach(() => {
            vi.mocked(client.http.authedRequest).mockClear().mockResolvedValue({});
        });

        it("creates new beacon info", async () => {
            await client.unstable_createLiveBeacon(roomId, content);

            // event type combined
            const expectedEventType = M_BEACON_INFO.name;
            const [method, path, queryParams, requestContent] = vi.mocked(client.http.authedRequest).mock.calls[0];
            expect(method).toBe("PUT");
            expect(path).toEqual(
                `/rooms/${encodeURIComponent(roomId)}/state/` +
                    `${encodeURIComponent(expectedEventType)}/${encodeURIComponent(userId)}`,
            );
            expect(queryParams).toBeFalsy();
            expect(requestContent).toEqual(content);
        });

        it("updates beacon info with specific event type", async () => {
            await client.unstable_setLiveBeacon(roomId, content);

            // event type combined
            const [, path, , requestContent] = vi.mocked(client.http.authedRequest).mock.calls[0];
            expect(path).toEqual(
                `/rooms/${encodeURIComponent(roomId)}/state/` +
                    `${encodeURIComponent(M_BEACON_INFO.name)}/${encodeURIComponent(userId)}`,
            );
            expect(requestContent).toEqual(content);
        });

        describe("processBeaconEvents()", () => {
            it("does nothing when events is falsy", () => {
                const room = new Room(roomId, client, userId);
                const roomStateProcessSpy = vi.spyOn(room.currentState, "processBeaconEvents");

                client.processBeaconEvents(room, undefined);
                expect(roomStateProcessSpy).not.toHaveBeenCalled();
            });

            it("does nothing when events is of length 0", () => {
                const room = new Room(roomId, client, userId);
                const roomStateProcessSpy = vi.spyOn(room.currentState, "processBeaconEvents");

                client.processBeaconEvents(room, []);
                expect(roomStateProcessSpy).not.toHaveBeenCalled();
            });

            it("calls room states processBeaconEvents with events", () => {
                const room = new Room(roomId, client, userId);
                const roomStateProcessSpy = vi.spyOn(room.currentState, "processBeaconEvents");

                const messageEvent = testUtils.mkMessage({ room: roomId, user: userId, event: true });
                const beaconEvent = makeBeaconEvent(userId);

                client.processBeaconEvents(room, [messageEvent, beaconEvent]);
                expect(roomStateProcessSpy).toHaveBeenCalledWith([messageEvent, beaconEvent], client);
            });
        });
    });

    describe("setRoomTopic", () => {
        const roomId = "!foofoofoofoofoofoo:matrix.org";
        const createSendStateEventMock = (topic: string, htmlTopic?: string) => {
            return vi.fn().mockImplementation((roomId: string, eventType: string, content: any, stateKey: string) => {
                expect(roomId).toEqual(roomId);
                expect(eventType).toEqual(EventType.RoomTopic);
                expect(content).toMatchObject(ContentHelpers.makeTopicContent(topic, htmlTopic));
                expect(stateKey).toBeUndefined();
                return Promise.resolve();
            });
        };

        it("is called with plain text topic and sends state event", async () => {
            const sendStateEvent = createSendStateEventMock("pizza");
            client.sendStateEvent = sendStateEvent;
            await client.setRoomTopic(roomId, "pizza");
            expect(sendStateEvent).toHaveBeenCalledTimes(1);
        });

        it("is called with plain text topic and callback and sends state event", async () => {
            const sendStateEvent = createSendStateEventMock("pizza");
            client.sendStateEvent = sendStateEvent;
            await client.setRoomTopic(roomId, "pizza");
            expect(sendStateEvent).toHaveBeenCalledTimes(1);
        });

        it("is called with plain text and HTML topic and sends state event", async () => {
            const sendStateEvent = createSendStateEventMock("pizza", "<b>pizza</b>");
            client.sendStateEvent = sendStateEvent;
            await client.setRoomTopic(roomId, "pizza", "<b>pizza</b>");
            expect(sendStateEvent).toHaveBeenCalledTimes(1);
        });
    });

    describe("setPassword", () => {
        const auth = { session: "abcdef", type: "foo" };
        const newPassword = "newpassword";

        const passwordTest = (expectedRequestContent: any) => {
            const [method, path, queryParams, requestContent] = vi.mocked(client.http.authedRequest).mock.calls[0];
            expect(method).toBe("POST");
            expect(path).toEqual("/account/password");
            expect(queryParams).toBeFalsy();
            expect(requestContent).toEqual(expectedRequestContent);
        };

        beforeEach(() => {
            vi.mocked(client.http.authedRequest).mockClear().mockResolvedValue({});
        });

        it("no logout_devices specified", async () => {
            await client.setPassword(auth, newPassword);
            passwordTest({ auth, new_password: newPassword });
        });

        it("no logout_devices specified + callback", async () => {
            await client.setPassword(auth, newPassword);
            passwordTest({ auth, new_password: newPassword });
        });

        it("overload logoutDevices=true", async () => {
            await client.setPassword(auth, newPassword, true);
            passwordTest({ auth, new_password: newPassword, logout_devices: true });
        });

        it("overload logoutDevices=true + callback", async () => {
            await client.setPassword(auth, newPassword, true);
            passwordTest({ auth, new_password: newPassword, logout_devices: true });
        });

        it("overload logoutDevices=false", async () => {
            await client.setPassword(auth, newPassword, false);
            passwordTest({ auth, new_password: newPassword, logout_devices: false });
        });

        it("overload logoutDevices=false + callback", async () => {
            await client.setPassword(auth, newPassword, false);
            passwordTest({ auth, new_password: newPassword, logout_devices: false });
        });
    });

    describe("getLocalAliases", () => {
        it("should call the right endpoint", async () => {
            const response = {
                aliases: ["#woop:example.org", "#another:example.org"],
            };
            vi.mocked(client.http.authedRequest).mockClear().mockResolvedValue(response);

            const roomId = "!whatever:example.org";
            const result = await client.getLocalAliases(roomId);

            // Current version of the endpoint we support is v3
            const [method, path, queryParams, data, opts] = vi.mocked(client.http.authedRequest).mock.calls[0];
            expect(data).toBeFalsy();
            expect(method).toBe("GET");
            expect(path).toEqual(`/rooms/${encodeURIComponent(roomId)}/aliases`);
            expect(opts).toMatchObject({ prefix: "/_matrix/client/v3" });
            expect(queryParams).toBeFalsy();
            expect(result.aliases).toEqual(response.aliases);
        });
    });

    describe("pollingTurnServers", () => {
        afterEach(() => {
            vi.mocked(supportsMatrixCall).mockReset();
        });

        it("is false if the client isn't started", () => {
            expect(client.clientRunning).toBe(false);
            expect(client.pollingTurnServers).toBe(false);
        });

        it("is false if VoIP is not supported", async () => {
            vi.mocked(supportsMatrixCall).mockReturnValue(false);
            makeClient(); // create the client a second time so it picks up the supportsMatrixCall mock
            await client.startClient();
            expect(client.pollingTurnServers).toBe(false);
        });

        it("is true if VoIP is supported", async () => {
            vi.mocked(supportsMatrixCall).mockReturnValue(true);
            makeClient(); // create the client a second time so it picks up the supportsMatrixCall mock
            await client.startClient();
            expect(client.pollingTurnServers).toBe(true);
        });
    });

    describe("checkTurnServers", () => {
        beforeEach(() => {
            vi.mocked(supportsMatrixCall).mockReturnValue(true);
        });

        beforeEach(() => {
            makeClient(); // create the client a second time so it picks up the supportsMatrixCall mock
        });

        afterAll(() => {
            vi.mocked(supportsMatrixCall).mockReset();
        });

        it("emits an event when new TURN creds are found", async () => {
            const turnServer = {
                uris: [
                    "turn:turn.example.com:3478?transport=udp",
                    "turn:10.20.30.40:3478?transport=tcp",
                    "turns:10.20.30.40:443?transport=tcp",
                ],
                username: "1443779631:@user:example.com",
                password: "JlKfBy1QwLrO20385QyAtEyIv0=",
            } as unknown as ITurnServerResponse;
            vi.spyOn(client, "turnServer").mockResolvedValue(turnServer);

            const events: any[][] = [];
            const onTurnServers = (...args: any[]) => events.push(args);
            client.on(ClientEvent.TurnServers, onTurnServers);
            expect(await client.checkTurnServers()).toBe(true);
            client.off(ClientEvent.TurnServers, onTurnServers);
            expect(events).toEqual([
                [
                    [
                        {
                            urls: turnServer.uris,
                            username: turnServer.username,
                            credential: turnServer.password,
                        },
                    ],
                ],
            ]);
        });

        it("emits an event when an error occurs", async () => {
            const error = new Error(":(");
            vi.spyOn(client, "turnServer").mockRejectedValue(error);

            const events: any[][] = [];
            const onTurnServersError = (...args: any[]) => events.push(args);
            client.on(ClientEvent.TurnServersError, onTurnServersError);
            expect(await client.checkTurnServers()).toBe(false);
            client.off(ClientEvent.TurnServersError, onTurnServersError);
            expect(events).toEqual([[error, false]]); // non-fatal
        });

        it("considers 403 errors fatal", async () => {
            const error = { httpStatus: 403 };
            vi.spyOn(client, "turnServer").mockRejectedValue(error);

            const events: any[][] = [];
            const onTurnServersError = (...args: any[]) => events.push(args);
            client.on(ClientEvent.TurnServersError, onTurnServersError);
            expect(await client.checkTurnServers()).toBe(false);
            client.off(ClientEvent.TurnServersError, onTurnServersError);
            expect(events).toEqual([[error, true]]); // fatal
        });
    });

    describe("disableVoip option", () => {
        const baseUrl = "https://alice-server.com";
        const userId = "@alice:bar";
        const accessToken = "sometoken";

        beforeEach(() => {
            vi.mocked(supportsMatrixCall).mockReturnValue(true);
        });

        afterAll(() => {
            vi.mocked(supportsMatrixCall).mockReset();
        });

        it("should not call /voip/turnServer when disableVoip = true", () => {
            fetchMock.getOnce(`${baseUrl}/_matrix/client/unstable/voip/turnServer`, 200);

            const client = createClient({
                baseUrl,
                accessToken,
                userId,
                disableVoip: true,
            });

            // Only check createCall / supportsVoip, avoid startClient
            expect(client.createCall("!roomId:example.com")).toBeNull();
            expect(client.supportsVoip?.()).toBe(false);
        });

        it("should call /voip/turnServer when disableVoip is not set", () => {
            fetchMock.getOnce(`${baseUrl}/_matrix/client/unstable/voip/turnServer`, {
                uris: ["turn:turn.example.org"],
            });

            createClient({
                baseUrl,
                accessToken,
                userId,
            });

            // The call will trigger the request if VoIP is supported
            expect(fetchMock.callHistory.called(`${baseUrl}/_matrix/client/unstable/voip/turnServer`)).toBe(false);
        });

        it("should return null from createCall when disableVoip = true", () => {
            const client = createClient({
                baseUrl,
                accessToken,
                userId,
                disableVoip: true,
            });

            expect(client.createCall("!roomId:example.com")).toBeNull();
        });
    });

    describe("support for ignoring invites", () => {
        beforeEach(() => {
            // Mockup `getAccountData`/`setAccountData`.
            const dataStore = new Map();
            client.setAccountData = function (eventType, content) {
                dataStore.set(eventType, content);
                return Promise.resolve({});
            };
            client.getAccountData = function (eventType) {
                const data = dataStore.get(eventType);
                return new MatrixEvent({
                    content: data,
                });
            };

            // Mockup `createRoom`/`getRoom`/`joinRoom`, including state.
            const rooms = new Map();
            client.createRoom = function (options: Options = {}) {
                const roomId = options["_roomId"] || `!room-${rooms.size}:example.org`;
                const state = new Map<string, any>();
                const room = {
                    roomId,
                    _options: options,
                    _state: state,
                    getUnfilteredTimelineSet: function () {
                        return {
                            getLiveTimeline: function () {
                                return {
                                    getState: function (direction) {
                                        expect(direction).toBe(EventTimeline.FORWARDS);
                                        return {
                                            getStateEvents: function (type) {
                                                const store = state.get(type) || {};
                                                return Object.keys(store).map((key) => store[key]);
                                            },
                                        };
                                    },
                                } as EventTimeline;
                            },
                        };
                    },
                } as unknown as WrappedRoom;
                rooms.set(roomId, room);
                return Promise.resolve({ room_id: roomId });
            };
            client.getRoom = function (roomId) {
                return rooms.get(roomId);
            };
            client.joinRoom = async function (roomId) {
                return this.getRoom(roomId)! || this.createRoom({ _roomId: roomId } as ICreateRoomOpts);
            };

            // Mockup state events
            client.sendStateEvent = function (roomId, type, content) {
                const room = this.getRoom(roomId) as WrappedRoom;
                const state: Map<string, any> = room._state;
                let store = state.get(type);
                if (!store) {
                    store = {};
                    state.set(type, store);
                }
                const eventId = `$event-${Math.random()}:example.org`;
                store[eventId] = {
                    getId: function () {
                        return eventId;
                    },
                    getRoomId: function () {
                        return roomId;
                    },
                    getContent: function () {
                        return content;
                    },
                };
                return Promise.resolve({ event_id: eventId });
            };
            client.redactEvent = function (roomId, eventId) {
                const room = this.getRoom(roomId) as WrappedRoom;
                const state: Map<string, any> = room._state;
                for (const store of state.values()) {
                    delete store[eventId!];
                }
                return Promise.resolve({ event_id: "$" + eventId + "-" + Math.random() });
            };
        });

        it("should initialize and return the same `target` consistently", async () => {
            const target1 = await client.ignoredInvites.getOrCreateTargetRoom();
            const target2 = await client.ignoredInvites.getOrCreateTargetRoom();
            expect(target1).toBeTruthy();
            expect(target1).toBe(target2);
        });

        it("should initialize and return the same `sources` consistently", async () => {
            const sources1 = await client.ignoredInvites.getOrCreateSourceRooms();
            const sources2 = await client.ignoredInvites.getOrCreateSourceRooms();
            expect(sources1).toBeTruthy();
            expect(sources1).toHaveLength(1);
            expect(sources1).toEqual(sources2);
        });

        it("should initially not reject any invite", async () => {
            const rule = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(rule).toBeFalsy();
        });

        it("should reject invites once we have added a matching rule in the target room (scope: user)", async () => {
            await client.ignoredInvites.addRule(PolicyScope.User, "*:example.org", "just a test");

            // We should reject this invite.
            const ruleMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleMatch).toBeTruthy();
            expect(ruleMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: "just a test",
            });

            // We should let these invites go through.
            const ruleWrongServer = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleWrongServer).toBeFalsy();

            const ruleWrongServerRoom = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:example.org",
            });
            expect(ruleWrongServerRoom).toBeFalsy();
        });

        it("should reject invites once we have added a matching rule in the target room (scope: server)", async () => {
            const REASON = `Just a test ${Math.random()}`;
            await client.ignoredInvites.addRule(PolicyScope.Server, "example.org", REASON);

            // We should reject these invites.
            const ruleSenderMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleSenderMatch).toBeTruthy();
            expect(ruleSenderMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: REASON,
            });

            const ruleRoomMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:example.org",
            });
            expect(ruleRoomMatch).toBeTruthy();
            expect(ruleRoomMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: REASON,
            });

            // We should let these invites go through.
            const ruleWrongServer = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleWrongServer).toBeFalsy();
        });

        it("should reject invites once we have added a matching rule in the target room (scope: room)", async () => {
            const REASON = `Just a test ${Math.random()}`;
            const BAD_ROOM_ID = "!bad:example.org";
            const GOOD_ROOM_ID = "!good:example.org";
            await client.ignoredInvites.addRule(PolicyScope.Room, BAD_ROOM_ID, REASON);

            // We should reject this invite.
            const ruleSenderMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: BAD_ROOM_ID,
            });
            expect(ruleSenderMatch).toBeTruthy();
            expect(ruleSenderMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: REASON,
            });

            // We should let these invites go through.
            const ruleWrongRoom = await client.ignoredInvites.getRuleForInvite({
                sender: BAD_ROOM_ID,
                roomId: GOOD_ROOM_ID,
            });
            expect(ruleWrongRoom).toBeFalsy();
        });

        it("should reject invites once we have added a matching rule in a non-target source room", async () => {
            const NEW_SOURCE_ROOM_ID = "!another-source:example.org";

            // Make sure that everything is initialized.
            await client.ignoredInvites.getOrCreateSourceRooms();
            await client.joinRoom(NEW_SOURCE_ROOM_ID);
            await client.ignoredInvites.addSource(NEW_SOURCE_ROOM_ID);

            // Add a rule in the new source room.
            await client.sendStateEvent(NEW_SOURCE_ROOM_ID, EventType.PolicyRuleUser, {
                entity: "*:example.org",
                reason: "just a test",
                recommendation: PolicyRecommendation.Ban,
            });

            // We should reject this invite.
            const ruleMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleMatch).toBeTruthy();
            expect(ruleMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: "just a test",
            });

            // We should let these invites go through.
            const ruleWrongServer = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleWrongServer).toBeFalsy();

            const ruleWrongServerRoom = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:somewhere.org",
                roomId: "!snafu:example.org",
            });
            expect(ruleWrongServerRoom).toBeFalsy();
        });

        it("should not backtrack catastrophically on a malicious glob rule", async () => {
            await client.ignoredInvites.addRule(PolicyScope.User, "@" + "a*".repeat(20) + "b", "just a test");

            const rule = await client.ignoredInvites.getRuleForInvite({
                sender: "@" + "a".repeat(48) + ":example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(rule).toBeFalsy();
        });

        it("should not reject invites anymore once we have removed a rule", async () => {
            await client.ignoredInvites.addRule(PolicyScope.User, "*:example.org", "just a test");

            // We should reject this invite.
            const ruleMatch = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleMatch).toBeTruthy();
            expect(ruleMatch!.getContent()).toMatchObject({
                recommendation: "m.ban",
                reason: "just a test",
            });

            // After removing the invite, we shouldn't reject it anymore.
            await client.ignoredInvites.removeRule(ruleMatch as MatrixEvent);
            const ruleMatch2 = await client.ignoredInvites.getRuleForInvite({
                sender: "@foobar:example.org",
                roomId: "!snafu:somewhere.org",
            });
            expect(ruleMatch2).toBeFalsy();
        });

        it("should add new rules in the target room, rather than any other source room", async () => {
            const NEW_SOURCE_ROOM_ID = "!another-source:example.org";

            // Make sure that everything is initialized.
            await client.ignoredInvites.getOrCreateSourceRooms();
            await client.joinRoom(NEW_SOURCE_ROOM_ID);
            const newSourceRoom = client.getRoom(NEW_SOURCE_ROOM_ID) as WrappedRoom;

            // Fetch the list of sources and check that we do not have the new room yet.
            const policies = client.getAccountData(POLICIES_ACCOUNT_EVENT_TYPE.name)!.getContent();
            expect(policies).toBeTruthy();
            const ignoreInvites = policies[IGNORE_INVITES_ACCOUNT_EVENT_KEY.name];
            expect(ignoreInvites).toBeTruthy();
            expect(ignoreInvites.sources).toBeTruthy();
            expect(ignoreInvites.sources).not.toContain(NEW_SOURCE_ROOM_ID);

            // Add a source.
            const added = await client.ignoredInvites.addSource(NEW_SOURCE_ROOM_ID);
            expect(added).toBe(true);
            const added2 = await client.ignoredInvites.addSource(NEW_SOURCE_ROOM_ID);
            expect(added2).toBe(false);

            // Fetch the list of sources and check that we have added the new room.
            const policies2 = client.getAccountData(POLICIES_ACCOUNT_EVENT_TYPE.name)!.getContent();
            expect(policies2).toBeTruthy();
            const ignoreInvites2 = policies2[IGNORE_INVITES_ACCOUNT_EVENT_KEY.name];
            expect(ignoreInvites2).toBeTruthy();
            expect(ignoreInvites2.sources).toBeTruthy();
            expect(ignoreInvites2.sources).toContain(NEW_SOURCE_ROOM_ID);

            // Add a rule.
            const eventId = await client.ignoredInvites.addRule(PolicyScope.User, "*:example.org", "just a test");

            // Check where it shows up.
            const targetRoomId = ignoreInvites2.target;
            const targetRoom = client.getRoom(targetRoomId) as WrappedRoom;
            expect(targetRoom._state.get(EventType.PolicyRuleUser)[eventId]).toBeTruthy();
            expect(newSourceRoom._state.get(EventType.PolicyRuleUser)?.[eventId]).toBeFalsy();
        });
    });

    describe("using E2EE in group calls", () => {
        const opts = {
            baseUrl: "https://my.home.server",
            idBaseUrl: identityServerUrl,
            accessToken: "my.access.token",
            store: store,
            scheduler: scheduler,
            userId: userId,
        };

        it("enables E2EE by default", () => {
            const client = new MatrixClient(opts);

            expect(client.getUseE2eForGroupCall()).toBe(true);
        });

        it("enables E2EE when enabled explicitly", () => {
            const client = new MatrixClient({
                useE2eForGroupCall: true,
                ...opts,
            });

            expect(client.getUseE2eForGroupCall()).toBe(true);
        });

        it("disables E2EE if disabled explicitly", () => {
            const client = new MatrixClient({
                useE2eForGroupCall: false,
                ...opts,
            });

            expect(client.getUseE2eForGroupCall()).toBe(false);
        });
    });

    describe("setAccountData", () => {
        const TEST_HOMESERVER_URL = "https://alice-server.com";

        /** Create and start a MatrixClient, connected to the `TEST_HOMESERVER_URL` */
        async function setUpClient(): Promise<MatrixClient> {
            mockInitialApiRequests(TEST_HOMESERVER_URL, userId);

            const client = createClient({ baseUrl: TEST_HOMESERVER_URL, userId });
            await client.startClient();

            return client;
        }

        it("falls back to raw request if called before the client is started", async () => {
            // GIVEN a bunch of setup
            const client = createClient({ baseUrl: TEST_HOMESERVER_URL, userId });

            const eventType = "im.vector.test";
            const content = { a: 1 };
            const testresponse = { test: 1 };

            // ... including an expected REST request
            const url = new URL(
                `/_matrix/client/v3/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${eventType}`,
                TEST_HOMESERVER_URL,
            ).toString();
            fetchMock.put(url, testresponse);

            // suppress the expected warning on the console
            vi.spyOn(console, "warn").mockImplementation(() => {});

            // WHEN we call `setAccountData` ...
            const result = await client.setAccountData(eventType, content);

            // THEN, method should have returned the right thing
            expect(result).toEqual(testresponse);

            // and the REST call should have happened, and had the correct content
            const lastCall = fetchMock.callHistory.lastCall(url);
            expect(lastCall).toBeDefined();
            expect(lastCall?.options?.body).toEqual(JSON.stringify(content));

            // and a warning should have been logged
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringContaining("Calling `setAccountData` before the client is started"),
            );
        });

        it("makes a request to the server, and waits for the /sync response", async () => {
            // GIVEN a bunch of setup
            const syncResponder = new SyncResponder(TEST_HOMESERVER_URL);
            const client = await setUpClient();

            const eventType = "im.vector.test";
            const content = { a: 1 };
            const testresponse = { test: 1 };

            // ... including an expected REST request
            const url = new URL(
                `/_matrix/client/v3/user/${encodeURIComponent(client.getSafeUserId())}/account_data/${eventType}`,
                TEST_HOMESERVER_URL,
            ).toString();
            fetchMock.put(url, testresponse);

            // WHEN we call `setAccountData` ...
            const setProm = client.setAccountData(eventType, content);

            await vi.advanceTimersByTimeAsync(10);
            // THEN, the REST call should have happened, and had the correct content
            const lastCall = fetchMock.callHistory.lastCall(url);
            expect(lastCall).toBeDefined();
            expect(lastCall?.options?.body).toEqual(JSON.stringify(content));

            // Even after waiting a bit more, the method should not yet have returned
            await vi.advanceTimersByTimeAsync(10);
            let finished = false;
            setProm.finally(() => (finished = true));
            expect(finished).toBeFalsy();

            // ... and `getAccountData` still returns the wrong thing
            expect(client.getAccountData(eventType)).not.toBeDefined();

            // WHEN the update arrives over /sync
            const content2 = { a: 2 };

            syncResponder.sendOrQueueSyncResponse({
                account_data: { events: [{ type: eventType, content: content2 }] },
            });

            // THEN the method should complete, and `getAccountData` returns the new data
            expect(await setProm).toEqual(testresponse);
            expect(client.getAccountData(eventType)?.event).toEqual({ type: eventType, content: content2 });
        });

        it("does nothing if the data matches what is there", async () => {
            // GIVEN a running matrix client ...
            const syncResponder = new SyncResponder(TEST_HOMESERVER_URL);
            const client = await setUpClient();

            // ... which has previously received the account data over /sync
            const eventType = "im.vector.test";
            const content = { a: 1, b: 2 };

            // Keys in a different order, to check that doesn't matter.
            const syncedContent = { b: 2, a: 1 };
            syncResponder.sendOrQueueSyncResponse({
                account_data: { events: [{ type: eventType, content: syncedContent }] },
            });
            await vi.advanceTimersByTimeAsync(1);

            // Check that getAccountData is ready
            expect(client.getAccountData(eventType)?.event).toEqual({ type: eventType, content: syncedContent });

            // WHEN we call `setAccountData` ...
            await client.setAccountData(eventType, content);

            // THEN there should be no REST call
            expect(fetchMock.callHistory.calls(/account_data/).length).toEqual(0);
        });
    });

    describe("room lists and history", () => {
        function roomCreateEvent(newRoomId: string, predecessorRoomId: string): MatrixEvent {
            return new MatrixEvent({
                content: {
                    "m.federate": true,
                    "predecessor": {
                        event_id: "id_of_last_event",
                        room_id: predecessorRoomId,
                    },
                    "room_version": "9",
                },
                event_id: `create_event_id_pred_${predecessorRoomId}`,
                origin_server_ts: 1432735824653,
                room_id: newRoomId,
                sender: "@daryl:alexandria.example.com",
                state_key: "",
                type: "m.room.create",
            });
        }

        function tombstoneEvent(newRoomId: string, predecessorRoomId: string): MatrixEvent {
            return new MatrixEvent({
                content: {
                    body: "This room has been replaced",
                    replacement_room: newRoomId,
                },
                event_id: `tombstone_event_id_pred_${predecessorRoomId}`,
                origin_server_ts: 1432735824653,
                room_id: predecessorRoomId,
                sender: "@daryl:alexandria.example.com",
                state_key: "",
                type: "m.room.tombstone",
            });
        }

        function predecessorEvent(newRoomId: string, predecessorRoomId: string): MatrixEvent {
            return new MatrixEvent({
                content: {
                    predecessor_room_id: predecessorRoomId,
                },
                event_id: `predecessor_event_id_pred_${predecessorRoomId}`,
                origin_server_ts: 1432735824653,
                room_id: newRoomId,
                sender: "@daryl:alexandria.example.com",
                state_key: "",
                type: "org.matrix.msc3946.room_predecessor",
            });
        }

        describe("getVisibleRooms", () => {
            function setUpReplacedRooms(): {
                room1: Room;
                room2: Room;
                replacedByCreate1: Room;
                replacedByCreate2: Room;
                replacedByDynamicPredecessor1: Room;
                replacedByDynamicPredecessor2: Room;
            } {
                const room1 = new Room("room1", client, "@carol:alexandria.example.com");
                const replacedByCreate1 = new Room("replacedByCreate1", client, "@carol:alexandria.example.com");
                const replacedByCreate2 = new Room("replacedByCreate2", client, "@carol:alexandria.example.com");
                const replacedByDynamicPredecessor1 = new Room("dyn1", client, "@carol:alexandria.example.com");
                const replacedByDynamicPredecessor2 = new Room("dyn2", client, "@carol:alexandria.example.com");
                const room2 = new Room("room2", client, "@daryl:alexandria.example.com");
                client.store = new StubStore();
                client.store.getRooms = () => [
                    room1,
                    replacedByCreate1,
                    replacedByCreate2,
                    replacedByDynamicPredecessor1,
                    replacedByDynamicPredecessor2,
                    room2,
                ];
                client.store.getRoom = (roomId: string) =>
                    client.store.getRooms().find((r) => r.roomId === roomId) || null;
                room1.addLiveEvents(
                    [
                        roomCreateEvent(room1.roomId, replacedByCreate1.roomId),
                        predecessorEvent(room1.roomId, replacedByDynamicPredecessor1.roomId),
                    ],
                    { addToState: true },
                );
                room2.addLiveEvents(
                    [
                        roomCreateEvent(room2.roomId, replacedByCreate2.roomId),
                        predecessorEvent(room2.roomId, replacedByDynamicPredecessor2.roomId),
                    ],
                    { addToState: true },
                );
                replacedByCreate1.addLiveEvents([tombstoneEvent(room1.roomId, replacedByCreate1.roomId)], {
                    addToState: true,
                });
                replacedByCreate2.addLiveEvents([tombstoneEvent(room2.roomId, replacedByCreate2.roomId)], {
                    addToState: true,
                });
                replacedByDynamicPredecessor1.addLiveEvents(
                    [tombstoneEvent(room1.roomId, replacedByDynamicPredecessor1.roomId)],
                    { addToState: true },
                );
                replacedByDynamicPredecessor2.addLiveEvents(
                    [tombstoneEvent(room2.roomId, replacedByDynamicPredecessor2.roomId)],
                    { addToState: true },
                );

                return {
                    room1,
                    room2,
                    replacedByCreate1,
                    replacedByCreate2,
                    replacedByDynamicPredecessor1,
                    replacedByDynamicPredecessor2,
                };
            }

            it("Returns an empty list if there are no rooms", () => {
                client.store = new StubStore();
                client.store.getRooms = () => [];
                const rooms = client.getVisibleRooms();
                expect(rooms).toHaveLength(0);
            });

            it("Returns all non-replaced rooms", () => {
                const room1 = new Room("room1", client, "@carol:alexandria.example.com");
                const room2 = new Room("room2", client, "@daryl:alexandria.example.com");
                client.store = new StubStore();
                client.store.getRooms = () => [room1, room2];
                const rooms = client.getVisibleRooms();
                expect(rooms).toContain(room1);
                expect(rooms).toContain(room2);
                expect(rooms).toHaveLength(2);
            });

            it("Does not return replaced rooms", () => {
                // Given 4 rooms, 2 of which have been replaced
                const room1 = new Room("room1", client, "@carol:alexandria.example.com");
                const replacedRoom1 = new Room("replacedRoom1", client, "@carol:alexandria.example.com");
                const replacedRoom2 = new Room("replacedRoom2", client, "@carol:alexandria.example.com");
                const room2 = new Room("room2", client, "@daryl:alexandria.example.com");
                client.store = new StubStore();
                client.store.getRooms = () => [room1, replacedRoom1, replacedRoom2, room2];
                client.store.getRoom = (roomId: string) =>
                    client.store.getRooms().find((r) => r.roomId === roomId) || null;
                room1.addLiveEvents([roomCreateEvent(room1.roomId, replacedRoom1.roomId)], { addToState: true });
                room2.addLiveEvents([roomCreateEvent(room2.roomId, replacedRoom2.roomId)], { addToState: true });
                replacedRoom1.addLiveEvents([tombstoneEvent(room1.roomId, replacedRoom1.roomId)], { addToState: true });
                replacedRoom2.addLiveEvents([tombstoneEvent(room2.roomId, replacedRoom2.roomId)], { addToState: true });

                // When we ask for the visible rooms
                const rooms = client.getVisibleRooms();

                // Then we only get the ones that have not been replaced
                expect(rooms).not.toContain(replacedRoom1);
                expect(rooms).not.toContain(replacedRoom2);
                expect(rooms).toContain(room1);
                expect(rooms).toContain(room2);
            });

            it("Ignores m.predecessor if we don't ask to use it", () => {
                // Given 6 rooms, 2 of which have been replaced, and 2 of which WERE
                // replaced by create events, but are now NOT replaced, because an
                // m.predecessor event has changed the room's predecessor.
                const {
                    room1,
                    room2,
                    replacedByCreate1,
                    replacedByCreate2,
                    replacedByDynamicPredecessor1,
                    replacedByDynamicPredecessor2,
                } = setUpReplacedRooms();

                // When we ask for the visible rooms
                const rooms = client.getVisibleRooms(); // Don't supply msc3946ProcessDynamicPredecessor

                // Then we only get the ones that have not been replaced
                expect(rooms).not.toContain(replacedByCreate1);
                expect(rooms).not.toContain(replacedByCreate2);
                expect(rooms).toContain(replacedByDynamicPredecessor1);
                expect(rooms).toContain(replacedByDynamicPredecessor2);
                expect(rooms).toContain(room1);
                expect(rooms).toContain(room2);
            });

            it("Considers rooms replaced with m.predecessor events to be replaced", () => {
                // Given 6 rooms, 2 of which have been replaced, and 2 of which WERE
                // replaced by create events, but are now NOT replaced, because an
                // m.predecessor event has changed the room's predecessor.
                const {
                    room1,
                    room2,
                    replacedByCreate1,
                    replacedByCreate2,
                    replacedByDynamicPredecessor1,
                    replacedByDynamicPredecessor2,
                } = setUpReplacedRooms();

                // When we ask for the visible rooms
                const useMsc3946 = true;
                const rooms = client.getVisibleRooms(useMsc3946);

                // Then we only get the ones that have not been replaced
                expect(rooms).not.toContain(replacedByDynamicPredecessor1);
                expect(rooms).not.toContain(replacedByDynamicPredecessor2);
                expect(rooms).toContain(replacedByCreate1);
                expect(rooms).toContain(replacedByCreate2);
                expect(rooms).toContain(room1);
                expect(rooms).toContain(room2);
            });

            it("should ignore room replacements which are not reciprocated by the predecessor", () => {
                const room1 = new Room("room1", client, "@carol:alexandria.example.com");
                // Room 2 claims to replace room 1 but room 1 does not agree
                const room2 = new Room("replacedRoom1", client, "@daryl:alexandria.example.com");

                client.store = new StubStore();
                client.store.getRooms = () => [room1, room2];
                client.store.getRoom = (roomId: string) =>
                    client.store.getRooms().find((r) => r.roomId === roomId) || null;

                room2.addLiveEvents([roomCreateEvent(room2.roomId, room1.roomId)], { addToState: true });

                // When we ask for the visible rooms
                const rooms = client.getVisibleRooms();
                expect(rooms).toContain(room1);
                expect(rooms).toContain(room2);
            });
        });

        describe("getRoomUpgradeHistory", () => {
            /**
             * Create a chain of room history with create events and tombstones.
             *
             * @param creates include create events (default=true)
             * @param tombstones include tomstone events (default=true)
             * @returns 4 rooms chained together with tombstones and create
             *          events, in order from oldest to latest.
             */
            function createRoomHistory(creates = true, tombstones = true): [Room, Room, Room, Room] {
                const room1 = new Room("room1", client, "@carol:alexandria.example.com");
                const room2 = new Room("room2", client, "@daryl:alexandria.example.com");
                const room3 = new Room("room3", client, "@rick:helicopter.example.com");
                const room4 = new Room("room4", client, "@michonne:hawthorne.example.com");

                if (creates) {
                    room2.addLiveEvents([roomCreateEvent(room2.roomId, room1.roomId)], { addToState: true });
                    room3.addLiveEvents([roomCreateEvent(room3.roomId, room2.roomId)], { addToState: true });
                    room4.addLiveEvents([roomCreateEvent(room4.roomId, room3.roomId)], { addToState: true });
                }

                if (tombstones) {
                    room1.addLiveEvents([tombstoneEvent(room2.roomId, room1.roomId)], { addToState: true });
                    room2.addLiveEvents([tombstoneEvent(room3.roomId, room2.roomId)], { addToState: true });
                    room3.addLiveEvents([tombstoneEvent(room4.roomId, room3.roomId)], { addToState: true });
                }

                vi.mocked(store.getRoom).mockImplementation((roomId: string) => {
                    return { room1, room2, room3, room4 }[roomId] || null;
                });

                return [room1, room2, room3, room4];
            }

            /**
             * Creates 2 alternate chains of room history: one using create
             * events, and one using MSC2946 predecessor+tombstone events.
             *
             * Using create, history looks like:
             * room1->room2->room3->room4 (but note we do not create tombstones)
             *
             * Using predecessor+tombstone, history looks like:
             * dynRoom1->dynRoom2->room3->dynRoom4->dynRoom4
             *
             * @returns [room1, room2, room3, room4, dynRoom1, dynRoom2,
             *          dynRoom4, dynRoom5].
             */
            function createDynamicRoomHistory(): [Room, Room, Room, Room, Room, Room, Room, Room] {
                // Don't create tombstones for the old versions - we generally
                // expect only one tombstone in a room, and we are confused by
                // anything else.
                const creates = true;
                const tombstones = false;
                const [room1, room2, room3, room4] = createRoomHistory(creates, tombstones);
                const dynRoom1 = new Room("dynRoom1", client, "@rick:grimes.example.com");
                const dynRoom2 = new Room("dynRoom2", client, "@rick:grimes.example.com");
                const dynRoom4 = new Room("dynRoom4", client, "@rick:grimes.example.com");
                const dynRoom5 = new Room("dynRoom5", client, "@rick:grimes.example.com");

                dynRoom1.addLiveEvents([tombstoneEvent(dynRoom2.roomId, dynRoom1.roomId)], { addToState: true });
                dynRoom2.addLiveEvents([predecessorEvent(dynRoom2.roomId, dynRoom1.roomId)], { addToState: true });

                dynRoom2.addLiveEvents([tombstoneEvent(room3.roomId, dynRoom2.roomId)], { addToState: true });
                room3.addLiveEvents([predecessorEvent(room3.roomId, dynRoom2.roomId)], { addToState: true });

                room3.addLiveEvents([tombstoneEvent(dynRoom4.roomId, room3.roomId)], { addToState: true });
                dynRoom4.addLiveEvents([predecessorEvent(dynRoom4.roomId, room3.roomId)], { addToState: true });

                dynRoom4.addLiveEvents([tombstoneEvent(dynRoom5.roomId, dynRoom4.roomId)], { addToState: true });
                dynRoom5.addLiveEvents([predecessorEvent(dynRoom5.roomId, dynRoom4.roomId)], { addToState: true });

                vi.mocked(store.getRoom)
                    .mockClear()
                    .mockImplementation((roomId: string) => {
                        return { room1, room2, room3, room4, dynRoom1, dynRoom2, dynRoom4, dynRoom5 }[roomId] || null;
                    });

                return [room1, room2, room3, room4, dynRoom1, dynRoom2, dynRoom4, dynRoom5];
            }

            it("Returns an empty list if room does not exist", () => {
                const history = client.getRoomUpgradeHistory("roomthatdoesnotexist");
                expect(history).toHaveLength(0);
            });

            it("Returns just this room if there is no predecessor", () => {
                const mainRoom = new Room("mainRoom", client, "@carol:alexandria.example.com");
                vi.mocked(store.getRoom).mockReturnValue(mainRoom);
                const history = client.getRoomUpgradeHistory(mainRoom.roomId);
                expect(history).toEqual([mainRoom]);
            });

            it("Returns the predecessors of this room", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const history = client.getRoomUpgradeHistory(room4.roomId);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the predecessors of this room (with verify links)", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room4.roomId, verifyLinks);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("With verify links, rejects predecessors that don't point forwards", () => {
                // Given successors point back with create events, but
                // predecessors do not point forwards with tombstones
                const [, , , room4] = createRoomHistory(true, false);

                // When I ask for history with verifyLinks on
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room4.roomId, verifyLinks);

                // Then the predecessors are not included in the history
                expect(history.map((room) => room.roomId)).toEqual([room4.roomId]);
            });

            it("Without verify links, includes predecessors that don't point forwards", () => {
                // Given successors point back with create events, but
                // predecessors do not point forwards with tombstones
                const [room1, room2, room3, room4] = createRoomHistory(true, false);

                // When I ask for history with verifyLinks off
                const verifyLinks = false;
                const history = client.getRoomUpgradeHistory(room4.roomId, verifyLinks);

                // Then the predecessors are included in the history
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the subsequent rooms", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const history = client.getRoomUpgradeHistory(room1.roomId);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the subsequent rooms (with verify links)", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room1.roomId, verifyLinks);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("With verify links, rejects successors that don't point backwards", () => {
                // Given predecessors point forwards with tombstones, but
                // successors do not point back with create events.
                const [room1, , ,] = createRoomHistory(false, true);

                // When I ask for history with verifyLinks on
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room1.roomId, verifyLinks);

                // Then the successors are not included in the history
                expect(history.map((room) => room.roomId)).toEqual([room1.roomId]);
            });

            it("Without verify links, includes successors that don't point backwards", () => {
                // Given predecessors point forwards with tombstones, but
                // successors do not point back with create events.
                const [room1, room2, room3, room4] = createRoomHistory(false, true);

                // When I ask for history with verifyLinks off
                const verifyLinks = false;
                const history = client.getRoomUpgradeHistory(room1.roomId, verifyLinks);

                // Then the successors are included in the history
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the predecessors and subsequent rooms", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const history = client.getRoomUpgradeHistory(room3.roomId);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the predecessors and subsequent rooms (with verify links)", () => {
                const [room1, room2, room3, room4] = createRoomHistory();
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room3.roomId, verifyLinks);
                expect(history.map((room) => room.roomId)).toEqual([
                    room1.roomId,
                    room2.roomId,
                    room3.roomId,
                    room4.roomId,
                ]);
            });

            it("Returns the predecessors and subsequent rooms using MSC3945 dynamic room predecessors", () => {
                const [, , room3, , dynRoom1, dynRoom2, dynRoom4, dynRoom5] = createDynamicRoomHistory();
                const useMsc3946 = true;
                const verifyLinks = false;
                const history = client.getRoomUpgradeHistory(room3.roomId, verifyLinks, useMsc3946);
                expect(history.map((room) => room.roomId)).toEqual([
                    dynRoom1.roomId,
                    dynRoom2.roomId,
                    room3.roomId,
                    dynRoom4.roomId,
                    dynRoom5.roomId,
                ]);
            });

            it("When not asking for MSC3946, verified history without tombstones is empty", () => {
                // There no tombstones to match the create events
                const [, , room3] = createDynamicRoomHistory();
                const useMsc3946 = false;
                const verifyLinks = true;
                const history = client.getRoomUpgradeHistory(room3.roomId, verifyLinks, useMsc3946);
                // So we get no history back
                expect(history.map((room) => room.roomId)).toEqual([room3.roomId]);
            });
        });
    });

    // these wrappers are deprecated, but we need coverage of them to pass the quality gate
    describe("SecretStorage wrappers", () => {
        let mockSecretStorage: Mocked<ServerSideSecretStorageImpl>;

        beforeEach(() => {
            mockSecretStorage = {
                getDefaultKeyId: vi.fn(),
                hasKey: vi.fn(),
                isStored: vi.fn(),
            } as unknown as Mocked<ServerSideSecretStorageImpl>;
            client["_secretStorage"] = mockSecretStorage;
        });

        it("isKeyBackupKeyStored", async () => {
            mockSecretStorage.isStored.mockResolvedValue(null);
            expect(await client.isKeyBackupKeyStored()).toBe(null);
            expect(mockSecretStorage.isStored).toHaveBeenCalledWith("m.megolm_backup.v1");
        });
    });

    describe("paginateEventTimeline()", () => {
        describe("notifications timeline", () => {
            const unsafeNotification = {
                actions: ["notify"],
                room_id: "__proto__",
                event: testUtils.mkMessage({
                    user: "@villain:server.org",
                    room: "!roomId:server.org",
                    msg: "I am nefarious",
                }),
                profile_tag: null,
                read: true,
                ts: 12345,
            };

            const goodNotification = {
                actions: ["notify"],
                room_id: "!favouriteRoom:server.org",
                event: new MatrixEvent({
                    sender: "@bob:server.org",
                    room_id: "!roomId:server.org",
                    type: "m.call.invite",
                    content: {},
                }),
                profile_tag: null,
                read: true,
                ts: 12345,
            };

            const highlightNotification = {
                actions: ["notify", { set_tweak: "highlight", value: true }],
                room_id: "!roomId:server.org",
                event: testUtils.mkMessage({
                    user: "@bob:server.org",
                    room: "!roomId:server.org",
                    msg: "I am highlighted banana",
                }),
                profile_tag: null,
                read: true,
                ts: 12345,
            };

            const setNotifsResponse = (notifications: any[] = []): void => {
                const response: HttpLookup = {
                    method: "GET",
                    path: "/notifications",
                    data: { notifications: JSON.parse(JSON.stringify(notifications)) },
                };
                httpLookups = [response];
            };

            const callRule: IPushRule = {
                actions: [PushRuleActionName.Notify],
                conditions: [
                    {
                        kind: ConditionKind.EventMatch,
                        key: "type",
                        pattern: "m.call.invite",
                    },
                ],
                default: true,
                enabled: true,
                rule_id: ".m.rule.call",
            };
            const masterRule: IPushRule = {
                actions: [PushRuleActionName.DontNotify],
                conditions: [],
                default: true,
                enabled: false,
                rule_id: RuleId.Master,
            };
            const bananaRule = {
                actions: [PushRuleActionName.Notify, { set_tweak: TweakName.Highlight, value: true }],
                pattern: "banana",
                rule_id: "banana",
                default: false,
                enabled: true,
            } as IPushRule;
            const pushRules = {
                global: {
                    underride: [callRule],
                    override: [masterRule],
                    content: [bananaRule],
                },
            };

            beforeEach(() => {
                makeClient();

                // this is how notif timeline is set up in react-sdk
                const notifTimelineSet = new EventTimelineSet(undefined, {
                    timelineSupport: true,
                    pendingEvents: false,
                });
                notifTimelineSet.getLiveTimeline().setPaginationToken("", EventTimeline.BACKWARDS);
                client.setNotifTimelineSet(notifTimelineSet);

                setNotifsResponse();

                client.setPushRules(pushRules);
            });

            it("should throw when trying to paginate forwards", () => {
                const timeline = client.getNotifTimelineSet()!.getLiveTimeline();
                expect(() => client.paginateEventTimeline(timeline, { backwards: false })).toThrow(
                    "paginateNotifTimeline can only paginate backwards",
                );
            });

            it("defaults limit to 30 events", async () => {
                vi.spyOn(client.http, "authedRequest");
                const timeline = client.getNotifTimelineSet()!.getLiveTimeline();
                await client.paginateEventTimeline(timeline, { backwards: true });

                expect(client.http.authedRequest).toHaveBeenCalledWith(Method.Get, "/notifications", {
                    limit: "30",
                    only: "highlight",
                });
            });

            it("filters out unsafe notifications", async () => {
                setNotifsResponse([unsafeNotification, goodNotification, highlightNotification]);

                const timelineSet = client.getNotifTimelineSet()!;
                const timeline = timelineSet.getLiveTimeline();
                await client.paginateEventTimeline(timeline, { backwards: true });

                // badNotification not added to timeline
                const timelineEvents = timeline.getEvents();
                expect(timelineEvents.length).toEqual(2);
            });

            it("sets push details on events and add to timeline", async () => {
                setNotifsResponse([goodNotification, highlightNotification]);

                const timelineSet = client.getNotifTimelineSet()!;
                const timeline = timelineSet.getLiveTimeline();
                await client.paginateEventTimeline(timeline, { backwards: true });

                const [highlightEvent, goodEvent] = timeline.getEvents();
                expect(highlightEvent.getPushActions()).toEqual({
                    notify: true,
                    tweaks: {
                        highlight: true,
                    },
                });
                expect(highlightEvent.getPushDetails().rule).toEqual({
                    ...bananaRule,
                    kind: "content",
                });
                expect(goodEvent.getPushActions()).toEqual({
                    notify: true,
                    tweaks: {
                        highlight: false,
                    },
                });
            });
        });
    });

    describe("pushers", () => {
        const pusher = {
            app_id: "test",
            app_display_name: "Test App",
            data: {},
            device_display_name: "test device",
            kind: "http",
            lang: "en-NZ",
            pushkey: "1234",
        };

        beforeEach(() => {
            makeClient();
            const response: HttpLookup = {
                method: Method.Post,
                path: "/pushers/set",
                data: {},
            };
            httpLookups = [response];
            vi.spyOn(client.http, "authedRequest").mockClear();
        });

        it("should make correct request to set pusher", async () => {
            const result = await client.setPusher(pusher);
            expect(client.http.authedRequest).toHaveBeenCalledWith(Method.Post, "/pushers/set", undefined, pusher);
            expect(result).toEqual({});
        });

        it("should make correct request to remove pusher", async () => {
            const result = await client.removePusher(pusher.pushkey, pusher.app_id);
            expect(client.http.authedRequest).toHaveBeenCalledWith(Method.Post, "/pushers/set", undefined, {
                pushkey: pusher.pushkey,
                app_id: pusher.app_id,
                kind: null,
            });
            expect(result).toEqual({});
        });
    });

    describe("getAuthMetadata", () => {
        beforeEach(() => {
            makeClient();
        });

        it("should use stable prefix", async () => {
            const metadata = makeDelegatedAuthMetadata();
            client.getVersions = vi.fn().mockResolvedValue({
                versions: ["v1.15"],
            });
            httpLookups = [
                {
                    method: "GET",
                    path: `/auth_metadata`,
                    data: metadata,
                    prefix: "/_matrix/client/v1",
                },
            ];

            await expect(client.getAuthMetadata()).resolves.toEqual(metadata);
            expect(httpLookups.length).toEqual(0);
        });
    });

    describe("logout", () => {
        const baseUrl = "https://logout-test.example.org";
        const userId = "@alice:logout-test.example.org";
        const accessToken = "test-access-token";
        const refreshToken = "test-refresh-token";

        it("should call /logout for a non-OAuth2-native session", async () => {
            fetchMock.postOnce(`${baseUrl}/_matrix/client/v3/logout`, {});

            const client = createClient({ baseUrl, accessToken, userId });
            await expect(client.logout()).resolves.toEqual({});

            expect(fetchMock.callHistory.called(`${baseUrl}/_matrix/client/v3/logout`)).toBe(true);
        });

        it("should revoke tokens with the delegated auth server instead of calling /logout for an OAuth2-native session", async () => {
            const authMetadata = makeDelegatedAuthMetadata("https://auth.logout-test.example.org/");
            fetchMock.get(`${baseUrl}/_matrix/client/versions`, { versions: ["v1.15"] });
            fetchMock.get(`${baseUrl}/_matrix/client/v1/auth_metadata`, authMetadata);
            fetchMock.post(authMetadata.revocation_endpoint, 200);

            const client = createClient({
                baseUrl,
                accessToken,
                refreshToken,
                userId,
                oauthClientId: "test-client-id",
            });
            await expect(client.logout()).resolves.toEqual({});

            expect(fetchMock.callHistory.called(`${baseUrl}/_matrix/client/v3/logout`)).toBe(false);
            expect(fetchMock.callHistory.calls(authMetadata.revocation_endpoint)).toHaveLength(2);
        });
    });

    describe("identityHashedLookup", () => {
        it("should return hashed lookup results", async () => {
            const ID_ACCESS_TOKEN = "hello_id_server_please_let_me_make_a_request";

            client.http.idServerRequest = vi.fn().mockImplementation((method, path, params) => {
                if (method === "GET" && path === "/hash_details") {
                    return { algorithms: ["sha256"], lookup_pepper: "carrot" };
                } else if (method === "POST" && path === "/lookup") {
                    return {
                        mappings: {
                            "WHA-MgrrsZACDI9F8OaVagpiyiV2sjZylGHJteT4OMU": "@bob:homeserver.dummy",
                        },
                    };
                }

                throw new Error("Test impl doesn't know about this request");
            });

            const lookupResult = await client.identityHashedLookup([["bob@email.dummy", "email"]], ID_ACCESS_TOKEN);

            expect(client.http.idServerRequest).toHaveBeenCalledWith(
                "GET",
                "/hash_details",
                undefined,
                "/_matrix/identity/v2",
                ID_ACCESS_TOKEN,
            );

            expect(client.http.idServerRequest).toHaveBeenCalledWith(
                "POST",
                "/lookup",
                { pepper: "carrot", algorithm: "sha256", addresses: ["WHA-MgrrsZACDI9F8OaVagpiyiV2sjZylGHJteT4OMU"] },
                "/_matrix/identity/v2",
                ID_ACCESS_TOKEN,
            );

            expect(lookupResult).toHaveLength(1);
            expect(lookupResult[0]).toEqual({ address: "bob@email.dummy", mxid: "@bob:homeserver.dummy" });
        });
    });

    describe("getRTCTransports", () => {
        it.each([
            ["org.matrix.msc4143", "/_matrix/client/unstable/org.matrix.msc4143", "rtc_transports"],
            ["org.matrix.msc4143.stable", "/_matrix/client/v1", "transports"],
        ])("makes a request to %s endpoint", async (feature, prefix, transportsField) => {
            unstableFeatures = { [feature]: true };
            httpLookups = [
                {
                    method: "GET",
                    path: `/rtc/transports`,
                    data: { [transportsField]: [{ type: "livekit", extra_field: "foobar" }] satisfies Transport[] },
                    prefix,
                },
            ];
            expect(await client.getRTCTransports()).toEqual([
                {
                    type: "livekit",
                    extra_field: "foobar",
                },
            ]);
            expect(client.http.authedRequest).toHaveBeenCalledWith(
                Method.Get,
                "/_matrix/client/versions",
                undefined,
                undefined,
                { prefix: "" },
            );
            expect(httpLookups).toHaveLength(0);
        });

        it.each([
            { unstable_features: { "org.matrix.msc4143": false, "org.matrix.msc4143.stable": false } },
            { unstable_features: {} },
            {},
        ])("does not request transports when support is not advertised: %j", async (versionsResponse) => {
            vi.mocked(client.http.authedRequest)
                .mockResolvedValueOnce({ versions: ["v1.1"], ...versionsResponse })
                .mockResolvedValue({ rtc_transports: [] });

            await expect(client.getRTCTransports()).rejects.toMatchObject({
                errcode: "M_UNRECOGNIZED",
                httpStatus: 404,
            });
            expect(client.http.authedRequest).toHaveBeenCalledTimes(1);
            expect(client.http.authedRequest).toHaveBeenCalledWith(
                Method.Get,
                "/_matrix/client/versions",
                undefined,
                undefined,
                { prefix: "" },
            );
        });

        it("caches unsupported discovery without requesting transports", async () => {
            vi.mocked(client.http.authedRequest)
                .mockResolvedValueOnce({ versions: ["v1.1"], unstable_features: {} })
                .mockResolvedValue({ rtc_transports: [] });

            for (let i = 0; i < 3; i++) {
                await expect(client.cachedRtcTransports.wait()).rejects.toMatchObject({
                    errcode: "M_UNRECOGNIZED",
                    httpStatus: 404,
                });
            }

            expect(client.http.authedRequest).toHaveBeenCalledTimes(1);
        });
    });

    describe("MSC4195 LiveKit endpoints", () => {
        describe.each([["getLivekitToken" as const], ["_unstable_getLivekitToken" as const]])("%s", (method) => {
            const body = {
                url: "wss://livekit.example.com",
                room_id: "!room:example.com",
                slot_id: "m.call#ROOM",
                member_id: "xyzABCDEF10123",
            } satisfies LivekitGetTokenRequest;

            it.each([
                [{ "org.matrix.msc4195.stable": true }, "/_matrix/client/v1"],
                [{}, "/_matrix/client/unstable/io.element.msc4195"],
            ])("makes a well-formed request when /versions advertises %j", async (features, prefix) => {
                unstableFeatures = features;
                httpLookups = [
                    {
                        method: "POST",
                        path: "/rtc/livekit/get_token",
                        prefix,
                        expectBody: body,
                        data: { jwt: "thejwt" } satisfies LivekitGetTokenResponse,
                    },
                ];
                expect(await client[method](body)).toEqual({ jwt: "thejwt" });
                expect(httpLookups.length).toEqual(0);
            });

            it.each([
                [{ "org.matrix.msc4195.stable": true }, "/_matrix/client/v1"],
                [{}, "/_matrix/client/unstable/io.element.msc4195"],
            ])("passes on the server name of a remote homeserver", async (features, prefix) => {
                const remoteBody = {
                    ...body,
                    url: "wss://livekit.remote.example.com",
                    server_name: "remote.example.com",
                } satisfies LivekitGetTokenRequest;
                unstableFeatures = features;
                httpLookups = [
                    {
                        method: "POST",
                        path: "/rtc/livekit/get_token",
                        prefix,
                        expectBody: remoteBody,
                        data: { jwt: "theremotejwt" } satisfies LivekitGetTokenResponse,
                    },
                ];
                expect(await client[method](remoteBody)).toEqual({ jwt: "theremotejwt" });
                expect(httpLookups.length).toEqual(0);
            });

            it.each([
                [{ "org.matrix.msc4195.stable": true }, "/_matrix/client/v1"],
                [{}, "/_matrix/client/unstable/io.element.msc4195"],
            ])("propagates errors from the homeserver", async (features, prefix) => {
                unstableFeatures = features;
                httpLookups = [
                    {
                        method: "POST",
                        path: "/rtc/livekit/get_token",
                        prefix,
                        error: { httpStatus: 400, errcode: "M_INVALID_PARAM" },
                    },
                ];
                await expect(client[method]({ ...body, url: "wss://not-an-sfu.example.com" })).rejects.toThrow(
                    expect.objectContaining({ errcode: "M_INVALID_PARAM" }),
                );
                expect(httpLookups.length).toEqual(0);
            });
        });

        describe.each([["delegateDelayedLeave" as const], ["_unstable_delegateDelayedLeave" as const]])(
            "%s",
            (method) => {
                const body = {
                    url: "wss://livekit.example.com",
                    room_id: "!room:example.com",
                    slot_id: "m.call#ROOM",
                    member_id: "xyzABCDEF10123",
                    delay_id: "1234567890",
                } satisfies LivekitDelegateDelayedLeaveRequest;

                it.each([
                    [{ "org.matrix.msc4195.stable": true }, "/_matrix/client/v1"],
                    [{}, "/_matrix/client/unstable/io.element.msc4195"],
                ])("makes a well-formed request when /versions advertises %j", async (features, prefix) => {
                    unstableFeatures = features;
                    httpLookups = [
                        {
                            method: "POST",
                            path: "/rtc/livekit/delegate_delayed_leave",
                            prefix,
                            expectBody: body,
                            data: {},
                        },
                    ];
                    expect(await client[method](body)).toEqual({});
                    expect(httpLookups.length).toEqual(0);
                });

                it.each([
                    [{ "org.matrix.msc4195.stable": true }, "/_matrix/client/v1"],
                    [{}, "/_matrix/client/unstable/io.element.msc4195"],
                ])("propagates errors from the homeserver", async (features, prefix) => {
                    unstableFeatures = features;
                    httpLookups = [
                        {
                            method: "POST",
                            path: "/rtc/livekit/delegate_delayed_leave",
                            prefix,
                            error: { httpStatus: 404, errcode: "M_NOT_FOUND" },
                        },
                    ];
                    await expect(client[method](body)).rejects.toThrow(
                        expect.objectContaining({ errcode: "M_NOT_FOUND" }),
                    );
                    expect(httpLookups.length).toEqual(0);
                });
            },
        );
    });

    describe("Well-known", () => {
        const A_WELLKNOWN: IClientWellKnown = {
            "m.homeserver": {
                base_url: "https://hs.org",
            },
            "m.identity_server": {
                base_url: "https://is.org",
            },
        };

        let getRawClientConfig: MockInstance<typeof AutoDiscovery.getRawClientConfig>;

        beforeEach(() => {
            getRawClientConfig = vi.spyOn(AutoDiscovery, "getRawClientConfig").mockResolvedValue(A_WELLKNOWN);
        });

        afterEach(() => {
            getRawClientConfig.mockRestore();
        });

        it("caches the well-known value", async () => {
            void client.startClient();

            const value = await client.waitForClientWellKnown();
            expect(value).toStrictEqual(A_WELLKNOWN);

            const cached = client.getClientWellKnown();
            expect(cached).toStrictEqual(A_WELLKNOWN);
        });

        it("does not fetch the well-known when clientWellKnownPollPeriod is undefined", async () => {
            await client.startClient();
            await flushPromises();

            expect(getRawClientConfig).not.toHaveBeenCalled();
            expect(client.getClientWellKnown()).toBeUndefined();
        });

        it("fetches the well-known on startup and polls it when clientWellKnownPollPeriod is set", async () => {
            await client.startClient({ clientWellKnownPollPeriod: 3600 });
            await flushPromises();

            expect(getRawClientConfig).toHaveBeenCalledTimes(1);
            expect(client.getClientWellKnown()).toStrictEqual(A_WELLKNOWN);

            await vi.advanceTimersByTimeAsync(3600 * 1000);
            expect(getRawClientConfig).toHaveBeenCalledTimes(2);

            client.stopClient();
        });
    });

    describe("getUrlPreview", () => {
        it("makes a well-formed request to the new endpoint", async () => {
            client.getVersions = vi.fn().mockResolvedValue({
                versions: ["v1.11"],
            });
            httpLookups = [
                {
                    method: "GET",
                    path: `/media/preview_url`,
                    expectQueryParams: { url: "https://example.org/", ts: "60000" },
                    data: { "og:title": "Test" },
                    prefix: "/_matrix/client/v1",
                },
            ];
            expect(await client.getUrlPreview("https://example.org", 60000)).toEqual({
                "og:title": "Test",
            });
        });
        it("makes a well-formed request to the old endpoint", async () => {
            httpLookups = [
                {
                    method: "GET",
                    path: `/preview_url`,
                    expectQueryParams: { url: "https://example.org/", ts: "60000" },
                    data: { "og:title": "Test" },
                    prefix: "/_matrix/media/v3",
                },
            ];
            expect(await client.getUrlPreview("https://example.org", 60000)).toEqual({
                "og:title": "Test",
            });
        });
    });

    describe("getVersions", () => {
        it("resolves to the fetched versions even if setAccessToken is called while the request is in flight", async () => {
            const baseUrl = "https://versions-test.example.org";
            const firstVersions: IServerVersions = { versions: ["v1.11"], unstable_features: {} };
            const secondVersions: IServerVersions = { versions: ["v1.12"], unstable_features: {} };
            const firstRequest = Promise.withResolvers<IServerVersions>();

            fetchMock
                .getOnce(`${baseUrl}/_matrix/client/versions`, () => firstRequest.promise)
                .getOnce(`${baseUrl}/_matrix/client/versions`, secondVersions);

            const testClient = createClient({ baseUrl, accessToken: "old-access-token" });
            const inFlight = testClient.getVersions();
            await flushPromises();

            testClient.setAccessToken("new-access-token");
            firstRequest.resolve(firstVersions);

            await expect(inFlight).resolves.toEqual(firstVersions);
            await expect(testClient.getVersions()).resolves.toEqual(secondVersions);
            expect(fetchMock.callHistory.calls(`${baseUrl}/_matrix/client/versions`)).toHaveLength(2);
        });
    });
});
