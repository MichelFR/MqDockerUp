import http from "node:http";
import { AddressInfo } from "node:net";
import { DEFAULT_ACCEPT, HttpClient, HttpError, httpGet } from "../src/services/HttpClient";
import { FetchMock, emptyResponse, fetchCalls, jsonResponse, mockFetch, textResponse } from "./helpers/fetchMock";

describe("httpGet", () => {
  let fetchMock: FetchMock;
  beforeEach(() => { fetchMock = mockFetch(); });
  afterEach(() => jest.restoreAllMocks());

  test("parses JSON bodies and exposes lower-case response headers", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }, { headers: { "Docker-Content-Digest": "sha256:abc" } }));

    const response = await httpGet("https://example.test/a");

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(response.headers["docker-content-digest"]).toBe("sha256:abc");
  });

  test("parses JSON regardless of content type and keeps other text as is", async () => {
    fetchMock.mockResolvedValueOnce(textResponse('{"a":1}', { headers: { "content-type": "application/octet-stream" } }))
      .mockResolvedValueOnce(textResponse("plain text"))
      .mockResolvedValueOnce(emptyResponse(204));

    expect((await httpGet("https://example.test/blob")).data).toEqual({ a: 1 });
    expect((await httpGet("https://example.test/text")).data).toBe("plain text");
    expect((await httpGet("https://example.test/empty")).data).toBe("");
  });

  test("rejects non-2xx responses with an HttpError carrying the status and body", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: "not found" }, { status: 404 }));

    const error = await httpGet("https://example.test/missing").catch((e) => e);

    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(404);
    expect(error.response.status).toBe(404);
    expect(error.response.data).toEqual({ message: "not found" });
    expect(String(error)).toBe("HttpError: Request failed with status code 404");
  });

  test("validateStatus decides which statuses resolve", async () => {
    fetchMock.mockResolvedValueOnce(emptyResponse(401)).mockResolvedValueOnce(emptyResponse(200));
    const validateStatus = (status: number) => status === 401;

    await expect(httpGet("https://example.test/", { validateStatus })).resolves.toMatchObject({ status: 401 });
    await expect(httpGet("https://example.test/", { validateStatus })).rejects.toMatchObject({ status: 200 });
  });

  test("adds query parameters and omits undefined ones", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await httpGet("https://auth.example/token?x=1", { params: { service: undefined, scope: "repository:a/b:pull", n: 2 } });

    const url = new URL(fetchCalls(fetchMock)[0].url);
    expect(url.searchParams.get("x")).toBe("1");
    expect(url.searchParams.has("service")).toBe(false);
    expect(url.searchParams.get("scope")).toBe("repository:a/b:pull");
    expect(url.searchParams.get("n")).toBe("2");
  });

  test("sends axios' default Accept header unless one is given", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}));

    await httpGet("https://example.test/");
    await httpGet("https://example.test/", { headers: { Accept: "application/vnd.oci.image.index.v1+json" } });

    const [first, second] = fetchCalls(fetchMock);
    expect(first.headers.accept).toBe(DEFAULT_ACCEPT);
    expect(second.headers.accept).toBe("application/vnd.oci.image.index.v1+json");
  });

  test("uses AbortSignal.timeout only when a timeout is set", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}));
    const timeout = jest.spyOn(AbortSignal, "timeout");

    await httpGet("https://example.test/", { timeout: 10000 });
    await httpGet("https://example.test/");

    expect(timeout.mock.calls).toEqual([[10000]]);
    const [withTimeout, without] = fetchCalls(fetchMock);
    expect(withTimeout.init.signal).toBeInstanceOf(AbortSignal);
    expect(without.init.signal).toBeUndefined();
  });

  test("puts the cause of a network failure into the message and keeps it as cause", async () => {
    const cause = Object.assign(new AggregateError([new Error("connect ECONNREFUSED ::1:5000"), new Error("connect ECONNREFUSED 127.0.0.1:5000")], ""), { code: "ECONNREFUSED" });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));

    const error = await httpGet("http://localhost:5000/").catch((e) => e);

    expect(String(error)).toBe("TypeError: fetch failed: connect ECONNREFUSED ::1:5000, connect ECONNREFUSED 127.0.0.1:5000");
    expect(error.cause).toBe(cause);
    expect(error.code).toBe("ECONNREFUSED");
  });

  test("adds the error code to the message when the cause message lacks it", async () => {
    const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause }));

    const error = await httpGet("https://example.test/").catch((e) => e);

    expect(String(error)).toBe("TypeError: fetch failed: ECONNRESET socket hang up");
    expect(error.code).toBe("ECONNRESET");
  });

  test("passes timeouts and aborts through unchanged even when they carry a cause", async () => {
    for (const name of ["TimeoutError", "AbortError"]) {
      const error = Object.assign(new Error("aborted", { cause: new Error("reason") }), { name });
      fetchMock.mockRejectedValueOnce(error);
      await expect(httpGet("https://example.test/")).rejects.toBe(error);
    }
  });

  test("passes timeouts, aborts and errors without a cause through unchanged", async () => {
    const errors = [new DOMException("The operation was aborted due to timeout", "TimeoutError"), new DOMException("This operation was aborted", "AbortError"), new TypeError("fetch failed")];
    for (const error of errors) {
      fetchMock.mockRejectedValueOnce(error);
      await expect(httpGet("https://example.test/")).rejects.toBe(error);
    }
  });

  test("follows redirects by default and can return them unfollowed", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}));

    await httpGet("https://example.test/");
    await httpGet("https://example.test/", { redirect: "manual" });

    expect(fetchCalls(fetchMock).map((call) => call.init.redirect)).toEqual(["follow", "manual"]);
  });
});

