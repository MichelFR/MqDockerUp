// Real registry requests: undo tests/setup/blockNetwork.ts for this opt-in suite.
const unmockedFetch = (globalThis as typeof globalThis & { __unmockedFetch?: typeof fetch }).__unmockedFetch;
if (unmockedFetch) globalThis.fetch = unmockedFetch;
jest.mock("../src/index", () => ({ mqttClient: {} }));
jest.mock("../src/services/DatabaseService", () => ({
  __esModule: true, default: { deleteContainer: jest.fn() },
}));
jest.mock("../src/services/LoggerService", () => ({
  // Warnings and errors go to the CI log so a failed real update explains itself.
  __esModule: true, default: { info: jest.fn(), debug: jest.fn(), warn: jest.fn((...args) => console.warn(...args)), error: jest.fn((...args) => console.error(...args)) },
}));
jest.mock("../src/services/HomeassistantService", () => ({
  __esModule: true, default: {
    publishUpdateProgressMessage: jest.fn(), publishAbortUpdateMessage: jest.fn(),
    publishContainer: jest.fn(), publishImageUpdateMessage: jest.fn(),
  },
}));
import { execFileSync } from "child_process";
import DockerService from "../src/services/DockerService";
import HomeassistantService from "../src/services/HomeassistantService";

// Explicit opt-in: starts a throwaway registry on localhost:5000 and owns only
// the containers, images and volumes named with the prefix below.
const describeDocker = process.env.MQDOCKERUP_DOCKER_TEST === "1" ? describe : describe.skip;
describeDocker("normal update with a real Docker daemon and registry", () => {
  const prefix = "mqdockerup-test-defaults";
  const registry = `${prefix}-registry`;
  // The image name must not contain "mqdockerup", or it is treated as MqDockerUp itself.
  const image = "localhost:5000/update-defaults-test/app:latest";
  const docker = DockerService.docker;
  let owns = false;

  const run = (...args: string[]) => execFileSync("docker", args, { stdio: ["pipe", "pipe", "pipe"] }).toString().trim();

  function buildAndPush(marker: string, extra: string) {
    execFileSync("docker", ["build", "-t", image, "-"], {
      input: `FROM busybox:1.36\nVOLUME /data\nENV IMAGE_DEFAULT=${marker}\n${extra}\nLABEL image-default=${marker}\nCMD ["sh", "-c", "echo ${marker}; exec sleep 600"]\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    run("push", image);
  }

  async function removeOwned() {
    for (const container of await docker.listContainers({ all: true })) {
      if (container.Names.some(value => value.startsWith(`/${prefix}`))) {
        await docker.getContainer(container.Id).remove({ force: true, v: true }).catch(() => {});
      }
    }
  }

  beforeAll(async () => {
    const existing = await docker.listContainers({ all: true });
    if (existing.some(container => container.Names.some(value => value.startsWith(`/${prefix}`)))) {
      throw new Error("Test containers already exist");
    }
    owns = true;
    run("run", "-d", "--name", registry, "-p", "5000:5000", "registry:2");
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await fetch("http://localhost:5000/v2/").then(response => response.ok, () => false)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    buildAndPush("v1", "ENV OLD_ONLY=v1\nLABEL removed-label=v1");
  }, 120000);

  afterAll(async () => {
    if (!owns) return;
    await removeOwned();
    await docker.getImage(image).remove({ force: true }).catch(() => {});
  }, 60000);

  test("keeps anonymous volumes and user settings, and takes the new image's defaults", async () => {
    const plain = await docker.createContainer({
      name: `${prefix}-plain`, Image: image,
      Env: ["USER_SET=1"], Labels: { user: "1", "mqdockerup.ignore_container": "true" },
    });
    await plain.start();
    run("exec", `${prefix}-plain`, "sh", "-c", "echo persistent > /data/sentinel");
    const oldVolume = (await plain.inspect()).Mounts.find(mount => mount.Destination === "/data")?.Name;
    expect(oldVolume).toBeTruthy();

    const custom = await docker.createContainer({
      name: `${prefix}-custom`, Image: image, Hostname: "myhost",
      Cmd: ["sleep", "601"], Env: ["IMAGE_DEFAULT=override"],
      Labels: { "mqdockerup.ignore_container": "true" },
    });
    await custom.start();
    const oldPlainId = plain.id;

    buildAndPush("v2", "");
    // Diagnostics: is the old image still found by ID once its tag moved?
    const oldImageId = (await plain.inspect()).Image;
    console.log(`image store: ${run("info", "--format", "{{json .DriverStatus}}")}; old image ${oldImageId} after retag: ${await docker.getImage(oldImageId).inspect().then(() => "found", (error: any) => `missing (${error.statusCode})`)}`);
    jest.clearAllMocks();

    await DockerService.updateContainer(oldPlainId);
    expect(HomeassistantService.publishAbortUpdateMessage).not.toHaveBeenCalled();
    const updated = await docker.getContainer(`${prefix}-plain`).inspect();
    expect(updated.Id).not.toBe(oldPlainId);
    expect(updated.State.Running).toBe(true);
    // #162: the anonymous volume and its data survive the update.
    expect(updated.Mounts.find(mount => mount.Destination === "/data")?.Name).toBe(oldVolume);
    expect(run("exec", `${prefix}-plain`, "cat", "/data/sentinel")).toBe("persistent");
    // The new image's defaults replace the old image's; the user's settings stay.
    expect(updated.Config.Cmd).toEqual(["sh", "-c", "echo v2; exec sleep 600"]);
    expect(updated.Config.Env).toEqual(expect.arrayContaining(["IMAGE_DEFAULT=v2", "USER_SET=1"]));
    expect(updated.Config.Env?.some(value => value.startsWith("OLD_ONLY="))).toBe(false);
    expect(updated.Config.Labels).toMatchObject({ "image-default": "v2", user: "1" });
    expect(updated.Config.Labels?.["removed-label"]).toBeUndefined();
    // Docker generates a fresh hostname instead of keeping the old short ID.
    expect(updated.Config.Hostname).not.toBe(oldPlainId.substring(0, 12));

    jest.clearAllMocks();
    await DockerService.updateContainer(custom.id);
    expect(HomeassistantService.publishAbortUpdateMessage).not.toHaveBeenCalled();
    const updatedCustom = await docker.getContainer(`${prefix}-custom`).inspect();
    expect(updatedCustom.Id).not.toBe(custom.id);
    expect(updatedCustom.State.Running).toBe(true);
    expect(updatedCustom.Config.Cmd).toEqual(["sleep", "601"]);
    expect(updatedCustom.Config.Env).toEqual(expect.arrayContaining(["IMAGE_DEFAULT=override"]));
    expect(updatedCustom.Config.Hostname).toBe("myhost");
    expect(DockerService.updatingContainers).toEqual([]);
  }, 180000);

  test("refuses to update a container pinned by digest (#221)", async () => {
    const digest = (await docker.getImage(image).inspect()).RepoDigests?.find(value => value.startsWith("localhost:5000/"));
    expect(digest).toBeTruthy();
    const pinned = await docker.createContainer({
      name: `${prefix}-pinned`, Image: digest!, Labels: { "mqdockerup.ignore_container": "true" },
    });
    await pinned.start();
    jest.clearAllMocks();
    await DockerService.updateContainer(pinned.id);
    expect(HomeassistantService.publishAbortUpdateMessage).toHaveBeenCalledTimes(1);
    expect((await docker.getContainer(`${prefix}-pinned`).inspect()).Id).toBe(pinned.id);
    expect(DockerService.updatingContainers).toEqual([]);
  }, 60000);
});
