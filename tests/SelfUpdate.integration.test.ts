// Real registry requests: undo tests/setup/blockNetwork.ts for this opt-in suite.
const unmockedFetch = (globalThis as typeof globalThis & { __unmockedFetch?: typeof fetch }).__unmockedFetch;
if (unmockedFetch) globalThis.fetch = unmockedFetch;
import Docker from "dockerode";
import {execFileSync} from "child_process";

/**
 * Runs the compiled self-update (dist/self-update.js and
 * dist/services/SelfUpdateService.js) from an MqDockerUp image against the
 * real Docker daemon. Explicit opt-in: MQDOCKERUP_SELF_UPDATE_DOCKER_TEST=1 and
 * MQDOCKERUP_SELF_UPDATE_TEST_IMAGE set to an image built from this checkout's
 * Dockerfile (e.g. `docker build -t mqdockerup:ci .`). It starts a throwaway
 * registry on a Docker-assigned loopback port and owns only the resources named
 * or labelled below.
 *
 * Like the app, the container under test inspects its own image before pulling
 * the new version, which moves the tag. With Docker's containerd image store the
 * old image may no longer be found by ID. The helper then runs the new image
 * and gets the old image's defaults through MQDOCKERUP_PREVIOUS_IMAGE. A separate
 * fault-injection case exercises that 404 fallback on either image store.
 */