describe("HttpClient", () => {
  let fetchMock: FetchMock;
  beforeEach(() => { fetchMock = mockFetch(); fetchMock.mockImplementation(async () => jsonResponse({})); });
  afterEach(() => jest.restoreAllMocks());

  test("applies default headers and timeout; request options win, header names case-insensitively", async () => {
    const timeout = jest.spyOn(AbortSignal, "timeout");
    const client = new HttpClient({ headers: { Authorization: "Bearer default", "Content-Type": "application/json" }, timeout: 10000 });

    await client.get("https://example.test/a");
    await client.get("https://example.test/b", { headers: { authorization: "Bearer request" }, timeout: 500 });

    const [a, b] = fetchCalls(fetchMock);
    expect(a.headers).toMatchObject({ authorization: "Bearer default", "content-type": "application/json" });
    expect(b.headers).toMatchObject({ authorization: "Bearer request", "content-type": "application/json" });
    expect(timeout.mock.calls).toEqual([[10000], [500]]);
  });

  test("picks up later changes to defaults.headers", async () => {
    const client = new HttpClient({ headers: {} });
    client.defaults.headers["Accept"] = "application/vnd.oci.image.index.v1+json";

    await client.get("https://example.test/");

    expect(fetchCalls(fetchMock)[0].headers.accept).toBe("application/vnd.oci.image.index.v1+json");
  });
});

describe("with the real fetch", () => {
  // Two local servers on different ports are different origins, like
  // ghcr.io redirecting blob downloads to its CDN.
  const servers: http.Server[] = [];
  const realFetch = (globalThis as typeof globalThis & { __unmockedFetch?: typeof fetch }).__unmockedFetch!;
  let cdnHeaders: http.IncomingHttpHeaders | undefined;

  const listen = (handler: http.RequestListener) => new Promise<string>((resolve) => {
    const server = http.createServer(handler).listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
    servers.push(server);
  });

  beforeEach(() => { jest.spyOn(globalThis, "fetch").mockImplementation(realFetch); cdnHeaders = undefined; });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => Promise.all(servers.map((server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }))));

  test("drops Authorization on a cross-origin redirect", async () => {
    const cdn = await listen((req, res) => { cdnHeaders = req.headers; res.end('{"config":{}}'); });
    const registry = await listen((_req, res) => { res.writeHead(307, { location: `${cdn}/blob` }).end(); });

    const response = await new HttpClient({ headers: { Authorization: "Bearer secret" }, timeout: 5000 }).get(`${registry}/v2/x/blobs/sha256:1`);

    expect(response.data).toEqual({ config: {} });
    expect(cdnHeaders?.authorization).toBeUndefined();
  });

  test("keeps Authorization on a same-origin redirect", async () => {
    let redirectedHeaders: http.IncomingHttpHeaders | undefined;
    const registry = await listen((req, res) => {
      if (req.url === "/start") return void res.writeHead(307, { location: "/target" }).end();
      redirectedHeaders = req.headers;
      res.end("{}");
    });

    await new HttpClient({ headers: { Authorization: "Bearer secret" }, timeout: 5000 }).get(`${registry}/start`);

    expect(redirectedHeaders?.authorization).toBe("Bearer secret");
  });

  test("returns a redirect unfollowed with redirect: 'manual'", async () => {
    const registry = await listen((_req, res) => { res.writeHead(307, { location: "https://cdn.example/blob" }).end(); });

    const response = await httpGet(`${registry}/v2/x/manifests/latest`, { redirect: "manual", validateStatus: () => true, timeout: 5000 });

    expect(response.status).toBe(307);
    expect(response.headers.location).toBe("https://cdn.example/blob");
  });

  test("times out a server that is slow to answer", async () => {
    const slow = await listen((_req, res) => { setTimeout(() => res.end("{}"), 500).unref(); });

    const error = await httpGet(slow, { timeout: 50 }).catch((e) => e);

    expect(error.name).toBe("TimeoutError");
  });

  test("times out a body that is slow to arrive", async () => {
    const slow = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).write("{");
      setTimeout(() => res.end("}"), 500).unref();
    });

    const error = await new HttpClient({ timeout: 50 }).get(slow).catch((e) => e);

    expect(error.name).toBe("TimeoutError");
  });

  test("names the cause when the connection drops while the body is read", async () => {
    const dropping = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" }).write("{", () => req.socket.destroy());
    });

    const error = await httpGet(dropping, { timeout: 5000 }).catch((e) => e);

    // undici rejects body reads with a bare "TypeError: terminated"; the reason is in error.cause.
    expect(String(error)).toBe("TypeError: terminated: UND_ERR_SOCKET other side closed");
    expect(error.code).toBe("UND_ERR_SOCKET");
    expect(error.cause.code).toBe("UND_ERR_SOCKET");
  });

  test("names the cause of a refused connection", async () => {
    const closed = await listen(() => {});
    const port = new URL(closed).port;
    await new Promise((resolve) => servers.pop()!.close(resolve));

    const error = await httpGet(closed, { timeout: 5000 }).catch((e) => e);

    expect(String(error)).toBe(`TypeError: fetch failed: connect ECONNREFUSED 127.0.0.1:${port}`);
    expect(error.code).toBe("ECONNREFUSED");
    expect(error.cause.code).toBe("ECONNREFUSED");
  });

  test("names the cause when fetch refuses a port on the Fetch spec's block list", async () => {
    // axios allowed these; a private registry on such a port loses layer sizes.
    const error = await httpGet("http://127.0.0.1:6000/", { timeout: 5000 }).catch((e) => e);

    expect(String(error)).toBe("TypeError: fetch failed: bad port");
  });
});
