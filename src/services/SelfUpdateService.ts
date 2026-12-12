import Docker, {ContainerInspectInfo} from "dockerode";
import {readFileSync, writeFileSync, unlinkSync} from "fs";
import {PassThrough} from "stream";
import {isDeepStrictEqual} from "util";
import path from "path";
import {alignPrimaryMacAddress, copyEndpointConfig, dropUnsupportedMacAddresses} from "../utils/networkEndpoints";

/** Replaces this instance from a short-lived process that survives its shutdown. */
export default class SelfUpdateService {
  public static readonly predecessorVariable = "MQDOCKERUP_PREDECESSOR_ID";
  public static readonly helperLabel = "mqdockerup.self_update";
  public static readonly timeoutVariable = "MQDOCKERUP_SELF_UPDATE_READY_TIMEOUT";
  public static readonly defaultReadyTimeout = 600;
  public static handoffContainerId: string | undefined;
  public static predecessorContainerId: string | undefined;
  private static readonly socketPath = "/var/run/docker.sock";
  private static readonly readyPath = "/app/data/.mqdockerup-ready";

  public static markReady(): void {
    const id = this.getContainerId();
    if (id) writeFileSync(this.readyPath, id);
  }

  public static clearReady(): void {
    try {
      if (readFileSync(this.readyPath, "utf8") === this.getContainerId()) unlinkSync(this.readyPath);
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  public static getContainerId(): string | null {
    // Docker's cgroup v2 namespace can hide the ID; its hostname bind mount
    // still identifies the container even when its hostname was overridden.
    for (const path of ["/proc/self/mountinfo", "/proc/self/cgroup"]) {
      try {
        const text = readFileSync(path, "utf8");
        const match = path.endsWith("mountinfo")
          ? text.match(/\/containers\/([a-f0-9]{64})\/hostname\s+\/etc\/hostname\s/)
          : text.match(/(?:\/docker\/|docker-)([a-f0-9]{64})(?:\.scope)?(?:\s|\/|$)/);
        if (match) return match[1];
      } catch (_) {
        // Native installations and non-Docker runtimes have no self-update ID.
      }
    }
    return null;
  }

  public static isSelf(info: ContainerInspectInfo): boolean {
    return !!info.Id && info.Id === this.getContainerId();
  }

  public static canUpdate(info: ContainerInspectInfo): boolean {
    return this.isSelf(info) && !info.HostConfig.AutoRemove &&
      info.Mounts?.some(mount => mount.Destination === this.socketPath && mount.Type === "bind") === true;
  }

  /**
   * Hands this instance over to a helper container that replaces it.
   * @param timeoutSeconds Readiness deadline for the replacement (`main.selfUpdateTimeout`)
   */
  /**
   * The helper runs this instance's own image, so it starts the helper script
   * from the same layout this code runs from: compiled `dist/self-update.js`,
   * or `src/self-update.ts` through ts-node when running from source.
   */
  public static helperCommand(moduleFile: string = __filename): string[] {
    const servicesDir = path.dirname(moduleFile);
    const extension = path.extname(moduleFile);
    const root = path.resolve(servicesDir, "..", "..");
    const script = path.relative(root, path.join(servicesDir, "..", `self-update${extension}`)).split(path.sep).join("/");
    return extension === ".ts" ? ["node_modules/ts-node/dist/bin.js", script] : [script];
  }

  public static async start(docker: Docker, info: ContainerInspectInfo, timeoutSeconds?: unknown): Promise<void> {
    if (!this.canUpdate(info)) throw new Error("Self-update requires an identified container and a mounted Docker socket without AutoRemove");
    // Validate before pulling metadata or creating anything that needs cleanup.
    const timeout = this.parseReadyTimeout(timeoutSeconds ?? process.env[this.timeoutVariable]);
    const image = await docker.getImage(info.Config.Image).inspect();
    const socket = info.Mounts.find(mount => mount.Destination === this.socketPath)!;
    const helper = await docker.createContainer({
      name: `mqdockerup-self-update-${info.Id}-${Date.now()}`,
      Image: info.Image,
      WorkingDir: "/app",
      Entrypoint: ["node"],
      Cmd: [...this.helperCommand(), info.Id, image.Id],
      Env: [`${this.timeoutVariable}=${timeout / 1000}`],
      Labels: { [this.helperLabel]: info.Id, "mqdockerup.ignore_container": "true", "mqdockerup.ignore_updates": "true" },
      HostConfig: {
        Binds: [`${socket.Source}:${this.socketPath}`],
        AutoRemove: false,
        NetworkMode: "none",
        RestartPolicy: { Name: "no" },
      },
    });
    const output = new PassThrough();
    let diagnostics = "";
    output.on("data", chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-8192); });
    let attached: (NodeJS.ReadWriteStream & {destroy?: () => void}) | undefined;
    this.handoffContainerId = info.Id;
    try {
      attached = await helper.attach({stream: true, stdout: true, stderr: true});
      attached.on("error", () => {});
      docker.modem.demuxStream(attached, output, output);
      // next-exit waits for the upcoming run even while the helper is created.
      // Failed helpers retain their Docker logs for diagnosis after rollback.
      const completion = helper.wait({condition: "next-exit"});
      completion.catch(() => {});
      await helper.start();
      const result = await completion;
      if (result.StatusCode !== 0) throw new Error(`Self-update helper failed before handoff: ${diagnostics.trim()}`);
      await helper.remove();
    } finally {
      attached?.destroy?.();
      output.destroy();
      this.handoffContainerId = undefined;
    }
  }

