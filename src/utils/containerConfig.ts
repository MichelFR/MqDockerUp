import Docker, {ContainerInspectInfo} from "dockerode";
import {isDeepStrictEqual} from "util";

// Kept free of service imports: the self-update helper process uses it too.

/**
 * Fills in missing names of volume mounts (legacy destination-only binds can
 * omit Name in container inspect) from Docker's volume metadata, not a
 * storage-path guess. Changes info.Mounts in place.
 * @param docker The Docker client.
 * @param info The inspect data of the container being recreated.
 */
export async function resolveVolumeNames(docker: Docker, info: ContainerInspectInfo): Promise<void> {
  if (!info.Mounts?.some(mount => mount.Type === "volume" && !mount.Name)) return;
  const {Volumes} = await docker.listVolumes();
  for (const mount of info.Mounts) {
    if (mount.Type === "volume" && !mount.Name) {
      mount.Name = Volumes?.find(volume => volume.Mountpoint === mount.Source)?.Name;
    }
  }
}

/**
 * Copies the HostConfig of a container for its replacement, reattaching its
 * anonymous volumes (image VOLUMEs and `-v /path` without a name). They have
 * names in inspect.Mounts but not in HostConfig, so without this the
 * replacement would silently get new, empty volumes. Binds, named volumes,
 * tmpfs and VolumesFrom are kept as they are. Run resolveVolumeNames first.
 * @param info The inspect data of the container being recreated (not changed).
 * @throws If a volume mount has no name.
 */
export function preserveAnonymousVolumes(info: ContainerInspectInfo): Docker.HostConfig {
  const hostConfig = { ...info.HostConfig, Binds: [...(info.HostConfig.Binds || [])], Mounts: info.HostConfig.Mounts?.map(mount => ({...mount})) };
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
  return hostConfig;
}

/**
 * Builds the container settings (Config) of a replacement running a new image.
 * Container inspect reports the old image's defaults merged with the user's
 * settings, so values equal to the previous image's defaults are taken from the
 * new image, and everything the user set is kept. Without both images the
 * settings are copied as they are.
 * A hostname Docker generated (a short container ID: the old container's, or a
 * predecessor's frozen in by an earlier update) is dropped so the replacement
 * gets its own. For `container:` network mode the settings Docker takes from the
 * joined container are dropped, since sending them back is rejected.
 * @param info The inspect data of the container being recreated.
 * @param previous The inspect data of the image the container runs.
 * @param next The inspect data of the image the replacement runs.
 */
export function mergeImageDefaults(info: ContainerInspectInfo, previous?: Docker.ImageInspectInfo, next?: Docker.ImageInspectInfo): Docker.ContainerCreateOptions {
  const config: Docker.ContainerCreateOptions = { ...info.Config };
  const networkMode = info.HostConfig?.NetworkMode || "";
  const joined = networkMode.startsWith("container:");
  if (joined) {
    for (const key of ["Hostname", "Domainname", "ExposedPorts", "MacAddress"]) delete (config as Record<string, unknown>)[key];
  } else if (config.Hostname && networkMode !== "host" &&
    (config.Hostname === info.Id?.substring(0, 12) || /^[0-9a-f]{12}$/.test(config.Hostname))) {
    delete config.Hostname;
  }
  if (!previous || !next) return config;
  // StopSignal is missing from the dockerode inspect types.
  const [current, before, after] = [info.Config, previous.Config, next.Config] as Record<string, unknown>[];
  for (const key of ["Cmd", "Entrypoint", "WorkingDir", "User", "Healthcheck", "StopSignal"]) {
    if (isDeepStrictEqual(current[key], before[key])) (config as Record<string, unknown>)[key] = after[key];
  }
  const inherited = new Map((previous.Config.Env || []).map(value => [value.split("=", 1)[0], value]));
  const environment = new Map((next.Config.Env || []).map(value => [value.split("=", 1)[0], value]));
  for (const value of info.Config.Env || []) {
    const key = value.split("=", 1)[0];
    if (inherited.get(key) !== value) environment.set(key, value);
  }
  config.Env = [...environment.values()];
  config.Labels = {...next.Config.Labels};
  for (const [key, value] of Object.entries(info.Config.Labels || {})) {
    if (previous.Config.Labels?.[key] !== value) config.Labels[key] = value;
  }
  // Ports and volumes the new image declares, plus the ones the user added.
  // Published ports always stay exposed: the Engine only publishes bindings of
  // exposed ports, and inspect cannot tell `-p` from the old image's EXPOSE.
  for (const key of ["ExposedPorts", "Volumes"] as const) {
    if (key === "ExposedPorts" && joined) continue;
    const added = new Set(Object.keys(info.Config[key] || {}).filter(item => !(item in (previous.Config[key] || {}))));
    if (key === "ExposedPorts") Object.keys(info.HostConfig?.PortBindings || {}).forEach(port => added.add(port));
    if (!next.Config[key] && !added.size) {
      delete config[key];
      continue;
    }
    config[key] = {...next.Config[key]};
    for (const item of added) config[key]![item] = {};
  }
  return config;
}
