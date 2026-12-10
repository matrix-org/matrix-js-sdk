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

import { type RtcMembershipData, type SessionMembershipData } from "../../../src/matrixrtc/membershipData/index.ts";
import { type IContent, type MatrixEvent } from "../../../src/models/event.ts";
import { EventType } from "../../../src/@types/event.ts";
import { CallMembership, DEFAULT_EXPIRE_DURATION } from "../../../src/matrixrtc/CallMembership.ts";
import { type Transport } from "../../../src/matrixrtc/types.ts";

function createCallMembership(ev: MatrixEvent, content: IContent): CallMembership {
    vi.mocked(ev.getContent).mockReturnValue(content);
    const data = CallMembership.membershipDataFromMatrixEvent(ev);
    return new CallMembership(ev, data, ["xx"], "(deprecated)");
}

/**
 * Tests that `getTransport` picks the `m.livekit` transport, else the `livekit` one, else the first,
 * for the kind of membership that `withTransports` builds from a list of transports.
 */
function testGetTransport(withTransports: (transports: Transport[]) => CallMembership): void {
    const other = { type: "this_is_a_mock_transport" };
    const livekit = { type: "livekit", url: "wss://legacy.example.org" };
    const mLivekit = { type: "m.livekit", url: "wss://example.org" };
    it.each([
        ["gets the first transport without a LiveKit one", [other], other],
        ["prefers the m.livekit transport", [livekit, mLivekit], mLivekit],
        ["falls back to the livekit transport", [other, livekit], livekit],
    ])("%s", (_name, transports, expected) => {
        expect(withTransports(transports).getTransport()).toStrictEqual(expected);
    });
}

