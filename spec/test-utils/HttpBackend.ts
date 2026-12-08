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

import { type CallLog, defaultFetchMockConfig, FetchMock } from "fetch-mock";

/**
 * A mock HTTP backend which holds requests until the test explicitly flushes them,
 * allowing tests to control exactly when responses are delivered.
 *
 * This is a drop-in replacement for the `matrix-mock-request` package, built on top of fetch-mock.
 * fetch-mock is responsible for constructing the `Response` objects and handling aborts;
 * this class is responsible for queueing requests and matching them against expectations.
 *
 * New tests should prefer using fetch-mock directly.
 */

type HttpMethod = "GET" | "PUT" | "POST" | "DELETE";

type RequestCheckFunction = (request: Request) => void;

type RequestOpts = {
    method: HttpMethod;
    uri: string;
    body?: BodyInit | null;
    qs: Record<string, string>;
    headers?: HeadersInit;
};

/** The response configuration we hand back to fetch-mock. */
type FetchMockResponseConfig = {
    status: number;
    headers: Record<string, string>;
    body?: BodyInit | null;
    throws?: Error;
};

type ExpectedRequestResponse = {
    response: {
        statusCode: number;
        headers: Record<string, string>;
    };
    body: null | any;
    err?: Error;
    rawBody?: boolean;
};

export default class HttpBackend {
    /** Requests which have been made by the app, but not yet flushed. */
    public requests: Request[] = [];
    /** Expectations set up by the test which have not yet been satisfied. */
    public expectedRequests: ExpectedRequest[] = [];

    /** The underlying fetch-mock instance. */
    public readonly fetchMock = new FetchMock({ ...defaultFetchMockConfig });

    private flushPromises: Promise<unknown>[] = [];

    public constructor() {
        this.fetchMock.route("*", (callLog) => this.enqueue(callLog));
    }

    /**
     * A `fetch` implementation to pass to the client under test.
     */
    public readonly fetchFn = ((input: string | URL, init?: RequestInit): Promise<Response> =>
        this.fetchMock.fetchHandler(input, init)) as typeof globalThis.fetch;

    private enqueue(callLog: CallLog): Promise<FetchMockResponseConfig> {
        const [input, init] = callLog.args as [string | URL, RequestInit | undefined];
        const url = new URL(input);
        const req = new Request({
            uri: url.href,
            method: (init?.method as HttpMethod | undefined) ?? "GET",
            headers: init?.headers,
            body: init?.body,
            qs: Object.fromEntries(url.searchParams),
        });

        // fetch-mock takes care of rejecting the fetch when aborted; we just need to drop it from the queue
        if (callLog.signal?.aborted) return req.response;
        this.requests.push(req);
        callLog.signal?.addEventListener("abort", () => {
            const idx = this.requests.indexOf(req);
            if (idx >= 0) {
                this.requests.splice(idx, 1);
            }
        });

        return req.response;
    }

    /**
     * Flush any requests that have been made and are in the queue, waiting for
     * responses. Other flush methods set timers to wait for requests to arrive,
     * so if your test uses fake timers, you probably want to use this method,
     * however it is up to you to make sure the request has been made and is in
     * the queue at the point of calling this method.
     *
     * @param path - The path to flush (optional) default: all.
     * @param numToFlush - The maximum number of things to flush (optional), default: all.
     *
     * @returns The number of requests flushed
     */
    public flushSync(path: string | undefined, numToFlush?: number): number {
        const limit = numToFlush || Infinity;
        let numFlushed = 0;
        while (numFlushed < limit && this.takeFromQueue(path)) {
            ++numFlushed;
        }
        return numFlushed;
    }

