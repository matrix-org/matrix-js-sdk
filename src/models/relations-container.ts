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

import { Relations } from "./relations.ts";
import { type EventType, type RelationType } from "../@types/event.ts";
import { EventStatus, type MatrixEvent, MatrixEventEvent } from "./event.ts";
import { type EventTimelineSet } from "./event-timeline-set.ts";
import { type MatrixClient } from "../client.ts";
import { type Room } from "./room.ts";
import { logger } from "../logger.ts";

export class RelationsContainer {
    // A tree of objects to access a set of related children for an event, as in:
    // this.relations.get(parentEventId).get(relationType).get(relationEventType)
    private relations = new Map<string, Map<RelationType | string, Map<EventType | string, Relations>>>();

    public constructor(
        private readonly client: MatrixClient,
        private readonly room?: Room,
    ) {}

    /**
     * Get a collection of child events to a given event in this timeline set.
     *
     * @param eventId - The ID of the event that you'd like to access child events for.
     * For example, with annotations, this would be the ID of the event being annotated.
     * @param relationType - The type of relationship involved, such as "m.annotation", "m.reference", "m.replace", etc.
     * @param eventType - The relation event's type, such as "m.reaction", etc.
     * @throws If `eventId</code>, <code>relationType</code> or <code>eventType`
     * are not valid.
     *
     * @returns
     * A container for relation events or undefined if there are no relation events for
     * the relationType.
     */
    public getChildEventsForEvent(
        eventId: string,
        relationType: RelationType | string,
        eventType: EventType | string,
    ): Relations | undefined {
        return this.relations.get(eventId)?.get(relationType)?.get(eventType);
    }

    public getAllChildEventsForEvent(parentEventId: string): MatrixEvent[] {
        const relationsForEvent =
            this.relations.get(parentEventId) ?? new Map<RelationType | string, Map<EventType | string, Relations>>();
        const events: MatrixEvent[] = [];
        for (const relationsRecord of relationsForEvent.values()) {
            for (const relations of relationsRecord.values()) {
                events.push(...relations.getRelations());
            }
        }
        return events;
    }

    /**
     * Find an aggregated child relation event by its event ID.
     *
     * @param eventId - The ID of the child relation event to look up.
     * @returns The matching child event, or undefined if not found.
     */
    public findChildEventById(eventId: string): MatrixEvent | undefined {
        for (const relationsByRelType of this.relations.values()) {
            for (const relationsByEventType of relationsByRelType.values()) {
                for (const relations of relationsByEventType.values()) {
                    const match = relations.getRelations().find((event) => event.getId() === eventId);
                    if (match) {
                        return match;
                    }
                }
            }
        }
        return undefined;
    }

    /**
     * Set an event as the target event if any Relations exist for it already.
     * Child events can point to other child events as their parent, so this method may be
     * called for events which are also logically child events.
     *
     * @param event - The event to check as relation target.
     */
    public aggregateParentEvent(event: MatrixEvent): void {
        const relationsForEvent = this.relations.get(event.getId()!);
        if (!relationsForEvent) return;

        for (const relationsWithRelType of relationsForEvent.values()) {
            for (const relationsWithEventType of relationsWithRelType.values()) {
                relationsWithEventType.setTargetEvent(event);
            }
        }
    }

    /**
     * Add relation events to the relevant relation collection.
     *
     * @param event - The new child event to be aggregated.
     * @param timelineSet - The event timeline set within which to search for the related event if any.
     */
    public aggregateChildEvent(event: MatrixEvent, timelineSet?: EventTimelineSet): void;
    /**
     * Add a relation event using a known target that is not in the timeline yet.
     *
     * @param event - The new child event to be aggregated.
     * @param timelineSet - The event timeline set within which to search for the related event.
     * @param targetEvent - The known relation target.
     * @returns A promise which resolves after aggregation.
     */
    public aggregateChildEvent(
        event: MatrixEvent,
        timelineSet: EventTimelineSet,
        targetEvent: MatrixEvent,
    ): Promise<void>;
    public aggregateChildEvent(
        event: MatrixEvent,
        timelineSet?: EventTimelineSet,
        targetEvent?: MatrixEvent,
    ): void | Promise<void> {
        const aggregation = this.aggregateChildEventInternal(event, timelineSet, targetEvent);
        if (targetEvent) return aggregation;

        void aggregation.catch((error) => logger.error("Failed to aggregate child event: ", error));
    }

    private aggregateChildEventInternal(
        event: MatrixEvent,
        timelineSet?: EventTimelineSet,
        targetEvent?: MatrixEvent,
    ): Promise<void> {
        if (event.isRedacted() || event.status === EventStatus.CANCELLED) {
            return Promise.resolve();
        }

        const relation = event.getRelation();
        if (!relation) return Promise.resolve();

        // If the event is currently encrypted, wait until it has been decrypted.
        if (event.isBeingDecrypted() || event.shouldAttemptDecryption()) {
            return new Promise<void>((resolve, reject) => {
                const onEventDecrypted = (): void => {
                    if (event.isDecryptionFailure()) {
                        // This could for example happen if the encryption keys are not yet available.
                        // The event may still be decrypted later. Register the listener again.
                        event.once(MatrixEventEvent.Decrypted, onEventDecrypted);
                        return;
                    }

                    void this.aggregateChildEventInternal(event, timelineSet, targetEvent).then(resolve, reject);
                };
                event.once(MatrixEventEvent.Decrypted, onEventDecrypted);
            });
        }

        const { event_id: relatesToEventId, rel_type: relationType } = relation;
        const eventType = event.getType();

        let relationsForEvent = this.relations.get(relatesToEventId!);
        if (!relationsForEvent) {
            relationsForEvent = new Map<RelationType | string, Map<EventType | string, Relations>>();
            this.relations.set(relatesToEventId!, relationsForEvent);
        }

        let relationsWithRelType = relationsForEvent.get(relationType!);
        if (!relationsWithRelType) {
            relationsWithRelType = new Map<EventType | string, Relations>();
            relationsForEvent.set(relationType!, relationsWithRelType);
        }

        let relationsWithEventType = relationsWithRelType.get(eventType);
        const isNewRelationCollection = !relationsWithEventType;
        let targetEventUpdate = Promise.resolve();
        if (!relationsWithEventType) {
            relationsWithEventType = new Relations(relationType!, eventType, this.client);
            relationsWithRelType.set(eventType, relationsWithEventType);
        }

        if (isNewRelationCollection || targetEvent) {
            const room = this.room ?? timelineSet?.room;
            const relatesToEvent =
                timelineSet?.findEventById(relatesToEventId!) ??
                room?.findEventById(relatesToEventId!) ??
                room?.getPendingEvent(relatesToEventId!) ??
                targetEvent;
            if (relatesToEvent) {
                targetEventUpdate = relationsWithEventType.setTargetEvent(relatesToEvent);
            }
        }

        const addEventUpdate = relationsWithEventType.addEvent(event);
        return Promise.all([targetEventUpdate, addEventUpdate]).then(() => undefined);
    }
}
