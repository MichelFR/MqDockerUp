import Docker from "dockerode";
import {ContainerInspectInfo} from "dockerode";
import {EventEmitter} from 'events';
import {ImageRegistryAdapterFactory} from "../registry-factory/ImageRegistryAdapterFactory";
import {ImagePlatform} from "../registry-factory/ImageRegistryAdapter";
import logger from "./LoggerService";
import IgnoreService from "./IgnoreService";
import HomeassistantService from "./HomeassistantService";
import DatabaseService from "./DatabaseService";
import { httpGet } from './HttpClient';
import {mqttClient} from "../index";
import PullProgressService from "./PullProgressService";
import SelfUpdateService from "./SelfUpdateService";
import ConfigService from "./ConfigService";
import {mergeImageDefaults, preserveAnonymousVolumes, resolveVolumeNames} from "../utils/containerConfig";
import {dockerHubRepository, isDockerHubImage, parseImageReference} from "../utils/imageReference";
import {alignPrimaryMacAddress, copyEndpointConfig, dropUnsupportedMacAddresses} from "../utils/networkEndpoints";

/**
 * Represents a Docker service for managing Docker containers and images.
 */
export default class DockerService {
  public static docker = new Docker();
  public static events = new EventEmitter();
  public static updatingContainers: string[] = [];
  public static selfUpdateContainerId: string | undefined;
  /** Source repository URL per image reference; null marks a lookup that found nothing. */
  public static SourceUrlCache = new Map<string, string | null>();

  // Start listening to Docker events
  public static listenToDockerEvents() {
    const handledActions = new Set([
      'create',
      'start',
      'die',
      'health_status',
      'stop',
      'destroy',
      'rename',
      'update',
      'pause',
      'unpause',
      'restart',
    ]);

    DockerService.docker.getEvents({}, (err: any, data: any) => {
      if (err) {
        logger.error('Error while listening to docker events:', err);
        return;
      }

      let buffer = '';
      let skippingEvent = false;
      const maxEventLength = 1024 * 1024;

      const processEvent = (line: string) => {
        try {
          const event = JSON.parse(line);

          if (event.Type === 'container') {
            const containerName = event.Actor.Attributes.name;
            const containerId = event.Actor.ID;

            if (handledActions.has(event.Action)) {
              logger.debug(`${event.Action}: ${containerName}`);
              DockerService.events.emit(event.Action, { containerName, containerId });
            } else {
              logger.debug(`${event.Action}: ${containerName}`);
            }
          }
        } catch (error) {
          logger.error('Error parsing Docker event JSON:', error, 'Chunk:', line);
        }
      };

      // Docker streams newline-delimited JSON, not one event per data chunk.
      // Stream decoding also preserves UTF-8 characters split between chunks.
      data.setEncoding('utf8');
      data.on('data', (chunk: string) => {
        const lines = chunk.split('\n');
        for (let index = 0; index < lines.length; index++) {
          if (!skippingEvent) {
            if (buffer.length + lines[index].length > maxEventLength) {
              logger.error('Docker event exceeded maximum length; skipping event.');
              buffer = '';
              skippingEvent = true;
            } else {
              buffer += lines[index];
            }
          }

          if (index < lines.length - 1) {
            if (!skippingEvent && buffer.trim()) processEvent(buffer);
            buffer = '';
            skippingEvent = false;
          }
        }
      });

      data.on('end', () => {
        if (!skippingEvent && buffer.trim()) processEvent(buffer);
        buffer = '';
      });

      data.on('error', (error: any) => {
        logger.error('Error while listening to docker events:', error);
      });
    });
  }


  /**
   * Returns a list of inspect information for all containers.
   *
   * @returns A promise that resolves to an array of `ContainerInspectInfo`.
   */
  public static async listContainers(): Promise<ContainerInspectInfo[]> {
    const containers = await DockerService.docker.listContainers({all: true});

    return Promise.all(
      containers.filter((container) => {
        return !(IgnoreService.ignoreContainer(container))
      }).map(async (container) => {
        const containerInfo = await DockerService.docker.getContainer(container.Id).inspect();
        return containerInfo;
      })
    );
  }


