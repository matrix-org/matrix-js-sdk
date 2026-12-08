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

// We have to use EventEmitter here to mock part of the matrix-widget-api
// project, which doesn't know about our TypeEventEmitter implementation at all
import { EventEmitter } from "node:events";
import { type MockedObject, type MockInstance } from "vitest";
import {
    type WidgetApi,
    WidgetApiToWidgetAction,
    MatrixCapabilities,
    type ITurnServer,
    type ISendEventFromWidgetResponseData,
    WidgetApiResponseError,
    UnstableApiVersion,
    type ApiVersion,
    type IRoomEvent,
} from "matrix-widget-api";

import {
    createRoomWidgetClient,
    EventStatus,
    EventType,
    type IEvent,
    MatrixError,
    MsgType,
    UpdateDelayedEventAction,
} from "../../src/matrix";
import {
    MatrixClient,
    ClientEvent,
    type IStartClientOpts,
    type ITurnServer as IClientTurnServer,
} from "../../src/client";
import { AutoDiscovery } from "../../src/autodiscovery";
import { SyncState } from "../../src/sync";
import { type ICapabilities, type RoomWidgetClient } from "../../src/embedded";
import { MatrixEvent } from "../../src/models/event";
import { type ToDeviceBatch } from "../../src/models/ToDeviceMessage";
import { sleep } from "../../src/utils";
import { SlidingSync } from "../../src/sliding-sync";
import { logger } from "../../src/logger";
import { ConnectionError } from "../../src/http-api/errors";
import { UnsupportedDelayedEventsEndpointError, UnsupportedStickyEventsEndpointError } from "../../src/errors";
import { flushPromises } from "../test-utils/flushPromises";
import { RoomStickyEventsEvent, type RoomStickyEventsMap } from "../../src/models/room-sticky-events";

const testOIDCToken = {
    access_token: "12345678",
    expires_in: "10",
    matrix_server_name: "homeserver.oabc",
    token_type: "Bearer",
};

class MockWidgetApi extends EventEmitter {
    public start = vi.fn().mockResolvedValue(undefined);
    public getClientVersions = vi.fn();
    public requestCapability = vi.fn().mockResolvedValue(undefined);
    public hasCapability = vi.fn().mockReturnValue(true);
    public requestCapabilities = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityForRoomTimeline = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToSendEvent = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToReceiveEvent = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToSendMessage = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToReceiveMessage = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToSendState = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToReceiveState = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToSendToDevice = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToReceiveToDevice = vi.fn().mockResolvedValue(undefined);
    public sendRoomEvent = vi.fn(async (eventType: string, content: unknown, roomId?: string, delay?: number) =>
        delay === undefined ? { event_id: `$${Math.random()}` } : { delay_id: `id-${Math.random()}` },
    );
    public sendStateEvent = vi.fn(
        async (eventType: string, stateKey: string, content: unknown, roomId?: string, delay?: number) =>
            delay === undefined ? { event_id: `$${Math.random()}` } : { delay_id: `id-${Math.random()}` },
    );
    public cancelScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);
    public restartScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);
    public sendScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);
    public sendToDevice = vi.fn().mockResolvedValue(undefined);
    public requestOpenIDConnectToken = vi.fn(async () => {
        return testOIDCToken;
    });
    public readStateEvents = vi.fn(async () => []);
    public getTurnServers = vi.fn(async () => []);
    public getRtcTransports = vi.fn(async () => ({ rtc_transports: [] }));
    public requestCapabilityToGetRtcLivekitToken = vi.fn().mockResolvedValue(undefined);
    public requestCapabilityToDelegateRtcLivekitDelayedLeave = vi.fn().mockResolvedValue(undefined);
    public getRtcLivekitToken = vi.fn(async () => ({ jwt: "" }));
    public delegateRtcLivekitDelayedLeave = vi.fn(async () => ({}));
    public sendContentLoaded = vi.fn().mockResolvedValue(undefined);

    public transport = {
        reply: vi.fn(),
        send: vi.fn(),
        sendComplete: vi.fn(),
    };

    /**
     * This mocks the widget's view of what is supported by its environment.
     * @param clientVersions The versions that the widget believes are supported by the host client's widget driver.
     */
    public constructor(clientVersions: ApiVersion[]) {
        super();
        this.getClientVersions.mockResolvedValue(clientVersions);
    }
}

declare module "../../src/types" {
    interface StateEvents {
        "org.example.foo": {
            hello: string;
        };
    }

    interface TimelineEvents {
        "org.matrix.rageshake_request": {
            request_id: number;
        };
    }
}

