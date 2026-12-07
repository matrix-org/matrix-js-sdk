/*
Copyright 2025-2026 The Matrix.org Foundation C.I.C.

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
import { AbortError } from "p-retry";

import { EventType } from "../@types/event.ts";
import { type ISendEventResponse, type SendDelayedEventResponse } from "../@types/requests.ts";
import { type EmptyObject } from "../@types/common.ts";
import type { MatrixClient } from "../client.ts";
import { ConnectionError, HTTPError, MatrixError } from "../http-api/errors.ts";
import { type Logger, logger as rootLogger } from "../logger.ts";
import { type Room } from "../models/room.ts";
import { type Capabilities } from "../serverCapabilities.ts";
import { type CallMembership, DEFAULT_EXPIRE_DURATION } from "./CallMembership.ts";
import {
    type Transport,
    isMyMembership,
    type RTCCallCapability,
    type RTCCallIntent,
    Status,
    type SlotDescription,
} from "./types.ts";
import { type MembershipConfig, type SessionConfig } from "./MatrixRTCSession.ts";
import { type Action, ActionScheduler, type ActionUpdate } from "./MembershipManagerActionScheduler.ts";
import { TypedEventEmitter } from "../models/typed-event-emitter.ts";
import { UnsupportedDelayedEventsEndpointError } from "../errors.ts";
import {
    MembershipManagerEvent,
    type IMembershipManager,
    type MembershipManagerEventHandlerMap,
} from "./IMembershipManager.ts";
import {
    type RtcLeftMembershipData,
    type RtcMembershipData,
    type SessionMembershipData,
} from "./membershipData/index.ts";
import { computeSlotId } from "./utils.ts";
import {
    isUnstableLivekitTransport,
    LEGACY_LIVEKIT_TRANSPORT_TYPE,
    LIVEKIT_TRANSPORT_TYPE,
} from "./LivekitTransport.ts";
import { deepCompare } from "../utils.ts";
import { toStableCallIntent, toUnstableCallIntent } from "./CallIntent.ts";

/** Keys of {@link SessionConfig.applicationData} which the SDK writes itself regardless of the application type. */
const GLOBALLY_RESERVED_APPLICATION_DATA_KEYS: readonly string[] = ["type"];

/** Keys of {@link SessionConfig.applicationData} which the SDK writes itself for a given application type. */
const PER_APP_RESERVED_APPLICATION_DATA_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
    ["m.call", ["intent", "m.call.intent", "capabilities"]],
]);

/* MembershipActionTypes:
On Join:  ───────────────────┐   ┌───────────────(1)───────────┐
                             ▼   ▼                             │
                       ┌────────────────┐                      │
┌───────(6)───────────▶│SendDelayedEvent│ ──────(2)───┐        │
│                      └────────────────┘             │        │
│                              │(3)                   │        │
│                              ▼                      │        │
│                       ┌─────────────┐               │        │
│          ┌──────(4)───│SendJoinEvent│────(4)─────┐  │        │
│          │            └─────────────┘            │  │        │
│          │  ┌─────┐                  ┌──────┐    │  │        │
│          ▼  ▼     │                  │      ▼    ▼  ▼        │
│   ┌────────────┐  │                  │ ┌───────────────────┐ │
└───│UpdateExpiry│ (s)                (s)|RestartDelayedEvent│ │
    └────────────┘  │                  │ └───────────────────┘ │
              │     │                  │      │        │       │
              └─────┘                  └──────┘        └───────┘

On Leave: ─────────  STOP ALL ABOVE
                           ▼
            ┌────────────────────────────────┐
            │ SendScheduledDelayedLeaveEvent │
            └────────────────────────────────┘
                           │(5)
                           ▼
                    ┌──────────────┐
                    │SendLeaveEvent│
                    └──────────────┘
(1) [Not found error] results in resending the delayed event
(2) [hasMemberEvent = true] Sending the delayed event if we
    already have a call member event results jumping to the
    RestartDelayedEvent loop directly
(3) [hasMemberEvent = false] if there is not call member event
    sending it is the next step
(4) Both (UpdateExpiry and RestartDelayedEvent) actions are
    scheduled when successfully sending the state event
(5) Only if delayed event sending failed (fallback)
(6) Before extending `expires` we make sure a delayed leave
    event will outlive the update. If it was only cancelled we
    schedule a new one and retry; if it already fired, or the
    membership expires while we retry, we join again from scratch
(s) Successful restart/resend
*/

/**
 * Call membership should always remain sticky for this amount
 * of time.
 */
const MEMBERSHIP_STICKY_DURATION_MS = 60 * 60 * 1000; // 60 minutes
const CAPABILITIES_UNREACHABLE_DURATION_MS = 5 * 60 * 1000; // 5 minutes

/**
 * The different types of actions the MembershipManager can take.
 * @internal
 */
export enum MembershipActionType {
    SendDelayedEvent = "SendDelayedEvent",
    //  -> MembershipActionType.SendJoinEvent if successful
    //  -> DelayedLeaveActionType.SendDelayedEvent on error, retry sending the first delayed event.
    //  -> DelayedLeaveActionType.RestartDelayedEvent on success start updating the delayed event

    SendJoinEvent = "SendJoinEvent",
    //  -> MembershipActionType.SendJoinEvent if we run into a rate limit and need to retry
    //  -> MembershipActionType.UpdateExpiry if we successfully send the join event then schedule the expire event update
    //  -> DelayedLeaveActionType.RestartDelayedEvent to recheck the delayed event

    RestartDelayedEvent = "RestartDelayedEvent",
    //  -> DelayedLeaveActionType.SendMainDelayedEvent on missing delay id but there is a rtc state event
    //  -> DelayedLeaveActionType.SendDelayedEvent on missing delay id and there is no state event
    //  -> DelayedLeaveActionType.RestartDelayedEvent on success we schedule the next restart

    UpdateExpiry = "UpdateExpiry",
    //  -> MembershipActionType.UpdateExpiry if the timeout has passed so the next update is required, or if we first
    //     have to wait for a delayed leave event that can protect the updated membership.
    //  -> MembershipActionType.SendDelayedEvent if our delayed leave event is gone. Either to schedule a new one for
    //     the membership we still have, or to join again from scratch because the server already removed us.

    SendScheduledDelayedLeaveEvent = "SendScheduledDelayedLeaveEvent",
    //  -> MembershipActionType.SendLeaveEvent on failure (not found) we need to send the leave manually and cannot use the scheduled delayed event
    //  -> DelayedLeaveActionType.SendScheduledDelayedLeaveEvent on error we try again.

    SendLeaveEvent = "SendLeaveEvent",
    // -> MembershipActionType.SendLeaveEvent
}

/**
 * @internal
 */
export interface MembershipManagerState {
    /** The delayId we got when successfully sending the delayed leave event.
     * Gets set to undefined if the server claims it cannot find the delayed event anymore. */
    delayId?: string;
    /** Stores how often we have update the `expires` field.
     * `expireUpdateIterations` * `membershipEventExpiryTimeout` resolves to the value the expires field should contain next */
    expireUpdateIterations: number;
    /** The time at which we send the first state event. The time the call started from the DAG point of view.
     * This is used to compute the local sleep timestamps when to next update the member event with a new expires value. */
    startTime: number;
    /** The manager is in the state where its actually connected to the session. */
    hasMemberStateEvent: boolean;
    // There can be multiple retries at once so we need to store counters per action
    // e.g. the send update membership and the restart delayed could be rate limited at the same time.
    /** Retry counter for rate limits */
    rateLimitRetries: Map<MembershipActionType, number>;
    /** Retry counter for other errors */
    networkErrorRetries: Map<MembershipActionType, number>;
    /** The time at which we expect the server to send the delayed leave event. */
    expectedServerDelayLeaveTs?: number;
    /** The time at which the membership we last sent stops being valid for other clients.
     * Recorded when sending, see `membershipExpiryTsOf`. */
    membershipExpiryTs: number;
    /** This is used to track if the client expects the scheduled delayed leave event to have
     * been sent because restarting failed during the available time.
     * Once we resend the delayed event or successfully restarted it will get unset. */
    probablyLeft: boolean;
    /** Whether the server ever scheduled a delayed leave event for us since we called `join`.
     * Until it does, we cannot know that delayed events are usable at all (they may be unsupported, disabled,
     * forbidden, ...), so failing to schedule one is not treated as fatal. */
    delayedLeaveEverScheduled: boolean;
}

