/*
Copyright 2017 Vector Creations Ltd
Copyright 2019, 2022 The Matrix.org Foundation C.I.C.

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

import { ReceiptType } from "../../src/@types/read_receipts";
import {
    Category,
    type IInvitedRoom,
    type IInviteState,
    type IJoinedRoom,
    type IKnockedRoom,
    type IKnockState,
    type ILeftRoom,
    type IRoomEvent,
    type IStateEvent,
    type IStickyEvent,
    type IStrippedState,
    type ISyncResponse,
    SyncAccumulator,
} from "../../src/sync-accumulator";
import { type IRoomSummary } from "../../src";
import { MAX_STICKY_DURATION_MS } from "../../src/models/event";
import * as utils from "../test-utils/test-utils";
import { KnownMembership, type Membership } from "../../src/@types/membership";

const COMMON_ROOM_SYNC_BLOCK = {
    account_data: { events: [] },
    ephemeral: { events: [] },
    unread_notifications: {},
};

// The event body & unsigned object get frozen to assert that they don't get altered
// by the impl
const RES_WITH_AGE = {
    next_batch: "abc",
    rooms: {
        invite: {},
        leave: {},
        join: {
            "!foo:bar": {
                ...COMMON_ROOM_SYNC_BLOCK,
                unread_thread_notifications: {
                    "$143273582443PhrSn:example.org": {
                        highlight_count: 0,
                        notification_count: 1,
                    },
                },
                timeline: {
                    events: [
                        Object.freeze({
                            content: {
                                body: "This thing is happening right now!",
                            },
                            origin_server_ts: 123456789,
                            sender: "@alice:localhost",
                            type: "m.room.message",
                            unsigned: Object.freeze({
                                age: 50,
                            }),
                        }),
                    ],
                    prev_batch: "something",
                },
            },
        },
    },
} as unknown as ISyncResponse;

describe("SyncAccumulator", function () {
    let sa: SyncAccumulator;

    beforeEach(function () {
        sa = new SyncAccumulator({
            maxTimelineEntries: 10,
        });
    });

    it("should return the same /sync response if accumulated exactly once", () => {
        // technically cheating since we also cheekily pre-populate keys we
        // know that the sync accumulator will pre-populate.
        // It isn't 100% transitive.
        const events = [member("alice", KnownMembership.Join), member("bob", KnownMembership.Join)];
        const res = {
            next_batch: "abc",
            rooms: {
                invite: {},
                leave: {},
                join: {
                    "!foo:bar": {
                        ...COMMON_ROOM_SYNC_BLOCK,
                        state_after: { events },
                        state: { events },
                        summary: {
                            "m.heroes": undefined,
                            "m.joined_member_count": undefined,
                            "m.invited_member_count": undefined,
                        },
                        timeline: {
                            events: [msg("alice", "hi")],
                            prev_batch: "something",
                        },
                    },
                },
                knock: {
                    "!knock": {
                        knock_state: {
                            events: [member("alice", KnownMembership.Knock)],
                        },
                    },
                },
            },
        } as unknown as ISyncResponse;
        sa.accumulate(res);
        const output = sa.getJSON();
        expect(output.nextBatch).toEqual(res.next_batch);
        expect(output.roomsData).toEqual(res.rooms);
    });

    it("should prune the timeline to the oldest prev_batch within the limit", () => {
        // maxTimelineEntries is 10 so we should get back all
        // 10 timeline messages with a prev_batch of "pinned_to_1"
        sa.accumulate(
            syncSkeleton({
                state: { events: [member("alice", KnownMembership.Join)] },
                timeline: {
                    events: [
                        msg("alice", "1"),
                        msg("alice", "2"),
                        msg("alice", "3"),
                        msg("alice", "4"),
                        msg("alice", "5"),
                        msg("alice", "6"),
                        msg("alice", "7"),
                    ],
                    prev_batch: "pinned_to_1",
                },
            }),
        );
        sa.accumulate(
            syncSkeleton({
                state: { events: [] },
                timeline: {
                    events: [msg("alice", "8")],
                    prev_batch: "pinned_to_8",
                },
            }),
        );
        sa.accumulate(
            syncSkeleton({
                state: { events: [] },
                timeline: {
                    events: [msg("alice", "9"), msg("alice", "10")],
                    prev_batch: "pinned_to_10",
                },
            }),
        );

        let output = sa.getJSON().roomsData.join["!foo:bar"];

        expect(output.timeline.events.length).toEqual(10);
        output.timeline.events.forEach((e, i) => {
            expect(e.content.body).toEqual("" + (i + 1));
        });
        expect(output.timeline.prev_batch).toEqual("pinned_to_1");

        // accumulate more messages. Now it can't have a prev_batch of "pinned to 1"
        // AND give us <= 10 messages without losing messages in-between.
        // It should try to find the oldest prev_batch which still fits into 10
        // messages, which is "pinned to 8".
        sa.accumulate(
            syncSkeleton({
                state: { events: [] },
                timeline: {
                    events: [
                        msg("alice", "11"),
                        msg("alice", "12"),
                        msg("alice", "13"),
                        msg("alice", "14"),
                        msg("alice", "15"),
                        msg("alice", "16"),
                        msg("alice", "17"),
                    ],
                    prev_batch: "pinned_to_11",
                },
            }),
        );

        output = sa.getJSON().roomsData.join["!foo:bar"];

        expect(output.timeline.events.length).toEqual(10);
        output.timeline.events.forEach((e, i) => {
            expect(e.content.body).toEqual("" + (i + 8));
        });
        expect(output.timeline.prev_batch).toEqual("pinned_to_8");
    });

    it("should remove the stored timeline on limited syncs", () => {
        sa.accumulate(
            syncSkeleton({
                state: { events: [member("alice", KnownMembership.Join)] },
                timeline: {
                    events: [msg("alice", "1"), msg("alice", "2"), msg("alice", "3")],
                    prev_batch: "pinned_to_1",
                },
            }),
        );
        // some time passes and now we get a limited sync
        sa.accumulate(
            syncSkeleton({
                state: { events: [] },
                timeline: {
                    limited: true,
                    events: [msg("alice", "51"), msg("alice", "52"), msg("alice", "53")],
                    prev_batch: "pinned_to_51",
                },
            }),
        );

        const output = sa.getJSON().roomsData.join["!foo:bar"];

        expect(output.timeline.events.length).toEqual(3);
        output.timeline.events.forEach((e, i) => {
            expect(e.content.body).toEqual("" + (i + 51));
        });
        expect(output.timeline.prev_batch).toEqual("pinned_to_51");
    });

    describe("redactions", () => {
        function threadReply() {
            const reply = msg("alice", "reply");
            return Object.freeze({
                ...reply,
                content: Object.freeze({
                    ...reply.content,
                    "m.relates_to": { rel_type: "m.thread", event_id: "$root" },
                }),
            });
        }

        function redactionOf(eventId: string) {
            return { ...msg("bob", ""), type: "m.room.redaction", content: {}, redacts: eventId };
        }

        it("should store a redacted event as the server serves it", () => {
            const reply = threadReply();
            const redaction = redactionOf(reply.event_id);
            sa.accumulate(syncSkeleton({ timeline: { events: [reply], prev_batch: "a" } }));
            sa.accumulate(syncSkeleton({ timeline: { events: [redaction], prev_batch: "b" } }));

            expect(sa.getJSON().roomsData.join["!foo:bar"].timeline.events).toEqual([
                {
                    event_id: reply.event_id,
                    origin_server_ts: reply.origin_server_ts,
                    sender: reply.sender,
                    type: reply.type,
                    content: {},
                    unsigned: { redacted_because: redaction },
                },
                redaction,
            ]);
        });

        it("should redact events in a saved sync that was stored with them unredacted", () => {
            const reply = threadReply();
            const redaction = redactionOf(reply.event_id);
            sa.accumulate(syncSkeleton({ timeline: { events: [reply, redaction], prev_batch: "a" } }), true);

            const [storedReply] = sa.getJSON().roomsData.join["!foo:bar"].timeline.events;
            expect(storedReply.content).toEqual({});
            expect(storedReply.unsigned?.redacted_because).toEqual(redaction);
        });

        it("should keep the age of a redacted event", () => {
            const reply = { ...threadReply(), unsigned: { age: 100 } };
            vi.spyOn(globalThis.Date, "now").mockReturnValue(1000);
            sa.accumulate(syncSkeleton({ timeline: { events: [reply], prev_batch: "a" } }));
            vi.spyOn(globalThis.Date, "now").mockReturnValue(1500);
            sa.accumulate(syncSkeleton({ timeline: { events: [redactionOf(reply.event_id)], prev_batch: "b" } }));
            vi.spyOn(globalThis.Date, "now").mockReturnValue(2000);

            const [storedReply] = sa.getJSON().roomsData.join["!foo:bar"].timeline.events;
            expect(storedReply.unsigned?.age).toEqual(1100);
        });
    });

    it("should drop typing notifications", () => {
        const res = syncSkeleton({
            ephemeral: {
                events: [
                    {
                        type: "m.typing",
                        content: {
                            user_ids: ["@alice:localhost"],
                        },
                    },
                ],
            },
        });
        sa.accumulate(res);
        expect(sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events.length).toEqual(0);
    });

    it("should clobber account data based on event type", () => {
        const acc1 = {
            type: "favourite.food",
            content: {
                food: "banana",
            },
        };
        const acc2 = {
            type: "favourite.food",
            content: {
                food: "apple",
            },
        };
        sa.accumulate(
            syncSkeleton({
                account_data: {
                    events: [acc1],
                },
            }),
        );
        sa.accumulate(
            syncSkeleton({
                account_data: {
                    events: [acc2],
                },
            }),
        );
        expect(sa.getJSON().roomsData.join["!foo:bar"].account_data.events.length).toEqual(1);
        expect(sa.getJSON().roomsData.join["!foo:bar"].account_data.events[0]).toEqual(acc2);
    });

    it("should clobber global account data based on event type", () => {
        const acc1 = {
            type: "favourite.food",
            content: {
                food: "banana",
            },
        };
        const acc2 = {
            type: "favourite.food",
            content: {
                food: "apple",
            },
        };
        sa.accumulate({
            account_data: {
                events: [acc1],
            },
        } as unknown as ISyncResponse);
        sa.accumulate({
            account_data: {
                events: [acc2],
            },
        } as unknown as ISyncResponse);
        expect(sa.getJSON().accountData.length).toEqual(1);
        expect(sa.getJSON().accountData[0]).toEqual(acc2);
    });

    it("should delete invite room when invite request is rejected", () => {
        const initInviteState: IInviteState = {
            events: [
                {
                    content: {
                        membership: KnownMembership.Invite,
                    },
                    state_key: "bob",
                    sender: "alice",
                    type: "m.room.member",
                },
            ],
        };

        sa.accumulate(
            syncSkeleton(
                {},
                {
                    "!invite:bar": {
                        invite_state: initInviteState,
                    },
                },
            ),
        );
        expect(sa.getJSON().roomsData.invite["!invite:bar"].invite_state).toBe(initInviteState);

        const rejectMemberEvent: IStateEvent = {
            event_id: "$" + Math.random(),
            content: {
                membership: KnownMembership.Leave,
            },
            origin_server_ts: 123456789,
            state_key: "bob",
            sender: "bob",
            type: "m.room.member",
            unsigned: {
                prev_content: {
                    membership: KnownMembership.Invite,
                },
            },
        };
        const leftRoomState = leftRoomSkeleton([rejectMemberEvent]);

        // bob rejects invite
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {
                    "!invite:bar": leftRoomState,
                },
            ),
        );

        expect(sa.getJSON().roomsData.invite["!invite:bar"]).toBeUndefined();
    });

    it("should accumulate knock state", () => {
        const initKnockState = {
            events: [member("alice", KnownMembership.Knock)],
        };
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: initKnockState,
                },
            ),
        );
        expect(sa.getJSON().roomsData.knock["!knock:bar"].knock_state).toBe(initKnockState);

        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: {
                        events: [
                            utils.mkEvent({
                                user: "alice",
                                room: "!knock:bar",
                                type: "m.room.name",
                                content: {
                                    name: "Room 1",
                                },
                            }) as IStrippedState,
                        ],
                    },
                },
            ),
        );

        expect(
            sa.getJSON().roomsData.knock["!knock:bar"].knock_state.events.find((e) => e.type === "m.room.name")?.content
                .name,
        ).toEqual("Room 1");

        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: {
                        events: [
                            utils.mkEvent({
                                user: "alice",
                                room: "!knock:bar",
                                type: "m.room.name",
                                content: {
                                    name: "Room 2",
                                },
                            }) as IStrippedState,
                        ],
                    },
                },
            ),
        );

        expect(
            sa.getJSON().roomsData.knock["!knock:bar"].knock_state.events.find((e) => e.type === "m.room.name")?.content
                .name,
        ).toEqual("Room 2");
    });

    it("should delete knocked room when knock request is approved", () => {
        const initKnockState = makeKnockState();
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: initKnockState,
                },
            ),
        );
        expect(sa.getJSON().roomsData.knock["!knock:bar"].knock_state).toBe(initKnockState);

        // alice approves bob's knock request
        const inviteStateEvents = [
            {
                content: {
                    membership: KnownMembership.Invite,
                },
                state_key: "bob",
                sender: "alice",
                type: "m.room.member",
            },
        ];
        sa.accumulate(
            syncSkeleton(
                {},
                {
                    "!knock:bar": {
                        invite_state: {
                            events: inviteStateEvents,
                        },
                    },
                },
            ),
        );

        expect(sa.getJSON().roomsData.knock["!knock:bar"]).toBeUndefined();
        expect(sa.getJSON().roomsData.invite["!knock:bar"].invite_state.events).toEqual(inviteStateEvents);
    });

    it("should delete knocked room when knock request is cancelled by user himself", () => {
        // bob cancels his knock state
        const memberEvent: IStateEvent = {
            event_id: "$" + Math.random(),
            content: {
                membership: KnownMembership.Leave,
            },
            origin_server_ts: 123456789,
            state_key: "bob",
            sender: "bob",
            type: "m.room.member",
            unsigned: {
                prev_content: {
                    membership: KnownMembership.Knock,
                },
            },
        };
        const leftRoomState = leftRoomSkeleton([memberEvent]);

        const initKnockState = makeKnockState();
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: initKnockState,
                },
            ),
        );
        expect(sa.getJSON().roomsData.knock["!knock:bar"].knock_state).toBe(initKnockState);

        // bob cancels his knock request
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {
                    "!knock:bar": leftRoomState,
                },
            ),
        );

        expect(sa.getJSON().roomsData.knock["!knock:bar"]).toBeUndefined();
    });

    it("should delete knocked room when knock request is denied by another user", () => {
        // alice denies bob knock state
        const memberEvent: IStateEvent = {
            event_id: "$" + Math.random(),
            content: {
                membership: KnownMembership.Leave,
            },
            origin_server_ts: 123456789,
            state_key: "bob",
            sender: "alice",
            type: "m.room.member",
            unsigned: {
                prev_content: {
                    membership: KnownMembership.Knock,
                },
            },
        };
        const leftRoomState = leftRoomSkeleton([memberEvent]);

        const initKnockState = makeKnockState();
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: initKnockState,
                },
            ),
        );
        expect(sa.getJSON().roomsData.knock["!knock:bar"].knock_state).toBe(initKnockState);

        // alice denies bob's knock request
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {
                    "!knock:bar": leftRoomState,
                },
            ),
        );

        expect(sa.getJSON().roomsData.knock["!knock:bar"]).toBeUndefined();
    });

    it("should delete knock state when room transitions from knock to join", () => {
        const initKnockState = makeKnockState();
        sa.accumulate(
            syncSkeleton(
                {},
                {},
                {},
                {
                    knock_state: initKnockState,
                },
            ),
        );
        expect(sa.getJSON().roomsData.knock["!knock:bar"].knock_state).toBe(initKnockState);

        // Room transitions from knock to join (e.g., after approval and joining)
        const joinState = {
            ...COMMON_ROOM_SYNC_BLOCK,
            state: {
                events: [member("bob", KnownMembership.Join)],
            },
        };

        const syncResponse = {
            next_batch: "abc",
            rooms: {
                join: {
                    "!knock:bar": joinState,
                },
                invite: {},
                leave: {},
            },
        } as unknown as ISyncResponse;

        sa.accumulate(syncResponse);

        expect(sa.getJSON().roomsData.knock["!knock:bar"]).toBeUndefined();
        expect(sa.getJSON().roomsData.join["!knock:bar"].state?.events[0]?.content.membership).toEqual(
            KnownMembership.Join,
        );
    });

    it("should accumulate read receipts", () => {
        const receipt1 = {
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event1:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 1 },
                        "@bob:localhost": { ts: 2 },
                    },
                    [ReceiptType.ReadPrivate]: {
                        "@dan:localhost": { ts: 4 },
                    },
                    "some.other.receipt.type": {
                        "@should_be_ignored:localhost": { key: "val" },
                    },
                },
            },
        };
        const receipt2 = {
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event2:localhost": {
                    [ReceiptType.Read]: {
                        "@bob:localhost": { ts: 2 }, // clobbers event1 receipt
                        "@charlie:localhost": { ts: 3 },
                    },
                },
            },
        };
        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: [receipt1],
                },
            }),
        );
        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: [receipt2],
                },
            }),
        );

        expect(sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events.length).toEqual(1);
        expect(sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events[0]).toEqual({
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event1:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 1 },
                    },
                    [ReceiptType.ReadPrivate]: {
                        "@dan:localhost": { ts: 4 },
                    },
                },
                "$event2:localhost": {
                    [ReceiptType.Read]: {
                        "@bob:localhost": { ts: 2 },
                        "@charlie:localhost": { ts: 3 },
                    },
                },
            },
        });
    });

    it("can handle large numbers of identical receipts", () => {
        const testSize = 1000; // Make this big to check performance (e.g. 10 million ~= 10s)

        const newReceipt = (ts: number) => {
            return {
                type: "m.receipt",
                room_id: "!foo:bar",
                content: {
                    "$event1:localhost": {
                        [ReceiptType.Read]: {
                            "@alice:localhost": { ts },
                        },
                    },
                },
            };
        };

        const receipts = [];
        for (let i = 0; i < testSize; i++) {
            receipts.push(newReceipt(testSize - i));
        }

        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: receipts,
                },
            }),
        );

        const events = sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events;
        expect(events.length).toEqual(1);
        expect(events[0]).toEqual(newReceipt(1));
    });

    it("can handle large numbers of receipts for different users and events", () => {
        const testSize = 100; // Make this big to check performance (e.g. 1 million ~= 10s)

        const newReceipt = (ts: number) => {
            return {
                type: "m.receipt",
                room_id: "!foo:bar",
                content: {
                    [`$event${ts}:localhost`]: {
                        [ReceiptType.Read]: {
                            [`@alice${ts}:localhost`]: { ts },
                        },
                    },
                },
            };
        };

        const receipts = [];
        for (let i = 0; i < testSize; i++) {
            receipts.push(newReceipt(testSize - i));
        }

        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: receipts,
                },
            }),
        );

        const events = sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events;
        expect(events.length).toEqual(1);
        expect(events[0]["content"]["$event1:localhost"]).toEqual({ "m.read": { "@alice1:localhost": { ts: 1 } } });
        expect(Object.keys(events[0]["content"]).length).toEqual(testSize);
    });

    it("should accumulate threaded read receipts", () => {
        const receipt1 = {
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event1:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 1, thread_id: "main" },
                    },
                },
            },
        };
        const receipt2 = {
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event2:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 2, thread_id: "$123" }, // does not clobbers event1 receipt
                    },
                },
            },
        };
        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: [receipt1],
                },
            }),
        );
        sa.accumulate(
            syncSkeleton({
                ephemeral: {
                    events: [receipt2],
                },
            }),
        );

        expect(sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events.length).toEqual(1);
        expect(sa.getJSON().roomsData.join["!foo:bar"].ephemeral.events[0]).toEqual({
            type: "m.receipt",
            room_id: "!foo:bar",
            content: {
                "$event1:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 1, thread_id: "main" },
                    },
                },
                "$event2:localhost": {
                    [ReceiptType.Read]: {
                        "@alice:localhost": { ts: 2, thread_id: "$123" },
                    },
                },
            },
        });
    });

    describe("summary field", function () {
        function createSyncResponseWithSummary(summary: IRoomSummary): ISyncResponse {
            return {
                next_batch: "abc",
                rooms: {
                    invite: {},
                    leave: {},
                    join: {
                        "!foo:bar": {
                            ...COMMON_ROOM_SYNC_BLOCK,
                            state: {
                                events: [],
                            },
                            summary: summary,
                            timeline: {
                                events: [],
                                prev_batch: "something",
                            },
                        },
                    },
                },
            } as unknown as ISyncResponse;
        }

        afterEach(() => {
            vi.spyOn(globalThis.Date, "now").mockRestore();
        });

        it("should copy summary properties", function () {
            sa.accumulate(
                createSyncResponseWithSummary({
                    "m.heroes": ["@alice:bar"],
                    "m.invited_member_count": 2,
                }),
            );
            const summary = sa.getJSON().roomsData.join["!foo:bar"].summary;
            expect(summary["m.invited_member_count"]).toEqual(2);
            expect(summary["m.heroes"]).toEqual(["@alice:bar"]);
        });

        it("should accumulate summary properties", function () {
            sa.accumulate(
                createSyncResponseWithSummary({
                    "m.heroes": ["@alice:bar"],
                    "m.invited_member_count": 2,
                }),
            );
            sa.accumulate(
                createSyncResponseWithSummary({
                    "m.heroes": ["@bob:bar"],
                    "m.joined_member_count": 5,
                }),
            );
            const summary = sa.getJSON().roomsData.join["!foo:bar"].summary;
            expect(summary["m.invited_member_count"]).toEqual(2);
            expect(summary["m.joined_member_count"]).toEqual(5);
            expect(summary["m.heroes"]).toEqual(["@bob:bar"]);
        });

        it("should correctly update summary properties to zero", function () {
            // When we receive updates of a summary property, the last of which is 0
            sa.accumulate(
                createSyncResponseWithSummary({
                    "m.heroes": ["@alice:bar"],
                    "m.invited_member_count": 2,
                }),
            );
            sa.accumulate(
                createSyncResponseWithSummary({
                    "m.heroes": ["@alice:bar"],
                    "m.invited_member_count": 0,
                }),
            );
            const summary = sa.getJSON().roomsData.join["!foo:bar"].summary;
            // Then we give an answer of 0
            expect(summary["m.invited_member_count"]).toEqual(0);
        });

        it("should return correctly adjusted age attributes", () => {
            const delta = 1000;
            const startingTs = 1000;

            vi.spyOn(globalThis.Date, "now").mockReturnValue(startingTs);

            sa.accumulate(RES_WITH_AGE);

            vi.spyOn(globalThis.Date, "now").mockReturnValue(startingTs + delta);

            const output = sa.getJSON();
            expect(output.roomsData.join["!foo:bar"].timeline.events[0].unsigned?.age).toEqual(
                RES_WITH_AGE.rooms.join["!foo:bar"].timeline.events[0].unsigned!.age! + delta,
            );
            expect(Object.keys(output.roomsData.join["!foo:bar"].timeline.events[0])).toEqual(
                Object.keys(RES_WITH_AGE.rooms.join["!foo:bar"].timeline.events[0]),
            );
        });

        it("should mangle age without adding extra keys", () => {
            sa.accumulate(RES_WITH_AGE);
            const output = sa.getJSON();
            expect(Object.keys(output.roomsData.join["!foo:bar"].timeline.events[0])).toEqual(
                Object.keys(RES_WITH_AGE.rooms.join["!foo:bar"].timeline.events[0]),
            );
        });

        it("should retrieve unread thread notifications", () => {
            sa.accumulate(RES_WITH_AGE);
            const output = sa.getJSON();
            expect(
                output.roomsData.join["!foo:bar"].unread_thread_notifications!["$143273582443PhrSn:example.org"],
            ).not.toBeUndefined();
        });
    });

    describe("msc4222", () => {
        it("should accumulate state_after events", () => {
            const initState = {
                events: [member("alice", KnownMembership.Knock)],
            };
            sa.accumulate(
                syncSkeleton({
                    state_after: initState,
                }),
            );
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].state).toEqual(initState);

            sa.accumulate(
                syncSkeleton({
                    state_after: {
                        events: [
                            utils.mkEvent({
                                user: "alice",
                                room: "!knock:bar",
                                type: "m.room.name",
                                content: {
                                    name: "Room 1",
                                },
                                skey: "",
                            }) as IStateEvent,
                        ],
                    },
                }),
            );

            expect(
                sa.getJSON().roomsData[Category.Join]["!foo:bar"].state?.events.find((e) => e.type === "m.room.name")
                    ?.content.name,
            ).toEqual("Room 1");

            sa.accumulate(
                syncSkeleton({
                    state_after: {
                        events: [
                            utils.mkEvent({
                                user: "alice",
                                room: "!knock:bar",
                                type: "m.room.name",
                                content: {
                                    name: "Room 2",
                                },
                                skey: "",
                            }) as IStateEvent,
                        ],
                    },
                }),
            );

            expect(
                sa.getJSON().roomsData[Category.Join]["!foo:bar"].state?.events.find((e) => e.type === "m.room.name")
                    ?.content.name,
            ).toEqual("Room 2");
        });

        it("should ignore state events in timeline", () => {
            const initState = {
                events: [member("alice", KnownMembership.Knock)],
            };
            sa.accumulate(
                syncSkeleton({
                    state_after: initState,
                }),
            );
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].state).toEqual(initState);

            sa.accumulate(
                syncSkeleton({
                    state_after: {
                        events: [],
                    },
                    timeline: {
                        events: [
                            utils.mkEvent({
                                user: "alice",
                                room: "!knock:bar",
                                type: "m.room.name",
                                content: {
                                    name: "Room 1",
                                },
                                skey: "",
                            }) as IStateEvent,
                        ],
                        prev_batch: "something",
                    },
                }),
            );

            expect(
                sa.getJSON().roomsData[Category.Join]["!foo:bar"].state?.events.find((e) => e.type === "m.room.name")
                    ?.content.name,
            ).not.toEqual("Room 1");
        });

        it("should not rewind state_after to start of timeline in toJSON", () => {
            const initState = {
                events: [member("alice", KnownMembership.Knock)],
            };
            sa.accumulate(
                syncSkeleton({
                    state_after: initState,
                    timeline: {
                        events: initState.events,
                        prev_batch: null,
                    },
                }),
            );
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].state).toEqual(initState);

            const joinEvent = member("alice", KnownMembership.Join);
            joinEvent.unsigned = { prev_content: initState.events[0].content, prev_sender: initState.events[0].sender };
            sa.accumulate(
                syncSkeleton({
                    state_after: {
                        events: [joinEvent],
                    },
                    timeline: {
                        events: [joinEvent],
                        prev_batch: "something",
                    },
                }),
            );

            const roomData = sa.getJSON().roomsData[Category.Join]["!foo:bar"];
            expect(roomData.state?.events.find((e) => e.type === "m.room.member")?.content.membership).toEqual(
                KnownMembership.Knock,
            );
            expect(roomData["state_after"]?.events.find((e) => e.type === "m.room.member")?.content.membership).toEqual(
                KnownMembership.Join,
            );
            expect(roomData.timeline?.events.find((e) => e.type === "m.room.member")?.content.membership).toEqual(
                KnownMembership.Join,
            );
        });
    });

    describe("MSC4354 sticky events", () => {
        function stickyEvent(ts = 0): IStickyEvent {
            const msgData = msg("test", "test text");
            return {
                ...msgData,
                msc4354_sticky: {
                    duration_ms: 1000,
                },
                origin_server_ts: ts,
            };
        }

        beforeAll(() => {
            vi.useFakeTimers();
        });

        afterAll(() => {
            vi.useRealTimers();
        });

        it("should accumulate sticky events", () => {
            vi.setSystemTime(0);
            const ev = stickyEvent();
            sa.accumulate(
                syncSkeleton({
                    msc4354_sticky: {
                        events: [ev],
                    },
                }),
            );
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([ev]);
        });
        it("should clear stale sticky events", () => {
            vi.setSystemTime(1000);
            const ev = stickyEvent(1000);
            sa.accumulate(
                syncSkeleton({
                    msc4354_sticky: {
                        events: [ev],
                    },
                }),
            );
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([ev]);
            vi.setSystemTime(2000); // Expire the event
            sa.accumulate(syncSkeleton({}));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
        });

        it("should keep sticky events from the timeline after the timeline is reset", () => {
            vi.setSystemTime(0);
            const ev = stickyEvent();
            sa.accumulate(syncSkeleton({ timeline: { events: [ev], prev_batch: "a" } }));
            // While the event is in the timeline, it isn't repeated in the sticky section.
            let room = sa.getJSON().roomsData[Category.Join]["!foo:bar"];
            expect(room.timeline.events).toEqual([ev]);
            expect(room.msc4354_sticky).toBeUndefined();

            const otherMsg = msg("test", "after the gap");
            sa.accumulate(syncSkeleton({ timeline: { events: [otherMsg], prev_batch: "b", limited: true } }));
            room = sa.getJSON().roomsData[Category.Join]["!foo:bar"];
            expect(room.timeline.events).toEqual([otherMsg]);
            expect(room.msc4354_sticky?.events).toEqual([ev]);
        });

        it("should not duplicate sticky events that arrive in both the timeline and the sticky section", () => {
            vi.setSystemTime(0);
            const ev = stickyEvent();
            sa.accumulate(syncSkeleton({ timeline: { events: [ev], prev_batch: "a" } }));
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
            sa.accumulate(syncSkeleton({ timeline: { events: [msg("test", "gap")], prev_batch: "b", limited: true } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([ev]);
        });

        it("should drop sticky events that are redacted", () => {
            vi.setSystemTime(0);
            const ev = stickyEvent();
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
            const redactionEv = { ...msg("test", ""), type: "m.room.redaction", content: {}, redacts: ev.event_id };
            sa.accumulate(syncSkeleton({ timeline: { events: [redactionEv], prev_batch: "a" } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky).toBeUndefined();
        });

        it("should ignore sticky section events with an invalid duration", () => {
            vi.setSystemTime(0);
            const ev = { ...stickyEvent(), msc4354_sticky: { duration_ms: "1000" as any } };
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky).toBeUndefined();
        });

        it("should ignore sticky section events with an invalid sticky key", () => {
            vi.setSystemTime(0);
            const base = stickyEvent();
            const ev = { ...base, content: { ...base.content, msc4354_sticky_key: 42 as any } };
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky).toBeUndefined();
        });

        it("should ignore a malformed server-provided TTL and fall back to duration_ms", () => {
            vi.setSystemTime(0);
            // `Math.min(null, …)` would be 0, i.e. expired on arrival.
            const ev = { ...stickyEvent(), unsigned: { msc4354_sticky_duration_ttl_ms: null as any } };
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([ev]);
            vi.setSystemTime(1000); // `duration_ms` has now elapsed
            sa.accumulate(syncSkeleton({}));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky).toBeUndefined();
        });

        it("clears stale sticky events that pretend to be from the distant future", () => {
            vi.setSystemTime(0);
            const eventFarInTheFuture = stickyEvent(999999999999);
            sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [eventFarInTheFuture] } }));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([
                eventFarInTheFuture,
            ]);
            vi.setSystemTime(1000); // Expire the event
            sa.accumulate(syncSkeleton({}));
            expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
        });

        describe("with a server-provided TTL", () => {
            function stickyEventWithTtl(ttl: number, ts = 0): IStickyEvent {
                return {
                    ...stickyEvent(ts),
                    unsigned: { age: 0, msc4354_sticky_duration_ttl_ms: ttl },
                };
            }

            function savedSync(json: ReturnType<SyncAccumulator["getJSON"]>): ISyncResponse {
                return {
                    next_batch: json.nextBatch,
                    rooms: json.roomsData,
                    account_data: { events: json.accountData },
                };
            }

            it("prefers the TTL over origin_server_ts + duration_ms for expiry", () => {
                vi.setSystemTime(0);
                // duration_ms says 1000, but the server says there are 5000 left
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [stickyEventWithTtl(5000)] } }));
                vi.setSystemTime(2000);
                sa.accumulate(syncSkeleton({}));
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toHaveLength(1);
                vi.setSystemTime(5000);
                sa.accumulate(syncSkeleton({}));
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
            });

            it("recomputes the TTL and age relative to the time the data is read back", () => {
                vi.setSystemTime(0);
                const ev = stickyEventWithTtl(1000);
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
                vi.setSystemTime(400);
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([
                    { ...ev, unsigned: { age: 400, msc4354_sticky_duration_ttl_ms: 600 } },
                ]);
                // The input must not have been mutated
                expect(ev.unsigned).toEqual({ age: 0, msc4354_sticky_duration_ttl_ms: 1000 });
            });

            it("leaves events without TTL or age untouched when the data is read back", () => {
                vi.setSystemTime(0);
                const ev = stickyEvent();
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
                vi.setSystemTime(400);
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([ev]);
            });

            it("caps the TTL to the spec limit", () => {
                vi.setSystemTime(0);
                const ev = stickyEventWithTtl(MAX_STICKY_DURATION_MS * 10);
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([
                    { ...ev, unsigned: { age: 0, msc4354_sticky_duration_ttl_ms: MAX_STICKY_DURATION_MS } },
                ]);
                vi.setSystemTime(MAX_STICKY_DURATION_MS);
                sa.accumulate(syncSkeleton({}));
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
            });

            it("drops events whose TTL has elapsed when the data is read back", () => {
                vi.setSystemTime(0);
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [stickyEventWithTtl(1000)] } }));
                vi.setSystemTime(1000);
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
            });

            it("keeps the TTL correct across a round trip through the database", () => {
                vi.setSystemTime(0);
                const ev = stickyEventWithTtl(1000);
                sa.accumulate(syncSkeleton({ msc4354_sticky: { events: [ev] } }));
                const saved = sa.getJSON(true);

                vi.setSystemTime(600);
                const sa2 = new SyncAccumulator({ maxTimelineEntries: 10 });
                sa2.accumulate(savedSync(saved), true);
                expect(sa2.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toEqual([
                    { ...ev, unsigned: { age: 600, msc4354_sticky_duration_ttl_ms: 400 } },
                ]);

                vi.setSystemTime(1200);
                const sa3 = new SyncAccumulator({ maxTimelineEntries: 10 });
                sa3.accumulate(savedSync(saved), true);
                expect(sa3.getJSON().roomsData[Category.Join]["!foo:bar"].msc4354_sticky?.events).toBeUndefined();
            });

            it("recomputes the TTL of sticky events in the timeline", () => {
                vi.setSystemTime(0);
                const ev = stickyEventWithTtl(1000);
                sa.accumulate(syncSkeleton({ timeline: { events: [ev], prev_batch: "p" } }));

                vi.setSystemTime(400);
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].timeline.events).toEqual([
                    { ...ev, unsigned: { age: 400, msc4354_sticky_duration_ttl_ms: 600 } },
                ]);

                // Timeline events stay in the timeline after expiry, but the TTL must not go negative
                vi.setSystemTime(1500);
                expect(sa.getJSON().roomsData[Category.Join]["!foo:bar"].timeline.events).toEqual([
                    { ...ev, unsigned: { age: 1500, msc4354_sticky_duration_ttl_ms: 0 } },
                ]);

                // And the TTL survives a round trip through the database
                vi.setSystemTime(0);
                const saved = sa.getJSON(true);
                vi.setSystemTime(250);
                const sa2 = new SyncAccumulator({ maxTimelineEntries: 10 });
                sa2.accumulate(savedSync(saved), true);
                expect(sa2.getJSON().roomsData[Category.Join]["!foo:bar"].timeline.events).toEqual([
                    { ...ev, unsigned: { age: 250, msc4354_sticky_duration_ttl_ms: 750 } },
                ]);
            });
        });
    });
});

function syncSkeleton(
    joinObj: Partial<IJoinedRoom>,
    invite?: Record<string, IInvitedRoom>,
    leave?: Record<string, ILeftRoom>,
    knockObj?: Partial<IKnockedRoom>,
): ISyncResponse {
    joinObj = joinObj || {};
    return {
        next_batch: "abc",
        rooms: {
            join: {
                "!foo:bar": joinObj,
            },
            invite,
            leave,
            knock: knockObj
                ? {
                      "!knock:bar": knockObj,
                  }
                : undefined,
        },
    } as unknown as ISyncResponse;
}

function leftRoomSkeleton(timelineEvents: Array<IRoomEvent | IStateEvent> = []): ILeftRoom {
    return {
        state: {
            events: [],
        },
        timeline: {
            events: timelineEvents,
            prev_batch: "something",
        },
        account_data: {
            events: [],
        },
    };
}

function makeKnockState(): IKnockState {
    return {
        events: [
            utils.mkEvent({
                user: "alice",
                room: "!knock:bar",
                type: "m.room.name",
                content: {
                    name: "Room",
                },
            }) as IStrippedState,
            member("bob", KnownMembership.Knock),
        ],
    };
}

function msg(localpart: string, text: string) {
    return {
        event_id: "$" + Math.random(),
        content: {
            body: text,
        },
        origin_server_ts: 123456789,
        sender: "@" + localpart + ":localhost",
        type: "m.room.message",
    };
}

function member(localpart: string, membership: Membership) {
    return {
        event_id: "$" + Math.random(),
        content: {
            membership: membership,
        },
        origin_server_ts: 123456789,
        state_key: "@" + localpart + ":localhost",
        sender: "@" + localpart + ":localhost",
        type: "m.room.member",
        unsigned: {},
    };
}