describe("RoomWidgetClient", () => {
    let widgetApi: MockedObject<WidgetApi>;
    let client: MatrixClient;
    const fetchFn = vi.fn<typeof fetch>();

    beforeEach(() => {
        widgetApi = new MockWidgetApi([UnstableApiVersion.MSC2762_UPDATE_STATE]) as unknown as MockedObject<WidgetApi>;
        fetchFn.mockReset().mockRejectedValue(new TypeError("fetch failed"));
    });

    afterEach(() => {
        client.stopClient();
    });

    const makeClient = async (
        capabilities: ICapabilities,
        sendContentLoaded: boolean | undefined = undefined,
        userId?: string,
        useSlidingSync?: boolean,
    ): Promise<void> => {
        const baseUrl = "https://example.org";
        client = createRoomWidgetClient(
            widgetApi,
            capabilities,
            "!1:example.org",
            { baseUrl, userId, fetchFn },
            sendContentLoaded,
        );
        expect(widgetApi.start).toHaveBeenCalled(); // needs to have been called early in order to not miss messages
        widgetApi.emit("ready");
        await client.startClient(useSlidingSync ? { slidingSync: new SlidingSync("", new Map(), {}, client, 0) } : {});
    };

    describe("events", () => {
        it("sends", async () => {
            await makeClient({ sendEvent: ["org.matrix.rageshake_request"] });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToSendEvent).toHaveBeenCalledWith("org.matrix.rageshake_request");
            await client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 123 });
            expect(widgetApi.sendRoomEvent).toHaveBeenCalledWith(
                "org.matrix.rageshake_request",
                { request_id: 123 },
                "!1:example.org",
                undefined,
                undefined,
            );
        });

        it("send handles wrong field in response", async () => {
            await makeClient({ sendEvent: ["org.matrix.rageshake_request"] });
            widgetApi.sendRoomEvent.mockResolvedValueOnce({
                room_id: "!1:example.org",
                delay_id: `id-${Math.random()}`,
            });
            await expect(
                client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 123 }),
            ).rejects.toThrow();
        });

        it("receives", async () => {
            const event = new MatrixEvent({
                type: "org.matrix.rageshake_request",
                event_id: "$pduhfiidph",
                room_id: "!1:example.org",
                sender: "@alice:example.org",
                content: { request_id: 123 },
            }).getEffectiveEvent();

            await makeClient({ receiveEvent: ["org.matrix.rageshake_request"] });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToReceiveEvent).toHaveBeenCalledWith("org.matrix.rageshake_request");

            const emittedEvent = new Promise<MatrixEvent>((resolve) => client.once(ClientEvent.Event, resolve));
            const emittedSync = new Promise<SyncState>((resolve) => client.once(ClientEvent.Sync, resolve));
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.SendEvent}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, { detail: { data: event } }),
            );

            // The client should've emitted about the received event
            expect((await emittedEvent).getEffectiveEvent()).toEqual(event);
            expect(await emittedSync).toEqual(SyncState.Syncing);
            // It should've also inserted the event into the room object
            const room = client.getRoom("!1:example.org");
            expect(room).not.toBeNull();
            expect(
                room!
                    .getLiveTimeline()
                    .getEvents()
                    .map((e) => e.getEffectiveEvent()),
            ).toEqual([event]);
        });
        describe("local echos", () => {
            const setupRemoteEcho = () => {
                makeClient(
                    {
                        receiveEvent: ["org.matrix.rageshake_request"],
                        sendEvent: ["org.matrix.rageshake_request"],
                    },
                    undefined,
                    "@me:example.org",
                );
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToReceiveEvent).toHaveBeenCalledWith("org.matrix.rageshake_request");
                const injectSpy = vi.spyOn((client as any).syncApi, "injectRoomEvents");
                const widgetSendEmitter = new EventEmitter();
                const widgetSendPromise = new Promise<void>((resolve) =>
                    widgetSendEmitter.once("send", () => resolve()),
                );
                const resolveWidgetSend = () => widgetSendEmitter.emit("send");
                widgetApi.sendRoomEvent.mockImplementation(
                    async (eType, content, roomId): Promise<ISendEventFromWidgetResponseData> => {
                        await widgetSendPromise;
                        return { room_id: "!1:example.org", event_id: "event_id" };
                    },
                );
                return { injectSpy, resolveWidgetSend };
            };
            const remoteEchoEvent = new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, {
                detail: {
                    data: {
                        type: "org.matrix.rageshake_request",

                        room_id: "!1:example.org",
                        event_id: "event_id",
                        sender: "@me:example.org",
                        state_key: "bar",
                        content: { hello: "world" },
                        unsigned: { transaction_id: "1234" },
                    },
                },
                cancelable: true,
            });
            it("get response then local echo", async () => {
                await sleep(600);
                const { injectSpy, resolveWidgetSend } = setupRemoteEcho();

                // Begin by sending an event:
                client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 12 }, "widgetTxId");
                // we do not expect it to be send -- until we call `resolveWidgetSend`
                expect(injectSpy).not.toHaveBeenCalled();

                // We first get the response from the widget
                resolveWidgetSend();
                // We then get the remote echo from the widget
                widgetApi.emit(`action:${WidgetApiToWidgetAction.SendEvent}`, remoteEchoEvent);

                // gets emitted after the event got injected
                await new Promise<void>((resolve) => client.once(ClientEvent.Event, () => resolve()));
                expect(injectSpy).toHaveBeenCalled();

                const call = injectSpy.mock.calls[0] as any;
                const injectedEv = call[3][0];
                expect(injectedEv.getType()).toBe("org.matrix.rageshake_request");
                expect(injectedEv.getUnsigned().transaction_id).toBe("widgetTxId");
            });

            it("get local echo then response", async () => {
                await sleep(600);
                const { injectSpy, resolveWidgetSend } = setupRemoteEcho();

                // Begin by sending an event:
                void client.sendEvent(
                    "!1:example.org",
                    "org.matrix.rageshake_request",
                    { request_id: 12 },
                    "widgetTxId",
                );
                // we do not expect it to be send -- until we call `resolveWidgetSend`
                expect(injectSpy).not.toHaveBeenCalled();

                // We first get the remote echo from the widget
                widgetApi.emit(`action:${WidgetApiToWidgetAction.SendEvent}`, remoteEchoEvent);
                expect(injectSpy).not.toHaveBeenCalled();

                // We then get the response from the widget
                resolveWidgetSend();

                // Gets emitted after the event got injected
                await new Promise<void>((resolve) => client.once(ClientEvent.Event, () => resolve()));
                expect(injectSpy).toHaveBeenCalled();

                const call = injectSpy.mock.calls[0] as any;
                const injectedEv = call[3][0];
                expect(injectedEv.getType()).toBe("org.matrix.rageshake_request");
                expect(injectedEv.getUnsigned().transaction_id).toBe("widgetTxId");
            });
            it("__ local echo then response", async () => {
                await sleep(600);
                const { injectSpy, resolveWidgetSend } = setupRemoteEcho();

                // Begin by sending an event:
                client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 12 }, "widgetTxId");
                // we do not expect it to be send -- until we call `resolveWidgetSend`
                expect(injectSpy).not.toHaveBeenCalled();

                // We first get the remote echo from the widget
                widgetApi.emit(`action:${WidgetApiToWidgetAction.SendEvent}`, remoteEchoEvent);
                const otherRemoteEcho = new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, {
                    detail: { data: { ...remoteEchoEvent.detail.data } },
                });
                otherRemoteEcho.detail.data.unsigned.transaction_id = "4567";
                otherRemoteEcho.detail.data.event_id = "other_id";
                widgetApi.emit(`action:${WidgetApiToWidgetAction.SendEvent}`, otherRemoteEcho);

                // Simulate the wait time while the widget is waiting for a response
                // after we already received the remote echo
                await sleep(20);
                // even after the wait we do not want any event to be injected.
                // we do not know their event_id and cannot know if they are the remote echo
                // where we need to update the txId because they are send by this client
                expect(injectSpy).not.toHaveBeenCalled();
                // We then get the response from the widget
                resolveWidgetSend();

                // Gets emitted after the event got injected
                await new Promise<void>((resolve) => client.once(ClientEvent.Event, () => resolve()));
                // Now we want both events to be injected since we know the txId - event_id match
                expect(injectSpy).toHaveBeenCalled();

                // it has been called with the event sent by ourselves
                const call = injectSpy.mock.calls[0] as any;
                const injectedEv = call[3][0];
                expect(injectedEv.getType()).toBe("org.matrix.rageshake_request");
                expect(injectedEv.getUnsigned().transaction_id).toBe("widgetTxId");

                // It has been called by the event we blocked because of our send right afterwards
                const call2 = injectSpy.mock.calls[1] as any;
                const injectedEv2 = call2[3][0];
                expect(injectedEv2.getType()).toBe("org.matrix.rageshake_request");
                expect(injectedEv2.getUnsigned().transaction_id).toBe("4567");
            });
        });

        it("handles widget errors with generic error data", async () => {
            const error = new Error("failed to send");
            vi.mocked(widgetApi.transport.send).mockRejectedValue(error);

            await makeClient({ sendEvent: ["org.matrix.rageshake_request"] });
            widgetApi.sendRoomEvent.mockImplementation(widgetApi.transport.send as any);

            await expect(
                client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 123 }),
            ).rejects.toThrow(error);
        });

        it("handles widget errors with Matrix API error response data", async () => {
            const errorStatusCode = 400;
            const errorUrl = "http://example.org";
            const errorData = {
                errcode: "M_BAD_JSON",
                error: "Invalid body",
            };

            const widgetError = new WidgetApiResponseError("failed to send", {
                matrix_api_error: {
                    http_status: errorStatusCode,
                    http_headers: {},
                    url: errorUrl,
                    response: errorData,
                },
            });
            const matrixError = new MatrixError(errorData, errorStatusCode, errorUrl, undefined, expect.any(Headers));

            vi.mocked(widgetApi.transport.send).mockRejectedValue(widgetError);

            await makeClient({ sendEvent: ["org.matrix.rageshake_request"] });
            widgetApi.sendRoomEvent.mockImplementation(widgetApi.transport.send as any);

            await expect(
                client.sendEvent("!1:example.org", "org.matrix.rageshake_request", { request_id: 123 }),
            ).rejects.toStrictEqual(matrixError);
        });
    });

    describe("delayed events", () => {
        const delayMs = 2000;
        const delayOpts = { delay: delayMs };

        // The widget must not query feature support from the homeserver directly as it may not
        // be able to reach it from its own origin.
        afterEach(() => {
            // eslint-disable-next-line vitest/no-standalone-expect
            expect(fetchFn).not.toHaveBeenCalled();
        });

        describe("when the host accepts", () => {
            it.each([delayMs, delayOpts])("sends delayed message events", async (delayMsOrOpts) => {
                await makeClient({ sendDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157SendDelayedEvent);
                await client._unstable_sendDelayedEvent(
                    "!1:example.org",
                    delayMsOrOpts,
                    null,
                    "org.matrix.rageshake_request",
                    {
                        request_id: 123,
                    },
                );
                expect(widgetApi.sendRoomEvent).toHaveBeenCalledWith(
                    "org.matrix.rageshake_request",
                    { request_id: 123 },
                    "!1:example.org",
                    delayMs,
                    undefined,
                );
            });

            it.each([delayMs, delayOpts])("sends delayed state events", async (delayMsOrOpts) => {
                await makeClient({
                    sendDelayedEvents: true,
                    sendState: [{ eventType: "org.example.foo", stateKey: "bar" }],
                });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157SendDelayedEvent);
                await client._unstable_sendDelayedStateEvent(
                    "!1:example.org",
                    delayMsOrOpts,
                    "org.example.foo",
                    { hello: "world" },
                    "bar",
                );
                expect(widgetApi.sendStateEvent).toHaveBeenCalledWith(
                    "org.example.foo",
                    "bar",
                    { hello: "world" },
                    "!1:example.org",
                    delayMs,
                );
            });

            describe("parent_delay_id", () => {
                const error = new Error("Scheduling a delayed event with a parent_delay_id is no longer supported");

                it.each([{}, delayOpts])(
                    "rejects sending a delayed message event with a parent_delay_id",
                    async (delayOpts) => {
                        await makeClient({ sendDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                        expect(widgetApi.requestCapability).toHaveBeenCalledWith(
                            MatrixCapabilities.MSC4157SendDelayedEvent,
                        );
                        await expect(
                            client._unstable_sendDelayedEvent(
                                "!1:example.org",
                                { parent_delay_id: "d0", ...delayOpts },
                                null,
                                "org.matrix.rageshake_request",
                                { request_id: 123 },
                            ),
                        ).rejects.toThrow(error);
                    },
                );

                it.each([{}, delayOpts])(
                    "rejects sending a delayed state event with a parent_delay_id",
                    async (delayOpts) => {
                        await makeClient({
                            sendDelayedEvents: true,
                            sendState: [{ eventType: "org.example.foo", stateKey: "bar" }],
                        });
                        expect(widgetApi.requestCapability).toHaveBeenCalledWith(
                            MatrixCapabilities.MSC4157SendDelayedEvent,
                        );
                        await expect(
                            client._unstable_sendDelayedStateEvent(
                                "!1:example.org",
                                { parent_delay_id: "d0", ...delayOpts },
                                "org.example.foo",
                                { hello: "world" },
                                "bar",
                            ),
                        ).rejects.toThrow(error);
                    },
                );
            });

            it("send delayed message events handles wrong field in response", async () => {
                await makeClient({ sendDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                widgetApi.sendRoomEvent.mockResolvedValueOnce({
                    room_id: "!1:example.org",
                    event_id: `$${Math.random()}`,
                });
                await expect(
                    client._unstable_sendDelayedEvent("!1:example.org", 2000, null, "org.matrix.rageshake_request", {
                        request_id: 123,
                    }),
                ).rejects.toThrow();
            });

            it("send delayed state events handles wrong field in response", async () => {
                await makeClient({
                    sendDelayedEvents: true,
                    sendState: [{ eventType: "org.example.foo", stateKey: "bar" }],
                });
                widgetApi.sendStateEvent.mockResolvedValueOnce({
                    room_id: "!1:example.org",
                    event_id: `$${Math.random()}`,
                });
                await expect(
                    client._unstable_sendDelayedStateEvent(
                        "!1:example.org",
                        2000,
                        "org.example.foo",
                        { hello: "world" },
                        "bar",
                    ),
                ).rejects.toThrow();
            });

            it.each([UpdateDelayedEventAction.Cancel, UpdateDelayedEventAction.Restart, UpdateDelayedEventAction.Send])(
                "can %s scheduled delayed events (action in parameter)",
                async (action: UpdateDelayedEventAction) => {
                    await makeClient({ updateDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                    expect(widgetApi.requestCapability).toHaveBeenCalledWith(
                        MatrixCapabilities.MSC4157UpdateDelayedEvent,
                    );
                    await client._unstable_updateDelayedEvent("id", action);
                    let updateDelayedEvent: (delayId: string) => Promise<unknown>;
                    switch (action) {
                        case UpdateDelayedEventAction.Cancel:
                            updateDelayedEvent = widgetApi.cancelScheduledDelayedEvent;
                            break;
                        case UpdateDelayedEventAction.Restart:
                            updateDelayedEvent = widgetApi.restartScheduledDelayedEvent;
                            break;
                        case UpdateDelayedEventAction.Send:
                            updateDelayedEvent = widgetApi.sendScheduledDelayedEvent;
                            break;
                    }
                    expect(updateDelayedEvent).toHaveBeenCalledWith("id");
                },
            );

            it("can cancel scheduled delayed events (action in method)", async () => {
                await makeClient({ updateDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157UpdateDelayedEvent);
                await client._unstable_cancelScheduledDelayedEvent("id");
                expect(widgetApi.cancelScheduledDelayedEvent).toHaveBeenCalledWith("id");
            });

            it("can restart scheduled delayed events (action in method)", async () => {
                await makeClient({ updateDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157UpdateDelayedEvent);
                await client._unstable_restartScheduledDelayedEvent("id");
                expect(widgetApi.restartScheduledDelayedEvent).toHaveBeenCalledWith("id");
            });

            it("can send scheduled delayed events (action in method)", async () => {
                await makeClient({ updateDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157UpdateDelayedEvent);
                await client._unstable_sendScheduledDelayedEvent("id");
                expect(widgetApi.sendScheduledDelayedEvent).toHaveBeenCalledWith("id");
            });
        });

        describe("when the host did not grant the capability", () => {
            it("fails to send delayed events as unsupported", async () => {
                await makeClient({ sendDelayedEvents: true, sendEvent: ["org.matrix.rageshake_request"] });
                widgetApi.hasCapability.mockReturnValue(false);

                await expect(
                    client._unstable_sendDelayedEvent("!1:example.org", 2000, null, "org.matrix.rageshake_request", {
                        request_id: 123,
                    }),
                ).rejects.toThrow(UnsupportedDelayedEventsEndpointError);
                await expect(
                    client._unstable_sendDelayedStateEvent(
                        "!1:example.org",
                        2000,
                        "org.example.foo",
                        { hello: "world" },
                        "bar",
                    ),
                ).rejects.toThrow(UnsupportedDelayedEventsEndpointError);
                expect(widgetApi.hasCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157SendDelayedEvent);
                expect(widgetApi.sendRoomEvent).not.toHaveBeenCalled();
                expect(widgetApi.sendStateEvent).not.toHaveBeenCalled();
            });

            it("fails to update delayed events as unsupported", async () => {
                await makeClient({ updateDelayedEvents: true });
                widgetApi.hasCapability.mockReturnValue(false);

                await expect(
                    client._unstable_updateDelayedEvent("id", UpdateDelayedEventAction.Cancel),
                ).rejects.toThrow(UnsupportedDelayedEventsEndpointError);
                for (const updateDelayedEvent of [
                    client._unstable_cancelScheduledDelayedEvent,
                    client._unstable_restartScheduledDelayedEvent,
                    client._unstable_sendScheduledDelayedEvent,
                ]) {
                    await expect(updateDelayedEvent.call(client, "id")).rejects.toThrow(
                        UnsupportedDelayedEventsEndpointError,
                    );
                }
                expect(widgetApi.hasCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4157UpdateDelayedEvent);
                expect(widgetApi.cancelScheduledDelayedEvent).not.toHaveBeenCalled();
                expect(widgetApi.restartScheduledDelayedEvent).not.toHaveBeenCalled();
                expect(widgetApi.sendScheduledDelayedEvent).not.toHaveBeenCalled();
            });
        });

        describe("when the host answers with an error", () => {
            const sendDelayedEvent = (): Promise<unknown> =>
                client._unstable_sendDelayedEvent("!1:example.org", 2000, null, "org.matrix.rageshake_request", {
                    request_id: 123,
                });
            const sendDelayedStateEvent = (): Promise<unknown> =>
                client._unstable_sendDelayedStateEvent(
                    "!1:example.org",
                    2000,
                    "org.example.foo",
                    { hello: "world" },
                    "bar",
                );
            /**
             * Starts a client whose host answers every request with an error, delivered the way the widget's
             * transport delivers it. The client wraps the transport on creation, so the error is set up before
             * and the widget API methods are routed through the wrapper after.
             */
            const hostError = async (data: WidgetApiResponseError["data"]): Promise<void> => {
                const error = new WidgetApiResponseError("Error sending event", data);
                vi.mocked(widgetApi.transport.send).mockRejectedValue(error);
                await makeClient({
                    sendDelayedEvents: true,
                    updateDelayedEvents: true,
                    sendEvent: ["org.matrix.rageshake_request"],
                    sendState: [{ eventType: "org.example.foo", stateKey: "bar" }],
                });
                for (const method of [
                    widgetApi.sendRoomEvent,
                    widgetApi.sendStateEvent,
                    widgetApi.cancelScheduledDelayedEvent,
                    widgetApi.restartScheduledDelayedEvent,
                    widgetApi.sendScheduledDelayedEvent,
                ]) {
                    method.mockImplementation(widgetApi.transport.send as any);
                }
            };
            const matrixApiError = (errcode: string, httpStatus: number): WidgetApiResponseError["data"] => ({
                matrix_api_error: {
                    http_status: httpStatus,
                    http_headers: {},
                    url: "http://example.org",
                    response: { errcode, error: errcode },
                },
            });

            it("reports a homeserver without the delayed events API as unsupported", async () => {
                // Synapse answers an unknown route with a 404 M_UNRECOGNIZED
                await hostError(matrixApiError("M_UNRECOGNIZED", 404));

                for (const [request, clientEndpoint] of [
                    [sendDelayedEvent, "sendDelayedEvent"],
                    [sendDelayedStateEvent, "sendDelayedStateEvent"],
                    [
                        () => client._unstable_updateDelayedEvent("id", UpdateDelayedEventAction.Cancel),
                        "updateDelayedEvent",
                    ],
                    [() => client._unstable_cancelScheduledDelayedEvent("id"), "cancelScheduledDelayedEvent"],
                    [() => client._unstable_restartScheduledDelayedEvent("id"), "restartScheduledDelayedEvent"],
                    [() => client._unstable_sendScheduledDelayedEvent("id"), "sendScheduledDelayedEvent"],
                ] as const) {
                    const promise = request();
                    await expect(promise).rejects.toThrow(UnsupportedDelayedEventsEndpointError);
                    await expect(promise).rejects.toMatchObject({
                        clientEndpoint,
                        cause: expect.any(MatrixError),
                    });
                }
            });

            it("passes on any other error from the homeserver as a MatrixError", async () => {
                // The membership manager decides what to retry, so nothing may be reported as unsupported:
                // that would make it give up on delayed events for good
                await hostError(matrixApiError("M_FORBIDDEN", 403));

                const promise = sendDelayedStateEvent();
                await expect(promise).rejects.toBeInstanceOf(MatrixError);
                await expect(promise).rejects.toMatchObject({ errcode: "M_FORBIDDEN", httpStatus: 403 });
                await expect(client._unstable_cancelScheduledDelayedEvent("id")).rejects.toBeInstanceOf(MatrixError);
            });

            it("passes on a host error without Matrix API error details as it is", async () => {
                // The host only attaches Matrix API error details to errors from the homeserver; its own
                // failures, e.g. a connection error, arrive without them and may well be transient
                await hostError({});

                await expect(sendDelayedEvent()).rejects.toBeInstanceOf(WidgetApiResponseError);
                await expect(client._unstable_restartScheduledDelayedEvent("id")).rejects.toBeInstanceOf(
                    WidgetApiResponseError,
                );
            });

            it("reports a widget API timeout as a connection error", async () => {
                await makeClient({ updateDelayedEvents: true });
                widgetApi.restartScheduledDelayedEvent.mockRejectedValue(new Error("Request timed out"));

                await expect(client._unstable_restartScheduledDelayedEvent("id")).rejects.toThrow(ConnectionError);
            });
        });

        describe("sticky delayed events", () => {
            const sendStickyDelayedEvent = (): Promise<unknown> =>
                client._unstable_sendStickyDelayedEvent(
                    "!1:example.org",
                    1000,
                    delayMs,
                    null,
                    "org.matrix.rageshake_request",
                    { request_id: 123, msc4354_sticky_key: "key" },
                );

            it("sends sticky delayed events", async () => {
                await makeClient({
                    sendDelayedEvents: true,
                    sendSticky: true,
                    sendEvent: ["org.matrix.rageshake_request"],
                });
                widgetApi.sendRoomEvent.mockResolvedValue({ room_id: "!1:example.org", delay_id: "id" });

                await expect(sendStickyDelayedEvent()).resolves.toEqual({ delay_id: "id" });
                expect(widgetApi.sendRoomEvent).toHaveBeenCalledWith(
                    "org.matrix.rageshake_request",
                    { request_id: 123, msc4354_sticky_key: "key" },
                    "!1:example.org",
                    delayMs,
                    1000,
                );
            });

            it("fails as unsupported without the capability to send delayed events", async () => {
                await makeClient({
                    sendDelayedEvents: true,
                    sendSticky: true,
                    sendEvent: ["org.matrix.rageshake_request"],
                });
                widgetApi.hasCapability.mockImplementation(
                    (capability) => capability !== MatrixCapabilities.MSC4157SendDelayedEvent,
                );

                await expect(sendStickyDelayedEvent()).rejects.toThrow(UnsupportedDelayedEventsEndpointError);
                expect(widgetApi.sendRoomEvent).not.toHaveBeenCalled();
            });

            it("fails as unsupported without the capability to send sticky events", async () => {
                await makeClient({
                    sendDelayedEvents: true,
                    sendSticky: true,
                    sendEvent: ["org.matrix.rageshake_request"],
                });
                widgetApi.hasCapability.mockImplementation(
                    (capability) => capability !== MatrixCapabilities.MSC4407SendStickyEvent,
                );

                await expect(sendStickyDelayedEvent()).rejects.toThrow(UnsupportedStickyEventsEndpointError);
                expect(widgetApi.sendRoomEvent).not.toHaveBeenCalled();
            });
        });
    });

    describe("initialization", () => {
        it("requests permissions for specific message types", async () => {
            await makeClient({ sendMessage: [MsgType.Text], receiveMessage: [MsgType.Text] });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToSendMessage).toHaveBeenCalledWith(MsgType.Text);
            expect(widgetApi.requestCapabilityToReceiveMessage).toHaveBeenCalledWith(MsgType.Text);
        });

        it("requests permissions for all message types", async () => {
            await makeClient({ sendMessage: true, receiveMessage: true });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToSendMessage).toHaveBeenCalledWith();
            expect(widgetApi.requestCapabilityToReceiveMessage).toHaveBeenCalledWith();
        });

        it("sends content loaded when configured", async () => {
            await makeClient({});
            expect(widgetApi.sendContentLoaded).toHaveBeenCalled();
        });

        it("does not sent content loaded when configured", async () => {
            await makeClient({}, false);
            expect(widgetApi.sendContentLoaded).not.toHaveBeenCalled();
        });
        // No point in testing sending and receiving since it's done exactly the
        // same way as non-message events
    });

    describe("state events", () => {
        const event = new MatrixEvent({
            type: "org.example.foo",
            event_id: "$sfkjfsksdkfsd",
            room_id: "!1:example.org",
            sender: "@alice:example.org",
            state_key: "bar",
            content: { hello: "world" },
        }).getEffectiveEvent();

        it("sends", async () => {
            await makeClient({ sendState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToSendState).toHaveBeenCalledWith("org.example.foo", "bar");
            await client.sendStateEvent("!1:example.org", "org.example.foo", { hello: "world" }, "bar");
            expect(widgetApi.sendStateEvent).toHaveBeenCalledWith(
                "org.example.foo",
                "bar",
                { hello: "world" },
                "!1:example.org",
            );
        });

        it("send handles incorrect response", async () => {
            await makeClient({ sendState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
            widgetApi.sendStateEvent.mockResolvedValueOnce({
                room_id: "!1:example.org",
                delay_id: `id-${Math.random()}`,
            });
            await expect(
                client.sendStateEvent("!1:example.org", "org.example.foo", { hello: "world" }, "bar"),
            ).rejects.toThrow();
        });

        it("receives", async () => {
            const init = makeClient({ receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
            expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
            expect(widgetApi.requestCapabilityToReceiveState).toHaveBeenCalledWith("org.example.foo", "bar");
            // Client needs to be told that the room state is loaded
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.UpdateState}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.UpdateState}`, { detail: { data: { state: [] } } }),
            );
            await init;

            const emittedEvent = new Promise<MatrixEvent>((resolve) => client.once(ClientEvent.Event, resolve));
            const emittedSync = new Promise<SyncState>((resolve) => client.once(ClientEvent.Sync, resolve));
            // Let's assume that a state event comes in but it doesn't actually
            // update the state of the room just yet (maybe it's unauthorized)
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.SendEvent}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, { detail: { data: event } }),
            );

            // The client should've emitted about the received event
            expect((await emittedEvent).getEffectiveEvent()).toEqual(event);
            expect(await emittedSync).toEqual(SyncState.Syncing);
            // However it should not have changed the room state
            const room = client.getRoom("!1:example.org");
            expect(room!.currentState.getStateEvents("org.example.foo", "bar")).toBe(null);

            // Now assume that the state event becomes favored by state
            // resolution for whatever reason and enters into the current state
            // of the room
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.UpdateState}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.UpdateState}`, {
                    detail: { data: { state: [event] } },
                }),
            );
            // Allow the getClientVersions promise to resolve
            await flushPromises();
            // It should now have changed the room state
            expect(room!.currentState.getStateEvents("org.example.foo", "bar")?.getEffectiveEvent()).toEqual(event);
        });

        describe("without support for update_state", () => {
            beforeEach(() => {
                widgetApi = new MockWidgetApi([]) as unknown as MockedObject<WidgetApi>;
            });

            it("receives", async () => {
                await makeClient({ receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToReceiveState).toHaveBeenCalledWith("org.example.foo", "bar");

                const emittedEvent = new Promise<MatrixEvent>((resolve) => client.once(ClientEvent.Event, resolve));
                const emittedSync = new Promise<SyncState>((resolve) => client.once(ClientEvent.Sync, resolve));
                widgetApi.emit(
                    `action:${WidgetApiToWidgetAction.SendEvent}`,
                    new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, { detail: { data: event } }),
                );

                // The client should've emitted about the received event
                expect((await emittedEvent).getEffectiveEvent()).toEqual(event);
                expect(await emittedSync).toEqual(SyncState.Syncing);
                // It should've also inserted the event into the room object
                const room = client.getRoom("!1:example.org");
                expect(room).not.toBeNull();
                expect(room!.currentState.getStateEvents("org.example.foo", "bar")?.getEffectiveEvent()).toEqual(event);
            });

            it("does not receive with sliding sync (update_state is needed for sliding sync)", async () => {
                await makeClient(
                    { receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] },
                    undefined,
                    undefined,
                    true,
                );
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToReceiveState).toHaveBeenCalledWith("org.example.foo", "bar");

                const emittedEvent = new Promise<MatrixEvent>((resolve) => client.once(ClientEvent.Event, resolve));
                const emittedSync = new Promise<SyncState>((resolve) => client.once(ClientEvent.Sync, resolve));
                const logSpy = vi.spyOn(logger, "error");
                widgetApi.emit(
                    `action:${WidgetApiToWidgetAction.SendEvent}`,
                    new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, { detail: { data: event } }),
                );

                // The client should've emitted about the received event
                expect((await emittedEvent).getEffectiveEvent()).toEqual(event);
                expect(await emittedSync).toEqual(SyncState.Syncing);

                // The incompatibility of sliding sync without update_state to get logged.
                expect(logSpy).toHaveBeenCalledWith(
                    "slididng sync cannot be used in widget mode if the client widget driver does not support the version: 'org.matrix.msc2762_update_state'",
                );
                // It should not have inserted the event into the room object
                const room = client.getRoom("!1:example.org");
                expect(room).not.toBeNull();
                expect(room!.currentState.getStateEvents("org.example.foo", "bar")).toEqual(null);
            });

            it("backfills", async () => {
                widgetApi.readStateEvents.mockImplementation(async (eventType, limit, stateKey) =>
                    eventType === "org.example.foo" && (limit ?? Infinity) > 0 && stateKey === "bar"
                        ? [event as IRoomEvent]
                        : [],
                );

                await makeClient({ receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToReceiveState).toHaveBeenCalledWith("org.example.foo", "bar");

                const room = client.getRoom("!1:example.org");
                expect(room).not.toBeNull();
                expect(room!.currentState.getStateEvents("org.example.foo", "bar")?.getEffectiveEvent()).toEqual(event);
            });
            it("backfills with sliding sync", async () => {
                widgetApi.readStateEvents.mockImplementation(async (eventType, limit, stateKey) =>
                    eventType === "org.example.foo" && (limit ?? Infinity) > 0 && stateKey === "bar"
                        ? [event as IRoomEvent]
                        : [],
                );
                await makeClient(
                    { receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] },
                    undefined,
                    undefined,
                    true,
                );
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToReceiveState).toHaveBeenCalledWith("org.example.foo", "bar");

                const room = client.getRoom("!1:example.org");
                expect(room).not.toBeNull();
                expect(room!.currentState.getStateEvents("org.example.foo", "bar")?.getEffectiveEvent()).toEqual(event);
            });
        });

        it("ignores state updates for other rooms", async () => {
            const init = makeClient({ receiveState: [{ eventType: "org.example.foo", stateKey: "bar" }] });
            // Client needs to be told that the room state is loaded
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.UpdateState}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.UpdateState}`, { detail: { data: { state: [] } } }),
            );
            await init;

            // Now a room we're not interested in receives a state update
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.UpdateState}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.UpdateState}`, {
                    detail: { data: { state: [{ ...event, room_id: "!other-room:example.org" }] } },
                }),
            );
            // No change to the room state
            for (const room of client.getRooms()) {
                expect(room.currentState.getStateEvents("org.example.foo", "bar")).toBe(null);
            }
        });
    });

    describe("sticky events", () => {
        describe("when supported", () => {
            const doesServerSupportUnstableFeatureMock = vi.fn((feature) =>
                Promise.resolve(feature === "org.matrix.msc4354"),
            );

            beforeAll(() => {
                MatrixClient.prototype.doesServerSupportUnstableFeature = doesServerSupportUnstableFeatureMock;
            });

            afterAll(() => {
                doesServerSupportUnstableFeatureMock.mockReset();
            });

            it("requests capabilities when set", async () => {
                await makeClient({ sendSticky: true, receiveSticky: true });
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4407SendStickyEvent);
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4407ReceiveStickyEvent);
            });

            it("does not request capabilities when unset", async () => {
                await makeClient({});
                expect(widgetApi.requestCapability).not.toHaveBeenCalledWith(MatrixCapabilities.MSC4407SendStickyEvent);
                expect(widgetApi.requestCapability).not.toHaveBeenCalledWith(
                    MatrixCapabilities.MSC4407ReceiveStickyEvent,
                );
            });

            it("sends", async () => {
                await makeClient({ sendEvent: [EventType.RTCMembershipStable], sendSticky: true });
                expect(widgetApi.requestCapabilityForRoomTimeline).toHaveBeenCalledWith("!1:example.org");
                expect(widgetApi.requestCapabilityToSendEvent).toHaveBeenCalledWith(EventType.RTCMembershipStable);
                expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4407SendStickyEvent);
                doesServerSupportUnstableFeatureMock.mockClear();
                await client._unstable_sendStickyEvent("!1:example.org", 2000, null, EventType.RTCMembershipStable, {
                    slot_id: "m.call#ROOM",
                    member: { id: "test", membership: "leave" },
                    msc4354_sticky_key: "test",
                });
                expect(widgetApi.sendRoomEvent).toHaveBeenCalledWith(
                    EventType.RTCMembershipStable,
                    { slot_id: "m.call#ROOM", member: { id: "test", membership: "leave" }, msc4354_sticky_key: "test" },
                    "!1:example.org",
                    undefined,
                    2000,
                );
                // The host's capability grant is what matters for a widget, not the homeserver's feature list.
                expect(widgetApi.hasCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4407SendStickyEvent);
                expect(doesServerSupportUnstableFeatureMock).not.toHaveBeenCalled();
            });

            it.each([0, -1000, 1.5])("rejects a sticky duration of %s", async (duration) => {
                await makeClient({ sendEvent: [EventType.RTCMembershipStable], sendSticky: true });
                await expect(
                    client._unstable_sendStickyEvent("!1:example.org", duration, null, EventType.RTCMembershipStable, {
                        slot_id: "m.call#ROOM",
                        member: { id: "test", membership: "leave" },
                        msc4354_sticky_key: "test",
                    }),
                ).rejects.toThrow("Sticky duration must be a positive integer");
                expect(widgetApi.sendRoomEvent).not.toHaveBeenCalled();
            });

            it("receives (adds, updates, then removes when redacted)", async () => {
                await makeClient({ receiveEvent: [EventType.RTCMembershipStable, EventType.RoomRedaction] });
                const room = client.getRoom("!1:example.org")!;

                function expectStickyEvents(events: IEvent[]) {
                    expect([...room._unstable_getStickyEvents()].map((e) => e.getEffectiveEvent())).toEqual(events);
                }

                async function sendAndExpectStickyUpdate(
                    eventToSend: IEvent,
                    added: IEvent[],
                    updated: { current: IEvent; previous: IEvent }[],
                    removed: IEvent[],
                ) {
                    const emittedStickyUpdate = new Promise<
                        Parameters<RoomStickyEventsMap[RoomStickyEventsEvent.Update]>
                    >((resolve) => room.once(RoomStickyEventsEvent.Update, (...args) => resolve(args)));

                    widgetApi.emit(
                        `action:${WidgetApiToWidgetAction.SendEvent}`,
                        new CustomEvent(`action:${WidgetApiToWidgetAction.SendEvent}`, {
                            detail: { data: eventToSend },
                        }),
                    );

                    const [addedReceived, updatedReceived, removedReceived] = await emittedStickyUpdate;
                    expect(addedReceived.map((e) => e.getEffectiveEvent())).toEqual(added);
                    expect(
                        updatedReceived.map(({ current, previous }) => ({
                            current: current.getEffectiveEvent(),
                            previous: previous.getEffectiveEvent(),
                        })),
                    ).toEqual(updated);
                    expect(removedReceived.map((e) => e.getEffectiveEvent())).toEqual(removed);
                }

                // First, add a new sticky event to the map. The client should emit.
                const event1 = new MatrixEvent({
                    type: EventType.RTCMembershipStable,
                    event_id: "$pduhfiidph",
                    room_id: "!1:example.org",
                    sender: "@alice:example.org",
                    msc4354_sticky: { duration_ms: 1200000 },
                    content: {
                        slot_id: "m.call#ROOM",
                        member: { id: "test", membership: "leave" },
                        msc4354_sticky_key: "test",
                    },
                }).getEffectiveEvent();
                await sendAndExpectStickyUpdate(event1, [event1], [], []);
                // It should remain cached in the sticky map
                expectStickyEvents([event1]);

                // Next, update the same key in the sticky map
                const event2 = new MatrixEvent({
                    type: EventType.RTCMembershipStable,
                    event_id: "$zshgyutptfh",
                    room_id: "!1:example.org",
                    sender: "@alice:example.org",
                    msc4354_sticky: { duration_ms: 1200000 },
                    content: {
                        slot_id: "m.call#ROOM",
                        member: { id: "test", membership: "leave" },
                        msc4354_sticky_key: "test",
                    },
                }).getEffectiveEvent();
                await sendAndExpectStickyUpdate(event2, [], [{ current: event2, previous: event1 }], []);
                expectStickyEvents([event2]);

                // Next, redact the second event. Because it has the first as a predecessor, the map should revert to
                // the first event.
                const redaction1 = new MatrixEvent({
                    type: EventType.RoomRedaction,
                    event_id: "$cimoexnvz",
                    room_id: "!1:example.org",
                    sender: "@alice:example.org",
                    redacts: event2.event_id,
                    content: { redacts: event2.event_id },
                }).getEffectiveEvent();
                await sendAndExpectStickyUpdate(redaction1, [], [{ current: event1, previous: event2 }], []);
                expectStickyEvents([event1]);

                // Finally, redact the first event. Now everything should be gone from the map.
                const redaction2 = new MatrixEvent({
                    type: EventType.RoomRedaction,
                    event_id: "$drgzmenlh",
                    room_id: "!1:example.org",
                    sender: "@alice:example.org",
                    redacts: event1.event_id,
                    content: { redacts: event1.event_id },
                }).getEffectiveEvent();
                await sendAndExpectStickyUpdate(redaction2, [], [], [event1]);
                expectStickyEvents([]);
            });
        });

        describe("when unsupported", () => {
            it("fails to send when the host withheld the capability", async () => {
                // For a widget, support is decided by the host's capability grant rather than by the
                // homeserver, and a missing grant is reported like a missing server feature.
                await makeClient({ sendEvent: [EventType.RTCMembershipStable], sendSticky: true });
                widgetApi.hasCapability.mockReturnValue(false);
                await expect(
                    client._unstable_sendStickyEvent("!1:example.org", 2000, null, EventType.RTCMembershipStable, {
                        slot_id: "m.call#ROOM",
                        member: { id: "test", membership: "leave" },
                        msc4354_sticky_key: "test",
                    }),
                ).rejects.toThrow(UnsupportedStickyEventsEndpointError);
                expect(widgetApi.sendRoomEvent).not.toHaveBeenCalled();
            });

            it("fails as unsupported when the host refuses without Matrix API error details", async () => {
                // The host granted the capability but can't actually send sticky events, e.g. because its
                // homeserver lacks MSC4354. No request reached the homeserver, so the error carries no
                // Matrix API error details.
                const hostError = new WidgetApiResponseError("Error sending event", {});
                vi.mocked(widgetApi.transport.send).mockRejectedValue(hostError);

                await makeClient({ sendEvent: [EventType.RTCMembershipStable], sendSticky: true });
                widgetApi.sendRoomEvent.mockImplementation(widgetApi.transport.send as any);
                const cancelPendingEvent = vi.spyOn(client, "cancelPendingEvent");

                const promise = client._unstable_sendStickyEvent(
                    "!1:example.org",
                    2000,
                    null,
                    EventType.RTCMembershipStable,
                    { slot_id: "m.call#ROOM", member: { id: "test", membership: "leave" }, msc4354_sticky_key: "test" },
                );
                await expect(promise).rejects.toThrow(UnsupportedStickyEventsEndpointError);
                await expect(promise).rejects.toMatchObject({ clientEndpoint: "sendStickyEvent", cause: hostError });

                // The local echo of the failed sticky event was dropped rather than left behind as unsent,
                // since callers send a regular event in its place.
                expect(cancelPendingEvent).toHaveBeenCalledTimes(1);
                const room = client.getRoom("!1:example.org")!;
                expect(
                    room
                        .getLiveTimeline()
                        .getEvents()
                        .filter((e) => e.status === EventStatus.NOT_SENT),
                ).toEqual([]);
            });

            it("rethrows a refusal that carries Matrix API error details", async () => {
                // Matrix API error details only accompany errors from requests the host made to the
                // homeserver, so this one came from the homeserver rather than from a host unable to
                // send sticky events. It must not trigger a fallback to a regular event.
                const errorStatusCode = 403;
                const errorUrl = "http://example.org";
                const errorData = { errcode: "M_FORBIDDEN", error: "Forbidden" };
                const widgetError = new WidgetApiResponseError("Error sending event", {
                    matrix_api_error: {
                        http_status: errorStatusCode,
                        http_headers: {},
                        url: errorUrl,
                        response: errorData,
                    },
                });
                const matrixError = new MatrixError(
                    errorData,
                    errorStatusCode,
                    errorUrl,
                    undefined,
                    expect.any(Headers),
                );
                vi.mocked(widgetApi.transport.send).mockRejectedValue(widgetError);

                await makeClient({ sendEvent: [EventType.RTCMembershipStable], sendSticky: true });
                widgetApi.sendRoomEvent.mockImplementation(widgetApi.transport.send as any);

                await expect(
                    client._unstable_sendStickyEvent("!1:example.org", 2000, null, EventType.RTCMembershipStable, {
                        slot_id: "m.call#ROOM",
                        member: { id: "test", membership: "leave" },
                        msc4354_sticky_key: "test",
                    }),
                ).rejects.toStrictEqual(matrixError);
            });
        });
    });

    describe("to-device messages", () => {
        const unencryptedContentMap = new Map([
            ["@alice:example.org", new Map([["*", { hello: "alice!" }]])],
            ["@bob:example.org", new Map([["bobDesktop", { hello: "bob!" }]])],
        ]);

        const expectedRequestData = {
            ["@alice:example.org"]: { ["*"]: { hello: "alice!" } },
            ["@bob:example.org"]: { ["bobDesktop"]: { hello: "bob!" } },
        };

        const encryptedContentMap = new Map<string, Map<string, object>>([
            ["@alice:example.org", new Map([["aliceMobile", { hello: "alice!" }]])],
            ["@bob:example.org", new Map([["bobDesktop", { hello: "bob!" }]])],
        ]);

        it("sends unencrypted (sendToDeviceViaWidgetApi)", async () => {
            await makeClient({ sendToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToSendToDevice).toHaveBeenCalledWith("org.example.foo");

            await (client as RoomWidgetClient).sendToDeviceViaWidgetApi(
                "org.example.foo",
                false,
                unencryptedContentMap,
            );
            expect(widgetApi.sendToDevice).toHaveBeenCalledWith("org.example.foo", false, expectedRequestData);
        });

        it("sends unencrypted (sendToDevice)", async () => {
            await makeClient({ sendToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToSendToDevice).toHaveBeenCalledWith("org.example.foo");

            await client.sendToDevice("org.example.foo", unencryptedContentMap);
            expect(widgetApi.sendToDevice).toHaveBeenCalledWith("org.example.foo", false, expectedRequestData);
        });

        it("sends unencrypted (queueToDevice)", async () => {
            await makeClient({ sendToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToSendToDevice).toHaveBeenCalledWith("org.example.foo");

            const batch: ToDeviceBatch = {
                eventType: "org.example.foo",
                batch: [
                    { userId: "@alice:example.org", deviceId: "*", payload: { hello: "alice!" } },
                    { userId: "@bob:example.org", deviceId: "bobDesktop", payload: { hello: "bob!" } },
                ],
            };
            await client.queueToDevice(batch);
            expect(widgetApi.sendToDevice).toHaveBeenCalledWith("org.example.foo", false, expectedRequestData);
        });

        it("sends encrypted (encryptAndSendToDevice)", async () => {
            await makeClient({ sendToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToSendToDevice).toHaveBeenCalledWith("org.example.foo");

            const payload = { hello: "world" };
            const embeddedClient = client as RoomWidgetClient;
            await embeddedClient.encryptAndSendToDevice(
                "org.example.foo",
                [
                    { userId: "@alice:example.org", deviceId: "aliceWeb" },
                    { userId: "@bob:example.org", deviceId: "bobDesktop" },
                ],
                payload,
            );
            expect(widgetApi.sendToDevice).toHaveBeenCalledWith("org.example.foo", true, {
                "@alice:example.org": { aliceWeb: payload },
                "@bob:example.org": { bobDesktop: payload },
            });
        });

        it("sends encrypted (sendToDeviceViaWidgetApi)", async () => {
            await makeClient({ sendToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToSendToDevice).toHaveBeenCalledWith("org.example.foo");

            await (client as RoomWidgetClient).sendToDeviceViaWidgetApi("org.example.foo", true, encryptedContentMap);
            expect(widgetApi.sendToDevice).toHaveBeenCalledWith("org.example.foo", true, {
                "@alice:example.org": { aliceMobile: { hello: "alice!" } },
                "@bob:example.org": { bobDesktop: { hello: "bob!" } },
            });
        });

        it.each([
            { encrypted: false, title: "unencrypted" },
            { encrypted: true, title: "encrypted" },
        ])("receives $title", async ({ encrypted }) => {
            await makeClient({ receiveToDevice: ["org.example.foo"] });
            expect(widgetApi.requestCapabilityToReceiveToDevice).toHaveBeenCalledWith("org.example.foo");

            const event = {
                type: "org.example.foo",
                sender: "@alice:example.org",
                encrypted,
                content: { hello: "world" },
            };

            const emittedEvent = new Promise<MatrixEvent>((resolve) => client.once(ClientEvent.ToDeviceEvent, resolve));
            const emittedSync = new Promise<SyncState>((resolve) => client.once(ClientEvent.Sync, resolve));
            widgetApi.emit(
                `action:${WidgetApiToWidgetAction.SendToDevice}`,
                new CustomEvent(`action:${WidgetApiToWidgetAction.SendToDevice}`, { detail: { data: event } }),
            );

            expect((await emittedEvent).getEffectiveEvent()).toEqual({
                type: event.type,
                sender: event.sender,
                content: event.content,
            });
            expect((await emittedEvent).isEncrypted()).toEqual(encrypted);
            expect(await emittedSync).toEqual(SyncState.Syncing);
        });
    });

    describe("oauth2 token", () => {
        it("requests an oauth2 token", async () => {
            await makeClient({});
            expect(await client.getOpenIdToken()).toStrictEqual(testOIDCToken);
        });

        it("handles widget errors with generic error data", async () => {
            const error = new Error("failed to get token");
            vi.mocked(widgetApi.transport.sendComplete).mockRejectedValue(error);

            await makeClient({});
            widgetApi.requestOpenIDConnectToken.mockImplementation(widgetApi.transport.sendComplete as any);

            await expect(client.getOpenIdToken()).rejects.toThrow(error);
        });

        it("handles widget errors with Matrix API error response data", async () => {
            const errorStatusCode = 400;
            const errorUrl = "http://example.org";
            const errorData = {
                errcode: "M_UNKNOWN",
                error: "Bad request",
            };

            const widgetError = new WidgetApiResponseError("failed to get token", {
                matrix_api_error: {
                    http_status: errorStatusCode,
                    http_headers: {},
                    url: errorUrl,
                    response: errorData,
                },
            });
            const matrixError = new MatrixError(errorData, errorStatusCode, errorUrl, undefined, expect.any(Headers));

            vi.mocked(widgetApi.transport.sendComplete).mockRejectedValue(widgetError);

            await makeClient({});
            widgetApi.requestOpenIDConnectToken.mockImplementation(widgetApi.transport.sendComplete as any);

            await expect(client.getOpenIdToken()).rejects.toThrow(matrixError);
        });
    });

    it("gets TURN servers", async () => {
        const server1: ITurnServer = {
            uris: [
                "turn:turn.example.com:3478?transport=udp",
                "turn:10.20.30.40:3478?transport=tcp",
                "turns:10.20.30.40:443?transport=tcp",
            ],
            username: "1443779631:@user:example.com",
            password: "JlKfBy1QwLrO20385QyAtEyIv0=",
        };
        const server2: ITurnServer = {
            uris: [
                "turn:turn.example.com:3478?transport=udp",
                "turn:10.20.30.40:3478?transport=tcp",
                "turns:10.20.30.40:443?transport=tcp",
            ],
            username: "1448999322:@user:example.com",
            password: "hunter2",
        };
        const clientServer1: IClientTurnServer = {
            urls: server1.uris,
            username: server1.username,
            credential: server1.password,
        };
        const clientServer2: IClientTurnServer = {
            urls: server2.uris,
            username: server2.username,
            credential: server2.password,
        };

        let emitServer2: () => void;
        const getServer2 = new Promise<ITurnServer>((resolve) => (emitServer2 = () => resolve(server2)));
        widgetApi.getTurnServers.mockImplementation(async function* () {
            yield server1;
            yield await getServer2;
        });

        await makeClient({ turnServers: true });
        expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC3846TurnServers);

        // The first server should've arrived immediately
        expect(client.getTurnServers()).toEqual([clientServer1]);

        // Subsequent servers arrive asynchronously and should emit an event
        const emittedServer = new Promise<IClientTurnServer[]>((resolve) =>
            client.once(ClientEvent.TurnServers, resolve),
        );
        emitServer2!();
        expect(await emittedServer).toEqual([clientServer2]);
        expect(client.getTurnServers()).toEqual([clientServer2]);
    });

    describe("RTC transports", () => {
        const transport = { type: "livekit", livekit_service_url: "https://livekit-jwt.example.com" };

        it("requests the capability when opted in", async () => {
            await makeClient({ rtcTransports: true });
            expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4515RtcTransports);
        });

        it("does not request the capability when not opted in", async () => {
            await makeClient({});
            expect(widgetApi.requestCapability).not.toHaveBeenCalledWith(MatrixCapabilities.MSC4515RtcTransports);
        });

        it("gets RTC transports from the host", async () => {
            widgetApi.getRtcTransports.mockResolvedValue({ rtc_transports: [transport] });

            await makeClient({ rtcTransports: true });
            expect(await client.getRTCTransports()).toEqual([transport]);
            expect(widgetApi.getRtcTransports).toHaveBeenCalled();
        });

        it("propagates errors from the host", async () => {
            const error = new Error("Missing capability");
            widgetApi.getRtcTransports.mockRejectedValue(error);

            await makeClient({ rtcTransports: true });
            await expect(client.getRTCTransports()).rejects.toThrow(error);
        });

        it("maps a widget timeout to a ConnectionError", async () => {
            widgetApi.getRtcTransports.mockRejectedValue(new Error("Request timed out"));

            await makeClient({ rtcTransports: true });
            await expect(client.getRTCTransports()).rejects.toThrow(ConnectionError);
        });
    });

    describe("LiveKit token", () => {
        const body = {
            url: "wss://livekit.example.org",
            room_id: "!1:example.org",
            slot_id: "m.call#ROOM",
            member_id: "xyzABCDEF10123",
        };

        it("requests the capability when opted in", async () => {
            await makeClient({ rtcLivekitGetToken: true });
            expect(widgetApi.requestCapability).toHaveBeenCalledWith(MatrixCapabilities.MSC4533RtcLivekitGetToken);
        });

        it("does not request the capability when not opted in", async () => {
            await makeClient({});
            expect(widgetApi.requestCapability).not.toHaveBeenCalledWith(MatrixCapabilities.MSC4533RtcLivekitGetToken);
        });

        it("gets a token from the host", async () => {
            widgetApi.getRtcLivekitToken.mockResolvedValue({ jwt: "thejwt" });

            await makeClient({ rtcLivekitGetToken: true }, undefined, "@alice:example.org");
            expect(await client.getLivekitToken({ ...body, server_name: "remote.example.org" })).toEqual({
                jwt: "thejwt",
            });
            expect(widgetApi.getRtcLivekitToken).toHaveBeenCalledWith({ ...body, server_name: "remote.example.org" });
        });

        it("defaults the server name to our own homeserver", async () => {
            widgetApi.getRtcLivekitToken.mockResolvedValue({ jwt: "thejwt" });

            await makeClient({ rtcLivekitGetToken: true }, undefined, "@alice:example.org");
            expect(await client.getLivekitToken(body)).toEqual({ jwt: "thejwt" });
            expect(widgetApi.getRtcLivekitToken).toHaveBeenCalledWith({ ...body, server_name: "example.org" });
        });

        it.each(["m.call#room", "m.call#ROOM", "org.example#some-slot"])(
            "hands the slot ID %s to the host as it is",
            async (slot_id) => {
                widgetApi.getRtcLivekitToken.mockResolvedValue({ jwt: "thejwt" });

                await makeClient({ rtcLivekitGetToken: true }, undefined, "@alice:example.org");
                const featureLookup = vi.spyOn(client, "doesServerSupportUnstableFeature");
                await client.getLivekitToken({ ...body, slot_id });
                expect(widgetApi.getRtcLivekitToken).toHaveBeenCalledWith({
                    ...body,
                    slot_id,
                    server_name: "example.org",
                });
                expect(featureLookup).not.toHaveBeenCalled();
            },
        );

        it("throws if the server name cannot be determined", async () => {
            await makeClient({ rtcLivekitGetToken: true });
            await expect(client.getLivekitToken(body)).rejects.toThrow("server name");
            expect(widgetApi.getRtcLivekitToken).not.toHaveBeenCalled();
        });

        it("propagates errors from the host", async () => {
            const error = new Error("Missing capability");
            widgetApi.getRtcLivekitToken.mockRejectedValue(error);

            await makeClient({ rtcLivekitGetToken: true }, undefined, "@alice:example.org");
            await expect(client.getLivekitToken(body)).rejects.toThrow(error);
        });

        it("maps a widget timeout to a ConnectionError", async () => {
            widgetApi.getRtcLivekitToken.mockRejectedValue(new Error("Request timed out"));

            await makeClient({ rtcLivekitGetToken: true }, undefined, "@alice:example.org");
            await expect(client.getLivekitToken(body)).rejects.toThrow(ConnectionError);
        });
    });

    describe("delegated delayed leave", () => {
        const body = {
            url: "wss://livekit.example.org",
            room_id: "!1:example.org",
            slot_id: "m.call#ROOM",
            member_id: "xyzABCDEF10123",
            delay_id: "1234567890",
        };

        it("requests the capability when opted in", async () => {
            await makeClient({ rtcLivekitDelegateDelayedLeave: true });
            expect(widgetApi.requestCapability).toHaveBeenCalledWith(
                MatrixCapabilities.MSC4533RtcLivekitDelegateDelayedLeave,
            );
        });

        it("does not request the capability when not opted in", async () => {
            await makeClient({});
            expect(widgetApi.requestCapability).not.toHaveBeenCalledWith(
                MatrixCapabilities.MSC4533RtcLivekitDelegateDelayedLeave,
            );
        });

        it("delegates the delayed leave event via the host", async () => {
            await makeClient({ rtcLivekitDelegateDelayedLeave: true });
            expect(await client.delegateDelayedLeave(body)).toEqual({});
            expect(widgetApi.delegateRtcLivekitDelayedLeave).toHaveBeenCalledWith(body);
        });

        it.each(["m.call#room", "m.call#ROOM", "org.example#some-slot"])(
            "hands the slot ID %s to the host as it is",
            async (slot_id) => {
                await makeClient({ rtcLivekitDelegateDelayedLeave: true });
                const featureLookup = vi.spyOn(client, "doesServerSupportUnstableFeature");
                await client.delegateDelayedLeave({ ...body, slot_id });
                expect(widgetApi.delegateRtcLivekitDelayedLeave).toHaveBeenCalledWith({ ...body, slot_id });
                expect(featureLookup).not.toHaveBeenCalled();
            },
        );

        it("propagates errors from the host", async () => {
            const error = new Error("Missing capability");
            widgetApi.delegateRtcLivekitDelayedLeave.mockRejectedValue(error);

            await makeClient({ rtcLivekitDelegateDelayedLeave: true });
            await expect(client.delegateDelayedLeave(body)).rejects.toThrow(error);
        });

        it("maps a widget timeout to a ConnectionError", async () => {
            widgetApi.delegateRtcLivekitDelayedLeave.mockRejectedValue(new Error("Request timed out"));

            await makeClient({ rtcLivekitDelegateDelayedLeave: true });
            await expect(client.delegateDelayedLeave(body)).rejects.toThrow(ConnectionError);
        });
    });

    describe("well-known", () => {
        let getRawClientConfig: MockInstance<typeof AutoDiscovery.getRawClientConfig>;

        beforeEach(() => {
            getRawClientConfig = vi.spyOn(AutoDiscovery, "getRawClientConfig").mockResolvedValue({});
        });

        afterEach(() => {
            getRawClientConfig.mockRestore();
        });

        const startClient = async (opts: IStartClientOpts): Promise<void> => {
            client = createRoomWidgetClient(widgetApi, {}, "!1:example.org", {
                baseUrl: "https://example.org",
                userId: "@alice:example.org",
            });
            widgetApi.emit("ready");
            await client.startClient(opts);
            await flushPromises();
        };

        it("does not fetch the well-known when clientWellKnownPollPeriod is undefined", async () => {
            await startClient({});

            expect(getRawClientConfig).not.toHaveBeenCalled();
            expect(client.getClientWellKnown()).toBeUndefined();
        });

        it("fetches the well-known when clientWellKnownPollPeriod is set", async () => {
            await startClient({ clientWellKnownPollPeriod: 3600 });

            expect(getRawClientConfig).toHaveBeenCalledWith("example.org");
            expect(client.getClientWellKnown()).toStrictEqual({});
        });
    });
});
