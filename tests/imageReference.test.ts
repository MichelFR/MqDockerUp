import { dockerHubRepository, isDockerHubImage, parseImageReference } from "../src/utils/imageReference";

const DIGEST = `sha256:${"0335".repeat(16)}`;

describe("parseImageReference", () => {
  test.each([
    ["nginx", { registry: undefined, repository: "nginx", tag: undefined, digest: undefined }],
    ["nginx:1.27", { registry: undefined, repository: "nginx", tag: "1.27", digest: undefined }],
    ["user/app:dev", { registry: undefined, repository: "user/app", tag: "dev", digest: undefined }],
    ["docker.io/nginx", { registry: "docker.io", repository: "nginx", tag: undefined, digest: undefined }],
    ["ghcr.io/org/nested/app:1", { registry: "ghcr.io", repository: "org/nested/app", tag: "1", digest: undefined }],
    ["myreg:5000/app", { registry: "myreg:5000", repository: "app", tag: undefined, digest: undefined }],
    ["myreg:5000/team/app:1.2", { registry: "myreg:5000", repository: "team/app", tag: "1.2", digest: undefined }],
    ["localhost/app:dev", { registry: "localhost", repository: "app", tag: "dev", digest: undefined }],
    [`tensorchord/pgvecto-rs:pg14-v0.1.11@${DIGEST}`, { registry: undefined, repository: "tensorchord/pgvecto-rs", tag: "pg14-v0.1.11", digest: DIGEST }],
    [`redis@${DIGEST}`, { registry: undefined, repository: "redis", tag: undefined, digest: DIGEST }],
    ["MyRegistry/app", { registry: "MyRegistry", repository: "app", tag: undefined, digest: undefined }],
    [`myreg:5000/app@${DIGEST}`, { registry: "myreg:5000", repository: "app", tag: undefined, digest: DIGEST }],
  ])("splits %s", (reference, expected) => {
    expect(parseImageReference(reference)).toEqual(expected);
  });

  test.each([
    ["nginx", "library/nginx"],
    ["docker.io/nginx", "library/nginx"],
    ["index.docker.io/nginx:1", "library/nginx"],
    ["registry-1.docker.io/nginx", "library/nginx"],
    ["docker.io/user/app", "user/app"],
    ["user/app:dev", "user/app"],
  ])("maps %s to the Docker Hub repository %s", (reference, repository) => {
    expect(isDockerHubImage(reference)).toBe(true);
    expect(dockerHubRepository(reference)).toBe(repository);
  });

  test.each(["ghcr.io/user/app", "lscr.io/linuxserver/sonarr", "myreg:5000/app", "localhost/app"])("%s is not on Docker Hub", reference => {
    expect(isDockerHubImage(reference)).toBe(false);
  });
});
