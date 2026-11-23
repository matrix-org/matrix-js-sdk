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

import { QrCodeData, QrCodeIntent } from "@matrix-org/matrix-sdk-crypto-wasm";

import { ClientPrefix, type IHttpOpts, type MatrixClient, MatrixHttpApi, TypedEventEmitter } from "../../../../src";
import { decodeBase64 } from "../../../../src/base64.ts";
import {
    ClientRendezvousFailureReason,
    MSC4108FailureReason,
    MSC4388RendezvousSession,
    MSC4388SecureChannel,
    MSC4388Version,
    RendezvousError,
} from "../../../../src/rendezvous";
import { encodeMSC4388QrCode } from "../../../../src/rendezvous/channels/MSC4388SecureChannel.ts";
import { MockMSC4388Server } from "../MockMSC4388Server.ts";
import { ScanningDevice } from "../MSC4388ScanningDevice.ts";

const baseUrl = "https://example.com";

function hex(input: string): Uint8Array {
    return Uint8Array.from(input.replace(/\s+/g, "").match(/../g)!, (byte) => parseInt(byte, 16));
}

describe("encodeMSC4388QrCode", () => {
    // the examples from MSC4388
    const publicKey = decodeBase64("2IZoarIZe3gOMAqdSiFHSAcA15KfOasxueUUNwJI7Ws");
    const rendezvousId = "e8da6355-550b-4a32-a193-1619d9830668";
    const exampleBaseUrl = "https://matrix-client.matrix.org";
    const body = `
        d8 86 68 6a b2 19 7b 78 0e 30 0a 9d 4a 21 47 48 07 00 d7 92 9f 39 ab 31 b9 e5 14 37 02 48 ed 6b
        24
        65 38 64 61 36 33 35 35 2D 35 35 30 62 2D 34 61 33 32 2D 61 31 39 33 2D 31 36 31 39 64 39 38 33 30 36 36 38
        20
        68 74 74 70 73 3A 2F 2F 6D 61 74 72 69 78 2D 63 6C 69 65 6E 74 2E 6d 61 74 72 69 78 2e 6f 72 67`;

    it.each([
        [MSC4388Version.Stable, QrCodeIntent.Login, `4D 41 54 52 49 58 03 00 ${body}`],
        [MSC4388Version.Stable, QrCodeIntent.Reciprocate, `4D 41 54 52 49 58 03 01 ${body}`],
        [
            MSC4388Version.Unstable,
            QrCodeIntent.Reciprocate,
            `49 4F 5F 45 4C 45 4D 45 4E 54 5F 4D 53 43 34 33 38 38 03 01 ${body}`,
        ],
    ])("should match the MSC4388 example for version %s and intent %s", (version, intent, expected) => {
        expect(encodeMSC4388QrCode(version, intent, publicKey, rendezvousId, exampleBaseUrl)).toEqual(hex(expected));
    });

    it("should be parseable by the crypto library", () => {
        const code = encodeMSC4388QrCode(
            MSC4388Version.Unstable,
            QrCodeIntent.Login,
            publicKey,
            rendezvousId,
            exampleBaseUrl,
        );
        const parsed = QrCodeData.fromBytes(code);
        expect(parsed.publicKey.toBase64()).toBe("2IZoarIZe3gOMAqdSiFHSAcA15KfOasxueUUNwJI7Ws");
        expect(parsed.mode).toBe(QrCodeIntent.Login);
        expect(parsed.intentData.msc4388?.rendezvousId).toBe(rendezvousId);
    });

    it("should reject values that are too long to encode", () => {
        expect(() =>
            encodeMSC4388QrCode(MSC4388Version.Stable, QrCodeIntent.Login, publicKey, "a".repeat(256), baseUrl),
        ).toThrow();
        expect(() =>
            encodeMSC4388QrCode(MSC4388Version.Stable, QrCodeIntent.Login, new Uint8Array(31), rendezvousId, baseUrl),
        ).toThrow();
    });
});

