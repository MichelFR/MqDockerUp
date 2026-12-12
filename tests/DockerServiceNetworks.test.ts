jest.mock("../src/index", () => ({
  mqttClient: {
    publish: jest.fn(),
    on: jest.fn(),
    end: jest.fn(),
  },
}));

import DockerService from "../src/services/DockerService";
import { dropUnsupportedMacAddresses } from "../src/utils/networkEndpoints";

const CONTAINER_ID = "abcdef123456abcdef123456abcdef123456abcdef123456abcdef123456abcd";
const SHORT_ID = CONTAINER_ID.substring(0, 12);

describe("DockerService.buildNetworkEndpointsConfig", () => {
  test("preserves static IPs, aliases and links for every network", () => {
    const info = {
      HostConfig: { NetworkMode: "ipvlan_custom" },
      NetworkSettings: {
        Networks: {
          ipvlan_custom: {
            IPAMConfig: { IPv4Address: "10.0.0.181" },
            Aliases: ["paperless", SHORT_ID],
            Links: null,
          },
          proxy: {
            IPAMConfig: null,
            Aliases: ["webserver"],
            Links: ["proxy_caddy_1:caddy"],
          },
        },
      },
    };

    const { endpointsConfig, primaryNetwork } = DockerService.buildNetworkEndpointsConfig(info, CONTAINER_ID);

    expect(primaryNetwork).toBe("ipvlan_custom");
    expect(Object.keys(endpointsConfig).sort()).toEqual(["ipvlan_custom", "proxy"]);
    expect(endpointsConfig.ipvlan_custom.IPAMConfig).toEqual({ IPv4Address: "10.0.0.181" });
    expect(endpointsConfig.proxy.Links).toEqual(["proxy_caddy_1:caddy"]);
    expect(endpointsConfig.proxy.Aliases).toEqual(["webserver"]);
  });

  test("drops the old container's implicit short-ID alias", () => {
    const info = {
      HostConfig: { NetworkMode: "bridge" },
      NetworkSettings: {
        Networks: {
          bridge: { Aliases: [SHORT_ID, "myapp"] },
        },
      },
    };

    const { endpointsConfig } = DockerService.buildNetworkEndpointsConfig(info, CONTAINER_ID);

    expect(endpointsConfig.bridge.Aliases).toEqual(["myapp"]);
  });

  test("falls back to the first network when NetworkMode is not an attached network", () => {
    const info = {
      HostConfig: { NetworkMode: "default" },
      NetworkSettings: {
        Networks: {
          compose_default: { Aliases: [] },
          external_net: { Aliases: [] },
        },
      },
    };

    const { primaryNetwork } = DockerService.buildNetworkEndpointsConfig(info, CONTAINER_ID);

    expect(primaryNetwork).toBe("compose_default");
  });

  test("handles containers with no networks", () => {
    const { endpointsConfig, primaryNetwork } = DockerService.buildNetworkEndpointsConfig(
      { HostConfig: { NetworkMode: "none" }, NetworkSettings: { Networks: {} } },
      CONTAINER_ID
    );

    expect(endpointsConfig).toEqual({});
    expect(primaryNetwork).toBeUndefined();
  });

  test("tolerates missing NetworkSettings and endpoint fields", () => {
    const { endpointsConfig, primaryNetwork } = DockerService.buildNetworkEndpointsConfig({}, CONTAINER_ID);
    expect(endpointsConfig).toEqual({});
    expect(primaryNetwork).toBeUndefined();

    const sparse = DockerService.buildNetworkEndpointsConfig(
      { NetworkSettings: { Networks: { net: {} } } },
      CONTAINER_ID
    );
    expect(sparse.endpointsConfig.net).toEqual({
      IPAMConfig: undefined,
      Links: undefined,
      Aliases: [],
    });
    expect(sparse.primaryNetwork).toBe("net");
  });
});

