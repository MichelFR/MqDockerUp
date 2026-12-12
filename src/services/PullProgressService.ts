import { httpGet } from "./HttpClient";
import { dockerHubRepository, isDockerHubImage, parseImageReference } from "../utils/imageReference";

export default class PullProgressService {
  public static async getLayerSizes(image: string, os: string, architecture: string): Promise<Record<string, number> | null> {
    try {
      const parsed = parseImageReference(image);
      const dockerHub = isDockerHubImage(image);
      const repository = dockerHub ? dockerHubRepository(image) : parsed.repository;
      const tag = parsed.digest ?? parsed.tag ?? "latest";
      const host = dockerHub ? "registry-1.docker.io" : parsed.registry;
      const options = { headers: {
        Accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      } as Record<string, string>, timeout: 10000, redirect: "manual" as const, validateStatus: (status: number) => status === 200 || status === 401 };
      const getManifest = async (reference: string) => {
        const url = `https://${host}/v2/${repository}/manifests/${reference}`;
        let response = await httpGet(url, options);
        if (response.status === 401) {
          const challenge = response.headers["www-authenticate"];
          if (typeof challenge !== "string" || !/^Bearer\s/i.test(challenge)) throw new Error("Unsupported registry authentication");
          const params: Record<string, string> = {};
          for (const match of challenge.matchAll(/([a-z_]+)="((?:[^"\\]|\\.)*)"/gi)) {
            params[match[1].toLowerCase()] = JSON.parse(`"${match[2]}"`);
          }
          const realm = new URL(params.realm);
          if (realm.protocol !== "https:" || realm.username || realm.password) throw new Error("Unsafe token endpoint");
          const token = await httpGet(realm.href, {
            params: { service: params.service, scope: `repository:${repository}:pull` },
            timeout: 10000, redirect: "manual",
          });
          const bearer = token.data.token || token.data.access_token;
          if (typeof bearer !== "string" || !bearer) throw new Error("Registry token unavailable");
          options.headers.Authorization = `Bearer ${bearer}`;
          response = await httpGet(url, options);
        }
        if (response.status !== 200) throw new Error("Manifest unavailable");
        return response.data;
      };
      let manifest = await getManifest(tag);
      if (Array.isArray(manifest.manifests)) {
        const arm = /^armv([5-8])l$/.exec(architecture);
        const arch = architecture === "x86_64" ? "amd64" : architecture === "aarch64" ? "arm64" : arm ? "arm" : architecture;
        const matches = manifest.manifests.filter((entry: any) => entry.platform?.os === os && entry.platform?.architecture === arch && (!arm || entry.platform?.variant === `v${arm[1]}`));
        if (matches.length !== 1) return null;
        manifest = await getManifest(matches[0].digest);
      }
      if (!Array.isArray(manifest.layers) || !manifest.layers.length) return null;
      const sizes: Record<string, number> = {};
      const digests: Record<string, string> = {};
      for (const layer of manifest.layers) {
        if (!/^sha(?:256|512):[a-f0-9]+$/.test(layer.digest) || !Number.isSafeInteger(layer.size) || layer.size < 0) return null;
        const hash = layer.digest.split(":")[1];
        if (hash.length !== (layer.digest.startsWith("sha256:") ? 64 : 128)) return null;
        const id = hash.slice(0, 12);
        if (id in sizes && (digests[id] !== layer.digest || sizes[id] !== layer.size)) return null;
        digests[id] = layer.digest;
        sizes[id] = layer.size;
      }
      return sizes;
    } catch {
      // Private, unsupported or unavailable registries retain indeterminate progress.
      return null;
    }
  }
}
