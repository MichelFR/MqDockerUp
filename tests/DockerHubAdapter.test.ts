const mockGet = jest.fn();

// Lazy wrappers: @swc/jest hoists imports above `mockGet`, so the factory
// must not read it while the mocked module is first loaded.
jest.mock("axios", () => ({
  create: jest.fn(() => ({ get: (...args: unknown[]) => mockGet(...args) })),
  get: (...args: unknown[]) => mockGet(...args),
}));

import { DockerhubAdapter } from "../src/registry-factory/DockerhubAdapter";
import { ImageRegistryAdapter } from "../src/registry-factory/ImageRegistryAdapter";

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

    function mockRegistryFlow(version: string | null) {
      mockGet.mockImplementation((url: string) => {
        if (url === `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repoPath}:pull`) {
          return Promise.resolve({ data: { token: 'test-token' } });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:indexdigest`) {
          return Promise.resolve({ data: {
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
              { digest: 'sha256:amd64manifest', platform: { os: 'linux', architecture: 'amd64' } },
            ],
          } });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:amd64manifest`) {
          return Promise.resolve({ data: { config: { digest: 'sha256:configdigest' } } });
        }
        if (url === `https://registry-1.docker.io/v2/${repoPath}/blobs/sha256:configdigest`) {
          const labels = version ? { "org.opencontainers.image.version": version } : {};
          return Promise.resolve({ data: { config: { Labels: labels } } });
        }
        return Promise.reject(new Error(`Unexpected URL: ${url}`));
      });
    }

    beforeEach(() => {
      mockGet.mockReset();
      ImageRegistryAdapter.VersionLabelCache.clear();
    });

    it('resolves the version label from the registry config blob', async () => {
      mockRegistryFlow('2.15.3');

      const adapter = new DockerhubAdapter(repoPath, 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBe('2.15.3');
      expect(mockGet).toHaveBeenCalledWith(
        `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repoPath}:pull`,
        expect.objectContaining({ timeout: 10000 })
      );
      expect(mockGet).toHaveBeenCalledWith(
        `https://registry-1.docker.io/v2/${repoPath}/manifests/sha256:indexdigest`,
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) })
      );
    });

    it('returns null when the config blob has no version label', async () => {
      mockRegistryFlow(null);

      const adapter = new DockerhubAdapter(repoPath, 'latest');
      const result = await adapter.getVersionLabel('indexdigest');

      expect(result).toBeNull();
    });
  });
});
