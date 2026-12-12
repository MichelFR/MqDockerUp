/**
 * Helpers for tests of code that uses the global fetch (through
 * src/services/HttpClient). Responses are real Response objects, so status
 * handling, header lookup and body parsing run exactly as in production.
 */

export type FetchMock = jest.SpiedFunction<typeof fetch>;

export interface FetchCall {
  url: string;
  /** Request headers with lower-case names. */
  headers: Record<string, string>;
  init: RequestInit;
}

/** Replaces the global fetch for the current test; restore it with jest.restoreAllMocks(). */
export function mockFetch(): FetchMock {
  return jest.spyOn(globalThis, "fetch");
}

export function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

export function textResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, { status: init.status ?? 200, headers: init.headers });
}

export function emptyResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

/** The requests made through the mock, in order. */
export function fetchCalls(mock: FetchMock): FetchCall[] {
  return mock.mock.calls.map(([input, init = {}]) => ({
    url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    headers: Object.fromEntries(new Headers(init.headers)),
    init,
  }));
}

/** Routes each request to a handler by URL; the handler returns a fresh Response per call. */
export function routeFetch(mock: FetchMock, handler: (url: string, call: FetchCall) => Response | Promise<Response>): void {
  mock.mockImplementation(async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url, { url, headers: Object.fromEntries(new Headers(init.headers)), init });
  });
}
