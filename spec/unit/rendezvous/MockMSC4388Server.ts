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

import fetchMock from "@fetch-mock/vitest";

import { MSC4388Version } from "../../../src/rendezvous/index.ts";

interface Session {
    data: string;
    sequenceToken: string;
    counter: number;
    expiresAt: number;
    /** sequence token returned for each successful PUT, by transaction ID */
    txns: Map<string, string>;
}

interface RecordedRequest {
    method: string;
    path: string;
    body?: any;
    authorization?: string;
}

const PATHS: Record<MSC4388Version, string> = {
    [MSC4388Version.Stable]: "/_matrix/client/v1/rendezvous",
    [MSC4388Version.Unstable]: "/_matrix/client/unstable/io.element.msc4388/rendezvous",
};

const CONCURRENT_WRITE_ERRCODES: Record<MSC4388Version, string> = {
    [MSC4388Version.Stable]: "M_CONCURRENT_WRITE",
    [MSC4388Version.Unstable]: "IO_ELEMENT_MSC4388_CONCURRENT_WRITE",
};

function errorResponse(status: number, errcode: string) {
    return { status, body: { errcode, error: errcode } };
}

/**
 * An in-memory implementation of the MSC4388 rendezvous API, served via fetch-mock.
 */
export class MockMSC4388Server {
    public readonly sessions = new Map<string, Session>();
    public readonly requests: RecordedRequest[] = [];
    public expiresInMs = 120_000;
    /** Responses to return, in order, instead of handling the next requests normally */
    public readonly injectedResponses: Array<{ status: number; body?: any; headers?: Record<string, string> }> = [];
    /** How many of the next requests to handle normally, but then respond with a gateway timeout */
    public dropResponses = 0;
    private nextId = 1;

    public constructor(
        public readonly baseUrl: string,
        public readonly versions: MSC4388Version[] = [MSC4388Version.Stable, MSC4388Version.Unstable],
        public readonly createAvailable = true,
    ) {
        fetchMock.route(
            (callLog) => callLog.url.startsWith(`${baseUrl}/_matrix/client/`),
            (callLog) => {
                const url = new URL(callLog.url);
                const method = callLog.options.method?.toUpperCase() ?? "GET";
                const body = typeof callLog.options.body === "string" ? JSON.parse(callLog.options.body) : undefined;
                const authorization = new Headers(callLog.options.headers).get("authorization") ?? undefined;
                this.requests.push({ method, path: url.pathname, body, authorization });

                const injected = this.injectedResponses.shift();
                if (injected) {
                    return injected;
                }

                const version = this.versions.find((v) => url.pathname.startsWith(PATHS[v]));
                if (version === undefined) {
                    return errorResponse(404, "M_UNRECOGNIZED");
                }
                const segments = url.pathname
                    .slice(PATHS[version].length)
                    .split("/")
                    .filter((s) => s.length > 0)
                    .map(decodeURIComponent);
                const response = this.handle(version, method, segments, body);
                if (this.dropResponses > 0) {
                    // the request was handled but the response is lost
                    this.dropResponses--;
                    return errorResponse(504, "M_UNKNOWN");
                }
                return response;
            },
        );
    }

    /** The requests made to the rendezvous API, excluding discovery. */
    public get sessionRequests(): RecordedRequest[] {
        return this.requests.filter((r) => !(r.method === "GET" && Object.values(PATHS).includes(r.path)));
    }

    /** Write to a session as the other device would. */
    public write(id: string, sequenceToken: string, data: string): string {
        const session = this.sessions.get(id);
        if (!session) throw new Error("No such session");
        if (session.sequenceToken !== sequenceToken) throw new Error("Concurrent write");
        return this.update(session, data);
    }

    public read(id: string): { data: string; sequenceToken: string } {
        const session = this.sessions.get(id);
        if (!session) throw new Error("No such session");
        return { data: session.data, sequenceToken: session.sequenceToken };
    }

    private update(session: Session, data: string): string {
        session.data = data;
        session.sequenceToken = String(++session.counter);
        return session.sequenceToken;
    }

    private handle(version: MSC4388Version, method: string, segments: string[], body: any) {
        if (segments.length === 0) {
            if (method === "GET") {
                return { status: 200, body: { create_available: this.createAvailable } };
            }
            if (method === "POST") {
                const id = `session${this.nextId++}`;
                const session: Session = {
                    data: body.data,
                    sequenceToken: "1",
                    counter: 1,
                    txns: new Map(),
                    expiresAt: Date.now() + this.expiresInMs,
                };
                this.sessions.set(id, session);
                return {
                    status: 200,
                    body: { id, sequence_token: session.sequenceToken, expires_in_ms: this.expiresInMs },
                };
            }
        }

        const session = this.sessions.get(segments[0]);
        if (!session) {
            return errorResponse(404, "M_NOT_FOUND");
        }

        if (segments.length === 1 && method === "GET") {
            return {
                status: 200,
                body: {
                    data: session.data,
                    sequence_token: session.sequenceToken,
                    expires_in_ms: Math.max(0, session.expiresAt - Date.now()),
                },
            };
        }
        if (segments.length === 1 && method === "DELETE") {
            this.sessions.delete(segments[0]);
            return { status: 200, body: {} };
        }
        if (segments.length === 2 && method === "PUT") {
            const recorded = session.txns.get(segments[1]);
            if (recorded) {
                return { status: 200, body: { sequence_token: recorded } };
            }
            if (body.sequence_token !== session.sequenceToken) {
                return errorResponse(409, CONCURRENT_WRITE_ERRCODES[version]);
            }
            const sequenceToken = this.update(session, body.data);
            session.txns.set(segments[1], sequenceToken);
            return { status: 200, body: { sequence_token: sequenceToken } };
        }
        return errorResponse(405, "M_UNRECOGNIZED");
    }
}
