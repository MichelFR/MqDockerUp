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
    expect(DockerhubAdapter.canHandleImage('myreg:5000/image')).toBe(false);
    expect(DockerhubAdapter.canHandleImage('localhost/image')).toBe(false);
  });

  test('canHandleImage should accept every Docker Hub host name (#107)', () => {
    expect(DockerhubAdapter.canHandleImage('index.docker.io/user/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('registry-1.docker.io/user/image')).toBe(true);
    expect(DockerhubAdapter.canHandleImage('docker.io/nginx')).toBe(true);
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

    it.each(['docker.io/nginx', 'index.docker.io/nginx', 'registry-1.docker.io/nginx'])('adds the library namespace to the official image %s (#107)', (image) => {
      const adapter = new DockerhubAdapter(image, '1.27');

      expect(adapter['getImageUrl']()).toEqual('https://hub.docker.com/v2/repositories/library/nginx/tags/1.27');
      expect(adapter['getRegistryLocation']()).toEqual({ baseUrl: 'https://registry-1.docker.io/v2', repoPath: 'library/nginx' });
    });

    it('should strip any Docker Hub host from a user image', () => {
      const adapter = new DockerhubAdapter('index.docker.io/user/image');

      expect(adapter['getImageUrl']()).toEqual('https://hub.docker.com/v2/repositories/user/image/tags/latest');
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

describe('DockerhubAdapter.checkForNewDigest (through fetch)', () => {
  let fetchMock: FetchMock;
  beforeEach(() => { fetchMock = mockFetch(); });
  afterEach(() => jest.restoreAllMocks());

  it('returns the tag digest when the tag has images', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ digest: 'sha256:abc123', images: [{ architecture: 'amd64' }] }));
    await expect(new DockerhubAdapter('user/image', '1.2').checkForNewDigest()).resolves.toEqual({ newDigest: 'abc123' });
    expect(fetchCalls(fetchMock)[0].url).toBe('https://hub.docker.com/v2/repositories/user/image/tags/1.2');
  });

  it('returns a null digest when the tag lists no images', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ digest: 'sha256:abc123', images: [] }));
    await expect(new DockerhubAdapter('user/image').checkForNewDigest()).resolves.toEqual({ newDigest: null });
  });

  it('rejects with the HTTP status for a missing tag', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: 'not found' }, { status: 404 }));
    await expect(new DockerhubAdapter('user/missing').checkForNewDigest()).rejects.toMatchObject({ status: 404 });
  });
});
