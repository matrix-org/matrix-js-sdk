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

import { MarkRequestAsSentError, type OutgoingRequestProcessor } from "../../../src/rust-crypto/OutgoingRequestProcessor";
import { OutgoingRequestsManager, type SecretRequestOutcome } from "../../../src/rust-crypto/OutgoingRequestsManager";
import { RustCrypto } from "../../../src/rust-crypto/rust-crypto";
import { type RequestMissingSecretsResult } from "../../../src/crypto-api";
import { logger } from "../../../src/logger";

function makeRustCryptoHarness({
    olmMachine,
    processor,
}: {
    olmMachine: Mocked<RustSdkCryptoJs.OlmMachine>;
    processor: Mocked<OutgoingRequestProcessor>;
}) {
    const manager = new OutgoingRequestsManager(logger, olmMachine, processor);
    const crypto = Object.create(RustCrypto.prototype) as RustCrypto;
    Object.assign(crypto, {
        logger,
        olmMachine,
        outgoingRequestsManager: manager,
        requestMissingSecretsLock: Promise.resolve(),
        getOlmMachineOrThrow: () => olmMachine,
    });
    return { crypto, manager };
}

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

    it("distinguishes transmission failure from local markRequestAsSent acknowledgement failure", async () => {
        const httpFailReq = new RustSdkCryptoJs.ToDeviceRequest("req-http-fail", "m.secret.request", "txn-1", "{}");
        const ackFailReq = new RustSdkCryptoJs.ToDeviceRequest("req-ack-fail", "m.secret.request", "txn-2", "{}");
        const httpErr = new Error("sendToDevice HTTP 503");
        const ackErr = new MarkRequestAsSentError(new Error("IndexedDB quota exceeded"));
        olmMachine.outgoingRequests.mockResolvedValueOnce([httpFailReq, ackFailReq]).mockResolvedValueOnce([]);
        processor.makeOutgoingRequest
            .mockRejectedValueOnce(httpErr)
            .mockRejectedValueOnce(ackErr);

        const outcomes: SecretRequestOutcome[] = [];
        const unsubscribe = manager.observeSecretRequests((o) => outcomes.push(o));
        await manager.doProcessOutgoingRequests();
        unsubscribe();

        expect(outcomes).toEqual([
            { requestId: "req-http-fail", ok: false, stage: "transmission", error: httpErr },
            { requestId: "req-ack-fail", ok: false, stage: "acknowledgement", error: ackErr },
        ]);
    });
});

