jest.mock("../src/index", () => ({ mqttClient: {} }));
jest.mock("../src/services/PullProgressService", () => ({ __esModule: true, default: { getLayerSizes: jest.fn() } }));
jest.mock("../src/services/DatabaseService", () => ({
  __esModule: true, default: { deleteContainer: jest.fn() },
}));
jest.mock("../src/services/LoggerService", () => ({
  __esModule: true, default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../src/services/HomeassistantService", () => ({
  __esModule: true, default: {
    publishUpdateProgressMessage: jest.fn(), publishAbortUpdateMessage: jest.fn(),
    publishContainer: jest.fn(), publishImageUpdateMessage: jest.fn(),
  },
}));
import DockerService from "../src/services/DockerService";
import HomeassistantService from "../src/services/HomeassistantService";
import PullProgressService from "../src/services/PullProgressService";
import logger from "../src/services/LoggerService";

const OLD_ID = "0123456789ab" + "c".repeat(52);
const OLD_IMAGE = `sha256:${"1".repeat(64)}`;

describe("DockerService.updateContainer create config", () => {
  let info: any;
  let images: Record<string, any>;
  let old: any;
  let replacement: any;

  beforeEach(() => {
    jest.clearAllMocks();
    DockerService.updatingContainers = [];
    DockerService.selfUpdateContainerId = undefined;
    (PullProgressService.getLayerSizes as jest.Mock).mockResolvedValue(null);
    info = {
      Id: OLD_ID, Name: "/db", Image: OLD_IMAGE, State: { Running: true },
      Config: {
        Image: "postgres:16", Hostname: OLD_ID.substring(0, 12), Cmd: ["postgres"], Entrypoint: ["docker-entrypoint.sh"],
        Env: ["PATH=/old/bin", "PG_VERSION=16.1", "POSTGRES_PASSWORD=secret"],
        Labels: { "org.opencontainers.image.version": "16.1", "com.docker.compose.service": "db" },
        ExposedPorts: { "5432/tcp": {} }, Volumes: { "/var/lib/postgresql/data": {} }, StopSignal: "SIGINT",
      },
      HostConfig: {
        NetworkMode: "default", RestartPolicy: { Name: "unless-stopped" },
        Binds: ["/srv/config:/config:ro", "named:/named:rw", "/scratch"],
        Tmpfs: { "/run": "rw" },
      },
      Mounts: [
        { Type: "bind", Source: "/srv/config", Destination: "/config", RW: false },
        { Type: "volume", Name: "named", Source: "/var/lib/docker/volumes/named/_data", Destination: "/named", RW: true },
        { Type: "volume", Name: "f00d", Source: "/var/lib/docker/volumes/f00d/_data", Destination: "/var/lib/postgresql/data", RW: true },
        { Type: "volume", Name: "beef", Source: "/var/lib/docker/volumes/beef/_data", Destination: "/scratch", RW: true },
      ],
      NetworkSettings: { Networks: {} },
    };
    images = {
      [OLD_IMAGE]: { Id: OLD_IMAGE, Config: {
        Cmd: ["postgres"], Entrypoint: ["docker-entrypoint.sh"], Env: ["PATH=/old/bin", "PG_VERSION=16.1"],
        Labels: { "org.opencontainers.image.version": "16.1" }, ExposedPorts: { "5432/tcp": {} },
        Volumes: { "/var/lib/postgresql/data": {} }, StopSignal: "SIGINT",
      } },
      "postgres:16": { Id: `sha256:${"2".repeat(64)}`, Config: {
        Cmd: ["postgres", "-c", "new"], Entrypoint: ["new-entrypoint.sh"], Env: ["PATH=/new/bin", "PG_VERSION=16.2"],
        Labels: { "org.opencontainers.image.version": "16.2" }, ExposedPorts: { "5432/tcp": {}, "5433/tcp": {} },
        Volumes: { "/var/lib/postgresql/data": {} }, StopSignal: "SIGTERM",
      } },
    };
    old = { inspect: jest.fn(async () => info), stop: jest.fn(), rename: jest.fn(), remove: jest.fn(), start: jest.fn() };
    replacement = { id: "new", start: jest.fn(), remove: jest.fn(), inspect: jest.fn(async () => ({ ...info, Id: "new" })) };
    DockerService.docker = {
      info: jest.fn().mockResolvedValue({ OSType: "linux", Architecture: "amd64" }),
      getContainer: jest.fn((name: string) => name === "db_mqdockerup_old" ? { inspect: jest.fn().mockRejectedValue({ statusCode: 404 }) } : old),
      pull: jest.fn((image, callback) => callback(null, {})),
      createContainer: jest.fn().mockResolvedValue(replacement),
      getImage: jest.fn((reference: string) => ({
        inspect: jest.fn(async () => {
          if (!images[reference]) throw Object.assign(new Error("No such image"), { statusCode: 404 });
          return images[reference];
        }),
        remove: jest.fn(),
      })),
      listVolumes: jest.fn(),
      modem: { followProgress: jest.fn((stream, callback) => callback(null)) },
    } as any;
  });

  async function update() {
    await DockerService.updateContainer(OLD_ID);
    expect(HomeassistantService.publishAbortUpdateMessage).not.toHaveBeenCalled();
    return (DockerService.docker.createContainer as jest.Mock).mock.calls[0][0];
  }

  test("reattaches anonymous volumes and keeps binds, named volumes and tmpfs (#162)", async () => {
    const config = await update();
    expect(config.HostConfig.Binds).toEqual([
      "/srv/config:/config:ro", "named:/named:rw", "beef:/scratch:rw", "f00d:/var/lib/postgresql/data:rw",
    ]);
    expect(config.HostConfig.Tmpfs).toEqual({ "/run": "rw" });
    expect(config.HostConfig.RestartPolicy).toEqual({ Name: "unless-stopped" });
    // The old container goes without its volumes: the new one uses them now.
    expect(old.remove).toHaveBeenCalledWith();
    expect(info.HostConfig.Binds).toEqual(["/srv/config:/config:ro", "named:/named:rw", "/scratch"]);
  });

  test("fills in a source-less volume in HostConfig.Mounts", async () => {
    info.HostConfig.Binds = [];
    info.Mounts = info.Mounts.filter((mount: any) => mount.Type === "volume" && mount.Name !== "named");
    info.HostConfig.Mounts = [{ Type: "volume", Target: "/scratch" }, { Type: "tmpfs", Target: "/cache" }];
    const config = await update();
    expect(config.HostConfig.Mounts).toEqual([{ Type: "volume", Target: "/scratch", Source: "beef" }, { Type: "tmpfs", Target: "/cache" }]);
    expect(config.HostConfig.Binds).toEqual(["f00d:/var/lib/postgresql/data:rw"]);
  });

  test("resolves a volume without a name through Docker's volume list", async () => {
    delete info.Mounts[3].Name;
    (DockerService.docker.listVolumes as jest.Mock).mockResolvedValue({ Volumes: [{ Name: "resolved", Mountpoint: "/var/lib/docker/volumes/beef/_data" }] });
    const config = await update();
    expect(config.HostConfig.Binds).toContain("resolved:/scratch:rw");
  });

  test("aborts before stopping anything when a volume cannot be named", async () => {
    delete info.Mounts[3].Name;
    (DockerService.docker.listVolumes as jest.Mock).mockResolvedValue({ Volumes: [] });
    await DockerService.updateContainer(OLD_ID);
    expect(old.stop).not.toHaveBeenCalled();
    expect(DockerService.docker.createContainer).not.toHaveBeenCalled();
    expect(HomeassistantService.publishAbortUpdateMessage).toHaveBeenCalled();
  });

  test("sends only container settings, not inspect data", async () => {
    const config = await update();
    for (const key of ["Id", "Mounts", "State", "NetworkSettings", "Binds", "RestartPolicy", "Tmpfs"]) {
      expect(config).not.toHaveProperty(key);
    }
    expect(config.name).toBe("db");
    expect(config.Image).toBe("postgres:16");
  });

  test("takes the new image's defaults and keeps the user's settings", async () => {
    info.Config.Env.push("PG_VERSION_OVERRIDE=x");
    info.Config.Labels.custom = "yes";
    info.Config.ExposedPorts["9187/tcp"] = {};
    const config = await update();
    expect(DockerService.docker.getImage).toHaveBeenCalledWith(OLD_IMAGE);
    expect(DockerService.docker.getImage).toHaveBeenCalledWith("postgres:16");
    expect(config.Cmd).toEqual(["postgres", "-c", "new"]);
    expect(config.Entrypoint).toEqual(["new-entrypoint.sh"]);
    expect(config.StopSignal).toBe("SIGTERM");
    expect(config.Env).toEqual(["PATH=/new/bin", "PG_VERSION=16.2", "POSTGRES_PASSWORD=secret", "PG_VERSION_OVERRIDE=x"]);
    expect(config.Labels).toEqual({ "org.opencontainers.image.version": "16.2", "com.docker.compose.service": "db", custom: "yes" });
    expect(config.ExposedPorts).toEqual({ "5432/tcp": {}, "5433/tcp": {}, "9187/tcp": {} });
  });

  test("keeps a command and entrypoint the user set", async () => {
    info.Config.Cmd = ["postgres", "-c", "max_connections=200"];
    info.Config.Entrypoint = ["/custom.sh"];
    const config = await update();
    expect(config.Cmd).toEqual(["postgres", "-c", "max_connections=200"]);
    expect(config.Entrypoint).toEqual(["/custom.sh"]);
  });

  test("lets Docker generate the hostname unless one was set", async () => {
    expect(await update()).not.toHaveProperty("Hostname");
    jest.clearAllMocks();
    info.Config.Hostname = "database";
    expect((await update()).Hostname).toBe("database");
  });

  test("drops a short-ID hostname an earlier update froze in", async () => {
    info.Config.Hostname = "fedcba987654";
    expect(await update()).not.toHaveProperty("Hostname");
  });

  test("keeps a published port exposed when the new image stops exposing it", async () => {
    info.HostConfig.PortBindings = { "5432/tcp": [{ HostPort: "15432" }] };
    images["postgres:16"].Config.ExposedPorts = undefined;
    expect((await update()).ExposedPorts).toEqual({ "5432/tcp": {} });
  });

  test("leaves the settings of a joined container's network to Docker", async () => {
    info.HostConfig.NetworkMode = "container:vpn";
    Object.assign(info.Config, { Hostname: "vpn-host", Domainname: "lan", MacAddress: "02:42:ac:11:00:02" });
    const config = await update();
    for (const key of ["Hostname", "Domainname", "ExposedPorts", "MacAddress"]) expect(config).not.toHaveProperty(key);
    expect(config.HostConfig.NetworkMode).toBe("container:vpn");
  });

  test("keeps the container's settings when an image cannot be inspected", async () => {
    delete images[OLD_IMAGE];
    const config = await update();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`Could not inspect image ${OLD_IMAGE}`));
    expect(config.Cmd).toEqual(["postgres"]);
    expect(config.Env).toEqual(info.Config.Env);
    expect(config.Labels).toEqual(info.Config.Labels);
    expect(config.HostConfig.Binds).toContain("f00d:/var/lib/postgresql/data:rw");
  });

  test.each([
    `postgres:16@sha256:${"3".repeat(64)}`,
    `postgres@sha256:${"3".repeat(64)}`,
  ])("refuses to update an image pinned by digest (%s) (#221)", async image => {
    info.Config.Image = image;
    await DockerService.updateContainer(OLD_ID);
    expect(DockerService.docker.pull).not.toHaveBeenCalled();
    expect(old.stop).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("pinned by digest") }));
    expect(HomeassistantService.publishAbortUpdateMessage).toHaveBeenCalledWith(info, {});
    expect(DockerService.updatingContainers).toEqual([]);
  });
});
