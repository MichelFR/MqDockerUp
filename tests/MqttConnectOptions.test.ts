const mockConnect = jest.fn(() => ({ on: jest.fn(), publish: jest.fn(), end: jest.fn(), options: {} }));
jest.mock("mqtt", () => ({ connect: mockConnect }));
jest.mock("../src/services/DockerService", () => ({ __esModule: true, default: { events: { on: jest.fn() }, listenToDockerEvents: jest.fn() } }));
jest.mock("../src/services/DatabaseService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/HomeassistantService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/MigrationService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/TimeService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/LoggerService", () => ({
  __esModule: true, default: { info: jest.fn(), debug: jest.fn(), verbose: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import path from "path";
import logger from "../src/services/LoggerService";

// src/index.ts registers these on load; they must not leak into other tests.
const PROCESS_EVENTS = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const;

class ExitCalled extends Error {}

/**
 * Loads src/index.ts in isolation and returns the options passed to mqtt.connect.
 * @param mqtt Overrides for the mqtt config section, or `null` to use the real ConfigService (config.yaml + env)
 */
function loadIndexWith(mqtt: Record<string, unknown> | null) {
  mockConnect.mockClear();
  jest.isolateModules(() => {
    const ConfigService = require("../src/services/ConfigService").default;
    if (mqtt) {
      jest.spyOn(ConfigService, "getConfig").mockReturnValue({
        main: { containerCheckOnChanges: false },
        mqtt: { connectionUri: "mqtts://broker:8883", topic: "mqdockerup", ...mqtt },
        logs: { level: "info" },
      });
    }
    require("../src/index");
  });
  return (mockConnect.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
}

describe("MQTT TLS options", () => {
  const listeners = Object.fromEntries(PROCESS_EVENTS.map((event) => [event, process.listeners(event)]));
  let exit: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    exit = jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(`process.exit(${code})`);
    }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
    for (const event of PROCESS_EVENTS) {
      process.removeAllListeners(event);
      listeners[event].forEach((listener) => process.on(event as any, listener as any));
    }
  });

  it("verifies the broker certificate by default", () => {
    expect(loadIndexWith({}).rejectUnauthorized).toBe(true);
  });

  it("skips verification only when allowInvalidCerts is set", () => {
    expect(loadIndexWith({ allowInvalidCerts: true }).rejectUnauthorized).toBe(false);
  });

  it("passes the configured server name to the client", () => {
    const options = loadIndexWith({ connectionUri: "mqtts://192.168.1.10:8883", serverName: "mqtt.home.lan" });
    expect(options.servername).toBe("mqtt.home.lan");
    expect(options.checkServerIdentity).toEqual(expect.any(Function));
    expect(options.rejectUnauthorized).toBe(true);
  });

  it("exits with a clear message instead of crashing when caFile cannot be read", () => {
    const caFile = path.join(__dirname, "fixtures", "does-not-exist.pem");
    expect(() => loadIndexWith({ caFile })).toThrow(ExitCalled);
    expect(exit).toHaveBeenCalledWith(1);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^Could not read MQTT caFile '.*does-not-exist\\.pem': `)));
  });

  it("does not read a leftover caFile for plain mqtt://", () => {
    const options = loadIndexWith({ connectionUri: "mqtt://broker:1883", caFile: "/nonexistent/ca.pem" });
    expect(exit).not.toHaveBeenCalled();
    expect(options.ca).toBeUndefined();
  });

  describe("environment variables", () => {
    const env = { ...process.env };
    afterEach(() => {
      process.env = { ...env };
    });

    it("reads MQTT_SERVERNAME, MQTT_CAFILE and MQTT_ALLOWINVALIDCERTS", () => {
      process.env.MQTT_CONNECTIONURI = "mqtts://192.168.1.10:8883";
      process.env.MQTT_SERVERNAME = "mqtt.home.lan";
      process.env.MQTT_CAFILE = " ";
      process.env.MQTT_ALLOWINVALIDCERTS = "false";

      const options = loadIndexWith(null);
      expect(mockConnect.mock.calls[0]).toEqual(["mqtts://192.168.1.10:8883", expect.anything()]);
      expect(options.servername).toBe("mqtt.home.lan");
      expect(options.rejectUnauthorized).toBe(true);
      expect(options.ca).toBeUndefined();
    });
  });
});
