/*
Copyright 2023 The Matrix.org Foundation C.I.C.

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

import { CrossSigningIdentity } from "../../../src/rust-crypto/CrossSigningIdentity";
import { type OutgoingRequestProcessor } from "../../../src/rust-crypto/OutgoingRequestProcessor";
import { type ServerSideSecretStorage } from "../../../src/secret-storage";
import { logger } from "../../../src/logger.ts";

describe("CrossSigningIdentity", () => {
    describe("bootstrapCrossSigning", () => {
        /** the CrossSigningIdentity implementation under test */
        let crossSigning: CrossSigningIdentity;

        /** a mocked-up OlmMachine which crossSigning is connected to */
        let olmMachine: Mocked<RustSdkCryptoJs.OlmMachine>;

        /** A mock OutgoingRequestProcessor which crossSigning is connected to */
        let outgoingRequestProcessor: Mocked<OutgoingRequestProcessor>;

        /** A mock ServerSideSecretStorage which crossSigning is connected to */
        let secretStorage: Mocked<ServerSideSecretStorage>;

        /** A mock uncommitted reset, returned by `olmMachine.resetCrossSigning` */
        let reset: Mocked<RustSdkCryptoJs.UncommittedCrossSigningReset>;

        beforeEach(async () => {
            await RustSdkCryptoJs.initAsync();

            reset = {
                uploadSigningKeysRequest: "upload-signing-keys-request",
                commit: vi.fn().mockResolvedValue("upload-signatures-request"),
            } as unknown as Mocked<RustSdkCryptoJs.UncommittedCrossSigningReset>;

            olmMachine = {
                crossSigningStatus: vi.fn(),
                resetCrossSigning: vi.fn().mockResolvedValue(reset),
                exportCrossSigningKeys: vi.fn(),
                close: vi.fn(),
            } as unknown as Mocked<RustSdkCryptoJs.OlmMachine>;

            outgoingRequestProcessor = {
                makeOutgoingRequest: vi.fn(),
            } as unknown as Mocked<OutgoingRequestProcessor>;

            secretStorage = {
                get: vi.fn(),
                hasKey: vi.fn(),
                store: vi.fn(),
            } as unknown as Mocked<ServerSideSecretStorage>;

            crossSigning = new CrossSigningIdentity(logger, olmMachine, outgoingRequestProcessor, secretStorage);
        });

        it("should do nothing if keys are present on-device and in secret storage", async () => {
            olmMachine.crossSigningStatus.mockResolvedValue({
                hasMaster: true,
                hasSelfSigning: true,
                hasUserSigning: true,
            } as unknown as RustSdkCryptoJs.CrossSigningStatus);
            // in secret storage
            secretStorage.get.mockResolvedValue("base64-saved-in-storage");
            await crossSigning.bootstrapCrossSigning({});
            expect(olmMachine.resetCrossSigning).not.toHaveBeenCalled();
            expect(outgoingRequestProcessor.makeOutgoingRequest).not.toHaveBeenCalled();
        });

        it("should call resetCrossSigning if a reset is forced", async () => {
            const authUploadDeviceSigningKeys = vi.fn();
            await crossSigning.bootstrapCrossSigning({ setupNewCrossSigning: true, authUploadDeviceSigningKeys });
            expect(olmMachine.resetCrossSigning).toHaveBeenCalled();
            expect(reset.commit).toHaveBeenCalled();
            expect(outgoingRequestProcessor.makeOutgoingRequest.mock.calls).toEqual([
                ["upload-signing-keys-request", authUploadDeviceSigningKeys],
                ["upload-signatures-request"],
            ]);
        });

        it("Shoud update 4S on reset if 4S is set up", async () => {
            secretStorage.hasKey.mockResolvedValue(true);
            olmMachine.exportCrossSigningKeys.mockResolvedValue({
                masterKey: "base64_aaaaaaaaaa",
                self_signing_key: "base64_bbbbbbbbbbb",
                userSigningKey: "base64_cccccccc",
            } as unknown as RustSdkCryptoJs.CrossSigningKeyExport);
            await crossSigning.bootstrapCrossSigning({ setupNewCrossSigning: true });
            expect(olmMachine.resetCrossSigning).toHaveBeenCalled();
            expect(secretStorage.store).toHaveBeenCalledTimes(3);
        });

        it("should not commit the reset or update 4S if the key upload fails", async () => {
            secretStorage.hasKey.mockResolvedValue(true);
            outgoingRequestProcessor.makeOutgoingRequest.mockRejectedValue(new Error("auth cancelled"));
            await expect(crossSigning.bootstrapCrossSigning({ setupNewCrossSigning: true })).rejects.toThrow(
                "auth cancelled",
            );
            expect(reset.commit).not.toHaveBeenCalled();
            expect(secretStorage.store).not.toHaveBeenCalled();
        });

        it("should not update 4S on reset if asked not to", async () => {
            secretStorage.hasKey.mockResolvedValue(true);
            await crossSigning.resetCrossSigning(undefined, { exportToSecretStorage: false });
            expect(reset.commit).toHaveBeenCalled();
            expect(secretStorage.store).not.toHaveBeenCalled();
        });

        it("should call resetCrossSigning if we need new keys", async () => {
            olmMachine.crossSigningStatus.mockResolvedValue({
                hasMaster: false,
                hasSelfSigning: false,
                hasUserSigning: false,
            } as RustSdkCryptoJs.CrossSigningStatus);
            await crossSigning.bootstrapCrossSigning({});
            expect(olmMachine.resetCrossSigning).toHaveBeenCalled();
        });
    });
});
