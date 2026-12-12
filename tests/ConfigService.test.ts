const mockLogger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
jest.mock("../src/services/LoggerService", () => ({
  __esModule: true,
  get default() {
    return mockLogger;
  },
}));

import fs from "fs";
import ConfigService from "../src/services/ConfigService";

const ENV_PREFIXES = ["MAIN_", "MQTT_", "ACCESSTOKENS_", "IGNORE_", "MONITOR_", "LOGS_"];

describe("ConfigService.getConfig", () => {
  const savedEnv = { ...process.env };
  let configYaml: string;

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of Object.keys(process.env)) {
      if (ENV_PREFIXES.some(prefix => key.startsWith(prefix))) delete process.env[key];
    }
    const readFileSync = fs.readFileSync;
    jest.spyOn(fs, "readFileSync").mockImplementation(((file: any, ...rest: any[]) =>
      file === "config.yaml" ? configYaml : (readFileSync as any)(file, ...rest)) as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  test("a partial mqtt section keeps the defaults of the keys it leaves out (#695)", () => {
    configYaml = [
      "main:",
      "  containerCheckInterval: 10m",
      "mqtt:",
      "  connectionUri: mqtt://broker:1883",
      "  username: user",
    ].join("\n");

    const config = ConfigService.getConfig();

    expect(config.mqtt.connectionUri).toBe("mqtt://broker:1883");
    expect(config.mqtt.username).toBe("user");
    expect(config.mqtt.discoveryPrefix).toBe("homeassistant");
    expect(config.mqtt.topic).toBe("mqdockerup");
    // The broker identity keeps its pre-#695 behaviour inside an mqtt section.
    expect(config.mqtt.clientId).toBeUndefined();
    expect(config.mqtt.password).toBeUndefined();
    expect(config.main.selfUpdateTimeout).toBe(600);
    expect(config.main.updateCheckInterval).toBe("10m");
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  test("an env var for a missing section does not crash and wins over the defaults", () => {
    configYaml = "mqtt:\n  topic: custom\n";
    process.env.IGNORE_CONTAINERS = "db";
    process.env.LOGS_LEVEL = "debug";
    process.env.MQTT_DISCOVERYPREFIX = "ha";

    const config = ConfigService.getConfig();

    expect(config.ignore).toEqual({ containers: "db", updates: "" });
    expect(config.logs.level).toBe("debug");
    expect(config.mqtt.topic).toBe("custom");
    expect(config.mqtt.discoveryPrefix).toBe("ha");
    expect(config.main.containerCheckInterval).toBe("5m");
    expect(config.main.updateCheckInterval).toBe("5m");
  });

  test("an empty config.yaml falls back to the defaults", () => {
    configYaml = "";

    const config = ConfigService.getConfig();

    expect(config).toBeDefined();
    expect(config.mqtt.discoveryPrefix).toBe("homeassistant");
    expect(config.accessTokens).toEqual({ dockerhub: "", github: "" });
    expect(config.main.containerCheckOnChanges).toBe(true);
    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  test("a config without a main section and with empty values does not crash", () => {
    configYaml = "mqtt:\n  discoveryPrefix:\nignore:\n";

    const config = ConfigService.getConfig();

    expect(config.main.containerCheckInterval).toBe("5m");
    // An empty discoveryPrefix cannot be meant literally, so it takes the default.
    expect(config.mqtt.discoveryPrefix).toBe("homeassistant");
    expect(config.ignore).toEqual({ containers: "", updates: "" });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  test("an empty username stays empty (anonymous) instead of taking the default", () => {
    configYaml = "mqtt:\n  username:\n  connectTimeout:\n";

    const config = ConfigService.getConfig();

    expect(config.mqtt.username).toBe("");
    expect(config.mqtt.connectTimeout).toBe(60);
  });

  test("an empty topic, discoveryPrefix or connectionUri takes the default", () => {
    configYaml = "mqtt:\n  topic:\n  discoveryPrefix: \"\"\n  connectionUri:\n";

    const config = ConfigService.getConfig();

    expect(config.mqtt.topic).toBe("mqdockerup");
    expect(config.mqtt.discoveryPrefix).toBe("homeassistant");
    expect(config.mqtt.connectionUri).toBe("mqtt://localhost:1883");
  });

  test("an mqtt section without clientId/username keeps a random client ID and anonymous login", () => {
    configYaml = "mqtt:\n  connectionUri: mqtt://broker:1883\n";

    const config = ConfigService.getConfig();

    expect(config.mqtt.clientId).toBeUndefined();
    expect(config.mqtt.username).toBeUndefined();
    expect(config.mqtt.password).toBeUndefined();
  });

  test("env vars still set the broker identity inside a partial mqtt section", () => {
    configYaml = "mqtt:\n  connectionUri: mqtt://broker:1883\n";
    process.env.MQTT_CLIENTID = "box1";
    process.env.MQTT_USERNAME = "u";
    process.env.MQTT_PASSWORD = "p";

    const config = ConfigService.getConfig();

    expect(config.mqtt.clientId).toBe("box1");
    expect(config.mqtt.username).toBe("u");
    expect(config.mqtt.password).toBe("p");
  });

  test("without an mqtt section the documented identity defaults apply", () => {
    configYaml = "main:\n  containerCheckInterval: 5m\n";

    const config = ConfigService.getConfig();

    expect(config.mqtt.clientId).toBe("mqdockerup");
    expect(config.mqtt.username).toBe("ha");
    expect(config.mqtt.password).toBe("");
  });

  test("deprecated interval keys still apply and warn only when set", () => {
    configYaml = "main:\n  interval: 2m\n  imageUpdateInterval: 1h\n";

    const config = ConfigService.getConfig();

    expect(config.main.containerCheckInterval).toBe("2m");
    expect(config.main.updateCheckInterval).toBe("1h");
    expect(mockLogger.warn).toHaveBeenCalledTimes(2);
  });

  test("the bundled config.yaml loads without warnings", () => {
    (fs.readFileSync as jest.Mock).mockRestore();

    const config = ConfigService.getConfig();

    expect(config.mqtt.discoveryPrefix).toBe("homeassistant");
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});