  public static buildConfig(info: ContainerInspectInfo, previous?: Docker.ImageInspectInfo, next?: Docker.ImageInspectInfo): Docker.ContainerCreateOptions {
    const hostConfig = { ...info.HostConfig, Binds: [...(info.HostConfig.Binds || [])], Mounts: info.HostConfig.Mounts?.map(mount => ({...mount})) };
    // Anonymous volumes have names in inspect.Mounts but not in HostConfig.
    // Reuse them rather than silently allocating empty data volumes.
    for (const mount of info.Mounts || []) {
      if (mount.Type !== "volume") continue;
      if (!mount.Name) throw new Error(`Cannot preserve unnamed volume at ${mount.Destination}`);
      const anonymousBind = hostConfig.Binds.indexOf(mount.Destination);
      if (anonymousBind !== -1) hostConfig.Binds[anonymousBind] = `${mount.Name}:${mount.Destination}:${mount.RW ? "rw" : "ro"}`;
      const explicit = hostConfig.Mounts?.find(item => item.Target === mount.Destination);
      if (explicit?.Type === "volume" && !explicit.Source) explicit.Source = mount.Name;
      const configured = !!explicit ||
        hostConfig.Binds.some(bind => bind.split(":")[1] === mount.Destination);
      if (!configured) hostConfig.Binds.push(`${mount.Name}:${mount.Destination}:${mount.RW ? "rw" : "ro"}`);
    }
    const config: Docker.ContainerCreateOptions = {
      ...info.Config,
      name: info.Name.replace(/^\//, ""),
      HostConfig: hostConfig,
      Env: [...(info.Config.Env || []).filter(value => !value.startsWith(`${this.predecessorVariable}=`)), `${this.predecessorVariable}=${info.Id}`],
    };
    if (previous && next) {
      for (const key of ["Cmd", "Entrypoint", "WorkingDir", "User", "Healthcheck"] as const) {
        if (isDeepStrictEqual(info.Config[key], previous.Config[key])) (config as any)[key] = next.Config[key];
      }
      const inherited = new Map((previous.Config.Env || []).map(value => [value.split("=", 1)[0], value]));
      const environment = new Map((next.Config.Env || []).map(value => [value.split("=", 1)[0], value]));
      for (const value of info.Config.Env || []) {
        const key = value.split("=", 1)[0];
        if (key !== this.predecessorVariable && inherited.get(key) !== value) environment.set(key, value);
      }
      environment.set(this.predecessorVariable, `${this.predecessorVariable}=${info.Id}`);
      config.Env = [...environment.values()];
      config.Labels = {...next.Config.Labels};
      for (const [key, value] of Object.entries(info.Config.Labels || {})) {
        if (previous.Config.Labels?.[key] !== value) config.Labels[key] = value;
      }
    }
    return config;
  }

  public static async replace(docker: Docker, containerId: string, imageId: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(containerId) || !/^sha256:[a-f0-9]{64}$/.test(imageId)) {
      throw new Error("Invalid self-update container or image ID");
    }
    const old = docker.getContainer(containerId);
    const info = await old.inspect();
    if (info.HostConfig.AutoRemove) throw new Error("Cannot roll back an AutoRemove container");
    const image = await docker.getImage(info.Config.Image).inspect();
    if (image.Id !== imageId) throw new Error("Image reference changed before self-update");
    if (info.Mounts.some(mount => mount.Type === "volume" && !mount.Name)) {
      // Legacy destination-only binds can omit Name in container inspect.
      // Resolve through Docker's volume metadata, not a storage-path guess.
      const {Volumes} = await docker.listVolumes();
      for (const mount of info.Mounts) {
        if (mount.Type === "volume" && !mount.Name) {
          mount.Name = Volumes?.find(volume => volume.Mountpoint === mount.Source)?.Name;
        }
      }
    }
    const previous = await docker.getImage(info.Image).inspect();
    const config = this.buildConfig(info, previous, image);
    const name = config.name!;
    const endpoints: Record<string, any> = {};
    for (const [network, endpoint] of Object.entries(info.NetworkSettings.Networks || {})) {
      endpoints[network] = copyEndpointConfig(network, endpoint, containerId, info.HostConfig.NetworkMode);
    }
    await dropUnsupportedMacAddresses(docker, endpoints);
    const primary = Object.keys(endpoints).find(network => network === info.HostConfig.NetworkMode) || Object.keys(endpoints)[0];
    const primarySent = !!primary && !["host", "none", "bridge"].includes(primary);
    if (primarySent) {
      config.NetworkingConfig = { EndpointsConfig: { [primary]: endpoints[primary] } };
    }
    if (primary) alignPrimaryMacAddress(config as any, endpoints[primary], primarySent);
    let replacement: Docker.Container | undefined;
    let stopped = false;
    let renamed = false;
    const disconnected: string[] = [];
    try {
      await old.stop({t: 30});
      stopped = true;
      await old.rename({name: `${name}_mqdockerup_old_${containerId.substring(0, 12)}`});
      renamed = true;
      for (const network of Object.keys(endpoints)) {
        if (["host", "none"].includes(network)) continue;
        await docker.getNetwork(network).disconnect({Container: containerId});
        disconnected.push(network);
      }
      replacement = await docker.createContainer(config);
      for (const network of Object.keys(endpoints)) {
        if (network === primary || ["host", "none"].includes(network)) continue;
        await docker.getNetwork(network).connect({Container: replacement.id, EndpointConfig: endpoints[network]});
      }
      // Preserve the tag for future checks, but reject a concurrent retag/pull.
      if ((await replacement.inspect()).Image !== imageId) throw new Error("Replacement image changed during self-update");
      await replacement.start();
      await this.waitUntilRunning(replacement);
    } catch (error) {
      const failures: string[] = [];
      const recover = async (step: string, action: () => Promise<unknown>) => {
        try { await action(); } catch (recoveryError) { failures.push(`${step}: ${recoveryError}`); }
      };
      if (replacement) {
        // Keep the replacement's own error (e.g. an unreadable MQTT caFile or a
        // TLS failure) before removing it; this helper's log is copied into the
        // restored predecessor's log by finishHandoff.
        const logs = await this.getLogs(replacement);
        if (logs) console.error(`Self-update replacement ${replacement.id} log:\n${logs}`);
        await recover("remove replacement", () => replacement!.remove({force: true}));
      }
      if (renamed) await recover("restore name", () => old.rename({name}));
      for (const network of disconnected) {
        await recover(`restore network ${network}`, () => docker.getNetwork(network).connect({Container: containerId, EndpointConfig: endpoints[network]}));
      }
      if (stopped && info.State.Running) await recover("restart predecessor", () => old.start());
      if (failures.length) throw new Error(`Self-update failed: ${error}. Recovery of ${containerId}: ${failures.join("; ")}`);
      throw error;
    }
    // Cleanup failures must not remove a working replacement or roll it back.
    await old.remove();
    // The helper itself still runs the previous image, so this usually answers
    // 409; the replacement removes it again after removing the helper.
    if (info.Image !== imageId) await this.removeImage(docker, info.Image);
  }