describe("RustCrypto.requestMissingSecretsIfNeeded", () => {
    it("returns no_missing_secrets and removes observer when WASM generates nothing", async () => {
        const olmMachine = {
            outgoingRequests: vi.fn().mockResolvedValue([]),
            requestMissingSecretsIfNeeded: vi.fn().mockResolvedValue(false),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;
        const processor = {
            makeOutgoingRequest: vi.fn(),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto, manager } = makeRustCryptoHarness({ olmMachine, processor });
        const result: RequestMissingSecretsResult = await crypto.requestMissingSecretsIfNeeded();

        expect(result).toEqual({ status: "no_missing_secrets" });
        expect(processor.makeOutgoingRequest).not.toHaveBeenCalled();
        expect((manager as unknown as { secretRequestObservers: Set<unknown> }).secretRequestObservers.size).toBe(0);
    });

    it("returns transmitted when HTTP sendToDevice and markRequestAsSent succeed, excluding pre-existing/unrelated requests", async () => {
        const preExisting = new RustSdkCryptoJs.ToDeviceRequest("req-pre", "m.secret.request", "txn-pre", "{}");
        const unrelated = new RustSdkCryptoJs.ToDeviceRequest("req-room", "m.room_key", "txn-room", "{}");
        const newSecret = new RustSdkCryptoJs.ToDeviceRequest("req-new", "m.secret.request", "txn-new", "{}");

        let queue = [preExisting, unrelated];
        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                queue = [preExisting, unrelated, newSecret];
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async (req: RustSdkCryptoJs.OutgoingRequest) => {
                queue = queue.filter((q) => q.id !== req.id);
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto, manager } = makeRustCryptoHarness({ olmMachine, processor });
        const result = await crypto.requestMissingSecretsIfNeeded();

        expect(result).toEqual({
            status: "transmitted",
            requestCount: 1,
            transmittedCount: 1,
            failedCount: 0,
            acknowledgementFailedCount: 0,
            pendingCount: 0,
        });
        expect((manager as unknown as { secretRequestObservers: Set<unknown> }).secretRequestObservers.size).toBe(0);
    });

    it("returns failed on HTTP transmission failure and allows retry on subsequent sync", async () => {
        const req = new RustSdkCryptoJs.ToDeviceRequest("req-retry", "m.secret.request", "txn-retry", "{}");
        let queue: RustSdkCryptoJs.OutgoingRequest[] = [];
        let attempts = 0;

        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                queue = [req];
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async (r: RustSdkCryptoJs.OutgoingRequest) => {
                attempts += 1;
                if (attempts === 1) throw new Error("HTTP 503");
                queue = queue.filter((q) => q.id !== r.id);
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto, manager } = makeRustCryptoHarness({ olmMachine, processor });
        const first = await crypto.requestMissingSecretsIfNeeded();
        expect(first).toEqual({
            status: "failed",
            requestCount: 1,
            transmittedCount: 0,
            failedCount: 1,
            acknowledgementFailedCount: 0,
            pendingCount: 0,
            error: "HTTP 503",
        });
        expect(queue).toHaveLength(1);
        expect((manager as unknown as { secretRequestObservers: Set<unknown> }).secretRequestObservers.size).toBe(0);

        // Subsequent sync retries and succeeds.
        await manager.doProcessOutgoingRequests();
        expect(attempts).toBe(2);
        expect(queue).toHaveLength(0);
    });

    it("returns acknowledgement_failed when HTTP succeeds but markRequestAsSent fails", async () => {
        const req = new RustSdkCryptoJs.ToDeviceRequest("req-ack", "m.secret.request", "txn-ack", "{}");
        let queue: RustSdkCryptoJs.OutgoingRequest[] = [];

        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                queue = [req];
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async () => {
                throw new MarkRequestAsSentError(new Error("store write failed"));
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto } = makeRustCryptoHarness({ olmMachine, processor });
        const result = await crypto.requestMissingSecretsIfNeeded();

        expect(result).toEqual({
            status: "acknowledgement_failed",
            requestCount: 1,
            transmittedCount: 0,
            failedCount: 0,
            acknowledgementFailedCount: 1,
            pendingCount: 0,
            error: "store write failed",
        });
    });

    it("returns partial with exact counts for mixed outcomes across multiple requests", async () => {
        const reqOk = new RustSdkCryptoJs.ToDeviceRequest("req-ok", "m.secret.request", "txn-1", "{}");
        const reqHttpFail = new RustSdkCryptoJs.ToDeviceRequest("req-http", "m.secret.request", "txn-2", "{}");
        const reqAckFail = new RustSdkCryptoJs.ToDeviceRequest("req-ack", "m.secret.request", "txn-3", "{}");
        let queue: RustSdkCryptoJs.OutgoingRequest[] = [];

        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                queue = [reqOk, reqHttpFail, reqAckFail];
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async (r: RustSdkCryptoJs.OutgoingRequest) => {
                if (r.id === "req-http") throw new Error("network reset");
                if (r.id === "req-ack") throw new MarkRequestAsSentError(new Error("ack error"));
                queue = queue.filter((q) => q.id !== r.id);
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto } = makeRustCryptoHarness({ olmMachine, processor });
        const result = await crypto.requestMissingSecretsIfNeeded();

        expect(result.status).toBe("partial");
        if (result.status === "partial") {
            expect(result.requestCount).toBe(3);
            expect(result.transmittedCount).toBe(1);
            expect(result.failedCount).toBe(1);
            expect(result.acknowledgementFailedCount).toBe(1);
            expect(result.pendingCount).toBe(0);
            expect(
                result.transmittedCount +
                    result.failedCount +
                    result.acknowledgementFailedCount +
                    result.pendingCount,
            ).toBe(result.requestCount);
        }
    });

    it("captures outcome when background sync loop processes the request before post-generation snapshot", async () => {
        const newReq = new RustSdkCryptoJs.ToDeviceRequest("req-raced", "m.secret.request", "txn-raced", "{}");
        let queue: RustSdkCryptoJs.OutgoingRequest[] = [];
        const managerHolder: { current?: OutgoingRequestsManager } = {};

        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                queue = [newReq];
                // Simulate background sync loop immediately draining the newly queued request
                // BEFORE requestMissingSecretsIfNeeded() calls outgoingRequests() to snapshot `after`.
                await managerHolder.current!.doProcessOutgoingRequests();
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async (r: RustSdkCryptoJs.OutgoingRequest) => {
                queue = queue.filter((q) => q.id !== r.id);
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const harness = makeRustCryptoHarness({ olmMachine, processor });
        managerHolder.current = harness.manager;

        const result = await harness.crypto.requestMissingSecretsIfNeeded();
        expect(result).toEqual({
            status: "transmitted",
            requestCount: 1,
            transmittedCount: 1,
            failedCount: 0,
            acknowledgementFailedCount: 0,
            pendingCount: 0,
        });
    });

    it("serializes concurrent invocations so each call correlates strictly to its own generated IDs", async () => {
        let queue: RustSdkCryptoJs.OutgoingRequest[] = [];
        let seq = 0;

        const firstGate = Promise.withResolvers<void>();
        const olmMachine = {
            outgoingRequests: vi.fn(async () => [...queue]),
            requestMissingSecretsIfNeeded: vi.fn(async () => {
                seq += 1;
                if (seq === 1) {
                    await firstGate.promise;
                    queue = [new RustSdkCryptoJs.ToDeviceRequest("req-call-1", "m.secret.request", "txn-1", "{}")];
                    return true;
                }
                queue = [new RustSdkCryptoJs.ToDeviceRequest("req-call-2", "m.secret.request", "txn-2", "{}")];
                return true;
            }),
        } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

        const processor = {
            makeOutgoingRequest: vi.fn(async (r: RustSdkCryptoJs.OutgoingRequest) => {
                if (r.id === "req-call-2") {
                    throw new Error("second call failed");
                }
                queue = queue.filter((q) => q.id !== r.id);
            }),
        } as unknown as Mocked<OutgoingRequestProcessor>;

        const { crypto } = makeRustCryptoHarness({ olmMachine, processor });
        const p1 = crypto.requestMissingSecretsIfNeeded();
        const p2 = crypto.requestMissingSecretsIfNeeded();
        firstGate.resolve();

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual({
            status: "transmitted",
            requestCount: 1,
            transmittedCount: 1,
            failedCount: 0,
            acknowledgementFailedCount: 0,
            pendingCount: 0,
        });
        expect(r2).toEqual({
            status: "failed",
            requestCount: 1,
            transmittedCount: 0,
            failedCount: 1,
            acknowledgementFailedCount: 0,
            pendingCount: 0,
            error: "second call failed",
        });
    });
});
