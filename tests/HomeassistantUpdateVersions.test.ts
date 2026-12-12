jest.mock("../src/index", () => ({
  mqttClient: { publish: jest.fn(), on: jest.fn(), end: jest.fn() },
}));

import HomeassistantService from "../src/services/HomeassistantService";
import DockerService from "../src/services/DockerService";
import TopicService from "../src/services/TopicService";
import SelfUpdateService from "../src/services/SelfUpdateService";

const CURRENT = "aaaaaaaaaaaa1111111111111111111111111111111111111111111111111111";
const NEW = "bbbbbbbbbbbb2222222222222222222222222222222222222222222222222222";

describe("HomeassistantService.formatUpdateVersions", () => {
  const format = (installed: string | null, latest: string | null, current = CURRENT, next = NEW) =>
    HomeassistantService.formatUpdateVersions("latest", current, next, installed, latest);

  test("shows the version label on both sides when up to date", () => {
    expect(format("1.2.3", "1.2.3", CURRENT, CURRENT)).toEqual({ installedVersion: "1.2.3", latestVersion: "1.2.3" });
  });

  test("shows the digest when up to date without a label", () => {
    expect(format(null, null, CURRENT, CURRENT)).toEqual({ installedVersion: "latest: aaaaaaaaaaaa", latestVersion: "latest: aaaaaaaaaaaa" });
  });

  test("shows both labels when they differ", () => {
    expect(format("1.2.3", "1.3.0")).toEqual({ installedVersion: "1.2.3", latestVersion: "1.3.0" });
  });

  test("adds the short digest when a rebuild keeps the same label", () => {
    const result = format("1.2.3", "1.2.3");

    expect(result).toEqual({ installedVersion: "1.2.3 (aaaaaaaaaaaa)", latestVersion: "1.2.3 (bbbbbbbbbbbb)" });
    expect(result.installedVersion).not.toEqual(result.latestVersion);
  });

  test.each([
    ["installed", null, "2.15.3"],
    ["latest", "2.15.3", null],
    ["both", null, null],
  ])("falls back to digests on both sides when the %s label is missing", (_side, installed, latest) => {
    expect(format(installed, latest)).toEqual({ installedVersion: "latest: aaaaaaaaaaaa", latestVersion: "latest: bbbbbbbbbbbb" });
  });

  test("keeps the values different when there is no local digest", () => {
    const result = format("1.2.3", "1.2.3", "", NEW);

    expect(result).toEqual({ installedVersion: "latest: ", latestVersion: "latest: bbbbbbbbbbbb" });
  });
});