/**
 * The outcome of a delayed leave event restart attempt.
 *
 *  - `"ok"`: the server restarted it, it will fire `delayedLeaveEventDelayMs` from now.
 *  - `"gone"`: the delayed event cannot be restarted anymore (see `isDelayedEventGoneError`). The server either sent
 *    it or lost/cancelled it.
 *  - `"unsupported"`: the server does not support the delayed events endpoint.
 *  - `{ error }`: any other failure, for the caller to turn into a retry or to rethrow.
 */
type RestartDelayedEventOutcome = "ok" | "gone" | "unsupported" | { error: unknown };

function createInsertActionUpdate(type: MembershipActionType, offset?: number): ActionUpdate {
    return {
        insert: [{ ts: Date.now() + (offset ?? 0), type }],
    };
}

function createReplaceActionUpdate(type: MembershipActionType, offset?: number): ActionUpdate {
    return {
        replace: [{ ts: Date.now() + (offset ?? 0), type }],
    };
}

type MembershipManagerClient = Pick<
    MatrixClient,
    | "getUserId"
    | "getDeviceId"
    | "fetchCapabilities"
    | "getCachedCapabilities"
    | "sendStateEvent"
    | "_unstable_sendDelayedStateEvent"
    | "_unstable_updateDelayedEvent"
    | "_unstable_cancelScheduledDelayedEvent"
    | "_unstable_restartScheduledDelayedEvent"
    | "_unstable_sendScheduledDelayedEvent"
>;

/**
 * This class is responsible for sending all events relating to the own membership of a matrixRTC call.
 * It has the following tasks:
 *  - Send the users leave delayed event before sending the membership
 *  - Send the users membership if the state machine is started
 *  - Check if the delayed event was canceled due to sending the membership
 *  - update the delayed event (`restart`)
 *  - Update the state event every ~5h = `DEFAULT_EXPIRE_DURATION` (so it does not get treated as expired)
 *  - When the state machine is stopped:
 *   - Disconnect the member
 *   - Stop the timer for the delay refresh
 *   - Stop the timer for updating the state event
 */