    /**
     * Respond to all of the requests (flush the queue).
     *
     * @param path - The path to flush (optional) default: all.
     * @param numToFlush - The number of things to flush (optional), default: all.
     * @param waitTime - The time (in ms) to wait for a request to happen. default: 100
     *
     * @returns resolves when there is nothing left to flush, with the number of requests flushed
     */
    public flush = (path: string | undefined, numToFlush?: number, waitTime = 100): Promise<number> => {
        const promise = new Promise<number>((resolve, reject) => {
            let flushed = 0;
            const endTime = waitTime + Date.now();

            const tryFlush = (): void => {
                try {
                    if (this.takeFromQueue(path)) {
                        flushed += 1;
                        if (numToFlush && flushed === numToFlush) {
                            resolve(flushed);
                        } else {
                            // try again on the next tick.
                            setTimeout(tryFlush, 0);
                        }
                    } else if ((flushed === 0 || (numToFlush && numToFlush > flushed)) && Date.now() < endTime) {
                        // we may not have made the request yet, wait a generous amount of time before giving up.
                        setTimeout(tryFlush, 5);
                    } else {
                        resolve(flushed);
                    }
                } catch (e) {
                    reject(e);
                }
            };

            setTimeout(tryFlush, 0);
        });
        this.flushPromises.push(promise);
        return promise;
    };

    /**
     * Repeatedly flush requests until the list of expectations is empty.
     *
     * There is a total timeout (of 1000ms by default), after which the returned
     * promise is rejected.
     *
     * @param opts - Options object
     * @param opts.timeout - Total timeout, in ms. 1000 by default.
     * @returns resolves when there is nothing left to flush, with the number of requests flushed
     */
    public flushAllExpected = (opts: { timeout?: number } = {}): Promise<number> => {
        if (this.expectedRequests.length === 0) {
            // calling flushAllExpected when there are no expectations is a
            // silly thing to do, and probably means that your test isn't
            // doing what you think it is doing (or it is racy). Hence we
            // reject this, rather than resolving immediately.
            return Promise.reject(new Error(`flushAllExpected called with an empty expectation list`));
        }

        const endTime = (opts.timeout ?? 1000) + Date.now();
        let flushed = 0;

        const iterate = async (): Promise<void> => {
            const timeRemaining = endTime - Date.now();
            if (timeRemaining <= 0) {
                throw new Error(
                    `Timed out after flushing ${flushed} requests; ${this.expectedRequests.length} remaining`,
                );
            }

            flushed += await this.flush(undefined, undefined, timeRemaining);
            if (this.expectedRequests.length > 0) {
                return iterate();
            }
        };

        const promise = iterate().then(() => flushed);
        this.flushPromises.push(promise);
        return promise;
    };

    /**
     * Attempts to resolve requests/expected requests.
     *
     * @param path - The path to flush (optional) default: all.
     * @returns true if something was resolved.
     */
    private takeFromQueue(path?: string): boolean {
        let flushedSomething = false;

        for (let i = 0; i < this.requests.length; i++) {
            const req = this.requests[i];

            const matchIdx = this.expectedRequests.findIndex(
                (expectedReq) =>
                    (!path || path === expectedReq.path) &&
                    expectedReq.method === req.method &&
                    req.path.includes(expectedReq.path) &&
                    (!expectedReq.data || JSON.stringify(expectedReq.data) === JSON.stringify(req.data)),
            );
            if (matchIdx < 0) continue;

            const [matchingReq] = this.expectedRequests.splice(matchIdx, 1);
            // remove from request queue
            this.requests.splice(i, 1);
            i--;

            for (const check of matchingReq.checks) {
                check(req);
            }

            const testResponse = matchingReq.response!;
            let body = testResponse.body;
            if (typeof body === "function") {
                body = body(req.path, req.data, req);
            }
            if (!testResponse.rawBody) {
                body = JSON.stringify(body);
            }

            req.respond({
                status: testResponse.response.statusCode,
                headers: testResponse.response.headers,
                body,
                throws: testResponse.err,
            });
            flushedSomething = true;
        }

        return flushedSomething;
    }

