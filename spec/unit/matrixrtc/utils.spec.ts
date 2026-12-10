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

import { describe, expect, it } from "vitest";

import {
    computeSlotId,
    isRoomWideCallSlot,
    isStableOrUnstableRoomWideCallSlotId,
    ROOM_WIDE_CALL_SLOT,
    toStableSlotId,
    toUnstableSlotId,
} from "../../../src/matrixrtc/utils.ts";

describe("the room-wide call's slot", () => {
    it("is m.call#room", () => {
        expect(ROOM_WIDE_CALL_SLOT).toStrictEqual({ application: "m.call", id: "room" });
        expect(computeSlotId(ROOM_WIDE_CALL_SLOT)).toBe("m.call#room");
    });

    describe("isRoomWideCallSlot", () => {
        it("is true for m.call#room", () => {
            expect(isRoomWideCallSlot({ application: "m.call", id: "room" })).toBe(true);
        });

        it.each([
            { application: "m.call", id: "ROOM" },
            { application: "m.call", id: "Room" },
            { application: "m.call", id: "" },
            { application: "m.other", id: "room" },
            { application: "M.CALL", id: "room" },
        ])("is false for %j", (slotDescription) => {
            expect(isRoomWideCallSlot(slotDescription)).toBe(false);
        });
    });

    describe("isStableOrUnstableRoomWideCallSlotId", () => {
        it.each(["m.call#room", "m.call#ROOM"])("is true for %s", (slotId) => {
            expect(isStableOrUnstableRoomWideCallSlotId(slotId)).toBe(true);
        });

        it.each(["m.call#Room", "M.CALL#ROOM", "m.call#", "m.call", "m.other#room", "m.other#ROOM", ""])(
            "is false for %j",
            (slotId) => {
                expect(isStableOrUnstableRoomWideCallSlotId(slotId)).toBe(false);
            },
        );
    });

    const SLOT_IDS = [
        "m.call#ROOM",
        "m.call#room",
        "m.call#Room",
        "M.CALL#ROOM",
        "m.call#",
        "m.call",
        "m.other#room",
        "m.other#ROOM",
        "",
    ];

    describe("toStableSlotId", () => {
        it("turns m.call#ROOM into m.call#room", () => {
            expect(toStableSlotId("m.call#ROOM")).toBe("m.call#room");
        });

        it.each(SLOT_IDS.filter((slotId) => slotId !== "m.call#ROOM"))("returns %j as it is", (slotId) => {
            expect(toStableSlotId(slotId)).toBe(slotId);
        });
    });

    describe("toUnstableSlotId", () => {
        it("turns m.call#room into m.call#ROOM", () => {
            expect(toUnstableSlotId("m.call#room")).toBe("m.call#ROOM");
        });

        it.each(SLOT_IDS.filter((slotId) => slotId !== "m.call#room"))("returns %j as it is", (slotId) => {
            expect(toUnstableSlotId(slotId)).toBe(slotId);
        });
    });
});