export class MembershipManager
    extends TypedEventEmitter<MembershipManagerEvent, MembershipManagerEventHandlerMap>
    implements IMembershipManager
{
    private activated = false;
    private readonly logger: Logger;

    /**
     * The intent of the call from the perspective of this user. This may be an audio call, video call or
     * something else.
     *
     * This carries the stable identifiers (`m.audio`, `m.video`)
     */
    protected callIntent: RTCCallIntent | undefined;

    protected callCapabilities: RTCCallCapability[] | undefined;
    protected applicationData: Record<string, unknown> | undefined;

    public isActivated(): boolean {
        return this.activated;
    }
    // DEPRECATED use isActivated
    public isJoined(): boolean {
        return this.isActivated();
    }

    /**
     * Puts the MembershipManager in a state where it tries to be joined.
     * It will send delayed events and membership events
     * @param publishedTransports the list of transports on which the member is publishing.
     * @param onError This will be called once the membership manager encounters an unrecoverable error.
     * This should bubble up the the frontend to communicate that the call does not work in the current environment.
     * The original underlying error is preserved as `error.cause`, so consumers can `instanceof`-check the typed
     * cause.
     */
    public join(publishedTransports: Transport[], onError?: (error: unknown) => void): void {
        if (this.scheduler.running) {
            this.logger.error("MembershipManager is already running. Ignoring join request.");
            return;
        }
        this.publishedTransports = publishedTransports;
        this.leavePromiseResolvers = undefined;
        this.activated = true;
        this.oldStatus = this.status;
        this.state = MembershipManager.defaultState;

        this.scheduler
            .startWithJoin()
            .catch((e) => {
                this.logger.error("MembershipManager stopped because: ", e);
                onError?.(e);
            })
            .finally(() => {
                // Should already be set to false when calling `leave` in non error cases.
                this.activated = false;
                // Here the scheduler is not running anymore so we the `membershipLoopHandler` is not called to emit.
                if (this.oldStatus && this.oldStatus !== this.status) {
                    this.emit(MembershipManagerEvent.StatusChanged, this.oldStatus, this.status);
                }
                if (!this.scheduler.running) {
                    this.leavePromiseResolvers?.resolve(true);
                    this.leavePromiseResolvers = undefined;
                }
            });
    }

    /**
     * Leave from the call (Send an rtc session event with content: `{}`)
     * @param timeout the maximum duration this promise will take to resolve
     * @returns true if it managed to leave and false if the timeout condition happened.
     */
    public leave(timeout?: number): Promise<boolean> {
        if (!this.scheduler.running) {
            this.logger.warn("Called MembershipManager.leave() even though the MembershipManager is not running");
            return Promise.resolve(true);
        }

        // We use the promise to track if we already scheduled a leave event
        // So we do not check scheduler.actions/scheduler.insertions
        if (!this.leavePromiseResolvers) {
            // reset scheduled actions so we will not do any new actions.
            this.leavePromiseResolvers = Promise.withResolvers<boolean>();
            this.activated = false;
            this.scheduler.initiateLeave();
            if (timeout) setTimeout(() => this.leavePromiseResolvers?.resolve(false), timeout);
        }
        return this.leavePromiseResolvers.promise;
    }

    private leavePromiseResolvers?: PromiseWithResolvers<boolean>;

    public onRTCSessionMemberUpdate(memberships: CallMembership[]): Promise<void> {
        if (!this.isActivated()) {
            return Promise.resolve();
        }

        this._ownMembership = memberships.find((m) => isMyMembership(m, this.userId, this.deviceId));

        if (!this._ownMembership) {
            // If one of these actions are scheduled or are getting inserted in the next iteration, we should already
            // take care of our missing membership.
            const sendingMembershipActions = [
                MembershipActionType.SendDelayedEvent,
                MembershipActionType.SendJoinEvent,
            ];
            this.logger.warn("Missing own membership: force re-join");
            this.state.hasMemberStateEvent = false;

            if (this.scheduler.actions.some((a) => sendingMembershipActions.includes(a.type))) {
                this.logger.error(
                    "tried adding another `SendDelayedEvent` actions even though we already have one in the Queue\nActionQueueOnMemberUpdate:",
                    this.scheduler.actions,
                );
            } else {
                // Only react to our own membership missing if we have not already scheduled sending a new membership DirectMembershipManagerAction.Join
                this.scheduler.initiateJoin();
            }
        }
        return Promise.resolve();
    }

    public async updateCallIntent(callIntent: RTCCallIntent): Promise<void> {
        if (!this.activated || !this.ownMembership) {
            throw Error("You cannot update your intent before joining the call");
        }
        const intent = toStableCallIntent(callIntent);
        if (this.ownMembership.intent === intent) {
            return; // No-op
        }
        this.callIntent = intent;
        // Kick off a new membership event as a result.
        await this.sendJoinEvent();
    }

    public async updateApplicationData(applicationData: Record<string, unknown>): Promise<void> {
        if (!this.activated || !this.ownMembership) {
            throw Error("You cannot update your application data before joining the call");
        }
        const sanitized = this.stripReservedApplicationData(applicationData);
        if (deepCompare(this.applicationData ?? {}, sanitized)) {
            return; // No-op
        }
        this.applicationData = sanitized;
        await this.sendJoinEvent();
    }

    /** Drops the keys the SDK writes itself from an application data record. */
    private stripReservedApplicationData(
        applicationData: Record<string, unknown> | undefined,
    ): Record<string, unknown> | undefined {
        if (applicationData === undefined) return undefined;
        const reserved = [
            ...GLOBALLY_RESERVED_APPLICATION_DATA_KEYS,
            ...(PER_APP_RESERVED_APPLICATION_DATA_KEYS.get(this.slotDescription.application) ?? []),
        ].filter((key) => applicationData[key] !== undefined);
        if (reserved.length === 0) return applicationData;
        this.logger.warn(
            `Ignoring reserved keys in applicationData: ${reserved.join(", ")}. Use the dedicated join options instead.`,
        );
        const sanitized = { ...applicationData };
        for (const key of reserved) delete sanitized[key];
        return sanitized;
    }

    /**
     * @throws if the client does not return user or device id.
     * @param joinConfig
     * @param room
     * @param client
     */
    public constructor(
        private readonly joinConfig: (SessionConfig & MembershipConfig) | undefined,
        protected readonly room: Pick<Room, "roomId" | "getVersion">,
        protected readonly client: MembershipManagerClient,
        public readonly slotDescription: SlotDescription,
        parentLogger?: Logger,
    ) {
        super();
        this.logger = (parentLogger ?? rootLogger).getChild(`[MembershipManager]`);
        const [userId, deviceId] = [this.client.getUserId(), this.client.getDeviceId()];
        if (userId === null) throw Error("Missing userId in client");
        if (deviceId === null) throw Error("Missing deviceId in client");
        this.deviceId = deviceId;
        this.userId = userId;
        // this needs to become a uuid so that consecutive join/leaves result in a key rotation.
        // we keep it as a string for now for backwards compatibility.
        this.stateKey = this.makeMembershipStateKey(userId, deviceId);
        this.state = MembershipManager.defaultState;
        this.callIntent = toStableCallIntent(joinConfig?.callIntent);
        this.callCapabilities = joinConfig?.callCapabilities;
        this.applicationData = this.stripReservedApplicationData(joinConfig?.applicationData);
        this.scheduler = new ActionScheduler((type): Promise<ActionUpdate> => {
            if (this.oldStatus) {
                // we put this at the beginning of the actions scheduler loop handle callback since it is a loop this
                // is equivalent to running it at the end of the loop. (just after applying the status/action list changes)
                // This order is required because this method needs to return the action updates.
                this.logger.debug(
                    `MembershipManager applied action changes. Status: ${this.oldStatus} -> ${this.status}`,
                );
                if (this.oldStatus !== this.status) {
                    this.emit(MembershipManagerEvent.StatusChanged, this.oldStatus, this.status);
                }
            }
            this.oldStatus = this.status;
            this.logger.debug(`MembershipManager before processing action. status=${this.oldStatus}`);
            return this.membershipLoopHandler(type);
        }, this.logger);
    }

    private _ownMembership?: CallMembership;
    public get ownMembership(): CallMembership | undefined {
        return this._ownMembership;
    }

    // scheduler
    private oldStatus?: Status;
    private scheduler: ActionScheduler;

    // MembershipManager mutable state.
    private state: MembershipManagerState;
    private static get defaultState(): MembershipManagerState {
        return {
            hasMemberStateEvent: false,
            delayId: undefined,

            startTime: 0,
            membershipExpiryTs: 0,
            rateLimitRetries: new Map(),
            networkErrorRetries: new Map(),
            expireUpdateIterations: 1,
            probablyLeft: false,
            delayedLeaveEverScheduled: false,
        };
    }
    // Membership Event static parameters:
    protected deviceId: string;
    protected userId: string;
    protected stateKey: string;
    protected publishedTransports: Transport[] = [];

    // Config:
    private delayedLeaveEventDelayMsOverride?: number;
    // Set once fetching the server capabilities failed (widget mode), so we do not try again on every retry.
    private capabilitiesUnreachableUntil = 0;

    private get networkErrorRetryMs(): number {
        return this.joinConfig?.networkErrorRetryMs ?? 3_000;
    }
    private get membershipEventExpiryMs(): number {
        return this.joinConfig?.membershipEventExpiryMs ?? DEFAULT_EXPIRE_DURATION;
    }
    private get membershipEventExpiryHeadroomMs(): number {
        return this.joinConfig?.membershipEventExpiryHeadroomMs ?? 5_000;
    }
    private computeNextExpiryActionTs(iteration: number): number {
        return (
            this.state.startTime +
            Math.min(this.membershipEventExpiryMs, MEMBERSHIP_STICKY_DURATION_MS) * iteration -
            this.membershipEventExpiryHeadroomMs
        );
    }
    protected get delayedLeaveEventDelayMs(): number {
        return this.delayedLeaveEventDelayMsOverride ?? this.joinConfig?.delayedLeaveEventDelayMs ?? 8_000;
    }
    private get delayedLeaveEventRestartMs(): number {
        return this.joinConfig?.delayedLeaveEventRestartMs ?? 5_000;
    }
    private get maximumRateLimitRetryCount(): number {
        return this.joinConfig?.maximumRateLimitRetryCount ?? 10;
    }
    private get maximumNetworkErrorRetryCount(): number {
        return this.joinConfig?.maximumNetworkErrorRetryCount ?? 10;
    }
    private get delayedLeaveEventRestartLocalTimeoutMs(): number {
        return this.joinConfig?.delayedLeaveEventRestartLocalTimeoutMs ?? 2000;
    }

    // LOOP HANDLER:
    private async membershipLoopHandler(type: MembershipActionType): Promise<ActionUpdate> {
        switch (type) {
            case MembershipActionType.SendDelayedEvent: {
                // Before we start we check if we come from a state where we have a delay id.
                if (!this.state.delayId) {
                    return this.sendOrResendDelayedLeaveEvent(); // Normal case without any previous delayed id.
                } else {
                    // This can happen if someone else (or another client) removes our own membership event.
                    // It will trigger `onRTCSessionMemberUpdate` queue `MembershipActionType.SendDelayedEvent`.
                    // We might still have our delayed event from the previous participation and dependent on the server this might not
                    // get removed automatically if the state changes. Hence, it would remove our membership unexpectedly shortly after the rejoin.
                    //
                    // In this block we will try to cancel this delayed event before setting up a new one.

                    return this.cancelKnownDelayIdBeforeSendDelayedEvent(this.state.delayId);
                }
            }
            case MembershipActionType.RestartDelayedEvent: {
                if (!this.state.delayId) {
                    // Delay id got reset. This action was used to check if the hs canceled the delayed event when the join state got sent.
                    return createInsertActionUpdate(MembershipActionType.SendDelayedEvent);
                }
                return this.restartDelayedEvent(this.state.delayId);
            }
            case MembershipActionType.SendScheduledDelayedLeaveEvent: {
                // We are already good
                if (!this.state.hasMemberStateEvent) {
                    return { replace: [] };
                }
                if (this.state.delayId) {
                    return this.sendScheduledDelayedLeaveEventOrFallbackToSendLeaveEvent(this.state.delayId);
                } else {
                    return createInsertActionUpdate(MembershipActionType.SendLeaveEvent);
                }
            }
            case MembershipActionType.SendJoinEvent: {
                return this.sendJoinEvent();
            }
            case MembershipActionType.UpdateExpiry: {
                return this.updateExpiryOnJoinedEvent();
            }
            case MembershipActionType.SendLeaveEvent: {
                // We are good already
                if (!this.state.hasMemberStateEvent) {
                    return { replace: [] };
                }
                // This is only a fallback in case we do not have working delayed events support.
                // first we should try to just send the scheduled leave event
                return this.sendFallbackLeaveEvent();
            }
        }
    }

    // an abstraction to switch between sending state or a sticky event
    protected clientSendDelayedDisconnectMembership: () => Promise<SendDelayedEventResponse> = () =>
        this.client._unstable_sendDelayedStateEvent(
            this.room.roomId,
            this.delayedLeaveEventDelayMs,
            EventType.GroupCallMemberPrefix,
            {},
            this.stateKey,
        );

    // HANDLERS (used in the membershipLoopHandler)
    private async sendOrResendDelayedLeaveEvent(): Promise<ActionUpdate> {
        // We can reach this at the start of a call (where we do not yet have a membership: state.hasMemberStateEvent=false)
        // or during a call if the state event canceled our delayed event or caused by an unexpected error that removed our delayed event.
        // (Another client could have canceled it, the homeserver might have removed/lost it due to a restart, ...)
        // In the `then` and `catch` block we treat both cases differently. "if (this.state.hasMemberStateEvent) {} else {}"

        // Clamp the delay to the advertised maximum before the first attempt, so that the server never has to reject it.
        // The capabilities are not available in widget mode. In that case we rely on the error handling below.
        if (!this.applyDelayedEventsCapability(this.client.getCachedCapabilities())) {
            this.logger.info("Not using delayed event because the server capabilities say they are disabled");
            if (this.state.hasMemberStateEvent) return {};
            return createInsertActionUpdate(MembershipActionType.SendJoinEvent);
        }
        return await this.clientSendDelayedDisconnectMembership()
            .then((response) => {
                this.state.expectedServerDelayLeaveTs = Date.now() + this.delayedLeaveEventDelayMs;
                this.setAndEmitProbablyLeft(false);
                // On success we reset retries and set delayId.
                this.resetRateLimitCounter(MembershipActionType.SendDelayedEvent);
                this.capabilitiesUnreachableUntil = 0;
                this.state.delayedLeaveEverScheduled = true;
                this.setAndEmitDelayId(response.delay_id);
                if (this.state.hasMemberStateEvent) {
                    // This action was scheduled because the previous delayed event was cancelled
                    // due to lack of https://github.com/element-hq/synapse/pull/17810
                    return createInsertActionUpdate(
                        MembershipActionType.RestartDelayedEvent,
                        this.delayedLeaveEventRestartMs,
                    );
                } else {
                    // This action was scheduled because we are in the process of joining
                    return createInsertActionUpdate(MembershipActionType.SendJoinEvent);
                }
            })
            .catch(async (e) => {
                const repeatActionType = MembershipActionType.SendDelayedEvent;
                if (await this.manageMaxDelayExceededSituation(e)) {
                    return createInsertActionUpdate(repeatActionType);
                }
                // We joined without a delayed leave event and the server never scheduled one for us since. It may
                // know about delayed events but have them disabled (403 `M_FORBIDDEN`), which we cannot tell apart
                // from other rejections, least of all in widget mode where the host only relays the error.
                // Failing again is no reason to tear down a membership that works without it.
                const runsWithoutDelayedLeave = this.state.hasMemberStateEvent && !this.state.delayedLeaveEverScheduled;
                let update: ActionUpdate | undefined;
                try {
                    update = this.actionUpdateFromErrors(e, repeatActionType, "_unstable_sendDelayedStateEvent");
                } catch (retriesExhaustedError) {
                    if (!runsWithoutDelayedLeave) throw retriesExhaustedError;
                    this.logger.warn(
                        "Giving up on the delayed event, staying joined without it:",
                        retriesExhaustedError,
                    );
                    return {};
                }
                if (update) return update;

                if (this.state.hasMemberStateEvent) {
                    // This action was scheduled because the previous delayed event was cancelled
                    // due to lack of https://github.com/element-hq/synapse/pull/17810

                    // Don't do any other delayed event work if its not supported,
                    // or if we gave up on finding a delay that the server accepts.
                    if (this.isUnsupportedDelayedEndpoint(e) || this.isDelayTooLargeError(e)) return {};
                    if (runsWithoutDelayedLeave) {
                        this.logger.warn("Staying joined without a delayed event because: " + e);
                        return {};
                    }
                    throw Error("Could not send delayed event, even though delayed events are supported. " + e);
                } else {
                    // This action was scheduled because we are in the process of joining
                    // log and fall through
                    if (this.isUnsupportedDelayedEndpoint(e)) {
                        this.logger.info("Not using delayed event because the endpoint is not supported");
                    } else {
                        this.logger.info("Not using delayed event because: " + e);
                    }
                    // On any other error we fall back to not using delayed events and send the join state event immediately
                    return createInsertActionUpdate(MembershipActionType.SendJoinEvent);
                }
            });
    }

    private async cancelKnownDelayIdBeforeSendDelayedEvent(delayId: string): Promise<ActionUpdate> {
        // Remove all running updates and restarts
        return await this.client
            ._unstable_cancelScheduledDelayedEvent(delayId)
            .then(() => {
                this.setAndEmitDelayId(undefined);
                this.resetRateLimitCounter(MembershipActionType.SendDelayedEvent);
                return createReplaceActionUpdate(MembershipActionType.SendDelayedEvent);
            })
            .catch((e) => {
                const repeatActionType = MembershipActionType.SendDelayedEvent;
                const update = this.actionUpdateFromErrors(e, repeatActionType, "cancelScheduledDelayedEvent");
                if (update) return update;

                if (this.isDelayedEventGoneError(e)) {
                    // This means we are good and can set it to undefined and run this again.
                    this.logger.info("Delayed event to cancel is already gone, scheduling a new one:", e);
                    this.setAndEmitDelayId(undefined);
                    return createReplaceActionUpdate(repeatActionType);
                }
                if (this.isUnsupportedDelayedEndpoint(e)) {
                    return createReplaceActionUpdate(MembershipActionType.SendJoinEvent);
                }
                // We do not just ignore and log this error since we would also need to reset the delayId.

                // This becomes an unrecoverable error case since something is significantly off if we don't hit any of the above cases
                // when state.delayId !== undefined
                // We do not just ignore and log this error since we would also need to reset the delayId.
                // It is cleaner if we, the frontend, rejoins instead of resetting the delayId here and behaving like in the success case.
                throw Error(
                    "We failed to cancel a delayed event where we already had a delay id with an error we cannot automatically handle",
                );
            });
    }

    private setAndEmitProbablyLeft(probablyLeft: boolean): void {
        if (this.state.probablyLeft === probablyLeft) {
            return;
        }
        this.state.probablyLeft = probablyLeft;
        this.emit(MembershipManagerEvent.ProbablyLeft, this.state.probablyLeft);
    }

    private setAndEmitDelayId(delayId: string | undefined): void {
        if (this.state.delayId === delayId) return;

        this.state.delayId = delayId;
        this.emit(MembershipManagerEvent.DelayIdChanged, this.state.delayId);
    }

    /**
     * Attempts to restart the delayed leave event and keeps everything that depends on it in sync.
     *
     * @param delayId the id of the delayed leave event to restart
     * @returns the outcome of the attempt.
     */
    private async tryRestartDelayedEvent(delayId: string): Promise<RestartDelayedEventOutcome> {
        // Compute the duration until we expect the server to send the delayed leave event.
        const durationUntilServerDelayedLeave = this.state.expectedServerDelayLeaveTs
            ? this.state.expectedServerDelayLeaveTs - Date.now()
            : undefined;
        const abortPromise = new Promise((_, reject) => {
            setTimeout(
                () => {
                    reject(new AbortError("Restart delayed event timed out before the HS responded"));
                },
                // We abort immediately at the time where we expect the server to send the delayed leave event.
                // At this point we want the catch block to run and set the `probablyLeft` state.
                //
                // While we are already in probablyLeft state, we use the unaltered delayedLeaveEventRestartLocalTimeoutMs.
                durationUntilServerDelayedLeave !== undefined && !this.state.probablyLeft
                    ? Math.min(this.delayedLeaveEventRestartLocalTimeoutMs, durationUntilServerDelayedLeave)
                    : this.delayedLeaveEventRestartLocalTimeoutMs,
            );
        });

        try {
            // The obvious choice here would be to use the `IRequestOpts` to set the timeout. Since this call might be forwarded
            // to the widget driver this information would get lost. That is why we mimic the AbortError using the race.
            await Promise.race([this.client._unstable_restartScheduledDelayedEvent(delayId), abortPromise]);
        } catch (e) {
            if (this.state.expectedServerDelayLeaveTs && this.state.expectedServerDelayLeaveTs <= Date.now()) {
                // Once we reach this point it's likely that the server is sending the delayed leave event so we emit `probablyLeft = true`.
                // It will emit `probablyLeft = false` once we notice about our leave through sync and successfully setup a new state event.
                this.setAndEmitProbablyLeft(true);
            }
            if (this.isDelayedEventGoneError(e)) {
                // There is nothing left to restart, so we forget the delay id and let the caller decide what to do next.
                this.logger.info("Delayed event to restart is already gone:", e);
                this.setAndEmitDelayId(undefined);
                return "gone";
            }
            if (this.isUnsupportedDelayedEndpoint(e)) {
                // There is nothing left that we could restart, cancel or send with this delay id, so we forget it
                // instead of making every later action try (and fail) to use it.
                this.setAndEmitDelayId(undefined);
                return "unsupported";
            }
            return { error: e };
        }

        // Whenever we successfully restart the delayed event we update the `state.expectedServerDelayLeaveTs`
        // which stores the predicted timestamp at which the server will send the delayed leave event if there wont be any further
        // successful restart requests.
        this.state.expectedServerDelayLeaveTs = Date.now() + this.delayedLeaveEventDelayMs;
        this.resetRateLimitCounter(MembershipActionType.RestartDelayedEvent);
        this.setAndEmitProbablyLeft(false);
        return "ok";
    }

    private async restartDelayedEvent(delayId: string): Promise<ActionUpdate> {
        const outcome = await this.tryRestartDelayedEvent(delayId);
        if (outcome === "ok") {
            return createInsertActionUpdate(MembershipActionType.RestartDelayedEvent, this.delayedLeaveEventRestartMs);
        }
        if (outcome === "gone") {
            return createInsertActionUpdate(MembershipActionType.SendDelayedEvent);
        }
        // If the HS does not support delayed events we won't reschedule.
        if (outcome === "unsupported") return {};

        // TODO this also needs a test: get rate limit while checking if delayed event is scheduled
        const update = this.actionUpdateFromErrors(
            outcome.error,
            MembershipActionType.RestartDelayedEvent,
            "restartScheduledDelayedEvent",
        );
        if (update) return update;

        // In other error cases we have no idea what is happening
        throw Error("Could not restart delayed event, even though delayed events are supported. " + outcome.error);
    }

    private async sendScheduledDelayedLeaveEventOrFallbackToSendLeaveEvent(delayId: string): Promise<ActionUpdate> {
        return await this.client
            ._unstable_sendScheduledDelayedEvent(delayId)
            .then(() => {
                this.state.hasMemberStateEvent = false;
                this.setAndEmitDelayId(undefined);
                this.resetRateLimitCounter(MembershipActionType.SendScheduledDelayedLeaveEvent);

                return { replace: [] };
            })
            .catch((e) => {
                const repeatActionType = MembershipActionType.SendLeaveEvent;
                if (this.isUnsupportedDelayedEndpoint(e)) return {};
                if (this.isDelayedEventGoneError(e)) {
                    // It will never send our leave event, so we send it ourselves.
                    this.logger.info("Delayed leave event is already gone, falling back to SendLeaveEvent:", e);
                    this.setAndEmitDelayId(undefined);
                    return createInsertActionUpdate(repeatActionType);
                }
                const update = this.actionUpdateFromErrors(e, repeatActionType, "sendScheduledDelayedEvent");
                if (update) return update;

                // On any other error we fall back to SendLeaveEvent (this includes hard errors from rate limiting)
                this.logger.warn(
                    "Encountered unexpected error during SendScheduledDelayedLeaveEvent. Falling back to SendLeaveEvent",
                    e,
                );
                return createInsertActionUpdate(repeatActionType);
            });
    }

    protected clientSendMembership: (
        myMembership: RtcMembershipData | SessionMembershipData | EmptyObject,
    ) => Promise<ISendEventResponse> = (myMembership) => {
        return this.client.sendStateEvent(
            this.room.roomId,
            EventType.GroupCallMemberPrefix,
            myMembership as EmptyObject | SessionMembershipData,
            this.stateKey,
        );
    };

    /** Sends the event that marks our membership as left. */
    protected clientSendLeaveMembership: () => Promise<ISendEventResponse> = () => this.clientSendMembership({});

    private async sendJoinEvent(): Promise<ActionUpdate> {
        const myMembership = this.makeMyMembership(this.membershipEventExpiryMs);
        return await this.clientSendMembership(myMembership)
            .then(() => {
                this.setAndEmitProbablyLeft(false);
                this.state.startTime = Date.now();
                this.state.membershipExpiryTs = this.membershipExpiryTsOf(myMembership);
                // The next update should already use twice the membershipEventExpiryTimeout
                this.state.expireUpdateIterations = 1;
                this.state.hasMemberStateEvent = true;
                this.resetRateLimitCounter(MembershipActionType.SendJoinEvent);
                // A successful (re-)join is a fresh membership: failures accumulated by the previous one
                // (e.g. delayed event restarts that timed out before the server sent our leave) must not carry over.
                this.state.networkErrorRetries.clear();
                // An UpdateExpiry action might be left over from a previous join event.
                // We can reach sendJoinEvent when the delayed leave event gets send by the HS.
                // The branch where we might have a leftover UpdateExpiry action is:
                // RestartDelayedEvent (cannot find it, server removed it)
                // -> SendDelayedEvent (send new delayed event)
                // -> SendJoinEvent (here with a still scheduled UpdateExpiry action)
                const actionsWithoutUpdateExpiry = this.scheduler.actions.filter(
                    (a) =>
                        a.type !== MembershipActionType.UpdateExpiry && // A new UpdateExpiry action with an updated will be scheduled,
                        a.type !== MembershipActionType.SendJoinEvent, // Manually remove the SendJoinEvent action,
                );
                return {
                    replace: [
                        ...actionsWithoutUpdateExpiry,
                        // To check if the delayed event is still there or got removed by inserting the stateEvent, we need to restart it.
                        { ts: Date.now(), type: MembershipActionType.RestartDelayedEvent },
                        {
                            ts: this.computeNextExpiryActionTs(this.state.expireUpdateIterations),
                            type: MembershipActionType.UpdateExpiry,
                        },
                    ],
                };
            })
            .catch((e) => {
                const update = this.actionUpdateFromErrors(e, MembershipActionType.SendJoinEvent, "sendStateEvent");
                if (update) return update;
                throw e;
            });
    }

    /**
     * The timestamp at which a membership we send stops being valid for other clients.
     *
     * State events are valid until `created_ts + expires`. `makeMyMembership` inherits `created_ts` from our previous
     * membership when we have one, otherwise the event's own timestamp counts.
     * @param sent the membership as we sent it
     */
    protected membershipExpiryTsOf(sent: SessionMembershipData | RtcMembershipData): number {
        const { created_ts: createdTs, expires } = sent as SessionMembershipData;
        return (createdTs ?? Date.now()) + (expires ?? DEFAULT_EXPIRE_DURATION);
    }

    /**
     * Gives up on our current membership and starts a fresh join.
     *
     * We forget our own membership so that the next state event does not inherit its `created_ts`. That would keep
     * the identity of the membership we are giving up while `expires` starts over from a single iteration, which can
     * put the absolute expiry in the past.
     * @param reason why we are not keeping the current membership. Only used for logging.
     */
    private rejoinFromScratch(reason: string): ActionUpdate {
        this.logger.warn(`Rejoining the session from scratch: ${reason}`);
        this.state.hasMemberStateEvent = false;
        this._ownMembership = undefined;
        return createReplaceActionUpdate(MembershipActionType.SendDelayedEvent);
    }

    /**
     * Schedules another attempt at the expiry update. Once our membership has expired we stop trying to keep it alive
     * and rejoin instead, so that we never end up silently expired.
     * @param delayMs how long to wait before trying again. Clamped so that we always get a last attempt at the moment
     * the membership expires, and never schedule one beyond it.
     * @param reason why we cannot update the expiry right now. Only used for logging.
     * @param resendDelayedEvent whether to schedule a replacement delayed leave event first, with the retry running
     * right after it.
     */
    private deferExpiryUpdate(
        delayMs: number,
        reason: string,
        { resendDelayedEvent = false }: { resendDelayedEvent?: boolean } = {},
    ): ActionUpdate {
        const remainingMs = this.state.membershipExpiryTs - Date.now();
        if (remainingMs <= 0) {
            return this.rejoinFromScratch(`${reason}, and the membership expired while we were trying`);
        }
        const retry: Action = {
            ts: Date.now() + Math.min(delayMs, remainingMs),
            type: MembershipActionType.UpdateExpiry,
        };
        if (!resendDelayedEvent) return { insert: [retry] };

        // Actions with the same timestamp run in insertion order, so the retry gets its turn after the replacement.
        //
        // The periodic `RestartDelayedEvent` that is still queued has to go, like `sendJoinEvent` does it: sending
        // the delayed event schedules the one restart loop we want, and a leftover one would either start a second
        // loop, or, while the replacement is still pending, queue a second `SendDelayedEvent` that cancels the
        // replacement and `replace`s the retry out of the queue.
        const otherActions = this.scheduler.actions.filter(
            (a) => a.type !== MembershipActionType.RestartDelayedEvent && a.type !== MembershipActionType.UpdateExpiry,
        );
        return { replace: [...otherActions, { ts: Date.now(), type: MembershipActionType.SendDelayedEvent }, retry] };
    }

    /**
     * Makes sure a delayed leave event is scheduled that will outlive the membership update we are about to send.
     *
     * Re-sending our membership is only safe while our delayed leave event is still scheduled: if the server has
     * already sent it (e.g. because the device was asleep and no restarts reached the server), the membership we
     * would send would come back to life without any delayed leave event to clean it up, and stay until `expires`
     * runs out. So we restart the delayed event first. A success guarantees it will outlive the membership update;
     * if it is gone instead, we have to work out why.
     * @returns `undefined` if the membership can be sent, otherwise the action to take instead.
     */
    private async ensureDelayedLeaveEventProtectsMembership(): Promise<ActionUpdate | undefined> {
        if (!this.state.delayId) return this.waitForPendingDelayedLeaveEvent();

        const outcome = await this.tryRestartDelayedEvent(this.state.delayId);
        // `"ok"` and `"unsupported"` both let us go ahead: either the delayed leave event was just restarted, or
        // there is none that could have removed our membership in the first place.
        if (outcome === "ok" || outcome === "unsupported") return undefined;
        if (outcome === "gone") return this.recoverFromGoneDelayedLeaveEvent();
        return this.recoverFromFailedDelayedLeaveEventRestart(outcome.error);
    }

    /**
     * Without a delay id, a `SendDelayedEvent` action may be queued that has not succeeded yet. Then we wait for it
     * rather than put the membership back on the server with nothing to clean it up. The retry gets the same
     * timestamp, and actions with the same timestamp run in insertion order, so it runs right after that attempt:
     * straight away if the delayed event is there, or to wait for the next attempt if it rescheduled.
     *
     * Without such an action queued we are not using delayed events at all, because the homeserver does not support
     * them. Then there is also no delayed leave event that could have removed our membership, and nothing to protect
     * it from.
     * @returns `undefined` if the membership can be sent, otherwise the deferred expiry update.
     */
    private waitForPendingDelayedLeaveEvent(): ActionUpdate | undefined {
        const pending = this.scheduler.actions.find((a) => a.type === MembershipActionType.SendDelayedEvent);
        if (!pending) return undefined;
        return this.deferExpiryUpdate(Math.max(0, pending.ts - Date.now()), "no delayed leave event is scheduled");
    }

    /**
     * The server does not know our delayed leave event anymore. Whether it sent it or lost it decides whether we
     * still have a membership to extend.
     */
    private recoverFromGoneDelayedLeaveEvent(): ActionUpdate {
        if (this.state.expectedServerDelayLeaveTs !== undefined && this.state.expectedServerDelayLeaveTs > Date.now()) {
            // It is too early for the server to have sent the delayed leave event, so it must have been cancelled or
            // lost instead (e.g. by a homeserver lacking https://github.com/element-hq/synapse/pull/17810 when our
            // last state event landed). Our membership is still there and only needs a new delayed event, so we
            // schedule one and pick the expiry update back up right after it.
            return this.deferExpiryUpdate(0, "the delayed leave event was cancelled or lost", {
                resendDelayedEvent: true,
            });
        }
        // The delayed leave event has been sent, which also means our membership is gone.
        return this.rejoinFromScratch("the server already sent our delayed leave event");
    }

    /**
     * Restarting our delayed leave event failed with something other than the delayed event being gone.
     * @param error what the restart failed with
     * @returns `undefined` if the membership can be sent regardless, otherwise the action to take instead.
     * @throws the error if it is not one we retry on.
     */
    private recoverFromFailedDelayedLeaveEventRestart(error: unknown): ActionUpdate | undefined {
        // The retry budget belongs to the restart, but what we need to repeat is the expiry update.
        const update = this.actionUpdateFromErrors(
            error,
            MembershipActionType.RestartDelayedEvent,
            "restartScheduledDelayedEvent",
        );
        if (!update) throw error;

        // A transient failure does not mean the delayed leave event is not there. What we need for the update to be
        // safe is that it is still pending when the update lands, and `expectedServerDelayLeaveTs` tells us that:
        // while it is comfortably in the future, the restart was only a refresh we can do without, and the
        // `RestartDelayedEvent` loop will make up for it. Only a stale timestamp leaves us guessing.
        const durationUntilServerDelayedLeave = (this.state.expectedServerDelayLeaveTs ?? 0) - Date.now();
        if (durationUntilServerDelayedLeave > this.delayedLeaveEventRestartLocalTimeoutMs) {
            this.logger.warn(
                "Could not restart the delayed leave event before extending `expires`, going ahead since it is still pending",
                error,
            );
            return undefined;
        }
        const retryTs = "insert" in update ? update.insert[0].ts : Date.now();
        return this.deferExpiryUpdate(Math.max(0, retryTs - Date.now()), "restarting the delayed leave event failed");
    }

    private async updateExpiryOnJoinedEvent(): Promise<ActionUpdate> {
        const protection = await this.ensureDelayedLeaveEventProtectsMembership();
        if (protection) return protection;

        const nextExpireUpdateIteration = this.state.expireUpdateIterations + 1;
        const myMembership = this.makeMyMembership(this.membershipEventExpiryMs * nextExpireUpdateIteration);
        return await this.clientSendMembership(myMembership)
            .then(() => {
                // Success, we reset retries and schedule update.
                this.resetRateLimitCounter(MembershipActionType.UpdateExpiry);
                this.state.expireUpdateIterations = nextExpireUpdateIteration;
                this.state.membershipExpiryTs = this.membershipExpiryTsOf(myMembership);
                return {
                    insert: [
                        {
                            ts: this.computeNextExpiryActionTs(nextExpireUpdateIteration),
                            type: MembershipActionType.UpdateExpiry,
                        },
                    ],
                };
            })
            .catch((e) => {
                const update = this.actionUpdateFromErrors(e, MembershipActionType.UpdateExpiry, "sendStateEvent");
                if (update) return update;

                throw e;
            });
    }
    private async sendFallbackLeaveEvent(): Promise<ActionUpdate> {
        return await this.clientSendLeaveMembership()
            .then(() => {
                this.resetRateLimitCounter(MembershipActionType.SendLeaveEvent);
                this.state.hasMemberStateEvent = false;
                return { replace: [] };
            })
            .catch((e) => {
                const update = this.actionUpdateFromErrors(e, MembershipActionType.SendLeaveEvent, "sendStateEvent");
                if (update) return update;
                throw e;
            });
    }

    // HELPERS
    /**
     * this creates `${localUserId}_${localDeviceId}_${this.slotDescription.application}${this.slotDescription.id}`
     * which is not compatible with membershipID of session type member events. They have to be `${localUserId}:${localDeviceId}`
     */
    private makeMembershipStateKey(localUserId: string, localDeviceId: string): string {
        // INFO_SLOT_ID_LEGACY_CASE  (search for all occurances of this INFO to get the full picture)
        // Revert back to "" just for the state key (state keys are always legacy. we use sticky events for non legacy events)
        const application = this.slotDescription.application;
        const needsEmptyStringRoomFix = application === "m.call" && this.slotDescription.id === "ROOM";
        const slotId = needsEmptyStringRoomFix ? "" : this.slotDescription.id;
        const stateKey = `${localUserId}_${localDeviceId}_${application}${slotId}`;
        if (/^org\.matrix\.msc(3757|3779)\b/.exec(this.room.getVersion())) {
            return stateKey;
        } else {
            return `_${stateKey}`;
        }
    }

    /**
     * Constructs our own membership
     * @returns Only returns `SessionMembershipData`
     */
    protected makeMyMembership(expires: number): SessionMembershipData | RtcMembershipData {
        const ownMembership = this.ownMembership;
        const needsEmptyStringRoomFix =
            this.slotDescription.application === "m.call" && this.slotDescription.id === "ROOM";

        return {
            // Legacy memberships have no application object, so the
            // application's data sits at the top level, under the fields
            // this manager owns
            ...this.applicationData,
            "application": this.slotDescription.application,
            // INFO_SLOT_ID_LEGACY_CASE  (search for all occurances of this INFO to get the full picture)
            // Revert back to "" just for the sending the event.
            "call_id": needsEmptyStringRoomFix ? "" : this.slotDescription.id,
            "scope": "m.room",
            "device_id": this.deviceId,
            // DO NOT use this.memberId here since that is the state key (using application...)
            // But for session events we use the colon seperated userId and deviceId. The SFU will automatically
            // assign those values to the media participant for those versions.
            "membershipID": `${this.userId}:${this.deviceId}`,
            expires,
            // Only include the unstable intent property on legacy state events.
            "m.call.intent": toUnstableCallIntent(this.callIntent),
            ...(this.callCapabilities !== undefined ? { capabilities: this.callCapabilities } : {}),
            "focus_active": { type: "livekit", focus_selection: "multi_sfu" } as const,
            // Always publish LiveKit transports under the legacy `livekit` type. Clients that only know `livekit` use the
            // first preferred focus via CallMembership.getTransport. Ruma-based clients that only know `livekit` fail to
            // parse the whole membership if it contains `m.livekit`.
            "foci_preferred": this.publishedTransports.map((t) =>
                isUnstableLivekitTransport(t) ? { ...t, type: LEGACY_LIVEKIT_TRANSPORT_TYPE } : t,
            ),
            ...(ownMembership !== undefined ? { created_ts: ownMembership.createdTs() } : undefined),
        };
    }

    // Error checks and handlers

    /**
     * Check if its a NOT_FOUND error
     * @param error the error causing this handler check/execution
     * @returns true if its a not found error
     */
    private isNotFoundError(error: unknown): boolean {
        return error instanceof MatrixError && error.errcode === "M_NOT_FOUND";
    }

    /**
     * Check if its a 409 (conflict) error.
     * A homeserver answers a delayed event management action (restart, cancel, send) with a 409 if the delayed event
     * is already finalised with an outcome that conflicts with the action
     * (MSC4140 — https://github.com/matrix-org/matrix-spec-proposals/blob/main/proposals/4140-delayed-events-futures.md).
     * The MSC does not mandate an errcode for this case, so we only check the http status.
     * @param error the error causing this handler check/execution
     * @returns true if its a conflict error
     */
    private isConflictError(error: unknown): boolean {
        return error instanceof HTTPError && error.httpStatus === 409;
    }

    /**
     * Check if the error tells us that the delayed event we tried to manage is gone: either the homeserver does not
     * know about it anymore (404) or it is already finalised with an outcome that conflicts with our action (409).
     * In both cases the delayed event will not do what we asked, so the `delayId` is stale and needs to be replaced.
     * @param error the error causing this handler check/execution
     * @returns true if the delayed event is gone
     */
    private isDelayedEventGoneError(error: unknown): boolean {
        return this.isNotFoundError(error) || this.isConflictError(error);
    }

    /**
     * Check if the server rejected the delay of a delayed event for exceeding its maximum
     * @param error the error causing this handler check/execution
     * @returns true if its a delay too large error
     */
    private isDelayTooLargeError(error: unknown): boolean {
        return (
            error instanceof MatrixError &&
            (error.errcode === "M_DELAY_TOO_LARGE" || error.errcode === "ORG.MATRIX.MSC4140_DELAY_TOO_LARGE")
        );
    }

    /**
     * Apply the limits of the delayed events capability ([MSC4140](https://github.com/matrix-org/matrix-spec-proposals/blob/main/proposals/4140-delayed-events-futures.md))
     * by clamping the delay of the delayed leave event to the advertised maximum.
     * @param capabilities the homeserver capabilities, or undefined if they are not known.
     * @returns false if the capabilities do not advertise delayed events or say that they are disabled, true
     * otherwise (also if the capabilities are not known).
     */
    private applyDelayedEventsCapability(capabilities: Capabilities | undefined): boolean {
        if (!capabilities) return true;
        const capability = capabilities["m.delayed_events"] ?? capabilities["org.matrix.msc4140.delayed_events"];
        if (!capability) return false;
        // A `0` in either field means that delayed events are disabled.
        if (capability.max_delay_ms === 0 || capability.max_scheduled === 0) return false;

        const maxDelayAllowed = capability.max_delay_ms;
        if (this.delayedLeaveEventDelayMs > maxDelayAllowed) {
            this.logger.info(`Clamping the delayed leave event delay to the server maximum of ${maxDelayAllowed}ms`);
            this.delayedLeaveEventDelayMsOverride = maxDelayAllowed;
        }
        return true;
    }

    /**
     * Check if this is a DelayExceeded timeout and update the TimeoutOverride for the next try
     * @param error the error causing this handler check/execution
     * @returns true if its a delay exceeded error and we updated the local TimeoutOverride
     */
    private async manageMaxDelayExceededSituation(error: unknown): Promise<boolean> {
        if (!(error instanceof MatrixError)) return false;

        if (error.errcode === "M_UNKNOWN" && error.data["org.matrix.msc4140.errcode"] === "M_MAX_DELAY_EXCEEDED") {
            // Error format of Synapse before 1.157.0, which carries the limit.
            // TODO: Remove this branch once Synapse before 1.157.0 is no longer deployed (to revisit from 2026-11-18).
            const maxDelayAllowed = error.data["org.matrix.msc4140.max_delay"];
            if (typeof maxDelayAllowed === "number" && this.delayedLeaveEventDelayMs > maxDelayAllowed) {
                this.delayedLeaveEventDelayMsOverride = maxDelayAllowed;
            }
            this.logger.warn("Retry sending delayed disconnection event due to server timeout limitations:", error);
            return true;
        }

        if (this.isDelayTooLargeError(error)) {
            // The error does not carry the limit. It is advertised in the capabilities.
            const previousDelay = this.delayedLeaveEventDelayMs;
            let capabilities: Capabilities | undefined;
            if (Date.now() >= this.capabilitiesUnreachableUntil) {
                try {
                    capabilities = await this.client.fetchCapabilities();
                } catch (e) {
                    // This is expected in widget mode where the client cannot talk to the homeserver.
                    // TODO: Get the delayed events capability through the widget API instead, and remove the halving
                    // fallback below.
                    this.logger.info("Could not get the server capabilities to read the maximum delay:", e);
                    if (
                        e instanceof HTTPError &&
                        e.httpStatus !== undefined &&
                        e.httpStatus >= 400 &&
                        e.httpStatus < 500 &&
                        e.httpStatus !== 429
                    ) {
                        this.capabilitiesUnreachableUntil = Date.now() + CAPABILITIES_UNREACHABLE_DURATION_MS;
                    }
                }
            }
            if (!this.applyDelayedEventsCapability(capabilities)) return false;

            if (this.delayedLeaveEventDelayMs >= previousDelay) {
                // We do not know the limit (or it is not the one the server enforces): halve the delay until the server
                // accepts it. We give up once the event would time out before we get to restart it.
                const halvedDelay = Math.floor(previousDelay / 2);
                if (halvedDelay <= this.delayedLeaveEventRestartMs) return false;
                this.delayedLeaveEventDelayMsOverride = halvedDelay;
            }
            this.logger.warn("Retry sending delayed disconnection event due to server timeout limitations:", error);
            return true;
        }
        return false;
    }

    protected actionUpdateFromErrors(
        error: unknown,
        type: MembershipActionType,
        method: string,
    ): ActionUpdate | undefined {
        const updateLimit = this.actionUpdateFromRateLimitError(error, method, type);
        if (updateLimit) return updateLimit;
        const updateNetwork = this.actionUpdateFromNetworkErrorRetry(error, type);
        if (updateNetwork) return updateNetwork;
    }
    /**
     * Check if we have a rate limit error and schedule the same action again if we dont exceed the rate limit retry count yet.
     * @param error the error causing this handler check/execution
     * @param method the method used for the throw message
     * @param type which MembershipActionType we reschedule because of a rate limit.
     * @throws If it is a rate limit error and the retry count got exceeded
     * @returns Returns true if we handled the error by rescheduling the correct next action.
     * Returns false if it is not a network error.
     */
    private actionUpdateFromRateLimitError(
        error: unknown,
        method: string,
        type: MembershipActionType,
    ): ActionUpdate | undefined {
        // "Is rate limit"-boundary
        if (!((error instanceof HTTPError || error instanceof MatrixError) && error.isRateLimitError())) {
            return undefined;
        }

        // retry boundary
        const rateLimitRetries = this.state.rateLimitRetries.get(type) ?? 0;
        if (rateLimitRetries < this.maximumRateLimitRetryCount) {
            let resendDelay: number;
            const defaultMs = 5000;
            try {
                resendDelay = error.getRetryAfterMs() ?? defaultMs;
                this.logger.info(`Rate limited by server, retrying in ${resendDelay}ms`);
            } catch (e) {
                this.logger.warn(
                    `Error while retrieving a rate-limit retry delay, retrying after default delay of ${defaultMs}`,
                    e,
                );
                resendDelay = defaultMs;
            }
            this.state.rateLimitRetries.set(type, rateLimitRetries + 1);
            return createInsertActionUpdate(type, resendDelay);
        }

        throw Error("Exceeded maximum retries for " + type + " attempts (client." + method + ")", { cause: error });
    }

    /**
     * FIXME Don't Check the error and retry the same MembershipAction again in the configured time and for the configured retry count.
     * @param error the error causing this handler check/execution
     * @param type the action type that we need to repeat because of the error
     * @throws If it is a network error and the retry count got exceeded
     * @returns
     * Returns true if we handled the error by rescheduling the correct next action.
     * Returns false if it is not a network error.
     */
    private actionUpdateFromNetworkErrorRetry(error: unknown, type: MembershipActionType): ActionUpdate | undefined {
        // "Is a network error"-boundary
        const retries = this.state.networkErrorRetries.get(type) ?? 0;

        // Strings for error logging
        const retryDurationString = this.networkErrorRetryMs / 1000 + "s";
        const retryCounterString = "(" + retries + "/" + this.maximumNetworkErrorRetryCount + ")";

        // Variables for scheduling the new event
        const retryDuration = this.networkErrorRetryMs;

        if (error instanceof Error && error.name === "AbortError") {
            // A local timeout means the server accepted the request but is slow to answer. Retry immediately and
            // do not count it towards the fatal retry limit: the server's delayed leave already bounds how long a
            // stalled restart can go unnoticed, and the resulting forced re-join recovers the membership. Giving
            // up here would only replace a temporary media pause with a "connection lost" error for the user.
            this.logger.warn("Network local timeout error while sending event, immediate retry", error);
            return createInsertActionUpdate(type, 0);
        } else if (error instanceof Error && error.message.includes("updating delayed event")) {
            // TODO: We do not want error message matching here but instead the error should be a typed HTTPError
            // and be handled below automatically (the same as in the SPA case).
            //
            // The error originates because of https://github.com/matrix-org/matrix-widget-api/blob/5d81d4a26ff69e4bd3ddc79a884c9527999fb2f4/src/ClientWidgetApi.ts#L698-L701
            // uses `e` instance of HttpError (and not MatrixError)
            // The element web widget driver (only checks for MatrixError) is then failing to process (`processError`) it as a typed error: https://github.com/element-hq/element-web/blob/471712cbf06a067e5499bd5d2d7a75f693d9a12d/src/stores/widgets/StopGapWidgetDriver.ts#L711-L715
            // So it will not call: `error.asWidgetApiErrorData()` which is also missing for `HttpError`
            //
            // A proper fix would be to either find a place to convert the `HttpError` into a `MatrixError` and the `processError`
            // method to handle it as expected or to adjust `processError` to also process `HttpError`'s.
            this.logger.warn(
                "delayed event update timeout error, retrying in " + retryDurationString + " " + retryCounterString,
                error,
            );
        } else if (error instanceof ConnectionError) {
            this.logger.warn(
                "Network connection error while sending event, retrying in " +
                    retryDurationString +
                    " " +
                    retryCounterString,
                error,
            );
        } else if (
            (error instanceof HTTPError || error instanceof MatrixError) &&
            typeof error.httpStatus === "number" &&
            error.httpStatus >= 500 &&
            error.httpStatus < 600
        ) {
            this.logger.warn(
                "Server error while sending event, retrying in " + retryDurationString + " " + retryCounterString,
                error,
            );
        } else {
            return undefined;
        }

        // retry boundary
        if (retries < this.maximumNetworkErrorRetryCount) {
            this.state.networkErrorRetries.set(type, retries + 1);
            return createInsertActionUpdate(type, retryDuration);
        }

        // Failure
        throw Error(
            "Reached maximum (" + this.maximumNetworkErrorRetryCount + ") retries cause by: " + (error as Error),
        );
    }

    /**
     * Check if its an UnsupportedDelayedEventsEndpointError and which implies that we cannot do any delayed event logic
     * @param error The error to check
     * @returns true it its an UnsupportedDelayedEventsEndpointError
     */
    private isUnsupportedDelayedEndpoint(error: unknown): boolean {
        return error instanceof UnsupportedDelayedEventsEndpointError;
    }

    private resetRateLimitCounter(type: MembershipActionType): void {
        this.state.rateLimitRetries.set(type, 0);
        this.state.networkErrorRetries.set(type, 0);
    }

    public get status(): Status {
        const actions = this.scheduler.actions;
        if (actions.length === 1) {
            const { type } = actions[0];
            switch (type) {
                case MembershipActionType.SendDelayedEvent:
                case MembershipActionType.SendJoinEvent:
                    return Status.Connecting;
                case MembershipActionType.UpdateExpiry: // where no delayed events
                    return Status.Connected;
                case MembershipActionType.SendScheduledDelayedLeaveEvent:
                case MembershipActionType.SendLeaveEvent:
                    return Status.Disconnecting;
                default:
                // pass through as not expected
            }
        } else if (actions.length === 2) {
            const types = actions.map((a) => a.type);
            // normal state for connected with delayed events
            if (
                (types.includes(MembershipActionType.RestartDelayedEvent) ||
                    (types.includes(MembershipActionType.SendDelayedEvent) && this.state.hasMemberStateEvent)) &&
                types.includes(MembershipActionType.UpdateExpiry)
            ) {
                return Status.Connected;
            }
        } else if (actions.length === 3) {
            const types = actions.map((a) => a.type);
            // It is a correct connected state if we already schedule the next Restart but have not yet cleaned up
            // the current restart.
            if (
                types.filter((t) => t === MembershipActionType.RestartDelayedEvent).length === 2 &&
                types.includes(MembershipActionType.UpdateExpiry)
            ) {
                return Status.Connected;
            }
        }

        if (!this.scheduler.running) {
            return Status.Disconnected;
        }

        this.logger.error("MembershipManager has an unknown state. Actions: ", actions);
        return Status.Unknown;
    }

    public get probablyLeft(): boolean {
        return this.state.probablyLeft;
    }
    public get delayId(): string | undefined {
        return this.state.delayId;
    }
}

