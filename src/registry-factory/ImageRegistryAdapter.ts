import { HttpClient } from "../services/HttpClient";
import logger from "../services/LoggerService";

/** Platform of the local image, used to pick the matching entry of a multi-arch index. */
export interface ImagePlatform {
    os: string;
    architecture: string;
    variant?: string;
}

/** Location of an image in a Docker Registry HTTP API v2 compatible registry. */
export interface RegistryLocation {
    /** Base URL of the registry API, e.g. https://registry-1.docker.io/v2 */
    baseUrl: string;
    /** Repository path inside the registry, e.g. library/nginx */
    repoPath: string;
}

export const DEFAULT_PLATFORM: ImagePlatform = { os: 'linux', architecture: 'amd64' };

export const VERSION_LABEL = 'org.opencontainers.image.version';

const MANIFEST_ACCEPT = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const INDEX_MEDIA_TYPES = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
];

/** Upper bound for nested indexes, guards against malformed or looping registries. */
const MAX_INDEX_DEPTH = 3;

/** Upper bound for cached digests; the oldest entries are dropped first. */
const MAX_VERSION_CACHE_ENTRIES = 1000;

export abstract class ImageRegistryAdapter {
    /** Timeout in milliseconds for every registry request. */
    public static readonly REQUEST_TIMEOUT_MS = 10000;

    /**
     * Version label per registry/repository@digest. A digest is immutable, so its
     * label never changes; failed lookups are cached as null as well so every
     * digest causes at most one set of registry requests.
     */
    public static VersionLabelCache = new Map<string, Promise<string | null>>();

    protected http: HttpClient;
    protected image: string;
    protected oldDigest: string | null = null;

    constructor(image: string, accessToken?: string) {
        // base64 the token
        let accessToken64 = accessToken ? Buffer.from(accessToken).toString('base64') : "";
        this.image = image;
        this.http = new HttpClient({
            headers: this.createHeaders(accessToken64),
            timeout: ImageRegistryAdapter.REQUEST_TIMEOUT_MS,
        });
    }

    private createHeaders(accessToken?: string): Record<string, string> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
        };

        if (accessToken) {
            headers['Authorization'] = `Bearer ${accessToken}`;
        }

        return headers;
    }

    abstract checkForNewDigest(): Promise<{ newDigest: string; }>;

    /**
     * Returns where the image lives in a registry v2 API, or null if the
     * adapter cannot resolve version labels.
     */
    protected abstract getRegistryLocation(): RegistryLocation | null;

    /**
     * Returns extra headers needed to authenticate against the registry v2 API.
     * Defaults to none, so only the adapter's HTTP client headers are sent.
     */
    protected async getRegistryAuthHeaders(_location: RegistryLocation): Promise<Record<string, string>> {
        return {};
    }

    /**
     * Fetches an anonymous pull token from Docker Hub's auth service.
     */
    protected async getDockerHubAuthHeaders(location: RegistryLocation): Promise<Record<string, string>> {
        const tokenResponse = await this.http.get(
            `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${location.repoPath}:pull`,
            { timeout: ImageRegistryAdapter.REQUEST_TIMEOUT_MS }
        );
        const token = tokenResponse.data?.token ?? tokenResponse.data?.access_token;
        if (!token) {
            throw new Error('Docker Hub auth service returned no token');
        }
        return { Authorization: `Bearer ${token}` };
    }

    /**
     * Resolves the org.opencontainers.image.version label of the image with the
     * given manifest (or index) digest. For multi-arch images the manifest
     * matching the given platform is used. Results are cached per digest.
     *
     * @param digest - The manifest or index digest, with or without the sha256: prefix.
     * @param platform - Platform of the local image.
     * @returns The version label, or null if it has none or the lookup failed.
     */
    async getVersionLabel(digest: string, platform: ImagePlatform = DEFAULT_PLATFORM): Promise<string | null> {
        if (!digest) return null;

        const location = this.getRegistryLocation();
        if (!location) return null;

        const fullDigest = digest.includes(':') ? digest : `sha256:${digest}`;
        const cacheKey = `${location.baseUrl}/${location.repoPath}@${fullDigest}|${ImageRegistryAdapter.platformKey(platform)}`;

        const cache = ImageRegistryAdapter.VersionLabelCache;
        const cached = cache.get(cacheKey);
        if (cached) return cached;

        const lookup = this.lookupVersionLabel(location, fullDigest, platform).catch((error: any) => {
            logger.debug(`Failed to resolve version label for ${location.repoPath}@${fullDigest}: ${error?.message || error}`);
            return null;
        });

        if (cache.size >= MAX_VERSION_CACHE_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(cacheKey, lookup);

        return lookup;
    }

    private async lookupVersionLabel(location: RegistryLocation, digest: string, platform: ImagePlatform): Promise<string | null> {
        const authHeaders = await this.getRegistryAuthHeaders(location);

        let reference = digest;
        let manifest: any = null;
        for (let depth = 0; depth < MAX_INDEX_DEPTH; depth++) {
            const response = await this.http.get(`${location.baseUrl}/${location.repoPath}/manifests/${reference}`, {
                headers: { ...authHeaders, Accept: MANIFEST_ACCEPT },
                timeout: ImageRegistryAdapter.REQUEST_TIMEOUT_MS,
            });
            const data = response.data;

            if (!ImageRegistryAdapter.isIndex(data)) {
                manifest = data;
                break;
            }

            const entry = ImageRegistryAdapter.selectPlatformManifest(data.manifests, platform);
            if (!entry) {
                logger.debug(`No manifest for platform ${ImageRegistryAdapter.platformKey(platform)} in ${location.repoPath}@${reference}`);
                return null;
            }
            reference = entry.digest;
        }

        const configDigest = manifest?.config?.digest;
        if (!configDigest) {
            logger.debug(`Manifest of ${location.repoPath}@${digest} has no config blob`);
            return null;
        }

        const configResponse = await this.http.get(`${location.baseUrl}/${location.repoPath}/blobs/${configDigest}`, {
            headers: authHeaders,
            timeout: ImageRegistryAdapter.REQUEST_TIMEOUT_MS,
        });
        const config = typeof configResponse.data === 'string' ? JSON.parse(configResponse.data) : configResponse.data;
        return config?.config?.Labels?.[VERSION_LABEL] ?? null;
    }

    private static isIndex(data: any): boolean {
        return INDEX_MEDIA_TYPES.includes(data?.mediaType) || (Array.isArray(data?.manifests) && !data?.config);
    }

    private static platformKey(platform: ImagePlatform): string {
        return [platform.os, platform.architecture, platform.variant].filter(Boolean).join('/');
    }

    /**
     * Picks the index entry matching the platform. Entries with a matching
     * os/architecture are considered; an exact variant match wins, otherwise an
     * entry without variant, otherwise the first candidate.
     */
    static selectPlatformManifest(manifests: any[], platform: ImagePlatform): any | null {
        if (!Array.isArray(manifests)) return null;

        const candidates = manifests.filter((m) =>
            m?.digest &&
            m.platform?.os === platform.os &&
            m.platform?.architecture === platform.architecture
        );
        if (candidates.length === 0) return null;

        if (platform.variant) {
            const exact = candidates.find((m) => m.platform.variant === platform.variant);
            if (exact) return exact;
        }

        return candidates.find((m) => !m.platform.variant) ?? candidates[0];
    }

    protected removeSHA256Prefix(input: string): string {
        const prefix = "sha256:";

        if (input.startsWith(prefix)) {
          return input.slice(prefix.length);
        } else {
          return input;
        }
      }
}