    /**
     * Makes sure that the SDK hasn't sent any more requests to the backend.
     */
    public verifyNoOutstandingRequests = (): void => {
        if (this.requests.length > 0) {
            throw new Error("Expected no more HTTP requests but received request to " + this.requests[0].path);
        }
    };

    /**
     * Makes sure that the test doesn't have any unresolved requests.
     */
    public verifyNoOutstandingExpectation = (): void => {
        if (this.expectedRequests.length > 0) {
            throw new Error(
                "Expected no unresolved request but found unresolved request for " + this.expectedRequests[0].path,
            );
        }
    };

    /**
     * Create an expected request.
     *
     * @param method - The HTTP method
     * @param path - The path (which can be partial)
     * @param data - The expected data.
     * @returns An expected request.
     */
    public when = (method: HttpMethod, path: string, data?: any): ExpectedRequest => {
        const pendingReq = new ExpectedRequest(method, path, data);
        this.expectedRequests.push(pendingReq);
        return pendingReq;
    };

    /**
     * @returns resolves once all pending flushes are complete.
     */
    public stop = (): Promise<unknown[]> => {
        return Promise.all(this.flushPromises);
    };
}

/**
 * Represents the expectation of a request.
 *
 * Includes the conditions to be matched against, the checks to be made,
 * and the response to be returned.
 */
class ExpectedRequest {
    public response: ExpectedRequestResponse | null = null;
    public readonly checks: RequestCheckFunction[] = [];

    public constructor(
        public readonly method: HttpMethod,
        public readonly path: string,
        public readonly data?: any,
    ) {}

    public toString = (): string => {
        return this.method + " " + this.path;
    };

    /**
     * Execute a check when this request has been satisfied.
     *
     * @param fn - The function to execute.
     * @returns for chaining calls.
     */
    public check = (fn: RequestCheckFunction): ExpectedRequest => {
        this.checks.push(fn);
        return this;
    };

    /**
     * Respond with the given data when this request is satisfied.
     *
     * @param code - The HTTP status code.
     * @param data - The response body object. If this is a function,
     * it will be invoked when the response body is required (which should be returned).
     * @param rawBody - true if the response should be returned directly rather
     * than json-stringifying it first.
     */
    public respond = <T = Record<string, unknown>, R = Record<string, unknown>>(
        code: number,
        data?: T | ((path: string, data: R, request: Request) => T),
        rawBody?: boolean,
    ): void => {
        this.response = {
            response: {
                statusCode: code,
                headers: { "content-type": "application/json" },
            },
            body: data || "",
            rawBody: rawBody || false,
        };
    };

    /**
     * Fail with an Error when this request is satisfied.
     *
     * @param code - The HTTP status code.
     * @param err - The error to throw (e.g. Network Error)
     */
    public fail = (code: number, err: Error): void => {
        this.response = {
            response: {
                statusCode: code,
                headers: {},
            },
            body: null,
            err,
        };
    };
}

/**
 * Represents a request made by the app.
 */
class Request {
    /** Resolves with the response config to hand to fetch-mock, once this request is flushed. */
    public readonly response: Promise<FetchMockResponseConfig>;
    public readonly respond: (response: FetchMockResponseConfig) => void;

    public constructor(private readonly opts: RequestOpts) {
        const { promise, resolve } = Promise.withResolvers<FetchMockResponseConfig>();
        this.response = promise;
        this.respond = resolve;
    }

    public get method(): HttpMethod {
        return this.opts.method;
    }

    public get path(): string {
        return this.opts.uri;
    }

    public get data(): any {
        return this.opts.body ? JSON.parse(this.opts.body as string) : this.opts.body;
    }

    public get rawData(): string {
        return this.opts.body as string;
    }

    public get queryParams(): Record<string, string> {
        return this.opts.qs;
    }

    public get headers(): Record<string, string> {
        return (this.opts.headers ?? {}) as Record<string, string>;
    }

    public toString(): string {
        return this.method + " " + this.path;
    }
}