describe("MSC4388SecureChannel", () => {
    function makeClient(): MatrixClient {
        const client = { baseUrl } as unknown as MatrixClient;
        client.http = new MatrixHttpApi<IHttpOpts & { onlyData: true }>(new TypedEventEmitter(), {
            baseUrl,
            prefix: ClientPrefix.V3,
            onlyData: true,
        });
        return client;
    }

    async function setUp(version = MSC4388Version.Stable, intent = QrCodeIntent.Reciprocate) {
        const server = new MockMSC4388Server(baseUrl);
        const onFailure = vi.fn();
        const session = new MSC4388RendezvousSession({ client: makeClient(), version, onFailure });
        const channel = new MSC4388SecureChannel(session, intent);
        await session.send("");
        const code = await channel.generateCode();
        const scanner = new ScanningDevice(server, code, version);
        return { server, session, channel, code, scanner, onFailure };
    }

    async function connect(version = MSC4388Version.Stable, intent = QrCodeIntent.Reciprocate) {
        const setup = await setUp(version, intent);
        setup.scanner.sendLoginInitiate();
        await setup.channel.connect();
        setup.scanner.receiveLoginOk();
        return setup;
    }

    it.each([
        [MSC4388Version.Stable, "MATRIX"],
        [MSC4388Version.Unstable, "IO_ELEMENT_MSC4388"],
    ])("should generate a QR code with the %s prefix", async (version, prefix) => {
        const { code, scanner } = await setUp(version, QrCodeIntent.Login);
        expect(new TextDecoder().decode(code.slice(0, prefix.length))).toBe(prefix);
        expect(code[prefix.length]).toBe(0x03);
        expect(code[prefix.length + 1]).toBe(QrCodeIntent.Login);
        expect(scanner.rendezvousId).toBe("session1");
    });

    it("should encode the base URL exactly as given", async () => {
        const { scanner } = await setUp();
        expect(scanner.baseUrl).toBe("https://example.com");
    });

    it("should return the same QR code each time", async () => {
        const { channel, code } = await setUp();
        await expect(channel.generateCode()).resolves.toBe(code);
    });

    it.each([MSC4388Version.Stable, MSC4388Version.Unstable])(
        "should establish a secure channel using the %s version",
        async (version) => {
            const { channel, scanner } = await connect(version);
            expect(channel.getCheckCode()).toMatch(/^[1-9][0-9]$/);
            expect(channel.getCheckCode()).toBe(scanner.checkCode);
        },
    );

    it("should not send until the check code has been verified", async () => {
        const { channel, scanner } = await connect();
        await expect(channel.secureSend("too early")).rejects.toThrow("check code");

        const wrongCode = scanner.checkCode === "10" ? "11" : "10";
        expect(channel.verifyCheckCode(wrongCode)).toBe(false);
        await expect(channel.secureSend("too early")).rejects.toThrow("check code");

        expect(channel.verifyCheckCode(scanner.checkCode)).toBe(true);
        expect(channel.verifyCheckCode(scanner.checkCode)).toBe(true);

        // this is the second write in a row by this device, after LoginOkMessage
        await channel.secureSend("first payload");
        expect(scanner.secureReceive()).toBe("first payload");

        scanner.secureSend("reply");
        await expect(channel.secureReceive()).resolves.toBe("reply");

        await channel.secureSend("another payload");
        expect(scanner.secureReceive()).toBe("another payload");
    });

    it("should receive before the check code has been verified", async () => {
        const { channel, scanner } = await connect(MSC4388Version.Stable, QrCodeIntent.Login);
        scanner.secureSend("protocols");
        await expect(channel.secureReceive()).resolves.toBe("protocols");
    });

    it.each([
        ["a different base URL", ["MATRIX_QR_CODE_LOGIN_INITIATE", "https://example.com/"]],
        ["a different rendezvous ID", ["MATRIX_QR_CODE_LOGIN_INITIATE", baseUrl, "session2"]],
        ["an unexpected message", ["MATRIX_QR_CODE_LOGIN_INITIATE_BUT_DIFFERENT"]],
    ] as const)("should fail closed on a LoginInitiateMessage with %s", async (_, args) => {
        const { server, channel, scanner, onFailure } = await setUp();
        scanner.sendLoginInitiate(...args);
        const error = await channel.connect().catch((e) => e);
        expect(error).toBeInstanceOf(RendezvousError);
        expect(error.code).toBe(ClientRendezvousFailureReason.InsecureChannelDetected);
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.InsecureChannelDetected);
        expect(server.sessions.has("session1")).toBe(false);
        expect(channel.getCheckCode()).toBeUndefined();
        expect(channel.cancelled).toBe(true);
    });

    it("should fail closed on a payload that does not open", async () => {
        const { server, channel, scanner, onFailure } = await connect();
        scanner.sendGarbage();
        await expect(channel.secureReceive()).rejects.toMatchObject({
            code: ClientRendezvousFailureReason.InsecureChannelDetected,
        });
        expect(onFailure).toHaveBeenCalledExactlyOnceWith(ClientRendezvousFailureReason.InsecureChannelDetected);
        expect(server.sessions.has("session1")).toBe(false);
        expect(channel.getCheckCode()).toBeUndefined();
    });

    it("should fail closed on a payload bound to a different sequence token", async () => {
        const { channel, scanner } = await connect();
        scanner.secureSend("replayed", "1");
        await expect(channel.secureReceive()).rejects.toMatchObject({
            code: ClientRendezvousFailureReason.InsecureChannelDetected,
        });
    });

    it("should only allow one attempt to connect", async () => {
        const { channel, scanner } = await setUp();
        scanner.sendLoginInitiate("wrong");
        await expect(channel.connect()).rejects.toThrow(RendezvousError);
        await expect(channel.connect()).rejects.toThrow("Channel closed");
    });

    it("should not allow connecting twice", async () => {
        const { channel, scanner } = await setUp();
        scanner.sendLoginInitiate();
        await channel.connect();
        await expect(channel.connect()).rejects.toThrow("already been connected");
    });

    it("should require the QR code to be generated before connecting", async () => {
        new MockMSC4388Server(baseUrl);
        const session = new MSC4388RendezvousSession({ client: makeClient(), version: MSC4388Version.Stable });
        const channel = new MSC4388SecureChannel(session, QrCodeIntent.Reciprocate);
        await expect(channel.generateCode()).rejects.toThrow("not been created");
        await session.send("");
        await expect(channel.connect()).rejects.toThrow("QR code has not been generated");
    });

    it("should require the channel to be connected before using it", async () => {
        const { channel } = await setUp();
        expect(() => channel.verifyCheckCode("12")).toThrow("not connected");
        await expect(channel.secureSend("payload")).rejects.toThrow("not connected");
        await expect(channel.secureReceive()).rejects.toThrow("not connected");
    });

    it("should cancel if the rendezvous session fails while connecting", async () => {
        const { server, channel, onFailure } = await setUp();
        server.sessions.delete("session1");
        await expect(channel.connect()).rejects.toMatchObject({ code: ClientRendezvousFailureReason.Unknown });
        expect(onFailure).toHaveBeenCalledOnce();
        expect(channel.cancelled).toBe(true);
    });

    it("should discard keys and delete the session when cancelled", async () => {
        const { server, channel, onFailure } = await connect();
        const listener = vi.fn();
        channel.onFailure = listener;
        expect(channel.onFailure).toBe(listener);
        await channel.cancel(MSC4108FailureReason.UserCancelled);
        expect(listener).toHaveBeenCalledExactlyOnceWith(MSC4108FailureReason.UserCancelled);
        expect(onFailure).not.toHaveBeenCalled();
        expect(channel.getCheckCode()).toBeUndefined();
        expect(server.sessions.has("session1")).toBe(false);
        await expect(channel.secureReceive()).rejects.toThrow("not connected");
    });

    it("should discard keys but not delete the session when closed", async () => {
        const { server, channel, onFailure } = await connect();
        await channel.close();
        expect(onFailure).not.toHaveBeenCalled();
        expect(channel.getCheckCode()).toBeUndefined();
        expect(server.sessions.has("session1")).toBe(true);
    });
});