describe("CallMembership", () => {
    describe("SessionMembershipData", () => {
        function makeMockEvent(originTs = 0): MatrixEvent {
            return {
                getTs: vi.fn().mockReturnValue(originTs),
                getSender: vi.fn().mockReturnValue("@alice:example.org"),
                getId: vi.fn().mockReturnValue("$eventid"),
                getContent: vi.fn().mockReturnValue({}),
                getType: vi.fn().mockReturnValue(EventType.GroupCallMemberPrefix),
            } as unknown as MatrixEvent;
        }
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const membershipTemplate: SessionMembershipData = {
            "call_id": "",
            "scope": "m.room",
            "application": "m.call",
            "device_id": "AAAAAAA",
            "focus_active": { type: "livekit", focus_selection: "multi_sfu" },
            "foci_preferred": [{ type: "livekit" }],
            "m.call.intent": "audio",
            "capabilities": ["m.render_audio", "m.render_video"],
        };

        it("rejects membership with no device_id", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), Object.assign({}, membershipTemplate, { device_id: undefined }));
            }).toThrow();
        });

        it("rejects membership with no call_id", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), Object.assign({}, membershipTemplate, { call_id: undefined }));
            }).toThrow();
        });

        it("allow membership with no scope", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), Object.assign({}, membershipTemplate, { scope: undefined }));
            }).not.toThrow();
        });

        it("uses event timestamp if no created_ts", () => {
            const membership = createCallMembership(makeMockEvent(12345), membershipTemplate);
            expect(membership.createdTs()).toEqual(12345);
        });

        it("uses created_ts if present", () => {
            const membership = createCallMembership(
                makeMockEvent(12345),
                Object.assign({}, membershipTemplate, { created_ts: 67890 }),
            );
            expect(membership.createdTs()).toEqual(67890);
        });

        it("considers memberships unexpired if local age low enough", () => {
            const fakeEvent = makeMockEvent(1000);
            fakeEvent.getTs = vi.fn().mockReturnValue(Date.now() - (DEFAULT_EXPIRE_DURATION - 1));
            expect(createCallMembership(fakeEvent, membershipTemplate).isExpired()).toEqual(false);
        });

        it("considers memberships expired if local age large enough", () => {
            const fakeEvent = makeMockEvent(1000);
            fakeEvent.getTs = vi.fn().mockReturnValue(Date.now() - (DEFAULT_EXPIRE_DURATION + 1));
            expect(createCallMembership(fakeEvent, membershipTemplate).isExpired()).toEqual(true);
        });

        it("returns preferred foci", () => {
            const fakeEvent = makeMockEvent();
            const mockFocus = { type: "this_is_a_mock_focus" };
            const membership = createCallMembership(fakeEvent, { ...membershipTemplate, foci_preferred: [mockFocus] });
            expect(membership.transports).toEqual([mockFocus]);
        });

        it("handles membership without foci_preferred", async () => {
            const content = { ...membershipTemplate, foci_preferred: undefined };
            const fakeEvent = makeMockEvent();
            vi.mocked(fakeEvent.getContent).mockReturnValue(content);
            const membership = await CallMembership.parseFromEvent(fakeEvent);
            expect(membership.transports).toEqual([]);
            expect(membership.getTransport()).toBeUndefined();
            expect(membership.backendIdentities).toEqual([]);
        });

        describe("getTransport", () => {
            const mockFocus = { type: "this_is_a_mock_focus" };
            it("gets the correct active transport from session membership", () => {
                const membership = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    foci_preferred: [mockFocus],
                    focus_active: { type: "livekit", focus_selection: "multi_sfu" },
                });
                expect(membership.getTransport()).toStrictEqual(mockFocus);
            });
            testGetTransport((transports) =>
                createCallMembership(makeMockEvent(), { ...membershipTemplate, foci_preferred: transports }),
            );
        });

        describe("correct values from computed fields", () => {
            const membership = createCallMembership(makeMockEvent(), membershipTemplate);
            it("returns correct sender", () => {
                expect(membership.sender).toBe("@alice:example.org");
            });
            it("returns correct eventId", () => {
                expect(membership.eventId).toBe("$eventid");
            });
            it("returns correct slot_id", () => {
                // slot_id is application and call_id dependent. So we create
                // a membership for each possible combination

                // non call application (should not alter call_id even with empty string)
                const nonCallMembership = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: "m.not.a.call",
                    call_id: "",
                });
                // non "" call id should not be altered
                const callMembershipCustomId = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    call_id: "customCallId",
                });

                // for membership (application = m.call and call_id = "") we expect the room-wide call
                // See INFO_SLOT_ID_LEGACY_CASE comments
                expect(membership.slotId).toBe("m.call#room");
                expect(membership.slotDescription).toStrictEqual({ id: "room", application: "m.call" });

                expect(nonCallMembership.slotId).toBe("m.not.a.call#");
                expect(nonCallMembership.slotDescription).toStrictEqual({ id: "", application: "m.not.a.call" });

                expect(callMembershipCustomId.slotId).toBe("m.call#customCallId");
                expect(callMembershipCustomId.slotDescription).toStrictEqual({
                    id: "customCallId",
                    application: "m.call",
                });
            });
            it("reads a literal call_id as the slot of that name, compared exactly", () => {
                const lowerCase = createCallMembership(makeMockEvent(), { ...membershipTemplate, call_id: "room" });
                expect(lowerCase.slotId).toBe("m.call#room");
                expect(lowerCase.slotDescription).toStrictEqual({ id: "room", application: "m.call" });

                const upperCase = createCallMembership(makeMockEvent(), { ...membershipTemplate, call_id: "ROOM" });
                expect(upperCase.slotId).toBe("m.call#ROOM");
                expect(upperCase.slotDescription).toStrictEqual({ id: "ROOM", application: "m.call" });
            });
            it("returns correct deviceId", () => {
                expect(membership.deviceId).toBe("AAAAAAA");
            });
            it("is not a sticky membership", () => {
                expect(membership.isSticky).toBe(false);
            });
            it("returns correct call intent", () => {
                expect(membership.intent).toBe("m.audio");
                expect(membership.callIntent).toBe("audio");
            });
            it("normalises the legacy intent values", () => {
                const audio = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "m.call.intent": "audio",
                });
                expect(audio.intent).toBe("m.audio");
                expect(audio.callIntent).toBe("audio");
                const video = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "m.call.intent": "video",
                });
                expect(video.intent).toBe("m.video");
                expect(video.callIntent).toBe("video");
            });
            it("does not normalise custom intent values", () => {
                const audio = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "m.call.intent": "voice",
                });
                expect(audio.intent).toBe("voice");
                expect(audio.callIntent).toBe("voice");
            });
            it("returns undefined intent if not advertised", () => {
                const withoutIntent = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "m.call.intent": undefined,
                });
                expect(withoutIntent.intent).toBeUndefined();
                expect(withoutIntent.callIntent).toBeUndefined();
            });
            it("returns undefined intent if type is not m.call", () => {
                const membership = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "slot_id": "foo.bar#foobar",
                    "application": "foo.bar",
                    "m.call.intent": "m.audio",
                });
                expect(membership.intent).toBeUndefined();
                expect(membership.callIntent).toBeUndefined();
            });
            it("returns undefined intent if it is not a string", () => {
                const invalidIntent = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "m.call.intent": 42,
                });
                expect(invalidIntent.intent).toBeUndefined();
                expect(invalidIntent.callIntent).toBeUndefined();
            });
            it("returns correct call capabilities", () => {
                expect(membership.callCapabilities).toStrictEqual(["m.render_audio", "m.render_video"]);
            });
            it("returns undefined call capabilities if not advertised", () => {
                const withoutCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    capabilities: undefined,
                });
                expect(withoutCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns undefined call capabilities if it is not an array", () => {
                const invalidCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    capabilities: "m.render_audio",
                });
                expect(invalidCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns undefined call capabilities if an entry is not a string", () => {
                const invalidCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    capabilities: ["m.render_audio", 42],
                });
                expect(invalidCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns correct applicationData", () => {
                expect(membership.applicationData).toStrictEqual({
                    "type": "m.call",
                    "m.call.intent": "audio",
                    "capabilities": ["m.render_audio", "m.render_video"],
                });
            });
            it("returns the application's own top-level data in applicationData", () => {
                const withData = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    "org.example.key": { nested: true },
                });
                expect(withData.applicationData).toStrictEqual({
                    "org.example.key": { nested: true },
                    "type": "m.call",
                    "m.call.intent": "audio",
                    "capabilities": ["m.render_audio", "m.render_video"],
                });
            });
            it("returns correct scope", () => {
                expect(membership.scope).toBe("m.room");
            });
            it("returns correct unused fields", () => {
                expect(membership.getAbsoluteExpiry()).toBe(DEFAULT_EXPIRE_DURATION);
                expect(membership.getMsUntilExpiry()).toBe(DEFAULT_EXPIRE_DURATION - Date.now());
                expect(membership.isExpired()).toBe(true);
            });
        });
        describe("expiry calculation", () => {
            let fakeEvent: MatrixEvent;
            let membership: CallMembership;

            beforeEach(() => {
                // server origin timestamp for this event is 1000
                fakeEvent = makeMockEvent(1000);
                membership = createCallMembership(fakeEvent!, membershipTemplate);

                vi.useFakeTimers();
            });

            afterEach(() => {
                vi.useFakeTimers();
            });

            it("calculates time until expiry", () => {
                vi.setSystemTime(2000);
                // should be using absolute expiry time
                expect(membership.getMsUntilExpiry()).toEqual(DEFAULT_EXPIRE_DURATION - 1000);
            });
        });
    });

    describe("RtcMembershipData", () => {
        function makeMockEvent(originTs = 0, content: IContent = {}): MatrixEvent {
            return {
                getTs: vi.fn().mockReturnValue(originTs),
                getSender: vi.fn().mockReturnValue("@alice:example.org"),
                getId: vi.fn().mockReturnValue("$eventid"),
                getContent: vi.fn().mockReturnValue(content),
                getType: vi.fn().mockReturnValue(EventType.RTCMembershipStable),
            } as unknown as MatrixEvent;
        }
        const membershipTemplate: RtcMembershipData = {
            slot_id: "m.call#",
            application: {
                "type": "m.call",
                "m.call.id": "",
                "m.call.intent": "audio",
                "capabilities": ["m.render_audio", "m.render_video"],
            },
            member: { user_id: "@alice:example.org", device_id: "AAAAAAA", id: "xyzHASHxyz", membership: "join" },
            transports: { published: [{ type: "livekit" }], can_subscribe: ["livekit"] },
            msc4354_sticky_key: "abc123",
        };

        it("rejects membership with no slot_id", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, slot_id: undefined });
            }).toThrow();
        });
        it("rejects membership with invalid slot_id", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, slot_id: "invalid_slot_id" });
            }).toThrow();
        });
        it("rejects membership with slot_id that contains extra #", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, slot_id: "m.call#mycall#extra" });
            }).toThrow();
        });
        it("accepts membership with valid slot_id", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, slot_id: "m.call#" });
            }).not.toThrow();
        });

        it("rejects membership with no application", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, application: undefined });
            }).toThrow();
        });

        it("rejects membership with incorrect application", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { wrong_type_key: "unknown" },
                });
            }).toThrow();
        });

        it("rejects membership with no member", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, member: undefined });
            }).toThrow();
        });

        it("rejects membership with incorrect  member", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, member: { i: "test" } });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { id: "test", device_id: "test", user_id_wrong: "test" },
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { id: "test", device_id_wrong: "test", user_id_wrong: "test" },
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { id: "test", device_id: "test", user_id: "@@test" },
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { id: "test", device_id: "test", user_id: "@test-wrong-user:user.id" },
                });
            }).toThrow();
        });

        it("rejects membership without member.membership", () => {
            const { membership: _membership, ...memberWithoutMembership } = membershipTemplate.member;
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, member: memberWithoutMembership });
            }).toThrow();
        });

        it("accepts membership with member.membership join", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { ...membershipTemplate.member, membership: "join" },
                });
            }).not.toThrow();
        });

        it("rejects membership with member.membership leave", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { ...membershipTemplate.member, membership: "leave" },
                });
            }).toThrow();
        });

        it("rejects membership with unknown member.membership", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { ...membershipTemplate.member, membership: "knock" },
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    member: { ...membershipTemplate.member, membership: 1 },
                });
            }).toThrow();
        });

        it("rejects membership with incorrect transports", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, transports: { can_subscribe: [1] } });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, transports: { wrong_key: [] } });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, transports: "not an object" });
            }).toThrow();
        });

        it("rejects membership with incorrect sticky_key", () => {
            expect(() => {
                createCallMembership(makeMockEvent(), membershipTemplate);
            }).not.toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    sticky_key: 1,
                    msc4354_sticky_key: undefined,
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    sticky_key: "1",
                    msc4354_sticky_key: undefined,
                });
            }).not.toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), { ...membershipTemplate, msc4354_sticky_key: undefined });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    msc4354_sticky_key: 1,
                    sticky_key: "valid",
                });
            }).toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    msc4354_sticky_key: "valid",
                    sticky_key: "valid",
                });
            }).not.toThrow();
            expect(() => {
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    msc4354_sticky_key: "valid_but_different",
                    sticky_key: "valid",
                });
            }).toThrow();
        });

        // TODO link prev event
        it.todo("considers memberships unexpired if local age low enough");
        it.todo("considers memberships expired if local age large enough");

        describe("correct values from computed fields", () => {
            const membership = createCallMembership(makeMockEvent(), membershipTemplate);
            it("returns correct sender", () => {
                expect(membership.sender).toBe("@alice:example.org");
            });
            it("returns correct eventId", () => {
                expect(membership.eventId).toBe("$eventid");
            });
            it("returns correct slot_id", () => {
                expect(membership.slotId).toBe("m.call#");
                expect(membership.slotDescription).toStrictEqual({ id: "", application: "m.call" });
            });
            it("returns correct deviceId", () => {
                expect(membership.deviceId).toBe("AAAAAAA");
            });
            it("is a sticky membership", () => {
                expect(membership.isSticky).toBe(true);
            });
            it("returns correct call intent", () => {
                expect(membership.intent).toBe("m.audio");
                expect(membership.callIntent).toBe("audio");
            });
            it("reads the MSC4196 intent key", () => {
                const spec = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { type: "m.call", intent: "m.audio" },
                });
                expect(spec.intent).toBe("m.audio");
                expect(spec.callIntent).toBe("audio");
            });
            it("prefers the intent key over the legacy m.call.intent key", () => {
                const both = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { "type": "m.call", "intent": "m.audio", "m.call.intent": "video" },
                });
                expect(both.intent).toBe("m.audio");
                expect(both.callIntent).toBe("audio");
            });
            it("normalises the legacy intent values", () => {
                const legacy = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { "type": "m.call", "m.call.intent": "video" },
                });
                expect(legacy.intent).toBe("m.video");
                expect(legacy.callIntent).toBe("video");
            });
            it("does not normalise custom intent values", () => {
                const legacy = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { "type": "m.call", "m.call.intent": "voice" },
                });
                expect(legacy.intent).toBe("voice");
                expect(legacy.callIntent).toBe("voice");
            });
            it("returns undefined intent if not advertised", () => {
                const membership = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { type: "m.call" },
                });
                expect(membership.intent).toBeUndefined();
                expect(membership.callIntent).toBeUndefined();
            });
            it("returns undefined intent if type is not m.call", () => {
                const withoutIntent = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    slot_id: "foo.bar#foobar",
                    application: { type: "foo.bar", intent: "m.audio" },
                });
                expect(withoutIntent.intent).toBeUndefined();
                expect(withoutIntent.callIntent).toBeUndefined();
            });
            it("returns undefined intent if it is not a string", () => {
                const invalidStableIntent = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { type: "m.call", intent: 42 },
                });
                expect(invalidStableIntent.intent).toBeUndefined();
                expect(invalidStableIntent.callIntent).toBeUndefined();
                const invalidUnstableIntent = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { "type": "m.call", "m.call.intent": 42 },
                });
                expect(invalidUnstableIntent.intent).toBeUndefined();
                expect(invalidUnstableIntent.callIntent).toBeUndefined();
            });
            it("returns correct call capabilities", () => {
                expect(membership.callCapabilities).toStrictEqual(["m.render_audio", "m.render_video"]);
            });
            it("returns undefined call capabilities if not advertised", () => {
                const withoutCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { "type": "m.call", "m.call.intent": "audio" },
                });
                expect(withoutCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns undefined call capabilities if it is not an array", () => {
                const invalidCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { type: "m.call", capabilities: "m.render_audio" },
                });
                expect(invalidCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns undefined call capabilities if an entry is not a string", () => {
                const invalidCapabilities = createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    application: { type: "m.call", capabilities: ["m.render_audio", 42] },
                });
                expect(invalidCapabilities.callCapabilities).toBeUndefined();
            });
            it("returns correct applicationData", () => {
                expect(membership.applicationData).toStrictEqual({
                    "type": "m.call",
                    "m.call.id": "",
                    "m.call.intent": "audio",
                    "capabilities": ["m.render_audio", "m.render_video"],
                });
            });
            it("returns correct scope", () => {
                expect(membership.scope).toBe(undefined);
            });
            it("returns correct unused fields", () => {
                expect(membership.getAbsoluteExpiry()).toBe(undefined);
                expect(membership.getMsUntilExpiry()).toBe(undefined);
                expect(membership.isExpired()).toBe(false);
            });
        });
        it.each([
            ["a livekit transport", [{ type: "livekit", url: "wss://example.org" }]],
            ["an m.livekit transport", [{ type: "m.livekit", url: "wss://example.org" }]],
            [
                "a transport published under both types",
                [
                    { type: "livekit", url: "wss://example.org" },
                    { type: "m.livekit", url: "wss://example.org" },
                ],
            ],
        ])("uses unpadded base64 for the hashed backend identity of %s", async (_name, published) => {
            const membership = await CallMembership.parseFromEvent(
                makeMockEvent(0, {
                    ...membershipTemplate,
                    transports: { published, can_subscribe: ["livekit", "m.livekit"] },
                }),
            );
            expect(membership.backendIdentities).toEqual(["b26mhWogBA/nZZLXqXYD9AQLx3Wp5nbFPiZSiIFyGu0"]);
        });
        it("uses legacy backend identity in case of legacy transport", async () => {
            const membership = await CallMembership.parseFromEvent(
                makeMockEvent(0, {
                    ...membershipTemplate,
                    transports: {
                        published: [{ type: "livekit", livekit_service_url: "https://example.org" }],
                        can_subscribe: ["livekit"],
                    },
                }),
            );
            expect(membership.backendIdentities).toEqual(["@alice:example.org:AAAAAAA"]);
        });
        it("includes both possible backend identities in case of ambiguous transport", async () => {
            const membership = await CallMembership.parseFromEvent(
                makeMockEvent(0, {
                    ...membershipTemplate,
                    transports: {
                        published: [
                            // Includes both `url` and `livekit_service_url`
                            { type: "livekit", url: "wss://example.org", livekit_service_url: "https://example.org" },
                        ],
                        can_subscribe: ["livekit"],
                    },
                }),
            );
            expect(membership.backendIdentities).toEqual([
                "b26mhWogBA/nZZLXqXYD9AQLx3Wp5nbFPiZSiIFyGu0",
                "@alice:example.org:AAAAAAA",
            ]);
        });
        describe("getTransport", () => {
            testGetTransport((transports) =>
                createCallMembership(makeMockEvent(), {
                    ...membershipTemplate,
                    transports: { published: transports, can_subscribe: [] },
                }),
            );
        });
    });
});
