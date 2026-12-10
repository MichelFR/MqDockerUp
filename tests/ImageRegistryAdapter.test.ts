const mockGet = jest.fn();

jest.mock("axios", () => ({
  create: jest.fn(() => ({ get: mockGet })),
}));

import { DockerhubAdapter } from "../src/registry-factory/DockerhubAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";
import logger from "../src/services/LoggerService";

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

/** Each platform manifest points at a config blob whose version label names the platform. */
function mockRegistry(manifests: Record<string, any>) {
  mockGet.mockImplementation((url: string) => {
    if (url === TOKEN_URL) {
      return Promise.resolve({ data: { token: 'test-token' } });
    }
    const manifestMatch = url.match(/\/manifests\/(.+)$/);
    if (manifestMatch && manifests[manifestMatch[1]]) {
      return Promise.resolve({ data: manifests[manifestMatch[1]] });
    }
    const blobMatch = url.match(/\/blobs\/sha256:config-(.+)$/);
    if (blobMatch) {
      return Promise.resolve({ data: { config: { Labels: { "org.opencontainers.image.version": `1.0.0-${blobMatch[1]}` } } } });
    }
    return Promise.reject(new Error(`Unexpected URL: ${url}`));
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
  return mockGet.mock.calls.map((call) => call[0]).filter((url: string) => url.includes('/manifests/'));
}

describe('ImageRegistryAdapter.getVersionLabel', () => {
  let adapter: DockerhubAdapter;

  beforeEach(() => {
    mockGet.mockReset();
    ImageRegistryAdapter.VersionLabelCache.clear();
    adapter = new DockerhubAdapter('nginx', 'latest');
  });

  describe('multi-arch index selection', () => {
    it('defaults to linux/amd64', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index')).resolves.toBe('1.0.0-amd64');
      expect(manifestRequests()).toEqual([`${REGISTRY}/manifests/sha256:index`, `${REGISTRY}/manifests/sha256:amd64`]);
      expect(mockGet).toHaveBeenCalledWith(`${REGISTRY}/blobs/sha256:config-amd64`, expect.anything());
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
      expect(mockGet.mock.calls.some((call) => call[0].includes('/blobs/'))).toBe(false);
    });

    it('accepts index, manifest list and single manifest media types', async () => {
      mockRegistry(MULTI_ARCH);

      await adapter.getVersionLabel('index');

      const manifestCall = mockGet.mock.calls.find((call) => call[0] === `${REGISTRY}/manifests/sha256:index`);
      const accept: string = manifestCall[1].headers.Accept;
      expect(accept).toContain('application/vnd.oci.image.index.v1+json');
      expect(accept).toContain('application/vnd.docker.distribution.manifest.list.v2+json');
      expect(accept).toContain('application/vnd.oci.image.manifest.v1+json');
      expect(accept).toContain('application/vnd.docker.distribution.manifest.v2+json');
      expect(manifestCall[1].timeout).toBe(10000);
    });
  });

  it('reads the config of a single-platform manifest directly', async () => {
    mockRegistry({ 'sha256:single': platformManifest('single') });

    await expect(adapter.getVersionLabel('sha256:single')).resolves.toBe('1.0.0-single');
    expect(manifestRequests()).toEqual([`${REGISTRY}/manifests/sha256:single`]);
  });

  it('parses config blobs returned as text', async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === TOKEN_URL) return Promise.resolve({ data: { token: 't' } });
      if (url.endsWith('/manifests/sha256:single')) return Promise.resolve({ data: platformManifest('x') });
      return Promise.resolve({ data: JSON.stringify({ config: { Labels: { "org.opencontainers.image.version": "3.1.4" } } }) });
    });

    await expect(adapter.getVersionLabel('single')).resolves.toBe('3.1.4');
  });

  describe('caching', () => {
    it('looks up each digest only once', async () => {
      mockRegistry(MULTI_ARCH);

      await expect(adapter.getVersionLabel('index')).resolves.toBe('1.0.0-amd64');
      const callsAfterFirstLookup = mockGet.mock.calls.length;

      const otherAdapter = new DockerhubAdapter('nginx', 'latest');
      await expect(otherAdapter.getVersionLabel('sha256:index')).resolves.toBe('1.0.0-amd64');

      expect(mockGet).toHaveBeenCalledTimes(callsAfterFirstLookup);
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
      mockGet.mockRejectedValue(new Error('timeout of 10000ms exceeded'));

      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();
      await expect(adapter.getVersionLabel('index')).resolves.toBeNull();

      expect(mockGet).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('timeout of 10000ms exceeded'));
      debugSpy.mockRestore();
    });
  });

  it('returns null without requests for an empty digest', async () => {
    await expect(adapter.getVersionLabel('')).resolves.toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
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