/**
 * Implementation of the Membership manager that uses sticky events
 * rather than state events.
 */
export class StickyEventMembershipManager extends MembershipManager {
    public constructor(
        joinConfig: (SessionConfig & MembershipConfig) | undefined,
        room: Pick<Room, "getLiveTimeline" | "roomId" | "getVersion">,
        private readonly clientWithSticky: MembershipManagerClient &
            Pick<MatrixClient, "_unstable_sendStickyEvent" | "_unstable_sendStickyDelayedEvent">,
        sessionDescription: SlotDescription,
        // this needs to become a uuid so that consecutive join/leaves result in a key rotation.
        // we keep it as a string for now for backwards compatibility.
        private readonly memberId: string,
        parentLogger?: Logger,
    ) {
        super(joinConfig, room, clientWithSticky, sessionDescription, parentLogger);
    }

    protected clientSendDelayedDisconnectMembership: () => Promise<SendDelayedEventResponse> = () =>
        this.clientWithSticky._unstable_sendStickyDelayedEvent(
            this.room.roomId,
            MEMBERSHIP_STICKY_DURATION_MS,
            this.delayedLeaveEventDelayMs,
            null,
            EventType.RTCMembershipStable,
            this.makeMyLeftMembership(),
        );

    protected clientSendMembership: (
        myMembership: RtcMembershipData | SessionMembershipData | EmptyObject,
    ) => Promise<ISendEventResponse> = (myMembership) => {
        return this.clientWithSticky._unstable_sendStickyEvent(
            this.room.roomId,
            MEMBERSHIP_STICKY_DURATION_MS,
            null,
            EventType.RTCMembershipStable,
            { ...(myMembership as RtcMembershipData), msc4354_sticky_key: this.memberId },
        );
    };

