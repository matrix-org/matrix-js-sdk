/*
Copyright 2025-2026 The Matrix.org Foundation C.I.C.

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

import { type Mock, type MockedFunction } from "vitest";

import {
    ConnectionError,
    type EmptyObject,
    EventType,
    HTTPError,
    MatrixError,
    UnsupportedDelayedEventsEndpointError,
    UnsupportedStickyEventsEndpointError,
    type Room,
    MAX_STICKY_DURATION_MS,
} from "../../../src";
import {
    MembershipManagerEvent,
    Status,
    type Transport,
    type LivekitFocusSelection,
    type SlotDescription,
} from "../../../src/matrixrtc";
import {
    makeMockClient,
    makeMockRoom,
    sessionMembershipTemplate,
    mockCallMembership,
    type MockClient,
} from "./mocks.ts";
import { MembershipManager, StickyEventMembershipManager } from "../../../src/matrixrtc/MembershipManager.ts";
import { type RtcMembershipData, type SessionMembershipData } from "../../../src/matrixrtc/membershipData/index.ts";

/**
 * Create a promise that will resolve once a mocked method is called.
 * @param method The method to wait for.
 * @param returnVal Provide an optional value that the mocked method should return. (use Promise.resolve(val) or Promise.reject(err))
 * @returns The promise that resolves once the method is called.
 */
function waitForMockCall(method: MockedFunction<(...args: any[]) => any>, returnVal?: Promise<any>): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    method.mockImplementation(() => {
        resolve();
        return returnVal ?? Promise.resolve();
    });
    return promise;
}

/** See waitForMockCall */
function waitForMockCallOnce(method: MockedFunction<(...args: any[]) => any>, returnVal?: Promise<any>) {
    const { promise, resolve } = Promise.withResolvers<void>();
    method.mockImplementationOnce(() => {
        resolve();
        return returnVal ?? Promise.resolve();
    });
    return promise;
}

/**
 * A handle to control when in the test flow the provided method resolves (or gets rejected).
 * @param method The method to control the resolve timing.
 * @returns
 */
function createAsyncHandle<T>(method: MockedFunction<(...args: any[]) => any>) {
    const { reject, resolve, promise } = Promise.withResolvers<T>();
    method.mockImplementation(() => promise);
    return { reject, resolve };
}

/** The server's answer when it does not know the delayed event (anymore). */
function notFoundError(): MatrixError {
    return new MatrixError({ errcode: "M_NOT_FOUND" }, 404);
}

/** The server's answer when it rate limits us, asking to try again after the given number of seconds. */
function rateLimitError(retryAfterSeconds: number): MatrixError {
    return new MatrixError(
        { errcode: "M_LIMIT_EXCEEDED" },
        429,
        undefined,
        undefined,
        new Headers({ "Retry-After": String(retryAfterSeconds) }),
    );
}

const callSession = { id: "ROOM", application: "m.call" };