describe("MAC address preservation (#683)", () => {
  test("copies a fixed endpoint MAC, but not an empty one or one in host mode", () => {
    const { endpointsConfig } = DockerService.buildNetworkEndpointsConfig({
      HostConfig: { NetworkMode: "lan" },
      NetworkSettings: {
        Networks: {
          lan: { MacAddress: "02:42:c0:a8:01:0a", Aliases: [] },
          proxy: { MacAddress: "", Aliases: [] },
        },
      },
    }, CONTAINER_ID);
    expect(endpointsConfig.lan.MacAddress).toBe("02:42:c0:a8:01:0a");
    expect(endpointsConfig.proxy).not.toHaveProperty("MacAddress");

    const host = DockerService.buildNetworkEndpointsConfig({
      HostConfig: { NetworkMode: "host" },
      NetworkSettings: { Networks: { host: { MacAddress: "02:42:c0:a8:01:0b" } } },
    }, CONTAINER_ID);
    expect(host.endpointsConfig.host).not.toHaveProperty("MacAddress");

    const shared = DockerService.buildNetworkEndpointsConfig({
      HostConfig: { NetworkMode: "container:abc" },
      NetworkSettings: { Networks: { lan: { MacAddress: "02:42:c0:a8:01:0c" } } },
    }, CONTAINER_ID);
    expect(shared.endpointsConfig.lan).not.toHaveProperty("MacAddress");
  });

  test("drops the MAC on ipvlan and uninspectable networks only", async () => {
    const drivers: Record<string, string> = { ipvlan_custom: "ipvlan", macvlan_lan: "macvlan", bridge_net: "bridge" };
    const getNetwork = jest.fn((name: string) => ({
      inspect: name in drivers ? jest.fn().mockResolvedValue({ Driver: drivers[name] }) : jest.fn().mockRejectedValue(new Error("not found")),
    }));
    const endpoints: Record<string, any> = {
      ipvlan_custom: { MacAddress: "02:00:00:00:00:01" },
      macvlan_lan: { MacAddress: "02:00:00:00:00:02" },
      bridge_net: { MacAddress: "02:00:00:00:00:03" },
      gone: { MacAddress: "02:00:00:00:00:04" },
      plain: { Aliases: [] },
    };

    await dropUnsupportedMacAddresses({ getNetwork } as any, endpoints);

    expect(endpoints.ipvlan_custom).not.toHaveProperty("MacAddress");
    expect(endpoints.gone).not.toHaveProperty("MacAddress");
    expect(endpoints.macvlan_lan.MacAddress).toBe("02:00:00:00:00:02");
    expect(endpoints.bridge_net.MacAddress).toBe("02:00:00:00:00:03");
    expect(getNetwork).not.toHaveBeenCalledWith("plain");
  });

  test("does not pin an automatic, IP-derived MAC", () => {
    const { endpointsConfig } = DockerService.buildNetworkEndpointsConfig({
      HostConfig: { NetworkMode: "app" },
      NetworkSettings: {
        Networks: {
          app: { MacAddress: "02:42:ac:12:00:05", IPAddress: "172.18.0.5", Aliases: [] },
          lan: { MacAddress: "02:42:AC:12:00:06", IPAddress: "172.18.0.5", Aliases: [] },
        },
      },
    }, CONTAINER_ID);
    expect(endpointsConfig.app).not.toHaveProperty("MacAddress");
    expect(endpointsConfig.lan.MacAddress).toBe("02:42:AC:12:00:06");
  });
});

describe("DockerService.reconnectSecondaryNetworks", () => {
  const realDocker = DockerService.docker;
  let connect: jest.Mock;
  let getNetwork: jest.Mock;

  beforeEach(() => {
    connect = jest.fn().mockResolvedValue(undefined);
    getNetwork = jest.fn().mockReturnValue({ connect });
    DockerService.docker = { getNetwork } as any;
  });

  afterEach(() => {
    DockerService.docker = realDocker;
  });

  test("connects every network except the primary, with its endpoint config", async () => {
    const endpointsConfig = {
      primary_net: { Aliases: ["app"] },
      proxy: { Aliases: ["webserver"], IPAMConfig: { IPv4Address: "172.20.0.5" } },
      mcp: { Aliases: [] },
    };

    await DockerService.reconnectSecondaryNetworks(endpointsConfig, "primary_net", "newid123", "myapp");

    expect(getNetwork).toHaveBeenCalledTimes(2);
    expect(getNetwork).toHaveBeenCalledWith("proxy");
    expect(getNetwork).toHaveBeenCalledWith("mcp");
    expect(getNetwork).not.toHaveBeenCalledWith("primary_net");
    expect(connect).toHaveBeenCalledWith({
      Container: "newid123",
      EndpointConfig: endpointsConfig.proxy,
    });
    expect(connect).toHaveBeenCalledWith({
      Container: "newid123",
      EndpointConfig: endpointsConfig.mcp,
    });
  });

  test("does nothing when the only network is the primary", async () => {
    await DockerService.reconnectSecondaryNetworks({ bridge: {} }, "bridge", "newid123", "myapp");
    expect(getNetwork).not.toHaveBeenCalled();
  });

  test("a failed reconnect does not abort the remaining networks", async () => {
    connect
      .mockRejectedValueOnce(new Error("network not found"))
      .mockResolvedValueOnce(undefined);

    await expect(
      DockerService.reconnectSecondaryNetworks(
        { primary: {}, broken: {}, ok: {} },
        "primary",
        "newid123",
        "myapp"
      )
    ).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledTimes(2);
  });
});