  /**
   * Returns the inspect information for a single container, or null if it no
   * longer exists or is excluded by the ignore rules.
   *
   * @param containerId - The ID of the container.
   */
  public static async getMonitoredContainer(containerId: string): Promise<ContainerInspectInfo | null> {
    const [container] = await DockerService.docker.listContainers({all: true, filters: {id: [containerId]}});
    if (!container || IgnoreService.ignoreContainer(container)) {
      return null;
    }

    try {
      return await DockerService.docker.getContainer(container.Id).inspect();
    } catch (err: any) {
      if (err.statusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Gets the Docker image registry for the specified image name.
   *
   * @param imageName - The name of the Docker image.
   * @param tag - The tag of the Docker image.
   * @returns A promise that resolves to an object with the registry name
   */
  public static async getImageRegistryName(imageName: string): Promise<string> {
    return ImageRegistryAdapterFactory.getRegistryName(imageName);
  }

  /**
   * Gets the new docker image digest for the specified image name.
   * @param imageName - The name of the Docker image.
   * @param tag - The tag of the Docker image.
   * @returns A promise that resolves to a string containing the new digest.
   */
  public static async getImageNewDigest(imageName: string, tag: string): Promise<string | null> {
    try {
      let adapter = ImageRegistryAdapterFactory.getAdapter(imageName, tag);
      let response = await adapter.checkForNewDigest();

      return response.newDigest;
      
    } catch (error: any) {
      logger.error(imageName, tag);
      logger.error(error);
      return null;
    }
  }

  /**
   * Gets the org.opencontainers.image.version label of the registry image with the given digest.
   * Lookups are cached per digest by the registry adapters.
   * @param imageName - The name of the Docker image.
   * @param tag - The tag of the Docker image.
   * @param digest - The manifest (or index) digest of the image in the registry.
   * @param platform - The platform of the local image, used to pick the manifest of multi-arch images.
   * @returns A promise that resolves to the version label, or null if none could be found.
   */
  public static async getImageVersionLabel(imageName: string, tag: string, digest: string, platform?: ImagePlatform): Promise<string | null> {
    try {
      let adapter = ImageRegistryAdapterFactory.getAdapter(imageName, tag);
      return await adapter.getVersionLabel(digest, platform);
    } catch (error: any) {
      logger.debug(`Failed to resolve version label for ${imageName}:${tag}: ${error?.message || error}`);
      return null;
    }
  }


  /**
   * Gets the private registry for the specified image name.
   *
   * @param imageName - The name of the Docker image.
   * @returns The private registry or `null` if it is not found.
   */
  public static getPrivateRegistry(imageName: string): string | null {
    return parseImageReference(imageName).registry ?? null;
  }

  /**
   * Determines how the container was created.
   * Returns "Composer" when compose labels are present otherwise "Docker".
   *
   * @param container - Container inspect info
   */
  public static getCreatedBy(container: ContainerInspectInfo): string {
    const labels = container?.Config?.Labels || {};
    return Object.keys(labels).some((label) => label.startsWith("com.docker.compose"))
      ? "Composer"
      : "Docker";
  }

  /**
   * Gets the source repository for the specified Docker image.
   * @param imageName - The name of the Docker image.
   * @param imageTag - The tag of the Docker image.
   * @param localImage - The local image to read the source label from; defaults to imageName:imageTag.
   * @returns A promise that resolves to the source repository URL.
   * @throws An error if the source repository could not be found.
   */
  public static async getSourceRepo(imageName: string, imageTag: string, localImage = `${imageName}:${imageTag}`): Promise<string | null> {
    const cacheKey = `${imageName}:${imageTag}`;
    if (DockerService.SourceUrlCache.has(cacheKey)) {
      return DockerService.SourceUrlCache.get(cacheKey) ?? null;
    }

    const url = await DockerService.lookupSourceRepo(imageName, localImage);
    // Cache misses too: the answer does not change between checks, and
    // re-asking Docker Hub for every unlabeled image on every cycle is
    // pointless load.
    DockerService.SourceUrlCache.set(cacheKey, url);
    return url;
  }

  /**
   * Looks up the source repository for an image, first via the OCI source
   * label and then via the Docker Hub description.
   */
  private static async lookupSourceRepo(imageName: string, localImage: string): Promise<string | null> {
    const labels = await DockerService.getImageInfo(localImage)
      .then((info) => info.Config.Labels)
      .catch((error) => {
        logger.error("Error getting image info:", error);
      });

    if (labels && labels["org.opencontainers.image.source"]) {
      return labels["org.opencontainers.image.source"];
    }

    if (!isDockerHubImage(imageName)) {
      return null;
    }
    const dockerHubUrl = `https://hub.docker.com/v2/repositories/${dockerHubRepository(imageName)}`;
    const response = await httpGet(dockerHubUrl).catch((error) => {
      if (error?.status === 404) {
        logger.info(`Repository not found: ${imageName}`);
      } else {
        logger.error("Error accessing Docker Hub API:", error);
      }
    });

    if (!response || response.status !== 200) {
      return null;
    }

    const fullDescription: string = response.data.full_description || "";
    if (!fullDescription.toLowerCase().includes("[github]")) {
      return null;
    }

    return this.parseGithubUrl(fullDescription);
  }

  /**
   * Gets the inspect information for the specified Docker image.
   *
   * @param imageId - The ID of the Docker image.
   * @returns A promise that resolves to an `ImageInspectInfo` object.
   */
  public static async getImageInfo(imageId: string): Promise<Docker.ImageInspectInfo> {
    return await DockerService.docker.getImage(imageId).inspect();
  }

  /**
   * Builds the per-network endpoint configuration needed to recreate a
   * container with all of its network attachments (static IPs, aliases,
   * links, fixed MAC addresses) intact. MAC addresses still have to be checked
   * against the network drivers with dropUnsupportedMacAddresses (and only
   * daemons with API >= 1.54 apply them on secondary networks). Docker's
   * create API only honors a single endpoint in
   * NetworkingConfig, so the primary network (the one matching
   * HostConfig.NetworkMode, or the first attached network) is returned
   * separately; the rest must be reconnected after creation.
   *
   * @param info - The inspect data of the container being recreated.
   * @param containerId - The ID of the old container.
   */
  public static buildNetworkEndpointsConfig(
    info: { NetworkSettings?: any; HostConfig?: any },
    containerId: string
  ): { endpointsConfig: Record<string, any>; primaryNetwork?: string } {
    const networkMode = info.HostConfig?.NetworkMode;
    const endpointsConfig: Record<string, any> = {};
    for (const [networkName, endpoint] of Object.entries<any>(info.NetworkSettings?.Networks ?? {})) {
      endpointsConfig[networkName] = copyEndpointConfig(networkName, endpoint, containerId, networkMode);
    }

    const primaryNetwork = networkMode && endpointsConfig[networkMode]
      ? networkMode
      : Object.keys(endpointsConfig)[0];

    return { endpointsConfig, primaryNetwork };
  }

  /**
   * Connects a recreated container to every network in endpointsConfig
   * except the primary one (already attached at creation). A failed
   * reconnect is logged but does not abort the update.
   */
  public static async reconnectSecondaryNetworks(
    endpointsConfig: Record<string, any>,
    primaryNetwork: string | undefined,
    newContainerId: string,
    containerName: string
  ): Promise<void> {
    for (const networkName of Object.keys(endpointsConfig)) {
      if (networkName === primaryNetwork) continue;
      try {
        await DockerService.docker.getNetwork(networkName).connect({
          Container: newContainerId,
          EndpointConfig: endpointsConfig[networkName],
        });
      } catch (e) {
        logger.error(`Failed to reconnect network ${networkName} to container ${containerName}: ${e}`);
      }
    }
  }

  /**
   * Makes room for the backup name of an update. A stopped leftover backup
   * (from an interrupted update) is removed, keeping its volumes; a running one
   * aborts the update before anything is stopped.
   * @param backupName The name the container being updated is renamed to.
   */
  public static async removeStaleBackup(backupName: string): Promise<void> {
    let backup: ContainerInspectInfo;
    try {
      backup = await DockerService.docker.getContainer(backupName).inspect();
    } catch (err: any) {
      if (err.statusCode === 404) return;
      throw err;
    }
    if (backup.State?.Running) {
      throw new Error(`A running container named ${backupName} is in the way of the update. Remove or rename it, then update again.`);
    }
    logger.warn(`Removing stale backup container ${backupName} (${backup.Id.substring(0, 12)}) left behind by an earlier update`);
    // Its discovery topics are keyed by the live name and stay; forgetting its
    // rows keeps the destroy event from clearing them.
    await DatabaseService.deleteContainer(backup.Id);
    await DockerService.docker.getContainer(backup.Id).remove();
  }

  /** The configured readiness deadline (seconds) for a self-update replacement. */
  private static getSelfUpdateTimeout(): unknown {
    return ConfigService.getConfig()?.main?.selfUpdateTimeout;
  }

  public static async updateContainer(containerId: string) {
    if (this.updatingContainers.includes(containerId)) {
      return;
    }
    if (this.selfUpdateContainerId) {
      logger.warn(`Cannot update ${containerId} while MqDockerUp is updating itself`);
      return;
    }
    this.updatingContainers.push(containerId);
    let progressInfo: ContainerInspectInfo | null = null;
    let replacementId: string | undefined;
    try {
      logger.info(`Updating individual container: ${containerId}`);

      const container = DockerService.docker.getContainer(containerId);

      let info = null
      try {
        info = await container.inspect();
      } catch (err: any) {
        if (err.statusCode === 404) {
          logger.warn(`Container ${containerId} no longer exists`);
        } else {
          logger.error(`Failed to inspect container ${containerId}:`, err);
          throw err;
        }
      }

      if (info) {
        progressInfo = info;
        const currentName = info.Name?.replace(/^\//, "") ?? "";
        if (IgnoreService.isUpdateBackupName(currentName)) {
          // Left behind by an interrupted update: updating it would stack
          // another backup suffix onto the name and recreate it under that.
          throw new Error(`Container ${currentName} is a backup from an interrupted update. Rename it back (docker rename ${currentName} ${currentName.replace(/_mqdockerup_old(_[0-9a-f]{12})?$/, "")}), then update again.`);
        }
        if (parseImageReference(info.Config.Image).digest) {
          // Pulling the same digest can never change anything.
          throw new Error(`Container ${currentName} runs an image pinned by digest (${info.Config.Image}), which cannot be updated. Change the image reference to update it.`);
        }
        if (info.Config.Image.toLowerCase().includes("mqdockerup") && !SelfUpdateService.canUpdate(info)) {
          throw new Error("Cannot safely hand off an unidentified or unsupported MqDockerUp container");
        }
        if (SelfUpdateService.isSelf(info)) {
          if (this.updatingContainers.some(id => id !== containerId)) {
            throw new Error("Other container updates must finish before updating MqDockerUp");
          }
          this.selfUpdateContainerId = containerId;
          // Reject an invalid readiness timeout before pulling anything.
          SelfUpdateService.parseReadyTimeout(DockerService.getSelfUpdateTimeout());
        }
        const oldImageId = info.Image;
        const image = info.Config.Image;
        // Inspect the old image before pulling: once the pull moves the tag,
        // Docker's containerd image store may no longer find it by ID. Its
        // defaults tell image settings apart from the user's own.
        const previousImage = await DockerService.getImageInfo(oldImageId).catch((error: any) => {
          logger.warn(`Could not inspect image ${oldImageId}, keeping the container's settings as they are: ${error?.message || error}`);
          return undefined;
        });

        // Store layer progress here
        await HomeassistantService.publishUpdateProgressMessage(info, mqttClient, null, true);
        const platform = await DockerService.docker.info().catch(() => null);
        const layerSizes = platform ? await PullProgressService.getLayerSizes(image, platform.OSType, platform.Architecture) : null;
        const layerProgress: Record<string, number> = {};
        let lastPublishTime = 0;
        let reliableProgress = layerSizes !== null;

        await new Promise<void>((resolve, reject) => {
          DockerService.docker.pull(image, (err: any, stream: any) => {
            logger.info("Pulling image: " + image);
            if (err) {
              logger.error("Pulling Error: " + err);
              reject(err);
              return;
            }

            DockerService.docker.modem.followProgress(
              stream,
              (err: any) => {
                if (err) {
                  logger.error("Stream Error: " + err);
                  reject(err);
                  return;
                }

                (async () => {
                  logger.info("Image pulled successfully");
                  // The pull has completed. Keep its measured completion visible
                  // until replacement finishes instead of returning HA to preparing.
                  await HomeassistantService.publishUpdateProgressMessage(info, mqttClient, reliableProgress ? 100 : null, true);

                  if (SelfUpdateService.isSelf(info)) {
                    await SelfUpdateService.start(DockerService.docker, info, DockerService.getSelfUpdateTimeout(), previousImage);
                    resolve();
                    return;
                  }

                  const { endpointsConfig, primaryNetwork } = DockerService.buildNetworkEndpointsConfig(info, containerId);
                  await dropUnsupportedMacAddresses(DockerService.docker, endpointsConfig);

                  const nextImage = previousImage && await DockerService.getImageInfo(image).catch((error: any) => {
                    logger.warn(`Could not inspect image ${image}, keeping the container's settings as they are: ${error?.message || error}`);
                    return undefined;
                  });
                  // Anonymous volumes are reattached instead of replaced by
                  // new, empty ones; binds, named volumes and tmpfs are kept.
                  await resolveVolumeNames(DockerService.docker, info);

                  const containerConfig: any = {
                    ...mergeImageDefaults(info, previousImage, nextImage),
                    // info.Name includes a leading slash, which causes the name
                    // to be dropped when recreating the container. Strip it so the
                    // container keeps its original name after an update.
                    name: info.Name.startsWith("/") ? info.Name.substring(1) : info.Name,
                    Image: image,
                    HostConfig: preserveAnonymousVolumes(info),
                  };

                  if (primaryNetwork) {
                    containerConfig.NetworkingConfig = {
                      EndpointsConfig: { [primaryNetwork]: endpointsConfig[primaryNetwork] },
                    };
                    alignPrimaryMacAddress(containerConfig, endpointsConfig[primaryNetwork], true);
                  }

                  logger.debug(`Container config prepared for update: ${JSON.stringify(containerConfig, null, 2)}`);


                  const wasRunning = info.State?.Running === true;
                  let newContainer: Docker.Container | undefined;
                  try {
                    // A backup left behind by an interrupted update would make
                    // the rename below fail after the container was stopped.
                    const backupName = `${containerConfig.name}_mqdockerup_old`;
                    await DockerService.removeStaleBackup(backupName);

                    // Stop the old container, tolerating one that is already
                    // stopped (Docker answers 304 in that case).
                    try {
                      await container.stop();
                    } catch (err: any) {
                      if (err.statusCode !== 304) {
                        throw err;
                      }
                    }

                    // Rename the old container out of the way instead of removing
                    // it, so a failed creation can be rolled back without losing
                    // the container.
                    try {
                      await container.rename({ name: backupName });
                    } catch (error) {
                      if (wasRunning) {
                        try {
                          await container.start();
                        } catch (startError) {
                          logger.error(`Could not restart container ${containerConfig.name} after the failed rename: ${startError}`);
                        }
                      }
                      throw error;
                    }

                    try {
                      newContainer = await DockerService.docker.createContainer(containerConfig);
                      replacementId = newContainer.id;
                      this.updatingContainers.push(replacementId);

                      // Reattach the remaining networks before starting so DNS
                      // and service discovery work from the first moment.
                      await DockerService.reconnectSecondaryNetworks(endpointsConfig, primaryNetwork, newContainer.id, containerConfig.name);

                      await newContainer.start();
                    } catch (error) {
                      logger.error(`Failed to recreate container ${containerConfig.name}, rolling back to the old container`);
                      try {
                        if (newContainer) {
                          await newContainer.remove({ force: true });
                        }
                        await container.rename({ name: containerConfig.name });
                        if (wasRunning) {
                          await container.start();
                        }
                      } catch (rollbackError) {
                        logger.error(`Rollback of container ${containerConfig.name} failed: ${rollbackError}`);
                      }
                      throw error;
                    }

                    // The new container is up — the old one can go now. Forget it
                    // in the database first: its discovery topics are keyed by
                    // container name and live on for the new container, so they
                    // must not be cleared when the destroy event arrives.
                    await DatabaseService.deleteContainer(containerId);
                    // Without v: its anonymous volumes now belong to the new container.
                    await container.remove();

                    // Get the new container info for MQTT updates
                    const newContainerInfo = await newContainer.inspect();

                    // Remove old image
                    try {
                      DockerService.docker
                        .getImage(oldImageId)
                        .remove({ force: true }, (err, data) => {
                          if (err) {
                            // 409: still in use by another container. 404: already gone,
                            // e.g. the containerd image store dropped it when the pull moved the tag.
                            if (err.statusCode === 409 || err.statusCode === 404) {
                              logger.debug(`Old image not removed (${err.statusCode === 409 ? "still in use by other containers" : "already gone"})`);
                            } else {
                              logger.error("Error removing old image: " + err);
                            }
                          } else {
                            logger.info("Old image removed successfully");
                          }
                        });
                    } catch (e) {
                      logger.error("Error removing old image: " + e);
                    }


                    // Publish final 100% progress with the NEW container info
                    await HomeassistantService.publishUpdateProgressMessage(newContainerInfo, mqttClient, 100, false);

                    // Publish the new container under the (unchanged) device name
                    // and report it as up-to-date.
                    await HomeassistantService.publishContainer(mqttClient, newContainerInfo);
                    this.updatingContainers = this.updatingContainers.filter((id) => id !== replacementId);
                    await HomeassistantService.publishImageUpdateMessage(newContainerInfo, mqttClient);

                    resolve();
                  } catch (error) {
                    logger.error("Error starting container with new image");
                    logger.error(error);
                    throw error;
                  }
                })().catch(reject);
              },
              (event) => {
                logger.debug(`Status: ${event.status}`);

                if (reliableProgress && layerSizes && event.id && ["Downloading", "Download complete", "Already exists", "Pull complete"].includes(event.status)) {
                  const total = layerSizes[event.id];
                  // Only filesystem layers belong to the manifest's byte total.
                  // Docker also downloads config and manifest blobs on this stream.
                  if (total === undefined) return;
                  const current = event.status === "Downloading" ? event.progressDetail?.current : total;
                  if (event.status === "Downloading" && current === undefined) return;
                  if (!Number.isFinite(current) || current < (layerProgress[event.id] || 0) || current > total) {
                    reliableProgress = false;
                    HomeassistantService.publishUpdateProgressMessage(info, mqttClient, null, true);
                    return;
                  }
                  layerProgress[event.id] = current;
                  const totalCurrent = Object.values(layerProgress).reduce((sum, value) => sum + value, 0);
                  const totalSize = Object.values(layerSizes).reduce((sum, value) => sum + value, 0);
                  if (totalSize > 0) {
                    const percentage = Math.floor((totalCurrent / totalSize) * 100);
                    logger.debug(`Total progress: ${totalCurrent}/${totalSize} (${percentage}%)`);

                    const now = Date.now();
                    if (now - lastPublishTime >= 1000) {
                      lastPublishTime = now;
                      HomeassistantService.publishUpdateProgressMessage(info, mqttClient, percentage, true);
                    }
                  }
                }
              }
            );
          });
        });
      }
    } catch (error: any) {
      logger.error("Error updating container");
      logger.error(error);
      if (progressInfo) {
        await HomeassistantService.publishAbortUpdateMessage(progressInfo, mqttClient);
      }
    } finally {
      if (this.selfUpdateContainerId === containerId) this.selfUpdateContainerId = undefined;
      this.updatingContainers = this.updatingContainers.filter((id) => id !== containerId && id !== replacementId);
    }
  }


  /**
   * Stops a Docker container.
   *
   * @param containerId - The ID of the Docker container to stop.
   */
  public static async stopContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.stop();
  }

  /**
   * Starts a Docker container.
   *
   * @param containerId - The ID of the Docker container to start.
   */
  public static async startContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.start();
  }

  /**
   * Removes a Docker container.
   * @param containerId - The ID of the Docker container to remove.
   */
  public static async removeContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.remove();
  }

  /**
   * Pauses a Docker container.
   * @param containerId - The ID of the Docker container to pause.
   * @returns A promise that resolves when the container is paused.
   */
  public static async pauseContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.pause();
  }