describe("HomeassistantService.publishImageUpdateMessage", () => {
  const container: any = { Id: "c1", Name: "/web", Config: { Image: "nginx:latest" } };

  function setup(installedLabel: string | undefined, latestLabel: string | null, imageExtras: any = {}) {
    jest.spyOn(DockerService, "getImageInfo").mockResolvedValue({
      RepoDigests: [`nginx@sha256:${CURRENT}`],
      Config: { Labels: installedLabel ? { "org.opencontainers.image.version": installedLabel } : {} },
      ...imageExtras,
    } as any);
    jest.spyOn(DockerService, "getImageNewDigest").mockResolvedValue(NEW);
    jest.spyOn(DockerService, "getSourceRepo").mockResolvedValue(null);
    jest.spyOn(TopicService, "getDeviceName").mockReturnValue("web");
    jest.spyOn(TopicService, "getUpdateTopic").mockReturnValue("ha/update/web/config");
    return jest.spyOn(DockerService, "getImageVersionLabel").mockResolvedValue(latestLabel);
  }

  function publishedPayload(client: any) {
    expect(client.publish).toHaveBeenCalledTimes(1);
    return JSON.parse(client.publish.mock.calls[0][1]);
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    HomeassistantService.resetPublishCache();
  });

  test("publishes the version labels and asks the registry with the new digest and local platform", async () => {
    const lookup = setup("1.2.3", "1.3.0", { Os: "linux", Architecture: "arm64", Variant: "v8" });
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(payload.installed_version).toBe("1.2.3");
    expect(payload.latest_version).toBe("1.3.0");
    expect(lookup).toHaveBeenCalledWith("nginx", "latest", NEW, { os: "linux", architecture: "arm64", variant: "v8" });
  });

  test("keeps checking MqDockerUp itself when its running image is gone after a rolled-back self-update", async () => {
    setup("2.3.2", "2.4.0");
    jest.spyOn(SelfUpdateService, "isSelf").mockReturnValue(true);
    (DockerService.getImageInfo as jest.Mock).mockRejectedValue({ statusCode: 404, message: "no such image" });
    const self: any = { Id: "self", Name: "/mqdockerup", Image: "sha256:old", Config: { Image: "micrib/mqdockerup:latest", Labels: { "org.opencontainers.image.version": "2.3.2" } } };
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(self, client);

    const payload = publishedPayload(client);
    expect(payload.installed_version).toBe("2.3.2");
    expect(payload.latest_version).toBe("2.4.0");
  });

  test("skips a container whose image cannot be inspected", async () => {
    setup("1.2.3", "1.3.0");
    (DockerService.getImageInfo as jest.Mock).mockRejectedValue({ statusCode: 404, message: "no such image" });
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    expect(client.publish).not.toHaveBeenCalled();
  });

  test("defaults the platform to linux/amd64", async () => {
    const lookup = setup("1.2.3", "1.3.0");

    await HomeassistantService.publishImageUpdateMessage(container, { publish: jest.fn() });

    expect(lookup).toHaveBeenCalledWith("nginx", "latest", NEW, { os: "linux", architecture: "amd64", variant: undefined });
  });

  test("keeps the update visible when a rebuild has the same label", async () => {
    setup("1.2.3", "1.2.3");
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(payload.installed_version).toBe("1.2.3 (aaaaaaaaaaaa)");
    expect(payload.latest_version).toBe("1.2.3 (bbbbbbbbbbbb)");
  });

  test("uses digests on both sides when the latest label cannot be resolved", async () => {
    setup("2.15.3", null);
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(payload.installed_version).toBe("latest: aaaaaaaaaaaa");
    expect(payload.latest_version).toBe("latest: bbbbbbbbbbbb");
  });

  test("skips the registry lookup when the installed image has no label", async () => {
    const lookup = setup(undefined, "2.15.3");
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(lookup).not.toHaveBeenCalled();
    expect(payload.installed_version).toBe("latest: aaaaaaaaaaaa");
    expect(payload.latest_version).toBe("latest: bbbbbbbbbbbb");
  });

  test("skips the registry lookup when the image is up to date", async () => {
    const lookup = setup("1.2.3", "9.9.9");
    jest.spyOn(DockerService, "getImageNewDigest").mockResolvedValue(CURRENT);
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(lookup).not.toHaveBeenCalled();
    expect(payload.installed_version).toBe("1.2.3");
    expect(payload.latest_version).toBe("1.2.3");
  });

  test("leaves release_url out instead of linking MqDockerUp when no source repo is known (#611)", async () => {
    setup("1.2.3", "1.3.0");
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    const payload = publishedPayload(client);
    expect(payload).not.toHaveProperty("release_url");
    expect(client.publish.mock.calls[0][1]).not.toContain("MichelFR/MqDockerUp/releases");
  });

  test("links the releases page of a found source repo", async () => {
    setup("1.2.3", "1.3.0");
    jest.spyOn(DockerService, "getSourceRepo").mockResolvedValue("https://github.com/nginx/nginx.git/");
    const client = { publish: jest.fn() };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    expect(publishedPayload(client).release_url).toBe("https://github.com/nginx/nginx/releases");
  });
});

