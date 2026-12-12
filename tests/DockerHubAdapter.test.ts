import { DockerhubAdapter } from "../src/registry-factory/DockerhubAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";
import { FetchMock, fetchCalls, jsonResponse, mockFetch, routeFetch } from "./helpers/fetchMock";

describe('DockerHubAdapter', () => {
  test('canHandleImage should return true for DockerHub images', () => {
    expect(DockerhubAdapter.canHandleImage('docker.io/user/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('user/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('image')).toBe(true);
  });

  test('canHandleImage should return false for non-DockerHub images', () => {
    expect(DockerhubAdapter.canHandleImage('unsupported.registry.com/image')).toBe(false);
  });

  test('canHandleImage should return true for DockerHub images without explicit registry', () => {
    expect(DockerhubAdapter.canHandleImage('library/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('user/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('image')).toBe(true);
  });

  describe('getImageUrl', () => {
    it('should return the correct URL for an official library image', () => {
      const adapter = new DockerhubAdapter('officialImage');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/library/officialImage/tags/latest');
    });

    it('should return the correct URL for a user image', () => {
      const adapter = new DockerhubAdapter('user/image');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/user/image/tags/latest');
    });

    it('should return the correct URL with a custom tag', () => {
      const adapter = new DockerhubAdapter('officialImage', 'customTag');
      const url = adapter['getImageUrl']();

      expect(url).toEqual('https://hub.docker.com/v2/repositories/library/officialImage/tags/customTag');
    });
  });

  describe('getVersionLabel', () => {
    const repoPath = 'dockerhub-test/backend';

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

      const adapter = new DockerhubAdapter(repoPath, 'latest');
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

      const adapter = new DockerhubAdapter(repoPath, 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBeNull();
    });
  });
});
