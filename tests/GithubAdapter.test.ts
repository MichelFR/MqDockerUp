jest.mock("../src/services/ConfigService", () => ({
  __esModule: true,
  default: {
    getConfig: () => ({
      accessTokens: { github: "test-token" },
    }),
  },
}));

import { GithubAdapter } from "../src/registry-factory/GithubAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";
import { FetchMock, emptyResponse, fetchCalls, jsonResponse, mockFetch, routeFetch } from "./helpers/fetchMock";

describe('GithubAdapter', () => {
  test('canHandleImage should return true for ghcr images', () => {
    expect(GithubAdapter.canHandleImage('ghcr.io/user/image:latest')).toBe(true);
    expect(GithubAdapter.canHandleImage('ghcr.io/user/image')).toBe(true);
  });

  test('canHandleImage should return false for non-ghcr images', () => {
    expect(GithubAdapter.canHandleImage('unsupported.registry.com/user/image')).toBe(false);
  });

  test('canHandleImage should return false for DockerHub images without explicit registry', () => {
    expect(GithubAdapter.canHandleImage('library/image')).toBe(false);
    expect(GithubAdapter.canHandleImage('user/image')).toBe(false);
    expect(GithubAdapter.canHandleImage('image')).toBe(false);
  });

  describe('getImageUrl', () => {
    it('should return the correct URL for a ghcr image', () => {
      const adapter = new GithubAdapter('ghcr.io/user/image');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://ghcr.io/v2/user/image/manifests/latest');
    });

    it('should return the correct URL with a custom tag', () => {
      const adapter = new GithubAdapter('ghcr.io/user/image', 'customTag');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://ghcr.io/v2/user/image/manifests/customTag');
    });

    it('keeps every path component of a nested repository', () => {
      const adapter = new GithubAdapter('ghcr.io/org/team/image', 'dev');

      expect(adapter['getImageUrl']()).toEqual('https://ghcr.io/v2/org/team/image/manifests/dev');
    });

    it('should return the correct URL with latest tag', () => {
      const adapter = new GithubAdapter('ghcr.io/user/image', 'latest');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://ghcr.io/v2/user/image/manifests/latest');
    });
  });

  describe('getVersionLabel', () => {
    const repoPath = 'user/image';

    let fetchMock: FetchMock;

    function mockRegistryFlow(version: string | null) {
      routeFetch(fetchMock, (url) => {
        if (url === `https://ghcr.io/v2/${repoPath}/manifests/sha256:indexdigest`) {
          return jsonResponse({
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
              { digest: 'sha256:amd64manifest', platform: { os: 'linux', architecture: 'amd64' } },
            ],
          });
        }
        if (url === `https://ghcr.io/v2/${repoPath}/manifests/sha256:amd64manifest`) {
          return jsonResponse({ config: { digest: 'sha256:configdigest' } });
        }
        if (url === `https://ghcr.io/v2/${repoPath}/blobs/sha256:configdigest`) {
          const labels = version ? { "org.opencontainers.image.version": version } : {};
          return jsonResponse({ config: { Labels: labels } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });
    }

    beforeEach(() => {
      fetchMock = mockFetch();
      ImageRegistryAdapter.VersionLabelCache.clear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('resolves the version label from the registry config blob', async () => {
      mockRegistryFlow('2.15.3');
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');

      const adapter = new GithubAdapter('ghcr.io/user/image', 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBe('2.15.3');
      const calls = fetchCalls(fetchMock);
      const manifestCall = calls.find((call) => call.url === `https://ghcr.io/v2/${repoPath}/manifests/sha256:indexdigest`);
      expect(manifestCall?.init.signal).toBeInstanceOf(AbortSignal);
      expect(timeoutSpy).toHaveBeenCalledTimes(calls.length);
      expect(timeoutSpy.mock.calls.every(([ms]) => ms === 10000)).toBe(true);
      // The configured token is sent base64-encoded, as GHCR expects
      expect(manifestCall?.headers.authorization).toBe(`Bearer ${Buffer.from('test-token').toString('base64')}`);
    });

    it('returns null when the config blob has no version label', async () => {
      mockRegistryFlow(null);

      const adapter = new GithubAdapter('ghcr.io/user/image', 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBeNull();
    });
  });

  describe('checkForNewDigest', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reads the digest header of the tag manifest with the OCI index Accept header', async () => {
      const fetchMock = mockFetch();
      routeFetch(fetchMock, () => emptyResponse(200, { 'Docker-Content-Digest': 'sha256:abc123' }));

      const adapter = new GithubAdapter('ghcr.io/user/image', 'latest');
      await expect(adapter.checkForNewDigest()).resolves.toEqual({ newDigest: 'abc123' });

      const [call] = fetchCalls(fetchMock);
      expect(call.url).toBe('https://ghcr.io/v2/user/image/manifests/latest');
      expect(call.headers.accept).toBe('application/vnd.oci.image.index.v1+json');
    });

    it('rejects with the HTTP status for a non-2xx response', async () => {
      const fetchMock = mockFetch();
      routeFetch(fetchMock, () => emptyResponse(404));

      const adapter = new GithubAdapter('ghcr.io/user/image', 'latest');
      await expect(adapter.checkForNewDigest()).rejects.toMatchObject({ status: 404, response: { status: 404 } });
    });
  });
});