describe("HomeassistantService with images pinned by digest (#221)", () => {
  const PINNED = `sha256:0335${"d".repeat(60)}`;

  function setup(label?: string) {
    const inspect = jest.spyOn(DockerService, "getImageInfo").mockResolvedValue({
      RepoDigests: [`tensorchord/pgvecto-rs@${PINNED}`],
      Config: { Labels: label ? { "org.opencontainers.image.version": label } : {} },
    } as any);
    const registry = jest.spyOn(DockerService, "getImageNewDigest").mockResolvedValue(NEW);
    const source = jest.spyOn(DockerService, "getSourceRepo").mockResolvedValue(null);
    jest.spyOn(TopicService, "getDeviceName").mockReturnValue("db");
    jest.spyOn(TopicService, "getUpdateTopic").mockReturnValue("ha/update/db/config");
    return { inspect, registry, source };
  }

  beforeEach(() => {
    jest.restoreAllMocks();
    HomeassistantService.resetPublishCache();
  });

  test("reports a tag pinned by digest as up to date without asking the registry", async () => {
    const { inspect, registry, source } = setup();
    const client = { publish: jest.fn() };
    const container: any = { Id: "c1", Name: "/db", Image: "sha256:localimage", Config: { Image: `tensorchord/pgvecto-rs:pg14-v0.1.11@${PINNED}` } };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    expect(registry).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledWith("sha256:localimage");
    expect(source).toHaveBeenCalledWith("tensorchord/pgvecto-rs", "pg14-v0.1.11", "sha256:localimage");
    const payload = JSON.parse(client.publish.mock.calls[0][1]);
    expect(payload.installed_version).toBe("pg14-v0.1.11: 0335dddddddd");
    expect(payload.latest_version).toBe(payload.installed_version);
    expect(payload.title).toBe("tensorchord/pgvecto-rs:pg14-v0.1.11@sha256:0335dddddddd");
  });

  test("uses the version label of an image pinned without a tag", async () => {
    const { registry } = setup("0.1.11");
    const client = { publish: jest.fn() };
    const container: any = { Id: "c1", Name: "/db", Image: "sha256:localimage", Config: { Image: `tensorchord/pgvecto-rs@${PINNED}` } };

    await HomeassistantService.publishImageUpdateMessage(container, client);

    expect(registry).not.toHaveBeenCalled();
    const payload = JSON.parse(client.publish.mock.calls[0][1]);
    expect(payload.installed_version).toBe("0.1.11");
    expect(payload.latest_version).toBe("0.1.11");
    expect(payload.title).toBe("tensorchord/pgvecto-rs@sha256:0335dddddddd");
  });

  test("shows the image and tag of a pinned image on its device", async () => {
    const client = { publish: jest.fn() };
    const container: any = {
      Id: "c1", Name: "/db", Image: "sha256:localimage", Config: { Image: `myreg:5000/team/app:1.2@${PINNED}` },
      State: { Status: "running" }, HostConfig: {},
    };
    jest.spyOn(TopicService, "getDeviceName").mockReturnValue("db");
    jest.spyOn(TopicService, "getStateTopic").mockReturnValue("ha/state/db");

    await HomeassistantService.publishContainerMessage(container, client);

    const payload = JSON.parse(client.publish.mock.calls[0][1]);
    expect(payload.dockerImage).toBe("myreg:5000/team/app");
    expect(payload.dockerTag).toBe("1.2");
    expect(payload.dockerRegistry).toBe("Not Found");
  });
});

describe("HomeassistantService.getReleaseUrl", () => {
  test.each([
    [null, null],
    [undefined, null],
    ["", null],
    ["not a url", null],
    ["git@github.com:x/y.git", null],
    ["https://github.com/x/y", "https://github.com/x/y/releases"],
    ["https://github.com/x/y/", "https://github.com/x/y/releases"],
    ["https://github.com/x/y.git", "https://github.com/x/y/releases"],
    ["https://gitlab.com/group/sub/proj", "https://gitlab.com/group/sub/proj/-/releases"],
    ["https://codeberg.org/x/y.git", "https://codeberg.org/x/y"],
  ])("%p -> %p", (sourceRepo, expected) => {
    expect(HomeassistantService.getReleaseUrl(sourceRepo as any)).toBe(expected);
  });
});

