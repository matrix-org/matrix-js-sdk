/*
Copyright 2024 The Matrix.org Foundation C.I.C.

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

export * from "./CallMembership.ts";
export * from "./CallIntent.ts";
export * from "./LivekitTransport.ts";
export * from "./MatrixRTCSession.ts";
export * from "./MatrixRTCSessionManager.ts";
export type * from "./types.ts";
export {
    type SessionMembershipData,
    type RtcMembershipData,
    type RtcLeftMembershipData,
    type RtcMembershipStatus,
} from "./membershipData/index.ts";
export {
    Status,
    parseCallNotificationContent,
    getCallNotificationExpiry,
    isMyMembership,
    RTC_SLOT_ENCRYPTION_PER_MEMBER,
} from "./types.ts";
export { MembershipManagerEvent } from "./IMembershipManager.ts";
export { ROOM_WIDE_CALL_SLOT, isRoomWideCallSlot, toStableSlotId, toUnstableSlotId } from "./utils.ts";
