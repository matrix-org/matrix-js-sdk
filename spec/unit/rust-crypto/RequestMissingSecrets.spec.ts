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

import * as RustSdkCryptoJs from "@matrix-org/matrix-sdk-crypto-wasm";
import { type Mocked } from "vitest";

import { type OutgoingRequestProcessor } from "../../../src/rust-crypto/OutgoingRequestProcessor";
import { OutgoingRequestsManager, type SecretRequestOutcome } from "../../../src/rust-crypto/OutgoingRequestsManager";
import { logger } from "../../../src/logger";

describe("OutgoingRequestsManager secret request outcome reporting", () => {
    let manager: OutgoingRequestsManager;
    let processor: Mocked<OutgoingRequestProcessor>;
    let olmMachine: Mocked<RustSdkCryptoJs.OlmMachine>;

    beforeEach(() => {
        olmMachine = {
            outgoingRequests: vi.fn(),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        processor = {
            makeOutgoingRequest: vi.fn(),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        manager = new OutgoingRequestsManager(logger, olmMachine, processor);
    });

    it("emits ok:true only for m.secret.request after makeOutgoingRequest completes", async () => {
        const secretReq = new RustSdkCryptoJs.ToDeviceRequest("req-secret-1", "m.secret.request", "txn-1", "{}");
        const otherReq = new RustSdkCryptoJs.ToDeviceRequest("req-other-1", "m.room_key", "txn-2", "{}");
        olmMachine.outgoingRequests.mockResolvedValueOnce([otherReq, secretReq]).mockResolvedValueOnce([]);
        processor.makeOutgoingRequest.mockResolvedValue(undefined);

        const outcomes: SecretRequestOutcome[] = [];
        const unsubscribe = manager.observeSecretRequests((o) => outcomes.push(o));
        await manager.doProcessOutgoingRequests();
        unsubscribe();

        expect(outcomes).toEqual([{ requestId: "req-secret-1", ok: true }]);
    });

    it("emits ok:false when sendToDevice or markRequestAsSent throws, while keeping background loop alive", async () => {
        const secretReq = new RustSdkCryptoJs.ToDeviceRequest("req-secret-fail", "m.secret.request", "txn-fail", "{}");
        const failure = new Error("sendToDevice HTTP 503");
        olmMachine.outgoingRequests.mockResolvedValueOnce([secretReq]);
        processor.makeOutgoingRequest.mockRejectedValueOnce(failure);

        const outcomes: SecretRequestOutcome[] = [];
        const unsubscribe = manager.observeSecretRequests((o) => outcomes.push(o));
        await manager.doProcessOutgoingRequests();
        unsubscribe();

        expect(outcomes).toEqual([{ requestId: "req-secret-fail", ok: false, error: failure }]);
    });

    it("tracks multiple concurrent m.secret.request items independently", async () => {
        const req1 = new RustSdkCryptoJs.ToDeviceRequest("req-1", "m.secret.request", "txn-1", "{}");
        const req2 = new RustSdkCryptoJs.ToDeviceRequest("req-2", "m.secret.request", "txn-2", "{}");
        const err2 = new Error("markRequestAsSent failed");
        olmMachine.outgoingRequests.mockResolvedValueOnce([req1, req2]).mockResolvedValueOnce([]);
        processor.makeOutgoingRequest
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(err2);

        const outcomes: SecretRequestOutcome[] = [];
        const unsubscribe = manager.observeSecretRequests((o) => outcomes.push(o));
        await manager.doProcessOutgoingRequests();
        unsubscribe();

        expect(outcomes).toEqual([
            { requestId: "req-1", ok: true },
            { requestId: "req-2", ok: false, error: err2 },
        ]);
    });
});