describe("MembershipManager", () => {
    let client: MockClient;
    let room: Room;
    const focusActive: LivekitFocusSelection = {
        focus_selection: "multi_sfu",
        type: "livekit",
    };
    const focus: Transport = {
        type: "livekit",
        livekit_service_url: "https://active.url",
    };

    beforeEach(() => {
        // Default to fake timers.
        vi.useFakeTimers();
        client = makeMockClient("@alice:example.org", "AAAAAAA");
        room = makeMockRoom([sessionMembershipTemplate]);
        // Provide a default mock that is like the default "non error" server behaviour.
        vi.mocked(client._unstable_sendDelayedStateEvent).mockResolvedValue({ delay_id: "id" });
        vi.mocked(client._unstable_updateDelayedEvent).mockResolvedValue({});
        vi.mocked(client._unstable_cancelScheduledDelayedEvent).mockResolvedValue({});
        vi.mocked(client._unstable_restartScheduledDelayedEvent).mockResolvedValue({});
        vi.mocked(client._unstable_sendScheduledDelayedEvent).mockResolvedValue({});
        vi.mocked(client._unstable_sendStickyEvent).mockResolvedValue({ event_id: "id" });
        vi.mocked(client._unstable_sendStickyDelayedEvent).mockResolvedValue({ delay_id: "id" });
        vi.mocked(client.sendStateEvent).mockResolvedValue({ event_id: "id" });
    });

    afterEach(() => {
        vi.useRealTimers();
        // There is no need to clean up mocks since we will recreate the client.
    });

    describe("isActivated()", () => {
        it("defaults to false", () => {
            const manager = new MembershipManager({}, room, client, callSession);
            expect(manager.isActivated()).toEqual(false);
        });

        it("returns true after join()", () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([]);
            expect(manager.isActivated()).toEqual(true);
        });
    });

    describe("join()", () => {
        describe("sends a membership event", () => {
            async function testSendMembershipEvent(
                slotDescription: SlotDescription,
                expectedCallId: string,
            ): Promise<void> {
                // Spys/Mocks

                const restartScheduledDelayedEventHandle = createAsyncHandle<void>(
                    client._unstable_restartScheduledDelayedEvent,
                );

                // Test
                const memberManager = new MembershipManager(undefined, room, client, slotDescription);
                memberManager.join([focus], undefined);
                // expects
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    room.roomId,
                    "org.matrix.msc3401.call.member",
                    {
                        application: "m.call",
                        call_id: expectedCallId,
                        device_id: "AAAAAAA",
                        expires: 14400000,
                        foci_preferred: [focus],
                        membershipID: "@alice:example.org:AAAAAAA",
                        focus_active: focusActive,
                        scope: "m.room",
                    },
                    `_@alice:example.org_AAAAAAA_m.call${expectedCallId}`,
                );
                restartScheduledDelayedEventHandle.resolve?.();
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledWith(
                    room.roomId,
                    8000,
                    "org.matrix.msc3401.call.member",
                    {},
                    `_@alice:example.org_AAAAAAA_m.call${expectedCallId}`,
                );
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            }

            // eslint-disable-next-line @vitest/expect-expect
            it("sends a membership event and schedules delayed leave when joining a call", async () => {
                // This tests INFO_SLOT_ID_LEGACY_CASE because it is using callSession = { id: "ROOM", application: "m.call" }
                await testSendMembershipEvent(callSession, "");
            });

            // eslint-disable-next-line @vitest/expect-expect
            it("sends correct call_id and state key when using non empty string. Not using empty string -> ROOM hack. See: INFO_SLOT_ID_LEGACY_CASE", async () => {
                const customCallSession = { id: "custom", application: "m.call" };
                await testSendMembershipEvent(customCallSession, customCallSession.id);
            });

            it("publishes LiveKit transports under the livekit type only", async () => {
                const otherTransport = { type: "org.example.transport", foo: "bar" };
                new MembershipManager(undefined, room, client, callSession).join([
                    { type: "m.livekit", url: "wss://sfu.example.org" },
                    otherTransport,
                ]);
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
                expect(eventContent.foci_preferred).toStrictEqual([
                    { type: "livekit", url: "wss://sfu.example.org" },
                    otherTransport,
                ]);
            });

            it("does not send capabilities if none are configured", async () => {
                const memberManager = new MembershipManager({}, room, client, callSession);
                memberManager.join([focus], undefined);
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
                expect("capabilities" in eventContent).toBe(false);
            });

            it("sends the configured capabilities at the top level of a legacy membership", async () => {
                const memberManager = new MembershipManager(
                    { callCapabilities: ["m.render_audio", "m.render_video"] },
                    room,
                    client,
                    callSession,
                );
                memberManager.join([focus], undefined);
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
                expect(eventContent.capabilities).toStrictEqual(["m.render_audio", "m.render_video"]);
            });

            it("sends empty capabilities if configured as such", async () => {
                const memberManager = new MembershipManager({ callCapabilities: [] }, room, client, callSession);
                memberManager.join([focus], undefined);
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
                expect(eventContent.capabilities).toStrictEqual([]);
            });

            it("prefers the configured capabilities over ones in applicationData", async () => {
                const memberManager = new MembershipManager(
                    { callCapabilities: ["m.render_video"], applicationData: { capabilities: ["m.render_audio"] } },
                    room,
                    client,
                    callSession,
                );
                memberManager.join([focus], undefined);
                await waitForMockCall(client.sendStateEvent, Promise.resolve({ event_id: "id" }));
                const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
                expect(eventContent.capabilities).toStrictEqual(["m.render_video"]);
            });

            it("reschedules delayed leave event if sending state cancels it", async () => {
                const memberManager = new MembershipManager(undefined, room, client, callSession);
                const waitForSendState = waitForMockCall(client.sendStateEvent);
                const waitForRestartScheduledDelayedEvent = waitForMockCallOnce(
                    client._unstable_restartScheduledDelayedEvent,
                    Promise.reject(new MatrixError({ errcode: "M_NOT_FOUND" })),
                );
                memberManager.join([focus]);
                await waitForSendState;
                await waitForRestartScheduledDelayedEvent;
                await vi.advanceTimersByTimeAsync(1);
                // Once for the initial event and once because of the errcode: "M_NOT_FOUND"
                // Different to "sends a membership event and schedules delayed leave when joining a call" where its only called once (1)
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
            });

            describe("does not prefix the state key with _ for rooms that support user-owned state events", () => {
                async function testJoin(useOwnedStateEvents: boolean): Promise<void> {
                    // TODO: this test does quiet a bit. Its more a like a test story summarizing to:
                    // - send delay with too long timeout and get server error (test delayedEventTimeout gets overwritten)
                    // - run into rate limit for sending delayed event
                    // - run into rate limit when setting membership state.
                    if (useOwnedStateEvents) {
                        room.getVersion = vi.fn().mockReturnValue("org.matrix.msc3757.default");
                    }
                    const restartScheduledDelayedEvent = waitForMockCall(client._unstable_restartScheduledDelayedEvent);
                    const sentDelayedState = waitForMockCall(
                        client._unstable_sendDelayedStateEvent,
                        Promise.resolve({
                            delay_id: "id",
                        }),
                    );

                    // preparing the delayed disconnect should handle the delay being too long
                    vi.mocked(client.fetchCapabilities).mockResolvedValue({
                        "org.matrix.msc4140.delayed_events": { max_delay_ms: 7500, max_scheduled: 100 },
                    });
                    const sendDelayedStateExceedAttempt = new Promise<void>((resolve) => {
                        const error = new MatrixError({ errcode: "ORG.MATRIX.MSC4140_DELAY_TOO_LARGE" }, 400);
                        vi.mocked(client._unstable_sendDelayedStateEvent).mockImplementationOnce(() => {
                            resolve();
                            return Promise.reject(error);
                        });
                    });

                    const userStateKey = `${!useOwnedStateEvents ? "_" : ""}@alice:example.org_AAAAAAA_m.call`;
                    // preparing the delayed disconnect should handle ratelimiting
                    const sendDelayedStateAttempt = new Promise<void>((resolve) => {
                        const error = new MatrixError({ errcode: "M_LIMIT_EXCEEDED" });
                        vi.mocked(client._unstable_sendDelayedStateEvent).mockImplementationOnce(() => {
                            resolve();
                            return Promise.reject(error);
                        });
                    });

                    // setting the membership state should handle ratelimiting (also with a retry-after value)
                    const sendStateEventAttempt = new Promise<void>((resolve) => {
                        const error = new MatrixError(
                            { errcode: "M_LIMIT_EXCEEDED" },
                            429,
                            undefined,
                            undefined,
                            new Headers({ "Retry-After": "1" }),
                        );
                        vi.mocked(client.sendStateEvent).mockImplementationOnce(() => {
                            resolve();
                            return Promise.reject(error);
                        });
                    });
                    const manager = new MembershipManager(
                        {
                            delayedLeaveEventDelayMs: 9000,
                        },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);

                    await sendDelayedStateExceedAttempt.then(); // needed to resolve after the send attempt catches
                    await vi.advanceTimersByTimeAsync(0); // the capabilities get fetched before the next attempt
                    await sendDelayedStateAttempt;
                    const callProps = (d: number) => {
                        return [room!.roomId, d, "org.matrix.msc3401.call.member", {}, userStateKey];
                    };
                    expect(client._unstable_sendDelayedStateEvent).toHaveBeenNthCalledWith(1, ...callProps(9000));
                    expect(client._unstable_sendDelayedStateEvent).toHaveBeenNthCalledWith(2, ...callProps(7500));

                    await vi.advanceTimersByTimeAsync(5000);

                    await sendStateEventAttempt.then(); // needed to resolve after resendIfRateLimited catches

                    await vi.advanceTimersByTimeAsync(1000);

                    expect(client.sendStateEvent).toHaveBeenCalledWith(
                        room!.roomId,
                        EventType.GroupCallMemberPrefix,
                        {
                            application: "m.call",
                            scope: "m.room",
                            call_id: "",
                            expires: 14400000,
                            device_id: "AAAAAAA",
                            foci_preferred: [focus],
                            membershipID: "@alice:example.org:AAAAAAA",
                            focus_active: focusActive,
                        } satisfies SessionMembershipData,
                        userStateKey,
                    );
                    await sentDelayedState;

                    // should have prepared the heartbeat to keep delaying the leave event while still connected
                    await restartScheduledDelayedEvent;
                    expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(1);

                    // ensures that we reach the code that schedules the timeout for the next delay update before we advance the timers.
                    await vi.advanceTimersByTimeAsync(5000);
                    // should update delayed disconnect
                    expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(2);
                }

                // eslint-disable-next-line @vitest/expect-expect
                it("sends a membership event after rate limits during delayed event setup when joining a call", async () => {
                    await testJoin(false);
                });

                // eslint-disable-next-line @vitest/expect-expect
                it("does not prefix the state key with _ for rooms that support user-owned state events", async () => {
                    await testJoin(true);
                });
            });
        });

        describe("delayed leave event", () => {
            describe("maximum delay", () => {
                const delays = (): number[] =>
                    vi.mocked(client._unstable_sendDelayedStateEvent).mock.calls.map(([, delay]) => delay as number);

                it("clamps the delay to the cached capability before the first attempt", async () => {
                    vi.mocked(client.getCachedCapabilities).mockReturnValue({
                        "m.delayed_events": { max_delay_ms: 7500, max_scheduled: 100 },
                    });
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 9000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([7500]);
                    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                });

                it("does not change the delay if it is below the maximum delay", async () => {
                    vi.mocked(client.getCachedCapabilities).mockReturnValue({
                        "m.delayed_events": { max_delay_ms: 20_000, max_scheduled: 100 },
                    });
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 9000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([9000]);
                });

                it.each([
                    ["the capability is absent", {}],
                    [
                        "max_delay_ms is 0",
                        { "org.matrix.msc4140.delayed_events": { max_delay_ms: 0, max_scheduled: 100 } },
                    ],
                    ["max_scheduled is 0", { "m.delayed_events": { max_delay_ms: 7500, max_scheduled: 0 } }],
                ])("joins without a delayed leave event if %s", async (_, capabilities) => {
                    vi.mocked(client.getCachedCapabilities).mockReturnValue(capabilities);
                    const manager = new MembershipManager({}, room, client, callSession);
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(client._unstable_sendDelayedStateEvent).not.toHaveBeenCalled();
                    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                });

                it.each(["M_DELAY_TOO_LARGE", "ORG.MATRIX.MSC4140_DELAY_TOO_LARGE"])(
                    "retries with the maximum delay from the capabilities on %s",
                    async (errcode) => {
                        vi.mocked(client.fetchCapabilities).mockResolvedValue({
                            "m.delayed_events": { max_delay_ms: 7500, max_scheduled: 100 },
                        });
                        vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(
                            new MatrixError({ errcode }, 400),
                        );
                        const manager = new MembershipManager(
                            { delayedLeaveEventDelayMs: 9000 },
                            room,
                            client,
                            callSession,
                        );
                        manager.join([focus]);
                        await vi.advanceTimersByTimeAsync(0);
                        expect(delays()).toEqual([9000, 7500]);
                        expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                    },
                );

                it("refetches the capabilities if the cached maximum delay is out of date", async () => {
                    vi.mocked(client.getCachedCapabilities).mockReturnValue({
                        "m.delayed_events": { max_delay_ms: 20_000, max_scheduled: 100 },
                    });
                    vi.mocked(client.fetchCapabilities).mockResolvedValue({
                        "m.delayed_events": { max_delay_ms: 7500, max_scheduled: 100 },
                    });
                    vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(
                        new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400),
                    );
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 9000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([9000, 7500]);
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(1);
                });

                it("joins without a delayed leave event if the fetched capabilities do not advertise delayed events", async () => {
                    vi.mocked(client.fetchCapabilities).mockImplementation(() => {
                        vi.mocked(client.getCachedCapabilities).mockReturnValue({});
                        return Promise.resolve({});
                    });
                    vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(
                        new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400),
                    );
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 9000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([9000]);
                    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                });

                it("still handles the legacy M_MAX_DELAY_EXCEEDED error", async () => {
                    vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(
                        new MatrixError({
                            "errcode": "M_UNKNOWN",
                            "org.matrix.msc4140.errcode": "M_MAX_DELAY_EXCEEDED",
                            "org.matrix.msc4140.max_delay": 7500,
                        }),
                    );
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 9000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([9000, 7500]);
                    expect(client.fetchCapabilities).not.toHaveBeenCalled();
                });

                // TODO: Replace these two widget mode tests once the widget API exposes the delayed events capability.
                it("halves the delay if the capabilities are not reachable (widget mode)", async () => {
                    const error = new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400);
                    vi.mocked(client._unstable_sendDelayedStateEvent)
                        .mockRejectedValueOnce(error)
                        .mockRejectedValueOnce(error);
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 60_000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([60_000, 30_000, 15_000]);
                    // We only try to reach the capabilities once.
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(1);
                    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                });

                it("fetches the capabilities again after a network error", async () => {
                    vi.mocked(client.fetchCapabilities).mockRejectedValue(new ConnectionError("fetch failed"));
                    const error = new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400);
                    vi.mocked(client._unstable_sendDelayedStateEvent)
                        .mockRejectedValueOnce(error)
                        .mockRejectedValueOnce(error);
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 60_000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([60_000, 30_000, 15_000]);
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(2);
                });

                it("fetches the capabilities again once a delayed event was accepted", async () => {
                    const error = new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400);
                    vi.mocked(client._unstable_sendDelayedStateEvent)
                        .mockRejectedValueOnce(error)
                        .mockResolvedValueOnce({ delay_id: "id" })
                        .mockRejectedValueOnce(error);
                    vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(
                        new MatrixError({ errcode: "M_NOT_FOUND" }),
                    );
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 60_000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(1);
                    expect(delays()).toEqual([60_000, 30_000, 30_000, 15_000]);
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(2);
                });

                it("fetches the capabilities again once the unreachable period is over", async () => {
                    const error = new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400);
                    const rateLimitError = new MatrixError(
                        { errcode: "M_LIMIT_EXCEEDED" },
                        429,
                        undefined,
                        undefined,
                        new Headers({ "Retry-After": "360" }),
                    );
                    vi.mocked(client._unstable_sendDelayedStateEvent)
                        .mockRejectedValueOnce(error)
                        .mockRejectedValueOnce(rateLimitError)
                        .mockRejectedValueOnce(error);
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 60_000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    expect(delays()).toEqual([60_000, 30_000]);
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(1);

                    await vi.advanceTimersByTimeAsync(360_000);
                    expect(delays()).toEqual([60_000, 30_000, 30_000, 15_000]);
                    expect(client.fetchCapabilities).toHaveBeenCalledTimes(2);
                });

                it("joins without a delayed leave event once halving goes below the restart interval", async () => {
                    vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                        new MatrixError({ errcode: "M_DELAY_TOO_LARGE" }, 400),
                    );
                    const manager = new MembershipManager(
                        { delayedLeaveEventDelayMs: 30_000, delayedLeaveEventRestartMs: 5000 },
                        room,
                        client,
                        callSession,
                    );
                    manager.join([focus]);
                    await vi.advanceTimersByTimeAsync(0);
                    // The last attempt happens after the join. It must not make the manager throw.
                    expect(delays()).toEqual([30_000, 15_000, 7500, 7500]);
                    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                    await vi.advanceTimersByTimeAsync(60_000);
                    expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(4);
                    expect(manager.status).toBe(Status.Connected);
                });
            });
            it("does not try again to schedule a delayed leave event if not supported", () => {
                const delayedHandle = createAsyncHandle(client._unstable_sendDelayedStateEvent);
                const manager = new MembershipManager({}, room, client, callSession);
                manager.join([focus]);
                delayedHandle.reject?.(
                    new UnsupportedDelayedEventsEndpointError(
                        "Server does not support the delayed events API",
                        "sendDelayedStateEvent",
                    ),
                );
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            });
            it("does try to schedule a delayed leave event again if rate limited", async () => {
                const delayedHandle = createAsyncHandle(client._unstable_sendDelayedStateEvent);
                const manager = new MembershipManager({}, room, client, callSession);
                manager.join([focus]);
                delayedHandle.reject?.(new HTTPError("rate limited", 429, undefined));
                await vi.advanceTimersByTimeAsync(5000);
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
            });
            it("uses delayedLeaveEventDelayMs from config", () => {
                const manager = new MembershipManager({ delayedLeaveEventDelayMs: 123456 }, room, client, callSession);
                manager.join([focus]);
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledWith(
                    room.roomId,
                    123456,
                    "org.matrix.msc3401.call.member",
                    {},
                    "_@alice:example.org_AAAAAAA_m.call",
                );
            });
        });

        it("rejoins if delayed event is not found (404)", async () => {
            const RESTART_DELAY = 15000;
            const manager = new MembershipManager(
                { delayedLeaveEventRestartMs: RESTART_DELAY },
                room,
                client,

                callSession,
            );
            // Join with the membership manager
            manager.join([focus]);
            expect(manager.status).toBe(Status.Connecting);
            // Let the scheduler run one iteration so that we can send the join state event
            await vi.runOnlyPendingTimersAsync();
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(manager.status).toBe(Status.Connected);
            // Now that we are connected, we set up the mocks.
            // We enforce the following scenario where we simulate that the delayed event activated and caused the user to leave:
            // - We wait until the delayed event gets sent and then mock its response to be "not found."
            // - We enforce a race condition between the sync that informs us that our call membership state event was set to "left"
            //   and the "not found" response from the delayed event: we receive the sync while we are waiting for the delayed event to be sent.
            // - While the delayed leave event is being sent, we inform the manager that our membership state event was set to "left."
            //   (onRTCSessionMemberUpdate)
            // - Only then do we resolve the sending of the delayed event.
            // - We test that the manager acknowledges the leave and sends a new membership state event.
            (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_NOT_FOUND" }),
            );

            const { resolve } = createAsyncHandle(client._unstable_sendDelayedStateEvent);
            await vi.advanceTimersByTimeAsync(RESTART_DELAY);
            // first simulate the sync, then resolve sending the delayed event.
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            resolve({ delay_id: "id" });
            // Let the scheduler run one iteration so that the new join gets sent
            await vi.runOnlyPendingTimersAsync();
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
        });

        it("rejoins if restarting the delayed event conflicts with its finalised outcome (409)", async () => {
            const RESTART_DELAY = 15000;
            const onError = vi.fn();
            const manager = new MembershipManager(
                { delayedLeaveEventRestartMs: RESTART_DELAY },
                room,
                client,
                callSession,
            );
            manager.join([focus], onError);
            await vi.runOnlyPendingTimersAsync();
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(manager.status).toBe(Status.Connected);
            // Same scenario as in the "not found" test above, but with a homeserver that keeps finalised delayed events
            // around and answers with a 409 (without a dedicated errcode) because the delayed leave event was already sent.
            (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_UNKNOWN" }, 409),
            );

            const { resolve } = createAsyncHandle(client._unstable_sendDelayedStateEvent);
            await vi.advanceTimersByTimeAsync(RESTART_DELAY);
            expect(manager.delayId).toBeUndefined();
            // first simulate the sync, then resolve sending the delayed event.
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            resolve({ delay_id: "id2" });
            // Let the scheduler run one iteration so that the new join gets sent
            await vi.runOnlyPendingTimersAsync();
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            expect(manager.delayId).toBe("id2");
            expect(manager.status).toBe(Status.Connected);
            expect(onError).not.toHaveBeenCalled();
        });

        it("uses membershipEventExpiryMs from config", async () => {
            const manager = new MembershipManager(
                { membershipEventExpiryMs: 1234567 },
                room,
                client,

                callSession,
            );

            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            expect(client.sendStateEvent).toHaveBeenCalledWith(
                room.roomId,
                EventType.GroupCallMemberPrefix,
                {
                    application: "m.call",
                    scope: "m.room",
                    call_id: "",
                    device_id: "AAAAAAA",
                    expires: 1234567,
                    foci_preferred: [focus],
                    membershipID: "@alice:example.org:AAAAAAA",
                    focus_active: {
                        focus_selection: "multi_sfu",
                        type: "livekit",
                    },
                },
                "_@alice:example.org_AAAAAAA_m.call",
            );
        });

        it("does nothing if join called when already joined", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            manager.join([focus]);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
        });
    });

    describe("leave()", () => {
        // TODO add rate limit cases.
        it("resolves delayed leave event when leave is called", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            await manager.leave();
            expect(client._unstable_sendScheduledDelayedEvent).toHaveBeenLastCalledWith("id");
            expect(client.sendStateEvent).toHaveBeenCalled();
            expect(manager.delayId).toBe(undefined);
        });
        it("send leave event when leave is called and resolving delayed leave fails unknown error", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            (client._unstable_sendScheduledDelayedEvent as Mock<any>).mockRejectedValue("unknown");
            await manager.leave();

            // We send a normal leave event since we failed using sendScheduledDelayedEvent.
            expect(client.sendStateEvent).toHaveBeenLastCalledWith(
                room.roomId,
                "org.matrix.msc3401.call.member",
                {},
                "_@alice:example.org_AAAAAAA_m.call",
            );
            // If there is a unknown error, we do not reset the delayId
            // The delayed event might still be around and we track it.
            expect(manager.delayId).not.toBe(undefined);
        });
        it("send leave event when leave is called and resolving delayed leave fails not found error", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            (client._unstable_sendScheduledDelayedEvent as Mock<any>).mockRejectedValue(
                new MatrixError({ errcode: "M_NOT_FOUND" }, 404),
            );
            await manager.leave();

            // We send a normal leave event since we failed using sendScheduledDelayedEvent.
            expect(client.sendStateEvent).toHaveBeenLastCalledWith(
                room.roomId,
                "org.matrix.msc3401.call.member",
                {},
                "_@alice:example.org_AAAAAAA_m.call",
            );
            expect(manager.delayId).toBe(undefined);
        });
        it("send leave event when leave is called and the delayed leave was already cancelled (409)", async () => {
            const onError = vi.fn();
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], onError);
            await vi.advanceTimersByTimeAsync(1);
            (client._unstable_sendScheduledDelayedEvent as Mock<any>).mockRejectedValue(
                new MatrixError({ errcode: "M_UNKNOWN" }, 409),
            );
            await expect(manager.leave()).resolves.toBe(true);

            // We send a normal leave event since the cancelled delayed event will never send it for us.
            expect(client._unstable_sendScheduledDelayedEvent).toHaveBeenCalledTimes(1);
            expect(client.sendStateEvent).toHaveBeenLastCalledWith(
                room.roomId,
                "org.matrix.msc3401.call.member",
                {},
                "_@alice:example.org_AAAAAAA_m.call",
            );
            // The delayed event is finalised, so we stop tracking it.
            expect(manager.delayId).toBeUndefined();
            expect(onError).not.toHaveBeenCalled();
        });
        it("does nothing if not joined", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            await expect(manager.leave()).resolves.toBeTruthy();
            expect(client._unstable_sendDelayedStateEvent).not.toHaveBeenCalled();
            expect(client.sendStateEvent).not.toHaveBeenCalled();
        });
    });

    describe("onRTCSessionMemberUpdate()", () => {
        it("does nothing if not joined", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            await vi.advanceTimersToNextTimerAsync();
            expect(client.sendStateEvent).not.toHaveBeenCalled();
            expect(client._unstable_sendDelayedStateEvent).not.toHaveBeenCalled();
            expect(client._unstable_updateDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_cancelScheduledDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_restartScheduledDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_sendScheduledDelayedEvent).not.toHaveBeenCalled();
        });
        it("does nothing if own membership still present", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            const myMembership = vi.mocked(client.sendStateEvent).mock.calls[0][2];
            // reset all mocks before checking what happens when calling: `onRTCSessionMemberUpdate`
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_updateDelayedEvent).mockClear();
            vi.mocked(client._unstable_cancelScheduledDelayedEvent).mockClear();
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            vi.mocked(client._unstable_sendScheduledDelayedEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();

            await manager.onRTCSessionMemberUpdate([
                mockCallMembership(sessionMembershipTemplate, room.roomId),
                mockCallMembership(
                    { ...(myMembership as SessionMembershipData), user_id: client.getUserId()! },
                    room.roomId,
                ),
            ]);

            await vi.advanceTimersByTimeAsync(1);

            expect(client.sendStateEvent).not.toHaveBeenCalled();
            expect(client._unstable_sendDelayedStateEvent).not.toHaveBeenCalled();
            expect(client._unstable_updateDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_cancelScheduledDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_restartScheduledDelayedEvent).not.toHaveBeenCalled();
            expect(client._unstable_sendScheduledDelayedEvent).not.toHaveBeenCalled();
        });
        it("recreates membership if it is missing", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            // clearing all mocks before checking what happens when calling: `onRTCSessionMemberUpdate`
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();

            // Our own membership is removed:
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            await vi.advanceTimersByTimeAsync(1);
            expect(client.sendStateEvent).toHaveBeenCalled();
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalled();

            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalled();
        });

        it("recreates membership if it is missing and the delayed event to cancel was already sent (409)", async () => {
            const onError = vi.fn();
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], onError);
            await vi.advanceTimersByTimeAsync(1);
            // clearing all mocks before checking what happens when calling: `onRTCSessionMemberUpdate`
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockResolvedValue({ delay_id: "id2" });
            // The delayed leave event is what removed our membership, so cancelling it conflicts with its outcome.
            vi.mocked(client._unstable_cancelScheduledDelayedEvent).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_UNKNOWN" }, 409),
            );

            // Our own membership is removed:
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            await vi.advanceTimersByTimeAsync(1);
            expect(client._unstable_cancelScheduledDelayedEvent).toHaveBeenCalledTimes(1);
            expect(client._unstable_cancelScheduledDelayedEvent).toHaveBeenCalledWith("id");
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(manager.delayId).toBe("id2");
            expect(manager.status).toBe(Status.Connected);
            expect(onError).not.toHaveBeenCalled();
        });

        it("updates the UpdateExpiry entry in the action scheduler", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            // clearing all mocks before checking what happens when calling: `onRTCSessionMemberUpdate`
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();

            (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_NOT_FOUND" }),
            );

            const { resolve } = createAsyncHandle(client._unstable_sendDelayedStateEvent);
            await vi.advanceTimersByTimeAsync(10_000);
            await manager.onRTCSessionMemberUpdate([mockCallMembership(sessionMembershipTemplate, room.roomId)]);
            resolve({ delay_id: "id" });
            await vi.advanceTimersByTimeAsync(10_000);

            expect(client.sendStateEvent).toHaveBeenCalled();
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalled();

            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalled();
            expect(manager.status).toBe(Status.Connected);
        });
    });

    // TODO: Not sure about this name
    describe("background timers", () => {
        it("sends only one keep-alive for delayed leave event per `delayedLeaveEventRestartMs`", async () => {
            const manager = new MembershipManager(
                { delayedLeaveEventRestartMs: 10_000, delayedLeaveEventDelayMs: 30_000 },
                room,
                client,
                { id: "", application: "m.call" },
            );
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);

            // The first call is from checking id the server deleted the delayed event
            // so it does not need a `advanceTimersByTime`
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(1);
            // TODO: Check that update delayed event is called with the correct HTTP request timeout
            // expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenLastCalledWith("id", 10_000, { localTimeoutMs: 20_000 });

            for (let i = 2; i <= 12; i++) {
                // flush promises before advancing the timers to make sure schedulers are setup
                await vi.advanceTimersByTimeAsync(10_000);

                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(i);
                // TODO: Check that update delayed event is called with the correct HTTP request timeout
                // expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenLastCalledWith("id", 10_000, { localTimeoutMs: 20_000 });
            }
        });

        // because the expires logic was removed for the legacy call manager.
        // Delayed events should replace it entirely but before they have wide adoption
        // the expiration logic still makes sense.
        // TODO: Add git commit when we removed it.
        async function testExpires(expire: number, headroom?: number) {
            const manager = new MembershipManager(
                { membershipEventExpiryMs: expire, membershipEventExpiryHeadroomMs: headroom },
                room,
                client,

                { id: "", application: "m.call" },
            );
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            const sentMembership = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
            expect(sentMembership.expires).toBe(expire);
            for (let i = 2; i <= 12; i++) {
                await vi.advanceTimersByTimeAsync(expire);
                expect(client.sendStateEvent).toHaveBeenCalledTimes(i);
                const sentMembership = vi.mocked(client.sendStateEvent).mock.lastCall![2] as SessionMembershipData;
                expect(sentMembership.expires).toBe(expire * i);
            }
        }

        /**
         * Joins with the given config and lets the join settle, so that the test starts from a connected manager and
         * `sendStateEvent` only records what happens next.
         * @param settleMs how long to let the joined manager run before handing it over
         */
        async function joinAndSettle(
            config: ConstructorParameters<typeof MembershipManager>[0],
            settleMs = 1,
        ): Promise<MembershipManager> {
            const manager = new MembershipManager(config, room, client, { id: "", application: "m.call" });
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            await vi.advanceTimersByTimeAsync(settleMs);
            vi.mocked(client.sendStateEvent).mockClear();
            return manager;
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("extends `expires` when call still active", async () => {
            await testExpires(10_000);
        });
        // eslint-disable-next-line @vitest/expect-expect
        it("extends `expires` using headroom configuration", async () => {
            await testExpires(10_000, 1_000);
        });

        it("restarts the delayed leave event before extending `expires`", async () => {
            // Restarts are far apart so that only the expiry update touches the delayed event.
            const manager = new MembershipManager(
                { membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 },
                room,
                client,
                { id: "", application: "m.call" },
            );
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            await vi.advanceTimersByTimeAsync(1);
            // The restart after joining checks that the delayed event survived the join.
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(10_000);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(2);
            // The restart must come before the membership is re-sent, so that it is never on the server unprotected.
            expect(vi.mocked(client._unstable_restartScheduledDelayedEvent).mock.invocationCallOrder[1]).toBeLessThan(
                vi.mocked(client.sendStateEvent).mock.invocationCallOrder[1],
            );
        });

        it("rejoins instead of extending `expires` when the server already sent the delayed leave event", async () => {
            // `expires` is long enough that the expiry update falls due well after the delayed leave event was
            // expected to fire, so a missing delayed event can only mean the server sent it.
            const manager = new MembershipManager(
                { membershipEventExpiryMs: 20_000, delayedLeaveEventRestartMs: 60_000 },
                room,
                client,
                { id: "", application: "m.call" },
            );
            const probablyLeft: boolean[] = [];
            manager.on(MembershipManagerEvent.ProbablyLeft, (value) => probablyLeft.push(value));
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            await vi.advanceTimersByTimeAsync(1);
            // Sync tells us about the membership we just sent, so from here on we know its `created_ts`.
            const joinedMembership = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
            await manager.onRTCSessionMemberUpdate([
                mockCallMembership(
                    { ...joinedMembership, user_id: client.getUserId()!, created_ts: Date.now() },
                    room.roomId,
                ),
            ]);
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();

            // The device sleeps, no restarts reach the server and it sends our delayed leave event. When we wake up
            // the expiry update is due, and the restart it makes first finds the delayed event gone.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(notFoundError());
            // The expiry update is due 5s (the headroom) before `expires`.
            await vi.advanceTimersByTimeAsync(16_000);

            // We did not resurrect the membership without a delayed leave event: a new delayed event was
            // scheduled before the membership was sent again, as a fresh join.
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(vi.mocked(client._unstable_sendDelayedStateEvent).mock.invocationCallOrder[0]).toBeLessThan(
                vi.mocked(client.sendStateEvent).mock.invocationCallOrder[0],
            );
            const rejoinedMembership = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
            expect(rejoinedMembership.expires).toBe(20_000);
            // The membership we gave up must not lend its `created_ts` to the new one: together with `expires`
            // starting over from a single iteration that can put the absolute expiry in the past.
            expect(rejoinedMembership.created_ts).toBeUndefined();
            // Consumers were told that we were out of the call, and that we are back in it.
            expect(probablyLeft).toEqual([true, false]);
            expect(manager.status).toBe(Status.Connected);
        });

        it("keeps the membership and schedules a new delayed leave event when the delayed event was cancelled", async () => {
            // The expiry update is due at 5s, while the delayed leave event is only expected to fire at 8s.
            const manager = new MembershipManager(
                { membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 },
                room,
                client,
                { id: "", application: "m.call" },
            );
            const probablyLeft = vi.fn();
            manager.on(MembershipManagerEvent.ProbablyLeft, probablyLeft);
            const statusChanged = vi.fn();
            manager.on(MembershipManagerEvent.StatusChanged, statusChanged);
            manager.join([focus]);
            await waitForMockCall(client.sendStateEvent);
            await vi.advanceTimersByTimeAsync(1);
            vi.mocked(client.sendStateEvent).mockClear();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockClear();
            statusChanged.mockClear();

            // The server cannot have sent the delayed leave event yet, so it was cancelled or lost and our
            // membership is still there.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(notFoundError());
            await vi.advanceTimersByTimeAsync(6_000);

            // A replacement delayed event was scheduled, and only then was `expires` extended.
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(vi.mocked(client._unstable_sendDelayedStateEvent).mock.invocationCallOrder[0]).toBeLessThan(
                vi.mocked(client.sendStateEvent).mock.invocationCallOrder[0],
            );
            // This is an update of the membership we still have, not a rejoin.
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(20_000);
            expect(probablyLeft).not.toHaveBeenCalledWith(true);
            // Nor did it look like one from the outside at any point.
            expect(statusChanged).not.toHaveBeenCalled();
            expect(manager.status).toBe(Status.Connected);
        });

        it("does not lose the expiry updates when the replacement delayed leave event is rate limited", async () => {
            // The periodic restart at 5s is queued after the expiry update, so the expiry update meets the 404 and the
            // restart then runs while the replacement `SendDelayedEvent` is still pending. Left in the queue, it would
            // find no delay id and queue a second `SendDelayedEvent`, which cancels the replacement once it lands and
            // `replace`s the queue down to itself, taking the next expiry update with it.
            const manager = await joinAndSettle(
                { membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 1_000 },
                4_500,
            );

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(notFoundError());
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(rateLimitError(1));
            // The replacement lands at 6s and schedules its restart loop.
            await vi.advanceTimersByTimeAsync(2_000);
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            await vi.advanceTimersByTimeAsync(10_000);

            // The expiry updates at 5s and 15s both went out.
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            expect((vi.mocked(client.sendStateEvent).mock.calls[1][2] as SessionMembershipData).expires).toBe(30_000);
            // From 6.5s to 16.5s: ten periodic restarts (7s..16s) and the one made by the expiry update at 15s.
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(11);
            expect(manager.status).toBe(Status.Connected);
        });

        it("does not start a second restart loop when the delayed leave event was cancelled", async () => {
            // Restarts are far enough apart that the periodic one queued at 7s runs after the replacement delayed
            // event has landed. Left in the queue, it would find the new delay id, restart it and schedule itself
            // again: a second loop next to the one the replacement started.
            const manager = await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 7_000 });

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(notFoundError());
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(rateLimitError(1));
            // The expiry update meets the 404 at 5s, the replacement lands at 6s and schedules its restart loop.
            await vi.advanceTimersByTimeAsync(6_500);
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            await vi.advanceTimersByTimeAsync(20_000);

            // From 6.5s to 26.5s: the replacement's loop restarts at 13s and 20s, and the expiry updates at 15s and
            // 25s restart once each. A second loop would add 14s and 21s.
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(4);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(3);
            expect(manager.status).toBe(Status.Connected);
        });

        it("extends `expires` despite a rate limited restart while the delayed leave event is known to be pending", async () => {
            await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 });

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(rateLimitError(30));
            // The update is due at 5s. The delayed leave event is not expected to fire before 8s, so the failed
            // restart was only a refresh and the update can go out on time.
            await vi.advanceTimersByTimeAsync(5_500);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(20_000);
            expect(client._unstable_cancelScheduledDelayedEvent).not.toHaveBeenCalled();
        });

        it("retries extending `expires` when restarting the delayed leave event is rate limited", async () => {
            // `expires` is long enough that the expiry update falls due after the delayed leave event was expected
            // to fire, so a failed restart leaves us guessing whether it is still there.
            await joinAndSettle({ membershipEventExpiryMs: 20_000, delayedLeaveEventRestartMs: 60_000 });

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(rateLimitError(1));
            // The update is due at 15s and retried 1s later.
            await vi.advanceTimersByTimeAsync(15_500);
            // Nothing was sent while rate limited: the membership must not be re-sent unprotected.
            expect(client.sendStateEvent).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(40_000);
        });

        it("rejoins rather than letting the membership expire while the restart stays rate limited", async () => {
            // As above, the delayed leave event was expected to fire long before the update falls due at 15s.
            await joinAndSettle({ membershipEventExpiryMs: 20_000, delayedLeaveEventRestartMs: 60_000 });

            // `Retry-After` is far longer than the 5s of headroom the expiry update has.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValue(rateLimitError(30));
            // The update is due at 15s and gets a last attempt at 20s, when the membership expires.
            await vi.advanceTimersByTimeAsync(19_000);
            expect(client.sendStateEvent).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(2_000);

            // Waiting out the rate limit would have left us expired with nothing sent, so we gave the membership up
            // and joined again: `expires` starts over instead of being extended to 40s.
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(20_000);
        });

        it("does not extend `expires` while no delayed leave event is scheduled", async () => {
            await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 1_000 });

            // The periodic restart finds the delayed event gone, and scheduling a replacement stays rate limited for
            // longer than the membership has left, so we never get a new delay id.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValue(notFoundError());
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(rateLimitError(30));
            // The expiry update is due at 5s and keeps being deferred until the membership expires at 10s.
            await vi.advanceTimersByTimeAsync(9_000);

            // Nothing would have cleaned the membership up, so it was never re-sent.
            expect(client.sendStateEvent).not.toHaveBeenCalled();
        });

        it("extends `expires` as soon as the replacement delayed leave event lands", async () => {
            await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 });

            // The delayed event was cancelled, and the replacement is rate limited once: it lands at 6s.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(notFoundError());
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(rateLimitError(1));
            await vi.advanceTimersByTimeAsync(5_500);
            // Not sent unprotected in the meantime...
            expect(client.sendStateEvent).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1_000);
            // ...but right after the replacement, rather than at the expiry instant or as a rejoin.
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(20_000);
        });

        it("extends `expires` without a restart if delayed events are unsupported", async () => {
            await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 });

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(
                new UnsupportedDelayedEventsEndpointError("unsupported", "restartScheduledDelayedEvent"),
            );
            await vi.advanceTimersByTimeAsync(6_000);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect((vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData).expires).toBe(20_000);

            // The delay id is forgotten, so later updates stop calling an endpoint that is not there.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();
            // The next update is due 5s before `expires`, which is now 20s.
            await vi.advanceTimersByTimeAsync(10_000);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            expect((vi.mocked(client.sendStateEvent).mock.calls[1][2] as SessionMembershipData).expires).toBe(30_000);
            expect(client._unstable_restartScheduledDelayedEvent).not.toHaveBeenCalled();
        });

        it("stops if restarting the delayed leave event before extending `expires` fails unexpectedly", async () => {
            const unrecoverableError = vi.fn();
            const manager = new MembershipManager(
                { membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 },
                room,
                client,
                { id: "", application: "m.call" },
            );
            manager.join([focus], unrecoverableError);
            await waitForMockCall(client.sendStateEvent);
            await vi.advanceTimersByTimeAsync(1);
            vi.mocked(client.sendStateEvent).mockClear();

            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            await vi.advanceTimersByTimeAsync(6_000);
            expect(client.sendStateEvent).not.toHaveBeenCalled();
            expect(unrecoverableError).toHaveBeenCalled();
        });

        it("does not block the action loop on a delayed leave event restart that never responds", async () => {
            await joinAndSettle({ membershipEventExpiryMs: 10_000, delayedLeaveEventRestartMs: 60_000 });
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockClear();

            // The homeserver never answers. Forwarded through the widget driver this cannot be caught by a request
            // timeout, so the local timeout has to do it.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockReturnValue(new Promise(() => {}));
            await vi.advanceTimersByTimeAsync(9_000);

            // The loop kept running (a stuck await here would also stop restarts, expiry updates and leaving) and
            // never re-sent the membership unprotected.
            expect(vi.mocked(client._unstable_restartScheduledDelayedEvent).mock.calls.length).toBeGreaterThan(1);
            expect(client.sendStateEvent).not.toHaveBeenCalled();
        });
    });

    describe("status updates", () => {
        it("starts 'Disconnected'", () => {
            const manager = new MembershipManager({}, room, client, callSession);
            expect(manager.status).toBe(Status.Disconnected);
        });
        it("emits 'Connection' and 'Connected' after join", async () => {
            const handleDelayedEvent = createAsyncHandle<void>(client._unstable_sendDelayedStateEvent);
            const handleStateEvent = createAsyncHandle<void>(client.sendStateEvent);

            const manager = new MembershipManager({}, room, client, callSession);
            expect(manager.status).toBe(Status.Disconnected);
            const connectEmit = vi.fn();
            manager.on(MembershipManagerEvent.StatusChanged, connectEmit);
            manager.join([focus]);
            expect(manager.status).toBe(Status.Connecting);
            handleDelayedEvent.resolve();
            await vi.advanceTimersByTimeAsync(1);
            expect(connectEmit).toHaveBeenCalledWith(Status.Disconnected, Status.Connecting);
            handleStateEvent.resolve();
            await vi.advanceTimersByTimeAsync(1);
            expect(connectEmit).toHaveBeenCalledWith(Status.Connecting, Status.Connected);
        });
        it("emits 'Disconnecting' and 'Disconnected' after leave", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            const connectEmit = vi.fn();
            manager.on(MembershipManagerEvent.StatusChanged, connectEmit);
            manager.join([focus]);
            await vi.advanceTimersByTimeAsync(1);
            await manager.leave();
            expect(connectEmit).toHaveBeenCalledWith(Status.Connected, Status.Disconnecting);
            expect(connectEmit).toHaveBeenCalledWith(Status.Disconnecting, Status.Disconnected);
        });
    });
    describe("server error handling", () => {
        // Types of server error: 429 rate limit with no retry-after header, 429 with retry-after, 50x server error (maybe retry every second), connection/socket timeout
        describe("retries sending delayed leave event", () => {
            it("sends retry if call membership event is still valid at time of retry", async () => {
                const handle = createAsyncHandle(client._unstable_sendDelayedStateEvent);

                const manager = new MembershipManager({}, room, client, callSession);
                manager.join([focus]);
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);

                handle.reject?.(
                    new MatrixError(
                        { errcode: "M_LIMIT_EXCEEDED" },
                        429,
                        undefined,
                        undefined,
                        new Headers({ "Retry-After": "1" }),
                    ),
                );
                await vi.advanceTimersByTimeAsync(1000);

                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
            });
            it("abandons retry loop and sends new own membership if not present anymore", async () => {
                (client._unstable_sendDelayedStateEvent as Mock<any>).mockRejectedValue(
                    new MatrixError(
                        { errcode: "M_LIMIT_EXCEEDED" },
                        429,
                        undefined,
                        undefined,
                        new Headers({ "Retry-After": "1" }),
                    ),
                );
                const manager = new MembershipManager({}, room, client, callSession);
                // Should call _unstable_sendDelayedStateEvent but not sendStateEvent because of the
                // RateLimit error.
                manager.join([focus]);
                await vi.advanceTimersByTimeAsync(1);

                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
                (client._unstable_sendDelayedStateEvent as Mock<any>).mockResolvedValue({ delay_id: "id" });
                // Remove our own membership so that there is no reason the send the delayed leave anymore.
                // the membership is no longer present on the homeserver
                await manager.onRTCSessionMemberUpdate([]);
                // Wait for all timers to be setup
                await vi.advanceTimersByTimeAsync(1000);
                // We should send the first own membership and a new delayed event after the rate limit timeout.
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
                expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            });
            it("abandons retry loop if leave() was called before sending state event", async () => {
                const handle = createAsyncHandle(client._unstable_sendDelayedStateEvent);

                const manager = new MembershipManager({}, room, client, callSession);
                manager.join([focus]);
                handle.reject?.(
                    new MatrixError(
                        { errcode: "M_LIMIT_EXCEEDED" },
                        429,
                        undefined,
                        undefined,
                        new Headers({ "Retry-After": "1" }),
                    ),
                );

                await vi.advanceTimersByTimeAsync(1);
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
                // the user terminated the call locally
                await manager.leave();

                // Wait for all timers to be setup
                await vi.advanceTimersByTimeAsync(1000);

                // No new events should have been sent:
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(1);
            });
        });
        describe("retries sending update delayed leave event restart", () => {
            it("resends the initial check delayed update event", async () => {
                (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockRejectedValue(
                    new MatrixError(
                        { errcode: "M_LIMIT_EXCEEDED" },
                        429,
                        undefined,
                        undefined,
                        new Headers({ "Retry-After": "1" }),
                    ),
                );
                const manager = new MembershipManager({}, room, client, callSession);
                manager.join([focus]);

                // Hit rate limit
                await vi.advanceTimersByTimeAsync(1);
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(1);

                // Hit second rate limit.
                await vi.advanceTimersByTimeAsync(1000);
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(2);

                // Setup resolve
                (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockResolvedValue(undefined);
                await vi.advanceTimersByTimeAsync(1000);

                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(3);
                expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            });
        });
    });
    describe("unrecoverable errors", () => {
        // because legacy does not have a retry limit and no mechanism to communicate unrecoverable errors.
        it("throws, when reaching maximum number of retries for initial delayed event creation", async () => {
            const delayEventSendError = vi.fn();
            (client._unstable_sendDelayedStateEvent as Mock<any>).mockRejectedValue(
                new MatrixError(
                    { errcode: "M_LIMIT_EXCEEDED" },
                    429,
                    undefined,
                    undefined,
                    new Headers({ "Retry-After": "2" }),
                ),
            );
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], delayEventSendError);

            for (let i = 0; i < 10; i++) {
                await vi.advanceTimersByTimeAsync(2000);
            }
            expect(delayEventSendError).toHaveBeenCalled();
        });
        // because legacy does not have a retry limit and no mechanism to communicate unrecoverable errors.
        it("throws, when reaching maximum number of retries", async () => {
            const delayEventRestartError = vi.fn();
            (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockRejectedValue(
                new MatrixError(
                    { errcode: "M_LIMIT_EXCEEDED" },
                    429,
                    undefined,
                    undefined,
                    new Headers({ "Retry-After": "1" }),
                ),
            );
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], delayEventRestartError);

            for (let i = 0; i < 10; i++) {
                await vi.advanceTimersByTimeAsync(1000);
            }
            expect(delayEventRestartError).toHaveBeenCalled();
        });
        it("falls back to using pure state events when some error occurs while sending delayed events", async () => {
            const unrecoverableError = vi.fn();
            (client._unstable_sendDelayedStateEvent as Mock<any>).mockRejectedValue(new HTTPError("unknown", 601));
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await waitForMockCall(client.sendStateEvent);
            expect(unrecoverableError).not.toHaveBeenCalledWith();
            expect(client.sendStateEvent).toHaveBeenCalled();
        });
        it("retries before failing in case its a network error", async () => {
            const unrecoverableError = vi.fn();
            (client._unstable_sendDelayedStateEvent as Mock<any>).mockRejectedValue(new HTTPError("unknown", 501));
            const manager = new MembershipManager(
                { networkErrorRetryMs: 1000, maximumNetworkErrorRetryCount: 7 },
                room,
                client,
                callSession,
            );
            manager.join([focus], unrecoverableError);
            for (let retries = 0; retries < 7; retries++) {
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(retries + 1);
                await vi.advanceTimersByTimeAsync(1000);
            }
            expect(unrecoverableError).toHaveBeenCalled();
            expect(unrecoverableError.mock.lastCall![0].message).toMatch(
                "The MembershipManager shut down because of the end condition",
            );
            expect(client.sendStateEvent).not.toHaveBeenCalled();
        });
        it("does not carry network error retries over to a new membership after re-joining", async () => {
            const onError = vi.fn();
            const manager = new MembershipManager(
                { delayedLeaveEventRestartMs: 1000, networkErrorRetryMs: 1000, maximumNetworkErrorRetryCount: 6 },
                room,
                client,
                callSession,
            );
            manager.join([focus], onError);
            await waitForMockCall(client._unstable_restartScheduledDelayedEvent);
            client._unstable_restartScheduledDelayedEvent = vi.fn((_) => Promise.reject(new HTTPError("unknown", 501)));
            await vi.advanceTimersByTimeAsync(3000);
            expect(onError).not.toHaveBeenCalled();
            const rejoined = waitForMockCall(client.sendStateEvent);
            await manager.onRTCSessionMemberUpdate([]);
            await rejoined;
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            // The new membership gets the full retry budget rather than the remainder left over from the previous
            // one (which would give up after ~4s here).
            await vi.advanceTimersByTimeAsync(5000);
            expect(onError).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(2000);
            expect(onError).toHaveBeenCalled();
        });
        it("does not give up when delayed event restarts keep hitting the local timeout", async () => {
            const onError = vi.fn();
            const manager = new MembershipManager({ maximumNetworkErrorRetryCount: 3 }, room, client, callSession);
            const { promise: stuckPromise, reject: rejectStuckPromise } = Promise.withResolvers<EmptyObject>();
            const probablyLeftEmit = vi.fn();
            manager.on(MembershipManagerEvent.ProbablyLeft, probablyLeftEmit);
            manager.join([focus], onError);
            try {
                await waitForMockCall(client._unstable_restartScheduledDelayedEvent);
                // The server never answers restarts: each hits the 2s local timeout and is retried immediately.
                client._unstable_restartScheduledDelayedEvent = vi.fn((_) => stuckPromise);
                await vi.advanceTimersByTimeAsync(60000);
                // Way past `maximumNetworkErrorRetryCount` timeouts, but the server-side delayed leave bounds this
                // failure mode, so we keep retrying (and report probablyLeft) instead of shutting down.
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(29);
                expect(probablyLeftEmit).toHaveBeenCalledWith(true);
                expect(onError).not.toHaveBeenCalled();
                expect(manager.status).toBe(Status.Connected);
            } finally {
                rejectStuckPromise();
            }
        });
        it("falls back to using pure state events when UnsupportedDelayedEventsEndpointError encountered for delayed events", async () => {
            const unrecoverableError = vi.fn();
            (client._unstable_sendDelayedStateEvent as Mock<any>).mockRejectedValue(
                new UnsupportedDelayedEventsEndpointError("not supported", "sendDelayedStateEvent"),
            );
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await vi.advanceTimersByTimeAsync(1);

            expect(unrecoverableError).not.toHaveBeenCalled();
            expect(client.sendStateEvent).toHaveBeenCalled();
        });
        it.each([
            [
                "the homeserver has delayed events disabled",
                new MatrixError(
                    { errcode: "M_FORBIDDEN", error: "Sending delayed events is disabled on this homeserver" },
                    403,
                ),
            ],
            // What an embedded client gets when the widget host cannot relay the cause of the failure.
            ["a widget host answers with an untyped error", new Error("Error sending event")],
        ])("stays connected without a delayed leave event when %s", async (_, error) => {
            const unrecoverableError = vi.fn();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(error);
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await vi.advanceTimersByTimeAsync(60_000);

            // Once before joining and once more after the join, neither of which may stop the manager.
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
            expect(client._unstable_restartScheduledDelayedEvent).not.toHaveBeenCalled();
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            expect(unrecoverableError).not.toHaveBeenCalled();
            expect(manager.status).toBe(Status.Connected);
        });
        it("uses the delayed leave event again once the homeserver accepts it after a rejoin", async () => {
            const unrecoverableError = vi.fn();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await vi.advanceTimersByTimeAsync(1);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);

            // Our membership vanishes, and by now the homeserver schedules delayed events.
            vi.mocked(client._unstable_sendDelayedStateEvent).mockResolvedValue({ delay_id: "id" });
            const rejoined = waitForMockCall(client.sendStateEvent);
            await manager.onRTCSessionMemberUpdate([]);
            await rejoined;
            await vi.advanceTimersByTimeAsync(1);
            expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalled();

            // From here on, losing the delayed leave event without being able to replace it is fatal again.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_NOT_FOUND" }, 404),
            );
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            await vi.advanceTimersByTimeAsync(10_000);
            expect(unrecoverableError).toHaveBeenCalled();
        });
        it("keeps treating a lost delayed leave event as fatal when a rejoin cannot schedule a new one", async () => {
            const unrecoverableError = vi.fn();
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await waitForMockCall(client._unstable_restartScheduledDelayedEvent);

            // Delayed events worked. Then our membership vanishes and the homeserver refuses to schedule a new one,
            // both before and after the rejoin.
            vi.mocked(client._unstable_cancelScheduledDelayedEvent).mockResolvedValue({});
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            await manager.onRTCSessionMemberUpdate([]);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(unrecoverableError).toHaveBeenCalled();
        });
        it("stays connected when retrying the delayed leave event after joining without one runs out of retries", async () => {
            const unrecoverableError = vi.fn();
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValueOnce(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await waitForMockCall(client.sendStateEvent);

            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                new MatrixError(
                    { errcode: "M_LIMIT_EXCEEDED" },
                    429,
                    undefined,
                    undefined,
                    new Headers({ "Retry-After": "2" }),
                ),
            );
            await vi.advanceTimersByTimeAsync(60_000);
            // The join attempt, plus the first attempt after joining and its 10 retries.
            expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(12);
            expect(unrecoverableError).not.toHaveBeenCalled();
            expect(manager.status).toBe(Status.Connected);
        });
        it("throws when a delayed leave event that worked before can no longer be scheduled", async () => {
            const unrecoverableError = vi.fn();
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([focus], unrecoverableError);
            await waitForMockCall(client._unstable_restartScheduledDelayedEvent);

            // The delayed leave event is gone and the homeserver refuses to schedule a new one.
            vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_NOT_FOUND" }, 404),
            );
            vi.mocked(client._unstable_sendDelayedStateEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            await vi.advanceTimersByTimeAsync(10_000);
            expect(unrecoverableError).toHaveBeenCalled();
        });
    });
    describe("probablyLeft", () => {
        it("emits probablyLeft when the membership manager could not hear back from the server for the duration of the delayed event", async () => {
            const manager = new MembershipManager(
                { delayedLeaveEventDelayMs: 10000 },
                room,
                client,

                callSession,
            );
            const { promise: stuckPromise, reject: rejectStuckPromise } = Promise.withResolvers<EmptyObject>();
            const probablyLeftEmit = vi.fn();
            manager.on(MembershipManagerEvent.ProbablyLeft, probablyLeftEmit);
            manager.join([focus]);
            try {
                // Let the scheduler run one iteration so that we can send the join state event
                await waitForMockCall(client._unstable_restartScheduledDelayedEvent);

                // We never resolve the delayed event so that we can test the probablyLeft event.
                // This simulates the case where the server does not respond to the delayed event.
                client._unstable_restartScheduledDelayedEvent = vi.fn((_) => stuckPromise);
                expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
                expect(manager.status).toBe(Status.Connected);
                expect(probablyLeftEmit).not.toHaveBeenCalledWith(true);
                // We expect the probablyLeft event to be emitted after the `delayedLeaveEventDelayMs` = 10000.
                // We also track the calls to updated the delayed event that all will never resolve to simulate the server not responding.
                // The numbers are a bit arbitrary since we use the local timeout that does not perfectly match the 5s check interval in this test.
                await vi.advanceTimersByTimeAsync(5000);
                // No emission after 5s
                expect(probablyLeftEmit).not.toHaveBeenCalledWith(true);
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(4999);
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(3);
                expect(probablyLeftEmit).not.toHaveBeenCalledWith(true);

                // Reset mocks before we setup the next delayed event restart by advancing the timers 1 more ms.
                (client._unstable_restartScheduledDelayedEvent as Mock<any>).mockResolvedValue({});

                // Emit after 10s
                await vi.advanceTimersByTimeAsync(1);
                expect(client._unstable_restartScheduledDelayedEvent).toHaveBeenCalledTimes(4);
                expect(probablyLeftEmit).toHaveBeenCalledWith(true);

                // Mock a sync which does not include our own membership
                await manager.onRTCSessionMemberUpdate([]);
                // Wait for the current ongoing delayed event sending to finish
                await vi.advanceTimersByTimeAsync(1);
                // We should send a new state event and an associated delayed leave event.
                expect(client._unstable_sendDelayedStateEvent).toHaveBeenCalledTimes(2);
                expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
                // At the same time we expect the probablyLeft event to be emitted with false so we are back operational.
                expect(probablyLeftEmit).toHaveBeenCalledWith(false);
            } finally {
                rejectStuckPromise();
            }
        });
    });

    describe("updateCallIntent()", () => {
        it("should fail if the user has not joined the call", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            // After joining we want our own focus to be the one we select.
            await expect(manager.updateCallIntent("video")).rejects.toThrowErrorMatchingInlineSnapshot(
                `[Error: You cannot update your intent before joining the call]`,
            );
        });

        it.each([
            ["video", "video"],
            ["m.video", "video"],
        ])("can adjust the intent to %s, writing %s to the state event", async (newIntent, written) => {
            const manager = new MembershipManager({}, room, client, callSession);
            manager.join([]);
            expect(manager.isActivated()).toEqual(true);
            const membership = mockCallMembership(
                { ...sessionMembershipTemplate, user_id: client.getUserId()! },
                room.roomId,
            );
            await manager.onRTCSessionMemberUpdate([membership]);
            await manager.updateCallIntent(newIntent);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as SessionMembershipData;
            expect(eventContent["created_ts"]).toEqual(membership.createdTs());
            expect(eventContent["m.call.intent"]).toEqual(written);
        });

        it.each([
            ["video", "video"],
            ["m.video", "video"],
            ["video", "m.video"],
            ["m.video", "m.video"],
        ])("does nothing if the intent %s doesn't change from %s", async (newIntent, configuredIntent) => {
            const manager = new MembershipManager({ callIntent: configuredIntent }, room, client, callSession);
            manager.join([]);
            const membership = mockCallMembership(
                { ...sessionMembershipTemplate, "user_id": client.getUserId()!, "m.call.intent": "video" },
                room.roomId,
            );
            await manager.onRTCSessionMemberUpdate([membership]);
            await manager.updateCallIntent(newIntent);
            expect(client.sendStateEvent).toHaveBeenCalledTimes(0);
        });
    });

    describe("updateApplicationData()", () => {
        it("should fail if the user has not joined the call", async () => {
            const manager = new MembershipManager({}, room, client, callSession);
            await expect(
                manager.updateApplicationData({ "org.example.key": 1 }),
            ).rejects.toThrowErrorMatchingInlineSnapshot(
                `[Error: You cannot update your application data before joining the call]`,
            );
        });

        it("publishes the data at the top level of a legacy membership", async () => {
            const manager = new MembershipManager(
                { applicationData: { "org.example.key": "initial" } },
                room,
                client,
                callSession,
            );
            const sent = waitForMockCall(client.sendStateEvent);
            manager.join([]);
            await sent;
            expect(
                (vi.mocked(client.sendStateEvent).mock.calls[0][2] as Record<string, unknown>)["org.example.key"],
            ).toBe("initial");
            const membership = mockCallMembership(
                {
                    ...sessionMembershipTemplate,
                    "user_id": client.getUserId()!,
                    "org.example.key": "initial",
                } as SessionMembershipData & { user_id: string },
                room.roomId,
            );
            await manager.onRTCSessionMemberUpdate([membership]);
            // Unchanged data sends nothing
            await manager.updateApplicationData({ "org.example.key": "initial" });
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
            await manager.updateApplicationData({ "org.example.key": { nested: true } });
            expect(client.sendStateEvent).toHaveBeenCalledTimes(2);
            const eventContent = vi.mocked(client.sendStateEvent).mock.calls[1][2] as Record<string, unknown>;
            expect(eventContent["org.example.key"]).toEqual({ nested: true });
            // The session's own fields can't be overridden
            await manager.updateApplicationData({ application: "m.not.a.call", device_id: "X" });
            const overridden = vi.mocked(client.sendStateEvent).mock.calls[2][2] as SessionMembershipData;
            expect(overridden.application).toBe("m.call");
            expect(overridden.device_id).toBe("AAAAAAA");
        });

        it("drops the keys the SDK writes itself from the data", async () => {
            const manager = new MembershipManager(
                {
                    applicationData: {
                        "org.example.key": "initial",
                        "type": "m.not.a.call",
                        "intent": "m.video",
                        "m.call.intent": "video",
                        "capabilities": ["m.render_audio"],
                    },
                },
                room,
                client,
                callSession,
            );
            const sent = waitForMockCall(client.sendStateEvent);
            manager.join([]);
            await sent;
            const eventContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as Record<string, unknown>;
            expect(eventContent["org.example.key"]).toBe("initial");
            expect(eventContent["application"]).toBe("m.call");
            expect(eventContent["intent"]).toBeUndefined();
            expect(eventContent["m.call.intent"]).toBeUndefined();
            expect(eventContent["capabilities"]).toBeUndefined();

            const membership = mockCallMembership(
                {
                    ...sessionMembershipTemplate,
                    "user_id": client.getUserId()!,
                    "org.example.key": "initial",
                } as SessionMembershipData & { user_id: string },
                room.roomId,
            );
            await manager.onRTCSessionMemberUpdate([membership]);
            // Reserved keys are dropped before comparing, so this is a no-op
            await manager.updateApplicationData({ "org.example.key": "initial", "m.call.intent": "audio" });
            expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
        });
    });

    describe("StickyEventMembershipManager", () => {
        beforeEach(() => {
            // Provide a default mock that is like the default "non error" server behaviour.
            (client._unstable_sendStickyDelayedEvent as Mock<any>).mockResolvedValue({ delay_id: "id" });
            (client._unstable_sendStickyEvent as Mock<any>).mockResolvedValue(undefined);
        });

        describe("join()", () => {
            describe("sends an rtc membership event", () => {
                it("sends a membership event and schedules delayed leave when joining a call", async () => {
                    const restartScheduledDelayedEventHandle = createAsyncHandle<void>(
                        client._unstable_restartScheduledDelayedEvent,
                    );
                    const memberManager = new StickyEventMembershipManager(
                        {
                            applicationData: { "org.example.key": "value" },
                            callCapabilities: ["m.render_audio", "m.render_video"],
                        },
                        room,
                        client,
                        callSession,
                        "@alice:example.org:AAAAAAA_m.call",
                    );

                    memberManager.join([focus]);

                    await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                    // Test we sent the initial join
                    expect(client._unstable_sendStickyEvent).toHaveBeenCalledWith(
                        room.roomId,
                        3600000,
                        null,
                        "m.rtc.member",
                        {
                            application: {
                                "type": "m.call",
                                "org.example.key": "value",
                                "capabilities": ["m.render_audio", "m.render_video"],
                            },
                            member: {
                                user_id: "@alice:example.org",
                                id: "@alice:example.org:AAAAAAA_m.call",
                                device_id: "AAAAAAA",
                                membership: "join",
                            },
                            slot_id: "m.call#ROOM",
                            transports: {
                                // The transport is published under the stable type only.
                                published: [{ type: "m.livekit", livekit_service_url: focus.livekit_service_url }],
                                can_subscribe: ["m.livekit"],
                            },
                            msc4354_sticky_key: "@alice:example.org:AAAAAAA_m.call",
                        },
                    );
                    restartScheduledDelayedEventHandle.resolve?.();

                    // Ensure we have sent the delayed disconnect event.
                    expect(client._unstable_sendStickyDelayedEvent).toHaveBeenCalledWith(
                        room.roomId,
                        MAX_STICKY_DURATION_MS,
                        8000,
                        null,
                        "m.rtc.member",
                        {
                            slot_id: "m.call#ROOM",
                            member: { id: "@alice:example.org:AAAAAAA_m.call", membership: "leave" },
                            msc4354_sticky_key: "@alice:example.org:AAAAAAA_m.call",
                        },
                    );
                    // ..once
                    expect(client._unstable_sendStickyDelayedEvent).toHaveBeenCalledTimes(1);
                });
                it("publishes LiveKit transports under the stable type and other transports as they are", async () => {
                    const otherTransport = { type: "org.example.transport", foo: "bar" };
                    new StickyEventMembershipManager({}, room, client, callSession, "member-id").join([
                        { type: "m.livekit", url: "wss://sfu.example.org" },
                        { type: "livekit", url: "wss://legacy.example.org" },
                        otherTransport,
                    ]);
                    await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                    const eventContent = vi.mocked(client._unstable_sendStickyEvent).mock
                        .calls[0][4] as RtcMembershipData;
                    expect(eventContent.transports).toStrictEqual({
                        published: [
                            { type: "m.livekit", url: "wss://sfu.example.org" },
                            { type: "m.livekit", url: "wss://legacy.example.org" },
                            otherTransport,
                        ],
                        can_subscribe: ["m.livekit"],
                    });
                });
                it("publishes a transport listed under both LiveKit types only once", async () => {
                    new StickyEventMembershipManager({}, room, client, callSession, "member-id").join([
                        { type: "livekit", url: "wss://sfu.example.org" },
                        { type: "m.livekit", url: "wss://sfu.example.org" },
                    ]);
                    await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                    const eventContent = vi.mocked(client._unstable_sendStickyEvent).mock
                        .calls[0][4] as RtcMembershipData;
                    expect(eventContent.transports.published).toStrictEqual([
                        { type: "m.livekit", url: "wss://sfu.example.org" },
                    ]);
                });
            });
            it.each([
                ["m.audio", "m.audio"],
                ["video", "m.video"],
            ])("publishes the intent %s under the stable key only, as %s", async (configuredIntent, stableIntent) => {
                const memberManager = new StickyEventMembershipManager(
                    { callIntent: configuredIntent, applicationData: { "m.call.intent": "stray" } },
                    room,
                    client,
                    callSession,
                    "@alice:example.org:AAAAAAA_m.call",
                );
                memberManager.join([focus]);
                await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                expect(client._unstable_sendStickyEvent).toHaveBeenCalledWith(
                    room.roomId,
                    3600000,
                    null,
                    "m.rtc.member",
                    expect.objectContaining({
                        application: { type: "m.call", intent: stableIntent },
                    }),
                );
            });
            it("drops intent and capabilities given in applicationData", async () => {
                const memberManager = new StickyEventMembershipManager(
                    {
                        applicationData: {
                            "org.example.key": "value",
                            "intent": "m.video",
                            "m.call.intent": "video",
                            "capabilities": ["m.render_audio"],
                        },
                    },
                    room,
                    client,
                    callSession,
                    "@alice:example.org:AAAAAAA_m.call",
                );
                memberManager.join([focus]);
                await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                expect(client._unstable_sendStickyEvent).toHaveBeenCalledWith(
                    room.roomId,
                    3600000,
                    null,
                    "m.rtc.member",
                    expect.objectContaining({
                        application: { "type": "m.call", "org.example.key": "value" },
                    }),
                );
            });
            it("sends a leave event with member.membership leave when the scheduled delayed leave is gone", async () => {
                const memberManager = new StickyEventMembershipManager(
                    undefined,
                    room,
                    client,
                    callSession,
                    "@alice:example.org:AAAAAAA_m.call",
                );
                memberManager.join([focus]);
                await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                await vi.advanceTimersByTimeAsync(1);
                (client._unstable_sendScheduledDelayedEvent as Mock<any>).mockRejectedValue(
                    new MatrixError({ errcode: "M_NOT_FOUND" }, 404),
                );

                await memberManager.leave();

                // We send a normal leave event since we failed using sendScheduledDelayedEvent.
                expect(client._unstable_sendStickyEvent).toHaveBeenLastCalledWith(
                    room.roomId,
                    MAX_STICKY_DURATION_MS,
                    null,
                    "m.rtc.member",
                    {
                        slot_id: "m.call#ROOM",
                        member: { id: "@alice:example.org:AAAAAAA_m.call", membership: "leave" },
                        msc4354_sticky_key: "@alice:example.org:AAAAAAA_m.call",
                    },
                );
            });
            it("preserves UnsupportedStickyEventsEndpointError on `cause` when wrapping", async () => {
                const stickyError = new UnsupportedStickyEventsEndpointError(
                    "Server does not support the sticky events",
                    "sendStickyEvent",
                );
                (client._unstable_sendStickyEvent as Mock<any>).mockRejectedValue(stickyError);

                const unrecoverableError = vi.fn();
                const memberManager = new StickyEventMembershipManager(
                    undefined,
                    room,
                    client,
                    callSession,
                    "@alice:example.org:AAAAAAA_m.call",
                );
                memberManager.join([focus], unrecoverableError);
                await vi.advanceTimersByTimeAsync(1);

                expect(unrecoverableError).toHaveBeenCalled();
                expect(unrecoverableError.mock.lastCall![0].cause).toBe(stickyError);
            });
        });

        it("stays connected without a delayed leave event when the homeserver has delayed events disabled", async () => {
            const unrecoverableError = vi.fn();
            vi.mocked(client._unstable_sendStickyDelayedEvent).mockRejectedValue(
                new MatrixError({ errcode: "M_FORBIDDEN" }, 403),
            );
            vi.mocked(client._unstable_sendStickyEvent).mockResolvedValue({ event_id: "id" });
            const manager = new StickyEventMembershipManager(
                {},
                room,
                client,
                callSession,
                "@alice:example.org:AAAAAAA_m.call",
            );
            manager.join([focus], unrecoverableError);
            await vi.advanceTimersByTimeAsync(60_000);

            expect(client._unstable_sendStickyDelayedEvent).toHaveBeenCalledTimes(2);
            expect(client._unstable_sendStickyEvent).toHaveBeenCalledTimes(1);
            expect(unrecoverableError).not.toHaveBeenCalled();
            expect(manager.status).toBe(Status.Connected);
        });

        describe("background timers", () => {
            it("rejoins rather than letting the sticky event vanish while the restart stays rate limited", async () => {
                // A sticky event vanishes an hour after it was sent, whatever `expires` (4h by default) says, so that
                // is the deadline the expiry update has to meet. Periodic restarts are far apart so that only the
                // expiry update meets the rate limit.
                const unrecoverableError = vi.fn();
                const manager = new StickyEventMembershipManager(
                    { delayedLeaveEventRestartMs: 2 * 60 * 60_000 },
                    room,
                    client,
                    callSession,
                    "@alice:example.org:AAAAAAA_m.call",
                );
                manager.join([focus], unrecoverableError);
                await waitForMockCall(client._unstable_sendStickyEvent, Promise.resolve({ event_id: "id" }));
                await vi.advanceTimersByTimeAsync(1);
                vi.mocked(client._unstable_sendStickyEvent).mockClear();

                vi.mocked(client._unstable_restartScheduledDelayedEvent).mockRejectedValue(rateLimitError(30));
                // The expiry update is due 5s before the hour. Measured against `expires` it would have three hours
                // to keep retrying, while the sticky event is long gone.
                await vi.advanceTimersByTimeAsync(61 * 60_000);

                // Instead we gave the membership up when the sticky event vanished and joined again.
                expect(client._unstable_sendStickyEvent).toHaveBeenCalledTimes(1);
                expect(unrecoverableError).not.toHaveBeenCalled();
                expect(manager.status).toBe(Status.Connected);
            });
        });
    });
});

it("Should prefix log with MembershipManager used", () => {
    const client = makeMockClient("@alice:example.org", "AAAAAAA");
    const room = makeMockRoom([sessionMembershipTemplate]);

    const membershipManager = new MembershipManager(undefined, room, client, callSession);

    const spy = vi.spyOn(console, "error");
    // Double join
    membershipManager.join([]);
    membershipManager.join([]);

    expect(spy).toHaveBeenCalled();
    const logline: string = spy.mock.calls[0][0];
    expect(logline.startsWith("[MembershipManager]")).toBe(true);
});
