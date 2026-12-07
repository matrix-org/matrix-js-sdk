/*
Copyright 2026 The Matrix.org Foundation C.I.C.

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

import { type Mocked } from "vitest";
import { IDBFactory } from "fake-indexeddb";

import {
    createClient,
    EventStatus,
    IndexedDBStore,
    type IContent,
    type MatrixClient,
    MatrixEvent,
    MsgType,
    PendingEventOrdering,
    RelationType,
    Room,
} from "../../src/matrix";
import { type IStore } from "../../src/store";
import { type CryptoBackend } from "../../src/common-crypto/CryptoBackend";
import { flushPromises } from "../test-utils/flushPromises";

const userId = "@me:server";
const roomId = "!room:server";

/**
 * Tests that events relating to a local echo (e.g. an edit of a message which is still sending) are never sent with
 * the local echo's placeholder `~` id.
 *
 * @see https://github.com/element-hq/element-web/issues/31376
 */
describe("MatrixClient relations to local echoes", () => {
    let client: MatrixClient;
    let room: Room;
    let mockCrypto: Mocked<CryptoBackend>;
    let encrypted: boolean;

    /** The clear content of each event the "server" accepted, in order. */
    let received: IContent[];
    /** Overrides for the response to `/send` for an event, keyed by its (new) body. */
    let sendResponses: Record<string, () => Promise<Response>>;
    /** Overrides for encrypting an event, keyed by its (new) body. */
    let encryptOverrides: Record<string, () => Promise<void>>;

    const bodyOf = (content: IContent): string => content["m.new_content"]?.body ?? content.body;
    const receivedSummary = (): [string, string | undefined][] =>
        received.map((content) => [bodyOf(content), content["m.relates_to"]?.event_id]);

    function makeRoom(): Room {
        const newRoom = new Room(roomId, client, userId, { pendingEventOrdering: PendingEventOrdering.Detached });
        newRoom.hasEncryptionStateEvent = () => encrypted;
        client.store.storeRoom(newRoom);
        return newRoom;
    }

    async function send(body: string): Promise<MatrixEvent> {
        void client.sendMessage(roomId, { msgtype: MsgType.Text, body }).catch(() => {});
        await flush();
        return findPending(body);
    }

    async function sendEdit(target: MatrixEvent, body: string): Promise<MatrixEvent> {
        void client
            .sendMessage(roomId, {
                "msgtype": MsgType.Text,
                "body": ` * ${body}`,
                "m.new_content": { msgtype: MsgType.Text, body },
                "m.relates_to": { rel_type: RelationType.Replace, event_id: target.getId()! },
            })
            .catch(() => {});
        await flush();
        return findPending(body);
    }

    /** Find a pending event by its own body (rather than the body of any edit applied to it). */
    const findPending = (body: string): MatrixEvent =>
        room.getPendingEvents().find((ev) => bodyOf(ev.getClearContent() ?? ev.getWireContent()) === body)!;

    async function resend(event: MatrixEvent): Promise<void> {
        await client.resendEvent(event, room).catch(() => {});
        await flush();
    }

    async function flush(): Promise<void> {
        for (let i = 0; i < 5; i++) await flushPromises();
    }

    function setup(isEncrypted: boolean, store?: IStore): void {
        encrypted = isEncrypted;
        received = [];
        sendResponses = {};
        encryptOverrides = {};

        const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
            if (!url.toString().includes("/send/")) return new Response("{}", { status: 200 });
            const wireContent = JSON.parse(init!.body as string);
            const content: IContent = wireContent.ciphertext ? JSON.parse(wireContent.ciphertext) : wireContent;
            const body = bodyOf(content);
            if (sendResponses[body]) return sendResponses[body]();
            received.push(content);
            return new Response(JSON.stringify({ event_id: `$${body}` }), { status: 200 });
        });

        client = createClient({
            baseUrl: "https://server",
            userId,
            accessToken: "token",
            deviceId: "DEVICE",
            fetchFn: fetchFn as typeof fetch,
            store,
        });
        room = makeRoom();

        mockCrypto = {
            isEncryptionEnabledInRoom: vi.fn().mockImplementation(async () => encrypted),
            encryptEvent: vi.fn(async (event: MatrixEvent) => {
                await encryptOverrides[bodyOf(event.getWireContent())]?.();
                // A fake encryption which, like real encryption, captures the clear content at the time it is called
                event.makeEncrypted(
                    "m.room.encrypted",
                    { ciphertext: JSON.stringify(event.getWireContent()) },
                    "curve25519",
                    "ed25519",
                );
            }),
            stop: vi.fn(),
        } as unknown as Mocked<CryptoBackend>;
        client["cryptoBackend"] = mockCrypto;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        setup(true);
    });

    afterEach(() => {
        client.stopClient();
        vi.useRealTimers();
    });

    it("sends an edit of an event which is still encrypting with the event's remote id", async () => {
        const encryptA = Promise.withResolvers<void>();
        encryptOverrides["A"] = () => encryptA.promise;

        const eventA = await send("A");
        expect(eventA.status).toBe(EventStatus.ENCRYPTING);
        await sendEdit(eventA, "A2");

        encryptA.resolve();
        await flush();
        expect(receivedSummary()).toEqual([
            ["A", undefined],
            ["A2", "$A"],
        ]);
    });

    it("uses the remote id from the remote echo if it arrives before the send response", async () => {
        const sendA = Promise.withResolvers<Response>();
        sendResponses["A"] = () => sendA.promise;

        const eventA = await send("A");
        const edit = await sendEdit(eventA, "A2");
        expect(edit.status).toBe(EventStatus.QUEUED);

        const remoteEcho = new MatrixEvent({
            event_id: "$A",
            type: "m.room.message",
            room_id: roomId,
            sender: userId,
            content: { msgtype: MsgType.Text, body: "A" },
            unsigned: { transaction_id: eventA.getTxnId() },
        });
        await room.addLiveEvents([remoteEcho], { addToState: false });
        expect(edit.getRelation()?.event_id).toBe("$A");

        delete sendResponses["A"];
        sendA.resolve(new Response(JSON.stringify({ event_id: "$A" }), { status: 200 }));
        await flush();
        expect(receivedSummary()).toEqual([["A2", "$A"]]);
    });

    it("refuses to send an edit whose target has not been sent, and sends it once the target is", async () => {
        const encryptA = Promise.withResolvers<void>();
        encryptOverrides["A"] = () => encryptA.promise;

        const eventA = await send("A");
        const edit = await sendEdit(eventA, "A2");

        // not retried, so fails both A and the edit queued behind it
        encryptA.reject(new Error("unverified devices"));
        await flush();
        expect([eventA.status, edit.status]).toEqual([EventStatus.NOT_SENT, EventStatus.NOT_SENT]);
        delete encryptOverrides["A"];

        // resending the edit before its target fails rather than sending the placeholder id
        await resend(edit);
        expect(edit.status).toBe(EventStatus.NOT_SENT);
        expect(edit.error?.message).toContain("unsent local echo");
        expect(received).toEqual([]);

        await resend(eventA);
        await resend(edit);
        expect(receivedSummary()).toEqual([
            ["A", undefined],
            ["A2", "$A"],
        ]);
    });

    it("cancels a queued edit along with its target", async () => {
        const encryptA = Promise.withResolvers<void>();
        encryptOverrides["A"] = () => encryptA.promise;

        const eventA = await send("A");
        const edit = await sendEdit(eventA, "A2");
        const eventB = await send("B");
        expect(edit.status).toBe(EventStatus.QUEUED);

        client.cancelPendingEvent(eventA);
        expect(edit.status).toBe(EventStatus.CANCELLED);

        encryptA.resolve();
        await flush();
        // unrelated events queued behind them are still sent
        expect(eventB.getId()).toBe("$B");
        expect(receivedSummary()).toEqual([["B", undefined]]);
    });

    it("cancels a failed edit along with its target, as element-web's 'Cancel all' does", async () => {
        const encryptA = Promise.withResolvers<void>();
        encryptOverrides["A"] = () => encryptA.promise;

        const eventA = await send("A");
        const edit = await sendEdit(eventA, "A2");
        encryptA.reject(new Error("unverified devices"));
        await flush();

        const unsent = room.getPendingEvents().filter((ev) => ev.status === EventStatus.NOT_SENT);
        expect(unsent).toEqual([eventA, edit]);
        // the edit is cancelled with its target, so cancelling it again does nothing
        unsent.forEach((ev) => client.cancelPendingEvent(ev));
        expect(edit.status).toBe(EventStatus.CANCELLED);
        expect(room.getPendingEvents()).toEqual([]);
    });

    it("sends a restored edit with its target's remote id after a reload", async () => {
        setup(false);
        sendResponses["A"] = async () =>
            new Response(JSON.stringify({ errcode: "M_FORBIDDEN", error: "Forbidden" }), { status: 403 });

        const eventA = await send("A");
        await sendEdit(eventA, "A2");
        expect(room.getPendingEvents().map((ev) => ev.status)).toEqual([EventStatus.NOT_SENT, EventStatus.NOT_SENT]);

        // reload: a new room restores the pending events from the store, without any state from the old ones
        room = makeRoom();
        await flush();
        expect(room.getPendingEvents()).toHaveLength(2);

        delete sendResponses["A"];
        // as element-web's "Resend all" does
        await Promise.all(room.getPendingEvents().map((ev) => client.resendEvent(ev, room).catch(() => {})));
        await flush();
        expect(receivedSummary()).toEqual([
            ["A", undefined],
            ["A2", "$A"],
        ]);
    });

    it.each([
        ["with", new TextEncoder().encode("pickle key")],
        ["without", undefined],
    ])(
        "restores unsent events and edits of them after a reload in an encrypted room, %s a store key",
        async (_, key) => {
            const storage = new Map<string, string>();
            const localStorage = {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => storage.set(key, value),
                removeItem: (key: string) => storage.delete(key),
            } as unknown as Storage;
            const store = new IndexedDBStore({
                indexedDB: new IDBFactory(),
                localStorage,
                pendingEventsKey: key,
            });
            setup(true, store);

            // B and the edit are queued, so not yet encrypted, when A fails
            const sendA = Promise.withResolvers<Response>();
            sendResponses["A"] = () => sendA.promise;
            const eventA = await send("A");
            await send("B");
            await sendEdit(eventA, "A2");
            sendA.resolve(
                new Response(JSON.stringify({ errcode: "M_FORBIDDEN", error: "Forbidden" }), { status: 403 }),
            );
            await flush();
            expect(room.getPendingEvents().map((ev) => ev.status)).toEqual([
                EventStatus.NOT_SENT,
                EventStatus.NOT_SENT,
                EventStatus.NOT_SENT,
            ]);
            // the store only keeps the plaintext out of storage if it has a key to encrypt it with
            expect([...storage.values()].join().includes('"body"')).toBe(!key);
            // A was encrypted for the room before it failed, but is stored as it was before then
            expect((await store.getPendingEvents(roomId)).map((ev) => ev.type)).toEqual([
                "m.room.message",
                "m.room.message",
                "m.room.message",
            ]);

            // reload: a new room restores the pending events from the store
            room = makeRoom();
            await flush();
            expect(room.getPendingEvents()).toHaveLength(3);

            delete sendResponses["A"];
            await Promise.all(room.getPendingEvents().map((ev) => client.resendEvent(ev, room).catch(() => {})));
            await flush();
            expect(receivedSummary()).toEqual([
                ["A", undefined],
                ["B", undefined],
                ["A2", "$A"],
            ]);
        },
    );
});
