/*
Copyright 2021 The Matrix.org Foundation C.I.C.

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

import { M_POLL_START } from "../../src/@types/polls";
import { EventTimelineSet } from "../../src/models/event-timeline-set";
import { MatrixEvent, MatrixEventEvent } from "../../src/models/event";
import { Room } from "../../src/models/room";
import { Relations, RelationsEvent } from "../../src/models/relations";
import { TestClient } from "../TestClient";
import { MatrixClient, RelationType } from "../../src";
import { logger } from "../../src/logger";

describe("Relations", function () {
    afterEach(() => {
        vi.spyOn(logger, "error").mockRestore();
    });

    it("should deduplicate annotations", function () {
        const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), null!);
        const relations = new Relations("m.annotation", "m.reaction", room);

        // Create an instance of an annotation
        const eventData = {
            sender: "@bob:example.com",
            type: "m.reaction",
            event_id: "$cZ1biX33ENJqIm00ks0W_hgiO_6CHrsAc3ZQrnLeNTw",
            room_id: "!pzVjCQSoQPpXQeHpmK:example.com",
            content: {
                "m.relates_to": {
                    event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                    key: "👍️",
                    rel_type: "m.annotation",
                },
            },
        };
        const eventA = new MatrixEvent(eventData);

        // Add the event once and check results
        {
            relations.addEvent(eventA);
            const annotationsByKey = relations.getSortedAnnotationsByKey()!;
            expect(annotationsByKey.length).toEqual(1);
            const [key, events] = annotationsByKey[0];
            expect(key).toEqual("👍️");
            expect(events.size).toEqual(1);
        }

        // Add the event again and expect the same
        {
            relations.addEvent(eventA);
            const annotationsByKey = relations.getSortedAnnotationsByKey()!;
            expect(annotationsByKey.length).toEqual(1);
            const [key, events] = annotationsByKey[0];
            expect(key).toEqual("👍️");
            expect(events.size).toEqual(1);
        }

        // Create a fresh object with the same event content
        const eventB = new MatrixEvent(eventData);

        // Add the event again and expect the same
        {
            relations.addEvent(eventB);
            const annotationsByKey = relations.getSortedAnnotationsByKey()!;
            expect(annotationsByKey.length).toEqual(1);
            const [key, events] = annotationsByKey[0];
            expect(key).toEqual("👍️");
            expect(events.size).toEqual(1);
        }
    });

    describe("addEvent()", () => {
        const relationType = RelationType.Reference;
        const eventType = M_POLL_START.stable!;
        const altEventTypes = [M_POLL_START.unstable!];
        const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), null!);

        it("should not add events without a relation", async () => {
            // dont pollute console
            const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
            const relations = new Relations(relationType, eventType, room);
            const emitSpy = vi.spyOn(relations, "emit");
            const event = new MatrixEvent({ type: eventType });

            await relations.addEvent(event);
            expect(logSpy).toHaveBeenCalledWith("Event must have relation info");
            // event not added
            expect(relations.getRelations().length).toBe(0);
            expect(emitSpy).not.toHaveBeenCalled();
        });

        it("should not add events of incorrect event type", async () => {
            // dont pollute console
            const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
            const relations = new Relations(relationType, eventType, room);
            const emitSpy = vi.spyOn(relations, "emit");
            const event = new MatrixEvent({
                type: "different-event-type",
                content: {
                    "m.relates_to": {
                        event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                        rel_type: relationType,
                    },
                },
            });

            await relations.addEvent(event);

            expect(logSpy).toHaveBeenCalledWith(`Event relation info doesn't match this container`);
            // event not added
            expect(relations.getRelations().length).toBe(0);
            expect(emitSpy).not.toHaveBeenCalled();
        });

        it("adds events that match alt event types", async () => {
            const relations = new Relations(relationType, eventType, room, altEventTypes);
            const emitSpy = vi.spyOn(relations, "emit");
            const event = new MatrixEvent({
                type: M_POLL_START.unstable!,
                content: {
                    "m.relates_to": {
                        event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                        rel_type: relationType,
                    },
                },
            });

            await relations.addEvent(event);

            // event added
            expect(relations.getRelations()).toEqual([event]);
            expect(emitSpy).toHaveBeenCalledWith(RelationsEvent.Add, event);
        });

        it("should not add events of incorrect relation type", async () => {
            const logSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
            const relations = new Relations(relationType, eventType, room);
            const event = new MatrixEvent({
                type: eventType,
                content: {
                    "m.relates_to": {
                        event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                        rel_type: "m.annotation",
                    },
                },
            });

            await relations.addEvent(event);
            const emitSpy = vi.spyOn(relations, "emit");

            expect(logSpy).toHaveBeenCalledWith(`Event relation info doesn't match this container`);
            // event not added
            expect(relations.getRelations().length).toBe(0);
            expect(emitSpy).not.toHaveBeenCalled();
        });
    });

    // eslint-disable-next-line @vitest/expect-expect
    it("should emit created regardless of ordering", async function () {
        const targetEvent = new MatrixEvent({
            sender: "@bob:example.com",
            type: "m.room.message",
            event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
            room_id: "!pzVjCQSoQPpXQeHpmK:example.com",
            content: {},
        });
        const relationEvent = new MatrixEvent({
            sender: "@bob:example.com",
            type: "m.reaction",
            event_id: "$cZ1biX33ENJqIm00ks0W_hgiO_6CHrsAc3ZQrnLeNTw",
            room_id: "!pzVjCQSoQPpXQeHpmK:example.com",
            content: {
                "m.relates_to": {
                    event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                    key: "👍️",
                    rel_type: "m.annotation",
                },
            },
        });

        // Add the target event first, then the relation event
        {
            const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), null!);
            const relationsCreated = new Promise((resolve) => {
                targetEvent.once(MatrixEventEvent.RelationsCreated, resolve);
            });

            const timelineSet = new EventTimelineSet(room);
            timelineSet.addLiveEvent(targetEvent, { addToState: false });
            timelineSet.addLiveEvent(relationEvent, { addToState: false });

            await relationsCreated;
        }

        // Add the relation event first, then the target event
        {
            const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), null!);
            const relationsCreated = new Promise((resolve) => {
                targetEvent.once(MatrixEventEvent.RelationsCreated, resolve);
            });

            const timelineSet = new EventTimelineSet(room);
            timelineSet.addLiveEvent(relationEvent, { addToState: false });
            timelineSet.addLiveEvent(targetEvent, { addToState: false });

            await relationsCreated;
        }
    });

    it("should re-use Relations between all timeline sets in a room", async () => {
        const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), null!);
        const timelineSet1 = new EventTimelineSet(room);
        const timelineSet2 = new EventTimelineSet(room);
        expect(room.relations).toBe(timelineSet1.relations);
        expect(room.relations).toBe(timelineSet2.relations);
    });

    it("should ignore m.replace for state events", async () => {
        const userId = "@bob:example.com";
        const room = new Room("room123", new MatrixClient({ baseUrl: "http://example.org" }), userId);
        const relations = new Relations("m.replace", "m.room.topic", room);

        // Create an instance of a state event with rel_type m.replace
        const originalTopic = new MatrixEvent({
            sender: userId,
            type: "m.room.topic",
            event_id: "$orig",
            room_id: room.roomId,
            content: {
                topic: "orig",
            },
            state_key: "",
        });
        const badlyEditedTopic = new MatrixEvent({
            sender: userId,
            type: "m.room.topic",
            event_id: "$orig",
            room_id: room.roomId,
            content: {
                "topic": "topic",
                "m.new_content": {
                    topic: "edit",
                },
                "m.relates_to": {
                    event_id: "$orig",
                    rel_type: "m.replace",
                },
            },
            state_key: "",
        });

        await relations.setTargetEvent(originalTopic);
        expect(originalTopic.replacingEvent()).toBe(null);
        expect(originalTopic.getContent().topic).toBe("orig");
        expect(badlyEditedTopic.isRelation()).toBe(false);
        expect(badlyEditedTopic.isRelation("m.replace")).toBe(false);

        await relations.addEvent(badlyEditedTopic);
        expect(originalTopic.replacingEvent()).toBe(null);
        expect(originalTopic.getContent().topic).toBe("orig");
        expect(badlyEditedTopic.replacingEvent()).toBe(null);
        expect(badlyEditedTopic.getContent().topic).toBe("topic");
    });

    describe("m.replace", () => {
        const userId = "@bob:example.com";
        const roomId = "!room:example.com";
        const targetEventId = "$target";

        function makeEditEvent(eventId: string, ts: number): MatrixEvent {
            return new MatrixEvent({
                sender: userId,
                type: "m.room.message",
                event_id: eventId,
                room_id: roomId,
                origin_server_ts: ts,
                content: {
                    "body": `edited ${eventId}`,
                    "msgtype": "m.text",
                    "m.new_content": {
                        body: `edited ${eventId}`,
                        msgtype: "m.text",
                    },
                    "m.relates_to": {
                        event_id: targetEventId,
                        rel_type: "m.replace",
                    },
                },
            });
        }

        function makeTargetEvent(): MatrixEvent {
            return new MatrixEvent({
                sender: userId,
                type: "m.room.message",
                event_id: targetEventId,
                room_id: roomId,
                origin_server_ts: 1000,
                content: { body: "original", msgtype: "m.text" },
            });
        }

        it("ignores an edit without m.new_content instead of blanking the original", async () => {
            const relations = new Relations("m.replace", "m.room.message", new TestClient(userId).client);
            const target = makeTargetEvent();
            const edit = makeEditEvent("$invalid", 2000);
            delete edit.getContent()["m.new_content"];
            const replaced = vi.fn();
            target.on(MatrixEventEvent.Replaced, replaced);

            await relations.setTargetEvent(target);
            await relations.addEvent(edit);

            expect(target.getContent()).toEqual({ body: "original", msgtype: "m.text" });
            expect(target.replacingEvent()).toBeNull();
            expect(replaced).not.toHaveBeenCalled();
        });

        it("finds the newest valid edit even when a newer malformed edit arrived first", async () => {
            const relations = new Relations("m.replace", "m.room.message", new TestClient(userId).client);
            const target = makeTargetEvent();
            const invalid = makeEditEvent("$invalid", 4000);
            delete invalid.getContent()["m.new_content"];
            const valid = makeEditEvent("$valid", 3000);
            await relations.addEvent(invalid);
            await relations.addEvent(valid);
            await relations.addEvent(makeEditEvent("$oldest", 2000));
            await relations.setTargetEvent(target);

            expect(target.replacingEvent()).toBe(valid);
            expect(target.getContent().body).toBe("edited $valid");
        });

        it("does not displace a valid bundled edit with a malformed live edit", async () => {
            const relations = new Relations("m.replace", "m.room.message", new TestClient(userId).client);
            const target = makeTargetEvent();
            const bundled = makeEditEvent("$bundled", 2000);
            target.setUnsigned({ "m.relations": { "m.replace": bundled.event } });
            target.makeReplaced(bundled);
            const invalid = makeEditEvent("$invalid", 3000);
            delete invalid.getContent()["m.new_content"];
            await relations.addEvent(invalid);
            await relations.setTargetEvent(target);

            expect(target.getContent().body).toBe("edited $bundled");

            // Once the edit itself arrives and is removed, it must not be restored from the bundle.
            await relations.addEvent(bundled);
            await relations.removeEvent(bundled);
            expect(target.getContent().body).toBe("original");
        });

        it("checks m.new_content only after the edit finishes decrypting", async () => {
            const relations = new Relations("m.replace", "m.room.message", new TestClient(userId).client);
            const target = makeTargetEvent();
            await relations.setTargetEvent(target);
            const edit = makeEditEvent("$edit", 2000);
            delete edit.getContent()["m.new_content"];
            vi.spyOn(edit, "isBeingDecrypted").mockReturnValue(true);
            vi.spyOn(edit, "getDecryptionPromise").mockImplementation(async () => {
                edit.getContent()["m.new_content"] = { body: "decrypted", msgtype: "m.text" };
            });
            await relations.addEvent(edit);
            expect(target.getContent().body).toBe("decrypted");
        });

        it("keeps the previous edit if the newest one decrypts without m.new_content", async () => {
            const relations = new Relations("m.replace", "m.room.message", new TestClient(userId).client);
            const target = makeTargetEvent();
            await relations.setTargetEvent(target);
            const valid = makeEditEvent("$valid", 2000);
            await relations.addEvent(valid);

            const invalid = makeEditEvent("$invalid", 3000);
            vi.spyOn(invalid, "isBeingDecrypted").mockReturnValue(true);
            vi.spyOn(invalid, "getDecryptionPromise").mockImplementation(async () => {
                delete invalid.getContent()["m.new_content"];
            });
            await relations.addEvent(invalid);

            expect(target.replacingEvent()).toBe(valid);
            expect(target.getContent().body).toBe("edited $valid");
        });

        it("should not let a slow-decrypting older edit overwrite a newer one", async () => {
            const room = new Room(roomId, new TestClient(userId).client, userId);
            const relations = new Relations("m.replace", "m.room.message", room);
            const targetEvent = makeTargetEvent();

            await relations.setTargetEvent(targetEvent);

            // Create two edits: edit1 is older (ts=2000), edit2 is newer (ts=3000).
            const edit1 = makeEditEvent("$edit1", 2000);
            const edit2 = makeEditEvent("$edit2", 3000);

            // Simulate edit1 being in the process of decryption: isBeingDecrypted()
            // returns true and getDecryptionPromise() returns a deferred promise.
            let resolveEdit1Decryption!: () => void;
            const edit1DecryptionPromise = new Promise<void>((resolve) => {
                resolveEdit1Decryption = resolve;
            });
            vi.spyOn(edit1, "isBeingDecrypted").mockReturnValue(true);
            vi.spyOn(edit1, "getDecryptionPromise").mockReturnValue(edit1DecryptionPromise);
            vi.spyOn(edit1, "shouldAttemptDecryption").mockReturnValue(false);

            // edit2 is already decrypted.
            vi.spyOn(edit2, "isBeingDecrypted").mockReturnValue(false);
            vi.spyOn(edit2, "shouldAttemptDecryption").mockReturnValue(false);

            // Add edit1 first (it will block on decryption).
            const addEdit1Promise = relations.addEvent(edit1);

            // While edit1 is still decrypting, add edit2 (resolves immediately).
            await relations.addEvent(edit2);

            // edit2 should be applied as the replacement (it's newer).
            expect(targetEvent.replacingEvent()).toBe(edit2);

            // Now resolve edit1's decryption — the stale result must NOT overwrite edit2.
            resolveEdit1Decryption();
            await addEdit1Promise;

            // edit2 must still be the replacing event, not edit1.
            expect(targetEvent.replacingEvent()).toBe(edit2);
        });

        it("should apply an edit correctly when there is no concurrency", async () => {
            const room = new Room(roomId, new TestClient(userId).client, userId);
            const relations = new Relations("m.replace", "m.room.message", room);
            const targetEvent = makeTargetEvent();

            await relations.setTargetEvent(targetEvent);

            const edit = makeEditEvent("$edit1", 2000);
            vi.spyOn(edit, "isBeingDecrypted").mockReturnValue(false);
            vi.spyOn(edit, "shouldAttemptDecryption").mockReturnValue(false);

            await relations.addEvent(edit);

            expect(targetEvent.replacingEvent()).toBe(edit);
        });
    });

    it("getSortedAnnotationsByKey should return null for non-annotation relations", async () => {
        const userId = "@user:server";
        const room = new Room("room123", new TestClient(userId).client, userId);
        const relations = new Relations("m.replace", "m.room.message", room);

        // Create an instance of an annotation
        const eventData = {
            sender: "@bob:example.com",
            type: "m.room.message",
            event_id: "$cZ1biX33ENJqIm00ks0W_hgiO_6CHrsAc3ZQrnLeNTw",
            room_id: "!pzVjCQSoQPpXQeHpmK:example.com",
            content: {
                "m.relates_to": {
                    event_id: "$2s4yYpEkVQrPglSCSqB_m6E8vDhWsg0yFNyOJdVIb_o",
                    rel_type: "m.replace",
                },
            },
        };
        const eventA = new MatrixEvent(eventData);

        relations.addEvent(eventA);
        expect(relations.getSortedAnnotationsByKey()).toBeNull();
    });
});