const describeDocker = process.env.MQDOCKERUP_SELF_UPDATE_DOCKER_TEST === "1" ? describe : describe.skip;
describeDocker("self-update with a real Docker daemon", () => {
  const docker = new Docker({timeout: 45000});
  const prefix = "mqdockerup-test-self-update";
  const registry = `${prefix}-registry`;
  const repository = "self-update-test/app";
  let registryPort = "";
  let image = "";
  const base = process.env.MQDOCKERUP_SELF_UPDATE_TEST_IMAGE;
  const label = "mqdockerup.self_update_test";
  const helperLabel = "mqdockerup.self_update";
  let ownsResources = false;
  let containerdStore = false;
  let primary: Docker.Network;
  let secondary: Docker.Network;
  let staticAddress: string;
  const targetIds = new Set<string>();
  const volumes = new Set<string>();

  // Plain JavaScript run with `node -e`, using the compiled app in /app/dist.
  const script = `
    const Docker = require('/app/node_modules/dockerode');
    const fs = require('fs');
    const Service = require('/app/dist/services/SelfUpdateService').default;
    const docker = new Docker();
    process.on('SIGTERM', () => process.exit(0));
    (async () => {
      const id = Service.getContainerId();
      if (!id) throw new Error('Could not identify self');
      console.info('SELF_ID:' + id);
      Service.finishHandoff(docker, async () => { console.info('SELF_UPDATE_ABORTED'); }, process.env.MQDOCKERUP_PREDECESSOR_ID)
        .catch(error => console.error('HELPER_RECONCILE_FAILED', error));
      if (process.env.MQDOCKERUP_PREDECESSOR_ID) {
        if (process.env.FAIL_REPLACEMENT === 'true') process.exit(23);
        if (fs.readFileSync('/state/sentinel', 'utf8') !== 'persistent') throw new Error('Lost anonymous volume');
        if (process.env.SKIP_READY !== 'true') Service.markReady();
        setInterval(() => {}, 1000);
        return;
      }
      fs.writeFileSync('/state/sentinel', 'persistent');
      // As DockerService.updateContainer does: inspect the old image before the pull moves its tag.
      const self = await docker.getContainer(id).inspect();
      const previous = await docker.getImage(self.Image).inspect().catch(() => undefined);
      while (!fs.existsSync('/tmp/start-self-update')) await new Promise(resolve => setTimeout(resolve, 100));
      fs.unlinkSync('/tmp/start-self-update');
      await new Promise((resolve, reject) => docker.pull(self.Config.Image, (error, stream) => {
        if (error) return reject(error);
        docker.modem.followProgress(stream, done => done ? reject(done) : resolve());
      }));
      console.info('PULLED');
      if (process.env.MISSING_PREVIOUS_IMAGE === 'true') {
        // Inject only the parent's old-image inspection failure. Pulling,
        // helper execution, replacement, readiness and cleanup still use Docker.
        const getImage = docker.getImage.bind(docker);
        docker.getImage = reference => {
          const handle = getImage(reference);
          if (reference === self.Image) {
            handle.inspect = async () => { throw Object.assign(new Error('Previous image not found'), {statusCode: 404}); };
          }
          return handle;
        };
      }
      const previousAvailable = await docker.getImage(self.Image).inspect().then(() => true, error => {
        if (error.statusCode === 404) return false;
        throw error;
      });
      const expectedHelperImage = previousAvailable ? self.Image : (await docker.getImage(self.Config.Image).inspect()).Id;
      fs.writeFileSync('/state/expected-helper-image', expectedHelperImage);
      await Service.start(docker, await docker.getContainer(id).inspect(), undefined, previous);
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;

  const run = (...args: string[]) => execFileSync("docker", args, {stdio: ["pipe", "pipe", "pipe"]}).toString().trim();

  function build(tag: string, marker: string, extra = "") {
    execFileSync("docker", ["build", "-t", tag, "-"], {
      input: `FROM ${base}\nLABEL ${label}=${marker}\nLABEL image-default=${marker}\nENV IMAGE_DEFAULT=${marker}\n${extra}\n` +
        `ENTRYPOINT ["node"]\nCMD ${JSON.stringify(["-e", `console.info('IMAGE_DEFAULT:${marker}');${script}`])}\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  /**
   * Publishes the new version under the tag in the registry only: locally the
   * tag keeps pointing at the old image until the container's own pull moves it.
   */
  async function publishNewVersion() {
    const staging = image.replace(/:latest$/, ":staging");
    build(staging, "new");
    run("push", staging);
    run("rmi", staging);
    const accept = [
      "application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json",
    ].join(", ");
    const manifests = `http://127.0.0.1:${registryPort}/v2/${repository}/manifests`;
    const manifest = await fetch(`${manifests}/staging`, {headers: {Accept: accept}});
    if (!manifest.ok) throw new Error(`Could not read the staging manifest: ${manifest.status}`);
    const put = await fetch(`${manifests}/latest`, {
      method: "PUT", headers: {"Content-Type": manifest.headers.get("content-type") ?? ""}, body: await manifest.arrayBuffer(),
    });
    if (put.status !== 201) throw new Error(`Could not publish the new version: ${put.status}`);
  }

  async function until(check: () => Promise<boolean>, timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("Timed out waiting for self-update");
  }

  const logsOf = async (container: Docker.Container) => (await container.logs({stdout: true, stderr: true})).toString();

  beforeAll(async () => {
    if (!base || !/^[a-zA-Z0-9_./:@-]+$/.test(base)) throw new Error("Set MQDOCKERUP_SELF_UPDATE_TEST_IMAGE to an image built from this checkout");
    if ((await docker.listContainers({all: true})).some(container => container.Names.some(name => name.includes(prefix)))) {
      throw new Error("Test containers already exist");
    }
    if ((await docker.listNetworks()).some(network => network.Name.startsWith(prefix))) throw new Error("Test networks already exist");
    ownsResources = true;
    const info = await docker.info();
    containerdStore = JSON.stringify(info.DriverStatus ?? []).includes("io.containerd.snapshotter");
    console.info(`Docker ${info.ServerVersion}, storage driver ${info.Driver}, containerd image store: ${containerdStore}`);
    run("run", "-d", "--name", registry, "--label", "mqdockerup.ignore_container=true", "--label", "mqdockerup.ignore_updates=true", "-p", "127.0.0.1::5000", "registry:2");
    const registryInfo = await docker.getContainer(registry).inspect();
    registryPort = registryInfo.NetworkSettings.Ports["5000/tcp"]?.[0]?.HostPort || "";
    if (!registryPort) throw new Error("Test registry has no published port");
    image = `localhost:${registryPort}/${repository}:latest`;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await fetch(`http://127.0.0.1:${registryPort}/v2/`).then(response => response.ok, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    await publishNewVersion();
    primary = await docker.createNetwork({Name: `${prefix}-primary`});
    secondary = await docker.createNetwork({Name: `${prefix}-secondary`});
    const subnet = (await primary.inspect()).IPAM?.Config?.[0]?.Subnet?.split("/")[0];
    if (!subnet) throw new Error("Test network has no subnet");
    staticAddress = `${subnet.split(".").slice(0, 3).join(".")}.100`;
  }, 180000);

  async function create(fail = false, skipReady = false, missingPrevious = false) {
    // The local tag points at the old version again; the registry has the new one.
    build(image, "old", "ENV OLD_ONLY=old\nLABEL removed-label=old");
    const donor = await docker.createContainer({
      name: `${prefix}-donor`, Image: image, Volumes: {"/inherited": {}},
      Labels: {[label]: "true", "mqdockerup.ignore_container": "true"}, HostConfig: {NetworkMode: "none"},
    });
    for (const mount of (await donor.inspect()).Mounts) if (mount.Type === "volume" && mount.Name) volumes.add(mount.Name);
    const old = await docker.createContainer({
      name: prefix, Image: image, Hostname: "custom-updater-hostname", WorkingDir: "/tmp",
      Env: [`FAIL_REPLACEMENT=${fail}`, `SKIP_READY=${skipReady}`, `MISSING_PREVIOUS_IMAGE=${missingPrevious}`, "MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT=30"], Volumes: {"/state": {}, "/app/data": {}},
      Labels: {[label]: "true", "mqdockerup.ignore_container": "true", "mqdockerup.ignore_updates": "true"},
      ExposedPorts: {"12345/tcp": {}},
      HostConfig: {Binds: ["/var/run/docker.sock:/var/run/docker.sock", "/destination-only"], NetworkMode: `${prefix}-primary`, RestartPolicy: {Name: "no"},
        VolumesFrom: [`${donor.id}:ro`], Mounts: [{Type: "volume", Source: "", Target: "/extra", VolumeOptions: {NoCopy: true, Labels: {}, DriverConfig: {Name: "local", Options: {}}}}],
        PortBindings: {"12345/tcp": [{HostIp: "127.0.0.1", HostPort: ""}]}},
      NetworkingConfig: {EndpointsConfig: {[`${prefix}-primary`]: {IPAMConfig: {IPv4Address: staticAddress}, Aliases: ["self-update-alias"]}}},
    });
    targetIds.add(old.id);
    const initial = await old.inspect();
    const knownVolumes = (await docker.listVolumes()).Volumes || [];
    for (const mount of initial.Mounts) {
      if (mount.Type !== "volume") continue;
      const name = mount.Name || knownVolumes.find(volume => volume.Mountpoint === mount.Source)?.Name;
      if (name) volumes.add(name);
    }
    await secondary.connect({Container: old.id, EndpointConfig: {Aliases: ["secondary-alias"]}});
    await old.start();
    await until(async () => {
      const state = await old.inspect();
      const logs = await logsOf(old);
      if (!state.State.Running) throw new Error(logs);
      return logs.includes(`SELF_ID:${old.id}`);
    });
    return {old, info: await old.inspect()};
  }

  async function trigger(old: Docker.Container) {
    const exec = await old.exec({Cmd: ["touch", "/tmp/start-self-update"], AttachStdout: true, AttachStderr: true});
    const stream = await exec.start({});
    stream.resume();
  }

  /** Inspects the helper while it runs: a successful one is removed afterwards. */
  async function findHelper(targetId: string): Promise<Docker.ContainerInspectInfo | undefined> {
    const helper = (await docker.listContainers({all: true, filters: {label: [`${helperLabel}=${targetId}`]}}))[0];
    return helper && docker.getContainer(helper.Id).inspect().catch(() => undefined);
  }

  async function cleanupContainers() {
    if (!ownsResources) return;
    // Stop helpers first so a failing test cannot race cleanup by recreating
    // a target after the cleanup snapshot was taken.
    for (const container of await docker.listContainers({all: true})) {
      if (targetIds.has(container.Labels[helperLabel])) {
        await docker.getContainer(container.Id).remove({force: true}).catch(error => { if (error.statusCode !== 404) throw error; });
      }
    }
    const owned = (await docker.listContainers({all: true})).filter(container => container.Labels[label] ||
      targetIds.has(container.Labels[helperLabel]));
    for (const container of owned) {
      await docker.getContainer(container.Id).remove({force: true, v: true}).catch(error => { if (error.statusCode !== 404) throw error; });
    }
    for (const volume of volumes) await docker.getVolume(volume).remove().catch(error => { if (error.statusCode !== 404) throw error; });
    volumes.clear();
  }

  afterEach(async () => {
    await cleanupContainers();
  }, 60000);

  afterAll(async () => {
    await cleanupContainers();
    if (!ownsResources) return;
    await docker.getContainer(registry).remove({force: true, v: true}).catch(() => {});
    for (const network of [secondary, primary]) if (network) await network.remove().catch(() => {});
    if (image) await docker.getImage(image).remove({force: true}).catch(() => {});
    for (const owned of await docker.listImages({filters: {label: [label]}})) await docker.getImage(owned.Id).remove({force: true}).catch(() => {});
  }, 60000);

  test.each([false, true])("the helper preserves settings, volumes and networks (old-image 404 injected: %s)", async missingPrevious => {
    const {old, info} = await create(false, false, missingPrevious);
    const oldImageId = info.Image;
    expect((await docker.getImage(oldImageId).inspect()).Config.Labels?.["image-default"]).toBe("old");
    await trigger(old);
    let replacement: any;
    let helper: Docker.ContainerInspectInfo | undefined;
    await until(async () => {
      helper ??= await findHelper(old.id);
      try {
        replacement = await docker.getContainer(prefix).inspect();
      } catch (error: any) { if (error.statusCode === 404) return false; throw error; }
      if (!replacement.State.Running && replacement.State.ExitCode !== 0) throw new Error(await logsOf(old));
      if (replacement.Id === old.id || !replacement.State.Running) return false;
      try {
        await old.inspect();
        return false;
      } catch (error: any) { if (error.statusCode === 404) return true; throw error; }
    }, 90000);
    const newImage = await docker.getImage(image).inspect();
    expect(newImage.Config.Labels?.["image-default"]).toBe("new");
    expect(replacement.Image).toBe(newImage.Id);
    expect(replacement.Config.Image).toBe(image);
    expect(replacement.Config.Hostname).toBe("custom-updater-hostname");
    expect(replacement.Config.WorkingDir).toBe("/tmp");
    expect(replacement.Config.Env).toContain(`MQDOCKERUP_PREDECESSOR_ID=${old.id}`);
    expect(replacement.Config.Env).toEqual(expect.arrayContaining(["FAIL_REPLACEMENT=false", "MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT=30"]));
    // The new image's defaults replace the old image's; the user's settings stay.
    expect(replacement.Config.Env).toContain("IMAGE_DEFAULT=new");
    expect(replacement.Config.Env.some((value: string) => value.startsWith("OLD_ONLY="))).toBe(false);
    expect(replacement.Config.Labels["image-default"]).toBe("new");
    expect(replacement.Config.Labels["removed-label"]).toBeUndefined();
    expect(replacement.Config.Labels[label]).toBe("true");
    expect(replacement.Config.Cmd).toEqual(newImage.Config.Cmd);
    expect(await logsOf(docker.getContainer(replacement.Id))).toContain("IMAGE_DEFAULT:new");
    expect(replacement.Mounts.find((mount: any) => mount.Destination === "/state").Name).toBe(info.Mounts.find(mount => mount.Destination === "/state")!.Name);
    for (const path of ["/inherited", "/extra", "/app/data", "/destination-only"]) {
      expect(replacement.Mounts.find((mount: any) => mount.Destination === path).Source).toBe(info.Mounts.find(mount => mount.Destination === path)!.Source);
    }
    expect(replacement.NetworkSettings.Networks[`${prefix}-primary`].IPAddress).toBe(staticAddress);
    expect(replacement.NetworkSettings.Networks[`${prefix}-primary`].Aliases).toContain("self-update-alias");
    expect(replacement.NetworkSettings.Networks[`${prefix}-secondary`].Aliases).toContain("secondary-alias");
    expect(replacement.HostConfig.PortBindings).toEqual(info.HostConfig.PortBindings);

    // The helper got the old image's defaults, inspected before the pull.
    expect(helper).toBeDefined();
    const handedOver = helper!.Config.Env.find(value => value.startsWith("MQDOCKERUP_PREVIOUS_IMAGE="));
    expect(handedOver).toBeDefined();
    const previous = JSON.parse(Buffer.from(handedOver!.slice(handedOver!.indexOf("=") + 1), "base64").toString("utf8"));
    expect(previous.Config.Labels["image-default"]).toBe("old");
    expect(previous.Config.Env).toContain("OLD_ONLY=old");
    // Store type alone does not guarantee that the old image disappeared.
    // Match the actual lookup before handoff, and explicitly test its 404 path.
    const expectedHelperImage = run("exec", replacement.Id, "cat", "/state/expected-helper-image");
    expect(helper!.Image).toBe(expectedHelperImage);
    if (missingPrevious) expect(helper!.Image).toBe(newImage.Id);
    console.info(`Helper ran ${helper!.Image === newImage.Id ? `the new image (${missingPrevious ? "old-image 404 injected" : "old image gone by ID"})` : "the old image"}`);

    await until(async () => !(await docker.listContainers({all: true})).some(container => container.Labels[helperLabel] === old.id));
  }, 150000);

  test("an exiting replacement restores the old container and its network address", async () => {
    const {old} = await create(true);
    await trigger(old);
    await until(async () => {
      const current = await old.inspect();
      return current.State.Running && current.RestartCount === 0 &&
        (await logsOf(old)).split(`SELF_ID:${old.id}`).length >= 3;
    }, 90000);
    const restored = await docker.getContainer(prefix).inspect();
    expect(restored.Id).toBe(old.id);
    expect(restored.NetworkSettings.Networks[`${prefix}-primary`].IPAddress).toBe(staticAddress);
    expect(restored.NetworkSettings.Networks[`${prefix}-secondary`].Aliases).toContain("secondary-alias");
    await until(async () => (await logsOf(old)).includes("SELF_UPDATE_ABORTED"));
    const helper = (await docker.listContainers({all: true})).find(container => container.Labels[helperLabel] === old.id)!;
    expect(helper.State).toBe("exited");
    const helperLogs = await logsOf(docker.getContainer(helper.Id));
    expect(helperLogs).toContain("self-update failed");
    expect(helperLogs).toContain("failed to stay running");
  }, 150000);

  test("a running replacement without a startup acknowledgment is rolled back", async () => {
    const {old} = await create(false, true);
    await trigger(old);
    await until(async () => {
      const current = await old.inspect();
      return current.State.Running && (await logsOf(old)).split(`SELF_ID:${old.id}`).length >= 3;
    }, 160000);
    const restored = await docker.getContainer(prefix).inspect();
    expect(restored.Id).toBe(old.id);
    expect(restored.NetworkSettings.Networks[`${prefix}-primary`].IPAddress).toBe(staticAddress);
    await until(async () => (await logsOf(old)).includes("SELF_UPDATE_ABORTED"));
    const helper = (await docker.listContainers({all: true})).find(container => container.Labels[helperLabel] === old.id)!;
    expect(await logsOf(docker.getContainer(helper.Id))).toContain("readiness timed out");
  }, 180000);
});
