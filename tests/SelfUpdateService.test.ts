import SelfUpdateService from "../src/services/SelfUpdateService";
import fs from "fs";
import {PassThrough} from "stream";

describe("SelfUpdateService", () => {
  const id = "a".repeat(64);
  const imageId = `sha256:${"b".repeat(64)}`;
  let info: any;
  let old: any;
  let replacement: any;
  let docker: any;
  let network: any;

  beforeEach(() => {
    info = {
      Id: id, Name: "/mqdockerup", Image: `sha256:${"c".repeat(64)}`,
      Config: { Image: "micrib/mqdockerup:latest", Env: ["MQTT_PASSWORD=secret"], Labels: {"com.docker.compose.service": "mqdockerup"} },
      HostConfig: { NetworkMode: "primary", RestartPolicy: {Name: "unless-stopped"}, Binds: ["/data:/app/data:ro"] },
      Mounts: [{Type: "bind", Source: "/run/user/1000/docker.sock", Destination: "/var/run/docker.sock"},
        {Type: "volume", Name: "anonymous-data", Destination: "/anonymous", RW: true}],
      State: {Running: true},
      NetworkSettings: {Networks: {
        primary: {Aliases: [id.substring(0, 12), "mqdockerup"], IPAMConfig: {IPv4Address: "172.28.0.3"}},
        secondary: {Aliases: ["updater"]},
      }},
    };
    old = {inspect: jest.fn().mockResolvedValue(info), stop: jest.fn(), rename: jest.fn(), start: jest.fn(), remove: jest.fn()};
    replacement = {id: "new", inspect: jest.fn().mockResolvedValue({Image: imageId, State: {Running: true}, RestartCount: 0}), start: jest.fn(), remove: jest.fn()};
    network = {connect: jest.fn(), disconnect: jest.fn()};
    docker = {modem: {demuxStream: jest.fn()}, getContainer: jest.fn().mockReturnValue(old), getImage: jest.fn().mockReturnValue({inspect: jest.fn().mockResolvedValue({Id: imageId, Config: {}}), remove: jest.fn()}),
      createContainer: jest.fn().mockResolvedValue(replacement), getNetwork: jest.fn().mockReturnValue(network)};
    jest.spyOn(SelfUpdateService, "waitUntilRunning").mockResolvedValue();
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  test("preserves settings, anonymous volumes, networks, and future image checks", async () => {
    await SelfUpdateService.replace(docker, id, imageId);
    const config = docker.createContainer.mock.calls[0][0];
    expect(config.Image).toBe(info.Config.Image);
    expect(config.HostConfig.RestartPolicy).toEqual(info.HostConfig.RestartPolicy);
    expect(config.HostConfig.Binds).toEqual(["/data:/app/data:ro", "anonymous-data:/anonymous:rw"]);
    expect(config.Labels).toEqual(info.Config.Labels);
    expect(config.Env).toEqual(["MQTT_PASSWORD=secret", `MQDOCKERUP_PREDECESSOR_ID=${id}`]);
    expect(config.NetworkingConfig.EndpointsConfig.primary.Aliases).toEqual(["mqdockerup"]);
    expect(network.disconnect).toHaveBeenCalledTimes(2);
    expect(network.connect).toHaveBeenCalledWith({Container: "new", EndpointConfig: {Aliases: ["updater"], IPAMConfig: undefined, Links: undefined}});
    expect(old.remove).toHaveBeenCalledTimes(1);
    expect(old.start).not.toHaveBeenCalled();
  });

  test("keeps a fixed MAC on non-ipvlan endpoints (#683)", async () => {
    info.Config.MacAddress = "02:42:ac:1c:00:99";
    info.NetworkSettings.Networks.primary.MacAddress = "02:42:ac:1c:00:03";
    info.NetworkSettings.Networks.secondary.MacAddress = "02:42:ac:1c:00:04";
    network.inspect = jest.fn().mockResolvedValue({Driver: "bridge"});
    docker.getNetwork.mockImplementation((name: string) => name === "secondary" ? {...network, inspect: jest.fn().mockResolvedValue({Driver: "ipvlan"})} : network);
    await SelfUpdateService.replace(docker, id, imageId);
    const config = docker.createContainer.mock.calls[0][0];
    // The configured container-level MAC wins and stays for old daemons.
    expect(config.NetworkingConfig.EndpointsConfig.primary.MacAddress).toBe("02:42:ac:1c:00:99");
    expect(config.MacAddress).toBe("02:42:ac:1c:00:99");
    expect(network.connect).toHaveBeenCalledWith({Container: "new", EndpointConfig: {Aliases: ["updater"], IPAMConfig: undefined, Links: undefined}});
    expect(network.connect.mock.calls[0][0].EndpointConfig).not.toHaveProperty("MacAddress");
  });

  test.each([
    ["keeps the container-level MAC", "02:00:00:00:00:09", "02:00:00:00:00:09"],
    ["passes the endpoint MAC through the container-level one", undefined, "02:00:00:00:00:03"],
  ])("on the default bridge, which is not sent as an endpoint, %s", async (_, legacyMac, expected) => {
    info.HostConfig.NetworkMode = "bridge";
    info.NetworkSettings.Networks = {bridge: {MacAddress: "02:00:00:00:00:03", IPAddress: "172.17.0.3", Aliases: []}};
    if (legacyMac) info.Config.MacAddress = legacyMac;
    else delete info.Config.MacAddress;
    network.inspect = jest.fn().mockResolvedValue({Driver: "bridge"});
    await SelfUpdateService.replace(docker, id, imageId);
    const config = docker.createContainer.mock.calls[0][0];
    expect(config.NetworkingConfig).toBeUndefined();
    expect(config.MacAddress).toBe(expected);
  });

  test("preserves anonymous Mounts sources and volumes alongside VolumesFrom", () => {
    info.HostConfig.VolumesFrom = ["donor:ro"];
    info.HostConfig.Mounts = [{Type: "volume", Target: "/anonymous", VolumeOptions: {NoCopy: true}}];
    info.Mounts.push({Type: "volume", Name: "own-extra", Destination: "/extra", RW: true});
    const config = SelfUpdateService.buildConfig(info);
    expect(config.HostConfig!.Mounts![0]).toEqual({Type: "volume", Target: "/anonymous", Source: "anonymous-data", VolumeOptions: {NoCopy: true}});
    expect(config.HostConfig!.Binds).toContain("own-extra:/extra:rw");
    expect(config.HostConfig!.VolumesFrom).toEqual(["donor:ro"]);
    expect(info.HostConfig.Mounts[0].Source).toBeUndefined();
  });

  test("replaces destination-only binds instead of duplicating their destination", () => {
    info.HostConfig.Binds = ["/anonymous"];
    expect(SelfUpdateService.buildConfig(info).HostConfig!.Binds).toEqual(["anonymous-data:/anonymous:rw"]);
  });

  test("resolves legacy volume names through Docker metadata before stopping", async () => {
    info.HostConfig.Binds = ["/anonymous"];
    info.Mounts[1] = {Type: "volume", Source: "/custom-storage/data", Destination: "/anonymous", RW: true};
    docker.listVolumes = jest.fn().mockResolvedValue({Volumes: [{Name: "resolved-volume", Mountpoint: "/custom-storage/data"}]});
    await SelfUpdateService.replace(docker, id, imageId);
    expect(docker.createContainer.mock.calls[0][0].HostConfig.Binds).toEqual(["resolved-volume:/anonymous:rw"]);
  });

  test.each(["remove", "rename", "network"])("continues recovery after a rollback %s failure", async step => {
    replacement.start.mockRejectedValue(new Error("start failed"));
    if (step === "remove") replacement.remove.mockRejectedValue(new Error("removal denied"));
    if (step === "rename") old.rename.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("rename denied"));
    if (step === "network") network.connect.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("network missing"));
    await expect(SelfUpdateService.replace(docker, id, imageId)).rejects.toThrow(`Recovery of ${id}`);
    expect(old.start).toHaveBeenCalledTimes(1);
    expect(network.connect).toHaveBeenCalledTimes(3);
    expect(old.remove).not.toHaveBeenCalled();
  });

  test.each(["stop", "rename", "disconnect", "create", "connect", "start", "readiness", "image"])("rolls back %s failures without removing the predecessor", async failure => {
    const error = new Error("failed");
    if (failure === "stop") old.stop.mockRejectedValueOnce(error);
    if (failure === "rename") old.rename.mockRejectedValueOnce(error);
    if (failure === "disconnect") network.disconnect.mockRejectedValueOnce(error);
    if (failure === "create") docker.createContainer.mockRejectedValueOnce(error);
    if (failure === "connect") network.connect.mockRejectedValueOnce(error);
    if (failure === "start") replacement.start.mockRejectedValueOnce(error);
    if (failure === "readiness") (SelfUpdateService.waitUntilRunning as jest.Mock).mockRejectedValueOnce(error);
    if (failure === "image") replacement.inspect.mockResolvedValueOnce({Image: "different"});
    await expect(SelfUpdateService.replace(docker, id, imageId)).rejects.toThrow();
    expect(old.remove).not.toHaveBeenCalled();
    expect(old.start).toHaveBeenCalledTimes(failure === "stop" ? 0 : 1);
    if (!["stop", "rename", "disconnect", "create"].includes(failure)) expect(replacement.remove).toHaveBeenCalledWith({force: true});
  });

  test("keeps the failed replacement's log before rolling back", async () => {
    (SelfUpdateService.waitUntilRunning as jest.Mock).mockRejectedValue(new Error("Self-update replacement failed to stay running"));
    replacement.logs = jest.fn().mockResolvedValue("Could not read MQTT caFile '/certs/ca.pem': ENOENT\n");
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(SelfUpdateService.replace(docker, id, imageId)).rejects.toThrow("failed to stay running");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not read MQTT caFile '/certs/ca.pem'"));
    expect(replacement.logs.mock.invocationCallOrder[0]).toBeLessThan(replacement.remove.mock.invocationCallOrder[0]);
    expect(old.start).toHaveBeenCalled();
  });

  test("cleanup failure leaves a working replacement alone", async () => {
    old.remove.mockRejectedValue(new Error("cleanup failed"));
    await expect(SelfUpdateService.replace(docker, id, imageId)).rejects.toThrow("cleanup failed");
    expect(replacement.remove).not.toHaveBeenCalled();
    expect(old.start).not.toHaveBeenCalled();
  });

  test.each(["unknown", "autoremove", "retag"])("refuses %s before stopping anything", async failure => {
    if (failure === "autoremove") info.HostConfig.AutoRemove = true;
    if (failure === "retag") docker.getImage().inspect.mockResolvedValue({Id: "different"});
    await expect(SelfUpdateService.replace(docker, failure === "unknown" ? "short-id" : id, imageId)).rejects.toThrow();
    expect(old.stop).not.toHaveBeenCalled();
  });

  test("starts the helper script from the layout this instance runs from", () => {
    expect(SelfUpdateService.helperCommand("/app/dist/services/SelfUpdateService.js")).toEqual(["dist/self-update.js"]);
    expect(SelfUpdateService.helperCommand("/app/src/services/SelfUpdateService.ts")).toEqual(["node_modules/ts-node/dist/bin.js", "src/self-update.ts"]);
  });

  test("helper has only the socket, runs known code, and pins the target", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    const helper = {attach: jest.fn().mockResolvedValue(new PassThrough()), start: jest.fn(), wait: jest.fn().mockResolvedValue({StatusCode: 0}), remove: jest.fn()};
    docker.createContainer.mockResolvedValue(helper);
    await SelfUpdateService.start(docker, info);
    const config = docker.createContainer.mock.calls[0][0];
    expect(config.Image).toBe(info.Image);
    expect(config.Cmd.slice(-2)).toEqual([id, imageId]);
    expect(config.Env).toEqual(["MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT=600"]);
    expect(config.HostConfig.Binds).toEqual(["/run/user/1000/docker.sock:/var/run/docker.sock"]);
    expect(config.HostConfig.NetworkMode).toBe("none");
    expect(config.HostConfig.AutoRemove).toBe(false);
    expect(helper.wait).toHaveBeenCalledWith({condition: "next-exit"});
    expect(helper.wait.mock.invocationCallOrder[0]).toBeLessThan(helper.start.mock.invocationCallOrder[0]);
    expect(config.Labels["mqdockerup.ignore_container"]).toBe("true");
  });

  describe("Docker's containerd image store (old image gone by ID after the pull)", () => {
    const previous = {Config: {Cmd: ["npm", "run", "start"], Entrypoint: ["docker-entrypoint.sh"], Env: ["NODE_ENV=production"], Labels: {}}};
    const next = {Id: imageId, Config: {Cmd: ["node", "dist/index.js"], Entrypoint: ["/sbin/tini", "--"], Env: ["NODE_ENV=production"], Labels: {}}};

    beforeEach(() => {
      docker.getImage.mockImplementation((ref: string) => ({
        inspect: ref === info.Image ? jest.fn().mockRejectedValue({statusCode: 404}) : jest.fn().mockResolvedValue(next),
        remove: jest.fn(),
      }));
    });
    afterEach(() => { delete process.env[SelfUpdateService.previousImageVariable]; });

    test("the helper runs the new image and receives the previous image's defaults", async () => {
      jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
      const helper = {attach: jest.fn().mockResolvedValue(new PassThrough()), start: jest.fn(), wait: jest.fn().mockResolvedValue({StatusCode: 0}), remove: jest.fn()};
      docker.createContainer.mockResolvedValue(helper);
      await SelfUpdateService.start(docker, info, undefined, previous as any);
      const config = docker.createContainer.mock.calls[0][0];
      expect(config.Image).toBe(imageId);
      const handedOver = config.Env.find((value: string) => value.startsWith(`${SelfUpdateService.previousImageVariable}=`));
      expect(JSON.parse(Buffer.from(handedOver.slice(handedOver.indexOf("=") + 1), "base64").toString())).toEqual({Config: previous.Config});
    });

    test("replace() uses the handed-over defaults when it cannot inspect the old image", async () => {
      info.Config = {...info.Config, Entrypoint: ["docker-entrypoint.sh"], Cmd: ["npm", "run", "start"]};
      process.env[SelfUpdateService.previousImageVariable] = Buffer.from(JSON.stringify({Config: previous.Config})).toString("base64");
      await SelfUpdateService.replace(docker, id, imageId);
      expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({
        Entrypoint: ["/sbin/tini", "--"], Cmd: ["node", "dist/index.js"],
      }));
    });

    test("replace() keeps the container's settings when no defaults were handed over", async () => {
      jest.spyOn(console, "warn").mockImplementation(() => {});
      info.Config = {...info.Config, Entrypoint: ["docker-entrypoint.sh"], Cmd: ["npm", "run", "start"]};
      await SelfUpdateService.replace(docker, id, imageId);
      expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({
        Entrypoint: ["docker-entrypoint.sh"], Cmd: ["npm", "run", "start"],
      }));
      expect(console.warn).toHaveBeenCalled();
    });
  });

  test("failed helper startup retains diagnostics without stopping this instance", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    const helper = {attach: jest.fn().mockResolvedValue(new PassThrough()), wait: jest.fn().mockResolvedValue({StatusCode: 1}), start: jest.fn().mockRejectedValue(new Error("start failed")), remove: jest.fn()};
    docker.createContainer.mockResolvedValue(helper);
    await expect(SelfUpdateService.start(docker, info)).rejects.toThrow("start failed");
    expect(helper.remove).not.toHaveBeenCalled();
    expect(old.stop).not.toHaveBeenCalled();
  });

  test("marks an intentional shutdown only while the helper is active", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    let finish: (result: any) => void = () => {};
    const helper = {attach: jest.fn().mockResolvedValue(new PassThrough()), start: jest.fn(), wait: jest.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }))};
    docker.createContainer.mockResolvedValue(helper);
    const operation = SelfUpdateService.start(docker, info);
    await new Promise(resolve => setImmediate(resolve));
    expect(SelfUpdateService.handoffContainerId).toBe(id);
    finish({StatusCode: 1});
    await expect(operation).rejects.toThrow("before handoff");
    expect(SelfUpdateService.handoffContainerId).toBeUndefined();
  });

  test("unknown identity cannot launch a helper", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(null);
    await expect(SelfUpdateService.start(docker, info)).rejects.toThrow("identified container");
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  test.each(["mountinfo", "cgroup", "scope", "unknown"])("identifies %s without relying on the hostname", source => {
    jest.spyOn(fs, "readFileSync").mockImplementation((path: any) => {
      if (source === "mountinfo" && path === "/proc/self/mountinfo") return `31 20 8:1 /var/lib/docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/sda rw`;
      if (source === "cgroup" && path === "/proc/self/cgroup") return `1:cpu:/docker/${id}\n`;
      if (source === "scope" && path === "/proc/self/cgroup") return `0::/system.slice/docker-${id}.scope\n`;
      return "0::/\n";
    });
    expect(SelfUpdateService.getContainerId()).toBe(source === "unknown" ? null : id);
  });

  test("requires socket access and a recoverable predecessor", () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    expect(SelfUpdateService.canUpdate(info)).toBe(true);
    info.HostConfig.AutoRemove = true;
    expect(SelfUpdateService.canUpdate(info)).toBe(false);
    info.HostConfig.AutoRemove = false;
    info.Mounts = [];
    expect(SelfUpdateService.canUpdate(info)).toBe(false);
  });

  test.each(["exited", "restarted", "unhealthy", "timeout", "no-ack", "healthy"])("checks replacement %s", async state => {
    (SelfUpdateService.waitUntilRunning as jest.Mock).mockRestore();
    jest.useFakeTimers();
    replacement.inspect.mockResolvedValue({State: {Running: state !== "exited", Health: {Status: state === "unhealthy" ? "unhealthy" : state === "healthy" ? "healthy" : "starting"}}, RestartCount: state === "restarted" ? 1 : 0});
    if (state === "no-ack") replacement.inspect.mockResolvedValue({State: {Running: true}, RestartCount: 0});
    replacement.exec = jest.fn().mockResolvedValue({start: jest.fn(), inspect: jest.fn().mockResolvedValue({Running: false, ExitCode: state === "no-ack" ? 1 : 0})});
    const operation = SelfUpdateService.waitUntilRunning(replacement);
    const assertion = state === "healthy" ? expect(operation).resolves.toBeUndefined() : expect(operation).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(601000);
    await assertion;
    if (state === "healthy") expect(replacement.exec.mock.calls[0][0].Cmd.slice(-1)).toEqual(["/app/data/.mqdockerup-ready"]);
  });

  test("inherits changed image defaults while preserving user overrides", () => {
    info.Config = {...info.Config, Cmd: ["old"], Entrypoint: ["old-entry"], WorkingDir: "/app", User: "custom",
      Env: ["INHERITED=old", "OVERRIDE=custom", "PASSWORD=secret", "REMOVED=old"],
      Labels: {version: "old", custom: "yes"}};
    const previous: any = {Config: {Cmd: ["old"], Entrypoint: ["old-entry"], WorkingDir: "/app", User: "root",
      Env: ["INHERITED=old", "OVERRIDE=old", "REMOVED=old"], Labels: {version: "old"}}};
    const next: any = {Config: {Cmd: ["new"], Entrypoint: ["new-entry"], WorkingDir: "/new-app", User: "new-user",
      Env: ["INHERITED=new", "OVERRIDE=new", "ADDED=new"], Labels: {version: "new", added: "new"}}};
    const config = SelfUpdateService.buildConfig(info, previous, next);
    expect(config.Cmd).toEqual(["new"]);
    expect(config.Entrypoint).toEqual(["new-entry"]);
    expect(config.WorkingDir).toBe("/new-app");
    expect(config.User).toBe("custom");
    expect(config.Env).toEqual(["INHERITED=new", "OVERRIDE=custom", "ADDED=new", "PASSWORD=secret", `MQDOCKERUP_PREDECESSOR_ID=${id}`]);
    expect(config.Labels).toEqual({version: "new", added: "new", custom: "yes"});
    info.Config.Cmd = ["custom"];
    expect(SelfUpdateService.buildConfig(info, previous, next).Cmd).toEqual(["custom"]);
  });

  test("lets Docker generate the replacement's hostname unless one was set", () => {
    info.Config.Hostname = id.substring(0, 12);
    expect(SelfUpdateService.buildConfig(info)).not.toHaveProperty("Hostname");
    info.Config.Hostname = "custom-updater-hostname";
    expect(SelfUpdateService.buildConfig(info).Hostname).toBe("custom-updater-hostname");
  });

  test("drops ports and volumes only the previous image declared and keeps the user's", () => {
    info.Config = {...info.Config, ExposedPorts: {"80/tcp": {}, "9000/tcp": {}}, Volumes: {"/old": {}}, StopSignal: "SIGQUIT"};
    const previous: any = {Config: {ExposedPorts: {"80/tcp": {}}, Volumes: {"/old": {}}, StopSignal: "SIGQUIT"}};
    const next: any = {Config: {ExposedPorts: {"8080/tcp": {}}}};
    const config = SelfUpdateService.buildConfig(info, previous, next);
    expect(config.ExposedPorts).toEqual({"8080/tcp": {}, "9000/tcp": {}});
    expect(config).not.toHaveProperty("Volumes");
    expect(config.StopSignal).toBeUndefined();
    // The anonymous volume itself stays attached through HostConfig.
    expect(config.HostConfig!.Binds).toContain("anonymous-data:/anonymous:rw");
  });

  describe("update from an image started by npm to one started by node under tini", () => {
    // Images up to v2.3.0 inherited node:alpine's ENTRYPOINT and ran CMD ["npm", "run", "start"];
    // newer images run node directly under tini.
    // In a real update the helper runs from the running (old) image, so v2.3.0's buildConfig makes this
    // switch; its Cmd/Entrypoint/WorkingDir/User/Healthcheck comparison is the same as this one.
    const npmImage = (entrypoint: string[] | null): any => ({Config: {Entrypoint: entrypoint, Cmd: ["npm", "run", "start"], WorkingDir: "/app", Env: ["NODE_VERSION=26.0.0"], Labels: {}}});
    const tiniImage: any = {Config: {Entrypoint: ["/sbin/tini", "--"], Cmd: ["node", "--enable-source-maps", "dist/index.js"], WorkingDir: "/app", Env: ["NODE_VERSION=26.13.0"], Labels: {}}};

    test.each([
      ["inherited docker-entrypoint.sh", ["docker-entrypoint.sh"]],
      ["no entrypoint", null],
    ])("takes the new Entrypoint and Cmd for a container created with the old defaults (%s)", (_name, entrypoint) => {
      const previous = npmImage(entrypoint);
      info.Config = {...info.Config, Entrypoint: entrypoint, Cmd: ["npm", "run", "start"], WorkingDir: "/app", Env: [...previous.Config.Env, "MQTT_PASSWORD=secret"]};

      const config = SelfUpdateService.buildConfig(info, previous, tiniImage);

      expect(config.Entrypoint).toEqual(["/sbin/tini", "--"]);
      expect(config.Cmd).toEqual(["node", "--enable-source-maps", "dist/index.js"]);
      expect(config.WorkingDir).toBe("/app");
      expect(config.Env).toEqual(["NODE_VERSION=26.13.0", "MQTT_PASSWORD=secret", `MQDOCKERUP_PREDECESSOR_ID=${id}`]);
    });

    test("keeps an entrypoint or command the user set on the old container", () => {
      const previous = npmImage(["docker-entrypoint.sh"]);
      info.Config = {...info.Config, Entrypoint: ["docker-entrypoint.sh"], Cmd: ["npm", "run", "start", "--", "--trace-warnings"]};
      expect(SelfUpdateService.buildConfig(info, previous, tiniImage)).toMatchObject({
        Entrypoint: ["/sbin/tini", "--"], Cmd: ["npm", "run", "start", "--", "--trace-warnings"],
      });

      info.Config = {...info.Config, Entrypoint: ["/custom-entrypoint.sh"], Cmd: ["npm", "run", "start"]};
      expect(SelfUpdateService.buildConfig(info, previous, tiniImage)).toMatchObject({
        Entrypoint: ["/custom-entrypoint.sh"], Cmd: ["node", "--enable-source-maps", "dist/index.js"],
      });
    });

    test("the replacement container is created with node under tini", async () => {
      const previous = npmImage(["docker-entrypoint.sh"]);
      info.Config = {...info.Config, Entrypoint: ["docker-entrypoint.sh"], Cmd: ["npm", "run", "start"], WorkingDir: "/app"};
      // replace() inspects the tag (the new image) and the container's own image (the old one)
      docker.getImage.mockImplementation((ref: string) => ({
        inspect: jest.fn().mockResolvedValue(ref === info.Image ? {Id: info.Image, ...previous} : {Id: imageId, ...tiniImage}),
        remove: jest.fn(),
      }));

      await SelfUpdateService.replace(docker, id, imageId);

      expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({
        Image: "micrib/mqdockerup:latest",
        Entrypoint: ["/sbin/tini", "--"],
        Cmd: ["node", "--enable-source-maps", "dist/index.js"],
      }));
    });
  });

  test.each([0, 1, 137])("reconciles helper exit %s without losing failure logs", async status => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const helper = {wait: jest.fn().mockResolvedValue({StatusCode: status}), inspect: jest.fn().mockResolvedValue({Image: "old-image"}), remove: jest.fn(), logs: jest.fn().mockResolvedValue("")};
    docker.listContainers = jest.fn().mockResolvedValue([{Id: "helper", Labels: {"mqdockerup.self_update": id}}, {Id: "unrelated", Labels: {"mqdockerup.self_update": "other"}}]);
    docker.getContainer.mockImplementation((value: string) => value === "helper" ? helper : old);
    const abort = jest.fn();
    await SelfUpdateService.finishHandoff(docker, abort);
    expect(helper.remove).toHaveBeenCalledTimes(status === 0 ? 1 : 0);
    expect(abort).toHaveBeenCalledTimes(status === 0 ? 0 : 1);
    expect(docker.getContainer).not.toHaveBeenCalledWith("unrelated");
  });

  test.each([409, 500])("image cleanup %s never rolls back a healthy replacement", async statusCode => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    docker.getImage().remove.mockRejectedValue({statusCode});
    await expect(SelfUpdateService.replace(docker, id, imageId)).resolves.toBeUndefined();
    expect(old.start).not.toHaveBeenCalled();
  });

  test("readiness has a ten-minute default and validates overrides before handoff", () => {
    const original = process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT;
    try {
      delete process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT;
      expect(SelfUpdateService.getReadyTimeout()).toBe(600000);
      process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT = "900";
      expect(SelfUpdateService.getReadyTimeout()).toBe(900000);
      for (const value of ["0", "NaN", "3601", "-1"]) {
        process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT = value;
        expect(() => SelfUpdateService.getReadyTimeout()).toThrow("between 1 and 3600");
      }
    } finally {
      if (original === undefined) delete process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT;
      else process.env.MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT = original;
    }
  });

  test("copies a fresh helper failure log into this instance's log and reports it once", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const frame = (stream: number, text: string) => Buffer.concat([Buffer.from([stream, 0, 0, 0, 0, 0, 0, Buffer.byteLength(text)]), Buffer.from(text)]);
    const helper = {wait: jest.fn().mockResolvedValue({StatusCode: 1}), remove: jest.fn(),
      inspect: jest.fn().mockResolvedValue({Image: "old-image", State: {FinishedAt: "2026-01-01T00:01:00Z"}}),
      logs: jest.fn().mockResolvedValue(Buffer.concat([frame(1, "replacing\n"), frame(2, "rollback: start failed\n")]))};
    info.State.StartedAt = "2026-01-01T00:00:30Z";
    docker.listContainers = jest.fn().mockResolvedValue([{Id: "helper", Labels: {"mqdockerup.self_update": id}}]);
    docker.getContainer.mockImplementation((value: string) => value === "helper" ? helper : old);
    const abort = jest.fn();
    await SelfUpdateService.finishHandoff(docker, abort);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(helper.remove).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith("Self-update helper helper log:\nreplacing\nrollback: start failed");

    // A later restart of the restored instance keeps the helper but does not report again.
    info.State.StartedAt = "2026-01-02T00:00:00Z";
    await SelfUpdateService.finishHandoff(docker, abort);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(helper.logs).toHaveBeenCalledTimes(1);
    expect(helper.remove).not.toHaveBeenCalled();
  });

  test("a replacement whose helper failed after the handoff does not report a rollback", async () => {
    const replacementId = "c".repeat(64);
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(replacementId);
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const helper = {wait: jest.fn().mockResolvedValue({StatusCode: 1}), remove: jest.fn(),
      inspect: jest.fn().mockResolvedValue({Image: "old-image", State: {FinishedAt: "2026-01-01T00:01:00Z"}}),
      logs: jest.fn().mockResolvedValue("could not remove old container\n")};
    info.State.StartedAt = "2026-01-01T00:00:30Z";
    docker.listContainers = jest.fn().mockResolvedValue([{Id: "helper", Labels: {"mqdockerup.self_update": id}}]);
    docker.getContainer.mockImplementation((value: string) => value === "helper" ? helper : old);
    const abort = jest.fn();
    await SelfUpdateService.finishHandoff(docker, abort, id);
    expect(abort).not.toHaveBeenCalled();
    expect(helper.remove).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith("Self-update helper helper log:\ncould not remove old container");
  });

  test("one unreadable helper does not stop reconciling the others", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const broken = {wait: jest.fn().mockRejectedValue(new Error("gone"))};
    const helper = {wait: jest.fn().mockResolvedValue({StatusCode: 0}), inspect: jest.fn().mockResolvedValue({Image: "old-image"}), remove: jest.fn()};
    docker.listContainers = jest.fn().mockResolvedValue([{Id: "broken", Labels: {"mqdockerup.self_update": id}}, {Id: "helper", Labels: {"mqdockerup.self_update": id}}]);
    docker.getContainer.mockImplementation((value: string) => value === "broken" ? broken : value === "helper" ? helper : old);
    docker.getImage().remove.mockRejectedValue({statusCode: 404});
    await SelfUpdateService.finishHandoff(docker, jest.fn());
    expect(helper.remove).toHaveBeenCalledTimes(1);
    expect(docker.getImage).toHaveBeenCalledWith("old-image");
    expect(console.warn).not.toHaveBeenCalled();
  });

  test("decodes multiplexed and raw helper logs", () => {
    const frame = Buffer.concat([Buffer.from([2, 0, 0, 0, 0, 0, 0, 3]), Buffer.from("err")]);
    expect(SelfUpdateService.decodeLogs(frame)).toBe("err");
    expect(SelfUpdateService.decodeLogs(Buffer.from("plain text"))).toBe("plain text");
    expect(SelfUpdateService.decodeLogs("tty")).toBe("tty");
  });

  test("passes the configured readiness timeout to the helper and rejects invalid values first", async () => {
    jest.spyOn(SelfUpdateService, "getContainerId").mockReturnValue(id);
    const helper = {attach: jest.fn().mockResolvedValue(new PassThrough()), start: jest.fn(), wait: jest.fn().mockResolvedValue({StatusCode: 0}), remove: jest.fn()};
    docker.createContainer.mockResolvedValue(helper);
    await SelfUpdateService.start(docker, info, "1200");
    expect(docker.createContainer.mock.calls[0][0].Env).toEqual(["MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT=1200"]);
    await expect(SelfUpdateService.start(docker, info, "later")).rejects.toThrow("main.selfUpdateTimeout");
    expect(docker.createContainer).toHaveBeenCalledTimes(1);
    expect(SelfUpdateService.parseReadyTimeout("")).toBe(600000);
    expect(SelfUpdateService.parseReadyTimeout(300)).toBe(300000);
  });
});
