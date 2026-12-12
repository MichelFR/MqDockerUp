/**
 * Small wrapper around Node's built-in fetch with the parts of axios this
 * project relied on: per-request timeouts, query parameters, default headers,
 * bodies parsed as JSON when possible and errors for unexpected statuses.
 */

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  /** Query parameters; undefined and null values are omitted. */
  params?: Record<string, string | number | boolean | undefined | null>;
  /** Timeout in milliseconds for the whole request including the body. 0 or undefined: none. */
  timeout?: number;
  /** "follow" (default) follows redirects; "manual" returns 3xx responses as they are. */
  redirect?: "follow" | "manual";
  /** Statuses that resolve instead of throwing an HttpError. Defaults to 2xx. */
  validateStatus?: (status: number) => boolean;
}

export interface HttpResponse<T = any> {
  status: number;
  statusText: string;
  /** Response headers with lower-case names. */
  headers: Record<string, string>;
  /** Parsed JSON body, or the raw text if the body is not JSON. */
  data: T;
}

/** Thrown for responses rejected by validateStatus. Mirrors axios' error.response. */
export class HttpError extends Error {
  readonly status: number;
  readonly response: HttpResponse;

  constructor(response: HttpResponse) {
    super(`Request failed with status code ${response.status}`);
    this.name = "HttpError";
    this.status = response.status;
    this.response = response;
  }
}

/** The Accept header axios sent when a request did not set one. */
export const DEFAULT_ACCEPT = "application/json, text/plain, */*";

const isSuccess = (status: number): boolean => status >= 200 && status < 300;

/** Parses JSON like axios did by default: silently keeps the text when it is not JSON. */
const parseBody = (text: string): any => {
  if (!text) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/**
 * fetch rejects network failures with a bare "TypeError: fetch failed" and
 * keeps the reason (ENOTFOUND, ECONNREFUSED, "bad port", ...) in error.cause.
 * Callers log `${error}` or error.message, so put the reason in the message,
 * as axios did. Aborts and timeouts are passed through unchanged.
 */
// Structural check: errors from fetch can come from another realm (e.g. under jest), so instanceof is unreliable.
const isError = (value: unknown): value is Error & { code?: unknown; errors?: unknown } =>
  typeof value === "object" && value !== null && typeof (value as Error).message === "string" && typeof (value as Error).name === "string";

const describeNetworkError = (error: unknown): unknown => {
  if (!isError(error) || error.name === "AbortError" || error.name === "TimeoutError") return error;
  const cause = error.cause;
  if (!isError(cause)) return error;
  const code = typeof cause.code === "string" ? cause.code : undefined;
  // Connecting to a name with several addresses fails with an AggregateError without a message.
  const inner = Array.isArray(cause.errors) ? cause.errors.filter(isError).map((e) => e.message).filter(Boolean).join(", ") : "";
  let reason = cause.message || inner || code || cause.name;
  if (code && !reason.includes(code)) reason = `${code} ${reason}`;
  const wrapped = new TypeError(`${error.message}: ${reason}`, { cause });
  if (code) Object.assign(wrapped, { code });
  return wrapped;
};

export async function httpGet<T = any>(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse<T>> {
  const target = new URL(url);
  for (const [key, value] of Object.entries(options.params ?? {})) {
    if (value !== undefined && value !== null) target.searchParams.set(key, String(value));
  }

  const headers = new Headers(options.headers);
  if (!headers.has("accept")) headers.set("accept", DEFAULT_ACCEPT);

  let response: Response;
  let text: string;
  try {
    response = await fetch(target.href, {
      headers,
      redirect: options.redirect ?? "follow",
      signal: options.timeout ? AbortSignal.timeout(options.timeout) : undefined,
    });
    text = await response.text();
  } catch (error) {
    throw describeNetworkError(error);
  }

  const result: HttpResponse<T> = {
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers),
    data: parseBody(text),
  };

  if (!(options.validateStatus ?? isSuccess)(result.status)) {
    throw new HttpError(result);
  }
  return result;
}

export interface HttpClientDefaults {
  headers: Record<string, string>;
  timeout?: number;
}

/** A client with default headers and timeout, like an axios.create() instance. */
export class HttpClient {
  readonly defaults: HttpClientDefaults;

  constructor(defaults: Partial<HttpClientDefaults> = {}) {
    this.defaults = { headers: { ...defaults.headers }, timeout: defaults.timeout };
  }

  get<T = any>(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse<T>> {
    // Header names are case-insensitive: request headers replace defaults of any case.
    const headers = new Headers(this.defaults.headers);
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);

    return httpGet<T>(url, {
      ...options,
      headers: Object.fromEntries(headers),
      timeout: options.timeout ?? this.defaults.timeout,
    });
  }
}
