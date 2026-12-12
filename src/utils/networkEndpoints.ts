import Docker from "dockerode";

// Kept free of service imports: the self-update helper process uses it too.

/**
 * Builds the endpoint settings to recreate one network attachment of an
 * inspected container: static IPs, links, aliases and a fixed MAC address.
 * MACs on secondary networks are only applied by daemons with API >= 1.54
 * (network connect ignored them before).
 * @param networkName The network the endpoint belongs to.
 * @param endpoint The endpoint from NetworkSettings.Networks of the old container.
 * @param oldContainerId The ID of the old container.
 * @param networkMode The old container's HostConfig.NetworkMode.
 */
export function copyEndpointConfig(networkName: string, endpoint: any, oldContainerId: string, networkMode?: string): Record<string, any> {
  const oldShortId = oldContainerId.substring(0, 12);
  const config: Record<string, any> = {
    IPAMConfig: endpoint?.IPAMConfig ?? undefined,
    Links: endpoint?.Links ?? undefined,
    // Docker adds the container's short ID as an implicit alias;
    // drop it so the new container gets its own.
    Aliases: (endpoint?.Aliases ?? []).filter((alias: string) => alias !== oldShortId),
  };
  // Since API 1.44 a fixed MAC (compose `mac_address`) lives on the endpoint.
  // host/none/container: modes have no endpoint of their own to set it on.
  // Inspect also reports automatic MACs; the IP-derived ones (Docker < 28) must
  // not be pinned, or they collide once the IP is handed to another container.
  const ownEndpoint = !["host", "none"].includes(networkName) && !networkMode?.startsWith("container:");
  if (endpoint?.MacAddress && ownEndpoint && !isIpDerivedMac(endpoint.MacAddress, endpoint.IPAddress)) {
    config.MacAddress = endpoint.MacAddress;
  }
  return config;
}

/**
 * Whether a MAC is the one Docker before v28 derives from an endpoint's IPv4
 * address (02:42 followed by the four address bytes).
 * @param macAddress The endpoint's MAC address.
 * @param ipAddress The endpoint's IPv4 address.
 */
export function isIpDerivedMac(macAddress: string, ipAddress?: string): boolean {
  const octets = ipAddress?.split(".") ?? [];
  if (octets.length !== 4) return false;
  const derived = ["02", "42", ...octets.map(octet => Number(octet).toString(16).padStart(2, "0"))].join(":");
  return macAddress.toLowerCase() === derived;
}

/**
 * Keeps the legacy container-level MAC (Config.MacAddress) and the primary
 * endpoint's MAC consistent. Config.MacAddress is the only MAC daemons below
 * API 1.44 honour, so it is kept; the daemon rejects a differing primary
 * endpoint MAC, so the endpoint takes the configured value. A primary endpoint
 * that is not sent to Docker passes its MAC through Config.MacAddress instead.
 * @param config The create config, changed in place.
 * @param primaryEndpoint The endpoint settings of the primary network.
 * @param primarySent Whether primaryEndpoint is sent in NetworkingConfig.
 */
export function alignPrimaryMacAddress(config: Record<string, any>, primaryEndpoint: Record<string, any> | undefined, primarySent: boolean): void {
  if (!primaryEndpoint?.MacAddress) return;
  if (!primarySent) {
    config.MacAddress ||= primaryEndpoint.MacAddress;
  } else if (config.MacAddress) {
    primaryEndpoint.MacAddress = config.MacAddress;
  }
}

/**
 * Removes MAC addresses the network driver would reject: ipvlan endpoints share
 * the parent interface's MAC and fail to be created with a custom one. A
 * network that cannot be inspected keeps no MAC either, so it cannot add a new
 * failure on top.
 * @param docker The Docker client.
 * @param endpoints Endpoint settings per network name, changed in place.
 */
export async function dropUnsupportedMacAddresses(docker: Docker, endpoints: Record<string, any>): Promise<void> {
  for (const [networkName, endpoint] of Object.entries(endpoints)) {
    if (!endpoint.MacAddress) continue;
    let driver: string | undefined;
    try {
      driver = (await docker.getNetwork(networkName).inspect())?.Driver;
    } catch {
      driver = undefined;
    }
    if (!driver || driver === "ipvlan") {
      delete endpoint.MacAddress;
    }
  }
}