  /**
   * Unpauses a Docker container.
   * @param containerId - The ID of the Docker container to unpause.
   * @returns A promise that resolves when the container is unpaused.
   */
  public static async unpauseContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.unpause();
  }

  /**
   * Restarts a Docker container.
   * @param containerId - The ID of the Docker container to restart.
   * @returns A promise that resolves when the container is restarted.
   */
  public static async restartContainer(containerId: string) {
    const container = DockerService.docker.getContainer(containerId);
    await container.restart();
    await container.wait();
  }

  /**
   * Creates a Docker container.
   * @param imageName - The name of the Docker image to use.
   * @param containerName - The name of the Docker container to create.
   * @param containerConfig - The configuration for the Docker container.
   * @returns A promise that resolves to the new Docker container.
   * @throws An error if the container could not be created.
   */
  public static async createContainer(containerConfig: any): Promise<Docker.Container> {
    const container = await DockerService.docker.createContainer({
      ...containerConfig,
    });

    return container;
  }

  /**
   * Checks if a container exists.
   * @param containerImage - The name of the Docker image to check.
   * @returns A promise that resolves to true if the container exists.
   * TODO: Change to check if container is running by using the container id instead of the image name
   */
  public static async checkIfContainerExists(containerImage: string): Promise<boolean> {
    return DockerService.docker.listContainers({all: true}).then((containers) => {
      const imageWithoutTag = containerImage.replace(/:.*/, "");
      const imageWithAnyTag = new RegExp(`^${imageWithoutTag}(:.*)?$`);

      return containers.some((container) => container.Image.match(imageWithAnyTag));
    });
  }

  /**
   * Parses a GitHub URL from a full description.
   * @param fullDescription - The full description to parse.
   * @returns The URL of the `[github](...)` markdown link, or `null` if there is none.
   */
  private static parseGithubUrl(fullDescription: string): string | null {
    const match = fullDescription.match(/\[github\]\((https?:\/\/[^)\s]+)\)/i);
    return match ? match[1] : null;
  }
}
