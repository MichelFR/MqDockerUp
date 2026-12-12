import PullProgressService from "../src/services/PullProgressService";
import { FetchMock, emptyResponse, fetchCalls, jsonResponse, mockFetch } from "./helpers/fetchMock";

describe("manifest layer sizes", () => {
  let get: FetchMock;
  beforeEach(() => { get = mockFetch(); });
  afterEach(() => jest.restoreAllMocks());
  test("uses the matching platform manifest and its compressed layer sizes", async () => {
    get.mockResolvedValueOnce(jsonResponse({ manifests: [
        { digest: "sha256:arm", platform: { os: "linux", architecture: "arm64" } },
        { digest: "sha256:amd", platform: { os: "linux", architecture: "amd64" } },
      ] }))
      .mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1234 }] }));
    expect(await PullProgressService.getLayerSizes("httpd:2.4-alpine", "linux", "x86_64")).toEqual({ aaaaaaaaaaaa: 1234 });
    expect(fetchCalls(get)[1].url).toContain("/library/httpd/manifests/sha256:amd");
  });
  test("uses indeterminate progress when registry metadata is unavailable", async () => {
    get.mockRejectedValue(new Error("unavailable"));
    expect(await PullProgressService.getLayerSizes("ghcr.io/example/image:dev", "linux", "amd64")).toBeNull();
  });
  test("does not guess an ambiguous platform", async () => {
    get.mockResolvedValueOnce(jsonResponse({ manifests: [] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
  });
  test.each([
    ["httpd:latest", "registry-1.docker.io", "library/httpd"],
    ["ghcr.io/tphakala/birdnet-go:dev", "ghcr.io", "tphakala/birdnet-go"],
    ["lscr.io/linuxserver/sonarr:latest", "lscr.io", "linuxserver/sonarr"],
    ["registry.example:5443/team/nested/image:release", "registry.example:5443", "team/nested/image"],
  ])("follows standard bearer authentication for %s", async (image, host, repository) => {
    get.mockResolvedValueOnce(emptyResponse(401, { "www-authenticate": 'Bearer realm="https://auth.example/token",service="registry.example"' }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "test" }))
      .mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1234 }] }));
    expect(await PullProgressService.getLayerSizes(image, "linux", "amd64")).toEqual({ aaaaaaaaaaaa: 1234 });
    const calls = fetchCalls(get);
    expect(calls[0].url).toContain(`https://${host}/v2/${repository}/manifests/`);
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[0].init.redirect).toBe("manual");
    const tokenUrl = new URL(calls[1].url);
    expect(tokenUrl.origin + tokenUrl.pathname).toBe("https://auth.example/token");
    expect(tokenUrl.searchParams.get("scope")).toBe(`repository:${repository}:pull`);
    expect(tokenUrl.searchParams.get("service")).toBe("registry.example");
    expect(calls[1].init.redirect).toBe("manual");
    expect(calls[2].headers.authorization).toBe("Bearer test");
  });
  test.each([
    ["index.docker.io/httpd:2.4", "https://registry-1.docker.io/v2/library/httpd/manifests/2.4"],
    [`docker.io/httpd:2.4@sha256:${"c".repeat(64)}`, `https://registry-1.docker.io/v2/library/httpd/manifests/sha256:${"c".repeat(64)}`],
    ["localhost/team/app", "https://localhost/v2/team/app/manifests/latest"],
  ])("requests the manifest of %s from its registry", async (image, url) => {
    get.mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1 }] }));
    expect(await PullProgressService.getLayerSizes(image, "linux", "amd64")).toEqual({ aaaaaaaaaaaa: 1 });
    expect(fetchCalls(get)[0].url).toBe(url);
  });
  test.each([0, 32, 1234])("counts duplicate layers of size %s once", async size => {
    const layer = { digest: `sha256:${"a".repeat(64)}`, size };
    get.mockResolvedValueOnce(jsonResponse({ layers: [layer, layer] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toEqual({ aaaaaaaaaaaa: size });
  });
  test("rejects conflicting sizes for the same blob", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    get.mockResolvedValueOnce(jsonResponse({ layers: [{ digest, size: 32 }, { digest, size: 33 }] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
  });
  test("rejects ambiguous shortened layer IDs", async () => {
    get.mockResolvedValueOnce(jsonResponse({ layers: [
      { digest: `sha256:${"a".repeat(64)}`, size: 32 },
      { digest: `sha256:${"a".repeat(12)}${"b".repeat(52)}`, size: 32 },
    ] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
  });
  test("does not follow an insecure token endpoint", async () => {
    get.mockResolvedValueOnce(emptyResponse(401, { "www-authenticate": 'Bearer realm="http://auth.example/token"' }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
  test("selects the actual ARM variant", async () => {
    get.mockResolvedValueOnce(jsonResponse({ manifests: [
      { digest: "sha256:arm6", platform: { os: "linux", architecture: "arm", variant: "v6" } },
      { digest: "sha256:arm7", platform: { os: "linux", architecture: "arm", variant: "v7" } },
    ] })).mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1 }] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "armv7l")).toEqual({ aaaaaaaaaaaa: 1 });
    expect(fetchCalls(get)[1].url).toContain("sha256:arm7");
  });
  test("supports immutable digest references and SHA-512 blob descriptors", async () => {
    const digest = `sha512:${"a".repeat(128)}`;
    get.mockResolvedValueOnce(jsonResponse({ layers: [{ digest, size: 1 }] }));
    expect(await PullProgressService.getLayerSizes(`ghcr.io/team/nested/image@${digest}`, "linux", "amd64")).toEqual({ aaaaaaaaaaaa: 1 });
    expect(fetchCalls(get)[0].url).toContain(`/team/nested/image/manifests/${digest}`);
  });
  test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid byte count %s", async size => {
    get.mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size }] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
  });
  test("denied token access falls back without leaking credentials or breaking updates", async () => {
    get.mockResolvedValueOnce(emptyResponse(401, { "www-authenticate": 'Bearer realm="https://auth.example/token"' }))
      .mockRejectedValueOnce(new Error("access denied"));
    expect(await PullProgressService.getLayerSizes("registry.example/team/private", "linux", "amd64")).toBeNull();
    expect(fetchCalls(get)[1].headers.authorization).toBeUndefined();
  });
  test("omits the service parameter when the challenge has none", async () => {
    get.mockResolvedValueOnce(emptyResponse(401, { "www-authenticate": 'Bearer realm="https://auth.example/token"' }))
      .mockResolvedValueOnce(jsonResponse({ token: "test" }))
      .mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1 }] }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toEqual({ aaaaaaaaaaaa: 1 });
    expect(new URL(fetchCalls(get)[1].url).searchParams.has("service")).toBe(false);
  });
  test("does not follow registry redirects", async () => {
    get.mockResolvedValueOnce(emptyResponse(307, { location: "https://elsewhere.example/v2/library/httpd/manifests/latest" }));
    expect(await PullProgressService.getLayerSizes("httpd", "linux", "amd64")).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
  test("bounds every registry request with a 10 second timeout", async () => {
    const timeout = jest.spyOn(AbortSignal, "timeout");
    get.mockResolvedValueOnce(emptyResponse(401, { "www-authenticate": 'Bearer realm="https://auth.example/token"' }))
      .mockResolvedValueOnce(jsonResponse({ token: "test" }))
      .mockResolvedValueOnce(jsonResponse({ layers: [{ digest: `sha256:${"a".repeat(64)}`, size: 1 }] }));
    await PullProgressService.getLayerSizes("httpd", "linux", "amd64");
    expect(timeout.mock.calls).toEqual([[10000], [10000], [10000]]);
    expect(fetchCalls(get).every(call => call.init.signal instanceof AbortSignal)).toBe(true);
  });
});
