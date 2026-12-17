/*
Copyright 2025 The Matrix.org Foundation C.I.C.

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

import { type MockedObject } from "vitest";

import {
    Direction,
    EventStatus,
    EventType,
    type MatrixClient,
    MatrixEvent,
    PendingEventOrdering,
    RelationType,
    Room,
} from "../../../src";

const CREATOR_USER_ID = "@creator:example.org";
const MODERATOR_USER_ID = "@moderator:example.org";

describe("Room", () => {
    function createMockClient(): MatrixClient {
        return {
            supportsThreads: vi.fn().mockReturnValue(true),
            decryptEventIfNeeded: vi.fn().mockReturnThis(),
            getUserId: vi.fn().mockReturnValue(CREATOR_USER_ID),
        } as unknown as MockedObject<MatrixClient>;
    }

    function createEvent(eventId: string): MatrixEvent {
        return new MatrixEvent({
            type: "m.room.message",
            content: {
                body: eventId, // we do this for ease of use, not practicality
            },
            event_id: eventId,
            sender: CREATOR_USER_ID,
        });
    }

    function createRedaction(redactsEventId: string): MatrixEvent {
        return new MatrixEvent({
            type: "m.room.redaction",
            redacts: redactsEventId,
            event_id: "$redacts_" + redactsEventId.substring(1),
            sender: CREATOR_USER_ID,
        });
    }

    function getNonStateMainTimelineLiveEvents(room: Room): Array<MatrixEvent> {
        return room
            .getLiveTimeline()
            .getEvents()
            .filter((e) => !e.isState());
    }

    it("should apply redactions locally", async () => {
        const mockClient = createMockClient();
        const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);
        const messageEvent = createEvent("$message_event");

        // Set up the room
        await room.addLiveEvents([messageEvent], { addToState: false });
        let timeline = getNonStateMainTimelineLiveEvents(room);
        expect(timeline.length).toEqual(1);
        expect(timeline[0].getId()).toEqual(messageEvent.getId());
        expect(timeline[0].isRedacted()).toEqual(false); // "should never happen"

        // Now redact
        const redactionEvent = createRedaction(messageEvent.getId()!);
        await room.addLiveEvents([redactionEvent], { addToState: false });
        timeline = getNonStateMainTimelineLiveEvents(room);
        expect(timeline.length).toEqual(2);
        expect(timeline[0].getId()).toEqual(messageEvent.getId());
        expect(timeline[0].isRedacted()).toEqual(true); // test case
        expect(timeline[1].getId()).toEqual(redactionEvent.getId());
        expect(timeline[1].isRedacted()).toEqual(false); // "should never happen"
    });

    it("should apply live redactions to reactions only known from aggregation", async () => {
        const mockClient = createMockClient();
        const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);
        const targetId = "$thread_root";

        const createReaction = (eventId: string, sender: string): MatrixEvent =>
            new MatrixEvent({
                type: EventType.Reaction,
                event_id: eventId,
                sender,
                room_id: room.roomId,
                content: {
                    "m.relates_to": {
                        rel_type: RelationType.Annotation,
                        event_id: targetId,
                        key: "👍",
                    },
                },
            });

        const reaction1 = createReaction("$reaction_1", CREATOR_USER_ID);
        const reaction2 = createReaction("$reaction_2", MODERATOR_USER_ID);

        room.relations.aggregateChildEvent(reaction1);
        room.relations.aggregateChildEvent(reaction2);

        expect(room.findEventById("$reaction_1")).toBeUndefined();
        const reactions = room.relations.getChildEventsForEvent(targetId, RelationType.Annotation, EventType.Reaction);
        expect(reactions?.getRelations()).toEqual([reaction1, reaction2]);
        expect(reactions?.getSortedAnnotationsByKey()?.[0][1].size).toBe(2);

        // Redacting an unrelated event should leave aggregated reactions unchanged
        await room.addLiveEvents([createRedaction("$unrelated")], { addToState: false });
        expect(reactions?.getRelations()).toEqual([reaction1, reaction2]);

        // Redacting reaction1 should redact and remove it from aggregation
        await room.addLiveEvents([createRedaction("$reaction_1")], { addToState: false });
        expect(reaction1.isRedacted()).toBe(true);
        expect(reactions?.getRelations()).toEqual([reaction2]);
        expect(reactions?.getSortedAnnotationsByKey()?.[0][1].size).toBe(1);
    });

    it("should apply pending redactions to reactions only known from aggregation", () => {
        const mockClient = {
            ...createMockClient(),
            getEventMapper: vi.fn().mockReturnValue((event: Record<string, unknown>) => new MatrixEvent(event)),
            store: {
                getPendingEvents: vi.fn().mockResolvedValue([]),
                setPendingEvents: vi.fn().mockResolvedValue(undefined),
            },
        } as unknown as MockedObject<MatrixClient>;
        const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID, {
            pendingEventOrdering: PendingEventOrdering.Detached,
        });
        const targetId = "$thread_root";

        const reaction = new MatrixEvent({
            type: EventType.Reaction,
            event_id: "$reaction_1",
            sender: CREATOR_USER_ID,
            room_id: room.roomId,
            content: {
                "m.relates_to": {
                    rel_type: RelationType.Annotation,
                    event_id: targetId,
                    key: "👍",
                },
            },
        });

        room.relations.aggregateChildEvent(reaction);
        expect(room.findEventById("$reaction_1")).toBeUndefined();

        const reactions = room.relations.getChildEventsForEvent(targetId, RelationType.Annotation, EventType.Reaction);
        expect(reactions?.getRelations()).toEqual([reaction]);

        const pendingRedaction = createRedaction("$reaction_1");
        pendingRedaction.status = EventStatus.SENDING;
        room.addPendingEvent(pendingRedaction, "txn1");
        expect(reaction.isRedacted()).toBe(true);
        expect(reactions?.getRelations()).toEqual([]);
    });

    describe("MSC4293: Redact on ban", () => {
        async function setupRoom(andGrantPermissions: boolean): Promise<{ room: Room; messageEvents: MatrixEvent[] }> {
            const mockClient = createMockClient();
            const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);

            // Pre-populate room
            const messageEvents: MatrixEvent[] = [];
            for (let i = 0; i < 3; i++) {
                messageEvents.push(createEvent(`$message_${i}`));
            }
            await room.addLiveEvents(messageEvents, { addToState: false });

            if (andGrantPermissions) {
                room.getLiveTimeline().getState(Direction.Forward)!.maySendRedactionForEvent = (ev, userId) => {
                    return true;
                };
            }

            return { room, messageEvents };
        }

        function createRedactOnMembershipChange(
            targetUserId: string,
            senderUserId: string,
            membership: string,
        ): MatrixEvent {
            return new MatrixEvent({
                type: "m.room.member",
                state_key: targetUserId,
                content: {
                    "membership": membership,
                    "org.matrix.msc4293.redact_events": true,
                },
                sender: senderUserId,
            });
        }

        function expectRedacted(messageEvents: MatrixEvent[], room: Room, shouldAllBeRedacted: boolean) {
            const actualEvents = getNonStateMainTimelineLiveEvents(room).filter((e) =>
                messageEvents.find((e2) => e2.getId() === e.getId()),
            );
            expect(actualEvents.length).toEqual(messageEvents.length);
            const redactedEvents = actualEvents.filter((e) => e.isRedacted());
            if (shouldAllBeRedacted) {
                expect(redactedEvents.length).toEqual(messageEvents.length);
            } else {
                expect(redactedEvents.length).toEqual(0);
            }
        }

        // eslint-disable-next-line @vitest/expect-expect
        it("should apply on ban", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const banEvent = createRedactOnMembershipChange(CREATOR_USER_ID, MODERATOR_USER_ID, "ban");
            await room.addLiveEvents([banEvent], { addToState: true });

            expectRedacted(messageEvents, room, true);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should apply on kick", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const kickEvent = createRedactOnMembershipChange(CREATOR_USER_ID, MODERATOR_USER_ID, "leave");
            await room.addLiveEvents([kickEvent], { addToState: true });

            expectRedacted(messageEvents, room, true);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not apply if the user doesn't have permission to redact", async () => {
            const { room, messageEvents } = await setupRoom(false); // difference from other tests here
            const banEvent = createRedactOnMembershipChange(CREATOR_USER_ID, MODERATOR_USER_ID, "ban");
            await room.addLiveEvents([banEvent], { addToState: true });

            expectRedacted(messageEvents, room, false);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not apply to self-leaves", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const leaveEvent = createRedactOnMembershipChange(CREATOR_USER_ID, CREATOR_USER_ID, "leave");
            await room.addLiveEvents([leaveEvent], { addToState: true });

            expectRedacted(messageEvents, room, false);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not apply to invites", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const leaveEvent = createRedactOnMembershipChange(CREATOR_USER_ID, CREATOR_USER_ID, "invite");
            await room.addLiveEvents([leaveEvent], { addToState: true });

            expectRedacted(messageEvents, room, false);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not apply to joins", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const leaveEvent = createRedactOnMembershipChange(CREATOR_USER_ID, CREATOR_USER_ID, "join");
            await room.addLiveEvents([leaveEvent], { addToState: true });

            expectRedacted(messageEvents, room, false);
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not apply to knocks", async () => {
            const { room, messageEvents } = await setupRoom(true);
            const leaveEvent = createRedactOnMembershipChange(CREATOR_USER_ID, CREATOR_USER_ID, "knock");
            await room.addLiveEvents([leaveEvent], { addToState: true });

            expectRedacted(messageEvents, room, false);
        });
    });

    it("should ignore invalid m.room.name events", async () => {
        const mockClient = createMockClient();
        const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);
        const invalidNameEvent = new MatrixEvent({
            type: EventType.RoomName,
            content: {
                name: { invalid: 123 },
            },
            state_key: "",
            event_id: "$123",
            room_id: room.roomId,
            sender: CREATOR_USER_ID,
        });

        // Set up the room
        room.currentState.setStateEvents([invalidNameEvent]);
        room.recalculate();

        expect(room.name).toEqual("Empty room");
    });

    describe("getAltAliases()", () => {
        it("should ignore invalid events", async () => {
            const mockClient = createMockClient();
            const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);
            const invalidAliasEvent = new MatrixEvent({
                type: EventType.RoomCanonicalAlias,
                content: {
                    alt_aliases: [123, "#foo:bar"],
                },
                state_key: "",
                event_id: "$123",
                room_id: room.roomId,
                sender: CREATOR_USER_ID,
            });

            // Set up the room
            room.currentState.setStateEvents([invalidAliasEvent]);
            room.recalculate();

            expect(room.getAltAliases()).toEqual(["#foo:bar"]);
        });
    });

    describe("calculateRoomName()", () => {
        it("should ignore empty m.room.name 'name' field", async () => {
            const mockClient = createMockClient();
            const room = new Room("!room:example.org", mockClient, CREATOR_USER_ID);
            const event = new MatrixEvent({
                type: EventType.RoomName,
                content: {
                    name: "",
                },
                state_key: "",
                event_id: "$123",
                room_id: room.roomId,
                sender: CREATOR_USER_ID,
            });

            // Set up the room
            room.currentState.setStateEvents([event]);
            room.recalculate();

            expect(room.name).not.toEqual("");
        });
    });
});
