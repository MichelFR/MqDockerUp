// Kept free of service imports: the self-update helper process may load it too.

/** Host names Docker Hub is reached under in image references. */
export const DOCKER_HUB_HOSTS = ["docker.io", "index.docker.io", "registry-1.docker.io"];

/** The parts of an image reference such as `registry:5000/team/app:1.2@sha256:...`. */
export interface ImageReference {
  /** The registry host (with port), or undefined for Docker Hub's implicit default. */
  registry?: string;
  /** The repository path inside the registry, as written (no `library/` added). */
  repository: string;
  /** The tag, or undefined when the reference has none. */
  tag?: string;
  /** The pinned digest (`sha256:...`), or undefined when the reference has none. */
  digest?: string;
}

/**
 * Splits an image reference the way Docker does: the first path component is a
 * registry only if it contains "." or ":", is "localhost" or has uppercase
 * letters (repository paths are lowercase); a digest follows
 * "@"; a tag is a ":" after the last "/".
 * @param reference The image reference, e.g. Config.Image of a container.
 */
export function parseImageReference(reference: string): ImageReference {
  let name = reference.trim();
  let digest: string | undefined;
  const at = name.indexOf("@");
  if (at >= 0) {
    digest = name.slice(at + 1) || undefined;
    name = name.slice(0, at);
  }
  let tag: string | undefined;
  const colon = name.lastIndexOf(":");
  if (colon > name.lastIndexOf("/")) {
    tag = name.slice(colon + 1) || undefined;
    name = name.slice(0, colon);
  }
  let registry: string | undefined;
  const slash = name.indexOf("/");
  if (slash >= 0) {
    const first = name.slice(0, slash);
    if (first.includes(".") || first.includes(":") || first === "localhost" || first !== first.toLowerCase()) {
      registry = first;
      name = name.slice(slash + 1);
    }
  }
  return { registry, repository: name, tag, digest };
}

/** Whether the reference names an image on Docker Hub (implicitly or explicitly). */
export function isDockerHubImage(reference: string): boolean {
  const { registry } = parseImageReference(reference);
  return !registry || DOCKER_HUB_HOSTS.includes(registry.toLowerCase());
}

/**
 * The Docker Hub repository path of an image, with the `library/` namespace of
 * official images: `nginx`, `docker.io/nginx` and `index.docker.io/nginx` all
 * give `library/nginx`.
 */
export function dockerHubRepository(reference: string): string {
  const { repository } = parseImageReference(reference);
  return repository.includes("/") ? repository : `library/${repository}`;
}
