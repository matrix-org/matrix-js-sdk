/*
Copyright 2023-2026 The Matrix.org Foundation C.I.C.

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

import { type Mock } from "vitest";

import { EventTimeline, EventType, KnownMembership, MatrixClient, type Room } from "../../../src";
import {
    type CallMembership,
    type JoinSessionConfig,
    MatrixRTCSession,
    MatrixRTCSessionEvent,
    MembershipManagerEvent,
    Status,
} from "../../../src/matrixrtc";
import {
    makeMockRoom,
    type MembershipData,
    mockRoomState,
    mockRTCEvent,
    mockSlotEvent,
    owmMemberIdentity,
    rtcMembershipTemplate,
    sessionMembershipTemplate,
} from "./mocks";
import { RoomStickyEventsEvent, type StickyMatrixEvent } from "../../../src/models/room-sticky-events.ts";
import { RoomStateEvent } from "../../../src/models/room-state.ts";
import {
    RTC_SLOT_ENCRYPTION_PER_MEMBER,
    type RtcSlotEncryptionContent,
    type RtcSlotEventContent,
} from "../../../src/matrixrtc/types.ts";
import { StickyEventMembershipManager } from "../../../src/matrixrtc/MembershipManager.ts";
import { flushPromises } from "../../test-utils/flushPromises.ts";
import { UnsupportedStickyEventsEndpointError } from "../../../src/errors.ts";
import {
    computeRtcIdentityRaw,
    type RtcMembershipData,
    type SessionMembershipData,
} from "../../../src/matrixrtc/membershipData/index.ts";

const mockFocus = { type: "mock" };

const callSession = { id: "room", application: "m.call" };

describe("MatrixRTCSession", () => {
    let client: MatrixClient;
    let sess: MatrixRTCSession | undefined;

    beforeEach(() => {
        client = new MatrixClient({ baseUrl: "base_url" });
        client.getUserId = vi.fn().mockReturnValue("@alice:example.org");
        client.getDeviceId = vi.fn().mockReturnValue("AAAAAAA");
        client.sendEvent = vi.fn().mockResolvedValue({ event_id: "success" });
        client.decryptEventIfNeeded = vi.fn();
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        client.stopClient();
        client.matrixRTC.stop();
        if (sess) await sess.stop();
        sess = undefined;
    });

    describe.each([
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
            createWithDefaults: true, // Create MatrixRTCSession with defaults
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
        },
        {
            listenForStickyEvents: false,
            listenForMemberStateEvents: true,
            testCreateSticky: false,
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: true,
            testCreateSticky: true,
            createWithDefaults: false,
        },
        {
            listenForStickyEvents: true,
            listenForMemberStateEvents: false,
            testCreateSticky: true,
            createWithDefaults: false,
        },
    ])(
        "roomsessionForSlot listenForSticky=$listenForStickyEvents listenForMemberStateEvents=$listenForMemberStateEvents testCreateSticky=$testCreateSticky",
        (testConfig) => {
            function generateMembership(
                opts: { type: string; callId?: string; createdTs?: number; expires?: number; deviceId?: string } = {
                    type: "m.call",
                },
            ): MembershipData {
                if (testConfig.testCreateSticky) {
                    // Ignoring createdTs, expires which are legacy
                    return {
                        ...rtcMembershipTemplate,
                        member: {
                            ...rtcMembershipTemplate.member,
                            device_id: opts.deviceId ?? rtcMembershipTemplate.member.device_id,
                        },
                        slot_id: opts.callId ? `${opts.type}#${opts.callId}` : rtcMembershipTemplate.slot_id,
                        application: {
                            ...rtcMembershipTemplate.application,
                            type: opts.type,
                        },
                    } satisfies RtcMembershipData & { user_id: string };
                }

                return {
                    ...sessionMembershipTemplate,
                    application: opts.type,
                    device_id: opts.deviceId ?? sessionMembershipTemplate.device_id,
                    call_id: opts.callId ?? sessionMembershipTemplate.call_id,
                    created_ts: opts.createdTs,
                    expires: opts.expires,
                } satisfies SessionMembershipData & { user_id: string };
            }

            it(`will ${testConfig.listenForMemberStateEvents ? "" : "NOT"} throw if the room does not have any state stored`, async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue(undefined),
                } as unknown as EventTimeline);

                const warnLogSpy = vi.spyOn(console, "warn");
                warnLogSpy.mockClear();
                const stateWarningWasLogged = () =>
                    warnLogSpy.mock.calls.find((call) => (call[1] as string).includes("Couldn't get state for room"));

                const sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, testConfig);
                await sess.initialMembershipCalculated;

                if (testConfig.listenForMemberStateEvents) {
                    expect(stateWarningWasLogged()).toBeTruthy();
                } else {
                    expect(stateWarningWasLogged()).toBeFalsy();
                }
            });

            it("creates a room-scoped session from room state", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);

                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(1);
                expect(sess?.memberships[0].slotDescription.id).toEqual("room");
                expect(sess?.memberships[0].scope).toEqual(testConfig.testCreateSticky ? undefined : "m.room");
                expect(sess?.memberships[0].applicationData).toEqual({ type: "m.call" });
                expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
                expect(sess?.memberships[0].isExpired()).toEqual(false);
                expect(sess?.slotDescription.id).toEqual("room");
            });

            it("ignores memberships where application is not m.call", () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate, {
                    application: "not-m.call",
                });
                const mockRoom = makeMockRoom([testMembership], testConfig.testCreateSticky);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess?.memberships).toHaveLength(0);
            });

            it("ignores memberships where callId is not empty", () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate, {
                    call_id: "not-empty",
                    scope: "m.room",
                });
                const mockRoom = makeMockRoom([testMembership], testConfig.testCreateSticky);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess?.memberships).toHaveLength(0);
            });

            it("ignores expired memberships events if legacy session", async () => {
                vi.useFakeTimers();
                const expiredMembership = generateMembership({ type: "m.call", expires: 1000, deviceId: "EXPIRED" });
                const mockRoom = makeMockRoom([generateMembership(), expiredMembership], testConfig.testCreateSticky);

                vi.advanceTimersByTime(2000);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                )!;
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(testConfig.testCreateSticky ? 2 : 1);
                expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
            });

            it("ignores memberships events of members not in the room", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                mockRoom.hasMembershipState.mockImplementation((state) => state === KnownMembership.Join);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(0);
            });

            it("ignores memberships events with no sender", async () => {
                // Force the sender to be undefined.
                const mockRoom = makeMockRoom(
                    [{ ...sessionMembershipTemplate, user_id: "" }],
                    testConfig.testCreateSticky,
                );
                mockRoom.hasMembershipState.mockImplementation((state) => state === KnownMembership.Join);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(0);
            });

            it("honours created_ts", async () => {
                vi.useFakeTimers();
                vi.setSystemTime(500);
                const expiredMembership = generateMembership({ type: "m.call", createdTs: 500, expires: 1000 });
                const mockRoom = makeMockRoom([expiredMembership], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships[0].getAbsoluteExpiry()).toEqual(
                    testConfig.testCreateSticky ? undefined : 1500,
                );
            });

            it("returns empty session if no membership events are present", async () => {
                const mockRoom = makeMockRoom([], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships).toHaveLength(0);
            });

            it("safely ignores events with no memberships section", () => {
                const event = {
                    getType: vi.fn().mockReturnValue(EventType.GroupCallMemberPrefix),
                    getContent: vi.fn().mockReturnValue({}),
                    getSender: vi.fn().mockReturnValue("@mock:user.example"),
                    getTs: vi.fn().mockReturnValue(1000),
                    getLocalAge: vi.fn().mockReturnValue(0),
                };
                const mockRoom = makeMockRoom([]);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue({
                        on: vi.fn(),
                        off: vi.fn(),
                        getStateEvents: (type: string, stateKey?: string) => {
                            if (type !== EventType.GroupCallMemberPrefix) return stateKey === undefined ? [] : null;
                            return stateKey === undefined ? [event] : null;
                        },
                        events: new Map([
                            [
                                EventType.GroupCallMemberPrefix,
                                {
                                    size: () => true,
                                    has: (_stateKey: string) => true,
                                    get: (_stateKey: string) => event,
                                    values: () => [event],
                                },
                            ],
                        ]),
                    }),
                } as unknown as EventTimeline);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.memberships).toHaveLength(0);
            });

            it("safely ignores events with junk memberships section", () => {
                const event = {
                    getType: vi.fn().mockReturnValue(EventType.GroupCallMemberPrefix),
                    getContent: vi.fn().mockReturnValue({ memberships: ["i am a fish"] }),
                    getSender: vi.fn().mockReturnValue("@mock:user.example"),
                    getTs: vi.fn().mockReturnValue(1000),
                    getLocalAge: vi.fn().mockReturnValue(0),
                };
                const mockRoom = makeMockRoom([]);
                mockRoom.getLiveTimeline.mockReturnValue({
                    getState: vi.fn().mockReturnValue({
                        on: vi.fn(),
                        off: vi.fn(),
                        getStateEvents: (type: string, stateKey?: string) => {
                            if (type !== EventType.GroupCallMemberPrefix) return stateKey === undefined ? [] : null;
                            return stateKey === undefined ? [event] : null;
                        },
                        events: new Map([
                            [
                                EventType.GroupCallMemberPrefix,
                                {
                                    size: () => true,
                                    has: (_stateKey: string) => true,
                                    get: (_stateKey: string) => event,
                                    values: () => [event],
                                },
                            ],
                        ]),
                    }),
                } as unknown as EventTimeline);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.memberships).toHaveLength(0);
            });

            it("ignores memberships with no device_id", async () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate);
                (testMembership.device_id as string | undefined) = undefined;
                const mockRoom = makeMockRoom([testMembership]);
                const sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess.memberships).toHaveLength(0);
            });

            it("ignores memberships with no call_id", async () => {
                const testMembership = Object.assign({}, sessionMembershipTemplate);
                (testMembership.call_id as string | undefined) = undefined;
                const mockRoom = makeMockRoom([testMembership]);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess.memberships).toHaveLength(0);
            });

            it("assigns RTC backend identities to memberships", async () => {
                const mockRoom = makeMockRoom([generateMembership()], testConfig.testCreateSticky);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                await sess.initialMembershipCalculated;
                expect(sess?.memberships.length).toEqual(1);
                // Backend identity is expected to not be hashed with a legacy (session) membership
                // which publishes a legacy (livekit_service_url) transport
                expect(sess?.memberships[0].backendIdentities).toEqual([
                    testConfig.testCreateSticky
                        ? await computeRtcIdentityRaw(
                              rtcMembershipTemplate.member.user_id,
                              rtcMembershipTemplate.member.id,
                          )
                        : "@mock:user.example:AAAAAAA",
                ]);
            });

            it("computes the right slot ID", () => {
                const mockRoom = makeMockRoom([]);
                sess = MatrixRTCSession.sessionForSlot(
                    client,
                    mockRoom,
                    callSession,
                    testConfig.createWithDefaults ? undefined : testConfig,
                );
                expect(sess.slotId).toBe("m.call#room");
            });
        },
    );

    describe("which memberships are in the room-wide call", () => {
        const stateMembership = (application: string, callId: string): MembershipData => ({
            ...sessionMembershipTemplate,
            application,
            call_id: callId,
        });
        const stickyMembership = (application: string, slotId: string): MembershipData => ({
            ...rtcMembershipTemplate,
            application: { type: application },
            slot_id: slotId,
        });

        it.each([
            ["a state event with an empty call_id", stateMembership("m.call", ""), false, true],
            ["a state event with a call_id of room", stateMembership("m.call", "room"), false, true],
            ["a state event with a call_id of ROOM", stateMembership("m.call", "ROOM"), false, false],
            ["a sticky event naming m.call#room", stickyMembership("m.call", "m.call#room"), true, true],
            ["a sticky event naming m.call#ROOM", stickyMembership("m.call", "m.call#ROOM"), true, false],
            ["a state event of another application", stateMembership("org.example", "room"), false, false],
            ["a sticky event of another application", stickyMembership("org.example", "org.example#room"), true, false],
        ])("%s: %s", async (_name, membership, sticky, isMember) => {
            const mockRoom = makeMockRoom([membership], sticky);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, { application: "m.call", id: "room" });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(isMember ? 1 : 0);
        });

        it("the default session of a client is for the room-wide call", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate], false);
            sess = client.matrixRTC.getRoomSession(mockRoom);
            await sess.initialMembershipCalculated;
            expect(client.matrixRTC.slotDescription).toStrictEqual({ application: "m.call", id: "room" });
            expect(sess.slotId).toBe("m.call#room");
            expect(sess.memberships).toHaveLength(1);
        });

        it("a session using the unstable slot ID is a different call", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate], false);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, { application: "m.call", id: "ROOM" });
            await sess.initialMembershipCalculated;
            // Nobody who is in the room-wide call is in this one.
            expect(sess.slotId).toBe("m.call#ROOM");
            expect(sess.memberships).toHaveLength(0);
        });

        it("a session of another application doesn't hold m.call memberships with the same ID", async () => {
            const mockRoom = makeMockRoom([stateMembership("m.call", "room")], false);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, { application: "org.example", id: "room" });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(0);
        });
    });

    describe("roomsessionForSlot combined state", () => {
        it("perfers sticky events when both membership and sticky events appear for the same user", async () => {
            // Create a room with identical member state and sticky state for the same user.
            const mockRoom = makeMockRoom([rtcMembershipTemplate]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        msc4354_sticky_key: `_${rtcMembershipTemplate.user_id}_${rtcMembershipTemplate.member.device_id}`,
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            // Expect for there to be one membership as the state has been merged down.
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess?.memberships.length).toEqual(1);
            expect(sess?.memberships[0].slotDescription.id).toEqual("room");
            expect(sess?.memberships[0].scope).toEqual(undefined);
            expect(sess?.memberships[0].applicationData).toEqual({ type: "m.call" });
            expect(sess?.memberships[0].deviceId).toEqual("AAAAAAA");
            expect(sess?.memberships[0].isExpired()).toEqual(false);
            expect(sess?.slotDescription.id).toEqual("room");
        });
        it("ignores left sticky memberships", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        user_id: "@left:user.example",
                        slot_id: "m.call#room",
                        member: { id: "MEMBER", membership: "leave" },
                        msc4354_sticky_key: "MEMBER",
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("ignores sticky memberships with member.membership leave", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        user_id: "@left:user.example",
                        slot_id: "m.call#room",
                        member: { id: "MEMBER", membership: "leave" },
                        leave_reason: { code: "leave" },
                        msc4354_sticky_key: "MEMBER",
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("ignores sticky memberships that carry member.membership leave alongside join data", async () => {
            const mockRoom = makeMockRoom([]);
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        member: { ...rtcMembershipTemplate.member, membership: "leave" },
                    },
                    mockRoom.roomId,
                    5000,
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toEqual([]);
        });
        it("combines sticky and membership events when both exist", async () => {
            // Create a room with identical member state and sticky state for the same user.
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            const stickyUserId = "@stickyev:user.example";
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                const ev = mockRTCEvent(
                    {
                        ...rtcMembershipTemplate,
                        member: {
                            ...rtcMembershipTemplate.member,
                            user_id: stickyUserId,
                        },
                        user_id: stickyUserId,
                        msc4354_sticky_key: `_${stickyUserId}_${rtcMembershipTemplate.member.device_id}`,
                    },
                    mockRoom.roomId,
                    15000,
                    Date.now() - 1000, // Sticky event comes first.
                );
                return [ev as StickyMatrixEvent];
            });

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;

            const memberships = sess.memberships;
            expect(memberships.length).toEqual(2);
            expect(memberships[0].sender).toEqual(stickyUserId);
            expect(memberships[0].slotDescription.id).toEqual("room");
            expect(memberships[0].scope).toEqual(undefined);
            expect(memberships[0].applicationData).toEqual({ type: "m.call" });
            expect(memberships[0].deviceId).toEqual("AAAAAAA");
            expect(memberships[0].isExpired()).toEqual(false);

            // Then state
            expect(memberships[1].sender).toEqual(sessionMembershipTemplate.user_id);

            expect(sess?.slotDescription.id).toEqual("room");
        });
        it("handles an incoming sticky event to an existing session", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate], false);
            const stickyUserId = "@stickyev:user.example";

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession, {
                listenForStickyEvents: true,
                listenForMemberStateEvents: true,
            });
            await sess.initialMembershipCalculated;
            expect(sess.memberships.length).toEqual(1);
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            const stickyEv = mockRTCEvent(
                {
                    ...rtcMembershipTemplate,
                    member: {
                        ...rtcMembershipTemplate.member,
                        user_id: stickyUserId,
                    },
                    user_id: stickyUserId,
                    msc4354_sticky_key: `_${stickyUserId}_${rtcMembershipTemplate.member.device_id}`,
                },
                mockRoom.roomId,
                15000,
                Date.now() - 1000, // Sticky event comes first.
            ) as StickyMatrixEvent;
            mockRoom._unstable_getStickyEvents.mockImplementation(() => {
                return [stickyEv];
            });
            mockRoom.emit(RoomStickyEventsEvent.Update, [stickyEv], [], []);
            await membershipRecalculated;
            expect(sess.memberships.length).toEqual(2);
        });
    });

    describe("getConsensusIntent", () => {
        it.each([
            [undefined, undefined, undefined],
            ["audio", undefined, "m.audio"],
            ["m.audio", undefined, "m.audio"],
            ["audio", "m.audio", "m.audio"],
            ["m.video", "video", "m.video"],
            ["audio", "video", undefined],
            ["m.audio", "m.video", undefined],
            ["custom", "custom", "custom"],
        ])("gets correct consensus for %s + %s = %s (%s)", async (intentA, intentB, stable) => {
            vi.useFakeTimers();
            vi.setSystemTime(4000);
            const mockRoom = makeMockRoom([
                Object.assign({}, sessionMembershipTemplate, { "m.call.intent": intentA }),
                Object.assign({}, sessionMembershipTemplate, { "m.call.intent": intentB }),
            ]);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.getConsensusIntent()).toEqual(stable);
            vi.useRealTimers();
        });
    });

    describe("joining", () => {
        let mockRoom: Room;
        let sendEventMock: Mock;
        let sendStickyEventMock: Mock;
        let sendStateEventMock: Mock;

        let sentStateEvent: Promise<void>;
        beforeEach(async () => {
            sentStateEvent = new Promise((resolve) => {
                // Has to return a promise with an event id: the membership manager awaits it, and
                // shuts itself down with an unrecoverable error if the send does not resolve.
                sendStateEventMock = vi.fn(() => {
                    resolve();
                    return Promise.resolve({ event_id: "$own-membership-event" });
                });
            });
            sendEventMock = vi.fn().mockResolvedValue(undefined);
            sendStickyEventMock = vi.fn().mockResolvedValue(undefined);
            client.sendStateEvent = sendStateEventMock;
            client.sendEvent = sendEventMock;
            client._unstable_sendStickyEvent = sendStickyEventMock;

            // These all have to resolve: the membership manager chains off them, and treats a
            // failure as unrecoverable, shutting down and no longer tracking our own membership.
            client._unstable_sendDelayedStateEvent = vi.fn().mockResolvedValue({ delay_id: "$delay-id" });
            client._unstable_updateDelayedEvent = vi.fn().mockResolvedValue(undefined);
            client._unstable_cancelScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);
            client._unstable_restartScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);
            client._unstable_sendScheduledDelayedEvent = vi.fn().mockResolvedValue(undefined);

            mockRoom = makeMockRoom([]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
        });

        afterEach(async () => {
            const wasJoined = sess!.isJoined();
            // stop the timers
            const left = await sess!.leave();
            if (left !== wasJoined) {
                throw new Error(`Unexpected leave result: wanted ${wasJoined}, got ${left}`);
            }
        });

        /**
         * Joins the session as its first member, which makes it send a call notification.
         * @returns The event ID of our own membership, which the notification references.
         */
        async function joinAsFirstMember(
            joinConfig: JoinSessionConfig,
            ownMembership: Partial<SessionMembershipData> = {},
        ): Promise<string> {
            sess!.join(owmMemberIdentity, [mockFocus], joinConfig);
            await Promise.race([sentStateEvent, new Promise((resolve) => setTimeout(resolve, 5000))]);
            mockRoomState(mockRoom, [{ ...sessionMembershipTemplate, user_id: client.getUserId()!, ...ownMembership }]);
            await sess!.ensureRecalculateSessionMembers();
            return sess!.memberships[0].eventId;
        }

        it("starts un-joined", () => {
            expect(sess!.isJoined()).toEqual(false);
        });

        it("shows joined once join is called", () => {
            sess!.join(owmMemberIdentity, [mockFocus]);
            expect(sess!.isJoined()).toEqual(true);
        });

        it("uses the sticky events membership manager implementation", () => {
            sess!.join(owmMemberIdentity, [mockFocus], { unstableSendStickyEvents: true });
            expect(sess!.isJoined()).toEqual(true);
            expect(sess!["membershipManager"] instanceof StickyEventMembershipManager).toEqual(true);
        });

        it("publishes application data in the membership, and updates it once joined", async () => {
            await expect(sess!.updateApplicationData({ "org.example.key": 1 })).rejects.toThrow("Not connected yet");
            // The manager needs a real response to stay alive for the update
            const sent = new Promise<void>((resolve) =>
                sendStateEventMock.mockImplementation(() => {
                    resolve();
                    return Promise.resolve({ event_id: "$membership" });
                }),
            );
            sess!.join(owmMemberIdentity, [mockFocus], {
                applicationData: { "org.example.key": 1 },
            });
            await sent;
            expect((sendStateEventMock.mock.calls[0][2] as Record<string, unknown>)["org.example.key"]).toBe(1);
            mockRoomState(mockRoom, [
                { ...sessionMembershipTemplate, "user_id": client.getUserId()!, "org.example.key": 1 } as any,
            ]);
            await sess!.ensureRecalculateSessionMembers();
            expect(sess!.memberships[0].applicationData["org.example.key"]).toBe(1);

            await sess!.updateApplicationData({ "org.example.key": 2 });
            expect(sendStateEventMock).toHaveBeenCalledTimes(2);
            expect((sendStateEventMock.mock.calls[1][2] as Record<string, unknown>)["org.example.key"]).toBe(2);
        });

        it("publishes the call capabilities in the membership and reads them back", async () => {
            await joinAsFirstMember(
                { callCapabilities: ["m.render_audio", "m.render_video"] },
                { capabilities: ["m.render_audio", "m.render_video"] },
            );
            expect((sendStateEventMock.mock.calls[0][2] as SessionMembershipData).capabilities).toStrictEqual([
                "m.render_audio",
                "m.render_video",
            ]);
            expect(sess!.memberships[0].callCapabilities).toStrictEqual(["m.render_audio", "m.render_video"]);
        });

        it("sends a notification when starting a call and emit DidSendCallNotification", async () => {
            // Ensure the send returns an event ID so the DidSendCallNotification payload includes it
            sendStickyEventMock.mockResolvedValueOnce({ event_id: "new-evt" });
            const didSendEventFn = vi.fn();
            sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, didSendEventFn);
            // Create an additional listener to create a promise that resolves after the emission.
            const didSendNotification = new Promise((resolve) => {
                sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, resolve);
            });

            const ownMembershipId = await joinAsFirstMember({ notificationType: "ring" });

            expect(sendStickyEventMock).toHaveBeenCalledWith(
                mockRoom!.roomId,
                110_000,
                null,
                EventType.RTCNotification,
                {
                    "slot_id": "m.call#room",
                    "msc4354_sticky_key": "m.call#room",
                    "m.mentions": { user_ids: [], room: true },
                    "notification_type": "ring",
                    "m.relates_to": {
                        event_id: ownMembershipId,
                        rel_type: "m.reference",
                    },
                    "lifetime": 90000,
                    "sender_ts": expect.any(Number),
                },
            );

            await didSendNotification;
            // And ensure we emitted the DidSendCallNotification event with both payloads
            expect(didSendEventFn).toHaveBeenCalledWith({
                "event_id": "new-evt",
                "slot_id": "m.call#room",
                "msc4354_sticky_key": "m.call#room",
                "lifetime": 90000,
                "m.mentions": { room: true, user_ids: [] },
                "m.relates_to": {
                    event_id: ownMembershipId,
                    rel_type: "m.reference",
                },
                "notification_type": "ring",
                "sender_ts": expect.any(Number),
            });
        });

        it("falls back to a regular event when the server doesn't support sticky events", async () => {
            sendStickyEventMock.mockRejectedValueOnce(
                new UnsupportedStickyEventsEndpointError("nope", "sendStickyEvent"),
            );
            sendEventMock.mockResolvedValueOnce({ event_id: "regular-evt" });
            const didSendNotification = new Promise((resolve) => {
                sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, resolve);
            });

            const ownMembershipId = await joinAsFirstMember({
                notificationType: "ring",
                notificationLifetimeMs: 30_000,
            });
            await didSendNotification;

            const expectedContent = {
                "slot_id": "m.call#room",
                "msc4354_sticky_key": "m.call#room",
                "m.mentions": { user_ids: [], room: true },
                "notification_type": "ring",
                "m.relates_to": {
                    event_id: ownMembershipId,
                    rel_type: "m.reference",
                },
                "lifetime": 30_000,
                "sender_ts": expect.any(Number),
            };
            // The sticky duration exceeds the lifetime, to absorb clock skew between sender and server.
            expect(sendStickyEventMock).toHaveBeenCalledWith(
                mockRoom!.roomId,
                50_000,
                null,
                EventType.RTCNotification,
                expectedContent,
            );
            expect(sendEventMock).toHaveBeenCalledWith(mockRoom!.roomId, EventType.RTCNotification, expectedContent);
        });

        it("does not fall back when sending the sticky notification fails for another reason", async () => {
            const error = new Error("network go boom");
            sendStickyEventMock.mockRejectedValueOnce(error);
            const errorLogSpy = vi.spyOn(console, "error");

            await joinAsFirstMember({ notificationType: "ring" });
            await flushPromises();

            expect(sendEventMock).not.toHaveBeenCalled();
            const loggedFailure = errorLogSpy.mock.calls.some(
                (call) => call.includes("Failed to send call notification") && call.includes(error),
            );
            expect(loggedFailure).toBe(true);
        });

        it("logs an error when sending the notification fails", async () => {
            const error = new Error("no notifications for you");
            sendStickyEventMock.mockRejectedValueOnce(
                new UnsupportedStickyEventsEndpointError("nope", "sendStickyEvent"),
            );
            sendEventMock.mockRejectedValueOnce(error);
            const errorLogSpy = vi.spyOn(console, "error");

            await joinAsFirstMember({ notificationType: "ring" });
            await flushPromises();

            const loggedFailure = errorLogSpy.mock.calls.some(
                (call) => call.includes("Failed to send call notification") && call.includes(error),
            );
            expect(loggedFailure).toBe(true);
        });

        it("sends a notification with a intent when starting a call and emits DidSendCallNotification", async () => {
            // Simulate a join, including the update to the room state
            // Ensure sendEvent returns event IDs so the DidSendCallNotification payload includes them
            sendStickyEventMock.mockResolvedValueOnce({ event_id: "new-evt" });
            const didSendEventFn = vi.fn();
            sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, didSendEventFn);
            // Create an additional listener to create a promise that resolves after the emission.
            const didSendNotification = new Promise((resolve) => {
                sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, resolve);
            });

            const ownMembershipEventId = await joinAsFirstMember(
                { notificationType: "ring", callIntent: "audio" },
                // This is what triggers the intent type on the notification event.
                { "m.call.intent": "audio" },
            );
            expect(sess!.getConsensusIntent()).toEqual("m.audio");

            expect(sendStickyEventMock).toHaveBeenCalledWith(
                mockRoom!.roomId,
                110_000,
                null,
                EventType.RTCNotification,
                {
                    "slot_id": "m.call#room",
                    "msc4354_sticky_key": "m.call#room",
                    "m.mentions": { user_ids: [], room: true },
                    "notification_type": "ring",
                    "m.call.intent": "audio",
                    "m.relates_to": {
                        event_id: ownMembershipEventId,
                        rel_type: "m.reference",
                    },
                    "lifetime": 90000,
                    "sender_ts": expect.any(Number),
                },
            );

            await didSendNotification;
            // And ensure we emitted the DidSendCallNotification event with both payloads
            expect(didSendEventFn).toHaveBeenCalledWith({
                "event_id": "new-evt",
                "slot_id": "m.call#room",
                "msc4354_sticky_key": "m.call#room",
                "lifetime": 90000,
                "m.mentions": { room: true, user_ids: [] },
                "m.relates_to": {
                    event_id: expect.any(String),
                    rel_type: "m.reference",
                },
                "notification_type": "ring",
                "m.call.intent": "audio",
                "sender_ts": expect.any(Number),
            });
        });

        it("writes the legacy intent value to the notification for an MSC4196 intent", async () => {
            sendStickyEventMock.mockResolvedValueOnce({ event_id: "new-evt" });
            const didSendNotification = new Promise((resolve) => {
                sess!.once(MatrixRTCSessionEvent.DidSendCallNotification, resolve);
            });

            await joinAsFirstMember(
                { notificationType: "ring", callIntent: "m.video" },
                // Our own membership is read back from the (legacy) state event
                { "m.call.intent": "video" },
            );
            expect(sess!.getConsensusIntent()).toEqual("m.video");

            expect(sendStickyEventMock).toHaveBeenCalledWith(
                mockRoom!.roomId,
                110_000,
                null,
                EventType.RTCNotification,
                expect.objectContaining({ "m.call.intent": "video" }),
            );
            await didSendNotification;
        });

        it("doesn't send a notification when joining an existing call", async () => {
            // Add another member to the call so that it is considered an existing call
            mockRoomState(mockRoom, [sessionMembershipTemplate]);
            await sess!.ensureRecalculateSessionMembers();

            // Simulate a join, including the update to the room state
            sess!.join(owmMemberIdentity, [mockFocus], { notificationType: "ring" });
            await Promise.race([sentStateEvent, new Promise((resolve) => setTimeout(resolve, 5000))]);
            mockRoomState(mockRoom, [
                sessionMembershipTemplate,
                { ...sessionMembershipTemplate, user_id: client.getUserId()! },
            ]);
            await sess!.ensureRecalculateSessionMembers();

            // check we send out join event
            expect(client.sendStateEvent).toHaveBeenCalled();
            // but no notification event
            expect(client.sendEvent).not.toHaveBeenCalled();
        });

        it("doesn't send a notification when someone else starts the call faster than us", async () => {
            // Simulate a join, including the update to the room state
            sess!.join(owmMemberIdentity, [mockFocus], { notificationType: "ring" });
            await Promise.race([sentStateEvent, new Promise((resolve) => setTimeout(resolve, 5000))]);
            // But this time we want to simulate a race condition in which we receive a state event
            // from someone else, starting the call before our own state event has been sent
            mockRoomState(mockRoom, [sessionMembershipTemplate]);
            await sess!.ensureRecalculateSessionMembers();
            mockRoomState(mockRoom, [
                sessionMembershipTemplate,
                { ...sessionMembershipTemplate, user_id: client.getUserId()! },
            ]);
            await sess!.ensureRecalculateSessionMembers();

            // check we send out join event
            expect(client.sendStateEvent).toHaveBeenCalled();
            // but no notification event
            //
            //  We assume that the responsibility to send a notification, if any, lies with the other
            // participant that won the race
            expect(client.sendEvent).not.toHaveBeenCalled();
        });
    });

    describe("onMembershipsChanged", () => {
        it("only emit if membership changes", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // no change -> no emission
            await sess.ensureRecalculateSessionMembers();
            expect(onMembershipsChanged).not.toHaveBeenCalled();

            // no change -> emission
            mockRoomState(mockRoom, []);
            await sess.ensureRecalculateSessionMembers();
            expect(onMembershipsChanged).toHaveBeenCalled();
        });

        it("does not let an older recalculation overwrite a newer one", async () => {
            const bob = { ...sessionMembershipTemplate, user_id: "@bob:example.org", device_id: "BBBBBBB" };
            const mockRoom = makeMockRoom([sessionMembershipTemplate, bob]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(2);
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // Two membership state events land in one sync batch, so two updates are requested
            // back to back before either recalculation has run: Bob leaves, then Alice leaves.
            // Both requests have to be served by a recalculation that sees the final state,
            // otherwise members who have since left linger until the next state change.
            // `_onRTCSessionMemberUpdate` is the entry point that used to bypass the coalescing,
            // so it is what this test drives; the session manager now calls the public method.
            mockRoomState(mockRoom, [sessionMembershipTemplate]);
            const first = sess.ensureRecalculateSessionMembers();
            mockRoomState(mockRoom, []);
            const second = sess.ensureRecalculateSessionMembers();
            await Promise.all([first, second]);

            expect(sess.memberships).toHaveLength(0);
            // And the session emitted once, rather than also emitting a list still containing
            // members who had left.
            expect(onMembershipsChanged).toHaveBeenCalledTimes(1);
            const [oldMemberships, newMemberships] = onMembershipsChanged.mock.calls[0];
            expect(oldMemberships).toHaveLength(2);
            expect(newMemberships).toEqual([]);
        });

        it("serializes a recalculation requested while one is already running", async () => {
            const bob = { ...sessionMembershipTemplate, user_id: "@bob:example.org", device_id: "BBBBBBB" };
            const mockRoom = makeMockRoom([sessionMembershipTemplate, bob]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(2);
            const onMembershipsChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

            // Same as above, but the second update is requested once the first recalculation has
            // started, so it cannot be coalesced into it and has to be chained after it instead.
            // Both recalculations are stalled so that the newer one is ready to finish first: if
            // they ran in parallel, the older one would land last and reinstate Bob.
            const aliceOnly = sess.memberships.slice(0, 1);
            const bobLeft = Promise.withResolvers<CallMembership[]>();
            const aliceLeft = Promise.withResolvers<CallMembership[]>();
            const membershipsForSlot = vi
                .spyOn(MatrixRTCSession, "sessionMembershipsForSlot")
                .mockReturnValueOnce(bobLeft.promise)
                .mockReturnValueOnce(aliceLeft.promise);
            try {
                const first = sess.ensureRecalculateSessionMembers();
                await flushPromises(); // the first recalculation is now started and stalled
                const second = sess.ensureRecalculateSessionMembers();
                aliceLeft.resolve([]);
                await flushPromises();
                bobLeft.resolve(aliceOnly);
                await Promise.all([first, second]);
            } finally {
                membershipsForSlot.mockRestore();
            }

            expect(sess.memberships).toHaveLength(0);
            expect(onMembershipsChanged).toHaveBeenLastCalledWith(expect.anything(), []);
        });

        // TODO: re-enable this test when expiry is implemented
        it.skip("emits an event at the time a membership event expires", () => {
            vi.useFakeTimers();
            try {
                const membership = Object.assign({}, rtcMembershipTemplate);
                const mockRoom = makeMockRoom([membership]);

                sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
                const membershipObject = sess.memberships[0];

                const onMembershipsChanged = vi.fn();
                sess.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);

                vi.advanceTimersByTime(61 * 1000 * 1000);

                expect(onMembershipsChanged).toHaveBeenCalledWith([membershipObject], []);
                expect(sess?.memberships.length).toEqual(0);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe("key management", () => {
        // Then encryption manager is tested separately, here we just test the integration
        it("provides encryption keys for memberships", async () => {
            client.encryptAndSendToDevice = vi.fn().mockResolvedValue(undefined);
            const mockRoom = makeMockRoom([
                {
                    ...sessionMembershipTemplate,
                    user_id: "@bob:user.example",
                    device_id: "BBBBBB",
                },
                {
                    ...sessionMembershipTemplate,
                    user_id: client.getUserId()!,
                    device_id: client.getDeviceId()!,
                },
            ]);
            const sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            sess.join(owmMemberIdentity, [{ type: "livekit", livekit_service_url: "https://test.org" }]);
            await flushPromises();

            expect(client.encryptAndSendToDevice).toHaveBeenCalledTimes(1);
            expect(client.encryptAndSendToDevice).toHaveBeenCalledWith(
                "io.element.call.encryption_keys",
                [{ userId: "@bob:user.example", deviceId: "BBBBBB" }],
                expect.anything(),
            );
            expect(sess.statistics.counters.roomEventEncryptionKeysSent).toEqual(1);

            await sess.leave();
        });

        it("reports and emits when the key rotation participant limit is reached", async () => {
            client.encryptAndSendToDevice = vi.fn().mockResolvedValue(undefined);
            const ownMembership = {
                ...sessionMembershipTemplate,
                user_id: client.getUserId()!,
                device_id: client.getDeviceId()!,
            };
            const bob = { ...sessionMembershipTemplate, user_id: "@bob:user.example", device_id: "BBBBBB" };
            const carl = { ...sessionMembershipTemplate, user_id: "@carl:user.example", device_id: "CCCCCC" };

            const mockRoom = makeMockRoom([ownMembership, bob]);
            const sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            sess.join(owmMemberIdentity, [mockFocus], {
                manageMediaKeys: true,
                keyRotationParticipantLimit: 3,
            });
            await flushPromises();

            const onKeyRotationSuppressedChanged = vi.fn();
            sess.on(MatrixRTCSessionEvent.KeyRotationSuppressedChanged, onKeyRotationSuppressedChanged);

            expect(sess.isKeyRotationSuppressed).toBe(false);

            // A third participant takes us to the limit
            mockRoomState(mockRoom, [ownMembership, bob, carl]);
            await sess.ensureRecalculateSessionMembers();

            expect(sess.isKeyRotationSuppressed).toBe(true);
            expect(onKeyRotationSuppressedChanged).toHaveBeenCalledExactlyOnceWith(true);

            // Back below the limit
            mockRoomState(mockRoom, [ownMembership, bob]);
            await sess.ensureRecalculateSessionMembers();

            expect(sess.isKeyRotationSuppressed).toBe(false);
            expect(onKeyRotationSuppressedChanged).toHaveBeenLastCalledWith(false);
            expect(onKeyRotationSuppressedChanged).toHaveBeenCalledTimes(2);

            await sess.leave();
        });
    });

    describe("read status", () => {
        it("returns the correct probablyLeft status", () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            expect(sess.probablyLeft).toBe(undefined);

            sess.join(owmMemberIdentity, [mockFocus], { manageMediaKeys: true });
            expect(sess.probablyLeft).toBe(false);

            // Simulate the membership manager believing the user has left
            const accessPrivateFieldsSession = sess as unknown as {
                membershipManager: { state: { probablyLeft: boolean } };
            };
            accessPrivateFieldsSession.membershipManager.state.probablyLeft = true;
            expect(sess.probablyLeft).toBe(true);
        });

        it("returns membershipStatus once joinRTCSession got called", () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            expect(sess.membershipStatus).toBe(undefined);

            sess.join(owmMemberIdentity, [mockFocus], { manageMediaKeys: true });
            expect(sess.membershipStatus).toBe(Status.Connecting);
        });
    });
    describe("slots", () => {
        const openSlotContent: RtcSlotEventContent = { status: "open", application: { type: "m.call" } };
        const closedSlotContent: RtcSlotEventContent = { status: "closed" };
        const closedSlotContentWithApplication: RtcSlotEventContent = {
            status: "closed",
            application: { type: "m.call" },
        };

        it("getRtcSlot/isSlotClosed/isSlotOpen return undefined when no slot event is set for a room", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.getRtcSlot()).toBeUndefined();
            expect(sess.isSlotClosed()).toBeUndefined();
            expect(sess.isSlotOpen()).toBeUndefined();
        });

        it("getRtcSlot returns the raw content and isSlotClosed is false when the slot is open", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, openSlotContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(openSlotContent);
            expect(sess.isSlotClosed()).toBe(false);
            expect(sess.isSlotOpen()).toBe(true);
        });

        it("getRtcSlot returns the raw content and isSlotClosed is true when the slot is closed", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(closedSlotContent);
            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("getRtcSlot returns the raw content and isSlotClosed is true when the slot is closed but application has been kept around", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, closedSlotContentWithApplication, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.getRtcSlot()).toEqual(closedSlotContentWithApplication);
            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when status is missing (malformed content)", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, {}, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when application.type does not match", () => {
            const mockRoom = makeMockRoom([], false);
            const mismatchedContent: RtcSlotEventContent = {
                status: "open",
                application: { type: "m.not_call" },
            };
            const slotEvent = mockSlotEvent(callSession, mismatchedContent, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it("isSlotClosed is true when application is missing", () => {
            const mockRoom = makeMockRoom([], false);
            const slotEvent = mockSlotEvent(callSession, { status: "open" }, mockRoom.roomId);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            mockRoomState(mockRoom, [], slotEvent);

            expect(sess.isSlotClosed()).toBe(true);
            expect(sess.isSlotOpen()).toBe(false);
        });

        it.each([
            ["open", openSlotContent],
            ["closed", closedSlotContent],
        ])(
            "a (%s) slot event under the unstable slot ID has no effect on the room-wide call",
            async (_status, content) => {
                const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
                const slotEvent = mockSlotEvent({ application: "m.call", id: "ROOM" }, content, mockRoom.roomId);
                mockRoomState(mockRoom, [], slotEvent);

                sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
                await sess.initialMembershipCalculated;

                expect(sess.getRtcSlot()).toBeUndefined();
                expect(sess.isSlotClosed()).toBeUndefined();
                expect(sess.isSlotOpen()).toBeUndefined();
                // In particular a slot closed under the former name doesn't keep sticky memberships out.
                expect(sess.memberships).toHaveLength(1);
            },
        );

        it("ignores sticky RTC memberships once the slot has been closed", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("slots do not affect legacy state membership", async () => {
            const mockRoom = makeMockRoom([], false);

            // Closed slot
            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [sessionMembershipTemplate], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            // Should see members in legacy mode even if slot is closed
            expect(sess.memberships).toHaveLength(1);
        });

        it("ignores sticky RTC memberships when closed even if application has been kept around", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, closedSlotContentWithApplication, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("keeps sticky RTC memberships while the slot is open", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            const slotEvent = mockSlotEvent(callSession, openSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);

            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;

            expect(sess.memberships).toHaveLength(1);
        });

        it("recalculates memberships when a call member state event arrives", async () => {
            const mockRoom = makeMockRoom([sessionMembershipTemplate]);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(1);

            // The member leaves
            mockRoomState(mockRoom, [{ user_id: sessionMembershipTemplate.user_id }]);
            const roomState = mockRoom.getLiveTimeline().getState(EventTimeline.FORWARDS)!;
            const memberEvent = roomState.getStateEvents(EventType.GroupCallMemberPrefix)[0];
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            mockRoom.emit(RoomStateEvent.Events, memberEvent, roomState, null);
            await membershipRecalculated;

            expect(sess.memberships).toHaveLength(0);
        });

        it("recalculates memberships when the slot is closed via a room state update", async () => {
            const mockRoom = makeMockRoom([rtcMembershipTemplate], true);
            sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            await sess.initialMembershipCalculated;
            expect(sess.memberships).toHaveLength(1);

            const slotEvent = mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId);
            mockRoomState(mockRoom, [], slotEvent);
            const membershipRecalculated = new Promise((r) => sess?.once(MatrixRTCSessionEvent.MembershipsChanged, r));
            mockRoom.emit(RoomStateEvent.Events, slotEvent, {} as any, null);
            await membershipRecalculated;

            expect(sess.memberships).toHaveLength(0);
            expect(sess.isSlotClosed()).toBe(true);
        });

        describe("ensureRtcSlotOpen", () => {
            const perMemberEncryption: RtcSlotEncryptionContent = { type: RTC_SLOT_ENCRYPTION_PER_MEMBER };
            let mockRoom: Room;

            beforeEach(() => {
                client.sendStateEvent = vi.fn().mockResolvedValue({ event_id: "success" });
                mockRoom = makeMockRoom([], false);
                sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            });

            it("creates the slot from the slot description when no slot event exists", async () => {
                await sess!.ensureRtcSlotOpen();

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { status: "open", application: { type: "m.call" } },
                    "m.call#room",
                );
            });

            it("declares the given encryption when creating the slot", async () => {
                await sess!.ensureRtcSlotOpen({ encryption: perMemberEncryption });

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { status: "open", application: { type: "m.call" }, encryption: perMemberEncryption },
                    "m.call#room",
                );
            });

            it("reopens a closed slot, rewriting application from the slot description", async () => {
                const existingContent: RtcSlotEventContent = {
                    status: "closed",
                    application: { type: "m.call", foo: "bar" },
                };
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, existingContent, mockRoom.roomId));

                await sess!.ensureRtcSlotOpen();

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { status: "open", application: { type: "m.call" } },
                    "m.call#room",
                );
            });

            it("adds encryption when reopening a closed slot that had none", async () => {
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(callSession, closedSlotContentWithApplication, mockRoom.roomId),
                );

                await sess!.ensureRtcSlotOpen({ encryption: perMemberEncryption });

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { status: "open", application: { type: "m.call" }, encryption: perMemberEncryption },
                    "m.call#room",
                );
            });

            it("removes encryption when reopening a closed slot without it", async () => {
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(
                        callSession,
                        { ...closedSlotContentWithApplication, encryption: perMemberEncryption },
                        mockRoom.roomId,
                    ),
                );

                await sess!.ensureRtcSlotOpen();

                const sentContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as RtcSlotEventContent;
                expect(sentContent.status).toBe("open");
                expect(sentContent.encryption).toBeUndefined();
            });

            it("replaces already-declared encryption when reopening a closed slot", async () => {
                const existingEncryption: RtcSlotEncryptionContent = { ...perMemberEncryption, extra: "old" };
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(
                        callSession,
                        { ...closedSlotContentWithApplication, encryption: existingEncryption },
                        mockRoom.roomId,
                    ),
                );

                await sess!.ensureRtcSlotOpen({ encryption: perMemberEncryption });

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    expect.objectContaining({ encryption: perMemberEncryption }),
                    "m.call#room",
                );
            });

            it("does nothing when the slot is already open with matching application and no encryption", async () => {
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, openSlotContent, mockRoom.roomId));

                await sess!.ensureRtcSlotOpen();

                expect(client.sendStateEvent).not.toHaveBeenCalled();
            });

            it("does nothing when the slot is already open with matching application and encryption", async () => {
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(
                        callSession,
                        { ...openSlotContent, encryption: perMemberEncryption },
                        mockRoom.roomId,
                    ),
                );

                await sess!.ensureRtcSlotOpen({ encryption: perMemberEncryption });

                expect(client.sendStateEvent).not.toHaveBeenCalled();
            });

            it("rewrites an open slot whose application differs from the slot description", async () => {
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(
                        callSession,
                        { status: "open", application: { type: "m.call", foo: "bar" } },
                        mockRoom.roomId,
                    ),
                );

                await sess!.ensureRtcSlotOpen();

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { status: "open", application: { type: "m.call" } },
                    "m.call#room",
                );
            });

            it("rewrites an open slot to add encryption", async () => {
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, openSlotContent, mockRoom.roomId));

                await sess!.ensureRtcSlotOpen({ encryption: perMemberEncryption });

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { ...openSlotContent, encryption: perMemberEncryption },
                    "m.call#room",
                );
            });

            it("rewrites an open slot to remove encryption", async () => {
                mockRoomState(
                    mockRoom,
                    [],
                    mockSlotEvent(
                        callSession,
                        { ...openSlotContent, encryption: perMemberEncryption },
                        mockRoom.roomId,
                    ),
                );

                await sess!.ensureRtcSlotOpen();

                const sentContent = vi.mocked(client.sendStateEvent).mock.calls[0][2] as RtcSlotEventContent;
                expect(sentContent.status).toBe("open");
                expect(sentContent.encryption).toBeUndefined();
            });

            it("propagates errors from sending the state event", async () => {
                client.sendStateEvent = vi.fn().mockRejectedValue(new Error("M_FORBIDDEN"));

                await expect(sess!.ensureRtcSlotOpen()).rejects.toThrow("M_FORBIDDEN");
            });
        });

        describe("ensureRtcSlotClosed", () => {
            let mockRoom: Room;

            beforeEach(() => {
                client.sendStateEvent = vi.fn().mockResolvedValue({ event_id: "success" });
                mockRoom = makeMockRoom([], false);
                sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
            });

            it("closes an open slot preserving its other content", async () => {
                const existingContent: RtcSlotEventContent = {
                    status: "open",
                    application: { type: "m.call" },
                    encryption: { type: RTC_SLOT_ENCRYPTION_PER_MEMBER },
                };
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, existingContent, mockRoom.roomId));

                await sess!.ensureRtcSlotClosed();

                expect(client.sendStateEvent).toHaveBeenCalledWith(
                    mockRoom.roomId,
                    EventType.RTCSlot,
                    { ...existingContent, status: "closed" },
                    "m.call#room",
                );
            });

            it("does nothing when no slot event exists", async () => {
                await sess!.ensureRtcSlotClosed();

                expect(client.sendStateEvent).not.toHaveBeenCalled();
            });

            it("does nothing when the slot is already closed", async () => {
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, closedSlotContent, mockRoom.roomId));

                await sess!.ensureRtcSlotClosed();

                expect(client.sendStateEvent).not.toHaveBeenCalled();
            });

            it("propagates errors from sending the state event", async () => {
                mockRoomState(mockRoom, [], mockSlotEvent(callSession, openSlotContent, mockRoom.roomId));
                client.sendStateEvent = vi.fn().mockRejectedValue(new Error("M_FORBIDDEN"));

                await expect(sess!.ensureRtcSlotClosed()).rejects.toThrow("M_FORBIDDEN");
            });
        });
    });
    it("ensureRecalculateSessionMembers still runs after a rejected promise (React Native / Hermes regression)", async () => {
        // Regression test for: .finally() without an argument throws a TypeError on the
        // React Native Promise polyfill used by Hermes, permanently breaking the
        // recalculation chain. The fix uses .then(onFulfilled, onRejected) instead.
        const mockRoom = makeMockRoom([sessionMembershipTemplate]);
        sess = MatrixRTCSession.sessionForSlot(client, mockRoom, callSession);
        await sess.initialMembershipCalculated;

        const privateSession = sess as unknown as {
            recalculateSessionMembersPromise: Promise<void>;
            membershipNeedsRecalculation: boolean;
            ensureRecalculateSessionMembers: () => Promise<void>;
        };

        // Inject a rejected promise to simulate what the Hermes TypeError would produce.
        privateSession.recalculateSessionMembersPromise = Promise.reject(new Error("simulated rejection"));
        // Reset the deduplication flag so a new recalculation is scheduled.
        privateSession.membershipNeedsRecalculation = false;

        // Must resolve (not reject) — recalculation runs regardless of prior rejection.
        await expect(privateSession.ensureRecalculateSessionMembers()).resolves.toBeUndefined();
        // Membership list is still usable after the recovery.
        expect(sess.memberships).toBeDefined();
    });

    it("reemits membershipManager events", () => {
        sess = MatrixRTCSession.sessionForSlot(client, makeMockRoom([rtcMembershipTemplate]), callSession);
        const delayIdChanged = vi.fn();
        sess.on(MembershipManagerEvent.DelayIdChanged, delayIdChanged);
        const statusChanged = vi.fn();
        sess.on(MembershipManagerEvent.StatusChanged, statusChanged);
        const probablyLeftChanged = vi.fn();
        sess.on(MembershipManagerEvent.ProbablyLeft, probablyLeftChanged);

        sess.join(owmMemberIdentity, [mockFocus]);

        const membershipManager = sess["membershipManager"]!;
        membershipManager.emit(MembershipManagerEvent.DelayIdChanged, "newDelayId");
        membershipManager.emit(MembershipManagerEvent.StatusChanged, Status.Connected, Status.Disconnected);
        membershipManager.emit(MembershipManagerEvent.ProbablyLeft, false);
        expect(delayIdChanged).toHaveBeenCalledWith("newDelayId", membershipManager);
        expect(statusChanged).toHaveBeenCalledWith(Status.Connected, Status.Disconnected, membershipManager);
        expect(probablyLeftChanged).toHaveBeenCalledWith(false, membershipManager);
    });
});