    protected clientSendLeaveMembership: () => Promise<ISendEventResponse> = () =>
        this.clientWithSticky._unstable_sendStickyEvent(
            this.room.roomId,
            MEMBERSHIP_STICKY_DURATION_MS,
            null,
            EventType.RTCMembershipStable,
            this.makeMyLeftMembership(),
        );

    private static nameMap = new Map([
        ["sendStateEvent", "_unstable_sendStickyEvent"],
        ["sendDelayedStateEvent", "_unstable_sendStickyDelayedEvent"],
    ]);
    protected actionUpdateFromErrors(e: unknown, t: MembershipActionType, m: string): ActionUpdate | undefined {
        return super.actionUpdateFromErrors(e, t, StickyEventMembershipManager.nameMap.get(m) ?? "unknown");
    }

    /** A sticky event vanishes `MEMBERSHIP_STICKY_DURATION_MS` after it was sent, whatever its content says. */
    protected membershipExpiryTsOf(): number {
        return Date.now() + MEMBERSHIP_STICKY_DURATION_MS;
    }

    /**
     *
     * @returns Only returns `RtcMembershipData`
     */
    protected makeMyMembership(): RtcMembershipData {
        return {
            application: {
                ...this.applicationData,
                type: this.slotDescription.application,
                ...(this.callIntent ? { intent: this.callIntent } : {}),
                ...(this.callCapabilities !== undefined ? { capabilities: this.callCapabilities } : {}),
            },
            slot_id: computeSlotId(this.slotDescription),
            transports: {
                // Publish LiveKit transports under the stable `m.livekit` type only. Callers may still list the
                // same transport under both the legacy and the stable type, so drop the duplicates this creates.
                published: this.publishedTransports
                    .map((t) => (isUnstableLivekitTransport(t) ? { ...t, type: LIVEKIT_TRANSPORT_TYPE } : t))
                    .filter((t, index, all) => all.findIndex((other) => deepCompare(other, t)) === index),
                can_subscribe: [LIVEKIT_TRANSPORT_TYPE],
            },
            member: { device_id: this.deviceId, user_id: this.userId, id: this.memberId, membership: "join" },
        };
    }

    /**
     * The content of the `m.rtc.member` event that marks our membership as left.
     */
    protected makeMyLeftMembership(): RtcLeftMembershipData {
        return {
            slot_id: computeSlotId(this.slotDescription),
            member: { id: this.memberId, membership: "leave" },
            msc4354_sticky_key: this.memberId,
        };
    }
}