  /** The helper receives the configured readiness deadline through its environment. */
  public static getReadyTimeout(): number {
    return this.parseReadyTimeout(process.env[this.timeoutVariable]);
  }

  /**
   * Converts a readiness timeout in seconds to milliseconds.
   * Empty values use the default; invalid values are rejected before any handoff.
   */
  public static parseReadyTimeout(value: unknown): number {
    const seconds = value === undefined || value === null || value === "" ? this.defaultReadyTimeout : Number(value);
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600) {
      throw new Error(`The self-update timeout (main.selfUpdateTimeout) must be between 1 and 3600 seconds, got ${value}`);
    }
    return seconds * 1000;
  }

  /**
   * Observe retained helpers from either the replacement or a restored predecessor.
   * Successful helpers are removed once this instance is ready; failed helpers are
   * kept with their Docker logs, which are also copied into this instance's log.
   * A failure is reported only once: by the instance started during that attempt.
   */
  public static async finishHandoff(docker: Docker, reportFailure: () => Promise<void>, predecessorId?: string): Promise<void> {
    const selfId = this.getContainerId();
    if (!selfId) return;
    const helpers = await docker.listContainers({all: true, filters: {label: [this.helperLabel]}});
    for (const info of helpers) {
      const predecessor = info.Labels[this.helperLabel];
      if (predecessor !== selfId && predecessor !== predecessorId) continue;
      if (info.State === "created") continue;
      try {
        const helper = docker.getContainer(info.Id);
        const result = await helper.wait();
        const helperInfo = await helper.inspect();
        const self = await docker.getContainer(selfId).inspect();
        if (result.StatusCode === 0) {
          await helper.remove();
          if (helperInfo.Image !== self.Image) await this.removeImage(docker, helperInfo.Image);
          continue;
        }
        console.error(`Self-update failed; retained helper ${info.Id} (exit ${result.StatusCode}). Remove it with "docker rm ${info.Id}" after inspecting its logs.`);
        // Earlier failures were already reported by the instance that observed them.
        const finished = Date.parse(helperInfo.State?.FinishedAt ?? "");
        const started = Date.parse(self.State?.StartedAt ?? "");
        if (finished < started) continue;
        const logs = await this.getLogs(helper);
        if (logs) console.error(`Self-update helper ${info.Id} log:\n${logs}`);
        // Only a restored predecessor was rolled back. A replacement observing a
        // failed helper is the running new version; only the helper's cleanup failed.
        if (predecessor === selfId) await reportFailure();
        else console.error(`Self-update to this container completed, but its helper failed afterwards; the previous container ${predecessor} may need to be removed manually.`);
      } catch (error) {
        console.error(`Could not reconcile self-update helper ${info.Id}:`, error);
      }
    }
  }

  private static async removeImage(docker: Docker, image: string): Promise<void> {
    try {
      await docker.getImage(image).remove();
    } catch (error: any) {
      // 409: still used by another container; 404: already removed by the helper.
      if (![404, 409].includes(error.statusCode)) console.warn("Could not remove previous self-update image:", error);
    }
  }

  private static async getLogs(helper: Docker.Container): Promise<string> {
    try {
      return this.decodeLogs(await helper.logs({stdout: true, stderr: true, follow: false, tail: 200}) as unknown as Buffer | string).trim();
    } catch (error) {
      console.warn("Could not read self-update helper logs:", error);
      return "";
    }
  }

  /** Strips Docker's 8-byte stream headers from non-TTY container logs. */
  public static decodeLogs(raw: Buffer | string): string {
    if (typeof raw === "string") return raw;
    let text = "";
    let offset = 0;
    while (offset + 8 <= raw.length && raw[offset] <= 2 && raw.readUInt8(offset + 1) === 0) {
      const size = raw.readUInt32BE(offset + 4);
      if (offset + 8 + size > raw.length) break;
      text += raw.toString("utf8", offset + 8, offset + 8 + size);
      offset += 8 + size;
    }
    return text + raw.toString("utf8", offset);
  }

  public static async waitUntilRunning(container: Docker.Container): Promise<void> {
    const deadline = Date.now() + this.getReadyTimeout();
    const stableAfter = Date.now() + 10000;
    while (Date.now() < deadline) {
      const info = await container.inspect();
      if (!info.State.Running || info.RestartCount > 0 || info.State.Health?.Status === "unhealthy") {
        throw new Error("Self-update replacement failed to stay running");
      }
      if (Date.now() >= stableAfter && (!info.State.Health || info.State.Health.Status === "healthy") && await this.isReady(container)) return;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error("Self-update replacement readiness timed out");
  }

  private static async isReady(container: Docker.Container): Promise<boolean> {
    const probe = await container.exec({
      Cmd: ["node", "-e", "try { process.exit(require('fs').readFileSync(process.argv[2], 'utf8') === process.argv[1] ? 0 : 1); } catch (_) { process.exit(1); }", container.id, this.readyPath],
      AttachStdout: false, AttachStderr: false,
    });
    const response = await probe.start({Detach: true});
    response?.resume();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await probe.inspect();
      if (!result.Running) return result.ExitCode === 0;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
}
