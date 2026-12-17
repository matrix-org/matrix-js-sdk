/*
Copyright 2025 The Matrix.org Foundation C.I.C.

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

import * as utils from "../test-utils/test-utils";
import { type IActionsObject, PushProcessor } from "../../src/pushprocessor";
import {
    ConditionKind,
    EventType,
    type IContent,
    type IPushRule,
    type MatrixClient,
    type MatrixEvent,
    PushRuleActionName,
    RuleId,
    TweakName,
} from "../../src";
import { mockClientMethodsUser } from "../test-utils/client";
import { logger } from "../../src/logger.ts";
import { MAX_GLOB_PATTERN_LENGTH } from "../../src/utils.ts";

const msc3914RoomCallRule: IPushRule = {
    rule_id: ".org.matrix.msc3914.rule.room.call",
    default: true,
    enabled: true,
    conditions: [
        {
            kind: ConditionKind.EventMatch,
            key: "type",
            pattern: "org.matrix.msc3401.call",
        },
        {
            kind: ConditionKind.CallStarted,
        },
    ],
    actions: [PushRuleActionName.Notify, { set_tweak: TweakName.Sound, value: "default" }],
};

describe("NotificationService", function () {
    const testUserId = "@ali:matrix.org";
    const testDisplayName = "Alice M";
    const testRoomId = "!fl1bb13:localhost";

    let testEvent: MatrixEvent;

    let pushProcessor: PushProcessor;

    let matrixClient: MatrixClient;

    beforeEach(function () {
        // These would be better if individual rules were configured in the tests themselves.
        matrixClient = {
            getRoom: function () {
                return {
                    currentState: {
                        getMember: function () {
                            return {
                                name: testDisplayName,
                            };
                        },
                        getJoinedMemberCount: function () {
                            return 0;
                        },
                        members: {},
                    },
                };
            },
            ...mockClientMethodsUser(testUserId),
            supportsIntentionalMentions: () => true,
            pushRules: {
                device: {},
                global: {
                    content: [
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "sound",
                                    value: "default",
                                },
                                {
                                    set_tweak: "highlight",
                                },
                            ],
                            enabled: true,
                            pattern: "ali",
                            rule_id: ".m.rule.contains_user_name",
                        },
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "sound",
                                    value: "default",
                                },
                                {
                                    set_tweak: "highlight",
                                },
                            ],
                            enabled: true,
                            pattern: "coffee",
                            rule_id: "coffee",
                        },
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "sound",
                                    value: "default",
                                },
                                {
                                    set_tweak: "highlight",
                                },
                            ],
                            enabled: true,
                            pattern: "foo*bar",
                            rule_id: "foobar",
                        },
                    ],
                    override: [
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "sound",
                                    value: "default",
                                },
                                {
                                    set_tweak: "highlight",
                                },
                            ],
                            conditions: [
                                {
                                    kind: "contains_display_name",
                                },
                            ],
                            enabled: true,
                            default: true,
                            rule_id: ".m.rule.contains_display_name",
                        },
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "sound",
                                    value: "default",
                                },
                            ],
                            conditions: [
                                {
                                    is: "2",
                                    kind: "room_member_count",
                                },
                            ],
                            enabled: true,
                            rule_id: ".m.rule.room_one_to_one",
                        },
                    ],
                    room: [],
                    sender: [],
                    underride: [
                        msc3914RoomCallRule,
                        {
                            actions: ["dont-notify"],
                            conditions: [
                                {
                                    key: "content.msgtype",
                                    kind: "event_match",
                                    pattern: "m.notice",
                                },
                            ],
                            enabled: true,
                            rule_id: ".m.rule.suppress_notices",
                        },
                        {
                            actions: [
                                "notify",
                                {
                                    set_tweak: "highlight",
                                    value: false,
                                },
                            ],
                            conditions: [],
                            enabled: true,
                            rule_id: ".m.rule.fallback",
                        },
                    ],
                },
            },
        } as unknown as MatrixClient;

        testEvent = utils.mkEvent({
            type: "m.room.message",
            room: testRoomId,
            user: "@alfred:localhost",
            event: true,
            content: {
                body: "",
                msgtype: "m.text",
            },
        });
        matrixClient.pushRules = PushProcessor.rewriteDefaultRules(logger, matrixClient.pushRules!);
        pushProcessor = new PushProcessor(matrixClient);
    });

    // User IDs

    it("should bing on a user ID.", function () {
        testEvent.event.content!.body = "Hello @ali:matrix.org, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on a partial user ID with an @.", function () {
        testEvent.event.content!.body = "Hello @ali, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on a partial user ID without @.", function () {
        testEvent.event.content!.body = "Hello ali, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on a case-insensitive user ID.", function () {
        testEvent.event.content!.body = "Hello @AlI:matrix.org, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    // Display names

    it("should bing on a display name.", function () {
        testEvent.event.content!.body = "Hello Alice M, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on a case-insensitive display name.", function () {
        testEvent.event.content!.body = "Hello ALICE M, how are you?";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    // Bing words

    it("should bing on a bing word.", function () {
        testEvent.event.content!.body = "I really like coffee";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on case-insensitive bing words.", function () {
        testEvent.event.content!.body = "Coffee is great";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should bing on wildcard (.*) bing words.", function () {
        testEvent.event.content!.body = "It was foomahbar I think.";
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(true);
    });

    it("should match a single character with the ? wildcard", function () {
        const rule: IPushRule = {
            rule_id: "rule1",
            actions: [],
            conditions: [{ kind: ConditionKind.EventMatch, key: "content.body", pattern: "h?llo" }],
            default: false,
            enabled: true,
        };
        testEvent.event.content!.body = "hello there";
        expect(pushProcessor.ruleMatchesEvent(rule, testEvent)).toBe(true);
        testEvent.event.content!.body = "hllo there";
        expect(pushProcessor.ruleMatchesEvent(rule, testEvent)).toBe(false);
    });

    it("should not bing on room server ACL changes", function () {
        testEvent = utils.mkEvent({
            type: EventType.RoomServerAcl,
            room: testRoomId,
            user: "@alfred:localhost",
            skey: "",
            event: true,
            content: {},
        });

        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toBeFalsy();
        expect(actions.tweaks.sound).toBeFalsy();
        expect(actions.notify).toBeFalsy();
    });

    // invalid

    it("should gracefully handle bad input.", function () {
        // The following body is an object (not a string) and thus is invalid
        // for matching against.
        testEvent.event.content!.body = { foo: "bar" };
        const actions = pushProcessor.actionsForEvent(testEvent);
        expect(actions.tweaks.highlight).toEqual(false);
    });

    describe("event_match glob patterns", () => {
        const matches = (key: string, pattern: string, value: string): boolean => {
            const event = utils.mkEvent({
                type: "m.room.message",
                room: testRoomId,
                user: "@alfred:localhost",
                event: true,
                content: {
                    body: key === "content.body" ? value : "",
                    msgtype: "m.text",
                    value: key === "content.value" ? value : undefined,
                },
            });

            return pushProcessor.ruleMatchesEvent(
                {
                    rule_id: "glob-rule",
                    actions: [],
                    conditions: [{ kind: ConditionKind.EventMatch, key, pattern }],
                    default: false,
                    enabled: true,
                },
                event,
            );
        };

        it.each([
            ["requires word boundaries in a message body", "content.body", "he", "the", false],
            ["accepts word boundaries in a message body", "content.body", "he", "the he!", true],
            ["does not substring-match a non-body property", "content.value", "foo", "prefix foo suffix", false],
        ])("%s", (_, key, pattern, value, expected) => {
            expect(matches(key, pattern, value)).toBe(expected);
        });

        it("does not evaluate an over-long pattern", () => {
            const overLongPattern = "a".repeat(MAX_GLOB_PATTERN_LENGTH + 1);
            expect(matches("content.body", overLongPattern, overLongPattern)).toBe(false);
        });

        it("handles an alternating-wildcard near-match without regex backtracking", () => {
            const pattern = "a*".repeat(20) + "b";
            expect(matches("content.body", pattern, "a".repeat(48) + "c")).toBe(false);
        });
    });

    it("a rule with no conditions matches every event.", function () {
        expect(
            pushProcessor.ruleMatchesEvent(
                {
                    rule_id: "rule1",
                    actions: [],
                    conditions: [],
                    default: false,
                    enabled: true,
                },
                testEvent,
            ),
        ).toBe(true);
        expect(
            pushProcessor.ruleMatchesEvent(
                {
                    rule_id: "rule1",
                    actions: [],
                    default: false,
                    enabled: true,
                },
                testEvent,
            ),
        ).toBe(true);
    });

    describe("group call started push rule", () => {
        beforeEach(() => {
            matrixClient.pushRules!.global.underride!.find((r) => r.rule_id === ".m.rule.fallback")!.enabled = false;
        });

        const getActionsForEvent = (prevContent: IContent, content: IContent): IActionsObject => {
            testEvent = utils.mkEvent({
                type: "org.matrix.msc3401.call",
                room: testRoomId,
                user: "@alice:foo",
                skey: "state_key",
                event: true,
                content: content,
                prev_content: prevContent,
            });

            return pushProcessor.actionsForEvent(testEvent);
        };

        const assertDoesNotify = (actions: IActionsObject): void => {
            expect(actions?.notify).toBeTruthy();
            expect(actions?.tweaks?.sound).toBeTruthy();
            expect(actions?.tweaks?.highlight).toBeFalsy();
        };

        const assertDoesNotNotify = (actions: IActionsObject): void => {
            expect(actions?.notify).toBeFalsy();
            expect(actions?.tweaks?.sound).toBeFalsy();
            expect(actions?.tweaks?.highlight).toBeFalsy();
        };

        // eslint-disable-next-line @vitest/expect-expect
        it.each(["m.ring", "m.prompt"])(
            "should notify when new group call event appears with %s intent",
            (intent: string) => {
                assertDoesNotify(
                    getActionsForEvent(
                        {},
                        {
                            "m.intent": intent,
                            "m.type": "m.voice",
                            "m.name": "Call",
                        },
                    ),
                );
            },
        );

        // eslint-disable-next-line @vitest/expect-expect
        it("should notify when a call is un-terminated", () => {
            assertDoesNotify(
                getActionsForEvent(
                    {
                        "m.intent": "m.ring",
                        "m.type": "m.voice",
                        "m.name": "Call",
                        "m.terminated": "All users left",
                    },
                    {
                        "m.intent": "m.ring",
                        "m.type": "m.voice",
                        "m.name": "Call",
                    },
                ),
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should not notify when call is terminated", () => {
            assertDoesNotNotify(
                getActionsForEvent(
                    {
                        "m.intent": "m.ring",
                        "m.type": "m.voice",
                        "m.name": "Call",
                    },
                    {
                        "m.intent": "m.ring",
                        "m.type": "m.voice",
                        "m.name": "Call",
                        "m.terminated": "All users left",
                    },
                ),
            );
        });

        // eslint-disable-next-line @vitest/expect-expect
        it("should ignore with m.room intent", () => {
            assertDoesNotNotify(
                getActionsForEvent(
                    {},
                    {
                        "m.intent": "m.room",
                        "m.type": "m.voice",
                        "m.name": "Call",
                    },
                ),
            );
        });

        describe("ignoring non-relevant state changes", () => {
            // eslint-disable-next-line @vitest/expect-expect
            it("should ignore intent changes", () => {
                assertDoesNotNotify(
                    getActionsForEvent(
                        {
                            "m.intent": "m.ring",
                            "m.type": "m.voice",
                            "m.name": "Call",
                        },
                        {
                            "m.intent": "m.ring",
                            "m.type": "m.video",
                            "m.name": "Call",
                        },
                    ),
                );
            });

            // eslint-disable-next-line @vitest/expect-expect
            it("should ignore name changes", () => {
                assertDoesNotNotify(
                    getActionsForEvent(
                        {
                            "m.intent": "m.ring",
                            "m.type": "m.voice",
                            "m.name": "Call",
                        },
                        {
                            "m.intent": "m.ring",
                            "m.type": "m.voice",
                            "m.name": "New call",
                        },
                    ),
                );
            });
        });
    });

    describe("Test exact event matching", () => {
        it.each([
            // Simple string matching.
            { value: "bar", eventValue: "bar", expected: true },
            // Matches are case-sensitive.
            { value: "bar", eventValue: "BAR", expected: false },
            // Matches must match the full string.
            { value: "bar", eventValue: "barbar", expected: false },
            // Values should not be type-coerced.
            { value: "bar", eventValue: true, expected: false },
            { value: "bar", eventValue: 1, expected: false },
            { value: "bar", eventValue: false, expected: false },
            // Boolean matching.
            { value: true, eventValue: true, expected: true },
            { value: false, eventValue: false, expected: true },
            // Types should not be coerced.
            { value: true, eventValue: "true", expected: false },
            { value: true, eventValue: 1, expected: false },
            { value: false, eventValue: null, expected: false },
            // Null matching.
            { value: null, eventValue: null, expected: true },
            // Types should not be coerced
            { value: null, eventValue: false, expected: false },
            { value: null, eventValue: 0, expected: false },
            { value: null, eventValue: "", expected: false },
            { value: null, eventValue: undefined, expected: false },
            // Compound values should never be matched.
            { value: "bar", eventValue: ["bar"], expected: false },
            { value: "bar", eventValue: { bar: true }, expected: false },
            { value: true, eventValue: [true], expected: false },
            { value: true, eventValue: { true: true }, expected: false },
            { value: null, eventValue: [], expected: false },
            { value: null, eventValue: {}, expected: false },
        ])("test $value against $eventValue", ({ value, eventValue, expected }) => {
            matrixClient.pushRules = {
                global: {
                    override: [
                        {
                            actions: [PushRuleActionName.Notify],
                            conditions: [
                                {
                                    kind: ConditionKind.EventPropertyIs,
                                    key: "content.foo",
                                    value: value,
                                },
                            ],
                            default: true,
                            enabled: true,
                            rule_id: ".m.rule.test",
                        },
                    ],
                },
            };

            testEvent = utils.mkEvent({
                type: "m.room.message",
                room: testRoomId,
                user: "@alfred:localhost",
                event: true,
                content: {
                    foo: eventValue,
                },
            });

            const actions = pushProcessor.actionsForEvent(testEvent);
            expect(!!actions?.notify).toBe(expected);
        });
    });

    describe("Test event property contains", () => {
        it.each([
            // Simple string matching.
            { value: "bar", eventValue: ["bar"], expected: true },
            // Matches are case-sensitive.
            { value: "bar", eventValue: ["BAR"], expected: false },
            // Values should not be type-coerced.
            { value: "bar", eventValue: [true], expected: false },
            { value: "bar", eventValue: [1], expected: false },
            { value: "bar", eventValue: [false], expected: false },
            // Boolean matching.
            { value: true, eventValue: [true], expected: true },
            { value: false, eventValue: [false], expected: true },
            // Types should not be coerced.
            { value: true, eventValue: ["true"], expected: false },
            { value: true, eventValue: [1], expected: false },
            { value: false, eventValue: [null], expected: false },
            // Null matching.
            { value: null, eventValue: [null], expected: true },
            // Types should not be coerced
            { value: null, eventValue: [false], expected: false },
            { value: null, eventValue: [0], expected: false },
            { value: null, eventValue: [""], expected: false },
            { value: null, eventValue: [undefined], expected: false },
            // Non-array or empty values should never be matched.
            { value: "bar", eventValue: "bar", expected: false },
            { value: "bar", eventValue: { bar: true }, expected: false },
            { value: true, eventValue: { true: true }, expected: false },
            { value: true, eventValue: true, expected: false },
            { value: null, eventValue: [], expected: false },
            { value: null, eventValue: {}, expected: false },
            { value: null, eventValue: null, expected: false },
            { value: null, eventValue: undefined, expected: false },
        ])("test $value against $eventValue", ({ value, eventValue, expected }) => {
            matrixClient.pushRules = {
                global: {
                    override: [
                        {
                            actions: [PushRuleActionName.Notify],
                            conditions: [
                                {
                                    kind: ConditionKind.EventPropertyContains,
                                    key: "content.foo",
                                    value: value,
                                },
                            ],
                            default: true,
                            enabled: true,
                            rule_id: ".m.rule.test",
                        },
                    ],
                },
            };

            testEvent = utils.mkEvent({
                type: "m.room.message",
                room: testRoomId,
                user: "@alfred:localhost",
                event: true,
                content: {
                    foo: eventValue,
                },
            });

            const actions = pushProcessor.actionsForEvent(testEvent);
            expect(actions?.notify).toBe(expected ? true : undefined);
        });
    });

    it.each([
        // The properly escaped key works.
        { key: "content.m\\.test.foo", pattern: "bar", expected: true },
        // An unescaped version does not match.
        { key: "content.m.test.foo", pattern: "bar", expected: false },
        // Over escaping does not match.
        { key: "content.m\\.test\\.foo", pattern: "bar", expected: false },
        // Escaping backslashes should match.
        { key: "content.m\\\\example", pattern: "baz", expected: true },
        // An unnecessary escape sequence leaves the backslash and still matches.
        { key: "content.m\\example", pattern: "baz", expected: true },
    ])("test against escaped dotted paths '$key'", ({ key, pattern, expected }) => {
        testEvent = utils.mkEvent({
            type: "m.room.message",
            room: testRoomId,
            user: "@alfred:localhost",
            event: true,
            content: {
                // A dot in the field name.
                "m.test": { foo: "bar" },
                // A backslash in a field name.
                "m\\example": "baz",
            },
        });

        expect(
            pushProcessor.ruleMatchesEvent(
                {
                    rule_id: "rule1",
                    actions: [],
                    conditions: [
                        {
                            kind: ConditionKind.EventMatch,
                            key: key,
                            pattern: pattern,
                        },
                    ],
                    default: false,
                    enabled: true,
                },
                testEvent,
            ),
        ).toBe(expected);
    });

    describe("getPushRuleById()", () => {
        it("returns null when rule id is not in rule set", () => {
            expect(pushProcessor.getPushRuleById("non-existant-rule")).toBeNull();
        });

        it("returns push rule when it is found in rule set", () => {
            expect(pushProcessor.getPushRuleById(".org.matrix.msc3914.rule.room.call")).toEqual(msc3914RoomCallRule);
        });
    });

    describe("getPushRuleAndKindById()", () => {
        it("returns null when rule id is not in rule set", () => {
            expect(pushProcessor.getPushRuleAndKindById("non-existant-rule")).toBeNull();
        });

        it("returns push rule when it is found in rule set", () => {
            expect(pushProcessor.getPushRuleAndKindById(".org.matrix.msc3914.rule.room.call")).toEqual({
                kind: "underride",
                rule: msc3914RoomCallRule,
            });
        });
    });

    describe("test intentional mentions behaviour", () => {
        it.each([RuleId.ContainsUserName, RuleId.ContainsDisplayName, RuleId.AtRoomNotification])(
            "Rule %s matches unless intentional mentions are enabled",
            (ruleId) => {
                const rule = {
                    rule_id: ruleId,
                    actions: [],
                    conditions: [],
                    default: false,
                    enabled: true,
                };
                expect(pushProcessor.ruleMatchesEvent(rule, testEvent)).toBe(true);

                // Add the mentions property to the event and the rule is now disabled.
                testEvent = utils.mkEvent({
                    type: "m.room.message",
                    room: testRoomId,
                    user: "@alfred:localhost",
                    event: true,
                    content: {
                        "body": "",
                        "msgtype": "m.text",
                        "m.mentions": {},
                    },
                });

                expect(pushProcessor.ruleMatchesEvent(rule, testEvent)).toBe(false);
            },
        );
    });
});

describe("Test PushProcessor.partsForDottedKey", function () {
    it.each([
        // A field with no dots.
        ["m", ["m"]],
        // Simple dotted fields.
        ["m.foo", ["m", "foo"]],
        ["m.foo.bar", ["m", "foo", "bar"]],
        // Backslash is used as an escape character.
        ["m\\.foo", ["m.foo"]],
        ["m\\\\.foo", ["m\\", "foo"]],
        ["m\\\\\\.foo", ["m\\.foo"]],
        ["m\\\\\\\\.foo", ["m\\\\", "foo"]],
        ["m\\foo", ["m\\foo"]],
        ["m\\\\foo", ["m\\foo"]],
        ["m\\\\\\foo", ["m\\\\foo"]],
        ["m\\\\\\\\foo", ["m\\\\foo"]],
        // Ensure that escapes at the end don't cause issues.
        ["m.foo\\", ["m", "foo\\"]],
        ["m.foo\\\\", ["m", "foo\\"]],
        ["m.foo\\.", ["m", "foo."]],
        ["m.foo\\\\.", ["m", "foo\\", ""]],
        ["m.foo\\\\\\.", ["m", "foo\\."]],
        // Empty parts (corresponding to properties which are an empty string) are allowed.
        [".m", ["", "m"]],
        ["..m", ["", "", "m"]],
        ["m.", ["m", ""]],
        ["m..", ["m", "", ""]],
        ["m..foo", ["m", "", "foo"]],
    ])("partsFotDottedKey for %s", (path: string, expected: string[]) => {
        expect(PushProcessor.partsForDottedKey(path)).toStrictEqual(expected);
    });
});

describe("rewriteDefaultRules", () => {
    it("should add default rules in the correct order", () => {
        const pushRules = PushProcessor.rewriteDefaultRules(logger, {
            device: {},
            global: {
                content: [],
                override: [
                    // Include user-defined push rules inbetween .m.rule.master and other default rules to assert they are maintained in-order.
                    {
                        rule_id: ".m.rule.master",
                        default: true,
                        enabled: false,
                        conditions: [],
                        actions: [],
                    },
                    {
                        actions: [
                            PushRuleActionName.Notify,
                            {
                                set_tweak: TweakName.Sound,
                                value: "default",
                            },
                            {
                                set_tweak: TweakName.Highlight,
                            },
                        ],
                        enabled: true,
                        pattern: "coffee",
                        rule_id: "coffee",
                        default: false,
                    },
                    {
                        actions: [
                            PushRuleActionName.Notify,
                            {
                                set_tweak: TweakName.Sound,
                                value: "default",
                            },
                            {
                                set_tweak: TweakName.Highlight,
                            },
                        ],
                        conditions: [
                            {
                                kind: ConditionKind.ContainsDisplayName,
                            },
                        ],
                        enabled: true,
                        default: true,
                        rule_id: ".m.rule.contains_display_name",
                    },
                    {
                        actions: [
                            PushRuleActionName.Notify,
                            {
                                set_tweak: TweakName.Sound,
                                value: "default",
                            },
                        ],
                        conditions: [
                            {
                                is: "2",
                                kind: ConditionKind.RoomMemberCount,
                            },
                        ],
                        enabled: true,
                        rule_id: ".m.rule.room_one_to_one",
                        default: true,
                    },
                ],
                room: [],
                sender: [],
                underride: [
                    {
                        actions: [
                            PushRuleActionName.Notify,
                            {
                                set_tweak: TweakName.Highlight,
                                value: false,
                            },
                        ],
                        conditions: [],
                        enabled: true,
                        rule_id: "user-defined",
                        default: false,
                    },
                    msc3914RoomCallRule,
                    {
                        actions: [
                            PushRuleActionName.Notify,
                            {
                                set_tweak: TweakName.Highlight,
                                value: false,
                            },
                        ],
                        conditions: [],
                        enabled: true,
                        rule_id: ".m.rule.fallback",
                        default: true,
                    },
                ],
            },
        });

        // By the time we get here, we expect the PushProcessor to have merged the new .m.rule.is_room_mention rule into the existing list of rules.
        // Check that has happened, and that it is in the right place.
        const containsDisplayNameRuleIdx = pushRules.global.override?.findIndex(
            (rule) => rule.rule_id === RuleId.ContainsDisplayName,
        );
        expect(containsDisplayNameRuleIdx).toBeGreaterThan(-1);
        const isRoomMentionRuleIdx = pushRules.global.override?.findIndex(
            (rule) => rule.rule_id === RuleId.IsRoomMention,
        );
        expect(isRoomMentionRuleIdx).toBeGreaterThan(-1);
        const mReactionRuleIdx = pushRules.global.override?.findIndex((rule) => rule.rule_id === ".m.rule.reaction");
        expect(mReactionRuleIdx).toBeGreaterThan(-1);

        expect(containsDisplayNameRuleIdx).toBeLessThan(isRoomMentionRuleIdx!);
        expect(isRoomMentionRuleIdx).toBeLessThan(mReactionRuleIdx!);

        expect(pushRules.global.override?.map((r) => r.rule_id)).toEqual([
            ".m.rule.master",
            "coffee",
            ".m.rule.contains_display_name",
            ".m.rule.room_one_to_one",
            ".m.rule.is_room_mention",
            ".m.rule.reaction",
            ".m.rule.room.server_acl",
        ]);
        expect(pushRules.global.underride?.map((r) => r.rule_id)).toEqual([
            "user-defined",
            ".org.matrix.msc3914.rule.room.call",
            // Assert that unknown default rules are maintained
            ".m.rule.fallback",
        ]);
    });

    it("should not duplicate the server ACL rule when the server provides it", () => {
        const serverAclRule: IPushRule = {
            rule_id: ".m.rule.room.server_acl",
            default: true,
            enabled: true,
            conditions: [
                { kind: ConditionKind.EventMatch, key: "type", pattern: "m.room.server_acl" },
                { kind: ConditionKind.EventMatch, key: "state_key", pattern: "" },
            ],
            actions: [],
        };
        const pushRules = PushProcessor.rewriteDefaultRules(logger, {
            device: {},
            global: {
                content: [],
                override: [serverAclRule],
                room: [],
                sender: [],
                underride: [],
            },
        });

        expect(pushRules.global.override?.filter((r) => r.rule_id.endsWith("server_acl"))).toEqual([serverAclRule]);
    });

    describe("with a server which sends the server ACL rule under its unstable ID", () => {
        const unstableServerAclRule: IPushRule = {
            rule_id: ".org.matrix.msc3786.rule.room.server_acl",
            default: true,
            // as a user who wants to be notified of ACL changes would set it
            enabled: false,
            conditions: [
                { kind: ConditionKind.EventMatch, key: "type", pattern: "m.room.server_acl" },
                { kind: ConditionKind.EventMatch, key: "state_key", pattern: "" },
            ],
            actions: [],
        };

        function overrideRuleIds(override: IPushRule[]): string[] {
            const pushRules = PushProcessor.rewriteDefaultRules(logger, {
                device: {},
                global: { content: [], override, room: [], sender: [], underride: [] },
            });
            return pushRules.global.override!.map((r) => r.rule_id);
        }

        it("keeps it in place of the stable rule, rather than adding the stable rule too", () => {
            const pushRules = PushProcessor.rewriteDefaultRules(logger, {
                device: {},
                global: { content: [], override: [unstableServerAclRule], room: [], sender: [], underride: [] },
            });

            const ruleIds = pushRules.global.override!.map((r) => r.rule_id);
            expect(ruleIds.filter((id) => id.endsWith("server_acl"))).toEqual([unstableServerAclRule.rule_id]);
            expect(ruleIds.indexOf(unstableServerAclRule.rule_id)).toBeGreaterThan(ruleIds.indexOf(".m.rule.reaction"));
            // so that the user's choice to disable it stands
            expect(pushRules.global.override!.find((r) => r.rule_id === unstableServerAclRule.rule_id)!.enabled).toBe(
                false,
            );
        });

        it("adds no further rule if it sends the stable rule as well", () => {
            const stableServerAclRule = { ...unstableServerAclRule, rule_id: ".m.rule.room.server_acl" };

            expect(overrideRuleIds([stableServerAclRule, unstableServerAclRule])).toEqual([
                ".m.rule.is_room_mention",
                ".m.rule.reaction",
                ".m.rule.room.server_acl",
                ".org.matrix.msc3786.rule.room.server_acl",
            ]);
        });
    });

    it("should add missing msc3914 rule in correct place", () => {
        const pushRules = PushProcessor.rewriteDefaultRules(logger, {
            device: {},
            global: {
                // Sample push rules from a Synapse user.
                // Note that rules 2 and 3 are backwards, this will trigger a warning in the console.
                underride: [
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "m.call.invite",
                            },
                        ],
                        actions: [
                            "notify",
                            {
                                set_tweak: "sound",
                                value: "ring",
                            },
                            {
                                set_tweak: "highlight",
                                value: false,
                            },
                        ],
                        rule_id: ".m.rule.call",
                        default: true,
                        enabled: true,
                    },
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "m.room.message",
                            },
                            {
                                kind: "room_member_count",
                                is: "2",
                            },
                        ],
                        actions: [
                            "notify",
                            {
                                set_tweak: "sound",
                                value: "TEST1",
                            },
                            {
                                set_tweak: "highlight",
                                value: false,
                            },
                        ],
                        rule_id: ".m.rule.room_one_to_one",
                        default: true,
                        enabled: true,
                    },
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "m.room.encrypted",
                            },
                            {
                                kind: "room_member_count",
                                is: "2",
                            },
                        ],
                        actions: [
                            "notify",
                            {
                                set_tweak: "sound",
                                value: "TEST2",
                            },
                            {
                                set_tweak: "highlight",
                                value: false,
                            },
                        ],
                        rule_id: ".m.rule.encrypted_room_one_to_one",
                        default: true,
                        enabled: true,
                    },
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "m.room.message",
                            },
                        ],
                        actions: ["dont_notify"],
                        rule_id: ".m.rule.message",
                        default: true,
                        enabled: true,
                    },
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "m.room.encrypted",
                            },
                        ],
                        actions: ["dont_notify"],
                        rule_id: ".m.rule.encrypted",
                        default: true,
                        enabled: true,
                    },
                    {
                        conditions: [
                            {
                                kind: "event_match",
                                key: "type",
                                pattern: "im.vector.modular.widgets",
                            },
                            {
                                kind: "event_match",
                                key: "content.type",
                                pattern: "jitsi",
                            },
                            {
                                kind: "event_match",
                                key: "state_key",
                                pattern: "*",
                            },
                        ],
                        actions: [
                            "notify",
                            {
                                set_tweak: "highlight",
                                value: false,
                            },
                        ],
                        rule_id: ".im.vector.jitsi",
                        default: true,
                        enabled: true,
                    },
                ] as IPushRule[],
            },
        });

        expect(pushRules.global.underride?.map((r) => r.rule_id)).toEqual([
            ".m.rule.call",
            ".org.matrix.msc3914.rule.room.call",
            ".m.rule.room_one_to_one",
            ".m.rule.encrypted_room_one_to_one",
            ".m.rule.message",
            ".m.rule.encrypted",
            ".im.vector.jitsi",
        ]);
    });
});

describe("getPushRuleGlobRegex", () => {
    it("should not confuse flags in cache", () => {
        const pattern = "Test";
        const regex1 = PushProcessor.getPushRuleGlobRegex(pattern, false, "i");
        const regex2 = PushProcessor.getPushRuleGlobRegex(pattern, false, "g");
        const regex3 = PushProcessor.getPushRuleGlobRegex(pattern, false, "i");

        expect(regex1.flags).toBe("i");
        expect(regex2.flags).toBe("g");

        expect(regex1).not.toEqual(regex2);
        expect(regex1).toEqual(regex3);
    });

    it("should not include word boundary in match", () => {
        const pattern = "@room";
        const regex = PushProcessor.getPushRuleGlobRegex(pattern, true);
        const input = "Foo @room Bar";
        expect(input.split(regex)).toEqual(["Foo ", "@room", " Bar"]);
    });
});

describe("recipient_permission condition (MSC4506 knock push rule)", () => {
    const roomId = "!knockroom:server";
    const adminId = "@admin:server";
    const knockerId = "@knocker:server";

    const knockRule: IPushRule = {
        rule_id: ".org.matrix.msc4506.rule.knock",
        default: true,
        enabled: true,
        conditions: [
            { kind: ConditionKind.EventPropertyIs, key: "type", value: "m.room.member" },
            { kind: ConditionKind.EventPropertyIs, key: "content.membership", value: "knock" },
            { kind: ConditionKind.RecipientPermissionPrefix, key: "invite" },
        ],
        actions: [PushRuleActionName.Notify, { set_tweak: TweakName.Sound, value: "default" }],
    };

    const makeClient = (plContent: IContent): MatrixClient =>
        ({
            getRoom: () => ({
                currentState: {
                    getStateEvents: (type: string, stateKey: string) =>
                        type === EventType.RoomPowerLevels && stateKey === "" ? { getContent: () => plContent } : null,
                    getMember: () => null,
                    getJoinedMemberCount: () => 2,
                    members: {},
                },
            }),
            ...mockClientMethodsUser(adminId),
            supportsIntentionalMentions: () => true,
            pushRules: {
                device: {},
                global: {
                    override: [
                        knockRule,
                        {
                            rule_id: ".m.rule.member_event",
                            default: true,
                            enabled: true,
                            conditions: [{ kind: ConditionKind.EventPropertyIs, key: "type", value: "m.room.member" }],
                            actions: [],
                        },
                    ],
                },
            },
        }) as unknown as MatrixClient;

    const mkKnock = (): MatrixEvent =>
        utils.mkEvent({
            type: "m.room.member",
            room: roomId,
            user: knockerId,
            skey: knockerId,
            event: true,
            content: { membership: "knock" },
        });

    const actionsFor = (plContent: IContent): IActionsObject => {
        const pushProcessor = new PushProcessor(makeClient(plContent));
        return pushProcessor.actionsForEvent(mkKnock());
    };

    it("notifies a user whose power level allows them to invite", () => {
        const actions = actionsFor({ invite: 50, users: { [adminId]: 100 } });
        expect(actions.notify).toBeTruthy();
    });

    it("does not notify a user below the required invite level", () => {
        const actions = actionsFor({ invite: 50, users: { [adminId]: 0 } });
        expect(actions?.notify).toBeFalsy();
    });

    it("uses the spec default invite level (0) when absent", () => {
        // invite defaults to 0, users_default defaults to 0 -> everyone can invite
        const actions = actionsFor({ users: {} });
        expect(actions.notify).toBeTruthy();
    });

    it("respects users_default for the recipient's level", () => {
        const actions = actionsFor({ invite: 25, users_default: 30 });
        expect(actions.notify).toBeTruthy();
    });

    it("does not match an unknown permission key", () => {
        const pushProcessor = new PushProcessor(makeClient({ invite: 0, frobnicate: 0, users: { [adminId]: 100 } }));
        const ruleWithBadKey: IPushRule = {
            ...knockRule,
            conditions: [{ kind: ConditionKind.RecipientPermissionPrefix, key: "frobnicate" }],
        };
        expect(
            pushProcessor.ruleMatchesEvent({ ...ruleWithBadKey, rule_id: "test", kind: "override" } as any, mkKnock()),
        ).toBe(false);
    });
});
