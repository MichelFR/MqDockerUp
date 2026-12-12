import { LscrAdapter } from "../src/registry-factory/LscrAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";
import { FetchMock, fetchCalls, jsonResponse, mockFetch, routeFetch } from "./helpers/fetchMock";

describe('LscrAdapter', () => {
  test('canHandleImage should return true for lscr images', () => {
    expect(LscrAdapter.canHandleImage('lscr.io/user/image:latest')).toBe(true);
    expect(LscrAdapter.canHandleImage('lscr.io/user/image')).toBe(true);
  });

  test('canHandleImage should return false for non-lscr images', () => {
    expect(LscrAdapter.canHandleImage('unsupported.registry.com/user/image')).toBe(false);
  });

  test('canHandleImage should return false for DockerHub images without explicit registry', () => {
    expect(LscrAdapter.canHandleImage('library/image')).toBe(false);
    expect(LscrAdapter.canHandleImage('user/image')).toBe(false);
    expect(LscrAdapter.canHandleImage('image')).toBe(false);
  });

  describe('getImageUrl', () => {
    it('should return the correct URL for a lscr image', () => {
      const adapter = new LscrAdapter('lscr.io/user/image');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/user/image/tags?name=latest');
    });

    it('should return the correct URL with a custom tag', () => {
      const adapter = new LscrAdapter('lscr.io/user/image', 'customTag');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/user/image/tags?name=customTag');
    });

    it('should return the correct URL with latest tag', () => {
      const adapter = new LscrAdapter('lscr.io/user/image', 'latest');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/user/image/tags?name=latest');
    });
  });

  describe('getVersionLabel', () => {
    const repoPath = 'lscr-test/backend';

    let fetchMock: FetchMock;

    function mockRegistryFlow(version: string | null) {
      routeFetch(fetchMock, (url) => {
        if (url === `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repoPath}:pull`) {
          return jsonResponse({ token: 'test-token' });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:indexdigest`) {
          return jsonResponse({
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
              { digest: 'sha256:amd64manifest', platform: { os: 'linux', architecture: 'amd64' } },
            ],
          });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:amd64manifest`) {
          return jsonResponse({ config: { digest: 'sha256:configdigest' } });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/blobs/sha256:configdigest`) {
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

      const adapter = new LscrAdapter(`lscr.io/${repoPath}`, 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBe('2.15.3');
      const calls = fetchCalls(fetchMock);
      const tokenCall = calls.find((call) => call.url === `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repoPath}:pull`);
      expect(tokenCall?.init.signal).toBeInstanceOf(AbortSignal);
      expect(timeoutSpy).toHaveBeenCalledTimes(calls.length);
      expect(timeoutSpy.mock.calls.every(([ms]) => ms === 10000)).toBe(true);
      const manifestCall = calls.find((call) => call.url === `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:indexdigest`);
      expect(manifestCall?.headers.authorization).toBe('Bearer test-token');
    });

    it('returns null when the config blob has no version label', async () => {
      mockRegistryFlow(null);

      const adapter = new LscrAdapter(`lscr.io/${repoPath}`, 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBeNull();
    });
  });
});

describe('LscrAdapter.checkForNewDigest (through fetch)', () => {
  let fetchMock: FetchMock;
  beforeEach(() => { fetchMock = mockFetch(); });
  afterEach(() => jest.restoreAllMocks());

  it('returns the digest of the first result when it has images', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: [{ digest: 'sha256:def456', images: [{ architecture: 'arm64' }] }] }));
    await expect(new LscrAdapter('lscr.io/linuxserver/sonarr').checkForNewDigest()).resolves.toEqual({ newDigest: 'def456' });
  });

  it('returns a null digest when the result lists no images', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: [{ digest: 'sha256:def456', images: [] }] }));
    await expect(new LscrAdapter('lscr.io/linuxserver/sonarr').checkForNewDigest()).resolves.toEqual({ newDigest: null });
  });

  it('rejects with the HTTP status when the lookup fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, { status: 503 }));
    await expect(new LscrAdapter('lscr.io/linuxserver/sonarr').checkForNewDigest()).rejects.toMatchObject({ status: 503 });
  });
});
