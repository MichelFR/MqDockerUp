import { DockerhubAdapter } from "../src/registry-factory/DockerhubAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";
import logger from "../src/services/LoggerService";
import { FetchMock, fetchCalls, jsonResponse, mockFetch, routeFetch, textResponse } from "./helpers/fetchMock";

const REGISTRY = 'https://registry-1.docker.io/v2/library/nginx';
const TOKEN_URL = 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/nginx:pull';

const INDEX = {
  mediaType: 'application/vnd.oci.image.index.v1+json',
  manifests: [
    { digest: 'sha256:amd64', platform: { os: 'linux', architecture: 'amd64' } },
    { digest: 'sha256:armv6', platform: { os: 'linux', architecture: 'arm', variant: 'v6' } },
    { digest: 'sha256:armv7', platform: { os: 'linux', architecture: 'arm', variant: 'v7' } },
    { digest: 'sha256:arm64', platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    { digest: 'sha256:attestation', platform: { os: 'unknown', architecture: 'unknown' } },
  ],
};

let fetchMock: FetchMock;

/** Each platform manifest points at a config blob whose version label names the platform. */
function mockRegistry(manifests: Record<string, any>) {
  routeFetch(fetchMock, (url) => {
    if (url === TOKEN_URL) {
      return jsonResponse({ token: 'test-token' });
    }
    const manifestMatch = url.match(/\/manifests\/(.+)$/);
    if (manifestMatch && manifests[manifestMatch[1]]) {
      return jsonResponse(manifests[manifestMatch[1]]);
    }
    const blobMatch = url.match(/\/blobs\/sha256:config-(.+)$/);
    if (blobMatch) {
      return jsonResponse({ config: { Labels: { "org.opencontainers.image.version": `1.0.0-${blobMatch[1]}` } } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
}

function platformManifest(name: string) {
  return { mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: `sha256:config-${name}` } };
}

const MULTI_ARCH = {
  'sha256:index': INDEX,
  'sha256:amd64': platformManifest('amd64'),
  'sha256:armv6': platformManifest('armv6'),
  'sha256:armv7': platformManifest('armv7'),
  'sha256:arm64': platformManifest('arm64'),
};

function manifestRequests(): string[] {
  return fetchCalls(fetchMock).map((call) => call.url).filter((url) => url.includes('/manifests/'));
}

describe('ImageRegistryAdapter.getVersionLabel', () => {
  let adapter: DockerhubAdapter;

  beforeEach(() => {
    fetchMock = mockFetch();
    ImageRegistryAdapter.VersionLabelCache.clear();
    adapter = new DockerhubAdapter('nginx', 'latest');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('multi-arch index selection', () => {
    it('defaults to linux/amd64', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index')).resolves.toBe('1.0.0-amd64');
      expect(manifestRequests()).toEqual([`${REGISTRY}/manifests/sha256:index`, `${REGISTRY}/manifests/sha256:amd64`]);
      expect(fetchCalls(fetchMock).map((call) => call.url)).toContain(`${REGISTRY}/blobs/sha256:config-amd64`);
    });

    it('picks the entry matching the local architecture and variant', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index', { os: 'linux', architecture: 'arm', variant: 'v7' })).resolves.toBe('1.0.0-armv7');
      await expect(adapter.getVersionLabel('index', { os: 'linux', architecture: 'arm64' })).resolves.toBe('1.0.0-arm64');
    });

    it('handles Docker manifest lists', async () => {
      mockRegistry({
        ...MULTI_ARCH,
        'sha256:index': { ...INDEX, mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json' },
      });

      await expect(adapter.getVersionLabel('index', { os: 'linux', architecture: 'arm64', variant: 'v8' })).resolves.toBe('1.0.0-arm64');
    });

    it('returns null without fetching a blob when no entry matches the platform', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index', { os: 'windows', architecture: 'amd64' })).resolves.toBeNull();
      expect(fetchCalls(fetchMock).some((call) => call.url.includes('/blobs/'))).toBe(false);
    });

    it('accepts index, manifest list and single manifest media types', async () => {
      mockRegistry(MULTI_ARCH);
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');

      await adapter.getVersionLabel('index');

      const manifestCall = fetchCalls(fetchMock).find((call) => call.url === `${REGISTRY}/manifests/sha256:index`)!;
      const accept: string = manifestCall.headers.accept;
      expect(accept).toContain('application/vnd.oci.image.index.v1+json');
      expect(accept).toContain('application/vnd.docker.distribution.manifest.list.v2+json');
      expect(accept).toContain('application/vnd.oci.image.manifest.v1+json');
      expect(accept).toContain('application/vnd.docker.distribution.manifest.v2+json');
      expect(manifestCall.init.signal).toBeInstanceOf(AbortSignal);
      expect(timeoutSpy).toHaveBeenCalledTimes(fetchMock.mock.calls.length);
      expect(timeoutSpy.mock.calls.every(([ms]) => ms === 10000)).toBe(true);
    });
  });

  it('reads the config of a single-platform manifest directly', async () => {
    mockRegistry({ 'sha256:single': platformManifest('single') });

    await expect(adapter.getVersionLabel('sha256:single')).resolves.toBe('1.0.0-single');
    expect(manifestRequests()).toEqual([`${REGISTRY}/manifests/sha256:single`]);
  });

  it('parses config blobs returned as text', async () => {
    routeFetch(fetchMock, (url) => {
      if (url === TOKEN_URL) return jsonResponse({ token: 't' });
      if (url.endsWith('/manifests/sha256:single')) return jsonResponse(platformManifest('x'));
      // Registries serve blobs as application/octet-stream
      return textResponse(JSON.stringify({ config: { Labels: { "org.opencontainers.image.version": "3.1.4" } } }), { headers: { 'content-type': 'application/octet-stream' } });
    });

    await expect(adapter.getVersionLabel('single')).resolves.toBe('3.1.4');
  });

  describe('caching', () => {
    it('looks up each digest only once', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index')).resolves.toBe('1.0.0-amd64');
      const callsAfterFirstLookup = fetchMock.mock.calls.length;

      const otherAdapter = new DockerhubAdapter('nginx', 'latest');
      await expect(otherAdapter.getVersionLabel('sha256:index')).resolves.toBe('1.0.0-amd64');

      expect(fetchMock).toHaveBeenCalledTimes(callsAfterFirstLookup);
    });

    it('shares a lookup that is still in flight', async () => {
      mockRegistry(MULTI_ARCH);

      const results = await Promise.all([adapter.getVersionLabel('index'), adapter.getVersionLabel('index')]);

      expect(results).toEqual(['1.0.0-amd64', '1.0.0-amd64']);
      expect(manifestRequests()).toHaveLength(2);
    });

    it('looks up a new digest again', async () => {
      mockRegistry({ ...MULTI_ARCH, 'sha256:single': platformManifest('single') });

      await adapter.getVersionLabel('index');
      await expect(adapter.getVersionLabel('single')).resolves.toBe('1.0.0-single');

      expect(manifestRequests()).toContain(`${REGISTRY}/manifests/sha256:single`);
    });

    it('caches failed lookups and logs them at debug level', async () => {
      const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => logger);
      fetchMock.mockRejectedValue(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));

      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();
      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('aborted due to timeout'));
      debugSpy.mockRestore();
    });

    it('caches lookups that fail with an HTTP error status', async () => {
      const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => logger);
      routeFetch(fetchMock, () => jsonResponse({ errors: [{ code: 'UNAUTHORIZED' }] }, { status: 401 }));

      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();
      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Request failed with status code 401'));
      debugSpy.mockRestore();
    });
  });

  it('returns null without requests for an empty digest', async () => {
    await expect(adapter.getVersionLabel('')).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('ImageRegistryAdapter.selectPlatformManifest', () => {
  it('ignores attestation entries and prefers entries without variant', () => {
    const manifests = [
      { digest: 'sha256:attestation', platform: { os: 'unknown', architecture: 'unknown' } },
      { digest: 'sha256:arm64v8', platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
      { digest: 'sha256:arm64', platform: { os: 'linux', architecture: 'arm64' } },
    ];

    expect(ImageRegistryAdapter.selectPlatformManifest(manifests, { os: 'linux', architecture: 'arm64' }).digest).toBe('sha256:arm64');
    expect(ImageRegistryAdapter.selectPlatformManifest(manifests, { os: 'linux', architecture: 'arm64', variant: 'v8' }).digest).toBe('sha256:arm64v8');
    expect(ImageRegistryAdapter.selectPlatformManifest(manifests, { os: 'linux', architecture: 'amd64' })).toBeNull();
  });

  it('uses an entry without variant when the local variant is not listed', () => {
    const manifests = [
      { digest: 'sha256:amd64', platform: { os: 'linux', architecture: 'amd64' } },
      { digest: 'sha256:arm64', platform: { os: 'linux', architecture: 'arm64' } },
    ];

    expect(ImageRegistryAdapter.selectPlatformManifest(manifests, { os: 'linux', architecture: 'arm64', variant: 'v8' }).digest).toBe('sha256:arm64');
  });
});
