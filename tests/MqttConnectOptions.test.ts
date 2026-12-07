const mockConnect = jest.fn(() => ({ on: jest.fn(), publish: jest.fn(), end: jest.fn() }));
jest.mock("mqtt", () => ({ connect: mockConnect }));
jest.mock("../src/services/DockerService", () => ({ __esModule: true, default: { events: { on: jest.fn() }, listenToDockerEvents: jest.fn() } }));
jest.mock("../src/services/DatabaseService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/HomeassistantService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/MigrationService", () => ({ __esModule: true, default: {} }));
jest.mock("../src/services/TimeService", () => ({ __esModule: true, default: {} }));

function loadIndexWith(mqtt: Record<string, unknown>) {
  mockConnect.mockClear();
  jest.isolateModules(() => {
    const ConfigService = require("../src/services/ConfigService").default;
    jest.spyOn(ConfigService, "getConfig").mockReturnValue({
      main: { containerCheckOnChanges: false },
      mqtt: { connectionUri: "mqtts://broker:8883", topic: "mqdockerup", ...mqtt },
      logs: { level: "info" },
    });
    require("../src/index");
  });
  return (mockConnect.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
}

describe("MQTT TLS options", () => {
  const listeners = process.listeners("SIGINT");
  afterAll(() => process.removeAllListeners("SIGINT") && listeners.forEach((l) => process.on("SIGINT", l)));

  it("verifies the broker certificate by default", () => {
    expect(loadIndexWith({}).rejectUnauthorized).toBe(true);
  });

  it("skips verification only when allowInvalidCerts is set", () => {
    expect(loadIndexWith({ allowInvalidCerts: true }).rejectUnauthorized).toBe(false);
  });
});
