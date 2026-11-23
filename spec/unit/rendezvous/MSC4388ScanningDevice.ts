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

import {
    Curve25519PublicKey,
    type EstablishedHpkeChannel,
    HpkeSenderChannel,
    type UnidirectionalSenderChannel,
} from "@matrix-org/matrix-sdk-crypto-wasm";

import { encodeUnpaddedBase64 } from "../../../src/base64.ts";
import { MSC4388Version } from "../../../src/rendezvous/index.ts";
import { encodeStringAsBytes8 } from "../../../src/rendezvous/transports/MSC4388RendezvousSession.ts";
import { type MockMSC4388Server } from "./MockMSC4388Server.ts";

function aad(...parts: string[]): Uint8Array {
    return new Uint8Array(parts.flatMap((part) => Array.from(encodeStringAsBytes8(part))));
}

/**
 * Acts as the device which scans the QR code ("Device S"), writing directly to the mock server.
 */
export class ScanningDevice {
    public readonly publicKey: string;
    public readonly rendezvousId: string;
    public readonly baseUrl: string;
    private sequenceToken?: string;
    private unidirectionalChannel?: UnidirectionalSenderChannel;
    private channel?: EstablishedHpkeChannel;

    public constructor(
        private readonly server: MockMSC4388Server,
        code: Uint8Array,
        version: MSC4388Version,
    ) {
        let offset = PREFIX_LENGTH[version] + 2;
        this.publicKey = encodeUnpaddedBase64(code.slice(offset, offset + 32));
        offset += 32;
        const decoder = new TextDecoder();
        this.rendezvousId = decoder.decode(code.slice(offset + 1, offset + 1 + code[offset]));
        offset += 1 + code[offset];
        this.baseUrl = decoder.decode(code.slice(offset + 1, offset + 1 + code[offset]));
    }

    public sendLoginInitiate(
        plaintext = "MATRIX_QR_CODE_LOGIN_INITIATE",
        aadBaseUrl = this.baseUrl,
        aadRendezvousId = this.rendezvousId,
    ): void {
        const { sequenceToken } = this.server.read(this.rendezvousId);
        const { message, channel } = new HpkeSenderChannel().establishChannel(
            new Curve25519PublicKey(this.publicKey),
            plaintext,
            aad(aadBaseUrl, aadRendezvousId, sequenceToken),
        );
        this.unidirectionalChannel = channel;
        this.sequenceToken = this.server.write(this.rendezvousId, sequenceToken, message);
    }

    public receiveLoginOk(): void {
        const { data, sequenceToken } = this.server.read(this.rendezvousId);
        if (sequenceToken === this.sequenceToken) throw new Error("No new payload");
        const { channel, initialResponse } = this.unidirectionalChannel!.establishBidirectionalChannel(
            data,
            aad(this.baseUrl, this.rendezvousId, this.sequenceToken!),
        );
        if (initialResponse !== "MATRIX_QR_CODE_LOGIN_OK") throw new Error("Unexpected LoginOkMessage");
        this.channel = channel;
        this.sequenceToken = sequenceToken;
    }

    public get checkCode(): string {
        return String(this.channel!.checkCode.to_digit());
    }

    public secureSend(plaintext: string, aadSequenceToken = this.sequenceToken!): void {
        const ciphertext = this.channel!.seal(plaintext, aad(this.baseUrl, this.rendezvousId, aadSequenceToken));
        this.sequenceToken = this.server.write(this.rendezvousId, this.sequenceToken!, ciphertext);
    }

    public secureReceive(): string {
        const { data, sequenceToken } = this.server.read(this.rendezvousId);
        if (sequenceToken === this.sequenceToken) throw new Error("No new payload");
        const plaintext = this.channel!.open(data, aad(this.baseUrl, this.rendezvousId, this.sequenceToken!));
        this.sequenceToken = sequenceToken;
        return plaintext;
    }

    /** Write a payload that was not sealed by this device's channel. */
    public sendGarbage(): void {
        this.sequenceToken = this.server.write(this.rendezvousId, this.sequenceToken!, "garbage");
    }
}

const PREFIX_LENGTH: Record<MSC4388Version, number> = {
    [MSC4388Version.Stable]: "MATRIX".length,
    [MSC4388Version.Unstable]: "IO_ELEMENT_MSC4388".length,
};
