/*
Copyright 2026 Element Creations Ltd.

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

import { ClientPrefix, type IHttpOpts, type MatrixClient, MatrixHttpApi, TypedEventEmitter } from "../../../src";
import {
    ClientRendezvousFailureReason,
    discoverMSC4388Version,
    MSC4108FailureReason,
    MSC4388RendezvousSession,
    MSC4388Version,
    RendezvousError,
} from "../../../src/rendezvous";
import { encodeStringAsBytes8 } from "../../../src/rendezvous/transports/MSC4388RendezvousSession.ts";
import { MockMSC4388Server } from "./MockMSC4388Server.ts";

const baseUrl = "https://example.com";

function makeClient(accessToken?: string): MatrixClient {
    const client = { baseUrl } as unknown as MatrixClient;
    client.http = new MatrixHttpApi<IHttpOpts & { onlyData: true }>(new TypedEventEmitter(), {
        baseUrl,
        prefix: ClientPrefix.V3,
        onlyData: true,
        accessToken,
    });
    return client;
}

function aad(...parts: string[]): Uint8Array {
    return new Uint8Array(parts.flatMap((part) => Array.from(encodeStringAsBytes8(part))));
}

describe("discoverMSC4388Version", () => {
    it("should prefer the stable API", async () => {
        const server = new MockMSC4388Server(baseUrl);
        await expect(discoverMSC4388Version(makeClient())).resolves.toBe(MSC4388Version.Stable);
        expect(server.requests.map((r) => r.path)).toEqual(["/_matrix/client/v1/rendezvous"]);
    });

    it("should fall back to the unstable API", async () => {
        new MockMSC4388Server(baseUrl, [MSC4388Version.Unstable]);
        await expect(discoverMSC4388Version(makeClient())).resolves.toBe(MSC4388Version.Unstable);
    });

    it("should fall back to the unstable API if the stable one fails", async () => {
        const server = new MockMSC4388Server(baseUrl);
        server.injectedResponses.push({ status: 500, body: { errcode: "M_UNKNOWN" } });
        await expect(discoverMSC4388Version(makeClient())).resolves.toBe(MSC4388Version.Unstable);
    });

    it("should return undefined if the API is not available", async () => {
        new MockMSC4388Server(baseUrl, []);
        await expect(discoverMSC4388Version(makeClient())).resolves.toBeUndefined();
    });

    it("should return undefined if the client is not permitted to create a session", async () => {
        new MockMSC4388Server(baseUrl, undefined, false);
        await expect(discoverMSC4388Version(makeClient())).resolves.toBeUndefined();
    });

    it("should send the access token if the client has one", async () => {
        const server = new MockMSC4388Server(baseUrl);
        await discoverMSC4388Version(makeClient("token"));
        expect(server.requests[0].authorization).toBe("Bearer token");
    });
});

describe("MSC4388RendezvousSession", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    async function createSession(
        version = MSC4388Version.Stable,
        accessToken?: string,
    ): Promise<{ server: MockMSC4388Server; session: MSC4388RendezvousSession; onFailure: ReturnType<typeof vi.fn> }> {
        const server = new MockMSC4388Server(baseUrl);
        const onFailure = vi.fn();
        const session = new MSC4388RendezvousSession({ client: makeClient(accessToken), version, onFailure });
        await session.send("");
        return { server, session, onFailure };
    }

    it.each([
        [MSC4388Version.Stable, "/_matrix/client/v1/rendezvous"],
        [MSC4388Version.Unstable, "/_matrix/client/unstable/io.element.msc4388/rendezvous"],
    ])("should create a session using the %s API", async (version, path) => {
        const { server, session } = await createSession(version);
        expect(session.ready).toBe(true);
        expect(session.id).toBe("session1");
        expect(session.version).toBe(version);
        expect(server.requests).toEqual([{ method: "POST", path, body: { data: "" }, authorization: undefined }]);
    });

    it("should only send the access token when creating the session", async () => {
        const { server, session } = await createSession(MSC4388Version.Stable, "token");
        server.write("session1", "1", "hello");
        await session.receive();
        await session.send("reply");
        expect(server.requests.map((r) => [r.method, r.authorization])).toEqual([
            ["POST", "Bearer token"],
            ["GET", undefined],
            ["PUT", undefined],
        ]);
    });

    it("should retry creating the session after a transient failure", async () => {
        vi.useFakeTimers();
        const server = new MockMSC4388Server(baseUrl);
        server.injectedResponses.push({ status: 503, body: { errcode: "M_UNKNOWN" } });
        const session = new MSC4388RendezvousSession({ client: makeClient(), version: MSC4388Version.Stable });
        const promise = session.send("");
        await vi.advanceTimersByTimeAsync(1000);
        await promise;
        expect(session.id).toBe("session1");
        expect(server.requests).toHaveLength(2);
    });

    it("should give up creating the session after repeated failures", async () => {
        vi.useFakeTimers();
        const server = new MockMSC4388Server(baseUrl);
        for (let i = 0; i < 3; i++) {
            server.injectedResponses.push({ status: 503, body: { errcode: "M_UNKNOWN" } });
        }
        const session = new MSC4388RendezvousSession({ client: makeClient(), version: MSC4388Version.Stable });
        const promise = session.send("");
        const error = promise.catch((e) => e);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await error).toMatchObject({ httpStatus: 503 });
        expect(session.ready).toBe(false);
    });

    it("should not retry creating the session if the server refuses", async () => {
        const server = new MockMSC4388Server(baseUrl);
        server.injectedResponses.push({ status: 403, body: { errcode: "M_FORBIDDEN" } });
        const session = new MSC4388RendezvousSession({ client: makeClient(), version: MSC4388Version.Stable });
        await expect(session.send("")).rejects.toMatchObject({ httpStatus: 403 });
        expect(server.requests).toHaveLength(1);
    });

    it("should reject an invalid response when creating the session", async () => {
        const server = new MockMSC4388Server(baseUrl);
        server.injectedResponses.push({ status: 200, body: { id: "abc", sequence_token: "1" } });
        const session = new MSC4388RendezvousSession({ client: makeClient(), version: MSC4388Version.Stable });
        await expect(session.send("")).rejects.toThrow(RendezvousError);
        expect(session.ready).toBe(false);
    });

    it("should write with the sequence token of the payload being replaced", async () => {
        const { server, session } = await createSession();
        const token = server.write("session1", "1", "from other device");
        await expect(session.receive()).resolves.toBe("from other device");
        await session.send("reply");
        expect(server.read("session1").data).toBe("reply");
        expect(server.sessionRequests.at(-1)!.body).toEqual({ sequence_token: token, data: "reply" });
    });

    it("should use a new random transaction ID for each write", async () => {
        const { server, session } = await createSession();
        await session.send("one");
        await session.send("two");
        const txnIds = server.sessionRequests.filter((r) => r.method === "PUT").map((r) => r.path.split("/").at(-1)!);
        expect(txnIds).toHaveLength(2);
        expect(txnIds[0]).not.toBe(txnIds[1]);
        for (const txnId of txnIds) {
            expect(txnId).toMatch(/^[A-Za-z0-9]{22}$/);
        }
    });

    it.each([
        ["rate limited", { status: 429, body: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 500 } }],
        ["server error", { status: 502, body: { errcode: "M_UNKNOWN" } }],
    ])("should retry a write with the same transaction ID when %s", async (_, response) => {
        vi.useFakeTimers();
        const { server, session } = await createSession();
        server.injectedResponses.push(response);
        const promise = session.send("payload");
        await vi.advanceTimersByTimeAsync(1000);
        await promise;
        const puts = server.sessionRequests.filter((r) => r.method === "PUT");
        expect(puts).toHaveLength(2);
        expect(puts[1]).toEqual(puts[0]);
        expect(server.read("session1").data).toBe("payload");
    });

    it("should not apply a write twice when retrying after the response was lost", async () => {
        vi.useFakeTimers();
        const { server, session } = await createSession();
        server.dropResponses = 1;
        const promise = session.send("payload");
        await vi.advanceTimersByTimeAsync(1000);
        await promise;
        const puts = server.sessionRequests.filter((r) => r.method === "PUT");
        expect(puts).toHaveLength(2);
        expect(puts[1]).toEqual(puts[0]);
        // the server returned the recorded sequence token rather than applying the payload again
        expect(server.read("session1")).toEqual({ data: "payload", sequenceToken: "2" });
        expect(session.getAdditionalAuthenticationDataForSend()).toEqual(aad(baseUrl, "session1", "2"));
    });

    it.each([MSC4388Version.Stable, MSC4388Version.Unstable])(
        "should fail closed on a concurrent write using the %s API",
        async (version) => {
            const { server, session, onFailure } = await createSession(version);
            // the other device writes, but we haven't read it yet
            server.write("session1", "1", "unseen");
            await expect(session.send("payload")).rejects.toMatchObject({
                code: ClientRendezvousFailureReason.InsecureChannelDetected,
            });
            expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.InsecureChannelDetected);
            expect(session.cancelled).toBe(true);
            expect(server.sessions.has("session1")).toBe(false);
        },
    );

    it("should fail when writing to a session that no longer exists", async () => {
        const { server, session, onFailure } = await createSession();
        server.sessions.delete("session1");
        await expect(session.send("payload")).rejects.toMatchObject({ code: ClientRendezvousFailureReason.Unknown });
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.Unknown);
    });

    it("should not return our own payload when receiving", async () => {
        vi.useFakeTimers();
        const { server, session } = await createSession();
        await session.send("mine");
        const promise = session.receive();
        await vi.advanceTimersByTimeAsync(2500);
        const pollsBefore = server.sessionRequests.filter((r) => r.method === "GET").length;
        expect(pollsBefore).toBe(3);
        server.write("session1", server.read("session1").sequenceToken, "theirs");
        await vi.advanceTimersByTimeAsync(1000);
        await expect(promise).resolves.toBe("theirs");
    });

    it("should keep polling through transient errors", async () => {
        vi.useFakeTimers();
        const { server, session } = await createSession();
        server.write("session1", "1", "theirs");
        server.injectedResponses.push(
            { status: 429, body: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 2000 } },
            { status: 500, body: { errcode: "M_UNKNOWN" } },
        );
        const promise = session.receive();
        await vi.advanceTimersByTimeAsync(3000);
        await expect(promise).resolves.toBe("theirs");
    });

    it("should fail when receiving from a session that no longer exists", async () => {
        const { server, session, onFailure } = await createSession();
        server.sessions.delete("session1");
        await expect(session.receive()).rejects.toMatchObject({ code: ClientRendezvousFailureReason.Unknown });
        expect(onFailure).toHaveBeenCalledOnce();
    });

    it("should fail when receiving an invalid response", async () => {
        const { server, session } = await createSession();
        server.injectedResponses.push({ status: 200, body: { sequence_token: "5" } });
        await expect(session.receive()).rejects.toThrow(RendezvousError);
        expect(session.cancelled).toBe(true);
    });

    it("should fail on an unexpected error when receiving", async () => {
        const { server, session } = await createSession();
        server.injectedResponses.push({ status: 403, body: { errcode: "M_FORBIDDEN" } });
        await expect(session.receive()).rejects.toThrow(RendezvousError);
        expect(session.cancelled).toBe(true);
    });

    it("should bind additional authentication data to the base URL, session ID and replaced sequence token", async () => {
        const { server, session } = await createSession();
        expect(session.getAdditionalAuthenticationDataForSend()).toEqual(aad(baseUrl, "session1", "1"));
        expect(() => session.getAdditionalAuthenticationDataForReceive()).toThrow();

        server.write("session1", "1", "theirs");
        await session.receive();
        expect(session.getAdditionalAuthenticationDataForReceive()).toEqual(aad(baseUrl, "session1", "1"));
        expect(session.getAdditionalAuthenticationDataForSend()).toEqual(aad(baseUrl, "session1", "2"));

        await session.send("mine");
        // sending twice in a row binds the second payload to the token returned for the first
        expect(session.getAdditionalAuthenticationDataForSend()).toEqual(aad(baseUrl, "session1", "3"));
    });

    it("should expire the session without deleting it", async () => {
        vi.useFakeTimers();
        const server = new MockMSC4388Server(baseUrl);
        server.expiresInMs = 3000;
        const onFailure = vi.fn();
        const session = new MSC4388RendezvousSession({
            client: makeClient(),
            version: MSC4388Version.Stable,
            onFailure,
        });
        await session.send("");
        const promise = session.receive();
        const error = promise.catch((e) => e);
        await vi.advanceTimersByTimeAsync(server.expiresInMs);
        expect(await error).toMatchObject({ code: ClientRendezvousFailureReason.Expired });
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.Expired);
        expect(server.sessionRequests.some((r) => r.method === "DELETE")).toBe(false);
    });

    it("should not let the server postpone the expiry", async () => {
        vi.useFakeTimers();
        const server = new MockMSC4388Server(baseUrl);
        server.expiresInMs = 3000;
        const onFailure = vi.fn();
        const session = new MSC4388RendezvousSession({
            client: makeClient(),
            version: MSC4388Version.Stable,
            onFailure,
        });
        await session.send("");
        // every poll claims that the full expiry time remains
        for (let i = 0; i < 5; i++) {
            server.injectedResponses.push({
                status: 200,
                body: { data: "", sequence_token: "1", expires_in_ms: 3000 },
            });
        }
        const error = session.receive().catch((e) => e);
        await vi.advanceTimersByTimeAsync(3000);
        expect(await error).toMatchObject({ code: ClientRendezvousFailureReason.Expired });
    });

    it("should report a session that disappears after its expiry time as expired", async () => {
        vi.useFakeTimers();
        const { server, session, onFailure } = await createSession();
        server.sessions.delete("session1");
        // the expiry timer hasn't fired yet, but the expiry time has passed
        vi.setSystemTime(Date.now() + server.expiresInMs);
        await expect(session.receive()).rejects.toMatchObject({ code: ClientRendezvousFailureReason.Expired });
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.Expired);
    });

    it("should delete the session and abort a pending receive when cancelled", async () => {
        vi.useFakeTimers();
        const { server, session, onFailure } = await createSession();
        const promise = session.receive();
        const error = promise.catch((e) => e);
        await vi.advanceTimersByTimeAsync(500);
        await session.cancel(MSC4108FailureReason.UserCancelled);
        expect(await error).toMatchObject({ code: MSC4108FailureReason.UserCancelled });
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(MSC4108FailureReason.UserCancelled);
        expect(server.sessions.has("session1")).toBe(false);

        // subsequent operations and cancellations are rejected or ignored
        await session.cancel(ClientRendezvousFailureReason.Unknown);
        expect(onFailure).toHaveBeenCalledOnce();
        await expect(session.send("payload")).rejects.toMatchObject({ code: MSC4108FailureReason.UserCancelled });
    });

    it("should not delete the session when closed", async () => {
        const { server, session, onFailure } = await createSession();
        await session.close();
        expect(server.sessions.has("session1")).toBe(true);
        expect(onFailure).not.toHaveBeenCalled();
        expect(session.ready).toBe(false);
        await expect(session.send("payload")).rejects.toThrow("Rendezvous session closed");
    });
});
